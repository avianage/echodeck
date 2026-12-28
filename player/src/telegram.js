// Controls the music from a private Telegram chat with one person. It asks
// Telegram for messages (long polling), so nothing has to reach this machine.

import { setTimeout as delay } from 'node:timers/promises';
import {
  DESCRIPTIONS,
  MAX_QUERY_LENGTH,
  TOO_FAST,
  createActions,
  createRateLimit,
  runAction,
} from './actions.js';
import { describe, redact } from './log.js';
import { cleanTitle } from './player.js';

const POLL_SECONDS = 30; // how long Telegram holds a request open while there is no message
const TIMEOUT_MS = 10000;
const MAX_BACKOFF_MS = 60000;
const TYPING_MS = 4000; // Telegram shows "typing" for 5 seconds

export class TelegramError extends Error {
  constructor(message, { status = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'TelegramError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

const sleepFor = (ms, signal) => delay(ms, undefined, { signal });

/**
 * Returns call(method, params), which gives Telegram's result or throws a
 * TelegramError. After a 429, every call first waits until Telegram allows it.
 *
 * The token is part of the URL, so an error from fetch is never passed on.
 */
export function createTelegramApi({ token, fetchImpl = fetch, sleep = sleepFor, now = Date.now }) {
  let blockedUntil = 0;

  return async function call(method, params = {}, { timeoutMs = TIMEOUT_MS, signal } = {}) {
    const wait = blockedUntil - now();
    if (wait > 0) await sleep(wait, signal);

    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, timeoutMs);
    signal?.addEventListener('abort', abort);
    if (signal?.aborted) abort();
    let response;
    let body = null;
    try {
      response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        redirect: 'manual', // it could take the token to another host
        signal: controller.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
      });
      const text = await response.text();
      try {
        body = JSON.parse(text);
      } catch {
        // Not JSON (a proxy error page, say): handled below.
      }
    } catch (err) {
      if (controller.signal.aborted) throw new TelegramError('Telegram timed out');
      const code = /^[A-Z_]+$/.exec(err?.cause?.code ?? '')?.[0];
      throw new TelegramError(`Telegram unreachable${code ? ` (${code})` : ''}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
    if (response.ok && body?.ok === true) return body.result;

    const { status } = response;
    const description = typeof body?.description === 'string' ? body.description : '';
    const seconds = body?.parameters?.retry_after;
    const retryAfterMs = status === 429 && seconds > 0 ? seconds * 1000 : null;
    if (retryAfterMs) blockedUntil = now() + retryAfterMs;
    const detail = redact(description, [token]).slice(0, 200);
    const hint = status === 401 || status === 404 ? '. Check TELEGRAM_BOT_TOKEN' : '';
    throw new TelegramError(`HTTP ${status}${detail ? `: ${detail}` : ''}${hint}`, {
      status,
      retryAfterMs,
    });
  };
}

/** Reads the text after a command, or returns null if it isn't usable. */
const textArg = (key) => (text) =>
  text && text.length <= MAX_QUERY_LENGTH ? { [key]: text } : null;
/** "on", "off" or nothing, which means switch. */
const switchArg = (text) => {
  const word = text.toLowerCase();
  if (word === '') return {};
  return word === 'on' || word === 'off' ? { enabled: word === 'on' } : null;
};
const positionArg = (text) => (/^0*[1-9]\d{0,5}$/.test(text) ? { position: Number(text) } : null);

// action: its name in actions.js, if that differs.
// isSlow: EchoDeck may need up to 30 s, so show "typing" and don't hold up other commands.
const COMMANDS = {
  play: { usage: '<song link or search words>', args: textArg('query'), isSlow: true },
  playlist: { usage: '<playlist link>', args: textArg('url'), isSlow: true },
  queue: {},
  now: { action: 'nowplaying' },
  status: {},
  skip: {},
  pause: {},
  resume: {},
  shuffle: { usage: '[on|off]', args: switchArg },
  remove: { usage: '<number in /queue>', args: positionArg },
  clear: {},
  stop: {},
};
const ALIASES = { nowplaying: 'now', start: 'help' }; // Telegram sends /start in a new chat

const describeCommand = (name) => DESCRIPTIONS[COMMANDS[name].action ?? name];
const usageOf = (name) => `/${name}${COMMANDS[name].usage ? ` ${COMMANDS[name].usage}` : ''}`;

/** The command menu for setMyCommands. */
export const MENU = [
  ...Object.keys(COMMANDS).map((name) => ({ command: name, description: describeCommand(name) })),
  { command: 'help', description: 'List the commands' },
];

const HELP = [
  'Commands:',
  ...Object.keys(COMMANDS).map((name) => `${usageOf(name)} - ${describeCommand(name)}`),
  '/help - List the commands',
].join('\n');

/** Replies have no parse_mode, so only the characters and the length need care. */
const FORMAT = {
  song: (track) => `"${cleanTitle(track.title) || 'Untitled'}"`,
  text: cleanTitle,
};

/** The text of a message sent by this user in their private chat with the bot, or null. */
function textFrom(update, userId) {
  const message = update?.message; // an edited message is in edited_message
  if (message?.chat?.type !== 'private' || message.chat.id !== userId) return null;
  if (message.from?.id !== userId || typeof message.text !== 'string') return null;
  return message.text.trim();
}

/** Splits "/name@bot text". The name is null if it isn't one of ours. */
function parse(text) {
  const [, word = '', rest = ''] = /^\/(\w+)(?:@\w+)?(?:\s+([^]*))?$/.exec(text) ?? [];
  const lower = word.toLowerCase();
  const name = Object.hasOwn(ALIASES, lower) ? ALIASES[lower] : lower;
  const known = name === 'help' || Object.hasOwn(COMMANDS, name);
  return { name: known ? name : null, rest: rest.trim() };
}

/** Returns a function that answers one message. It never throws. */
function createResponder({ call, control, player, status, config, log, sleep, now }) {
  const actions = createActions({ control, player, status, format: FORMAT, now });
  const withinLimit = createRateLimit({ limit: config.commandRateLimit, now });
  const chatId = config.telegramUserId; // a private chat has its user's id

  async function send(text) {
    const message = { chat_id: chatId, text, link_preview_options: { is_disabled: true } };
    try {
      await call('sendMessage', message);
    } catch (err) {
      // A 429 means it wasn't sent. After other errors it may have been.
      if (!err.retryAfterMs) throw err;
      await call('sendMessage', message);
    }
  }

  /** Shows "typing" until the signal aborts. Only a nicety, so failing is fine. */
  async function showTyping(signal) {
    try {
      while (!signal.aborted) {
        await call('sendChatAction', { chat_id: chatId, action: 'typing' }, { signal });
        await sleep(TYPING_MS, signal);
      }
    } catch {
      // Done, or Telegram refused.
    }
  }

  async function run({ name, rest }) {
    if (!withinLimit(chatId)) return { outcome: 'refused', text: TOO_FAST };
    if (!name) return { outcome: 'refused', text: "I don't know that command. See /help." };
    player.onActivity();
    if (name === 'help') return { outcome: 'ok', text: HELP };

    const { action = name, args: read, isSlow } = COMMANDS[name];
    const args = read ? read(rest) : {};
    if (!args) return { outcome: 'refused', text: `Use it like this: ${usageOf(name)}` };

    const done = new AbortController();
    if (isSlow) void showTyping(done.signal);
    try {
      return await runAction({ actions, name: action, args: { ...args, userId: chatId }, log });
    } finally {
      done.abort();
    }
  }

  return async (request) => {
    const startedAt = now();
    // Never the text itself: it holds what people searched for and links.
    const label = request.name ? `/${request.name}` : 'message';
    let outcome = 'unanswered';
    try {
      const result = await run(request);
      await send(result.text);
      outcome = result.outcome;
    } catch (err) {
      log.warn(`Couldn't answer Telegram ${label}: ${describe(err)}`);
    }
    log.info(`Telegram ${label}: ${outcome}, ${now() - startedAt} ms`);
  };
}

/**
 * Answers Telegram messages until the signal aborts, if it is set up. Never
 * rejects: whatever happens to Telegram, the music goes on.
 *
 * @param {object} deps
 * @param {ReturnType<import('./api.js').createControlApi> | null} deps.control
 * @param {import('./player.js').Player} deps.player
 * @param {() => ReturnType<import('./status.js').getStatus>} deps.status
 * @param {AbortSignal} deps.signal
 */
export async function startTelegram({
  control,
  player,
  status,
  config,
  log,
  signal,
  fetchImpl = fetch,
  sleep = sleepFor,
  now = Date.now,
}) {
  const { telegramToken: token, telegramUserId: userId } = config;
  if (!token && !userId) return;
  const missing = [
    [token, 'TELEGRAM_BOT_TOKEN'],
    [userId, 'TELEGRAM_ALLOWED_USER_ID'],
    [control, 'ECHODECK_CONTROL_KEY'],
  ].filter(([value]) => !value);
  if (missing.length) {
    log.warn(`Telegram control is off: set ${missing.map(([, name]) => name).join(' and ')} too`);
    return;
  }

  const call = createTelegramApi({ token, fetchImpl, sleep, now });
  const respond = createResponder({ call, control, player, status, config, log, sleep, now });
  log.info('Telegram control is on');
  call('setMyCommands', { commands: MENU }, { signal }).catch((err) => {
    if (!signal.aborted) log.warn(`Couldn't set the Telegram command menu: ${describe(err)}`);
  });

  let offset = null; // the first update not seen yet
  let failures = 0;
  let reported = null; // the last problem logged, so a long outage isn't logged every minute

  async function poll() {
    // Commands sent while the player was off are out of date: start by skipping
    // them. -1 asks for only the newest, and Telegram forgets those before it.
    const skipping = offset === null;
    const seconds = skipping ? 0 : POLL_SECONDS;
    const updates = await call(
      'getUpdates',
      { offset: skipping ? -1 : offset, timeout: seconds, allowed_updates: ['message'] },
      { timeoutMs: seconds * 1000 + TIMEOUT_MS, signal },
    );
    if (!Array.isArray(updates) || !updates.every((u) => Number.isInteger(u?.update_id))) {
      throw new TelegramError('Telegram sent unexpected updates');
    }
    offset ??= 0;
    for (const update of updates) {
      offset = update.update_id + 1;
      if (skipping) continue;
      const text = textFrom(update, userId);
      if (text === null) continue;
      const request = parse(text);
      const answered = respond(request);
      // In order, so /pause and /resume can't overtake each other.
      if (!COMMANDS[request.name]?.isSlow) await answered;
    }
  }

  while (!signal.aborted) {
    try {
      await poll();
      if (reported) log.info('Telegram is answering again');
      failures = 0;
      reported = null;
    } catch (err) {
      if (signal.aborted) return;
      failures += 1;
      const wait = err.retryAfterMs ?? Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (failures - 1));
      const problem = describe(err);
      if (problem !== reported) log.warn(`Telegram polling failed, retrying: ${problem}`);
      reported = problem;
      await sleep(wait, signal).catch(() => {}); // aborted
    }
  }
}
