import { createHash } from 'crypto';

jest.mock('@/lib/api-auth', () => ({
  getAuthUserId: jest.fn(),
}));

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: { query: jest.fn() },
}));

jest.mock('@/lib/media/bucket', () => jest.requireActual('../helpers/memoryBucket').createMemoryBucket());

import { POST } from '@/app/api/media/upload/route';
import { POST as POST_WITH_LINK } from '@/app/api/media/upload/[token]/route';
import { GET, HEAD } from '@/app/media/[file]/route';
import { getAuthUserId } from '@/lib/api-auth';
import pool from '@/lib/db';
import { getObject } from '@/lib/media/bucket';
import { countUserInFlightBytes } from '@/lib/media/store';
import { clearBucket, getStoredBytes, listStoredKeys, storeObject } from '../helpers/memoryBucket';

const mockGetAuthUserId = getAuthUserId as jest.MockedFunction<typeof getAuthUserId>;
const mockQuery = pool.query as jest.Mock;

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 1]);
const MP4 = new Uint8Array(1000).map((_, i) => i % 256);
MP4.set([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);

const mockGetObject = getObject as jest.Mock;
const originalEnv = { ...process.env };

beforeEach(() => {
  jest.clearAllMocks();
  clearBucket();
  process.env.NEXTAUTH_URL = 'https://mb.example';
  mockGetAuthUserId.mockResolvedValue('42');
  mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  process.env = { ...originalEnv };
  jest.restoreAllMocks();
});

const upload = (body: Uint8Array | string, headers: Record<string, string>, query = '') =>
  POST(new Request(`http://0.0.0.0:3000/api/media/upload${query}`, { method: 'POST', body, headers }));

describe('POST /api/media/upload', () => {
  it('rejects requests without a session', async () => {
    mockGetAuthUserId.mockResolvedValue(null);

    const response = await upload(JPEG, { 'content-type': 'image/jpeg' });

    expect(response.status).toBe(401);
    expect(listStoredKeys()).toEqual([]);
  });

  it('stores the file under a random id, records its owner and returns its public URL', async () => {
    const response = await upload(JPEG, { 'content-type': 'image/jpeg', 'x-file-name': encodeURIComponent('my cat.jpg') });

    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body).toEqual({
      publicId: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
      publicUrl: `https://mb.example/media/${body.publicId}.jpg`,
      resourceType: 'image',
      format: 'jpg',
      bytes: JPEG.length,
      originalFilename: 'my cat.jpg',
    });
    expect(getStoredBytes(`${body.publicId}.jpg`)).toEqual(JPEG);
    expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO media'), [
      body.publicId,
      42,
      'jpg',
      'image/jpeg',
      JPEG.length,
      2048 * 1024 * 1024,
      7,
    ]);
  });

  describe('per-user storage quota (MEDIA_MAX_USER_MB)', () => {
    const MB = 1024 * 1024;
    const mockStoredTotal = (bytes: number) =>
      mockQuery.mockImplementation(async (sql: string) =>
        sql.includes('SUM(size)') && !sql.includes('INSERT') ? { rows: [{ total: String(bytes) }] } : { rows: [], rowCount: 1 }
      );

    it('checks the stored total of the uploading user', async () => {
      await upload(JPEG, { 'content-type': 'image/jpeg' });

      expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('SUM(size)'), [42, 7]);
    });

    it('answers 413 without storing anything when the user is at the limit', async () => {
      process.env.MEDIA_MAX_USER_MB = '1';
      mockStoredTotal(MB);

      const response = await upload(JPEG, { 'content-type': 'image/jpeg' });

      expect(response.status).toBe(413);
      expect((await response.json()).error).toMatch(/1 MB limit/);
      expect(listStoredKeys()).toEqual([]);
      expect(mockQuery).not.toHaveBeenCalledWith(expect.stringContaining('INSERT INTO media'), expect.anything());
    });

    it('answers 413 before streaming when the declared size does not fit', async () => {
      process.env.MEDIA_MAX_USER_MB = '1';
      mockStoredTotal(MB - 5);

      const response = await upload(JPEG, { 'content-type': 'image/jpeg', 'content-length': String(JPEG.length) });

      expect(response.status).toBe(413);
      expect(listStoredKeys()).toEqual([]);
    });

    it('stops the stream as soon as it passes what is left', async () => {
      process.env.MEDIA_MAX_USER_MB = '1';
      mockStoredTotal(MB - 5);

      const response = await upload(JPEG, { 'content-type': 'image/jpeg' });

      expect(response.status).toBe(413);
      expect((await response.json()).error).toMatch(/limit/);
      expect(listStoredKeys()).toEqual([]);
    });

    it('removes the file again when a parallel upload used up the quota meanwhile', async () => {
      mockQuery.mockImplementation(async (sql: string) =>
        sql.includes('INSERT') ? { rows: [], rowCount: 0 } : { rows: [{ total: '0' }] }
      );

      const response = await upload(JPEG, { 'content-type': 'image/jpeg' });

      expect(response.status).toBe(413);
      expect(listStoredKeys()).toEqual([]);
    });

    it('still takes a file that fits in what is left', async () => {
      process.env.MEDIA_MAX_USER_MB = '1';
      mockStoredTotal(MB - JPEG.length);

      expect((await upload(JPEG, { 'content-type': 'image/jpeg' })).status).toBe(201);
    });

    // An upload that is still streaming holds what it may still write, so uploads
    // started at the same time cannot each stream up to the per-file limit.
    describe('parallel uploads', () => {
      const waitUntil = async (condition: () => boolean) => {
        for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
        expect(condition()).toBe(true);
      };
      const openUpload = (headers: Record<string, string>) => {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({ start: (c) => { controller = c; } });
        const response = POST(
          new Request('http://0.0.0.0:3000/api/media/upload', {
            method: 'POST',
            body,
            headers,
            duplex: 'half',
          } as RequestInit)
        );
        return { response, finish: (bytes: Uint8Array) => { controller.enqueue(bytes); controller.close(); } };
      };

      it('refuses an upload while another one holds what is left', async () => {
        process.env.MEDIA_MAX_USER_MB = '1';
        mockStoredTotal(0);

        const first = openUpload({ 'content-type': 'image/jpeg' });
        await waitUntil(() => countUserInFlightBytes(42) === MB);

        const second = await upload(JPEG, { 'content-type': 'image/jpeg' });
        expect(second.status).toBe(413);
        expect((await second.json()).error).toMatch(/1 MB limit/);

        first.finish(JPEG);
        expect((await first.response).status).toBe(201);
        expect(countUserInFlightBytes(42)).toBe(0);
        expect(listStoredKeys()).toHaveLength(1);
      });

      it('reserves only the declared size, so uploads that fit together all go through', async () => {
        process.env.MEDIA_MAX_USER_MB = '1';
        mockStoredTotal(0);
        const big = new Uint8Array(600 * 1024);
        big.set(JPEG);

        const first = openUpload({ 'content-type': 'image/jpeg', 'content-length': String(big.length) });
        await waitUntil(() => countUserInFlightBytes(42) === big.length);

        // 600 KB + 600 KB does not fit in 1 MB; a small file next to it does.
        expect((await upload(big, { 'content-type': 'image/jpeg', 'content-length': String(big.length) })).status).toBe(413);
        expect((await upload(JPEG, { 'content-type': 'image/jpeg', 'content-length': String(JPEG.length) })).status).toBe(201);

        first.finish(big);
        expect((await first.response).status).toBe(201);
        expect(countUserInFlightBytes(42)).toBe(0);
      });

      it('gives the reservation back when an upload fails', async () => {
        process.env.MEDIA_MAX_USER_MB = '1';
        mockStoredTotal(0);

        expect((await upload('<html></html>', { 'content-type': 'image/jpeg' })).status).toBe(415);
        expect(countUserInFlightBytes(42)).toBe(0);
        expect((await upload(JPEG, { 'content-type': 'image/jpeg' })).status).toBe(201);
      });
    });
  });

  it.each([
    ['an unsupported type', 'text/html', '<html></html>', 415],
    ['SVG (scriptable)', 'image/svg+xml', '<svg/>', 415],
    ['content that is not what it claims', 'image/jpeg', '<html><script>x</script></html>', 415],
  ])('refuses %s', async (_case, type, body, status) => {
    const response = await upload(body, { 'content-type': type });

    expect(response.status).toBe(status);
    expect(listStoredKeys()).toEqual([]);
    expect(mockQuery).not.toHaveBeenCalledWith(expect.stringContaining('INSERT INTO media'), expect.anything());
  });

  it('refuses files over the size limit while streaming', async () => {
    process.env.MEDIA_MAX_IMAGE_MB = String(10 / (1024 * 1024)); // 10 bytes

    const response = await upload(JPEG, { 'content-type': 'image/jpeg' });

    expect(response.status).toBe(413);
    expect(listStoredKeys()).toEqual([]);
  });

  it('removes the file again when it cannot be recorded', async () => {
    mockQuery.mockRejectedValueOnce(new Error('db down'));

    const response = await upload(JPEG, { 'content-type': 'image/jpeg' });

    expect(response.status).toBe(500);
    expect(listStoredKeys()).toEqual([]);
  });
});

