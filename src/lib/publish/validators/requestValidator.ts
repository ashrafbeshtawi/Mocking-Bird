import { PublishRequest, CloudinaryMediaInfo, MediaThumbnail } from '../types';
import { parseContentSelection } from '../contentRules';
import { youtubeTitleError } from '@/lib/youtube';
import { parseTikTokSettings, tiktokSettingsError } from '@/lib/tiktok';
import { isAllowedMediaUrl } from '../mediaUrl';

export interface ValidationResult<T> {
  success: boolean;
  data?: T;
  error?: string;
}

/**
 * Validates user ID from request headers
 */
export function validateUserId(headers: Headers): string | null {
  return headers.get('x-user-id');
}

/**
 * Validates that text content is provided when required
 */
export function validateTextContent(
  text: string | null,
  hasMedia: boolean,
  hasAccounts: boolean
): ValidationResult<string> {
  if (!text || typeof text !== 'string' || text.trim().length === 0) {
    if (!hasMedia || !hasAccounts) {
      return {
        success: false,
        error: 'Post text is required when no media files are provided, or media files are required when text is empty'
      };
    }
  }
  return { success: true, data: text || '' };
}

/** Whether the request selects at least one destination on any platform. */
export function hasAnyDestination(request: PublishRequest): boolean {
  return [
    request.facebookPages,
    request.xAccounts,
    request.instagramPublishAccounts,
    request.instagramStoryAccounts,
    request.telegramChannels,
    request.linkedinAccounts,
    request.youtubeChannels,
    request.tiktokAccounts,
  ].some((ids) => ids.length > 0);
}

/**
 * Validates that account arrays are valid
 */
export function validateAccountArrays(
  facebookPages: string[],
  xAccounts: string[],
  instagramPublishAccounts: string[] = [],
  instagramStoryAccounts: string[] = [],
  telegramChannels: string[] = [],
  linkedinAccounts: string[] = [],
  youtubeChannels: string[] = [],
  tiktokAccounts: string[] = []
): ValidationResult<void> {
  if (!Array.isArray(facebookPages) || !Array.isArray(xAccounts)) {
    return {
      success: false,
      error: 'facebookPages and xAccounts must be arrays'
    };
  }

  if (!Array.isArray(instagramPublishAccounts) || !Array.isArray(instagramStoryAccounts)) {
    return {
      success: false,
      error: 'instagramPublishAccounts and instagramStoryAccounts must be arrays'
    };
  }

  if (!Array.isArray(telegramChannels)) {
    return {
      success: false,
      error: 'telegramChannels must be an array'
    };
  }

  if (!Array.isArray(linkedinAccounts)) {
    return {
      success: false,
      error: 'linkedinAccounts must be an array'
    };
  }

  if (!Array.isArray(youtubeChannels)) {
    return {
      success: false,
      error: 'youtubeChannels must be an array'
    };
  }

  if (!Array.isArray(tiktokAccounts)) {
    return {
      success: false,
      error: 'tiktokAccounts must be an array'
    };
  }

  const hasAnyAccount =
    facebookPages.length > 0 ||
    xAccounts.length > 0 ||
    instagramPublishAccounts.length > 0 ||
    instagramStoryAccounts.length > 0 ||
    telegramChannels.length > 0 ||
    linkedinAccounts.length > 0 ||
    youtubeChannels.length > 0 ||
    tiktokAccounts.length > 0;

  if (!hasAnyAccount) {
    return {
      success: false,
      error: 'At least one social media account must be selected'
    };
  }

  return { success: true };
}

/**
 * The thumbnail of a video item when it is well-formed and one of our media files
 * (or on our Cloudinary cloud); images and malformed or foreign thumbnails get none.
 */
function parseThumbnail(item: CloudinaryMediaInfo): MediaThumbnail | undefined {
  const thumbnail = item.thumbnail as Partial<MediaThumbnail> | undefined;
  return item.resourceType === 'video' &&
    typeof thumbnail?.publicId === 'string' &&
    isAllowedMediaUrl(thumbnail.publicUrl, thumbnail.publicId)
    ? { publicId: thumbnail.publicId, publicUrl: thumbnail.publicUrl }
    : undefined;
}

/**
 * Validates media info. The server reads these URLs, so an item whose URL is not
 * our media file (or an asset on our Cloudinary cloud) matching its publicId
 * rejects the request.
 */
