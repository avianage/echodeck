import { useState } from 'react';
import { Trash2, ChevronDown, ChevronUp, PlayCircle, Shuffle } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import Image from 'next/image';

interface Video {
  id: string;
  type: string;
  url: string;
  extractedId: string;
  title: string;
  smallImg: string;
  bigImg: string;
  active: string;
  userId: string;
  addedById: string;
  upvotes: number;
  haveUpvoted: boolean;
  playedTs: string | null;
}

interface QueueSectionProps {
  queue: Video[];
  currentUserId: string | null;
  creatorId: string;
  canPlayNow?: boolean;
  shuffle: boolean;
  canShuffle: boolean;
  onShuffleChange: (enabled: boolean) => Promise<void>;
  onVote: (id: string, isUpvote: boolean) => void;
  onRemove: (streamId: string) => void;
  onPlayNow?: (streamId: string) => void;
}

export function QueueSection({
  queue,
  currentUserId,
  creatorId,
  canPlayNow,
  shuffle,
  canShuffle,
  onShuffleChange,
  onVote,
  onRemove,
  onPlayNow,
}: QueueSectionProps) {
  const [votingIds, setVotingIds] = useState<Set<string>>(new Set());
  const [playingNowId, setPlayingNowId] = useState<string | null>(null);
  const [changingShuffle, setChangingShuffle] = useState(false);

  const handleShuffleClick = async () => {
    setChangingShuffle(true);
    try {
      await onShuffleChange(!shuffle);
    } finally {
      setChangingShuffle(false);
    }
  };

  const handlePlayNowClick = async (id: string) => {
    if (playingNowId) return;
    setPlayingNowId(id);
    try {
      await onPlayNow?.(id);
    } finally {
      setPlayingNowId(null);
    }
  };

  const handleVoteClick = async (id: string, isUpvote: boolean) => {
    if (votingIds.has(id)) return;
    setVotingIds((prev) => new Set(prev).add(id));
    try {
      await onVote(id, isUpvote);
    } finally {
      setVotingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-2xl font-bold text-white flex items-center gap-2">
          Upcoming{' '}
          <span className="text-sm font-normal text-gray-400 bg-gray-800 px-2 py-0.5 rounded-full">
            {queue.length}
          </span>
        </h2>
        {canShuffle && (
          <Button
            variant="ghost"
            size="sm"
            aria-pressed={shuffle}
            disabled={changingShuffle}
            onClick={handleShuffleClick}
            className={shuffle ? 'text-green-500' : 'text-gray-400'}
          >
            <Shuffle className="mr-1.5 h-4 w-4" />
            Shuffle
          </Button>
        )}
      </div>
      {shuffle && (
        <p className="text-sm text-gray-400">
          Shuffle on: songs play in random order, whatever their place or votes here.
        </p>
      )}
      {queue.length <= 0 ? (
        <Card className="bg-gray-900/30 border-gray-800 border-dashed text-white">
          <CardContent className="p-8 flex items-center justify-center opacity-50">
            Empty Queue
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3 max-h-[300px] sm:max-h-[400px] lg:max-h-[500px] overflow-y-auto pr-2 custom-scrollbar">
          {queue.map((video) => (
            <Card
              key={video.id}
              className="bg-white/5 border-white/5 hover:bg-white/10 transition-colors"
            >
              <CardContent className="p-3 flex items-center gap-4">
                <div className="w-16 h-10 sm:w-20 sm:h-12 relative flex-shrink-0">
                  {video.extractedId ? (
                    <Image
                      src={`https://img.youtube.com/vi/${video.extractedId}/mqdefault.jpg`}
                      alt={video.title}
                      fill
                      sizes="80px"
                      className="rounded object-cover"
                    />
                  ) : (
                    <div className="w-full h-full bg-gray-800 rounded" />
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <h3 className="font-semibold text-white truncate text-xs">{video.title}</h3>
                </div>
                <div className="flex items-center gap-1">
                  {canPlayNow && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={playingNowId !== null}
                      onClick={() => handlePlayNowClick(video.id)}
                      title="Play now"
                      className="h-8 w-8 p-0 text-gray-500 hover:text-green-500"
                    >
                      <PlayCircle className="h-4 w-4" />
                    </Button>
                  )}
                  {(video.addedById === currentUserId || creatorId === currentUserId) && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => onRemove(video.id)}
                      className="h-8 w-8 p-0 text-gray-500 hover:text-red-500"
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={votingIds.has(video.id)}
                    onClick={() => handleVoteClick(video.id, !video.haveUpvoted)}
                    className={`h-8 px-2 ${video.haveUpvoted ? 'text-blue-500' : 'text-gray-400'}`}
                  >
                    {video.haveUpvoted ? (
                      <ChevronDown className="h-4 w-4" />
                    ) : (
                      <ChevronUp className="h-4 w-4" />
                    )}
                    <span className="ml-1 text-xs font-bold">{video.upvotes}</span>
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