describe('POST /api/media/upload/<token> (one-time link)', () => {
  const TOKEN = 'one-time-token';
  const uploadWithLink = (body: Uint8Array | string, headers: Record<string, string>) =>
    POST_WITH_LINK(new Request(`http://0.0.0.0:3000/api/media/upload/${TOKEN}`, { method: 'POST', body, headers }), {
      params: Promise.resolve({ token: TOKEN }),
    });
  const claims = () => mockQuery.mock.calls.filter(([sql]) => (sql as string).startsWith('DELETE FROM media_upload_links'));

  it('stores the file for the user of the link and uses the link up', async () => {
    mockQuery.mockImplementation(async (sql: string) =>
      sql.startsWith('DELETE FROM media_upload_links') ? { rows: [{ user_id: 77 }] } : { rows: [], rowCount: 1 }
    );

    const response = await uploadWithLink(JPEG, { 'content-type': 'image/jpeg' });

    expect(response.status).toBe(201);
    expect(claims()).toEqual([[expect.any(String), [createHash('sha256').update(TOKEN).digest('hex')]]]);
    expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO media'), expect.arrayContaining([77]));
    expect(mockGetAuthUserId).not.toHaveBeenCalled();
  });

  it('refuses a link that is unknown, used or expired, and stores nothing', async () => {
    const response = await uploadWithLink(JPEG, { 'content-type': 'image/jpeg' });

    expect(response.status).toBe(401);
    expect((await response.json()).error).toMatch(/create_media_upload/);
    expect(listStoredKeys()).toEqual([]);
  });

  it('keeps the link when it refuses the request by its headers', async () => {
    const response = await uploadWithLink('<html></html>', { 'content-type': 'text/html' });

    expect(response.status).toBe(415);
    expect(claims()).toEqual([]);
  });
});

