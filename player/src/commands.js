// Discord slash commands. They change the room through EchoDeck with their own
// key (ECHODECK_CONTROL_KEY); the player then follows the room as usual.

import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { ApiError } from './api.js';
import { describe } from './log.js';
import { cleanTitle } from './player.js';

export const RATE_WINDOW_MS = 10000;
export const LISTING_TTL_MS = 5 * 60000;
const QUEUE_SHOWN = 10;
const NO_MENTIONS = { parse: [] };

const command = (name, description) =>
  new SlashCommandBuilder().setName(name).setDescription(description);

export const COMMAND_DEFINITIONS = [
  command('play', 'Add a song to the queue').addStringOption((option) =>
    option
      .setName('query')
      .setDescription('YouTube or Spotify track link, or words to search for')
      .setRequired(true)
      .setMinLength(1)
      .setMaxLength(500),
  ),
  command('queue', 'Show the next songs'),
  command('nowplaying', 'Show the current song'),
  command('skip', 'Skip the current song'),
  command('pause', 'Pause the music'),
  command('resume', 'Resume the music'),
  command('remove', 'Remove a song from the queue').addIntegerOption((option) =>
    option
      .setName('position')
      .setDescription('Its number in /queue')
      .setRequired(true)
      .setMinValue(1),
  ),
].map((builder) => builder.toJSON());

/** Something to tell the user that isn't a fault. */
class Refusal extends Error {}

/** A title as inline code, where Discord ignores mentions, links and formatting. */
const show = (track) => `\`${cleanTitle(track.title).replaceAll('`', "'") || 'Untitled'}\``;

/** What to tell the user about a failed request. */
export function friendlyError(name, err) {
  if (err instanceof Refusal) return err.message;
  if (!(err instanceof ApiError)) return 'Something went wrong. Try again in a moment.';
  const { status, detail } = err;
  if (status === 429) {
    const seconds = Math.ceil((err.retryAfterMs ?? 0) / 1000);
    return `Too many requests. Try again ${seconds > 0 ? `in ${seconds}s` : 'in a moment'}.`;
  }
  if (status === 401 || status === 403) {
    return "I'm not allowed to do that. The bot's owner needs to check its EchoDeck key.";
  }
  if (name === 'play') {
    if (status === 400 && /queue is full/i.test(detail)) return 'Queue is full.';
    if (status === 400 && /blocked/i.test(detail)) return 'That song is blocked.';
    if (status === 400 && /unsupported link/i.test(detail)) {
      return 'I can only add a YouTube video, a Spotify track or search words.';
    }
    if (status === 400) return "I couldn't use that. Try a link or other search words.";
    if (status === 404) return "I couldn't find that song.";
    // The song may have been added even though no answer arrived.
    if (status === null) return "EchoDeck didn't answer. Check /queue before trying again.";
  }
  if (name === 'skip' && status === 409) return 'That song is already over.';
  if ((name === 'pause' || name === 'resume') && status === 409) return 'Nothing is playing.';
  if (name === 'remove' && status === 404) return 'That song is no longer in the queue.';
  return "EchoDeck isn't responding. Try again in a moment.";
}

/** Allows `limit` commands per user in any RATE_WINDOW_MS. */
function createRateLimit({ limit, now }) {
  const used = new Map(); // user id -> times
  return (userId) => {
    const since = now() - RATE_WINDOW_MS;
    for (const [id, times] of used) if (times.at(-1) <= since) used.delete(id);
    const times = (used.get(userId) ?? []).filter((time) => time > since);
    if (times.length >= limit) return false;
    used.set(userId, [...times, now()]);
    return true;
  };
}

/**
 * Returns the interaction listener. It never throws.
 * @param {object} deps
 * @param {ReturnType<import('./api.js').createControlApi>} deps.control
 * @param {import('./player.js').Player} deps.player
 * @param {(userId: string) => string | null | undefined} deps.voiceChannelOf
 */
