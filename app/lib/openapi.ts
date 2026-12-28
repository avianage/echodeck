import {
  extendZodWithOpenApi,
  OpenAPIRegistry,
  OpenApiGeneratorV31,
} from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import {
  AgentAddResponseSchema,
  AgentAdvanceSchema,
  AgentClearResponseSchema,
  AgentConflictSchema,
  AgentNowPlayingResponseSchema,
  AgentPlaybackSchema,
  AgentPlayerStateSchema,
  AgentPlaylistResponseSchema,
  AgentPlaylistSchema,
  AgentQuerySchema,
  AgentQueueResponseSchema,
  AgentResolveResponseSchema,
  AgentShuffleResponseSchema,
  AgentShuffleSchema,
  AgentSkipSchema,
  AgentStopResponseSchema,
  AgentStopSchema,
  AgentUnchangedSchema,
} from '@/app/lib/agentSchemas';
import type { ApiKeyScope } from '@/app/lib/apiKeyCrypto';

extendZodWithOpenApi(z);

type ApiMethod = 'get' | 'post' | 'patch' | 'delete';
type AuthMode = 'public' | 'session' | 'bearerOrSession';

type ApiRoute = {
  method: ApiMethod;
  path: string;
  auth: AuthMode;
  summary: string;
  requestSchema?: 'genericJson';
  params?: string[];
  query?: string[];
};

export function isApiDocsEnabled() {
  return process.env.NODE_ENV !== 'production' || process.env.ENABLE_API_DOCS === 'true';
}

const ErrorResponse = z
  .object({
    message: z.string().optional(),
    error: z.string().optional(),
  })
  .passthrough()
  .openapi('ErrorResponse');

const SuccessResponse = z.record(z.unknown()).openapi('SuccessResponse');
const GenericRequest = z.record(z.unknown()).openapi('GenericRequest');

