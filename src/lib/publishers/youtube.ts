import { Pool } from 'pg';
import { createLogger } from '@/lib/logger';
import { MediaInfo } from '@/lib/publish/types';
import { fetchMedia } from '@/lib/media/files';
import { GOOGLE_REVOKE_URL, GOOGLE_TOKEN_URL, YOUTUBE_TITLE_MAX } from '@/lib/youtube';
import { THUMBNAIL_RETRY_DELAYS_MS, ThumbnailError, isRetryableStatus, retryThumbnail } from './thumbnailRetry';
import { fetchWithTimeout } from './http';

const logger = createLogger('YouTubePublisher');

const UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';
const THUMBNAIL_URL = 'https://www.googleapis.com/upload/youtube/v3/thumbnails/set';
const VIDEOS_URL = 'https://www.googleapis.com/youtube/v3/videos';
// How long to wait between checks while YouTube processes an upload: every 5 s for up to 5 minutes.
export const PROCESSING_POLL_DELAYS_MS: number[] = Array(60).fill(5_000);
const DESCRIPTION_MAX = 5000;
// Refresh tokens this close to expiry, so they last through the upload, up to 5 minutes of waiting for
// YouTube to process the video, and the thumbnail.
const TOKEN_EXPIRY_MARGIN_MS = 15 * 60_000;
// Uploads go out public. YouTube needs no compliance audit for public uploads within the default quota
// (https://developers.google.com/youtube/v3/guides/quota_and_compliance_audits).
const PRIVACY_STATUS = 'public';

export interface YouTubeChannelToken {
  channel_id: string;
  title: string;
  access_token: string;
  refresh_token: string;
  expires_at: Date;
}

export interface YouTubePublishOptions {
  /** The video's title; blank uses the video's file name. */
  title: string;
  /** The post text, used as the video's description. */
  text: string;
  media?: MediaInfo[];
}

export interface YouTubePublishResult {
  platform: 'youtube';
  account_id: string;
  name: string;
  post_id: string;
  /** Set when the video was uploaded but its custom thumbnail was not. */
  warning?: string;
}

export interface YouTubePublishError {
  platform: 'youtube';
  account_id: string;
  name: string;
  error: { message: string; code?: string };
}

const truncate = (text: string, max: number) => [...text].slice(0, max).join('');

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// YouTube rejects angle brackets in titles and descriptions.
const sanitize = (text: string) => text.replace(/</g, '‹').replace(/>/g, '›');

/**
 * Title and description for an upload: the given title, or the video's file name
 * when it is blank, and the post text as the description.
 */
export function videoMetadata(title: string, text: string, fileName: string): { title: string; description: string } {
  const videoTitle = title.trim() || fileName.replace(/\.[^.]+$/, '') || 'Untitled video';
  return {
    title: truncate(sanitize(videoTitle), YOUTUBE_TITLE_MAX),
    description: truncate(sanitize(text.trim()), DESCRIPTION_MAX),
  };
}

/**
 * Revokes MockingBird's Google access for each refresh token (which also ends its
 * access tokens). Best effort: a failed revocation is logged and never thrown.
 */
export async function revokeYouTubeTokens(refreshTokens: string[]): Promise<void> {
  await Promise.all(
    refreshTokens.map(async (token) => {
      try {
        const response = await fetchWithTimeout(GOOGLE_REVOKE_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token }),
        });
        if (!response.ok) logger.warn('YouTube token revocation failed', { status: response.status });
      } catch (error) {
        logger.warn('YouTube token revocation failed', { error: error instanceof Error ? error.message : String(error) });
      }
    })
  );
}

export class YouTubePublisher {
  constructor(
    private pool: Pool,
    private thumbnailRetryDelaysMs = THUMBNAIL_RETRY_DELAYS_MS,
    private processingPollDelaysMs = PROCESSING_POLL_DELAYS_MS
  ) {}

  async getAccountTokens(userId: string, channelIds: string[]): Promise<YouTubeChannelToken[]> {
    if (channelIds.length === 0) return [];
    const { rows } = await this.pool.query(
      `SELECT channel_id, title, access_token, refresh_token, expires_at
       FROM connected_youtube_channels
       WHERE user_id = $1 AND channel_id = ANY($2)`,
      [userId, channelIds]
    );
    return rows;
  }

