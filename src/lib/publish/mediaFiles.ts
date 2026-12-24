import { MediaFile } from '@/types/interfaces';
import { ReportLogger, MediaInfo } from './types';
import { createLogger } from '@/lib/logger';
import { getRetentionDays } from '@/lib/media/cleanup';
import { fetchMedia } from '@/lib/media/files';

const logger = createLogger('PublishMediaFiles');

async function readMediaFile(item: MediaInfo): Promise<MediaFile> {
  const response = await fetchMedia(item.publicUrl);
  if (response.status === 404) {
    throw new Error(`the file is gone (uploaded files are deleted ${getRetentionDays()} days after upload)`);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`the media store answered ${response.status}`);
  }
  return {
    buffer: Buffer.from(await response.arrayBuffer()),
    filename: item.originalFilename,
    // fetchMedia sets the type of every file it returns
    mimetype: response.headers.get('content-type')!,
    publicId: item.publicId,
    ...(item.thumbnail && { thumbnailUrl: item.thumbnail.publicUrl }),
  };
}

/**
 * Reads the media files from the media bucket into buffers, which Facebook and X
 * need. All or nothing: throws for the first file that cannot be read, naming it,
 * so a post never goes out with fewer files than it has.
 */
export async function readMediaFiles(media: MediaInfo[], reportLogger?: ReportLogger): Promise<MediaFile[]> {
  const files: MediaFile[] = [];
  for (const item of media) {
    reportLogger?.add(`Reading ${item.originalFilename}...`);
    let file: MediaFile;
    try {
      file = await readMediaFile(item);
    } catch (error) {
      const message = `Could not read "${item.originalFilename}": ${error instanceof Error ? error.message : String(error)}`;
      reportLogger?.add(`ERROR: ${message}`);
      logger.error(message, error);
      throw new Error(message);
    }
    files.push(file);
    reportLogger?.add(`Read ${item.originalFilename} (${file.mimetype}, ${(file.buffer.length / 1024).toFixed(2)}KB)`);
  }
  return files;
}