const routes: ApiRoute[] = [
  {
    method: 'post',
    path: '/api/admin/assign-creator',
    auth: 'session',
    summary: 'Assign or revoke creator role',
    requestSchema: 'genericJson',
  },
  {
    method: 'post',
    path: '/api/admin/ban',
    auth: 'session',
    summary: 'Apply or remove platform restrictions',
    requestSchema: 'genericJson',
  },
  {
    method: 'delete',
    path: '/api/admin/delete-user',
    auth: 'session',
    summary: 'Delete a user as an owner',
    requestSchema: 'genericJson',
  },
  {
    method: 'get',
    path: '/api/admin/maintenance',
    auth: 'public',
    summary: 'Read maintenance mode',
  },
  {
    method: 'post',
    path: '/api/admin/maintenance',
    auth: 'session',
    summary: 'Update maintenance mode',
    requestSchema: 'genericJson',
  },
  {
    method: 'get',
    path: '/api/admin/streams',
    auth: 'session',
    summary: 'List streams for admins',
  },
  { method: 'get', path: '/api/admin/users', auth: 'session', summary: 'List users for admins' },
  {
    method: 'post',
    path: '/api/auth/disconnect-provider',
    auth: 'session',
    summary: 'Disconnect a linked auth provider',
    requestSchema: 'genericJson',
  },
  {
    method: 'get',
    path: '/api/auth/link-provider',
    auth: 'public',
    summary: 'Verify an account-linking token',
    query: ['token', 'email', 'provider'],
  },
  {
    method: 'post',
    path: '/api/auth/send-link-verification',
    auth: 'public',
    summary: 'Send account-link verification email',
    requestSchema: 'genericJson',
  },
  {
    method: 'get',
    path: '/api/auth/spotify-callback',
    auth: 'public',
    summary: 'Handle Spotify OAuth callback',
    query: ['code', 'state'],
  },
  {
    method: 'get',
    path: '/api/auth/spotify-connect',
    auth: 'session',
    summary: 'Start Spotify account connection',
  },
  {
    method: 'post',
    path: '/api/auth/spotify-disconnect',
    auth: 'session',
    summary: 'Disconnect Spotify account',
  },
  {
    method: 'get',
    path: '/api/auth/{nextauth}',
    auth: 'public',
    summary: 'NextAuth catch-all route',
    params: ['nextauth'],
  },
  {
    method: 'post',
    path: '/api/auth/{nextauth}',
    auth: 'public',
    summary: 'NextAuth catch-all route',
    params: ['nextauth'],
    requestSchema: 'genericJson',
  },
  {
    method: 'get',
    path: '/api/friends/activity',
    auth: 'session',
    summary: 'Read friend activity',
  },
  {
    method: 'post',
    path: '/api/friends/request',
    auth: 'session',
    summary: 'Send a friend request',
    requestSchema: 'genericJson',
  },
  {
    method: 'get',
    path: '/api/friends/requests',
    auth: 'session',
    summary: 'List friend requests',
  },
  {
    method: 'post',
    path: '/api/friends/respond',
    auth: 'session',
    summary: 'Respond to a friend request',
    requestSchema: 'genericJson',
  },
  {
    method: 'get',
    path: '/api/friends/status',
    auth: 'session',
    summary: 'Read friendship status',
    query: ['userId'],
  },
  { method: 'get', path: '/api/health', auth: 'public', summary: 'Health check' },
  {
    method: 'get',
    path: '/api/streams',
    auth: 'session',
    summary: 'List queued streams',
    query: ['creatorId', 'resetAccess'],
  },
  {
    method: 'post',
    path: '/api/streams',
    auth: 'session',
    summary: 'Create a stream queue item',
    requestSchema: 'genericJson',
  },
  {
    method: 'get',
    path: '/api/streams/access',
    auth: 'session',
    summary: 'List stream access requests',
    query: ['creatorId'],
  },
  {
    method: 'post',
    path: '/api/streams/access',
    auth: 'session',
    summary: 'Request, approve, or reject stream access',
    requestSchema: 'genericJson',
  },
  {
    method: 'post',
    path: '/api/streams/ban',
    auth: 'session',
    summary: 'Restrict a stream viewer',
    requestSchema: 'genericJson',
  },
  {
    method: 'post',
    path: '/api/streams/block',
    auth: 'session',
    summary: 'Block a video',
    requestSchema: 'genericJson',
  },
  {
    method: 'post',
    path: '/api/streams/clear',
    auth: 'session',
    summary: 'Clear own stream queue',
  },
  {
    method: 'post',
    path: '/api/streams/downvote',
    auth: 'session',
    summary: 'Remove an upvote',
    requestSchema: 'genericJson',
  },
  {
    method: 'post',
    path: '/api/streams/fix-video',
    auth: 'session',
    summary: 'Replace a restricted video',
    requestSchema: 'genericJson',
  },
  {
    method: 'post',
    path: '/api/streams/heartbeat',
    auth: 'session',
    summary: 'Update or read stream heartbeat',
    requestSchema: 'genericJson',
  },
  {
    method: 'post',
    path: '/api/streams/metadata',
    auth: 'session',
    summary: 'Update stream metadata',
    requestSchema: 'genericJson',
  },
  {
    method: 'delete',
    path: '/api/streams/metadata',
    auth: 'session',
    summary: 'Stop current stream metadata',
  },
  {
    method: 'post',
    path: '/api/streams/moderator',
    auth: 'session',
    summary: 'Promote or demote stream moderator',
    requestSchema: 'genericJson',
  },
  { method: 'get', path: '/api/streams/next', auth: 'session', summary: 'Advance to next stream' },
  {
    method: 'post',
    path: '/api/streams/playlist',
    auth: 'session',
    summary: 'Resolve playlist contents',
    requestSchema: 'genericJson',
  },
  {
    method: 'get',
    path: '/api/streams/proxy',
    auth: 'public',
    summary: 'Proxy an allowed media URL',
    query: ['url'],
  },
  { method: 'get', path: '/api/streams/public', auth: 'public', summary: 'List public streams' },
  {
    method: 'get',
    path: '/api/streams/recommendations',
    auth: 'public',
    summary: 'Get stream recommendations',
    query: ['videoId', 'title'],
  },
  {
    method: 'post',
    path: '/api/streams/remove',
    auth: 'session',
    summary: 'Remove a stream from queue',
    requestSchema: 'genericJson',
  },
  {
    method: 'get',
    path: '/api/streams/resolve',
    auth: 'session',
    summary: 'Resolve stream playback URL',
    query: ['videoId'],
  },
  {
    method: 'get',
    path: '/api/streams/restricted',
    auth: 'session',
    summary: 'List restricted stream users',
    query: ['creatorId'],
  },
  {
    method: 'get',
    path: '/api/streams/search',
    auth: 'session',
    summary: 'Search streams',
    query: ['q'],
  },
  {
    method: 'patch',
    path: '/api/streams/shuffle',
    auth: 'session',
    summary: 'Turn shuffle on or off in a room',
    requestSchema: 'genericJson',
  },
  {
    method: 'post',
    path: '/api/streams/sync',
    auth: 'session',
    summary: 'Sync current stream state',
    requestSchema: 'genericJson',
  },
  {
    method: 'post',
    path: '/api/streams/upvote',
    auth: 'session',
    summary: 'Create an upvote',
    requestSchema: 'genericJson',
  },
  {
    method: 'get',
    path: '/api/streams/viewers',
    auth: 'session',
    summary: 'List stream viewers',
    query: ['creatorId'],
  },
  {
    method: 'get',
    path: '/api/streams/{streamId}/events',
    auth: 'session',
    summary: 'Open stream event feed',
    params: ['streamId'],
  },
  {
    method: 'patch',
    path: '/api/streams/{streamId}/visibility',
    auth: 'session',
    summary: 'Update stream visibility',
    params: ['streamId'],
    requestSchema: 'genericJson',
  },
  {
    method: 'get',
    path: '/api/user/check-username',
    auth: 'public',
    summary: 'Check username availability',
    query: ['username'],
  },
  {
    method: 'delete',
    path: '/api/user/delete',
    auth: 'session',
    summary: 'Delete the authenticated user account',
  },
  {
    method: 'post',
    path: '/api/user/delete',
    auth: 'session',
    summary: 'Delete the authenticated user account',
  },
  { method: 'get', path: '/api/user/favorites', auth: 'session', summary: 'List favorite users' },
  {
    method: 'post',
    path: '/api/user/favorites',
    auth: 'session',
    summary: 'Toggle favorite user',
    requestSchema: 'genericJson',
  },
  { method: 'get', path: '/api/user/me', auth: 'session', summary: 'Read current user' },
  { method: 'get', path: '/api/user/privacy', auth: 'session', summary: 'Read privacy settings' },
  {
    method: 'post',
    path: '/api/user/privacy',
    auth: 'session',
    summary: 'Update privacy settings',
    requestSchema: 'genericJson',
  },
  {
    method: 'get',
    path: '/api/user/profile',
    auth: 'session',
    summary: 'Read authenticated profile',
  },
  {
    method: 'get',
    path: '/api/user/public/{username}',
    auth: 'public',
    summary: 'Read public user profile',
    params: ['username'],
  },
  {
    method: 'get',
    path: '/api/user/search',
    auth: 'public',
    summary: 'Search users',
    query: ['q'],
  },
  {
    method: 'post',
    path: '/api/user/setup',
    auth: 'session',
    summary: 'Complete user setup',
    requestSchema: 'genericJson',
  },
  {
    method: 'post',
    path: '/api/user/update-displayname',
    auth: 'session',
    summary: 'Update display name',
    requestSchema: 'genericJson',
  },
  {
    method: 'post',
    path: '/api/user/update-image',
    auth: 'session',
    summary: 'Update profile image',
    requestSchema: 'genericJson',
  },
  {
    method: 'post',
    path: '/api/user/update-username',
    auth: 'session',
    summary: 'Update username',
    requestSchema: 'genericJson',
  },
];

