import { NextRequest, NextResponse } from 'next/server';
import type { z } from 'zod';
import { AgentQuerySchema, type AgentTrack } from '@/app/lib/agentSchemas';
import { containsTrackLink, resolveMixedTrackLines } from '@/app/lib/playlistResolve';

/** Column selection matching toAgentTrack. */
export const AGENT_TRACK_SELECT = {
  id: true,
  title: true,
  type: true,
  url: true,
  extractedId: true,
  smallImg: true,
} as const;

export function toAgentTrack(
  stream: Omit<AgentTrack, 'thumbnail'> & { id: string; smallImg: string },
) {
  const { id, title, type, url, extractedId, smallImg } = stream;
  return { id, title, type, url, extractedId, thumbnail: smallImg };
}

/** Validates the JSON body (an empty one counts as {}), or returns the error response to send. */
export async function readBody<T extends z.ZodTypeAny>(
  req: NextRequest,
  schema: T,
): Promise<z.infer<T> | NextResponse> {
  let body: unknown;
  try {
    body = JSON.parse((await req.text()) || '{}');
  } catch {
    return NextResponse.json({ message: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const { message, path } = parsed.error.issues[0];
    return NextResponse.json(
      { message: message === 'Required' ? `${path.join('.')} is required` : message },
      { status: 400 },
    );
  }
  return parsed.data;
}

/** Reads { query } from the body and resolves it, or returns the error response to send. */
export async function resolveQueryFromBody(req: NextRequest): Promise<AgentTrack | NextResponse> {
  const body = await readBody(req, AgentQuerySchema);
  if (body instanceof NextResponse) return body;
  const { query } = body;

  // The resolver would treat any other link (a playlist, say) as search text
  // and return an unrelated song, so refuse it instead.
  if (/^(https?:\/\/|www\.)/i.test(query) && !containsTrackLink(query)) {
    return NextResponse.json(
      { message: 'Unsupported link. Use a YouTube video or Spotify track URL, or search text.' },
      { status: 400 },
    );
  }

  const [track] = await resolveMixedTrackLines([query]);
  if (!track) {
    return NextResponse.json(
      { message: 'Could not find a matching track. Try a more specific query or a direct URL.' },
      { status: 404 },
    );
  }
  return track;
}