export function validateCloudinaryMedia(media: unknown[]): ValidationResult<CloudinaryMediaInfo[]> {
  if (!Array.isArray(media)) {
    return { success: true, data: [] };
  }

  const validMedia: CloudinaryMediaInfo[] = [];
  for (const item of media) {
    if (
      typeof item === 'object' &&
      item !== null &&
      'publicId' in item &&
      'publicUrl' in item &&
      'resourceType' in item
    ) {
      const mediaItem = item as CloudinaryMediaInfo;
      if (
        typeof mediaItem.publicId === 'string' &&
        typeof mediaItem.publicUrl === 'string' &&
        (mediaItem.resourceType === 'image' || mediaItem.resourceType === 'video')
      ) {
        if (!isAllowedMediaUrl(mediaItem.publicUrl, mediaItem.publicId)) {
          return {
            success: false,
            error: `Media "${typeof mediaItem.originalFilename === 'string' && mediaItem.originalFilename ? mediaItem.originalFilename : mediaItem.publicId}" must be uploaded to this app.`,
          };
        }
        const thumbnail = parseThumbnail(mediaItem);
        validMedia.push({
          publicId: mediaItem.publicId,
          publicUrl: mediaItem.publicUrl,
          resourceType: mediaItem.resourceType,
          format: mediaItem.format || '',
          width: mediaItem.width,
          height: mediaItem.height,
          originalFilename: mediaItem.originalFilename || 'unknown',
          ...(thumbnail && { thumbnail }),
        });
      }
    }
  }

  return { success: true, data: validMedia };
}

/**
 * Parses JSON body into a typed PublishRequest
 */
export async function parsePublishRequest(
  body: unknown
): Promise<ValidationResult<PublishRequest>> {
  if (typeof body !== 'object' || body === null) {
    return { success: false, error: 'Invalid request body' };
  }

  const data = body as Record<string, unknown>;

  const text = typeof data.text === 'string' ? data.text : '';
  const facebookPages = Array.isArray(data.facebookPages)
    ? data.facebookPages.filter((id): id is string => typeof id === 'string')
    : [];
  const xAccounts = Array.isArray(data.xAccounts)
    ? data.xAccounts.filter((id): id is string => typeof id === 'string')
    : [];
  const instagramPublishAccounts = Array.isArray(data.instagramPublishAccounts)
    ? data.instagramPublishAccounts.filter((id): id is string => typeof id === 'string')
    : [];
  const instagramStoryAccounts = Array.isArray(data.instagramStoryAccounts)
    ? data.instagramStoryAccounts.filter((id): id is string => typeof id === 'string')
    : [];
  const telegramChannels = Array.isArray(data.telegramChannels)
    ? data.telegramChannels.filter((id): id is string => typeof id === 'string')
    : [];

  const linkedinAccounts = Array.isArray(data.linkedinAccounts)
    ? data.linkedinAccounts.filter((id): id is string => typeof id === 'string')
    : [];

  const youtubeChannels = Array.isArray(data.youtubeChannels)
    ? data.youtubeChannels.filter((id): id is string => typeof id === 'string')
    : [];

  const youtubeTitle = typeof data.youtubeTitle === 'string' ? data.youtubeTitle.trim() : '';
  const titleError = youtubeTitleError(youtubeTitle);
  if (titleError) {
    return { success: false, error: titleError };
  }

  const tiktokAccounts = Array.isArray(data.tiktokAccounts)
    ? data.tiktokAccounts.filter((id): id is string => typeof id === 'string')
    : [];

  const tiktokSettings = parseTikTokSettings(data.tiktokSettings);
  const settingsError = tiktokAccounts.length > 0 ? tiktokSettingsError(tiktokSettings) : null;
  if (settingsError) {
    return { success: false, error: settingsError };
  }

  const mediaValidation = validateCloudinaryMedia(
    Array.isArray(data.cloudinaryMedia) ? data.cloudinaryMedia : []
  );

  if (!mediaValidation.success) {
    return { success: false, error: mediaValidation.error };
  }

  return {
    success: true,
    data: {
      text,
      facebookPages,
      xAccounts,
      instagramPublishAccounts,
      instagramStoryAccounts,
      telegramChannels,
      linkedinAccounts,
      youtubeChannels,
      youtubeTitle,
      tiktokAccounts,
      tiktokSettings,
      cloudinaryMedia: mediaValidation.data || [],
      contentSelection: parseContentSelection(data.contentSelection),
    },
  };
}
