import { createLogger } from '@/lib/logger';
import { getMediaObject, findMediaTypeByExt, parseMediaFileName, type MediaFileRef } from '@/lib/media/files';

/**
 * GET/HEAD /media/<id>.<ext> — serves an uploaded file to anyone (the platforms
 * fetch it without a session; the random id is what keeps it private). The file
 * comes from the bucket over the internal network; the bucket itself is not
 * reachable from outside. A Range header goes to the bucket as it is, which
 * answers single ranges with 206 or 416 (Instagram, YouTube and TikTok fetch
 * videos by range).
 * The middleware does not run here: its matcher skips paths with a dot.
 */

const logger = createLogger('MediaFiles');

type Params = { params: Promise<{ file: string }> };

const respondWithText = (status: number, text: string) => new Response(text, { status, headers: { 'Content-Type': 'text/plain' } });

async function serve(req: Request, { params }: Params, method: 'GET' | 'HEAD'): Promise<Response> {
  const file = (await params).file;
  let ref: MediaFileRef;
  try {
    ref = parseMediaFileName(file);
  } catch {
    return respondWithText(404, 'Not found');
  }

  let stored: Response;
  try {
    stored = await getMediaObject(ref, { method, range: req.headers.get('range') });
  } catch (error) {
    logger.error('Media storage unreachable', { file, error: error instanceof Error ? error.message : String(error) });
    return respondWithText(502, 'Media storage unavailable');
  }
  if (stored.status !== 200 && stored.status !== 206) {
    await stored.body?.cancel();
  }

  const headers = new Headers({
    'Content-Type': findMediaTypeByExt(ref.ext)!.mime,
    'Accept-Ranges': 'bytes',
    // A file never changes under its id (it is only ever deleted)
    'Cache-Control': 'public, max-age=86400, immutable',
    'X-Content-Type-Options': 'nosniff',
  });
  switch (stored.status) {
    case 200:
    case 206:
      for (const name of ['Content-Length', 'Content-Range', 'ETag', 'Last-Modified']) {
        const value = stored.headers.get(name);
        if (value) headers.set(name, value);
      }
      return new Response(method === 'GET' ? stored.body : null, { status: stored.status, headers });
    case 416:
      // The bucket's error body is dropped, so only its Content-Range is kept
      headers.set('Content-Range', stored.headers.get('Content-Range') ?? '');
      return new Response(null, { status: 416, headers });
    case 404:
      return respondWithText(404, 'Not found');
    default:
      logger.error('Unexpected answer from media storage', { file, status: stored.status });
      return respondWithText(502, 'Media storage unavailable');
  }
}

export function GET(req: Request, context: Params) {
  return serve(req, context, 'GET');
}

export function HEAD(req: Request, context: Params) {
  return serve(req, context, 'HEAD');
}
