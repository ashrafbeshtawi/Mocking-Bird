jest.mock('cloudinary', () => ({
  v2: {
    config: jest.fn(),
    uploader: { destroy: jest.fn() },
  },
}));

import { v2 as cloudinary } from 'cloudinary';
import { cleanupCloudinaryMedia, isCloudinaryConfigured } from '@/lib/services/cloudinaryService';

const mockDestroy = cloudinary.uploader.destroy as jest.Mock;

describe('cleanupCloudinaryMedia (old Cloudinary media only)', () => {
  const original = process.env.CLOUDINARY_URL;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env.CLOUDINARY_URL = original;
    jest.restoreAllMocks();
  });

  it('does nothing without CLOUDINARY_URL: the app runs without Cloudinary', async () => {
    delete process.env.CLOUDINARY_URL;

    await cleanupCloudinaryMedia([{ publicId: 'mocking-bird/uploads/a', resourceType: 'image' }]);

    expect(isCloudinaryConfigured()).toBe(false);
    expect(mockDestroy).not.toHaveBeenCalled();
  });

  it('deletes each asset with its resource type when configured', async () => {
    process.env.CLOUDINARY_URL = 'cloudinary://123456:secret@demo';
    mockDestroy.mockResolvedValue({ result: 'ok' });

    await cleanupCloudinaryMedia([
      { publicId: 'a', resourceType: 'image' },
      { publicId: 'v', resourceType: 'video' },
    ]);

    expect(mockDestroy).toHaveBeenCalledWith('a', { resource_type: 'image' });
    expect(mockDestroy).toHaveBeenCalledWith('v', { resource_type: 'video' });
  });

  it('never throws when Cloudinary fails', async () => {
    process.env.CLOUDINARY_URL = 'cloudinary://123456:secret@demo';
    mockDestroy.mockRejectedValue(new Error('down'));

    await expect(cleanupCloudinaryMedia([{ publicId: 'a', resourceType: 'image' }])).resolves.toBeUndefined();
  });
});
