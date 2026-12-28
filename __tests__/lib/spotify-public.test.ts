/** @jest-environment node */
import { getAllSpotifyPlaylistTracks, getSpotifyTrack } from '@/app/lib/playlistResolve';
import { getSpotifyApi, getUserSpotifyApi } from '@/app/lib/spotify';
import { fetchSpotifyPlaylistPublic, fetchSpotifyTrackPublic } from '@/app/lib/spotifyPublic';
// Real embed pages, with the playlist cut to its first 3 tracks.
import pages from '../fixtures/spotify-embed.json';

jest.mock('@/lib/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('@/app/lib/spotify', () => ({ getSpotifyApi: jest.fn(), getUserSpotifyApi: jest.fn() }));

const appApi = getSpotifyApi as jest.Mock;
const userApi = getUserSpotifyApi as jest.Mock;
const fetchMock = jest.fn();
const realFetch = global.fetch;

const html = (data: unknown) =>
  `<!DOCTYPE html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script>`;
const answer = (body: string, status = 200) =>
  fetchMock.mockResolvedValue(new Response(body, { status }));
/** A playlist page with this many tracks. */
const listOf = (length: number) => {
  const page = structuredClone(pages.playlist);
  const [track] = page.props.pageProps.state.data.entity.trackList;
  page.props.pageProps.state.data.entity.trackList = Array.from({ length }, () => track);
  return html(page);
};
/** Spotify's API, with a playlist of `total` tracks. */
const officialApi = (total: number) => ({
  getPlaylist: async () => ({ body: { name: 'Official' } }),
  getPlaylistTracks: async (_id: string, { offset = 0 } = {}) => ({
    body: {
      total,
      items: Array.from({ length: Math.min(100, total - offset) }, () => ({
        track: { name: 'T', artists: [] },
      })),
    },
  }),
});
const forbidden = { getPlaylist: () => Promise.reject(new Error('Forbidden')) };

beforeEach(() => {
  jest.resetAllMocks();
  global.fetch = fetchMock;
  appApi.mockResolvedValue(null); // no credentials
});
afterAll(() => {
  global.fetch = realFetch;
});

describe('the public page', () => {
  it('gives a playlist', async () => {
    answer(html(pages.playlist));
    const playlist = await fetchSpotifyPlaylistPublic('4pXi40RqKJ5TqOM9UEd2h8');
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://open.spotify.com/embed/playlist/4pXi40RqKJ5TqOM9UEd2h8',
    );
    expect(playlist).toMatchObject({ title: 'Feeling wistful', mayHaveMore: false });
    expect(playlist!.tracks).toHaveLength(3);
    expect(playlist!.tracks[1]).toEqual({
      id: '0a1RgBxvN4gs3YAqxPI1N9',
      name: 'Labon Ko (From "Bhool Bhulaiyaa")',
      artists: [{ name: 'Pritam' }, { name: 'KK' }],
      duration_ms: 341027,
      album: { images: [] },
      external_urls: { spotify: 'https://open.spotify.com/track/0a1RgBxvN4gs3YAqxPI1N9' },
      uri: 'spotify:track:0a1RgBxvN4gs3YAqxPI1N9',
    });
  });

  it('gives a track, with images from the host the app allows, largest first', async () => {
    answer(html(pages.track));
    expect(await fetchSpotifyTrackPublic('4uLU6hMCjMI75M1A2tKUQC')).toMatchObject({
      name: 'Never Gonna Give You Up',
      artists: [{ name: 'Rick Astley' }],
      album: {
        images: [
          { url: 'https://i.scdn.co/image/ab67616d0000b273255e131abc1410833be95673' },
          { url: 'https://i.scdn.co/image/ab67616d00001e02255e131abc1410833be95673' },
          { url: 'https://i.scdn.co/image/ab67616d00004851255e131abc1410833be95673' },
        ],
      },
    });
  });

  it('keeps commas in names, and leaves out episodes and entries without a title', async () => {
    const page = structuredClone(pages.playlist);
    const list = page.props.pageProps.state.data.entity.trackList;
    list[0].subtitle = 'Tyler, The Creator,\u00a0Kali Uchis';
    list[1].uri = 'spotify:episode:abc';
    list[2].title = '';
    answer(html(page));
    const { tracks } = (await fetchSpotifyPlaylistPublic('x'))!;
    expect(tracks.map((t) => t.artists)).toEqual([
      [{ name: 'Tyler, The Creator' }, { name: 'Kali Uchis' }],
    ]);
  });

  it.each([
    ['a private or missing playlist', html(pages.notFound), 200],
    ['an HTTP error', 'Forbidden', 403],
    ['a page without data', '<html>Before you continue</html>', 200],
    ['broken JSON', '<script id="__NEXT_DATA__">{</script>', 200],
    ['another shape', html({ props: { pageProps: { state: { data: { entity: [] } } } } }), 200],
  ])('gives null for %s', async (_name, body, status) => {
    answer(body, status);
    expect(await fetchSpotifyPlaylistPublic('x')).toBeNull();
  });

  it('gives null when Spotify cannot be reached', async () => {
    fetchMock.mockRejectedValue(new Error('timeout'));
    expect(await fetchSpotifyTrackPublic('x')).toBeNull();
  });
});

