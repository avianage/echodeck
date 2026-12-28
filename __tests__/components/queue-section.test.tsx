import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueueSection } from '@/app/components/QueueSection';

const props = {
  queue: [],
  currentUserId: 'u1',
  creatorId: 'u1',
  onVote: jest.fn(),
  onRemove: jest.fn(),
};

it('lets whoever may shuffle switch it to the other setting', async () => {
  const onShuffleChange = jest.fn().mockResolvedValue(undefined);
  const { rerender } = render(
    <QueueSection {...props} shuffle={false} canShuffle onShuffleChange={onShuffleChange} />,
  );
  expect(screen.queryByText(/random order/)).toBeNull();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Shuffle' })));
  expect(onShuffleChange).toHaveBeenLastCalledWith(true);

  rerender(<QueueSection {...props} shuffle canShuffle onShuffleChange={onShuffleChange} />);
  expect(screen.getByRole('button', { name: 'Shuffle' })).toHaveAttribute('aria-pressed', 'true');
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Shuffle' })));
  expect(onShuffleChange).toHaveBeenLastCalledWith(false);
});

it('tells everyone else that the order is random, without a button', () => {
  render(<QueueSection {...props} shuffle canShuffle={false} onShuffleChange={jest.fn()} />);
  expect(screen.getByText(/songs play in random order/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Shuffle' })).toBeNull();
});
