import pool from '@/lib/db';
import { createLogger } from '@/lib/logger';
import {
  deleteMediaFiles,
  mediaPublicUrl,
  mediaTypeForExt,
  mediaTypeForMime,
  MediaError,
  newMediaId,
  writeMediaFile,
  type MediaFileRef,
  type MediaResourceType,
} from './files';

const logger = createLogger('MediaStore');

/** One stored upload, as recorded in the `media` table. */
export interface StoredMedia {
  id: string;
  ext: string;
  mime: string;
  size: number;
  resourceType: MediaResourceType;
  publicUrl: string;
}

/**
 * Stores an upload: writes the stream to MEDIA_DIR under a new random id, then
 * records it with its owner so account deletion and cleanup can find it.
 * Throws a MediaError (with an HTTP status) for anything we do not accept.
 */
export async function saveMedia(
  userId: number,
  body: ReadableStream<Uint8Array>,
  { mime, maxBytes, requestUrl }: { mime: string; maxBytes: number; requestUrl?: string }
): Promise<StoredMedia> {
  const type = mediaTypeForMime(mime);
  if (!type) throw new MediaError(`Unsupported file type: ${mime || 'unknown'}.`, 415);

  const ref = { id: newMediaId(), ext: type.ext };
  const size = await writeMediaFile(ref, body, { mime: type.mime, maxBytes });
  try {
    await pool.query('INSERT INTO media (id, user_id, ext, mime, size) VALUES ($1, $2, $3, $4, $5)', [
      ref.id,
      userId,
      ref.ext,
      type.mime,
      size,
    ]);
  } catch (error) {
    await deleteMediaFiles([ref]).catch(() => {});
    throw error;
  }
  logger.info('Stored media', { id: ref.id, userId, mime: type.mime, size });
  return { ...ref, mime: type.mime, size, resourceType: type.resourceType, publicUrl: mediaPublicUrl(ref, requestUrl) };
}

/** A stored upload by id, or null when there is none. */
export async function findMedia(ref: MediaFileRef): Promise<(StoredMedia & { userId: number }) | null> {
  const { rows } = await pool.query<{ id: string; ext: string; mime: string; size: string; user_id: number }>(
    'SELECT id, ext, mime, size, user_id FROM media WHERE id = $1 AND ext = $2',
    [ref.id, ref.ext]
  );
  const row = rows[0];
  const type = row && mediaTypeForExt(row.ext);
  if (!row || !type) return null;
  return {
    id: row.id,
    ext: row.ext,
    mime: row.mime,
    size: Number(row.size),
    resourceType: type.resourceType,
    publicUrl: mediaPublicUrl(row),
    userId: row.user_id,
  };
}

/**
 * Deletes every file the user uploaded. Their `media` rows go with the user row
 * (ON DELETE CASCADE); a file that fails to delete here is removed later by the
 * cleanup job as an orphan.
 */
export async function deleteUserMedia(userId: number | string): Promise<number> {
  const { rows } = await pool.query<MediaFileRef>('SELECT id, ext FROM media WHERE user_id = $1', [userId]);
  try {
    await deleteMediaFiles(rows);
  } catch (error) {
    logger.error('Failed to delete some media files of a user', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return rows.length;
}
