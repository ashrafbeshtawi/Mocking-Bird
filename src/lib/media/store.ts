import pool from '@/lib/db';
import { createLogger } from '@/lib/logger';
import { getRetentionDays } from './cleanup';
import {
  deleteMediaFiles,
  buildMediaPublicUrl,
  findMediaTypeByExt,
  findMediaTypeByMime,
  MediaError,
  getMaxUserBytes,
  generateMediaId,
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

/** Bytes the user has stored right now: the files the bucket has not expired. */
async function sumUserMediaBytes(userId: number): Promise<number> {
  const { rows } = await pool.query<{ total: string }>(
    `SELECT COALESCE(SUM(size), 0) AS total FROM media
     WHERE user_id = $1 AND created_at >= NOW() - make_interval(days => $2)`,
    [userId, getRetentionDays()]
  );
  return Number(rows[0]?.total ?? 0);
}

const buildQuotaMessage = (quota: number) =>
  `This file would take your media storage over its ${Math.round(quota / MB)} MB limit. ` +
  `Uploaded files are deleted ${getRetentionDays()} days after upload; try again once older ones are gone.`;

// Uploads that are still streaming or not yet recorded hold a reservation: the
// most bytes each may still write. Without it, uploads started together would
// all see the same stored total and each stream up to its per-file limit onto
// the shared disk before any of them is recorded. Kept in memory: one app
// process serves all uploads.
// On globalThis so every route bundle shares the same counters.
const reservations = globalThis as typeof globalThis & {
  mediaInFlightBytes?: Map<number, number>;
  mediaUserLocks?: Map<number, Promise<unknown>>;
};
const inFlightBytes = (reservations.mediaInFlightBytes ??= new Map());
const userLocks = (reservations.mediaUserLocks ??= new Map());

/** Runs `fn` for one user at a time, so reading the totals and reserving is one step. */
async function runWithUserLock<T>(userId: number, fn: () => Promise<T>): Promise<T> {
  const previous = userLocks.get(userId) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  userLocks.set(userId, tail);
  try {
    return await run;
  } finally {
    if (userLocks.get(userId) === tail) userLocks.delete(userId);
  }
}

function release(userId: number, bytes: number) {
  const left = (inFlightBytes.get(userId) ?? 0) - bytes;
  if (left > 0) inFlightBytes.set(userId, left);
  else inFlightBytes.delete(userId);
}

/** Bytes reserved right now by the user's unfinished uploads. */
export function countUserInFlightBytes(userId: number): number {
  return inFlightBytes.get(userId) ?? 0;
}

/**
 * Reserves room for one upload: its declared size when it has one, otherwise as
 * much as it may take (its per-file limit, at most what is left). Returns the
 * reserved bytes, or 0 when the upload does not fit next to what is stored and
 * what the user's other uploads have reserved.
 */
async function reserve(userId: number, quota: number, maxBytes: number, declaredSize?: number): Promise<number> {
  return runWithUserLock(userId, async () => {
    const left = quota - (await sumUserMediaBytes(userId)) - countUserInFlightBytes(userId);
    const wanted = declaredSize !== undefined ? Math.min(declaredSize, maxBytes) : Math.min(maxBytes, left);
    if (left <= 0 || wanted > left) return 0;
    inFlightBytes.set(userId, countUserInFlightBytes(userId) + wanted);
    return wanted;
  });
}

// Records the file only while the user's stored total (the files the bucket has
// not expired), this file included, stays within the quota. The reservation
// above is what keeps parallel uploads apart; this is a last guard against the
// stored total having grown some other way meanwhile.
// The casts are necessary: $2 and $5 occur in the select list and in the WHERE
// clause, and without a type Postgres deduces a different one at each place.
const INSERT_WITHIN_QUOTA_SQL = `
  INSERT INTO media (id, user_id, ext, mime, size)
  SELECT $1::text, $2::integer, $3::text, $4::text, $5::bigint
  WHERE (
    SELECT COALESCE(SUM(size), 0) FROM media
    WHERE user_id = $2::integer AND created_at >= NOW() - make_interval(days => $7::integer)
  ) + $5::bigint <= $6::bigint`;

/**
 * Stores an upload: writes the stream to the bucket under a new random id, then
 * records it with its owner so account deletion and the quota can find it.
 * Refuses with 413 what would take the user over MEDIA_MAX_USER_MB, counting the
 * bytes reserved by the user's other unfinished uploads: before streaming when
 * `declaredSize` already tells (or nothing is left), otherwise as soon as the
 * stream passes what it reserved. Throws a MediaError (with an HTTP status) for
 * anything we do not accept.
 */
export async function saveMedia(
  userId: number,
  body: ReadableStream<Uint8Array>,
  {
    mime,
    maxBytes,
    declaredSize,
  }: { mime: string; maxBytes: number; declaredSize?: number }
): Promise<StoredMedia> {
  const type = findMediaTypeByMime(mime);
  if (!type) throw new MediaError(`Unsupported file type: ${mime || 'unknown'}.`, 415);

  const quota = getMaxUserBytes();
  const declared = declaredSize !== undefined && Number.isFinite(declaredSize) && declaredSize > 0 ? declaredSize : undefined;
  const reserved = await reserve(userId, quota, maxBytes, declared);
  if (reserved === 0) {
    await body.cancel().catch(() => {});
    throw new MediaError(buildQuotaMessage(quota), 413);
  }

  try {
    const ref = { id: generateMediaId(), ext: type.ext };
    // The stream may not write more than was reserved for it.
    const size = await writeMediaFile(ref, body, {
      mime: type.mime,
      maxBytes: reserved,
      tooLargeMessage:
        reserved >= maxBytes
          ? undefined
          : declared !== undefined
            ? 'The file is larger than the size it was sent with.'
            : buildQuotaMessage(quota),
    });
    let recorded: boolean;
    try {
      const result = await pool.query(INSERT_WITHIN_QUOTA_SQL, [
        ref.id,
        userId,
        ref.ext,
        type.mime,
        size,
        quota,
        getRetentionDays(),
      ]);
      recorded = result.rowCount === 1;
    } catch (error) {
      await deleteMediaFiles([ref]).catch(() => {});
      throw error;
    }
    if (!recorded) {
      await deleteMediaFiles([ref]).catch(() => {});
      throw new MediaError(buildQuotaMessage(quota), 413);
    }
    logger.info('Stored media', { id: ref.id, userId, mime: type.mime, size });
    return { ...ref, mime: type.mime, size, resourceType: type.resourceType, publicUrl: buildMediaPublicUrl(ref) };
  } finally {
    release(userId, reserved);
  }
}

/** A stored upload by id, or null when there is none or the bucket has expired it. */
export async function findMedia(ref: MediaFileRef): Promise<(StoredMedia & { userId: number }) | null> {
  const { rows } = await pool.query<{ id: string; ext: string; mime: string; size: string; user_id: number }>(
    `SELECT id, ext, mime, size, user_id FROM media
     WHERE id = $1 AND ext = $2 AND created_at >= NOW() - make_interval(days => $3)`,
    [ref.id, ref.ext, getRetentionDays()]
  );
  const row = rows[0];
  const type = row && findMediaTypeByExt(row.ext);
  if (!row || !type) return null;
  return {
    id: row.id,
    ext: row.ext,
    mime: row.mime,
    size: Number(row.size),
    resourceType: type.resourceType,
    publicUrl: buildMediaPublicUrl(row),
    userId: row.user_id,
  };
}

/** One stored file as the MCP tool list_media shows it. */
export interface ListedMedia {
  url: string;
  type: string;
  size: number;
  uploaded_at: Date;
  expires_at: Date;
}

/** The files the user has stored, newest first, one page at a time, with their total. */
export async function listUserMedia(
  userId: number,
  { limit = 20, offset = 0 }: { limit?: number; offset?: number } = {}
): Promise<{ media: ListedMedia[]; total: number; limit: number; offset: number }> {
  const stored = 'user_id = $1 AND created_at >= NOW() - make_interval(days => $2)';
  const days = getRetentionDays();
  const [{ rows }, count] = await Promise.all([
    pool.query<{ id: string; ext: string; mime: string; size: string; created_at: Date; expires_at: Date }>(
      `SELECT id, ext, mime, size, created_at, created_at + make_interval(days => $2) AS expires_at
       FROM media WHERE ${stored}
       ORDER BY created_at DESC, id
       LIMIT $3 OFFSET $4`,
      [userId, days, limit, offset]
    ),
    pool.query<{ total: string }>(`SELECT COUNT(*) AS total FROM media WHERE ${stored}`, [userId, days]),
  ]);
  return {
    media: rows.map((row) => ({
      url: buildMediaPublicUrl(row),
      type: row.mime,
      size: Number(row.size),
      uploaded_at: row.created_at,
      expires_at: row.expires_at,
    })),
    total: Number(count.rows[0].total),
    limit,
    offset,
  };
}

/**
 * Deletes some of the user's files with their rows. Best effort: a failure is
 * logged, and a file that stays behind goes with the bucket's expiry.
 */
export async function deleteMedia(userId: number, refs: MediaFileRef[]): Promise<void> {
  if (refs.length === 0) return;
  try {
    await pool.query('DELETE FROM media WHERE user_id = $1 AND id = ANY($2::text[])', [userId, refs.map(({ id }) => id)]);
    await deleteMediaFiles(refs);
  } catch (error) {
    logger.error('Failed to delete media', {
      userId,
      count: refs.length,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Deletes every file the user uploaded. Their `media` rows go with the user row
 * (ON DELETE CASCADE); a file that fails to delete here goes with the bucket's
 * expiry.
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