type AgentRoute = {
  method: 'get' | 'post' | 'delete';
  path: string;
  scope: ApiKeyScope;
  summary: string;
  params?: z.AnyZodObject;
  query?: z.AnyZodObject;
  body?: { schema: z.ZodTypeAny; optional?: boolean };
  success: { status: '200' | '201' | '204'; description: string; schema?: z.ZodTypeAny };
  /** Route-specific errors; a plain string uses the generic error body. */
  errors?: Record<string, string | { description: string; schema: z.ZodTypeAny }>;
};

const agentRoutes: AgentRoute[] = [
  {
    method: 'get',
    path: '/api/agent/v1/queue',
    scope: 'queue:read',
    summary: "List unplayed tracks in the key's own room, in play order unless shuffle is on",
    success: { status: '200', description: 'Queue', schema: AgentQueueResponseSchema },
  },
  {
    method: 'post',
    path: '/api/agent/v1/queue',
    scope: 'queue:add',
    summary: "Resolve a track and add it to the key's own room",
    body: { schema: AgentQuerySchema },
    success: { status: '201', description: 'Track added', schema: AgentAddResponseSchema },
    errors: {
      '400': 'Invalid body, unsupported link, blocked video or full queue',
      '404': 'No matching track',
    },
  },
  {
    method: 'delete',
    path: '/api/agent/v1/queue',
    scope: 'queue:remove',
    summary: "Remove every unplayed track from the key's own room, except the current one",
    success: {
      status: '200',
      description: 'Number of tracks removed; 0 if the queue was already empty',
      schema: AgentClearResponseSchema,
    },
  },
  {
    method: 'post',
    path: '/api/agent/v1/queue/playlist',
    scope: 'queue:add',
    summary: "Add a YouTube or Spotify playlist to the key's own room, as much as fits",
    body: { schema: AgentPlaylistSchema },
    success: {
      status: '201',
      description: 'What was added and skipped; added can be 0',
      schema: AgentPlaylistResponseSchema,
    },
    errors: {
      '400': 'Invalid body, unsupported link or full queue',
      '404': 'Playlist private, empty or unavailable',
      '503': 'Loading the playlist took too long; nothing was added',
    },
  },
  {
    method: 'delete',
    path: '/api/agent/v1/queue/{id}',
    scope: 'queue:remove',
    summary: "Remove an unplayed track from the key's own room",
    params: z.object({ id: z.string() }),
    success: { status: '204', description: 'Track removed' },
    errors: { '404': 'No such unplayed track in this room' },
  },
  {
    method: 'get',
    path: '/api/agent/v1/now-playing',
    scope: 'queue:read',
    summary: "Read the current track in the key's own room",
    success: {
      status: '200',
      description: 'Current track, or null when nothing is playing',
      schema: AgentNowPlayingResponseSchema,
    },
  },
  {
    method: 'post',
    path: '/api/agent/v1/resolve',
    scope: 'queue:read',
    summary: 'Resolve a query to track metadata without queueing it',
    body: { schema: AgentQuerySchema },
    success: { status: '200', description: 'Best match', schema: AgentResolveResponseSchema },
    errors: { '400': 'Invalid body or unsupported link', '404': 'No matching track' },
  },
  {
    method: 'post',
    path: '/api/agent/v1/skip',
    scope: 'playback:control',
    summary: 'Advance to the next track, or to nothing when the queue is empty',
    body: { schema: AgentSkipSchema, optional: true },
    success: { status: '200', description: 'New state', schema: AgentPlayerStateSchema },
    errors: {
      '400': 'Invalid body',
      '409': {
        description: 'fromStreamId is no longer the current track; nothing changed',
        schema: AgentConflictSchema,
      },
    },
  },
  {
    method: 'post',
    path: '/api/agent/v1/stop',
    scope: 'playback:control',
    summary: 'End the current track and empty the queue; safe to repeat',
    body: { schema: AgentStopSchema, optional: true },
    success: { status: '200', description: 'New state', schema: AgentStopResponseSchema },
    errors: { '400': 'Invalid body' },
  },
  {
    method: 'post',
    path: '/api/agent/v1/playback',
    scope: 'playback:control',
    summary: 'Pause or resume the current track',
    body: { schema: AgentPlaybackSchema },
    success: { status: '200', description: 'New state', schema: AgentPlayerStateSchema },
    errors: {
      '400': 'Invalid body',
      '409': { description: 'Nothing is playing', schema: AgentConflictSchema },
    },
  },
  {
    method: 'post',
    path: '/api/agent/v1/shuffle',
    scope: 'playback:control',
    summary: 'Turn shuffle on or off, or toggle it; it stays that way until changed',
    body: { schema: AgentShuffleSchema, optional: true },
    success: { status: '200', description: 'New setting', schema: AgentShuffleResponseSchema },
    errors: { '400': 'Invalid body' },
  },
  {
    method: 'get',
    path: '/api/agent/v1/player-state',
    scope: 'player:state',
    summary: 'Poll the player state',
    query: z.object({
      sinceVersion: z
        .number()
        .int()
        .optional()
        .describe('Last version seen; returns { version, unchanged: true } if it still matches'),
    }),
    success: {
      status: '200',
      description: 'Full state, or a short reply when unchanged',
      schema: z.union([AgentPlayerStateSchema, AgentUnchangedSchema]),
    },
    errors: { '400': 'Invalid sinceVersion' },
  },
  {
    method: 'post',
    path: '/api/agent/v1/player/advance',
    scope: 'player:state',
    summary: 'Report that a track finished; safe to repeat',
    body: { schema: AgentAdvanceSchema },
    success: {
      status: '200',
      description: 'State after advancing, or the unchanged state if already advanced',
      schema: AgentPlayerStateSchema,
    },
    errors: { '400': 'Invalid body' },
  },
];

