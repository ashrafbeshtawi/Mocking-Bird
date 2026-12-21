import type { Pool } from 'pg';
import { createLogger } from '@/lib/logger';
import { deleteMediaFiles, listMediaFiles, type MediaFileRef } from './files';

/**
 * Periodic cleanup of the media store. Deletes uploads older than
 * MEDIA_RETENTION_DAYS (default 7) that no draft and no retryable publish history
 * entry (stored post with at least one failed destination) references, so drafts
 * and retries keep working for as long as they exist. Also removes objects in the
 * bucket without a `media` row (e.g. left behind by a failed account deletion) once
 * they are as old.
 *
 * Runs in the app process: started from src/instrumentation.ts every 6 hours.
 */

const logger = createLogger('MediaCleanup');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 7;
export const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 60_000;

export function getRetentionDays(): number {
  const days = Number(process.env.MEDIA_RETENTION_DAYS);
  return Number.isFinite(days) && days >= 1 ? days : DEFAULT_RETENTION_DAYS;
}

// strpos rather than LIKE: ids are base64url and may contain `_`, a LIKE wildcard.
const UNREFERENCED_MEDIA_SQL = `
  SELECT m.id, m.ext
  FROM media m
  WHERE m.created_at < NOW() - make_interval(days => $1::int)
    AND NOT EXISTS (
      SELECT 1 FROM drafts d
      WHERE d.media IS NOT NULL AND strpos(d.media::text, '/media/' || m.id || '.') > 0
    )
    AND NOT EXISTS (
      SELECT 1 FROM publish_history h
      WHERE h.media IS NOT NULL
        AND h.post_text IS NOT NULL
        AND jsonb_typeof(h.publish_destinations) = 'array'
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(h.publish_destinations) dest
          WHERE dest->>'success' = 'false'
        )
        AND strpos(h.media::text, '/media/' || m.id || '.') > 0
    )`;

export interface CleanupResult {
  deleted: number;
  orphansDeleted: number;
}

/** One cleanup pass. */
export async function cleanUpMedia(pool: Pool, now = Date.now()): Promise<CleanupResult> {
  const days = getRetentionDays();
  const { rows } = await pool.query<MediaFileRef>(UNREFERENCED_MEDIA_SQL, [days]);

  let deleted = 0;
  for (const ref of rows) {
    try {
      await deleteMediaFiles([ref]);
      await pool.query('DELETE FROM media WHERE id = $1', [ref.id]);
      deleted++;
    } catch (error) {
      logger.error('Could not delete media file', { id: ref.id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  const orphansDeleted = await deleteOrphans(pool, now - days * DAY_MS);
  if (deleted > 0 || orphansDeleted > 0) {
    logger.info('Media cleanup finished', { retentionDays: days, deleted, orphansDeleted });
  }
  return { deleted, orphansDeleted };
}

/** Objects in the bucket without a media row that were uploaded before `cutoff`. */
async function deleteOrphans(pool: Pool, cutoff: number): Promise<number> {
  const candidates = (await listMediaFiles()).filter(({ lastModified }) => lastModified < cutoff);
  if (candidates.length === 0) return 0;

  const ids = candidates.map(({ ref }) => ref.id);
  const { rows } = await pool.query<{ id: string }>('SELECT id FROM media WHERE id = ANY($1::text[])', [ids]);
  const known = new Set(rows.map((row) => row.id));

  let removed = 0;
  for (const { ref } of candidates) {
    if (known.has(ref.id)) continue;
    try {
      await deleteMediaFiles([ref]);
      removed++;
    } catch (error) {
      logger.error('Could not delete orphaned media file', { id: ref.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return removed;
}

const scheduler = globalThis as typeof globalThis & { mediaCleanupTimer?: NodeJS.Timeout };

/** Starts the periodic cleanup once per process (instrumentation may run more than once in dev). */
export function startMediaCleanup(pool: Pool): void {
  if (scheduler.mediaCleanupTimer) return;
  const run = () =>
    cleanUpMedia(pool).catch((error) =>
      logger.error('Media cleanup failed', error instanceof Error ? error.message : String(error))
    );
  setTimeout(run, FIRST_RUN_DELAY_MS).unref();
  scheduler.mediaCleanupTimer = setInterval(run, CLEANUP_INTERVAL_MS);
  scheduler.mediaCleanupTimer.unref();
  logger.info('Media cleanup scheduled', { everyHours: CLEANUP_INTERVAL_MS / 3_600_000, retentionDays: getRetentionDays() });
}
