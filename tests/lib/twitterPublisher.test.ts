const mockTweet = jest.fn();
const mockUploadMedia = jest.fn();

jest.mock('twitter-api-v2', () => {
  const actual = jest.requireActual('twitter-api-v2');
  return { ...actual, TwitterApi: jest.fn(() => ({ v1: { uploadMedia: mockUploadMedia }, v2: { tweet: mockTweet } })) };
});
jest.mock('@/lib/media/bucket', () => jest.requireActual('../helpers/memoryBucket').createMemoryBucket());

import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { ApiResponseError } from 'twitter-api-v2';
import type { Pool } from 'pg';
import { TwitterPublisherV1 } from '@/lib/publishers/twitterv1.1';
import type { MediaFile } from '@/types/interfaces';
import { buildMediaUrl, clearBucket, storeMedia } from '../helpers/memoryBucket';

const account = { x_user_id: '42', username: 'ByteSizedAINews', oauth_token: 't', oauth_token_secret: 's' };

const apiError = (code: number, data: object) =>
  new ApiResponseError(`Request failed with code ${code}`, {
    code,
    data,
    headers: {},
    rateLimit: undefined,
    request: {} as never,
    response: { headers: {} } as never,
  });

describe('TwitterPublisherV1 failure messages', () => {
  const originalEnv = process.env;
  let publisher: TwitterPublisherV1;

  beforeAll(() => {
    process.env = { ...originalEnv, X_API_KEY: 'key', X_API_KEY_SECRET: 'secret' };
    publisher = new TwitterPublisherV1({} as Pool);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  beforeEach(() => {
    mockTweet.mockReset();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  it('reports the title and detail of an X problem response', async () => {
    mockTweet.mockRejectedValue(
      apiError(402, { title: 'CreditsDepleted', detail: 'Your enrolled account does not have any credits.' })
    );

    const { failed } = await publisher.publishToAccounts('hello', [account]);

    expect(failed).toEqual([
      expect.objectContaining({
        account_id: '42',
        error: expect.objectContaining({
          message: 'CreditsDepleted: Your enrolled account does not have any credits.',
          code: '402',
        }),
      }),
    ]);
  });

  it('reports the first entry of an X errors array', async () => {
    mockTweet.mockRejectedValue(apiError(403, { errors: [{ message: 'Duplicate content', code: 187 }] }));

    const { failed } = await publisher.publishToAccounts('hello', [account]);

    expect(failed[0].error).toEqual(expect.objectContaining({ message: 'Duplicate content', code: '187' }));
  });

  it('falls back to the error message for other failures', async () => {
    mockTweet.mockRejectedValue(new Error('socket hang up'));

    const { failed } = await publisher.publishToAccounts('hello', [account]);

    expect(failed[0].error.message).toBe('socket hang up');
  });
});

describe('TwitterPublisherV1 media', () => {
  const originalEnv = process.env;
  let publisher: TwitterPublisherV1;
  const video: MediaFile = { url: buildMediaUrl('video1', 'mp4'), filename: 'launch.mp4', mimetype: 'video/mp4' };

  beforeAll(() => {
    process.env = { ...originalEnv, X_API_KEY: 'key', X_API_KEY_SECRET: 'secret', NEXTAUTH_URL: 'https://mb.example' };
    publisher = new TwitterPublisherV1({} as Pool);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  beforeEach(() => {
    mockTweet.mockReset().mockResolvedValue({ data: { id: 't1' } });
    mockUploadMedia.mockReset();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    clearBucket();
  });

  it('uploads each file from a temporary copy on disk and deletes it afterwards', async () => {
    storeMedia(video.url, 'video bytes');
    const uploaded: { path: string; content: string }[] = [];
    mockUploadMedia.mockImplementation(async (file: unknown) => {
      expect(typeof file).toBe('string');
      uploaded.push({ path: file as string, content: await readFile(file as string, 'utf8') });
      return 'media1';
    });

    const { successful, failed } = await publisher.publishToAccounts('hello', [account, { ...account, x_user_id: '43' }], [video]);

    expect(failed).toEqual([]);
    expect(successful).toHaveLength(2);
    expect(mockUploadMedia).toHaveBeenCalledWith(expect.any(String), { mimeType: 'video/mp4' });
    // One copy shared by both accounts
    expect(new Set(uploaded.map((u) => u.path)).size).toBe(1);
    expect(uploaded[0].content).toBe('video bytes');
    expect(existsSync(uploaded[0].path)).toBe(false);
    expect(mockTweet).toHaveBeenCalledWith('hello', { media: { media_ids: ['media1'] } });
  });

  it('deletes the temporary copy when the upload fails', async () => {
    storeMedia(video.url, 'video bytes');
    let uploadedPath = '';
    mockUploadMedia.mockImplementation(async (file: string) => {
      uploadedPath = file;
      throw new Error('media too long');
    });

    const { failed } = await publisher.publishToAccounts('hello', [account], [video]);

    expect(failed[0].error.message).toBe('media too long');
    expect(uploadedPath).not.toBe('');
    expect(existsSync(uploadedPath)).toBe(false);
  });

  it('fails every account, naming the file, when a file cannot be read', async () => {
    const { successful, failed } = await publisher.publishToAccounts('hello', [account], [video]);

    expect(successful).toEqual([]);
    expect(failed).toEqual([
      {
        platform: 'x',
        account_id: '42',
        error: { message: expect.stringContaining('Could not read "launch.mp4": the file is gone') },
      },
    ]);
    expect(mockUploadMedia).not.toHaveBeenCalled();
    expect(mockTweet).not.toHaveBeenCalled();
  });
});
