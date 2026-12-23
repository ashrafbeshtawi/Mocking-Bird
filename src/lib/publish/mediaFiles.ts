import { open, unlink } from 'fs/promises';
import os from 'os';
import path from 'path';
import { MediaFile } from '@/types/interfaces';
import { ReportLogger, MediaInfo } from './types';
import { createLogger } from '@/lib/logger';
import { getRetentionDays } from '@/lib/media/cleanup';
import { fetchMedia, findMediaTypeByExt, generateMediaId, getMediaObject, parseOwnMediaUrl } from '@/lib/media/files';

const logger = createLogger('PublishMediaFiles');

/** Why the bucket did not give us a file, for the publish report. */
function describeStoreError(status: number): string {
  return status === 404
    ? `the file is gone (uploaded files are deleted ${getRetentionDays()} days after upload)`
    : `the media store answered ${status}`;
}

const formatReadError = (filename: string, error: unknown) =>
  `Could not read "${filename}": ${error instanceof Error ? error.message : String(error)}`;

async function checkMediaFile(item: MediaInfo): Promise<MediaFile> {
  const ref = parseOwnMediaUrl(item.publicUrl);
  // HEAD: the bucket says whether the file is there and how big it is, without sending it
  const response = await getMediaObject(ref, { method: 'HEAD' });
  await response.body?.cancel();
  if (!response.ok) throw new Error(describeStoreError(response.status));
  const length = Number(response.headers.get('content-length'));
  return {
    url: item.publicUrl,
    filename: item.originalFilename,
    // parseOwnMediaUrl only accepts known extensions
    mimetype: findMediaTypeByExt(ref.ext)!.mime,
    ...(Number.isFinite(length) && length > 0 && { size: length }),
    ...(item.thumbnail && { thumbnailUrl: item.thumbnail.publicUrl }),
  };
}

/**
 * Checks that every media file of a post is still in the media bucket and
 * describes it for Facebook and X, without reading the files: Facebook fetches
 * them from their public URLs, X gets them streamed to a temporary file
 * (downloadMediaFile). All or nothing: throws for the first file that is not
 * there, naming it, so a post never goes out with fewer files than it has.
 */
export async function checkMediaFiles(media: MediaInfo[], reportLogger?: ReportLogger): Promise<MediaFile[]> {
  const files: MediaFile[] = [];
  for (const item of media) {
    reportLogger?.add(`Checking ${item.originalFilename}...`);
    let file: MediaFile;
    try {
      file = await checkMediaFile(item);
    } catch (error) {
      const message = formatReadError(item.originalFilename, error);
      reportLogger?.add(`ERROR: ${message}`);
      logger.error(message, error);
      throw new Error(message);
    }
    files.push(file);
    const size = file.size === undefined ? 'size unknown' : `${(file.size / 1024).toFixed(2)}KB`;
    reportLogger?.add(`Found ${item.originalFilename} (${file.mimetype}, ${size})`);
  }
  return files;
}

/**
 * Streams a media file from the bucket into a new temporary file, chunk by chunk,
 * and returns the file's path, for uploads that need the bytes (X). The caller
 * deletes the file. Throws with the file's name when it cannot be read, leaving
 * nothing behind.
 */
export async function downloadMediaFile(file: MediaFile): Promise<string> {
  const ext = path.extname(new URL(file.url).pathname);
  const filePath = path.join(os.tmpdir(), `mockingbird-publish-${generateMediaId()}${ext}`);
  try {
    const response = await fetchMedia(file.url);
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(describeStoreError(response.status));
    }
    const out = await open(filePath, 'wx');
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await out.write(value);
      }
    } catch (error) {
      reader.cancel().catch(() => {});
      throw error;
    } finally {
      await out.close();
    }
    return filePath;
  } catch (error) {
    await unlink(filePath).catch(() => {});
    throw new Error(formatReadError(file.filename, error));
  }
}
