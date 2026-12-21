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

export const AgentQueueResponseSchema = z.object({ queue: z.array(AgentQueueItemSchema) });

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
    .describe('Changes with the track, pause state or queue. Compare for equality only'),
  current: AgentTrackSchema.omit({ url: true })
    .extend({ id: z.string() })
    .nullable()
    .describe('null when nothing is playing'),
  isPaused: z.boolean(),
  queueLength: z.number().int().describe('Unplayed tracks, including any blocked since queueing'),
  next: z
    .array(z.object({ id: z.string(), title: z.string() }))
    .describe('Up to 5 playable tracks in play order'),
});

export const AgentConflictSchema = AgentPlayerStateSchema.extend({ message: z.string() });

export const AgentUnchangedSchema = z.object({
  version: z.number().int(),
  unchanged: z.literal(true),
});

export type AgentPlayerState = z.infer<typeof AgentPlayerStateSchema>;
export type AgentTrack = z.infer<typeof AgentTrackSchema>;
export type AgentQueueItem = z.infer<typeof AgentQueueItemSchema>;
export type AgentNowPlayingResponse = z.infer<typeof AgentNowPlayingResponseSchema>;
