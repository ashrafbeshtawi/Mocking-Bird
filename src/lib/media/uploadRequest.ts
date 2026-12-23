import { NextResponse } from 'next/server';
import { createLogger } from '@/lib/logger';
import { MediaError, getMaxBytes, findMediaTypeByMime } from './files';
import { saveMedia } from './store';

const logger = createLogger('MediaUploadAPI');

const MB = 1024 * 1024;

/**
 * Answers an upload request: stores the file in its body for the user that
 * `authenticate` returns. The body is the raw file (not multipart), checked as it
 * streams in; its Content-Type is the file's type and `X-File-Name` (URI-encoded)
 * its name. Only the app's own limits apply: a supported image or video type and
 * its size limit (MEDIA_MAX_IMAGE_MB / MEDIA_MAX_VIDEO_MB).
 *
 * `authenticate` runs after the header checks, so a one-time upload link is not
 * used up by a request that is refused anyway; it throws a 401 MediaError when
 * there is no user.
 */
export async function receiveMediaUpload(req: Request, authenticate: () => Promise<number>): Promise<NextResponse> {
  const mime = (req.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  const type = findMediaTypeByMime(mime);
  if (!type) {
    return NextResponse.json({ error: `Unsupported file type: ${mime || 'unknown'}. Upload an image or a video.` }, { status: 415 });
  }

  const maxBytes = getMaxBytes(type.resourceType);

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

  let userId: number | undefined;
  try {
    userId = await authenticate();
    const media = await saveMedia(userId, req.body, {
      mime: type.mime,
      maxBytes,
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
