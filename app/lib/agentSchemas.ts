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

export type AgentTrack = z.infer<typeof AgentTrackSchema>;
export type AgentQueueItem = z.infer<typeof AgentQueueItemSchema>;
export type AgentNowPlayingResponse = z.infer<typeof AgentNowPlayingResponseSchema>;
