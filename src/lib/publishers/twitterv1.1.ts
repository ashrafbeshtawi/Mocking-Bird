import { unlink } from 'fs/promises';
import { Pool } from 'pg';
import { TwitterApi } from 'twitter-api-v2';
import { MediaFile } from '@/types/interfaces';
import { downloadMediaFile } from '@/lib/publish/mediaFiles';
import { SendTweetV2Params } from 'twitter-api-v2/dist/esm/types/v2/tweet.definition.v2';
import { createLogger } from '@/lib/logger';

const logger = createLogger('TwitterPublisherV1');

export interface TwitterAccountTokenV1 {
  x_user_id: string;
  username: string;
  oauth_token: string;
  oauth_token_secret: string;
}

export interface TwitterPublishResult {
  platform: 'x';
  account_id: string;
  result: unknown;
}

export interface TwitterPublishError {
  platform: 'x';
  account_id: string;
  error: {
    message: string;
    code?: string;
    details?: unknown;
  };
}

export class TwitterPublisherV1 {
  private consumerKey: string;
  private consumerSecret: string;

  constructor(private pool: Pool) {
    this.consumerKey = process.env.X_API_KEY || '';
    this.consumerSecret = process.env.X_API_KEY_SECRET || '';

    if (!this.consumerKey || !this.consumerSecret) {
      throw new Error('Twitter v1.1 requires X_API_KEY and X_API_SECRET environment variables');
    }
  }

  async getAccountTokens(userId: string, accountIds: string[]): Promise<TwitterAccountTokenV1[]> {
    logger.info('Retrieving Twitter v1.1 account tokens', { userId, accountCount: accountIds.length });
    if (accountIds.length === 0) return [];

    const client = await this.pool.connect();
    try {
      const result = await client.query(
        `SELECT x_user_id, screen_name as username, access_token as oauth_token, access_token_secret as oauth_token_secret
         FROM connected_x_accounts_v1_1
         WHERE user_id = $1 AND x_user_id = ANY($2)`,
        [userId, accountIds]
      );
      return result.rows;
    } finally {
      client.release();
    }
  }

  validateMissingAccounts(requestedIds: string[], foundTokens: TwitterAccountTokenV1[]): string[] {
    const foundIds = new Set(foundTokens.map(t => t.x_user_id));
    const missingIds = requestedIds.filter(id => !foundIds.has(id));

    if (missingIds.length > 0) {
      logger.warn('Missing Twitter accounts detected', {
        requested: requestedIds,
        found: Array.from(foundIds),
        missing: missingIds
      });
    } else {
      logger.info('All requested Twitter accounts found');
    }
    return missingIds;
  }

  private getClient(account: TwitterAccountTokenV1) {
    return new TwitterApi({
      appKey: this.consumerKey,
      appSecret: this.consumerSecret,
      accessToken: account.oauth_token,
      accessSecret: account.oauth_token_secret,
    });
  }

  async publishToAccounts(
    text: string,
    tokens: TwitterAccountTokenV1[],
    mediaFiles?: MediaFile[]
  ): Promise<{ successful: TwitterPublishResult[]; failed: TwitterPublishError[] }> {
    const successful: TwitterPublishResult[] = [];
    const failed: TwitterPublishError[] = [];

    // X needs the bytes: each file is streamed from the bucket to a temporary file
    // once, and uploadMedia reads it from there in chunks, so no file is ever held
    // in memory as a whole.
    let paths: string[];
    try {
      paths = await this.downloadAll(mediaFiles ?? []);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('Could not prepare the media files for X', error);
      return {
        successful,
        failed: tokens.map((account) => ({ platform: 'x' as const, account_id: account.x_user_id, error: { message } })),
      };
    }

    try {
      await this.publishWithFiles(text, tokens, mediaFiles ?? [], paths, successful, failed);
    } finally {
      await Promise.all(paths.map((p) => unlink(p).catch(() => {})));
    }

    return { successful, failed };
  }

  /** Temporary copies of the files, in order; on failure none is left behind. */
  private async downloadAll(files: MediaFile[]): Promise<string[]> {
    const paths: string[] = [];
    try {
      for (const file of files) {
        paths.push(await downloadMediaFile(file));
      }
      return paths;
    } catch (error) {
      await Promise.all(paths.map((p) => unlink(p).catch(() => {})));
      throw error;
    }
  }

  private async publishWithFiles(
    text: string,
    tokens: TwitterAccountTokenV1[],
    mediaFiles: MediaFile[],
    paths: string[],
    successful: TwitterPublishResult[],
    failed: TwitterPublishError[]
  ): Promise<void> {
    for (const account of tokens) {
      try {
        const client = this.getClient(account);

        // Upload media if provided
        let mediaIds: string[] = [];
        if (paths.length > 0) {
          logger.info(`Uploading ${paths.length} media files for Twitter v1.1`);
          mediaIds = await Promise.all(
            paths.map((filePath, i) => client.v1.uploadMedia(filePath, { mimeType: mediaFiles[i].mimetype }))
          );
          logger.info(`Uploaded ${mediaIds.length} media files`);
        }

        // Post tweet
        const tweetOptions: Partial<SendTweetV2Params> = {};
        if (mediaIds.length > 0) {
          // Ensure media_ids is a tuple of 1 to 4 strings
          const mediaIdsTuple = mediaIds.slice(0, 4) as [string] | [string, string] | [string, string, string] | [string, string, string, string];
          tweetOptions.media = { media_ids: mediaIdsTuple };
        }
        const tweet = await client.v2.tweet(text.trim(), tweetOptions);
        
        successful.push({ platform: 'x', account_id: account.x_user_id, result: tweet });
      } catch (error: unknown) {
        let errorMessage: string = 'Unknown error during X publish';
        let errorCode: string | undefined;
        let errorDetails: unknown;

        if (error instanceof Error) {
          errorMessage = error.message;
        }

        // X answers with either { errors: [{ message, code }] } or a problem
        // object { title, detail } (e.g. 402 CreditsDepleted).
        const twitterError = error as {
          code?: number;
          data?: { errors?: { message: string; code?: number }[]; title?: string; detail?: string };
        };
        if (twitterError?.data?.errors && twitterError.data.errors.length > 0) {
          errorMessage = twitterError.data.errors[0].message;
          errorCode = twitterError.data.errors[0].code?.toString();
          errorDetails = twitterError.data;
        } else if (twitterError?.data?.detail || twitterError?.data?.title) {
          errorMessage = [twitterError.data.title, twitterError.data.detail].filter(Boolean).join(': ');
          errorCode = twitterError.code?.toString();
          errorDetails = twitterError.data;
        }

        logger.error(`Failed to publish to ${account.username}`, error);
        failed.push({
          platform: 'x',
          account_id: account.x_user_id,
          error: {
            message: errorMessage,
            code: errorCode,
            details: errorDetails
          }
        });
      }
    }
  }
}
