import {
  fetchYouTubePlaylist,
  getAllSpotifyPlaylistTracks,
  mapWithConcurrency,
  resolveYouTubeMatch,
} from '@/app/lib/playlistResolve';
import { PLAYLIST_REGEX, SPOTIFY_PLAYLIST_REGEX } from '@/app/lib/utils';
import { positiveIntEnv } from '@/app/lib/apiKey';

const TIMEOUT_MS = 20_000;
const SEARCH_CONCURRENCY = 5;
const VIDEO_ID = /^[a-zA-Z0-9_-]{11}$/;
const YOUTUBE_HOSTS = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'];

export type PlaylistLink = { source: 'Youtube' | 'Spotify'; id: string };

export interface PlaylistTrack {
  extractedId: string;
  title: string;
  thumbnail: string;
  type: 'Youtube' | 'Spotify';
}

export type LoadedPlaylist =
  | { ok: true; totalFound: number; tracks: PlaylistTrack[]; unresolved: number }
  | { ok: false; reason: 'timeout' | 'unavailable'; message: string };

/** Recognises an https YouTube or Spotify playlist link; null for anything else. */
export function parsePlaylistUrl(text: string): PlaylistLink | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;

  // The YouTube pattern only looks at the query, so check the host as well.
  if (YOUTUBE_HOSTS.includes(url.hostname) || url.hostname === 'youtu.be') {
    const id = PLAYLIST_REGEX.exec(url.search)?.[1];
    return id ? { source: 'Youtube', id } : null;
  }
  const id = SPOTIFY_PLAYLIST_REGEX.exec(url.href)?.[1];
  return id ? { source: 'Spotify', id } : null;
}

/** Shares one time limit between several steps. Work that loses the race is left to finish unused. */
function startDeadline(ms: number) {
  const state = { expired: false };
  let timer: NodeJS.Timeout;
  const expiry = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      state.expired = true;
      resolve(null);
    }, ms);
  });
  return {
    state,
    /** The work's result, or null once time is up. */
    race: <T>(work: Promise<T>) => Promise.race([work, expiry]),
    clear: () => clearTimeout(timer),
  };
}

const TIMED_OUT = {
  ok: false,
  reason: 'timeout',
  message: 'Loading the playlist took too long. Try again.',
} as const;

const unavailable = (message: string) => ({ ok: false, reason: 'unavailable', message }) as const;

/**
 * Loads a playlist's first tracks as YouTube videos, within TIMEOUT_MS. Spotify
 * tracks still being matched by then count as unresolved.
 */
export async function loadPlaylist(link: PlaylistLink): Promise<LoadedPlaylist> {
  const maxTracks = positiveIntEnv('AGENT_PLAYLIST_MAX_TRACKS', 50);
  const deadline = startDeadline(TIMEOUT_MS);
  try {
    if (link.source === 'Youtube') {
      const playlist = await deadline.race(fetchYouTubePlaylist(link.id));
      if (deadline.state.expired) return TIMED_OUT;
      if (!playlist?.videos.length) {
        return unavailable('Could not load this YouTube playlist. It may be private or empty.');
      }
      const considered = playlist.videos.slice(0, maxTracks);
      const tracks = considered
        .filter((video) => VIDEO_ID.test(video.id))
        .map(({ id, title, thumbnail }) => ({
          extractedId: id,
          title,
          thumbnail,
          type: 'Youtube' as const,
        }));
      return {
        ok: true,
        totalFound: playlist.videos.length,
        tracks,
        unresolved: considered.length - tracks.length,
      };
    }

    // Each Spotify track needs its own YouTube search, hence the separate limit.
    // 50 take about 7 seconds.
    const limit = Math.min(maxTracks, positiveIntEnv('AGENT_PLAYLIST_MAX_SPOTIFY_TRACKS', 50));
    const playlist = await deadline.race(
      getAllSpotifyPlaylistTracks(link.id, undefined, { maxTracks: limit }),
    );
    if (!playlist) return TIMED_OUT;
    if (playlist.error || !playlist.tracks.length) {
      return unavailable(playlist.error || 'This Spotify playlist is empty.');
    }

    const considered = playlist.tracks.slice(0, limit);
    const matches = await mapWithConcurrency(considered, SEARCH_CONCURRENCY, async (item) => {
      const track = item?.track;
      if (!track?.name || deadline.state.expired) return null;
      const artists = (track.artists ?? []).map((artist) => artist.name).join(', ');
      const match = await deadline.race(resolveYouTubeMatch(`${track.name} ${artists}`.trim()));
      if (!match?.id) return null;
      return {
        extractedId: match.id,
        title: artists ? `${track.name} by ${artists}` : track.name,
        thumbnail: match.thumbnail || track.album?.images?.[0]?.url || '',
        type: 'Spotify' as const,
      };
    });
    const tracks = matches.filter((match) => match !== null);
    return {
      ok: true,
      totalFound: Math.max(playlist.total, considered.length),
      tracks,
      unresolved: considered.length - tracks.length,
    };
  } finally {
    deadline.clear();
  }
}
