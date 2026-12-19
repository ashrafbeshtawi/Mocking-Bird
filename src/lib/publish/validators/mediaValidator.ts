import { MediaFile } from '@/types/interfaces';
import { ProcessedMedia, ReportLogger, CloudinaryMediaInfo } from '../types';
import { createLogger } from '@/lib/logger';
import { fetchMedia, isOwnMediaUrl } from '@/lib/media/files';

const logger = createLogger('MediaValidator');

/**
 * Reads a media file into a buffer: our own media from the media bucket, older (Cloudinary)
 * URLs by downloading them.
 */
async function downloadToBuffer(
  url: string,
  filename: string
): Promise<{ buffer: Buffer; contentType: string }> {
  const response = await fetchMedia(url);

  if (!response.ok) {
    throw new Error(`Failed to download ${filename}: ${response.status} ${response.statusText}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  const contentType = response.headers.get('content-type') || 'application/octet-stream';

  return { buffer, contentType };
}

/**
 * Converts media info to MediaFile objects (file buffers), which Facebook and X
 * need. Our own media is read from the media bucket; older Cloudinary URLs
 * stored in drafts or history are downloaded as before.
 */
export async function processCloudinaryMedia(
  cloudinaryMedia: CloudinaryMediaInfo[],
  reportLogger?: ReportLogger
): Promise<ProcessedMedia> {
  const processedFiles: MediaFile[] = [];
  const errors: string[] = [];

  if (cloudinaryMedia.length === 0) {
    return {
      files: [],
      errors: [],
      totalFiles: 0,
      allFailed: false,
    };
  }

  reportLogger?.add(`Processing ${cloudinaryMedia.length} media files`);

  for (const media of cloudinaryMedia) {
    try {
      const isOwn = isOwnMediaUrl(media.publicUrl);
      reportLogger?.add(`${isOwn ? 'Reading' : 'Downloading'} ${media.originalFilename}...`);

      const { buffer, contentType } = await downloadToBuffer(
        media.publicUrl,
        media.originalFilename
      );

      // Our store serves the exact type; for older media derive it from the stored info
      let mimetype = contentType;
      if (!isOwn && media.resourceType === 'image') {
        mimetype = `image/${media.format || 'jpeg'}`;
      } else if (!isOwn && media.resourceType === 'video') {
        mimetype = `video/${media.format || 'mp4'}`;
      }

      processedFiles.push({
        buffer,
        filename: media.originalFilename,
        mimetype,
        ...(media.thumbnail && { thumbnailUrl: media.thumbnail.publicUrl }),
      });

      reportLogger?.add(
        `Successfully downloaded: ${media.originalFilename} (${mimetype}, ${(buffer.length / 1024).toFixed(2)}KB)`
      );
    } catch (error) {
      const errorMsg = `Failed to download ${media.originalFilename}: ${
        error instanceof Error ? error.message : 'Unknown error'
      }`;
      errors.push(errorMsg);
      logger.error(errorMsg, error);
    }
  }

  if (errors.length > 0) {
    reportLogger?.add(`WARN: Media processing errors: ${errors.join('; ')}`);
  }

  reportLogger?.add(
    `Media processing complete. Successfully processed: ${processedFiles.length}, Errors: ${errors.length}`
  );

  return {
    files: processedFiles,
    errors,
    totalFiles: cloudinaryMedia.length,
    allFailed: cloudinaryMedia.length > 0 && processedFiles.length === 0,
  };
}

/**
 * Converts CloudinaryMediaInfo to a simpler format for Instagram
 * Instagram can use URLs directly, no need to download
 */
export function getCloudinaryUrlsForInstagram(
  cloudinaryMedia: CloudinaryMediaInfo[]
): Array<{
  url: string;
  resourceType: 'image' | 'video';
  filename: string;
}> {
  return cloudinaryMedia.map((media) => ({
    url: media.publicUrl,
    resourceType: media.resourceType,
    filename: media.originalFilename,
  }));
}
