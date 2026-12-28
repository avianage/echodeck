// Discord slash commands: who may use them, and how they are answered. What they
// do is in actions.js.

import { MessageFlags, RESTEvents, SlashCommandBuilder } from 'discord.js';
import {
  DESCRIPTIONS,
  MAX_QUERY_LENGTH,
  TOO_FAST,
  createActions,
  createRateLimit,
  runAction,
} from './actions.js';
import { describe } from './log.js';
import { cleanTitle } from './player.js';

const NO_MENTIONS = { parse: [] };
const ALREADY_ACKNOWLEDGED = 40060;
const UNKNOWN_MESSAGE = 10008;

const command = (name) =>
  new SlashCommandBuilder().setName(name).setDescription(DESCRIPTIONS[name]);

export const COMMAND_DEFINITIONS = [
  command('play').addStringOption((option) =>
    option
      .setName('query')
      .setDescription('YouTube or Spotify track link, or words to search for')
      .setRequired(true)
      .setMinLength(1)
      .setMaxLength(MAX_QUERY_LENGTH),
  ),
  command('playlist').addStringOption((option) =>
    option
      .setName('url')
      .setDescription('YouTube or Spotify playlist link')
      .setRequired(true)
      .setMinLength(1)
      .setMaxLength(MAX_QUERY_LENGTH),
  ),
  command('queue'),
  command('nowplaying'),
  command('status'),
  command('skip'),
  command('pause'),
  command('resume'),
  command('shuffle').addStringOption((option) =>
    option
      .setName('mode')
      .setDescription('On or off; leave it out to switch')
      .addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' }),
  ),
  command('remove').addIntegerOption((option) =>
    option
      .setName('position')
      .setDescription('Its number in /queue')
      .setRequired(true)
      .setMinValue(1),
  ),
  command('clear'),
  command('stop'),
].map((builder) => builder.toJSON());

/** A title as inline code, where Discord ignores mentions, links and formatting. */
const show = (track) => `\`${cleanTitle(track.title).replaceAll('`', "'") || 'Untitled'}\``;

/** Text people chose, such as a name: Discord shows it as it is, without links or formatting. */
const plain = (text) => cleanTitle(text).replace(/[!-/:-@[-`{-~]/g, '\\$&');

/** The name people see for whoever ran the command. */
function displayName({ member, user }) {
  // member is raw API data, without displayName, if the server isn't cached.
  const name = member?.displayName ?? member?.nick ?? user.globalName ?? user.username;
  return plain(name) || 'Someone';
}

/**
 * Sends the one acknowledgement an interaction may have ('deferReply' or 'reply').
 *
 * discord.js sends it again by itself after a 5xx, a timeout or a lost
 * connection. If Discord had accepted the first one after all, the second fails
 * with 40060 and discord.js never marks the interaction as acknowledged, though
 * the user already sees "thinking...". So in that case, mark it and carry on.
 *
 * A 40060 without a second attempt means another process answered this
 * interaction. Then this throws: running the command here too would do it twice.
 */
async function acknowledge(interaction, method, options) {
  const { rest } = interaction.client;
  let sentAgain = false;
  const onResponse = ({ path, retries }) => {
    if (retries > 0 && path.startsWith(`/interactions/${interaction.id}/`)) sentAgain = true;
  };
  rest.on(RESTEvents.Response, onResponse);
  try {
    await interaction[method](options);
  } catch (err) {
    if (err.code !== ALREADY_ACKNOWLEDGED) throw err;
    if (!sentAgain) {
      throw new Error('another process answered it first. Is the bot running twice?');
    }
    interaction[method === 'reply' ? 'replied' : 'deferred'] = true;
  } finally {
    rest.off(RESTEvents.Response, onResponse);
  }
}

/** Shows the user a message, whether or not the interaction is acknowledged yet. */
async function answer(interaction, content) {
  const message = { content, allowedMentions: NO_MENTIONS };
  if (interaction.deferred || interaction.replied) await interaction.editReply(message);
  else await acknowledge(interaction, 'reply', { ...message, flags: MessageFlags.Ephemeral });
}

/**
 * Shows an error only to the user. A public "thinking..." can't become private,
 * so it is deleted and the error sent as a new message.
 */
async function answerPrivately(interaction, content, log) {
  if (interaction.ephemeral) {
    await answer(interaction, content);
    return;
  }
  try {
    await interaction.deleteReply();
  } catch (err) {
    // Already gone: the delete was re-sent, like an acknowledgement can be.
    if (err.code !== UNKNOWN_MESSAGE) {
      log.warn(`Couldn't delete a public reply: ${describe(err)}`);
      await answer(interaction, content); // public, but better than "thinking..." forever
      return;
    }
  }
  const message = { content, allowedMentions: NO_MENTIONS, flags: MessageFlags.Ephemeral };
  await interaction.followUp(message);
}

