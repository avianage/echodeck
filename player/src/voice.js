// The Discord side: one voice connection to one channel, one audio player.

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

export function createVoice({ client, guild, config, log }) {
  let connection = null;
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
      await playing.pipeline.exited(5000);
      playing.finish(playing.pipeline.failed());
    }
  });
  audioPlayer.on('error', (err) => {
    log.warn(`Audio error: ${describe(err)}`);
    current?.finish('audio player error');
  });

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
      const leaving = connection;
      connection = null;
      leaving?.destroy();
    },

    play(track, { onStart, onEnd }) {
      const pipeline = spawnPipeline({
        videoId: track.extractedId,
        ytdlpPath: config.ytdlpPath,
        ffmpegPath: config.ffmpegPath,
        cookiesFile: config.cookiesFile,
        extraArgs: config.ytdlpExtraArgs,
      });
      const resource = createAudioResource(pipeline.output, { inputType: StreamType.OggOpus });
      const playing = { resource, pipeline, started: false, onStart };
      const timer = setTimeout(() => playing.finish('no audio after 30s'), START_TIMEOUT_MS);
      playing.finish = (failure) => {
        if (current !== playing) return;
        current = null;
        clearTimeout(timer);
        pipeline.kill();
        audioPlayer.stop(true);
        if (failure) log.warn(`${label(track)} failed: ${failure}`);
        onEnd({ failed: Boolean(failure), reason: failure || null });
      };
      playing.onStart = () => {
        clearTimeout(timer);
        onStart();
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
