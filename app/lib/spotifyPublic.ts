import { z } from 'zod';
import { logger } from '@/lib/logger';
import type { SpotifyTrack } from '@/types/spotify';

// Reads Spotify's public embed pages (the ones other sites show in an iframe),
// which need no account or API credentials. Private playlists aren't there.

const TIMEOUT_MS = 10_000;

/** The embed page lists at most this many of a playlist's tracks, without saying if there are more. */
export const EMBED_TRACK_LIMIT = 100;

/** The parts of a Spotify track that matching it on YouTube needs, whichever way it was read. */
export type SpotifyTrackInfo = Pick<
  SpotifyTrack,
  'id' | 'name' | 'artists' | 'duration_ms' | 'external_urls' | 'uri'
> & { album: { images: { url: string }[] } };

// As with InnerTube in playlistResolve.ts, the page is undocumented and can
// change, so everything is optional and a mismatch gives null instead of throwing.
const EmbedTrackSchema = z.object({
  uri: z.string().nullish(),
  title: z.string().nullish(),
  subtitle: z.string().nullish(), // the artists of a track in a list
  artists: z.array(z.object({ name: z.string().nullish() })).nullish(), // on a track's own page
  duration: z.number().nullish(),
  visualIdentity: z
    .object({
      image: z.array(z.object({ url: z.string(), maxWidth: z.number().nullish() })).nullish(),
    })
    .nullish(),
});

const EmbedEntitySchema = EmbedTrackSchema.extend({
  name: z.string().nullish(),
  trackList: z.array(EmbedTrackSchema).nullish(),
});

const EmbedPageSchema = z.object({
  props: z.object({
    pageProps: z.object({
      // 404 for a playlist that is private or doesn't exist; the HTTP status is 200 even so.
      status: z.number().nullish(),
      state: z
        .object({ data: z.object({ entity: EmbedEntitySchema.nullish() }).nullish() })
        .nullish(),
    }),
  }),
});

async function fetchEntity(kind: 'playlist' | 'track', id: string) {
  const failed = (problem: string) => {
    logger.warn({ kind, id, problem }, 'Could not read the Spotify embed page');
    return null;
  };
  try {
    const res = await fetch(`https://open.spotify.com/embed/${kind}/${encodeURIComponent(id)}`, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return failed(`HTTP ${res.status}`);

    const html = await res.text();
    const json = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1];
    if (!json) return failed('no data in the page (a consent page?)');

    const parsed = EmbedPageSchema.safeParse(JSON.parse(json));
    if (!parsed.success) return failed('unexpected shape (Spotify may have changed it)');
    const { status, state } = parsed.data.props.pageProps;
    return state?.data?.entity ?? failed(`no ${kind} (status ${status ?? 'unknown'})`);
  } catch (err) {
    return failed((err as Error).message);
  }
}

function toTrack(item: z.infer<typeof EmbedTrackSchema>): SpotifyTrackInfo | null {
  // Podcast episodes can be in playlists too, but have no match on YouTube.
  if (!item.title || item.uri?.startsWith('spotify:episode:')) return null;
  const id = /^spotify:track:([a-zA-Z0-9]+)$/.exec(item.uri ?? '')?.[1] ?? '';
  // Artists are separated by a comma and a no-break space, unlike the comma in
  // a name such as "Tyler, The Creator".
  const artists =
    item.artists?.map((artist) => artist.name) ?? item.subtitle?.split(',\u00a0') ?? [];
  // The app only shows Spotify images from i.scdn.co, which has the same files.
  const images = [...(item.visualIdentity?.image ?? [])]
    .sort((a, b) => (b.maxWidth ?? 0) - (a.maxWidth ?? 0))
    .flatMap(({ url }) => /\/image\/([a-zA-Z0-9]+)$/.exec(url)?.[1] ?? [])
    .map((hash) => ({ url: `https://i.scdn.co/image/${hash}` }));
  return {
    id,
    name: item.title,
    artists: artists.flatMap((name) => (name ? [{ name }] : [])),
    duration_ms: item.duration ?? 0,
    album: { images },
    external_urls: { spotify: id ? `https://open.spotify.com/track/${id}` : '' },
    uri: item.uri ?? '',
  };
}

/** A public playlist's first EMBED_TRACK_LIMIT tracks, or null if it can't be read. */
export async function fetchSpotifyPlaylistPublic(playlistId: string) {
  const entity = await fetchEntity('playlist', playlistId);
  if (!entity) return null;
  const listed = entity.trackList ?? [];
  return {
    title: entity.name || entity.title || 'Spotify Playlist',
    tracks: listed.flatMap((item) => toTrack(item) ?? []),
    mayHaveMore: listed.length >= EMBED_TRACK_LIMIT,
  };
}

/** One track, or null if it can't be read. */
export async function fetchSpotifyTrackPublic(trackId: string): Promise<SpotifyTrackInfo | null> {
  const entity = await fetchEntity('track', trackId);
  return entity && toTrack(entity);
}