describe('GET/HEAD /media/<id>.<ext>', () => {
  const ID = 'AbCdEfGhIjKlMnOpQrStUv';
  const serve = (method: 'GET' | 'HEAD', file: string, headers: Record<string, string> = {}) =>
    (method === 'GET' ? GET : HEAD)(new Request(`http://localhost/media/${file}`, { method, headers }), {
      params: Promise.resolve({ file }),
    });

  beforeEach(() => {
    storeObject(`${ID}.mp4`, MP4);
  });

  it('serves the whole file from the bucket with its type and length', async () => {
    const response = await serve('GET', `${ID}.mp4`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('video/mp4');
    expect(response.headers.get('content-length')).toBe('1000');
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(MP4);
  });

  it('passes the Range header to the bucket and its 206 answer back', async () => {
    mockGetObject.mockResolvedValueOnce(
      new Response(MP4.slice(100, 200), {
        status: 206,
        headers: { 'content-range': 'bytes 100-199/1000', 'content-length': '100', 'content-type': 'application/octet-stream' },
      })
    );

    const response = await serve('GET', `${ID}.mp4`, { range: 'bytes=100-199' });

    expect(mockGetObject).toHaveBeenCalledWith(`${ID}.mp4`, { method: 'GET', range: 'bytes=100-199' });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 100-199/1000');
    expect(response.headers.get('content-length')).toBe('100');
    expect(response.headers.get('content-type')).toBe('video/mp4');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(MP4.subarray(100, 200));
  });

  it('answers 416 with the Content-Range of the bucket and without its error body', async () => {
    mockGetObject.mockResolvedValueOnce(
      new Response('<Error>InvalidRange</Error>', { status: 416, headers: { 'content-range': 'bytes */1000', 'content-length': '27' } })
    );

    const response = await serve('GET', `${ID}.mp4`, { range: 'bytes=5000-' });

    expect(response.status).toBe(416);
    expect(response.headers.get('content-range')).toBe('bytes */1000');
    expect(response.headers.get('content-length')).toBeNull();
    expect(await response.text()).toBe('');
  });

  it('answers HEAD with the headers only', async () => {
    const response = await serve('HEAD', `${ID}.mp4`);

    expect(mockGetObject).toHaveBeenCalledWith(`${ID}.mp4`, { method: 'HEAD', range: null });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('1000');
    expect(response.body).toBeNull();
  });

  it.each([`${'Z'.repeat(22)}.mp4`, '..%2F..%2Fetc%2Fpasswd', `${ID}.mp4.part`, `${ID}.exe`])('answers 404 for %s', async (file) => {
    expect((await serve('GET', file)).status).toBe(404);
  });

  it('answers 502 when the bucket fails or cannot be reached', async () => {
    mockGetObject.mockResolvedValueOnce(new Response('boom', { status: 500 }));
    expect((await serve('GET', `${ID}.mp4`)).status).toBe(502);

    mockGetObject.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    expect((await serve('GET', `${ID}.mp4`)).status).toBe(502);
  });
});
