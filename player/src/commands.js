// Discord slash commands. They change the room through EchoDeck with their own
// key (ECHODECK_CONTROL_KEY); the player then follows the room as usual.

import { MessageFlags, RESTEvents, SlashCommandBuilder } from 'discord.js';
import { ApiError } from './api.js';
import { describe } from './log.js';
import { cleanTitle } from './player.js';

export const RATE_WINDOW_MS = 10000;
export const LISTING_TTL_MS = 5 * 60000;
const QUEUE_SHOWN = 10;
const TITLES_SHOWN = 3;
const NO_MENTIONS = { parse: [] };
const ALREADY_ACKNOWLEDGED = 40060;
const UNKNOWN_MESSAGE = 10008;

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
  command('playlist', 'Add a playlist to the queue').addStringOption((option) =>
    option
      .setName('url')
      .setDescription('YouTube or Spotify playlist link')
      .setRequired(true)
      .setMinLength(1)
      .setMaxLength(500),
  ),
  command('queue', 'Show the next songs'),
  command('nowplaying', 'Show the current song'),
  command('status', 'Show what the player is doing'),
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
  command('clear', 'Remove every waiting song; the current one keeps playing'),
  command('stop', 'Stop the music, empty the queue and leave the voice channel'),
].map((builder) => builder.toJSON());

/** Something to tell the user that isn't a fault. */
class Refusal extends Error {}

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

const songs = (count) => `${count} ${count === 1 ? 'song' : 'songs'}`;

/** What /playlist did: how many songs were added, which first, and why others weren't. */
function playlistSummary({ added, skipped, totalFound, titles }) {
  const { blocked, duplicate, unresolved, queueFull } = skipped;
  // EchoDeck only looks at a playlist's first songs; the others are in neither count.
  const overLimit = totalFound - added - blocked - duplicate - unresolved - queueFull;
  const reasons = [
    [blocked, 'blocked'],
    [duplicate, 'already queued'],
    [unresolved, 'not found'],
    [queueFull, "didn't fit in the queue"],
    [overLimit, 'over the limit for one playlist'],
  ].filter(([count]) => count > 0);

  const lines = [added > 0 ? `Added ${songs(added)} from the playlist.` : 'No songs were added.'];
  if (reasons.length) {
    const total = reasons.reduce((sum, [count]) => sum + count, 0);
    const list = reasons.map(([count, reason]) => `${count} ${reason}`).join(', ');
    lines.push(`Skipped ${total}: ${list}.`);
  }
  if (added > 0 && titles.length) {
    const first = titles.slice(0, TITLES_SHOWN).map((title) => show({ title }));
    const more = added - first.length;
    lines.push(`${first.join(', ')}${more > 0 ? ` and ${more} more` : ''}`);
  }
  return lines.join('\n');
}

/** Like "2d 3h 4m"; seconds only in the first minute. */
function duration(seconds) {
  if (seconds < 60) return `${seconds}s`;
  const parts = [
    [Math.floor(seconds / 86400), 'd'],
    [Math.floor(seconds / 3600) % 24, 'h'],
    [Math.floor(seconds / 60) % 60, 'm'],
  ];
  return parts
    .filter(([value]) => value > 0)
    .map(([value, unit]) => `${value}${unit}`)
    .join(' ');
}

