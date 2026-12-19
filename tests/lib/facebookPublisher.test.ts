jest.mock('axios');

import axios from 'axios';
import type { Pool } from 'pg';
import { FacebookPublisher, type FacebookPageToken } from '@/lib/publishers/facebook';
import type { MediaFile } from '@/types/interfaces';

const mockedAxios = axios as jest.Mocked<typeof axios>;

const page: FacebookPageToken = { page_id: 'p1', page_name: 'Ada Page', page_access_token: 'page-token' };

const video: MediaFile = {
  buffer: Buffer.from('video'),
  filename: 'launch.mp4',
  mimetype: 'video/mp4',
  thumbnailUrl: 'https://res.cloudinary.com/demo/image/upload/v1/thumb1.jpg',
};

process.env.CLOUDINARY_URL = 'cloudinary://123456:secret@demo';

describe('FacebookPublisher video thumbnails', () => {
  const publisher = new FacebookPublisher({} as Pool, [0, 0, 0]);
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(console, 'info').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    // The thumbnail is downloaded through fetchMedia (a new Response per attempt: a body reads once)
    fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(new Uint8Array([9, 9])));
  });

  afterEach(() => jest.restoreAllMocks());

  const postTo = (suffix: string) => mockedAxios.post.mock.calls.find(([url]) => url.endsWith(suffix));

  it('makes the custom thumbnail the preferred one of the published video', async () => {
    mockedAxios.post.mockResolvedValue({ data: { id: 'v1' } });

    const { successful, failed } = await publisher.publishToPages({ text: 'Launch', files: [video] }, [page]);

    expect(failed).toEqual([]);
    expect(successful).toEqual([{ platform: 'facebook', page_id: 'p1', result: { video_posts: ['v1'] } }]);
    expect(fetchSpy).toHaveBeenCalledWith(video.thumbnailUrl, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    const [, form, config] = postTo('/v1/thumbnails')!;
    expect(config).toMatchObject({ headers: { Authorization: 'Bearer page-token' } });
    const body = (form as { getBuffer: () => Buffer }).getBuffer().toString();
    expect(body).toMatch(/name="is_preferred"\r\n\r\ntrue/);
    expect(body).toMatch(/name="source"; filename="thumbnail.jpg"/);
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
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('never downloads a thumbnail hosted outside our Cloudinary cloud', async () => {
    mockedAxios.post.mockResolvedValue({ data: { id: 'v1' } });

    const { successful } = await publisher.publishToPages(
      { text: 'Launch', files: [{ ...video, thumbnailUrl: 'http://169.254.169.254/latest/meta-data' }] },
      [page]
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(successful[0].warning).toMatch(/thumbnail was not set/);
  });
});
