import { NextResponse } from 'next/server';
import { getAuthUserId } from '@/lib/api-auth';
import { createLogger } from '@/lib/logger';
import { saveMedia } from '@/lib/media/store';
import { MediaError, THUMBNAIL_MAX_BYTES, THUMBNAIL_MIME, maxBytesFor, mediaTypeForMime } from '@/lib/media/files';

const logger = createLogger('MediaUploadAPI');

const MB = 1024 * 1024;

/**
 * POST /api/media/upload — stores one file on our server.
 *
 * The body is the raw file (not multipart), streamed to disk as it arrives; its
 * Content-Type is the file's type and `X-File-Name` (URI-encoded) its name.
 * `?kind=thumbnail` uploads a video's custom thumbnail (JPEG, max 2 MB).
 *
 * The middleware does not run for this path (see src/middleware.ts): Next.js
 * would otherwise buffer the body for it and cut it off at 10 MB. The route
 * authenticates the session itself.
 */
export async function POST(req: Request) {
  const userId = await getAuthUserId();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const mime = (req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  const type = mediaTypeForMime(mime);
  if (!type) {
    return NextResponse.json({ error: `Unsupported file type: ${mime || 'unknown'}. Upload an image or a video.` }, { status: 415 });
  }

  const isThumbnail = new URL(req.url).searchParams.get('kind') === 'thumbnail';
  if (isThumbnail && type.mime !== THUMBNAIL_MIME) {
    return NextResponse.json({ error: 'Thumbnails must be JPEG images.' }, { status: 415 });
  }
  const maxBytes = isThumbnail ? THUMBNAIL_MAX_BYTES : maxBytesFor(type.resourceType);

  const declaredSize = Number(req.headers.get('content-length'));
  if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
    return NextResponse.json({ error: `The file is larger than ${Math.round(maxBytes / MB)} MB.` }, { status: 413 });
  }
  if (!req.body) {
    return NextResponse.json({ error: 'The file is empty.' }, { status: 400 });
  }

  let originalFilename = 'upload';
  try {
    originalFilename = decodeURIComponent(req.headers.get('x-file-name') ?? '') || originalFilename;
  } catch {
    // keep the default for a malformed name
  }

  try {
    const media = await saveMedia(Number(userId), req.body, {
      mime: type.mime,
      maxBytes,
      requestUrl: req.url,
      declaredSize: Number.isFinite(declaredSize) && declaredSize > 0 ? declaredSize : undefined,
    });
    return NextResponse.json(
      {
        publicId: media.id,
        publicUrl: media.publicUrl,
        resourceType: media.resourceType,
        format: media.ext,
        bytes: media.size,
        originalFilename,
      },
      { status: 201 }
    );
  } catch (error) {
    if (error instanceof MediaError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    logger.error('Upload failed', { userId, error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ error: 'The upload failed. Please try again.' }, { status: 500 });
  }
}
