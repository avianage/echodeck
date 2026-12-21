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
});