/**
 * Returns the interaction listener. It never throws.
 * @param {object} deps
 * @param {ReturnType<import('./api.js').createControlApi>} deps.control
 * @param {import('./player.js').Player} deps.player
 * @param {(userId: string) => string | null | undefined} deps.voiceChannelOf
 * @param {() => ReturnType<import('./status.js').getStatus>} deps.status
 */
export function createCommandHandler({
  control,
  player,
  voiceChannelOf,
  status,
  config,
  log,
  now = Date.now,
}) {
  const withinLimit = createRateLimit({ limit: config.commandRateLimit, now });
  const actions = createActions({
    control,
    player,
    status,
    format: { song: show, text: plain },
    now,
  });

  // isPublic: everyone sees that it worked, and who did it. All else is private.
  const change = { needsVoice: true, isPublic: true };
  const commands = {
    shuffle: {
      ...change,
      args: (options) => {
        const mode = options.getString('mode');
        return { enabled: mode ? mode === 'on' : undefined };
      },
    },
    play: { ...change, args: (options) => ({ query: options.getString('query', true) }) },
    playlist: { ...change, args: (options) => ({ url: options.getString('url', true) }) },
    queue: {},
    nowplaying: {},
    status: {},
    skip: change,
    pause: change,
    resume: change,
    remove: {
      needsVoice: true,
      args: (options) => ({ position: options.getInteger('position', true) }),
    },
    clear: change,
    stop: change,
  };

  /** Why this person can't run this command here, or null. */
  function refusal(interaction, wanted) {
    if (interaction.guildId !== config.guildId) return "Commands don't work in this server.";
    const userId = interaction.user.id;
    if (config.allowedUserIds && !config.allowedUserIds.includes(userId)) {
      return "You're not allowed to control the music.";
    }
    if (config.commandChannelId && interaction.channelId !== config.commandChannelId) {
      return `Use music commands in <#${config.commandChannelId}>.`;
    }
    if (!withinLimit(userId)) return TOO_FAST;
    if (!wanted) return "I don't know that command.";
    if (wanted.needsVoice && voiceChannelOf(userId) !== config.voiceChannelId) {
      return `Join <#${config.voiceChannelId}> first.`;
    }
    return null;
  }

  /** Runs a command and answers it. Returns the outcome for the log. */
  async function run(interaction) {
    const name = interaction.commandName;
    const wanted = Object.hasOwn(commands, name) ? commands[name] : null;

    const refused = refusal(interaction, wanted);
    if (refused) {
      await answer(interaction, refused);
      return 'refused';
    }

    const isPublic = Boolean(wanted.isPublic);
    await acknowledge(interaction, 'deferReply', isPublic ? {} : { flags: MessageFlags.Ephemeral });
    interaction.ephemeral = !isPublic; // discord.js doesn't set it if the answer was lost
    player.onActivity();
    const args = { ...wanted.args?.(interaction.options), userId: interaction.user.id };
    const { outcome, text } = await runAction({ actions, name, args, log });
    if (outcome !== 'ok') await answerPrivately(interaction, text, log);
    else await answer(interaction, isPublic ? `${displayName(interaction)}: ${text}` : text);
    return outcome;
  }

  return async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    const startedAt = now();
    let outcome = 'unanswered';
    try {
      outcome = await run(interaction);
    } catch (err) {
      log.warn(`Couldn't answer /${interaction.commandName}: ${describe(err)}`);
    }
    // The options are left out: they hold what people searched for and links.
    const took = `${now() - startedAt} ms`;
    log.info(`/${interaction.commandName} by user ${interaction.user.id}: ${outcome}, ${took}`);
  };
}

/**
 * Replaces this guild's commands with ours, or with none when there is no
 * control key. Failing only costs the commands: the music goes on.
 */
export async function registerCommands({ guild, config, log }) {
  if (!config.controlKey) {
    log.info('ECHODECK_CONTROL_KEY is not set: playing music only, without slash commands');
    // Clears any left from a run that had the key. Usually there are none, so a failure is fine.
    await guild.commands.set([]).catch(() => {});
    return;
  }
  try {
    await guild.commands.set(COMMAND_DEFINITIONS);
    log.info(`Registered ${COMMAND_DEFINITIONS.length} slash commands`);
  } catch (err) {
    log.error(`Couldn't register the slash commands: ${describe(err)}`);
  }
}
