/**
 * @jest-environment node
 */
import http from 'http';
import type { AddressInfo } from 'net';
import type { Pool } from 'pg';
import { FacebookPublisher } from '@/lib/publishers/facebook';
import { InstagramPublisher } from '@/lib/publishers/instagram';
import { PUBLISH_TIMEOUT_MS, createPublishHttp, fetchWithTimeout } from '@/lib/publishers/http';

// Accepts every connection and never answers, like a stalled Graph API call.
let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  server = http.createServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  jest.spyOn(console, 'info').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

describe('publisher HTTP timeouts', () => {
  it('defaults to two minutes', () => {
    expect(PUBLISH_TIMEOUT_MS).toBe(120_000);
    expect(createPublishHttp().defaults.timeout).toBe(120_000);
  });

  it('a hung Facebook request ends as a failed page instead of hanging the publish', async () => {
    const stalled = createPublishHttp(100);
    // Send the Graph API call to the silent server instead of graph.facebook.com.
    stalled.interceptors.request.use((config) => ({ ...config, url: `${baseUrl}/feed` }));
    const publisher = new FacebookPublisher({} as Pool, [0, 0, 0], stalled);

    const { successful, failed } = await publisher.publishToPages(
      { text: 'Hello' },
      [{ page_id: 'p1', page_name: 'Page', page_access_token: 'token' }]
    );

    expect(successful).toEqual([]);
    expect(failed).toHaveLength(1);
    expect(failed[0].page_id).toBe('p1');
    expect(failed[0].error.message).toMatch(/timeout/i);
  });

  it('a hung Instagram request ends as a failed account instead of hanging the publish', async () => {
    const stalled = createPublishHttp(100);
    stalled.interceptors.request.use((config) => ({ ...config, url: `${baseUrl}/media` }));
    const publisher = new InstagramPublisher({} as Pool, stalled);

    const { successful, failed } = await publisher.publishToFeed(
      {
        text: 'Hello',
        cloudinaryMedia: [{
          publicId: 'a', publicUrl: 'https://res.cloudinary.com/a.jpg', resourceType: 'image', format: 'jpg', originalFilename: 'a.jpg',
        }],
      },
      [{ instagram_account_id: 'ig1', username: 'ig', page_access_token: 'token', facebook_page_id: 'p1' }]
    );

    expect(successful).toEqual([]);
    expect(failed).toHaveLength(1);
    expect(failed[0].instagram_account_id).toBe('ig1');
    expect(failed[0].error.message).toMatch(/timeout/i);
  });

  it('fetchWithTimeout aborts a hung request', async () => {
    await expect(fetchWithTimeout(baseUrl, {}, 100)).rejects.toThrow(/timeout|abort/i);
  });

  it('fetchWithTimeout keeps a signal the caller passed', async () => {
    const controller = new AbortController();
    const pending = fetchWithTimeout(baseUrl, { signal: controller.signal }, 60_000);
    controller.abort();
    await expect(pending).rejects.toThrow(/abort/i);
  });
});
