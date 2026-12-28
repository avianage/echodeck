import { fireEvent, render, screen } from '@testing-library/react';
import { QueueSection } from '@/app/components/QueueSection';

const video = (id: string) => ({
  id,
  type: 'Youtube',
  url: '',
  extractedId: '',
  title: `Title ${id}`,
  smallImg: '',
  bigImg: '',
  active: '',
  userId: 'u1',
  addedById: 'u1',
  upvotes: 0,
  haveUpvoted: false,
  playedTs: null,
});
const props = {
  queue: [video('b'), video('a')],
  currentUserId: 'u1',
  creatorId: 'u1',
  onVote: jest.fn(),
  onRemove: jest.fn(),
};

it('can be shuffled again and again', () => {
  const onShuffle = jest.fn();
  render(<QueueSection {...props} canShuffle onShuffle={onShuffle} />);
  const button = screen.getByRole('button', { name: 'Shuffle' });
  expect(button).toHaveAttribute('title', expect.stringMatching(/Upvoted songs still play first/));
  for (let i = 0; i < 3; i++) fireEvent.click(button);
  expect(onShuffle).toHaveBeenCalledTimes(3);
  expect(button).toBeEnabled();
});

it('numbers the songs in the order given, and has no button for everyone else', () => {
  render(<QueueSection {...props} canShuffle={false} onShuffle={jest.fn()} />);
  expect(screen.queryByRole('button', { name: 'Shuffle' })).toBeNull();
  const text = document.body.textContent!;
  expect(text).toMatch(/1Title b.*2Title a/);
});
