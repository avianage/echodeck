// The Discord side: one voice connection to one channel, one audio player.

import { PassThrough } from 'node:stream';
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';
import { spawnPipeline } from './audio.js';
import { describe } from './log.js';
import { label } from './player.js';

const READY_TIMEOUT_MS = 20000;
const START_TIMEOUT_MS = 30000; // no sound by then counts as a failure
// About 8 minutes at 128 kbit/s. When it is full, ffmpeg and yt-dlp wait.
const PRELOAD_BUFFER_BYTES = 8 * 1024 * 1024;

/** People in the channel, not counting bots (Hermes may sit there too) or this bot. */
export async function countHumans({ voiceStates, channelId, selfId, fetchMember }) {
  let humans = 0;
  for (const state of voiceStates) {
    if (state.channelId !== channelId || state.id === selfId) continue;
    const member = state.member ?? (await fetchMember(state.id).catch(() => null));
    if (member && !member.user.bot) humans += 1;
  }
  return humans;
}

export function createVoice({ client, guild, config, log, spawnImpl }) {
  let connection = null;
  let preloaded = null; // { track, pipeline, output }: ready to play, but not playing
  let current = null; // { resource, pipeline, started, finish, onStart }
  let wantPaused = false;
  const voice = { onChange: () => {} };

  const audioPlayer = createAudioPlayer({
    // Hold the track while disconnected; it carries on after a reconnect.
    behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
  });

  audioPlayer.on('stateChange', async (before, after) => {
    const playing = current;
    if (!playing) return;
    if (after.status === AudioPlayerStatus.Playing && after.resource === playing.resource) {
      if (!playing.started) {
        playing.started = true;
        playing.onStart();
      }
      if (wantPaused) audioPlayer.pause();
    }
    if (after.status === AudioPlayerStatus.Idle && before.resource === playing.resource) {
      // The stream ended. Wait for yt-dlp's exit code, so a cut-off download isn't a success.
      const endedAt = Date.now();
      await playing.pipeline.exited(5000);
      playing.finish(playing.pipeline.failed(), endedAt);
    }
  });
  audioPlayer.on('error', (err) => {
    log.warn(`Audio error: ${describe(err)}`);
    current?.finish('audio player error');
  });

  const startPipeline = (track) =>
    spawnPipeline({
      videoId: track.extractedId,
      ytdlpPath: config.ytdlpPath,
      ffmpegPath: config.ffmpegPath,
      cookiesFile: config.cookiesFile,
      extraArgs: config.ytdlpExtraArgs,
      spawnImpl,
    });

  function dropPreloaded() {
    preloaded?.pipeline.kill();
    preloaded?.output.destroy();
    preloaded = null;
  }

  Object.assign(voice, {
    isConnected: () =>
      connection !== null && connection.state.status !== VoiceConnectionStatus.Destroyed,

    humanCount: () =>
      countHumans({
        voiceStates: guild.voiceStates.cache.values(),
        channelId: config.voiceChannelId,
        selfId: client.user.id,
        fetchMember: (id) => guild.members.fetch(id),
      }),

    async join() {
      const joined = joinVoiceChannel({
        channelId: config.voiceChannelId,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true,
      });
      try {
        await entersState(joined, VoiceConnectionStatus.Ready, READY_TIMEOUT_MS);
      } catch (err) {
        joined.destroy();
        throw err;
      }
      joined.on('stateChange', async (_, state) => {
        if (state.status === VoiceConnectionStatus.Disconnected) {
          try {
            // Moving or a network blip: it reconnects by itself within seconds.
            await Promise.race([
              entersState(joined, VoiceConnectionStatus.Signalling, 5000),
              entersState(joined, VoiceConnectionStatus.Connecting, 5000),
            ]);
          } catch {
            log.warn('Voice connection lost; will rejoin');
            joined.destroy();
          }
        } else if (state.status === VoiceConnectionStatus.Destroyed && connection === joined) {
          connection = null;
          voice.onChange();
        }
      });
      joined.subscribe(audioPlayer);
      connection = joined;
      log.info('Joined the voice channel');
    },

    async leave() {
      dropPreloaded();
      const leaving = connection;
      connection = null;
      leaving?.destroy();
    },

    /** Gets a track ready, so that play() can start it at once. Replaces the last one; null: none. */
    preload(track) {
      if (track && preloaded?.track.id === track.id) return;
      dropPreloaded();
      if (!track) return;
      const pipeline = startPipeline(track);
      const output = new PassThrough({ readableHighWaterMark: PRELOAD_BUFFER_BYTES });
      const entry = { track, pipeline, output };
      preloaded = entry;
      pipeline.output.pipe(output);
      pipeline.onFailure((reason) => {
        if (preloaded !== entry) return;
        dropPreloaded();
        log.warn(`Couldn't preload ${label(track)}: ${reason}`); // play() tries it from scratch
      });
    },

    play(track, { onStart, onEnd }) {
      const ready = preloaded?.track.id === track.id ? preloaded : null;
      if (ready) preloaded = null;
      else dropPreloaded();
      const pipeline = ready?.pipeline ?? startPipeline(track);
      const resource = createAudioResource(ready?.output ?? pipeline.output, {
        inputType: StreamType.OggOpus,
      });
      const playing = { resource, pipeline, started: false, onStart };
      const timer = setTimeout(() => playing.finish('no audio after 30s'), START_TIMEOUT_MS);
      playing.finish = (failure, endedAt = Date.now()) => {
        if (current !== playing) return;
        current = null;
        clearTimeout(timer);
        pipeline.kill();
        audioPlayer.stop(true);
        if (failure) log.warn(`${label(track)} failed: ${failure}`);
        onEnd({ failed: Boolean(failure), reason: failure || null, endedAt });
      };
      playing.onStart = () => {
        clearTimeout(timer);
        onStart({ preloaded: ready !== null });
      };
      // Before sound starts, a failure ends the track at once; after, the stream end does.
      pipeline.onFailure((reason) => {
        if (!playing.started) playing.finish(reason);
      });
      current = playing;
      audioPlayer.play(resource);
    },

    stop() {
      const playing = current;
      current = null;
      playing?.pipeline.kill();
      audioPlayer.stop(true);
    },

    pause() {
      wantPaused = true;
      audioPlayer.pause();
    },

    resume() {
      wantPaused = false;
      audioPlayer.unpause();
    },
  });
  return voice;
}
