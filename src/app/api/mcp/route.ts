import { createMcpHandler, withMcpAuth } from 'mcp-handler';
import { z } from 'zod';
import { createLogger } from '@/lib/logger';
import { getRetentionDays } from '@/lib/media/cleanup';
import { MEDIA_TYPES, getMaxBytes, getMaxUserBytes } from '@/lib/media/files';
import { ingestRemoteDraftMedia, type RemoteMediaItem } from '@/lib/media/ingest';
import { listUserMedia } from '@/lib/media/store';
import { LINK_MINUTES, createMediaUploadLink } from '@/lib/media/uploadLinks';
import { findMcpToken } from '@/lib/mcpTokens';
import { listPublishHistory } from '@/lib/publishHistory';
import { listConnectedAccounts } from '@/lib/connectedAccounts';
import { formatAccountGrant, hasAccountAccess, type McpAccountAccess } from '@/lib/mcpAccess';
import {
  createDraft,
  deleteDraft,
  getDraft,
  listDrafts,
  getPlatformsOf,
  updateDraft,
  validateDraftInput,
  MAX_DRAFT_MEDIA,
  type Draft,
  type DraftMedia,
} from '@/lib/drafts';
import { PLATFORMS, type Platform, type TargetAccount } from '@/types/accounts';
import { TIKTOK_PRIVACY_LEVELS } from '@/lib/tiktok';

const logger = createLogger('McpAPI');

const platformEnum = z.enum(PLATFORMS as [Platform, ...Platform[]]);
const mediaUrlHint = 'URL of an image or video: a public URL, or one of your uploads (create_media_upload, list_media)';
const mediaItems = z
  .array(
    z.union([
      z.string().describe(mediaUrlHint),
      z.object({
        url: z.string().describe(mediaUrlHint),
        thumbnail_url: z
          .string()
          .optional()
          .describe('Videos only: URL of a custom thumbnail image; must be a JPEG of at most 2 MB'),
      }),
    ])
  )
  .max(MAX_DRAFT_MEDIA)
  .optional()
  .describe(`Optional list of up to ${MAX_DRAFT_MEDIA} media to attach to the draft: a URL, or { url, thumbnail_url } to give a video a custom thumbnail`);

const urlOf = (item: RemoteMediaItem) => (typeof item === 'string' ? item : item.url);
const targetAccounts = z
  .array(
    z.object({
      platform: platformEnum,
      account_id: z.string().min(1),
      placements: z
        .array(z.enum(['feed', 'story']))
        .min(1)
        .optional()
        .describe('Instagram only: post to the feed, the story, or both. Omitted means the feed.'),
    })
  )
  .optional()
  .describe('Accounts this draft is meant to be published to: { platform, account_id } from list_connected_accounts');

const youtubeTitle = z
  .string()
  .describe('Title for the YouTube upload (max 100 characters, no < or >). Empty uses the video file name.');
const tiktokSettings = z
  .object({
    privacyLevel: z.enum(TIKTOK_PRIVACY_LEVELS).describe('Who can view the TikTok post'),
    allowComment: z.boolean(),
    allowDuet: z.boolean(),
    allowStitch: z.boolean(),
    isYourBrand: z.boolean().describe('Commercial content promoting the creator or their own business'),
    isBrandedContent: z.boolean().describe('Paid partnership promoting a third party; cannot be SELF_ONLY'),
  })
  .describe(
    'Suggested TikTok post settings. The user still confirms them when publishing: TikTok requires every choice to be made by the user.'
  );

// External URLs can expire, so drafts must not reference them directly.
// Download them into our media store (same store the UI uploads to) at write time.
const storeDraftMedia = async (userId: number, items?: RemoteMediaItem[]): Promise<DraftMedia[] | null> =>
  items && items.length > 0 ? ingestRemoteDraftMedia(userId, items) : null;

const json = (data: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
});

const fail = (message: string) => ({
  content: [{ type: 'text' as const, text: message }],
  isError: true,
});