export function createCommandHandler({
  control,
  player,
  voiceChannelOf,
  config,
  log,
  now = Date.now,
}) {
  const withinLimit = createRateLimit({ limit: config.commandRateLimit, now });
  const listings = new Map(); // user id -> { at, queue }: what /queue last showed them

  async function setPlayback(action) {
    void player.adopt(await control.playback(action));
  }

  const commands = {
    play: {
      needsVoice: true,
      async run(interaction) {
        const track = await control.add(interaction.options.getString('query', true));
        return `Added ${show(track)} to the queue.`;
      },
    },
    queue: {
      onlyForUser: true,
      async run(interaction) {
        const queue = await control.queue();
        for (const [id, { at }] of listings) if (now() - at >= LISTING_TTL_MS) listings.delete(id);
        listings.set(interaction.user.id, { at: now(), queue });
        if (queue.length === 0) return 'The queue is empty.';
        const lines = queue.slice(0, QUEUE_SHOWN).map((track, i) => `${i + 1}. ${show(track)}`);
        const total = `${queue.length} ${queue.length === 1 ? 'song' : 'songs'} in the queue`;
        const shown = queue.length > QUEUE_SHOWN ? `, first ${QUEUE_SHOWN} shown` : '';
        return `${total}${shown}:\n${lines.join('\n')}`;
      },
    },
    nowplaying: {
      onlyForUser: true,
      async run() {
        const track = await control.nowPlaying();
        if (!track) return 'Nothing is playing.';
        return `${track.isPaused ? 'Paused' : 'Now playing'}: ${show(track)}`;
      },
    },
    skip: {
      needsVoice: true,
      async run() {
        const current = player.current;
        if (!current) throw new Refusal('Nothing is playing.');
        // With the id, two people skipping at once skip one song, not two.
        void player.adopt(await control.skip(current.id));
        return `Skipped ${show(current)}.`;
      },
    },
    pause: {
      needsVoice: true,
      async run() {
        await setPlayback('pause');
        return 'Paused.';
      },
    },
    resume: {
      needsVoice: true,
      async run() {
        await setPlayback('resume');
        return 'Resumed.';
      },
    },
    remove: {
      needsVoice: true,
      async run(interaction) {
        const position = interaction.options.getInteger('position', true);
        // Use the list this person saw, so a queue that has moved since can't
        // make them remove a different song.
        const seen = listings.get(interaction.user.id);
        const fresh = seen && now() - seen.at < LISTING_TTL_MS;
        const queue = fresh ? seen.queue : await control.queue();
        const track = queue[position - 1];
        if (!track) throw new Refusal(`There is no song at position ${position}. Check /queue.`);
        await control.remove(track.id);
        return `Removed ${show(track)}.`;
      },
    },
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
    if (!withinLimit(userId)) return "You're sending commands too fast. Wait a few seconds.";
    if (!wanted) return "I don't know that command.";
    if (wanted.needsVoice && voiceChannelOf(userId) !== config.voiceChannelId) {
      return `Join <#${config.voiceChannelId}> first.`;
    }
    return null;
  }

  async function run(interaction) {
    const name = interaction.commandName;
    const wanted = Object.hasOwn(commands, name) ? commands[name] : null;
    const ephemeral = (content) => ({
      content,
      allowedMentions: NO_MENTIONS,
      flags: MessageFlags.Ephemeral,
    });

    const refused = refusal(interaction, wanted);
    if (refused) {
      await interaction.reply(ephemeral(refused));
      return;
    }

    await interaction.deferReply(wanted.onlyForUser ? { flags: MessageFlags.Ephemeral } : {});
    let content;
    try {
      content = await wanted.run(interaction);
    } catch (err) {
      if (!(err instanceof Refusal)) log.warn(`/${name} failed: ${describe(err)}`);
      const message = friendlyError(name, err);
      if (wanted.onlyForUser) {
        await interaction.editReply({ content: message, allowedMentions: NO_MENTIONS });
        return;
      }
      // A public "thinking" reply can't turn ephemeral, so replace it.
      await interaction.deleteReply().catch(() => {});
      await interaction.followUp(ephemeral(message));
      return;
    }
    if (!wanted.onlyForUser) log.info(`/${name} by user ${interaction.user.id}`);
    await interaction.editReply({ content, allowedMentions: NO_MENTIONS });
  }

  return async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    try {
      await run(interaction);
    } catch (err) {
      log.warn(`Couldn't answer a command: ${describe(err)}`);
    }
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
