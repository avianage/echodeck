import { NextRequest, NextResponse } from 'next/server';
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

/** Reads { query } from the body and resolves it, or returns the error response to send. */
export async function resolveQueryFromBody(req: NextRequest): Promise<AgentTrack | NextResponse> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ message: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = AgentQuerySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ message: parsed.error.issues[0].message }, { status: 400 });
  }
  const { query } = parsed.data;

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
