import { createHash, randomBytes } from 'crypto';
import pool from '@/lib/db';
import { MediaError } from './files';

/**
 * One-time upload links for MCP clients, which have no session. The MCP tool
 * create_media_upload creates one; a POST of the raw file to it stores that file
 * for the link's user (src/app/api/media/upload/[token]/route.ts). A link works
 * for one upload within LINK_MINUTES; only the hash of its token is stored.
 */

export const LINK_MINUTES = 15;

const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

/** Creates an upload link for the user. */
export async function createMediaUploadLink(userId: number): Promise<{ url: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const { rows } = await pool.query<{ expires_at: Date }>(
    `INSERT INTO media_upload_links (token_hash, user_id, expires_at)
     VALUES ($1, $2, NOW() + make_interval(mins => $3))
     RETURNING expires_at`,
    [hashToken(token), userId, LINK_MINUTES]
  );
  return { url: new URL(`/api/media/upload/${token}`, process.env.NEXTAUTH_URL).href, expiresAt: rows[0].expires_at };
}

/**
 * Uses up an upload link and returns its user. Throws a 401 MediaError when the
 * token is unknown, used or expired.
 */
export async function claimMediaUploadLink(token: string): Promise<number> {
  const { rows } = await pool.query<{ user_id: number }>(
    'DELETE FROM media_upload_links WHERE token_hash = $1 AND expires_at > NOW() RETURNING user_id',
    [hashToken(token)]
  );
  if (rows.length === 0) {
    throw new MediaError('This upload link is unknown, used or expired. Get a new one with the MCP tool create_media_upload.', 401);
  }
  return rows[0].user_id;
}
