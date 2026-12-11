import {
  mediaFileSize,
  mediaReadStream,
  mediaTypeForExt,
  parseMediaFileName,
  parseRange,
  type MediaFileRef,
} from '@/lib/media/files';

/**
 * GET/HEAD /media/<id>.<ext> — serves an uploaded file to anyone (the platforms
 * fetch it without a session; the random id is what keeps it private). Supports
 * single HTTP byte ranges, which Instagram, YouTube and TikTok use for videos.
 * The middleware does not run here: its matcher skips paths with a dot.
 */

type Params = { params: Promise<{ file: string }> };

const notFound = () => new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });

async function serve(req: Request, { params }: Params, withBody: boolean): Promise<Response> {
  const ref: MediaFileRef | null = parseMediaFileName((await params).file);
  if (!ref) return notFound();
  const size = await mediaFileSize(ref);
  if (size === null) return notFound();

  const headers: Record<string, string> = {
    'Content-Type': mediaTypeForExt(ref.ext)!.mime,
    'Accept-Ranges': 'bytes',
    // A file never changes under its id (it is only ever deleted)
    'Cache-Control': 'public, max-age=86400, immutable',
    'X-Content-Type-Options': 'nosniff',
  };

  const range = parseRange(req.headers.get('range'), size);
  if (range === 'unsatisfiable') {
    return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
  }
  if (range) {
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`;
    headers['Content-Length'] = String(range.end - range.start + 1);
    return new Response(withBody ? mediaReadStream(ref, range) : null, { status: 206, headers });
  }
  headers['Content-Length'] = String(size);
  return new Response(withBody && size > 0 ? mediaReadStream(ref) : null, { status: 200, headers });
}

export function GET(req: Request, context: Params) {
  return serve(req, context, true);
}

export function HEAD(req: Request, context: Params) {
  return serve(req, context, false);
}