function registerAgentRoutes(registry: OpenAPIRegistry) {
  const json = (schema: z.ZodTypeAny) => ({ 'application/json': { schema } });
  const error = (description: string, schema: z.ZodTypeAny = ErrorResponse) => ({
    description,
    content: json(schema),
  });

  for (const { success, body, errors = {}, ...route } of agentRoutes) {
    registry.registerPath({
      method: route.method,
      path: route.path,
      summary: route.summary,
      description: `Requires an API key with scope \`${route.scope}\`.`,
      tags: ['agent'],
      security: [{ agentApiKey: [] }],
      request: {
        params: route.params,
        query: route.query,
        body: body && { required: !body.optional, content: json(body.schema) },
      },
      responses: {
        [success.status]: {
          description: success.description,
          ...(success.schema ? { content: json(success.schema) } : {}),
        },
        ...Object.fromEntries(
          Object.entries(errors).map(([status, e]) => [
            status,
            typeof e === 'string' ? error(e) : error(e.description, e.schema),
          ]),
        ),
        '401': error('Missing, invalid or revoked API key, or banned owner'),
        '403': error('API key lacks the required scope, or its owner is not a creator'),
        '429': {
          ...error('Per-key rate limit exceeded'),
          headers: {
            'Retry-After': {
              description: 'Seconds until the limit resets',
              schema: { type: 'integer' as const },
            },
          },
        },
        '500': error('Internal error'),
      },
    });
  }
}

