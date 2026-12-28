/** @jest-environment node */
import {
  containsTrackLink,
  fetchYouTubePlaylist,
  resolveMixedTrackLines,
} from '@/app/lib/playlistResolve';
import { PLAYLIST_REGEX, YT_REGEX } from '@/app/lib/utils';

jest.mock('@/lib/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const ID = 'dQw4w9WgXcQ';
const realFetch = global.fetch;

afterEach(() => {
  global.fetch = realFetch;
});

function mockFetch(body: unknown) {
  const mock = jest.fn().mockResolvedValue({ ok: true, json: async () => body });
  global.fetch = mock;
  return mock;
}

describe('YT_REGEX', () => {
  it.each([
    `https://music.youtube.com/watch?v=${ID}`,
    `https://music.youtube.com/watch?v=${ID}&si=abc`,
    `http://music.youtube.com/watch?v=${ID}`,
    `music.youtube.com/watch?v=${ID}`,
    `https://www.youtube.com/watch?v=${ID}`,
    `https://youtube.com/watch?v=${ID}`,
    `https://m.youtube.com/watch?v=${ID}`,
    `https://youtu.be/${ID}?si=abc`,
  ])('takes the video id from %s', (url) => {
    expect(url.match(YT_REGEX)?.[1]).toBe(ID);
  });

  it.each([
    'https://music.youtube.com/playlist?list=PL1',
    'https://music.youtube.com/watch?v=short',
    `https://evilmusic.youtube.com/watch?v=${ID}`,
    `https://music.youtube.com.evil.test/watch?v=${ID}`,
    `https://evil.test/music.youtube.com/watch?v=${ID}`,
  ])('refuses %s', (url) => {
    expect(url).not.toMatch(YT_REGEX);
  });
});

it('still sees the playlist in a YouTube Music track link that has one', () => {
  const url = `https://music.youtube.com/watch?v=${ID}&list=PL_1-2`;
  expect(url.match(PLAYLIST_REGEX)?.[1]).toBe('PL_1-2');
});

it('resolves a YouTube Music track inside pasted text to the canonical URL', async () => {
  const fetchMock = mockFetch({ title: 'A song' });
  const line = `A song - https://music.youtube.com/watch?v=${ID}&si=abc`;
  expect(containsTrackLink(line)).toBe(true);
  expect(await resolveMixedTrackLines([line])).toEqual([
    expect.objectContaining({
      extractedId: ID,
      title: 'A song',
      url: `https://www.youtube.com/watch?v=${ID}`,
    }),
  ]);
  expect(fetchMock.mock.calls[0][0]).toContain('/oembed?');
});

it('returns null for a radio mix, which YouTube answers with only an alert', async () => {
  mockFetch({
    alerts: [{ alertRenderer: { type: 'ERROR', text: { runs: [{ text: 'unviewable' }] } } }],
  });
  expect(await fetchYouTubePlaylist(`RD${ID}`)).toBeNull();
});

describe('fetchYouTubePlaylist', () => {
  // Trimmed from real InnerTube browse responses.
  const browseResponse = (items: unknown[], extra: object) => ({
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: items } }] },
              },
            },
          },
        ],
      },
    },
    ...extra,
  });

  it('reads the lockupViewModel shape, and an album title from the metadata', async () => {
    const thumbnail = 'https://i.ytimg.com/vi/fa5IWHDbftI/hqdefault.jpg';
    const lockup = {
      contentId: 'fa5IWHDbftI',
      contentImage: { thumbnailViewModel: { image: { sources: [{ url: thumbnail }] } } },
      metadata: { lockupMetadataViewModel: { title: { content: 'One More Time' } } },
    };
    mockFetch(
      browseResponse(
        [
          { lockupViewModel: lockup },
          { lockupViewModel: { ...lockup, contentId: undefined } },
          { continuationItemViewModel: { trigger: 'CONTINUATION_TRIGGER_ON_ITEM_SHOWN' } },
        ],
        {
          header: { playlistHeaderRenderer: { title: { simpleText: 'Album - Discovery' } } },
          metadata: { playlistMetadataRenderer: { title: 'Album - Discovery' } },
        },
      ),
    );
    expect(await fetchYouTubePlaylist('OLAK5uy_x')).toEqual({
      title: 'Album - Discovery',
      videos: [
        {
          id: 'fa5IWHDbftI',
          title: 'One More Time',
          thumbnail,
          duration: '',
          url: 'https://www.youtube.com/watch?v=fa5IWHDbftI',
        },
      ],
    });
  });

  it('reads the older playlistVideoRenderer shape', async () => {
    const thumbnail = 'https://i.ytimg.com/vi/bF59HAZxxt4/hqdefault.jpg';
    const video = {
      videoId: 'bF59HAZxxt4',
      title: { runs: [{ text: 'Ay Hairathe (Lofi Flip)' }] },
      thumbnail: { thumbnails: [{ url: thumbnail, width: 168, height: 94 }] },
    };
    mockFetch(
      browseResponse(
        [
          {
            playlistVideoListRenderer: {
              contents: [
                { playlistVideoRenderer: video },
                { playlistVideoRenderer: { ...video, videoId: undefined } },
                { continuationItemRenderer: { trigger: 'CONTINUATION_TRIGGER_ON_ITEM_SHOWN' } },
              ],
            },
          },
        ],
        { metadata: { playlistMetadataRenderer: { title: 'YedeChale SL' } } },
      ),
    );
    expect(await fetchYouTubePlaylist('PLFDUQFP-TxB4')).toEqual({
      title: 'YedeChale SL',
      videos: [
        {
          id: 'bF59HAZxxt4',
          title: 'Ay Hairathe (Lofi Flip)',
          thumbnail,
          duration: '',
          url: 'https://www.youtube.com/watch?v=bF59HAZxxt4',
        },
      ],
    });
  });
});
