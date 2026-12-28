import { z } from 'zod';

// Request/response shapes for /api/agent/v1, shared by the routes and openapi.ts.

export const AgentQuerySchema = z.object({
  query: z
    .string()
    .trim()
    .min(1, 'query is required')
    .max(500, 'query must be at most 500 characters')
    .describe('YouTube video URL, Spotify track URL, or free-text search'),
});

export const AgentPlaylistSchema = z
  .object({
    url: z
      .string()
      .trim()
      .min(1, 'url is required')
      .max(500, 'url must be at most 500 characters')
      .describe('https YouTube or Spotify playlist URL'),
  })
  .strict();

export const AgentPlaylistResponseSchema = z.object({
  added: z.number().int(),
  skipped: z.object({
    blocked: z.number().int(),
    duplicate: z.number().int().describe('Already waiting in the queue, or repeated in the list'),
    unresolved: z.number().int().describe('No YouTube video found, or not in time'),
    queueFull: z.number().int(),
  }),
  totalFound: z
    .number()
    .int()
    .describe(
      'Tracks in the playlist (only its first 100 or so can be read). Those past the per-request limit are in neither added nor skipped',
    ),
  queueLength: z.number().int().describe('Unplayed tracks after the add'),
  titles: z.array(z.string()).describe('The first 5 titles added'),
});

export const AgentClearResponseSchema = z.object({ removed: z.number().int() });

export const AgentTrackSchema = z.object({
  title: z.string(),
  type: z.enum(['Youtube', 'Spotify']),
  url: z.string().describe('YouTube watch URL, never a direct audio URL'),
  extractedId: z.string().describe('YouTube video id'),
  thumbnail: z.string(),
});

export const AgentQueueItemSchema = AgentTrackSchema.extend({
  id: z.string(),
  upvotes: z.number().int(),
});

const ShuffleSchema = z
  .boolean()
  .describe('Whether the queue plays in random order, ignoring upvotes');

export const AgentQueueResponseSchema = z.object({
  queue: z
    .array(AgentQueueItemSchema)
    .describe(
      'In play order, unless shuffle is on: then the order says nothing about what is next',
    ),
  shuffle: ShuffleSchema,
});

export const AgentAddResponseSchema = z.object({ stream: AgentQueueItemSchema });

export const AgentResolveResponseSchema = z.object({ track: AgentTrackSchema });

export const AgentNowPlayingResponseSchema = z.object({
  nowPlaying: AgentTrackSchema.extend({
    id: z.string(),
    isPaused: z.boolean(),
    currentTime: z.number().describe('Last reported position in seconds, as of updatedAt'),
    updatedAt: z.string().datetime(),
  })
    .nullable()
    .describe('null when nothing is playing'),
  shuffle: ShuffleSchema,
});

// Strict bodies: a misspelt guard field must fail, not turn into an unguarded skip.
export const AgentSkipSchema = z
  .object({
    fromStreamId: z
      .string()
      .min(1)
      .optional()
      .describe('Only skip if this is still the current track; otherwise 409'),
  })
  .strict();

export const AgentPlaybackSchema = z.object({ action: z.enum(['pause', 'resume']) }).strict();

export const AgentShuffleSchema = z
  .object({
    enabled: z.boolean().optional().describe('Leave out to switch to the other setting'),
  })
  .strict();

export const AgentShuffleResponseSchema = z.object({ shuffle: ShuffleSchema });

/** /stop takes no options; anything in the body is a mistake. */
export const AgentStopSchema = z.object({}).strict();

export const AgentAdvanceSchema = z
  .object({
    finishedStreamId: z
      .string()
      .min(1)
      .nullable()
      .describe('The track that finished, or null to start playing when nothing is current'),
  })
  .strict();

export const AgentPlayerStateSchema = z.object({
  version: z
    .number()
    .int()
    .describe('Changes with the track, pause state, shuffle or queue. Compare for equality only'),
  current: AgentTrackSchema.omit({ url: true })
    .extend({ id: z.string() })
    .nullable()
    .describe('null when nothing is playing'),
  isPaused: z.boolean(),
  shuffle: ShuffleSchema,
  queueLength: z.number().int().describe('Unplayed tracks, including any blocked since queueing'),
  next: z
    .array(z.object({ id: z.string(), extractedId: z.string(), title: z.string() }))
    .describe(
      'Up to 5 playable tracks in play order, or only the next one while shuffle is on. Can change with the queue',
    ),
});

export const AgentStopResponseSchema = AgentPlayerStateSchema.extend({
  removed: z.number().int().describe('Unplayed tracks deleted from the queue'),
});

export const AgentConflictSchema = AgentPlayerStateSchema.extend({ message: z.string() });

export const AgentUnchangedSchema = z.object({
  version: z.number().int(),
  unchanged: z.literal(true),
});

export type AgentPlayerState = z.infer<typeof AgentPlayerStateSchema>;
export type AgentPlaylistResponse = z.infer<typeof AgentPlaylistResponseSchema>;
export type AgentStopResponse = z.infer<typeof AgentStopResponseSchema>;
export type AgentTrack = z.infer<typeof AgentTrackSchema>;
export type AgentQueueResponse = z.infer<typeof AgentQueueResponseSchema>;
export type AgentShuffleResponse = z.infer<typeof AgentShuffleResponseSchema>;
export type AgentQueueItem = z.infer<typeof AgentQueueItemSchema>;
export type AgentNowPlayingResponse = z.infer<typeof AgentNowPlayingResponseSchema>;
