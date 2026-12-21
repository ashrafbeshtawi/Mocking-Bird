import { MediaFile } from '@/types/interfaces';
import { ProcessedMedia, ReportLogger, MediaInfo } from '../types';
import { createLogger } from '@/lib/logger';
import { fetchMedia } from '@/lib/media/files';

const logger = createLogger('MediaValidator');

/**
 * Reads the media files from the media bucket into buffers, which Facebook and X
 * need. A file that cannot be read is reported in `errors`.
 */
export async function readMediaFiles(
  media: MediaInfo[],
  reportLogger?: ReportLogger
): Promise<ProcessedMedia> {
  const processedFiles: MediaFile[] = [];
  const errors: string[] = [];

  if (media.length === 0) {
    return {
      files: [],
      errors: [],
      totalFiles: 0,
      allFailed: false,
    };
  }

  reportLogger?.add(`Processing ${media.length} media files`);

  for (const item of media) {
    try {
      reportLogger?.add(`Reading ${item.originalFilename}...`);
      const response = await fetchMedia(item.publicUrl);
      if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      const mimetype = response.headers.get('content-type') || 'application/octet-stream';

      processedFiles.push({
        buffer,
        filename: item.originalFilename,
        mimetype,
        ...(item.thumbnail && { thumbnailUrl: item.thumbnail.publicUrl }),
      });

      reportLogger?.add(`Read ${item.originalFilename} (${mimetype}, ${(buffer.length / 1024).toFixed(2)}KB)`);
    } catch (error) {
      const errorMsg = `Failed to read ${item.originalFilename}: ${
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
    totalFiles: media.length,
    allFailed: media.length > 0 && processedFiles.length === 0,
  };
}
