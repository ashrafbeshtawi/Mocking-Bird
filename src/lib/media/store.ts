import pool from '@/lib/db';
import { createLogger } from '@/lib/logger';
import {
  deleteMediaFiles,
  mediaPublicUrl,
  mediaTypeForExt,
  mediaTypeForMime,
  MediaError,
  maxUserBytes,
  newMediaId,
  writeMediaFile,
  type MediaFileRef,
  type MediaResourceType,
} from './files';

const logger = createLogger('MediaStore');

const MB = 1024 * 1024;

/** One stored upload, as recorded in the `media` table. */
export interface StoredMedia {
  id: string;
  ext: string;
  mime: string;
  size: number;
  resourceType: MediaResourceType;
  publicUrl: string;
}

/** Bytes the user has stored right now. */
export async function userMediaBytes(userId: number): Promise<number> {
  const { rows } = await pool.query<{ total: string }>(
    'SELECT COALESCE(SUM(size), 0) AS total FROM media WHERE user_id = $1',
    [userId]
  );
  return Number(rows[0]?.total ?? 0);
}

const quotaMessage = (quota: number) =>
  `This file would take your media storage over its ${Math.round(quota / MB)} MB limit. ` +
  'Uploads no draft uses are removed after a few days; delete drafts you no longer need or try again later.';

// Records the file only while the user's total, this file included, stays within
// the quota: uploads running in parallel each passed the check before streaming,
// so the last one to finish is refused here instead of going over.
// The casts are necessary: $2 and $5 occur in the select list and in the WHERE
// clause, and without a type Postgres deduces a different one at each place.
const INSERT_WITHIN_QUOTA_SQL = `
  INSERT INTO media (id, user_id, ext, mime, size)
  SELECT $1::text, $2::integer, $3::text, $4::text, $5::bigint
  WHERE (SELECT COALESCE(SUM(size), 0) FROM media WHERE user_id = $2::integer) + $5::bigint <= $6::bigint`;

/**
 * Stores an upload: writes the stream to MEDIA_DIR under a new random id, then
 * records it with its owner so account deletion and cleanup can find it.
 * Refuses with 413 what would take the user over MEDIA_MAX_USER_MB, before
 * streaming when `declaredSize` already tells, otherwise as soon as the stream
 * passes what is left. Throws a MediaError (with an HTTP status) for anything we
 * do not accept.
 */
export async function saveMedia(
  userId: number,
  body: ReadableStream<Uint8Array>,
  {
    mime,
    maxBytes,
    requestUrl,
    declaredSize,
  }: { mime: string; maxBytes: number; requestUrl?: string; declaredSize?: number }
): Promise<StoredMedia> {
  const type = mediaTypeForMime(mime);
  if (!type) throw new MediaError(`Unsupported file type: ${mime || 'unknown'}.`, 415);

  const quota = maxUserBytes();
  const left = quota - (await userMediaBytes(userId));
  if (left <= 0 || (declaredSize !== undefined && Number.isFinite(declaredSize) && declaredSize > left)) {
    await body.cancel().catch(() => {});
    throw new MediaError(quotaMessage(quota), 413);
  }

  const ref = { id: newMediaId(), ext: type.ext };
  const size = await writeMediaFile(ref, body, {
    mime: type.mime,
    maxBytes: Math.min(maxBytes, left),
    tooLargeMessage: left < maxBytes ? quotaMessage(quota) : undefined,
  });
  let recorded: boolean;
  try {
    const result = await pool.query(INSERT_WITHIN_QUOTA_SQL, [ref.id, userId, ref.ext, type.mime, size, quota]);
    recorded = result.rowCount === 1;
  } catch (error) {
    await deleteMediaFiles([ref]).catch(() => {});
    throw error;
  }
  if (!recorded) {
    await deleteMediaFiles([ref]).catch(() => {});
    throw new MediaError(quotaMessage(quota), 413);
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