/** The result of getStatus() as text. */
function statusText({ room, voice, uptimeSeconds }) {
  const lines = [];
  if (!room) {
    lines.push("EchoDeck hasn't answered yet, so I don't know what's playing.");
  } else {
    if (!room.upToDate) lines.push("EchoDeck isn't answering. This is what I last saw:");
    if (room.title === null) lines.push('Nothing is playing.');
    else lines.push(`${room.isPaused ? 'Paused' : 'Now playing'}: ${show(room)}`);
    lines.push(`Queue: ${songs(room.queueLength)}`);
  }
  const people = `${voice.humans} ${voice.humans === 1 ? 'person' : 'people'}`;
  const where = `${voice.connected ? 'in' : 'not in'} ${plain(voice.channelName)}`;
  lines.push(`Voice channel: I'm ${where}, with ${people} there`);
  lines.push(`Uptime: ${duration(uptimeSeconds)}`);
  return lines.join('\n');
}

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
  }
  if (name === 'playlist') {
    if (status === 400 && /queue is full/i.test(detail)) return 'Queue is full.';
    if (status === 400) return "That isn't a YouTube or Spotify playlist link.";
    if (status === 404) return "I couldn't load that playlist. It may be private or empty.";
    if (status === 503) return 'Loading that playlist took too long. Try again later.';
  }
  // The songs may have been added even though no answer arrived.
  if ((name === 'play' || name === 'playlist') && status === null) {
    return "EchoDeck didn't answer. Check /queue before trying again.";
  }
  if (name === 'skip' && status === 409) return 'That song is already over.';
  if ((name === 'pause' || name === 'resume') && status === 409) return 'Nothing is playing.';
  if (name === 'remove' && status === 404) return 'That song is no longer in the queue.';
  return "EchoDeck isn't responding. Try again in a moment.";
}

/** Links in an error keep their address but lose their query string. */
const withoutQueries = (text) => text.replace(/\?\S*/g, '');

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
  const listings = new Map(); // user id -> { at, queue }: what /queue last showed them

  async function setPlayback(action) {
    void player.adopt(await control.playback(action));
  }

  // isPublic: everyone sees that it worked, and who did it. All else is private.
  const commands = {
    play: {
      needsVoice: true,
      isPublic: true,
      async run(interaction) {
        const track = await control.add(interaction.options.getString('query', true));
        void player.activity();
        return `Added ${show(track)} to the queue.`;
      },
    },
    playlist: {
      needsVoice: true,
      isPublic: true,
      async run(interaction) {
        const url = interaction.options.getString('url', true);
        const result = await control.addPlaylist(url);
        if (result.added > 0) void player.activity();
        return playlistSummary(result);
      },
    },
    queue: {
      async run(interaction) {
        const queue = await control.queue();
        for (const [id, { at }] of listings) if (now() - at >= LISTING_TTL_MS) listings.delete(id);
        listings.set(interaction.user.id, { at: now(), queue });
        if (queue.length === 0) return 'The queue is empty.';
        const lines = queue.slice(0, QUEUE_SHOWN).map((track, i) => `${i + 1}. ${show(track)}`);
        const total = `${songs(queue.length)} in the queue`;
        const shown = queue.length > QUEUE_SHOWN ? `, first ${QUEUE_SHOWN} shown` : '';
        return `${total}${shown}:\n${lines.join('\n')}`;
      },
    },
    nowplaying: {
      async run() {
        const track = await control.nowPlaying();
        if (!track) return 'Nothing is playing.';
        return `${track.isPaused ? 'Paused' : 'Now playing'}: ${show(track)}`;
      },
    },
    status: {
      run: async () => statusText(await status()),
    },
    skip: {
      needsVoice: true,
      isPublic: true,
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
      isPublic: true,
      async run() {
        await setPlayback('pause');
        return 'Paused.';
      },
    },
    resume: {
      needsVoice: true,
      isPublic: true,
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
    clear: {
      needsVoice: true,
      isPublic: true,
      async run() {
        const removed = await control.clear();
        if (removed === 0) return 'The queue is already empty.';
        const rest = player.current ? ' The current song keeps playing.' : '';
        return `Removed ${songs(removed)} from the queue.${rest}`;
      },
    },
    stop: {
      needsVoice: true,
      isPublic: true,
      async run() {
        void player.adopt(await control.stop(), { leaveIfIdle: true });
        return 'Stopped the music and emptied the queue.';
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
    let content;
    try {
      content = await wanted.run(interaction);
    } catch (err) {
      // Logged before answering, so a failed answer can't hide it.
      const outcome = err instanceof Refusal ? 'refused' : 'failed';
      if (outcome === 'failed') log.warn(`/${name} failed: ${withoutQueries(describe(err))}`);
      await answerPrivately(interaction, friendlyError(name, err), log);
      return outcome;
    }
    await answer(interaction, isPublic ? `${displayName(interaction)}: ${content}` : content);
    return 'ok';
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
