import type { Pool } from 'pg';
import { createLogger } from '@/lib/logger';
import { readEnvNumber } from '@/lib/env';

/**
 * Periodic cleanup of the media tables. The bucket deletes files itself (its
 * lifecycle rule); this deletes the `media` rows older than MEDIA_RETENTION_DAYS,
 * whose files are gone, and the expired one-time upload links. Lookups and the
 * quota already skip those rows; the cleanup keeps the tables small. It touches
 * only the database.
 *
 * Runs in the app process: started from src/instrumentation.ts every 6 hours.
 */

const logger = createLogger('MediaCleanup');

const DEFAULT_RETENTION_DAYS = 7;
export const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 60_000;

/** Days the bucket keeps a file (MEDIA_RETENTION_DAYS, a whole number, default 7). */
export function getRetentionDays(): number {
  return readEnvNumber('MEDIA_RETENTION_DAYS', DEFAULT_RETENTION_DAYS);
}

/** One cleanup pass. Returns the number of deleted media rows. */
export async function cleanUpMedia(pool: Pool): Promise<number> {
  const days = getRetentionDays();
  const { rowCount } = await pool.query('DELETE FROM media WHERE created_at < NOW() - make_interval(days => $1)', [days]);
  await pool.query('DELETE FROM media_upload_links WHERE expires_at < NOW()');
  const deleted = rowCount ?? 0;
  if (deleted > 0) logger.info('Media cleanup finished', { retentionDays: days, deleted });
  return deleted;
}

const scheduler = globalThis as typeof globalThis & { mediaCleanupTimer?: NodeJS.Timeout };

/** Starts the periodic cleanup once per process (instrumentation may run more than once in dev). */
export function startMediaCleanup(pool: Pool): void {
  if (scheduler.mediaCleanupTimer) return;
  const runCleanup = () =>
    cleanUpMedia(pool).catch((error) =>
      logger.error('Media cleanup failed', error instanceof Error ? error.message : String(error))
    );
  setTimeout(runCleanup, FIRST_RUN_DELAY_MS).unref();
  scheduler.mediaCleanupTimer = setInterval(runCleanup, CLEANUP_INTERVAL_MS);
  scheduler.mediaCleanupTimer.unref();
  logger.info('Media cleanup scheduled', { everyHours: CLEANUP_INTERVAL_MS / 3_600_000, retentionDays: getRetentionDays() });
}