  async publishToAccounts(
    options: YouTubePublishOptions,
    tokens: YouTubeChannelToken[]
  ): Promise<{ successful: YouTubePublishResult[]; failed: YouTubePublishError[] }> {
    const successful: YouTubePublishResult[] = [];
    const failed: YouTubePublishError[] = [];

    for (const token of tokens) {
      try {
        const { videoId, warning } = await this.uploadVideo(token, options);
        successful.push({
          platform: 'youtube',
          account_id: token.channel_id,
          name: token.title,
          post_id: videoId,
          ...(warning && { warning }),
        });
        logger.info('Uploaded to YouTube', { channel_id: token.channel_id, video_id: videoId });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        failed.push({ platform: 'youtube', account_id: token.channel_id, name: token.title, error: { message } });
        logger.error('Failed to upload to YouTube', { channel_id: token.channel_id, error: message });
      }
    }

    return { successful, failed };
  }

  private async uploadVideo(
    token: YouTubeChannelToken,
    options: YouTubePublishOptions
  ): Promise<{ videoId: string; warning?: string }> {
    const media = options.media ?? [];
    const videos = media.filter((m) => m.resourceType === 'video');
    if (videos.length !== 1 || media.length !== 1) {
      throw new Error('YouTube uploads take exactly one video.');
    }
    const video = videos[0];
    const accessToken = await this.freshAccessToken(token);

    // ponytail: buffers the whole video in memory; stream it from the bucket if large videos exhaust RAM.
    const download = await fetchMedia(video.publicUrl);
    if (!download.ok) throw new Error(`Could not download video ${video.publicUrl} (HTTP ${download.status})`);
    const contentType = download.headers.get('content-type') ?? 'video/*';
    const bytes = await download.arrayBuffer();

    const session = await fetchWithTimeout(UPLOAD_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(bytes.byteLength),
        'X-Upload-Content-Type': contentType,
      },
      body: JSON.stringify({
        snippet: videoMetadata(options.title, options.text, video.originalFilename),
        status: { privacyStatus: PRIVACY_STATUS, selfDeclaredMadeForKids: false },
      }),
    });
    if (!session.ok) throw await this.apiError(session, 'start the upload');
    const uploadUrl = session.headers.get('location');
    if (!uploadUrl) throw new Error('YouTube did not return an upload URL.');

    const upload = await fetchWithTimeout(uploadUrl, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': contentType },
      body: bytes,
    });
    if (!upload.ok) throw await this.apiError(upload, 'upload the video');
    const { id } = (await upload.json()) as { id: string };
    if (!video.thumbnail) return { videoId: id };

    // A Short only takes a custom thumbnail once YouTube has processed it: set earlier, the call succeeds
    // and the Short keeps its own frame (https://developers.google.com/youtube/v3/docs/thumbnails/set).
    let processingNote = '';
    try {
      const status = await this.waitForProcessing(accessToken, id);
      if (status === 'failed' || status === 'terminated') {
        return { videoId: id, warning: `The video was uploaded, but YouTube could not process it (${status}), so its thumbnail was not set.` };
      }
      if (status === 'processing') {
        processingNote = 'YouTube was still processing the video when its thumbnail was set; if it is a Short, check the thumbnail in YouTube Studio.';
      }
    } catch (error) {
      // Without the status, set the thumbnail right away: that still works for every video but a Short.
      logger.warn('Could not read the YouTube processing status', {
        channel_id: token.channel_id,
        video_id: id,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const thumbnailUrl = video.thumbnail.publicUrl;
    try {
      await retryThumbnail(
        () => this.setThumbnail(accessToken, id, thumbnailUrl),
        this.thumbnailRetryDelaysMs,
        (attempt, error) =>
          logger.warn('YouTube thumbnail attempt failed, retrying', {
            channel_id: token.channel_id,
            video_id: id,
            attempt,
            error: error instanceof Error ? error.message : String(error),
          })
      );
      return { videoId: id, ...(processingNote && { warning: processingNote }) };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.warn('YouTube thumbnail was not set', { channel_id: token.channel_id, video_id: id, error: message });
      return {
        videoId: id,
        warning: `The video was uploaded, but its thumbnail was not set: ${message.replace(/\.$/, '')}. Set it by hand in YouTube Studio.`,
      };
    }
  }

  /**
   * Checks the upload's processing status until YouTube is done with it, pausing for each delay in
   * `processingPollDelaysMs` between checks. Returns the final status (succeeded, failed, terminated),
   * or 'processing' when YouTube was still at it after the last check.
   */
  private async waitForProcessing(accessToken: string, videoId: string): Promise<string> {
    for (const delay of [0, ...this.processingPollDelaysMs]) {
      if (delay > 0) await wait(delay);
      const status = await this.readProcessingStatus(accessToken, videoId);
      // Right after the upload the video can be missing from the list or have no status yet.
      if (status && status !== 'processing') return status;
    }
    return 'processing';
  }

  private async readProcessingStatus(accessToken: string, videoId: string): Promise<string | undefined> {
    const response = await fetch(`${VIDEOS_URL}?part=processingDetails&id=${encodeURIComponent(videoId)}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) throw await this.apiError(response, 'read the processing status');
    const body = (await response.json()) as { items?: { processingDetails?: { processingStatus?: string } }[] };
    return body.items?.[0]?.processingDetails?.processingStatus;
  }

  private async setThumbnail(accessToken: string, videoId: string, thumbnailUrl: string): Promise<void> {
    const image = await fetchMedia(thumbnailUrl);
    if (!image.ok) {
      throw new ThumbnailError(`Could not download the thumbnail (HTTP ${image.status})`, isRetryableStatus(image.status));
    }

    const response = await fetchWithTimeout(`${THUMBNAIL_URL}?videoId=${encodeURIComponent(videoId)}&uploadType=media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'image/jpeg' },
      body: await image.arrayBuffer(),
    });
    if (response.status === 403) {
      throw new ThumbnailError(
        'This channel cannot use custom thumbnails yet. Verify the channel in YouTube Studio to unlock them.',
        false
      );
    }
    if (!response.ok) {
      const error = await this.apiError(response, 'set the thumbnail');
      throw new ThumbnailError(error.message, isRetryableStatus(response.status));
    }
  }

  /** The channel's access token, refreshed and stored first when it is about to expire. */
  private async freshAccessToken(token: YouTubeChannelToken): Promise<string> {
    if (new Date(token.expires_at).getTime() - Date.now() > TOKEN_EXPIRY_MARGIN_MS) {
      return token.access_token;
    }
    const response = await fetchWithTimeout(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: token.refresh_token,
        client_id: process.env.GOOGLE_CLIENT_ID ?? '',
        client_secret: process.env.GOOGLE_CLIENT_SECRET ?? '',
      }),
    });
    if (!response.ok) {
      throw new Error('YouTube access was revoked or has expired. Reconnect the channel on the dashboard.');
    }
    const { access_token, expires_in } = (await response.json()) as { access_token: string; expires_in: number };
    await this.pool.query(
      `UPDATE connected_youtube_channels
       SET access_token = $1, expires_at = NOW() + make_interval(secs => $2)
       WHERE channel_id = $3 AND refresh_token = $4`,
      [access_token, expires_in, token.channel_id, token.refresh_token]
    );
    return access_token;
  }

  private async apiError(response: Response, action: string): Promise<Error> {
    const body = (await response.json().catch(() => null)) as {
      error?: { message?: string; errors?: { reason?: string }[] };
    } | null;
    if (response.status === 401) {
      return new Error('YouTube rejected the access token. Reconnect the channel on the dashboard.');
    }
    const message = body?.error?.message;
    // The reason (e.g. mediaBodyTooLarge, uploadRateLimitExceeded) says more than the status alone.
    const reason = body?.error?.errors?.[0]?.reason;
    return new Error(
      `YouTube could not ${action} (HTTP ${response.status}${reason ? `, ${reason}` : ''})${message ? `: ${message}` : ''}`
    );
  }
}
