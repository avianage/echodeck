import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_BASE_URL = 'https://echodeck.avianage.in';
const PLAYER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SNOWFLAKE = /^\d{17,20}$/;
const KEY = /^ed_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/;
const TELEGRAM_TOKEN = /^\d{6,}:[A-Za-z0-9_-]{30,}$/;

export class ConfigError extends Error {}

function integer(env, name, fallback, min, max) {
  const raw = (env[name] ?? '').trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
    throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
  }
  return Number(raw);
}

function baseUrl(raw) {
  const value = (raw ?? '').trim().replace(/\/+$/, '') || DEFAULT_BASE_URL;
  let url;
  try {
    url = new URL(value);
  } catch {
    url = null;
  }
  // https only: the key would otherwise cross the network unencrypted.
  if (!url || url.protocol !== 'https:' || url.username || url.password || value !== url.origin) {
    throw new ConfigError('ECHODECK_BASE_URL must look like https://host, with no path');
  }
  return value;
}

function optionalId(env, name) {
  const value = (env[name] ?? '').trim();
  if (value && !SNOWFLAKE.test(value)) throw new ConfigError(`${name} must be a Discord id`);
  return value || null;
}

/** A comma list of Discord ids, or null when unset. */
function idList(env, name) {
  const raw = (env[name] ?? '').trim();
  if (!raw) return null;
  const ids = raw
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  // A list that names nobody is a mistake, and must not turn into "everybody".
  if (!ids.length || !ids.every((id) => SNOWFLAKE.test(id))) {
    throw new ConfigError(`${name} must be Discord ids separated by commas`);
  }
  return ids;
}

/**
 * Splits YTDLP_EXTRA_ARGS on whitespace into argv items: "--" options, each
 * followed by at most one value. A bare "--", a short option or a stray word is
 * refused, since yt-dlp would take a stray word as another URL to download.
 */
function extraArgs(raw) {
  const args = (raw ?? '').trim().split(/\s+/).filter(Boolean);
  let valueAllowed = false;
  for (const arg of args) {
    if (/^--[A-Za-z0-9]/.test(arg)) {
      valueAllowed = !arg.includes('='); // --name=value already has its value
    } else if (valueAllowed && !arg.startsWith('-')) {
      valueAllowed = false;
    } else {
      throw new ConfigError(
        'YTDLP_EXTRA_ARGS must be options starting with "--", each with at most one value and no spaces inside it',
      );
    }
  }
  return args;
}

/** Reads and checks the environment. Messages name the variable, never its value. */
export function loadConfig(env) {
  const missing = [
    'DISCORD_PLAYER_TOKEN',
    'DISCORD_GUILD_ID',
    'DISCORD_VOICE_CHANNEL_ID',
    'ECHODECK_PLAYER_KEY',
  ].filter((name) => !(env[name] ?? '').trim());
  if (missing.length) throw new ConfigError(`Missing required settings: ${missing.join(', ')}`);

  const token = env.DISCORD_PLAYER_TOKEN.trim();
  if (/\s/.test(token) || /^bot /i.test(token)) {
    throw new ConfigError('DISCORD_PLAYER_TOKEN must be the bare bot token');
  }
  for (const name of ['DISCORD_GUILD_ID', 'DISCORD_VOICE_CHANNEL_ID']) {
    if (!SNOWFLAKE.test(env[name].trim())) throw new ConfigError(`${name} must be a Discord id`);
  }
  const playerKey = env.ECHODECK_PLAYER_KEY.trim();
  if (!KEY.test(playerKey)) {
    throw new ConfigError('ECHODECK_PLAYER_KEY is not a complete EchoDeck key (ed_...)');
  }
  const controlKey = (env.ECHODECK_CONTROL_KEY ?? '').trim() || null;
  if (controlKey && !KEY.test(controlKey)) {
    throw new ConfigError('ECHODECK_CONTROL_KEY is not a complete EchoDeck key (ed_...)');
  }

  const telegramToken = (env.TELEGRAM_BOT_TOKEN ?? '').trim() || null;
  if (telegramToken && !TELEGRAM_TOKEN.test(telegramToken)) {
    throw new ConfigError('TELEGRAM_BOT_TOKEN is not a complete Telegram bot token');
  }
  const telegramUser = (env.TELEGRAM_ALLOWED_USER_ID ?? '').trim();
  if (telegramUser && !(/^[1-9]\d*$/.test(telegramUser) && Number.isSafeInteger(+telegramUser))) {
    throw new ConfigError('TELEGRAM_ALLOWED_USER_ID must be your numeric Telegram id');
  }

  let cookiesFile = (env.YTDLP_COOKIES_FILE ?? '').trim() || null;
  if (cookiesFile) {
    if (!path.isAbsolute(cookiesFile)) {
      throw new ConfigError('YTDLP_COOKIES_FILE must be an absolute path');
    }
    cookiesFile = path.resolve(cookiesFile);
    const relative = path.relative(PLAYER_DIR, cookiesFile);
    if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
      throw new ConfigError('YTDLP_COOKIES_FILE must be outside the player folder');
    }
  }

  return {
    discordToken: token,
    guildId: env.DISCORD_GUILD_ID.trim(),
    voiceChannelId: env.DISCORD_VOICE_CHANNEL_ID.trim(),
    baseUrl: baseUrl(env.ECHODECK_BASE_URL),
    playerKey,
    controlKey, // null: no slash commands
    commandChannelId: optionalId(env, 'DISCORD_COMMAND_CHANNEL_ID'),
    announceChannelId: optionalId(env, 'DISCORD_ANNOUNCE_CHANNEL_ID'), // null: the voice channel
    allowedUserIds: idList(env, 'DISCORD_ALLOWED_USER_IDS'),
    commandRateLimit: integer(env, 'COMMAND_RATE_LIMIT', 5, 1, 100),
    telegramToken, // null, or no user: no Telegram control
    telegramUserId: telegramUser ? Number(telegramUser) : null,
    // 1500 ms is 40 requests a minute, which leaves room for advances in the API's 60 per key.
    pollIntervalMs: integer(env, 'POLL_INTERVAL_MS', 1500, 1500, 60000),
    preloadAfterSeconds: integer(env, 'PRELOAD_AFTER_SECONDS', 10, 0, 3600), // 0: never
    emptyGraceSeconds: integer(env, 'EMPTY_GRACE_SECONDS', 300, 0, 86400),
    idleLeaveSeconds: integer(env, 'IDLE_LEAVE_SECONDS', 300, 60, 86400),
    queueExpireHours: integer(env, 'QUEUE_EXPIRE_HOURS', 72, 0, 8760), // 0: never
    stateDir: path.resolve(PLAYER_DIR, (env.STATE_DIR ?? '').trim() || 'state'),
    ytdlpPath: (env.YTDLP_PATH ?? '').trim() || 'yt-dlp',
    ffmpegPath: (env.FFMPEG_PATH ?? '').trim() || 'ffmpeg',
    cookiesFile,
    ytdlpExtraArgs: extraArgs(env.YTDLP_EXTRA_ARGS),
  };
}

/** Secret values, for the logger to remove. */
export const secretsOf = (config) => [
  config.discordToken,
  config.playerKey,
  config.controlKey,
  config.telegramToken,
];