function securityFor(auth: AuthMode): Record<string, string[]>[] {
  if (auth === 'public') return [];
  if (auth === 'session') return [{ sessionCookie: [] }];
  return [{ bearerAuth: [] }, { sessionCookie: [] }];
}

function buildParameters(route: ApiRoute) {
  return [
    ...(route.params ?? []).map((name) => ({
      name,
      in: 'path' as const,
      required: true,
      schema: { type: 'string' as const },
    })),
    ...(route.query ?? []).map((name) => ({
      name,
      in: 'query' as const,
      required: false,
      schema: { type: 'string' as const },
    })),
  ];
}

export function createOpenApiDocument() {
  const registry = new OpenAPIRegistry();

  registry.register('ErrorResponse', ErrorResponse);
  registry.register('SuccessResponse', SuccessResponse);
  registry.register('GenericRequest', GenericRequest);
  registry.registerComponent('securitySchemes', 'bearerAuth', {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
  });
  registry.registerComponent('securitySchemes', 'agentApiKey', {
    type: 'http',
    scheme: 'bearer',
    description: 'Agent API key (ed_<prefix>_<secret>), created with scripts/agent-key.ts.',
  });
  registry.registerComponent('securitySchemes', 'sessionCookie', {
    type: 'apiKey',
    in: 'cookie',
    name: 'next-auth.session-token',
    description:
      'NextAuth session cookie. In production this may be __Secure-next-auth.session-token.',
  });

  for (const route of routes) {
    const successStatus = route.method === 'post' ? '200' : '200';
    registry.registerPath({
      method: route.method,
      path: route.path,
      summary: route.summary,
      tags: [route.path.split('/')[2] || 'api'],
      security: securityFor(route.auth),
      parameters: buildParameters(route),
      request: route.requestSchema
        ? {
            body: {
              required: true,
              content: {
                'application/json': {
                  schema: GenericRequest,
                },
              },
            },
          }
        : undefined,
      responses: {
        [successStatus]: {
          description: 'Successful response',
          content: {
            'application/json': {
              schema: SuccessResponse,
            },
          },
        },
        '201': {
          description: 'Resource created',
          content: {
            'application/json': {
              schema: SuccessResponse,
            },
          },
        },
        '204': {
          description: 'Successful response with no content',
        },
        '400': {
          description: 'Bad request or validation error',
          content: {
            'application/json': {
              schema: ErrorResponse,
            },
          },
        },
        '401': {
          description: 'Unauthenticated',
          content: {
            'application/json': {
              schema: ErrorResponse,
            },
          },
        },
        '403': {
          description: 'Forbidden',
          content: {
            'application/json': {
              schema: ErrorResponse,
            },
          },
        },
        '404': {
          description: 'Not found',
          content: {
            'application/json': {
              schema: ErrorResponse,
            },
          },
        },
      },
    });
  }

  registerAgentRoutes(registry);

  const generator = new OpenApiGeneratorV31(registry.definitions);
  return generator.generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'EchoDeck API',
      version: '0.2.0',
      description: 'Basic OpenAPI 3.1 documentation for EchoDeck Next.js API routes.',
    },
    servers: [{ url: process.env.NEXTAUTH_URL || 'http://localhost:3000' }],
  });
}