interface TokenAuth {
  userId: number;
  accountAccess: McpAccountAccess;
}

/** The user and account access of the verified token (set by verifyToken below). */
const getTokenAuth = (extra: { http?: { authInfo?: { extra?: Record<string, unknown> } } }): TokenAuth => {
  const { userId, accountAccess } = extra.http?.authInfo?.extra ?? {};
  if (typeof userId !== 'number' || !Array.isArray(accountAccess)) {
    throw new Error('Unauthorized: no user bound to this token.');
  }
  return { userId, accountAccess };
};

/** Accounts outside the token's access stay hidden from it. */
const isVisible = (auth: TokenAuth, target: TargetAccount): boolean =>
  hasAccountAccess(auth.accountAccess, target.platform, target.account_id);

const listAccessibleAccounts = async (auth: TokenAuth) =>
  (await listConnectedAccounts(auth.userId)).filter((account) =>
    hasAccountAccess(auth.accountAccess, account.platform, account.id)
  );

/** Error message naming the targets the token may not use or that are not connected; null if there are none. */
const checkTargets = async (auth: TokenAuth, targets: TargetAccount[]): Promise<string | null> => {
  if (targets.length === 0) return null;
  const accounts = await listAccessibleAccounts(auth);
  const denied = targets.filter(
    (target) => !accounts.some((account) => account.platform === target.platform && account.id === target.account_id)
  );
  return denied.length === 0
    ? null
    : `Not a connected account this token may use: ${denied
        .map((target) => formatAccountGrant(target.platform, target.account_id))
        .join(', ')}. See list_connected_accounts.`;
};

/** The draft as the token sees it: only targets on accounts it may use. */
const scopeDraft = (auth: TokenAuth, draft: Draft): Draft => {
  const target_accounts = draft.target_accounts.filter((target) => isVisible(auth, target));
  return { ...draft, target_accounts, target_platforms: getPlatformsOf(target_accounts) };
};

