/**
 * @jest-environment node
 */
import http from 'http';
import net, { type AddressInfo } from 'net';
import type { Pool } from 'pg';
import { FacebookPublisher } from '@/lib/publishers/facebook';
import { InstagramPublisher } from '@/lib/publishers/instagram';
import { ApiRequestError, TwitterApi } from 'twitter-api-v2';
import { PUBLISH_TIMEOUT_MS, createPublishHttp, fetchWithTimeout, publishTimeoutPlugin } from '@/lib/publishers/http';
import { processCloudinaryMedia } from '@/lib/publish/validators/mediaValidator';
import { requestErrorCause } from '@/lib/publishers/twitterv1.1';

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

  it('a hung Cloudinary download ends as a media error instead of hanging the publish', async () => {
    const result = await processCloudinaryMedia(
      [{ publicId: 'a', publicUrl: `${baseUrl}/a.jpg`, resourceType: 'image', format: 'jpg', originalFilename: 'a.jpg' }],
      undefined,
      100
    );

    expect(result.files).toEqual([]);
    expect(result.allFailed).toBe(true);
    expect(result.errors[0]).toMatch(/a\.jpg.*(timeout|abort)/i);
  });

  it('the X client plugin times out a hung request', async () => {
    // twitter-api-v2 sends every request over https, and the HTTP server above answers a TLS
    // handshake with 400. A raw TCP server that accepts and stays silent stalls the handshake.
    const sockets: net.Socket[] = [];
    const silent = net.createServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const { port } = silent.address() as AddressInfo;

    const client = new TwitterApi(
      { appKey: 'k', appSecret: 's', accessToken: 't', accessSecret: 'x' },
      { plugins: [publishTimeoutPlugin(100)] }
    );

    try {
      // An empty prefix keeps the client from prepending https://api.x.com/2/.
      const error = await client.v2
        .get(`https://127.0.0.1:${port}/2/tweets`, {}, { prefix: '' })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiRequestError);
      expect(requestErrorCause(error as ApiRequestError)?.message).toMatch(/timeout/i);
    } finally {
      sockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => silent.close(resolve));
    }
  });

  it('the X client plugin keeps a timeout the call set itself', () => {
    const params = { url: '/', method: 'GET', timeout: 5 };
    publishTimeoutPlugin(100).onBeforeRequestConfig!({ params } as never);
    expect(params.timeout).toBe(5);
  });
});
