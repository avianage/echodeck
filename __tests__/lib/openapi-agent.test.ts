/** @jest-environment node */
import { createOpenApiDocument } from '@/app/lib/openapi';

it('documents the agent routes with real schemas', () => {
  const paths = createOpenApiDocument().paths as Record<string, Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const post = paths['/api/agent/v1/queue'].post;

  expect(post.security).toEqual([{ agentApiKey: [] }]);
  expect(post.requestBody.content['application/json'].schema.required).toEqual(['query']);
  expect(
    Object.keys(
      post.responses['201'].content['application/json'].schema.properties.stream.properties,
    ),
  ).toEqual(expect.arrayContaining(['id', 'title', 'extractedId', 'thumbnail', 'upvotes']));
  expect(post.responses['429'].headers['Retry-After']).toBeDefined();

  expect(paths['/api/agent/v1/queue'].get).toBeDefined();
  expect(paths['/api/agent/v1/now-playing'].get).toBeDefined();
  expect(paths['/api/agent/v1/resolve'].post).toBeDefined();
  expect(paths['/api/agent/v1/playback'].post).toBeDefined();
  expect(paths['/api/agent/v1/player/advance'].post).toBeDefined();

  const playlist = paths['/api/agent/v1/queue/playlist'].post;
  expect(playlist.requestBody.content['application/json'].schema).toMatchObject({
    required: ['url'],
    additionalProperties: false,
  });
  expect(
    Object.keys(playlist.responses['201'].content['application/json'].schema.properties),
  ).toEqual(['added', 'skipped', 'totalFound', 'queueLength', 'titles']);
  expect(paths['/api/agent/v1/queue'].delete.responses['200']).toBeDefined();
  expect(paths['/api/agent/v1/stop'].post.requestBody.required).toBe(false);

  expect(paths['/api/agent/v1/shuffle'].post.requestBody.required).toBe(false);

  const remove = paths['/api/agent/v1/queue/{id}'].delete;
  expect(remove.parameters).toMatchObject([{ name: 'id', in: 'path', required: true }]);
  expect(remove.responses['204'].content).toBeUndefined();

  const skip = paths['/api/agent/v1/skip'].post;
  expect(skip.requestBody.required).toBe(false);
  expect(Object.keys(skip.responses['409'].content['application/json'].schema.properties)).toEqual(
    expect.arrayContaining(['message', 'version', 'current', 'next']),
  );
  expect(paths['/api/agent/v1/player-state'].get.parameters).toMatchObject([
    { name: 'sinceVersion', in: 'query', required: false },
  ]);
});
