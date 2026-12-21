import { NextResponse } from 'next/server';
import pool from '@/lib/db';
import { getAuthUserId } from '@/lib/api-auth';
import { deleteUserMedia } from '@/lib/media/store';
import { createLogger } from '@/lib/logger';
import { revokeYouTubeTokens } from '@/lib/publishers/youtube';
import { revokeTikTokTokens } from '@/lib/publishers/tiktok';

const logger = createLogger('AccountAPI');

/**
 * DELETE /api/account — deletes the signed-in user's account.
 * Every user-scoped table cascades from users(id), so one DELETE removes
 * connections, tokens, drafts, publish history and the media records. The user's
 * uploaded files are deleted from the media store first. YouTube and TikTok access
 * is revoked at Google and TikTok first, since a stored refresh token would
 * otherwise stay valid there.
 */
export async function DELETE() {
  const userId = await getAuthUserId();
  if (!userId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    // Best effort: a file that fails to delete is removed later by the cleanup job.
    const filesRemoved = await deleteUserMedia(userId);

    const { rows: channels } = await pool.query<{ refresh_token: string }>(
      'SELECT refresh_token FROM connected_youtube_channels WHERE user_id = $1',
      [userId]
    );
    await revokeYouTubeTokens(channels.map((channel) => channel.refresh_token));

    const { rows: tiktokAccounts } = await pool.query<{ access_token: string; refresh_token: string; expires_at: Date }>(
      'SELECT access_token, refresh_token, expires_at FROM connected_tiktok_accounts WHERE user_id = $1',
      [userId]
    );
    await revokeTikTokTokens(tiktokAccounts);

    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    logger.info('Account deleted', { userId, filesRemoved });

    return NextResponse.json({ ok: true });
  } catch (error) {
    logger.error('Failed to delete account', { userId, error: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ error: 'Failed to delete account' }, { status: 500 });
  }
}