const handler = createMcpHandler(
  (server) => {
    server.registerTool(
      'list_connected_accounts',
      {
        description:
          `List the connected social media accounts this token may use. Each has \`platform\` (${PLATFORMS.join(', ')}), \`id\` and \`name\`. Target a draft at one with \`{ platform, account_id: id }\` in \`target_accounts\`.`,
        inputSchema: z.object({}),
      },
      async (_args, extra) => {
        return json({ accounts: await listAccessibleAccounts(getTokenAuth(extra)) });
      }
    );

    const pageArgs = {
      limit: z.number().int().min(1).max(100).optional().describe('Page size, default 20, max 100'),
      offset: z.number().int().min(0).optional().describe('Number of items to skip'),
    };
    const lastDays = z
      .number()
      .int()
      .min(1)
      .max(3650)
      .optional()
      .describe('Only items from the last N days, counted back from now (e.g. 7 for the past week)');

    server.registerTool(
      'list_drafts',
      {
        description:
          'List saved post drafts, most recently updated first. Each draft has `target_accounts`, `created_at` and `updated_at` (ISO 8601, UTC); `last_days` filters on `updated_at`. Paginated; the response includes `total`, so page with `offset` until you have them all.',
        inputSchema: z.object({ ...pageArgs, last_days: lastDays }),
      },
      async ({ limit, offset, last_days }, extra) => {
        const auth = getTokenAuth(extra);
        const page = await listDrafts(auth.userId, { limit, offset, lastDays: last_days });
        return json({ ...page, drafts: page.drafts.map((draft) => scopeDraft(auth, draft)) });
      }
    );

    server.registerTool(
      'search_drafts',
      {
        description:
          'Search drafts by text (case-insensitive substring match), most recently updated first. `last_days` filters on `updated_at`. Paginated like list_drafts.',
        inputSchema: z.object({
          query: z.string().min(1).describe('Text to search for in the draft body'),
          ...pageArgs,
          last_days: lastDays,
        }),
      },
      async ({ query, limit, offset, last_days }, extra) => {
        const auth = getTokenAuth(extra);
        const page = await listDrafts(auth.userId, { query, limit, offset, lastDays: last_days });
        return json({ ...page, drafts: page.drafts.map((draft) => scopeDraft(auth, draft)) });
      }
    );

    server.registerTool(
      'get_publish_history',
      {
        description:
          'Publish history (what was posted where and whether it succeeded), newest first. Each entry has `created_at` (ISO 8601, UTC), the time the publish completed; `last_days` filters on it. Paginated: limit default 20 / max 100, offset default 0; the response includes `total`. Per-account report texts are omitted for efficiency; `publish_destinations` lists only accounts this token may use.',
        inputSchema: z.object({ ...pageArgs, last_days: lastDays }),
      },
      async ({ limit, offset, last_days }, extra) => {
        const auth = getTokenAuth(extra);
        const page = await listPublishHistory(auth.userId, { limit, offset, lastDays: last_days });
        return json({
          ...page,
          entries: page.entries.map((entry) => ({
            ...entry,
            publish_destinations: ((entry.publish_destinations ?? []) as TargetAccount[]).filter((destination) =>
              isVisible(auth, destination)
            ),
          })),
        });
      }
    );

    const MB = 1024 * 1024;
    server.registerTool(
      'create_media_upload',
      {
        description:
          'Get a one-time link to upload one image or video file for your drafts, for example a file on your machine. ' +
          'POST the raw file to `upload_url` with its type as Content-Type: ' +
          '`curl -sS --data-binary @photo.jpg -H "Content-Type: image/jpeg" "<upload_url>"`. ' +
          'The answer is JSON whose `publicUrl` goes into `media` of add_draft or edit_draft, or into `thumbnail_url` ' +
          'when the file is a JPEG of at most 2 MB. ' +
          `The link works for one upload within ${LINK_MINUTES} minutes: get one per file, and a new one after a failed upload. ` +
          `Types: ${MEDIA_TYPES.map((type) => type.mime).join(', ')}. ` +
          `At most ${getMaxBytes('image') / MB} MB per image, ${getMaxBytes('video') / MB} MB per video and ` +
          `${getMaxUserBytes() / MB} MB for all your files together. Files are deleted ${getRetentionDays()} days after upload.`,
        inputSchema: z.object({}),
      },
      async (_args, extra) => {
        const { url, expiresAt } = await createMediaUploadLink(getTokenAuth(extra).userId);
        return json({
          upload_url: url,
          method: 'POST',
          expires_at: expiresAt,
          example: `curl -sS --data-binary @<file> -H "Content-Type: <type>" "${url}"`,
        });
      }
    );

    server.registerTool(
      'list_media',
      {
        description:
          'List your uploaded media files that are still stored, newest first. Each has `url` (for `media` of add_draft ' +
          'or edit_draft), `type`, `size` in bytes, `uploaded_at` and `expires_at` (ISO 8601, UTC). At `expires_at` the ' +
          'file is deleted, and a draft that uses it cannot be published after that. Paginated; the response includes `total`.',
        inputSchema: z.object({ ...pageArgs }),
      },
      async ({ limit, offset }, extra) => json(await listUserMedia(getTokenAuth(extra).userId, { limit, offset }))
    );

    server.registerTool(
      'add_draft',
      {
        description: 'Save a new post draft. A draft needs text or at least one media URL.',
        inputSchema: z.object({
          text: z.string().describe('The post text'),
          target_accounts: targetAccounts,
          media: mediaItems,
          youtube_title: youtubeTitle.optional(),
          tiktok_settings: tiktokSettings.optional(),
        }),
      },
      async ({ text, target_accounts, media, youtube_title, tiktok_settings }, extra) => {
        const auth = getTokenAuth(extra);
        // Validate before ingesting so bad input doesn't trigger uploads
        const validationError =
          validateDraftInput({
            text,
            target_accounts,
            media: media?.map((item) => ({ publicUrl: urlOf(item) })) ?? null,
            youtube_title,
            tiktok_settings,
          }) ?? (await checkTargets(auth, target_accounts ?? []));
        if (validationError) return fail(validationError);

        let storedMedia;
        try {
          storedMedia = await storeDraftMedia(auth.userId, media);
        } catch (error) {
          return fail((error as Error).message);
        }

        const draft = await createDraft(auth.userId, { text, target_accounts, media: storedMedia, youtube_title, tiktok_settings });
        return json({ draft: scopeDraft(auth, draft) });
      }
    );

    server.registerTool(
      'edit_draft',
      {
        description:
          'Edit an existing draft. Only the provided fields change; omitted fields keep their current value. `target_accounts` replaces the targets on accounts this token may use; targets on other accounts stay. `media` replaces all media: to keep a video\'s thumbnail, pass it again as `thumbnail_url` (list_drafts shows it as `thumbnail.publicUrl`).',
        inputSchema: z.object({
          id: z.number().int().describe('The draft id (from list_drafts)'),
          text: z.string().optional(),
          target_accounts: targetAccounts,
          media: mediaItems,
          youtube_title: youtubeTitle.optional(),
          tiktok_settings: tiktokSettings.nullable().optional().describe('Suggested TikTok post settings; null removes them'),
        }),
      },
      async ({ id, text, target_accounts, media, youtube_title, tiktok_settings }, extra) => {
        const auth = getTokenAuth(extra);
        const existing = await getDraft(auth.userId, id);
        if (!existing) return fail(`Draft ${id} not found.`);

        const targets =
          target_accounts !== undefined
            ? [...target_accounts, ...existing.target_accounts.filter((target) => !isVisible(auth, target))]
            : existing.target_accounts;

        // Validate before ingesting so bad input doesn't trigger uploads
        const validationError =
          validateDraftInput({
            text: text ?? existing.text,
            target_accounts: targets,
            media:
              media !== undefined ? media.map((item) => ({ publicUrl: urlOf(item) })) : existing.media,
            youtube_title: youtube_title ?? existing.youtube_title,
            tiktok_settings,
          }) ?? (await checkTargets(auth, target_accounts ?? []));
        if (validationError) return fail(validationError);

        let storedMedia;
        try {
          storedMedia = media !== undefined ? await storeDraftMedia(auth.userId, media) : existing.media;
        } catch (error) {
          return fail((error as Error).message);
        }

        const draft = await updateDraft(auth.userId, id, {
          text: text ?? existing.text,
          target_accounts: targets,
          media: storedMedia,
          youtube_title: youtube_title ?? existing.youtube_title,
          tiktok_settings,
        });
        return json({ draft: draft && scopeDraft(auth, draft) });
      }
    );

    server.registerTool(
      'delete_draft',
      {
        description: 'Delete a draft permanently.',
        inputSchema: z.object({
          id: z.number().int().describe('The draft id (from list_drafts)'),
        }),
      },
      async ({ id }, extra) => {
        const deleted = await deleteDraft(getTokenAuth(extra).userId, id);
        if (!deleted) return fail(`Draft ${id} not found.`);
        return json({ deleted: true, id });
      }
    );
  },
  { serverInfo: { name: 'mockingbird', version: '1.0.0' } }
);

// Per-user long-lived tokens, generated on the MCP page; each carries its own account access.
const verifyToken = async (_req: Request, bearerToken?: string) => {
  if (!bearerToken) return undefined;

  let token: Awaited<ReturnType<typeof findMcpToken>> = null;
  try {
    token = await findMcpToken(bearerToken);
  } catch (error) {
    logger.error('Token lookup failed', error);
    return undefined;
  }

  if (!token) {
    logger.warn('Rejected MCP request with unknown token');
    return undefined;
  }

  return {
    token: bearerToken,
    clientId: 'mockingbird-mcp',
    scopes: [],
    extra: { userId: token.userId, accountAccess: token.accountAccess },
  };
};

const authedHandler = withMcpAuth(handler, verifyToken, { required: true });

export { authedHandler as GET, authedHandler as POST, authedHandler as DELETE };
