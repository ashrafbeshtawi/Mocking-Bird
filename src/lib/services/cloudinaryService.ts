import { v2 as cloudinary } from 'cloudinary';
import { createLogger } from '@/lib/logger';

/**
 * Legacy Cloudinary access. New uploads go to our own media store (src/lib/media);
 * drafts and publish history can still hold older res.cloudinary.com URLs, which the
 * publishers keep fetching as before. This module only deletes those old assets
 * (account deletion) and is a no-op when CLOUDINARY_URL is not set.
 */

const logger = createLogger('CloudinaryService');

let isConfigured = false;

/** Whether CLOUDINARY_URL is set, i.e. old Cloudinary media can still be deleted. */
export function isCloudinaryConfigured(): boolean {
  return Boolean(process.env.CLOUDINARY_URL);
}

// Parse CLOUDINARY_URL and configure explicitly
// Format: cloudinary://API_KEY:API_SECRET@CLOUD_NAME
function ensureConfigured() {
  if (isConfigured) return;

  const cloudinaryUrl = process.env.CLOUDINARY_URL;

  if (!cloudinaryUrl) {
    logger.error('CLOUDINARY_URL environment variable is not set');
    throw new Error('CLOUDINARY_URL environment variable is not set');
  }

  // Parse the URL: cloudinary://API_KEY:API_SECRET@CLOUD_NAME
  const match = cloudinaryUrl.match(/cloudinary:\/\/(\d+):([^@]+)@(.+)/);

  if (!match) {
    logger.error('Invalid CLOUDINARY_URL format', { url: cloudinaryUrl.substring(0, 20) + '...' });
    throw new Error('Invalid CLOUDINARY_URL format. Expected: cloudinary://API_KEY:API_SECRET@CLOUD_NAME');
  }

  const [, apiKey, apiSecret, cloudName] = match;

  logger.info('Configuring Cloudinary', { cloudName, apiKeyPrefix: apiKey.substring(0, 6) + '...' });

  cloudinary.config({
    cloud_name: cloudName,
    api_key: apiKey,
    api_secret: apiSecret,
    secure: true,
  });

  isConfigured = true;
}

/**
 * Deletes a media file from Cloudinary by its public ID
 */
export async function deleteFromCloudinary(
  publicId: string,
  resourceType: 'image' | 'video' = 'image'
): Promise<void> {
  // Ensure Cloudinary is configured before deleting
  ensureConfigured();

  logger.info('Deleting file from Cloudinary', { publicId, resourceType });

  try {
    await cloudinary.uploader.destroy(publicId, { resource_type: resourceType });
    logger.info('Cloudinary deletion successful', { publicId });
  } catch (error) {
    logger.error('Cloudinary deletion failed', {
      publicId,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
    throw error;
  }
}

/**
 * Deletes old Cloudinary media by public ID and resource type. Best effort:
 * failures are logged, never thrown. Skipped entirely without CLOUDINARY_URL.
 */
export async function cleanupCloudinaryMedia(
  media: Array<{ publicId: string; resourceType: 'image' | 'video' }>
): Promise<void> {
  if (media.length === 0) return;
  if (!isCloudinaryConfigured()) {
    logger.info('CLOUDINARY_URL is not set, leaving old Cloudinary media in place', { count: media.length });
    return;
  }

  logger.info('Cleaning up Cloudinary media', { count: media.length });

  const deletePromises = media.map((item) =>
    deleteFromCloudinary(item.publicId, item.resourceType).catch((error) => {
      logger.error('Failed to cleanup Cloudinary media', {
        publicId: item.publicId,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    })
  );

  await Promise.all(deletePromises);
  logger.info('Cloudinary cleanup complete');
}
