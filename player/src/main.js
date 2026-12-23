import { setTimeout as sleep } from 'node:timers/promises';
import { Client, Events, GatewayIntentBits } from 'discord.js';
import { createAnnouncer } from './announce.js';
import { createApi, createControlApi } from './api.js';
import { createCommandHandler, registerCommands } from './commands.js';
import { ConfigError, loadConfig, secretsOf } from './config.js';
import { createQueueExpiry } from './expiry.js';
import { createLogger, describe } from './log.js';
import { Player } from './player.js';
import { checkPrograms } from './programs.js';
import { getStatus } from './status.js';
import { startTelegram } from './telegram.js';
import { createVoice } from './voice.js';

const startedAt = Date.now();

let config;
try {
  config = loadConfig(process.env);
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  process.stderr.write(`echo-player: ${err.message}\n`);
  process.exit(1);
}
const log = createLogger({ secrets: secretsOf(config) });

const problems = await checkPrograms(config);
if (problems.length) {
  for (const problem of problems) log.error(`Not starting: ${problem}`);
  process.exit(1);
}

// Only voice states are needed; no privileged intents.
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});
client.on(Events.Error, (err) => log.error(`Discord error: ${describe(err)}`));
client.on(Events.Warn, (message) => log.warn(`Discord: ${message}`));

let player = null;
const stopping = new AbortController();

async function shutdown(signal) {
  log.info(`${signal} received; leaving`);
  stopping.abort();
  await player?.shutdown();
  await client.destroy();
  process.exit(0);
}
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));

client.once(Events.ClientReady, async () => {
  try {
    const guild = await client.guilds.fetch(config.guildId);
    const channel = await guild.channels.fetch(config.voiceChannelId);
    if (!channel?.isVoiceBased())
      throw new Error('DISCORD_VOICE_CHANNEL_ID is not a voice channel');

    const voice = createVoice({ client, guild, config, log });
    const api = createApi({ baseUrl: config.baseUrl, playerKey: config.playerKey });
    const announce = createAnnouncer({ guild, config });
    player = new Player({ api, voice, config, log, announce });
    voice.onChange = () => player.voiceChanged();
    client.on(Events.VoiceStateUpdate, (before, after) => {
      const ids = [before.channelId, after.channelId];
      if (after.guild.id === config.guildId && ids.includes(config.voiceChannelId)) {
        player.voiceChanged();
      }
    });

    // One client for both interfaces, so both wait after a 429.
    const { baseUrl, controlKey } = config;
    const control = controlKey ? createControlApi({ baseUrl, controlKey }) : null;
    const status = () => getStatus({ player, voice, channelName: channel.name, startedAt });
    const expireQueue = createQueueExpiry({ player, voice, control, config, log });
    if (control) {
      const voiceChannelOf = (userId) => guild.voiceStates.cache.get(userId)?.channelId;
      const handle = createCommandHandler({ control, player, voiceChannelOf, status, config, log });
      client.on(Events.InteractionCreate, handle);
    }
    void registerCommands({ guild, config, log }); // never rejects; music needn't wait for it
    void startTelegram({ control, player, status, config, log, signal: stopping.signal }); // same

    log.info(`Logged in as ${client.user.tag}; following ${config.baseUrl}`);
    while (!player.stopped) {
      await player.tick();
      await expireQueue();
      await sleep(config.pollIntervalMs);
    }
  } catch (err) {
    log.error(`Startup failed: ${describe(err)}`);
    process.exit(1);
  }
});

client.login(config.discordToken).catch((err) => {
  log.error(`Discord login failed: ${describe(err)}`);
  process.exit(1);
});
