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
  buffer: Buffer.from('video'),
  filename: 'launch.mp4',
  mimetype: 'video/mp4',
  thumbnailUrl: buildMediaUrl('thumb1'),
};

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

  it('reports a page as published with a warning when a later video fails', async () => {
    let videoUploads = 0;
    mockedAxios.post.mockImplementation(async (url: string) => {
      if (url.endsWith('/p1/videos') && ++videoUploads === 2) throw new Error('Upload timed out');
      return { data: { id: `v${videoUploads}` } };
    });
    const second: MediaFile = { ...video, filename: 'teaser.mp4', thumbnailUrl: undefined };

    const { successful, failed } = await publisher.publishToPages(
      { text: 'Launch', files: [{ ...video, thumbnailUrl: undefined }, second] },
      [page]
    );

    expect(failed).toEqual([]);
    expect(successful).toEqual([
      {
        platform: 'facebook',
        page_id: 'p1',
        result: { video_posts: ['v1'], partial: true },
        warning:
          'launch.mp4 was published, but teaser.mp4 failed: Upload timed out. ' +
          'Post the rest by hand: a retry would publish the videos again.',
      },
    ]);
  });

  it('reports a page as published with a warning when the photo post after a video fails', async () => {
    mockedAxios.post.mockImplementation(async (url: string) => {
      if (url.endsWith('/p1/feed')) throw new Error('Invalid parameter');
      return { data: { id: url.endsWith('/videos') ? 'v1' : 'ph1' } };
    });
    const photo: MediaFile = { buffer: Buffer.from('img'), filename: 'poster.jpg', mimetype: 'image/jpeg' };

    const { successful, failed } = await publisher.publishToPages(
      { text: 'Launch', files: [{ ...video, thumbnailUrl: undefined }, photo] },
      [page]
    );

    expect(failed).toEqual([]);
    expect(successful[0].result).toEqual({ separate_posts: ['v1'], partial: true });
    expect(successful[0].warning).toBe(
      'launch.mp4 was published, but the photo post (poster.jpg) failed: Invalid parameter. ' +
        'Post the rest by hand: a retry would publish the videos again.'
    );
  });

  it('keeps a thumbnail warning next to the partial-publish warning', async () => {
    let videoUploads = 0;
    mockedAxios.post.mockImplementation(async (url: string) => {
      if (url.endsWith('/thumbnails')) throw new Error('Permissions error');
      if (url.endsWith('/p1/videos') && ++videoUploads === 2) throw new Error('Upload timed out');
      return { data: { id: 'v1' } };
    });

    const { successful } = await publisher.publishToPages(
      { text: 'Launch', files: [video, { ...video, filename: 'teaser.mp4' }] },
      [page]
    );

    expect(successful[0].warning).toBe(
      'launch.mp4 was published, but its thumbnail was not set: Permissions error ' +
        'launch.mp4 was published, but teaser.mp4 failed: Upload timed out. ' +
        'Post the rest by hand: a retry would publish the videos again.'
    );
  });

  it('still fails the page when the first video fails, so it can be retried', async () => {
    mockedAxios.post.mockRejectedValue(new Error('Upload timed out'));

    const { successful, failed } = await publisher.publishToPages(
      { text: 'Launch', files: [{ ...video, thumbnailUrl: undefined }] },
      [page]
    );

    expect(successful).toEqual([]);
    expect(failed).toEqual([{ platform: 'facebook', page_id: 'p1', error: { message: 'Upload timed out' } }]);
  });

  it('does not touch thumbnails for a video without one', async () => {
    mockedAxios.post.mockResolvedValue({ data: { id: 'v1' } });

    await publisher.publishToPages({ text: 'Launch', files: [{ ...video, thumbnailUrl: undefined }] }, [page]);

    expect(postTo('/thumbnails')).toBeUndefined();
  });
});
