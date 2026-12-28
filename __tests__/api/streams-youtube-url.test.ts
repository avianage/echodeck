/** @jest-environment node */
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/streams/route';
import { prismaClient } from '@/app/lib/db';
import { getSpotifyTrack } from '@/app/lib/playlistResolve';

jest.mock('next-auth', () => ({
  getServerSession: jest.fn().mockResolvedValue({ user: { id: 'u1', email: 'u@example.test' } }),
}));
jest.mock('@/app/lib/auth', () => ({ authOptions: {} }));
jest.mock('@/app/lib/db', () => ({
  prismaClient: {
    user: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 'u1', platformRole: 'CREATOR', isPublic: true }),
    },
    blockedVideo: { findUnique: jest.fn().mockResolvedValue(null) },
    stream: {
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(async ({ data }) => ({ id: 's1', ...data })),
    },
  },
}));
jest.mock('@/app/lib/getSessionRole', () => ({
  getStreamRole: jest.fn().mockResolvedValue('CREATOR'),
}));
jest.mock('@/app/lib/permissions', () => ({ hasPermission: () => true }));
jest.mock('@/app/lib/roomState', () => ({ notifyRoomChanged: jest.fn() }));
jest.mock('@/app/lib/playlistResolve', () => ({ getSpotifyTrack: jest.fn() }));
jest.mock('@/app/lib/ytdlp', () => ({ resolveVideoUrl: jest.fn().mockResolvedValue(null) }));
jest.mock('@/lib/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('youtube-search-api', () => ({
  GetVideoDetails: jest.fn().mockResolvedValue({ title: 'A song' }),
  GetListByKeyword: jest.fn().mockResolvedValue({ items: [{ id: 'dQw4w9WgXcQ' }] }),
}));

const ID = 'dQw4w9WgXcQ';

const add = (url: string) =>
  POST(
    new NextRequest('http://localhost/api/streams', {
      method: 'POST',
      body: JSON.stringify({ creatorId: 'u1', url }),
    }),
  );

it('queues a Spotify track without a connected Spotify account', async () => {
  const url = 'https://open.spotify.com/track/abc';
  (getSpotifyTrack as jest.Mock).mockResolvedValueOnce({
    name: 'Song',
    artists: [{ name: 'X' }, { name: 'Y' }],
    album: { images: [] },
  });
  expect((await add(url)).status).toBe(201);
  expect((prismaClient.stream.create as jest.Mock).mock.lastCall[0].data).toMatchObject({
    url,
    title: 'Song by X, Y',
    extractedId: ID,
    type: 'Spotify',
  });

  (getSpotifyTrack as jest.Mock).mockResolvedValueOnce(null);
  const res = await add(url);
  expect(res.status).toBe(400);
  expect((await res.json()).message).toMatch(/couldn't be read/);
});

it.each([
  `https://music.youtube.com/watch?v=${ID}&si=abc`,
  `https://youtu.be/${ID}`,
  `https://www.youtube.com/watch?v=${ID}`,
])('queues %s under the canonical YouTube URL', async (url) => {
  const res = await add(url);
  expect(res.status).toBeLessThan(300);
  expect((prismaClient.stream.create as jest.Mock).mock.lastCall[0].data).toMatchObject({
    url: `https://www.youtube.com/watch?v=${ID}`,
    extractedId: ID,
    type: 'Youtube',
  });
});
