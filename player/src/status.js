// What the player is doing, as plain data, so any interface can show it.

import { cleanTitle } from './player.js';

/**
 * Takes no requests: the room is as the player last saw it. Holds no keys, links or ids.
 *
 * @param {object} deps
 * @param {import('./player.js').Player} deps.player
 * @param {{isConnected: () => boolean, humanCount: () => Promise<number>}} deps.voice
 * @param {string} deps.channelName The voice channel's name.
 * @param {number} deps.startedAt When the service started (ms since 1970).
 */
export async function getStatus({ player, voice, channelName, startedAt, now = Date.now }) {
  const room = player.state;
  return {
    /** null until EchoDeck has answered once. upToDate is false while it isn't answering. */
    room: room && {
      title: room.current ? cleanTitle(room.current.title) || 'Untitled' : null,
      isPaused: Boolean(room.current && room.isPaused),
      shuffle: room.shuffle === true, // an older EchoDeck doesn't send it
      queueLength: room.queueLength,
      upToDate: player.apiFailures === 0,
    },
    voice: {
      channelName: cleanTitle(channelName),
      connected: voice.isConnected(),
      humans: await voice.humanCount(),
    },
    uptimeSeconds: Math.floor((now() - startedAt) / 1000),
  };
}