describe('getAllSpotifyPlaylistTracks', () => {
  it('needs no credentials for a public playlist', async () => {
    answer(html(pages.playlist));
    expect(await getAllSpotifyPlaylistTracks('x', 'user-token')).toMatchObject({
      title: 'Feeling wistful',
      total: 3,
      truncated: false,
      error: null,
    });
    expect(appApi).not.toHaveBeenCalled();
    expect(userApi).not.toHaveBeenCalled();
  });

  it('says that a full page may not be everything', async () => {
    answer(listOf(100));
    expect(await getAllSpotifyPlaylistTracks('x')).toMatchObject({ total: 100, truncated: true });
  });

  it("gets the rest of a long playlist with the user's token, if that works", async () => {
    answer(listOf(100));
    userApi.mockReturnValueOnce(officialApi(150));
    const full = await getAllSpotifyPlaylistTracks('x', 'user-token');
    expect(full).toMatchObject({ title: 'Official', total: 150, truncated: false });
    expect(full.tracks).toHaveLength(150);

    answer(listOf(100));
    userApi.mockReturnValueOnce(forbidden);
    expect(await getAllSpotifyPlaylistTracks('x', 'user-token')).toMatchObject({
      total: 100,
      truncated: true,
      error: null,
    });
  });

  it("falls back to the user's token, then the app's credentials", async () => {
    answer(html(pages.notFound));
    userApi.mockReturnValue(officialApi(2));
    expect(await getAllSpotifyPlaylistTracks('x', 'user-token')).toMatchObject({ total: 2 });
    expect(appApi).not.toHaveBeenCalled();

    answer(html(pages.notFound));
    appApi.mockResolvedValue(officialApi(1));
    expect(await getAllSpotifyPlaylistTracks('x')).toMatchObject({ total: 1, error: null });
  });

  it('says so when nothing works, with or without credentials', async () => {
    for (const api of [null, forbidden]) {
      answer(html(pages.notFound));
      appApi.mockResolvedValue(api);
      expect(await getAllSpotifyPlaylistTracks('x')).toEqual({
        title: null,
        tracks: [],
        total: 0,
        truncated: false,
        error: "This Spotify playlist is private or couldn't be read.",
      });
    }
  });
});

describe('getSpotifyTrack', () => {
  it('uses the public page, then the API if there is one', async () => {
    answer(html(pages.track));
    expect(await getSpotifyTrack('x')).toMatchObject({ name: 'Never Gonna Give You Up' });
    expect(appApi).not.toHaveBeenCalled();

    answer(html(pages.notFound));
    expect(await getSpotifyTrack('x')).toBeNull();
    answer(html(pages.notFound));
    appApi.mockResolvedValue({ getTrack: async () => ({ body: { name: 'Official' } }) });
    expect(await getSpotifyTrack('x')).toEqual({ name: 'Official' });
  });
});
