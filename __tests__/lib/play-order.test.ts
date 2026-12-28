import { PLAY_ORDER, comparePlayOrder, shuffled } from '@/app/lib/playOrder';

const track = (id: string, upvotes = 0, position: number | null = null, createdAt = 0) => ({
  id,
  upvotes,
  position,
  createdAt: new Date(createdAt),
});
const ids = (tracks: { id: string }[]) => tracks.map((t) => t.id).join('');

it('orders by votes, then position with none last, then age, then id', () => {
  expect(PLAY_ORDER.map((rule) => Object.keys(rule)[0])).toEqual([
    'upvotes',
    'position',
    'createdAt',
    'id',
  ]);
  const inOrder = [
    track('a', 2, 9, 9),
    track('b', 1, null, 9),
    track('c', 0, 1, 9),
    track('d', 0, 2, 1),
    track('e', 0, null, 3), // added after the shuffle
    track('f', 0, null, 4),
    track('g', 0, null, 4),
  ];
  expect(ids([...inOrder].reverse().sort(comparePlayOrder))).toBe('abcdefg');
});

describe('shuffled', () => {
  it('gives every track once, in an order that is always new', () => {
    for (const size of [2, 3, 10]) {
      const tracks = Array.from({ length: size }, (_, i) => track(String.fromCharCode(97 + i)));
      for (let i = 0; i < 200; i++) {
        const { positions, playOrder } = shuffled(tracks);
        expect(ids(positions).split('').sort().join('')).toBe(ids(tracks));
        expect(playOrder).toEqual(positions);
        expect(ids(playOrder)).not.toBe(ids(tracks));
      }
    }
  });

  it('keeps upvoted tracks first, and still changes the rest', () => {
    const tracks = [track('a', 3), track('b', 1), track('c'), track('d')];
    for (let i = 0; i < 50; i++) expect(ids(shuffled(tracks).playOrder)).toBe('abdc');
  });

  it('keeps an order that votes alone decide', () => {
    const { positions, playOrder } = shuffled([track('a', 2), track('b', 1)]);
    expect(ids(playOrder)).toBe('ab');
    expect(positions).toHaveLength(2);
    expect(shuffled([]).playOrder).toEqual([]);
  });
});
