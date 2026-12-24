jest.mock('axios');
jest.mock('@/lib/media/bucket', () => jest.requireActual('../helpers/memoryBucket').createMemoryBucket());

import axios from 'axios';
import type { Pool } from 'pg';
import { FacebookPublisher, type FacebookPageToken } from '@/lib/publishers/facebook';
import type { MediaFile } from '@/types/interfaces';
import { clearBucket, buildMediaUrl, storeMedia } from '../helpers/memoryBucket';

const mockedAxios = axios as jest.Mocked<typeof axios>;

const page: FacebookPageToken = { page_id: 'p1', page_name: 'Ada Page', page_access_token: 'page-token' };

const video: MediaFile = {
  url: buildMediaUrl('video1', 'mp4'),
  filename: 'launch.mp4',
  mimetype: 'video/mp4',
  thumbnailUrl: buildMediaUrl('thumb1'),
};

const photo: MediaFile = { url: buildMediaUrl('photo1'), filename: 'cat.jpg', mimetype: 'image/jpeg' };

describe('FacebookPublisher media', () => {
  const publisher = new FacebookPublisher({} as Pool, [0, 0, 0]);

  beforeEach(() => {
    mockedAxios.post.mockReset();
    mockedAxios.post.mockResolvedValue({ data: { id: 'm1' } });
    jest.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  it('lets Facebook fetch a video from its public URL instead of uploading the bytes', async () => {
    const { failed } = await publisher.publishToPages({ text: 'Launch', files: [{ ...video, thumbnailUrl: undefined }] }, [page]);

    expect(failed).toEqual([]);
    expect(mockedAxios.post).toHaveBeenCalledWith(
      'https://graph.facebook.com/v19.0/p1/videos',
      { file_url: video.url, published: true, description: 'Launch' },
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer page-token' }) })
    );
  });

  it('lets Facebook fetch photos from their public URLs, then posts them together', async () => {
    const { failed } = await publisher.publishToPages({ text: 'Cats', files: [photo] }, [page]);

    expect(failed).toEqual([]);
    expect(mockedAxios.post).toHaveBeenCalledWith(
      'https://graph.facebook.com/v19.0/p1/photos',
      { url: photo.url, published: false },
      expect.anything()
    );
    expect(mockedAxios.post).toHaveBeenCalledWith(
      'https://graph.facebook.com/v19.0/p1/feed',
      { attached_media: [{ media_fbid: 'm1' }], message: 'Cats' },
      expect.anything()
    );
  });
});

describe('FacebookPublisher video thumbnails', () => {
  const publisher = new FacebookPublisher({} as Pool, [0, 0, 0]);

  beforeEach(() => {
    mockedAxios.post.mockReset();
    jest.spyOn(console, 'info').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    storeMedia(video.thumbnailUrl!, new Uint8Array([9, 9]));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    clearBucket();
  });

  const postTo = (suffix: string) => mockedAxios.post.mock.calls.find(([url]) => url.endsWith(suffix));

  it('makes the custom thumbnail the preferred one of the published video', async () => {
    mockedAxios.post.mockResolvedValue({ data: { id: 'v1' } });

    const { successful, failed } = await publisher.publishToPages({ text: 'Launch', files: [video] }, [page]);

    expect(failed).toEqual([]);
    expect(successful).toEqual([{ platform: 'facebook', page_id: 'p1', result: { video_posts: ['v1'] } }]);
    const [, form, config] = postTo('/v1/thumbnails')!;
    expect(config).toMatchObject({ headers: { Authorization: 'Bearer page-token' } });
    const body = (form as { getBuffer: () => Buffer }).getBuffer().toString();
    expect(body).toMatch(/name="is_preferred"\r\n\r\ntrue/);
    expect(body).toMatch(/name="source"; filename="thumbnail.jpg"/);
    expect((form as { getBuffer: () => Buffer }).getBuffer().includes(Buffer.from([9, 9]))).toBe(true);
  });

  it('keeps the published video and warns when the thumbnail is rejected', async () => {
    mockedAxios.post.mockImplementation(async (url: string) => {
      if (url.endsWith('/thumbnails')) throw new Error('Permissions error');
      return { data: { id: 'v1' } };
    });

    const { successful, failed } = await publisher.publishToPages({ text: 'Launch', files: [video] }, [page]);

    expect(failed).toEqual([]);
    expect(successful[0].warning).toBe('launch.mp4 was published, but its thumbnail was not set: Permissions error');
  });

  it('retries a thumbnail that failed once', async () => {
    let thumbnailAttempts = 0;
    mockedAxios.post.mockImplementation(async (url: string) => {
      if (url.endsWith('/thumbnails') && ++thumbnailAttempts === 1) throw new Error('socket hang up');
      return { data: { id: 'v1' } };
    });

    const { successful } = await publisher.publishToPages({ text: 'Launch', files: [video] }, [page]);

    expect(thumbnailAttempts).toBe(2);
    expect(successful[0].warning).toBeUndefined();
  });

  it('does not touch thumbnails for a video without one', async () => {
    mockedAxios.post.mockResolvedValue({ data: { id: 'v1' } });

    await publisher.publishToPages({ text: 'Launch', files: [{ ...video, thumbnailUrl: undefined }] }, [page]);

    expect(postTo('/thumbnails')).toBeUndefined();
  });
});
