jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: { query: jest.fn() },
}));

jest.mock('dns/promises', () => ({
  lookup: jest.fn(),
}));

import { lookup } from 'dns/promises';
import { mkdtemp, readdir, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import pool from '@/lib/db';
import { ingestRemoteDraftMedia, isBlockedAddress } from '@/lib/media/ingest';

const mockQuery = pool.query as jest.Mock;
const mockLookup = lookup as unknown as jest.Mock;

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 1]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0]);

let dir: string;
let fetchMock: jest.SpyInstance;
const originalEnv = { ...process.env };

beforeEach(async () => {
  jest.clearAllMocks();
  dir = await mkdtemp(path.join(os.tmpdir(), 'mb-media-ingest-'));
  process.env.MEDIA_DIR = dir;
  process.env.NEXTAUTH_URL = 'https://mb.example';
  mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });
  mockLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
    const u = String(url);
    if (u.endsWith('.jpg')) return new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } });
    if (u.endsWith('.mp4')) return new Response(MP4, { headers: { 'content-type': 'application/octet-stream' } });
    if (u.endsWith('/redirect')) return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } });
    if (u.endsWith('.html')) return new Response('<html></html>', { headers: { 'content-type': 'text/html' } });
    return new Response(null, { status: 404 });
  });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  process.env = { ...originalEnv };
  jest.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('isBlockedAddress', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.20.0.5', '192.168.1.1', '169.254.169.254', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', 'nonsense'])(
    'blocks %s',
    (address) => expect(isBlockedAddress(address)).toBe(true)
  );

  it.each(['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'])('allows %s', (address) =>
    expect(isBlockedAddress(address)).toBe(false)
  );
});

describe('ingestRemoteDraftMedia', () => {
  it('downloads remote media into our store and returns draft media on our URLs', async () => {
    const media = await ingestRemoteDraftMedia(7, ['https://cdn.example/photo.jpg', { url: 'https://cdn.example/clip.mp4' }]);

    expect(media).toEqual([
      expect.objectContaining({ resourceType: 'image', format: 'jpg', originalFilename: 'https://cdn.example/photo.jpg' }),
      // Generic Content-Type: the type comes from the file's first bytes
      expect.objectContaining({ resourceType: 'video', format: 'mp4', originalFilename: 'https://cdn.example/clip.mp4' }),
    ]);
    for (const m of media) {
      expect(m.publicUrl).toBe(`https://mb.example/media/${m.publicId}.${m.format}`);
    }
    expect((await readdir(dir)).sort()).toEqual(media.map((m) => `${m.publicId}.${m.format}`).sort());
    expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO media'), expect.arrayContaining([7]));
  });

  it('attaches a JPEG thumbnail to a video and refuses one on an image', async () => {
    const [video] = await ingestRemoteDraftMedia(7, [{ url: 'https://cdn.example/clip.mp4', thumbnail_url: 'https://cdn.example/cover.jpg' }]);
    expect(video.thumbnail?.publicUrl).toMatch(/^https:\/\/mb\.example\/media\/[A-Za-z0-9_-]{22}\.jpg$/);

    await expect(
      ingestRemoteDraftMedia(7, [{ url: 'https://cdn.example/photo.jpg', thumbnail_url: 'https://cdn.example/cover.jpg' }])
    ).rejects.toThrow('thumbnail_url only applies to videos, and "https://cdn.example/photo.jpg" is an image.');
  });

  it('refuses a thumbnail that is not a JPEG', async () => {
    await expect(
      ingestRemoteDraftMedia(7, [{ url: 'https://cdn.example/clip.mp4', thumbnail_url: 'https://cdn.example/cover.mp4' }])
    ).rejects.toThrow(/Could not ingest thumbnail URL "https:\/\/cdn.example\/cover.mp4": thumbnails must be JPEG images/);
  });

  it('never downloads from private or internal addresses, also after a redirect', async () => {
    mockLookup.mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }]);
    await expect(ingestRemoteDraftMedia(7, ['https://intranet.example/a.jpg'])).rejects.toThrow('the host is not a public address');

    await expect(ingestRemoteDraftMedia(7, ['http://127.0.0.1:3000/a.jpg'])).rejects.toThrow('the host is not a public address');
    await expect(ingestRemoteDraftMedia(7, ['https://cdn.example/redirect'])).rejects.toThrow('the host is not a public address');
    await expect(ingestRemoteDraftMedia(7, ['file:///etc/passwd'])).rejects.toThrow('only http and https URLs');

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(['https://cdn.example/redirect']);
    expect(await readdir(dir)).toEqual([]);
  });

  it('refuses anything that is not an image or video', async () => {
    await expect(ingestRemoteDraftMedia(7, ['https://cdn.example/page.html'])).rejects.toThrow(/not a supported image or video/);
    await expect(ingestRemoteDraftMedia(7, ['https://cdn.example/gone.png'])).rejects.toThrow(/HTTP 404/);
  });

  it("reuses the user's own media URL without copying, and copies another user's", async () => {
    const ID = 'AbCdEfGhIjKlMnOpQrStUv';
    await writeFile(path.join(dir, `${ID}.jpg`), JPEG);
    const row = { id: ID, ext: 'jpg', mime: 'image/jpeg', size: String(JPEG.length) };

    mockQuery.mockResolvedValueOnce({ rows: [{ ...row, user_id: 7 }] });
    const [own] = await ingestRemoteDraftMedia(7, [`https://mb.example/media/${ID}.jpg`]);
    expect(own.publicUrl).toBe(`https://mb.example/media/${ID}.jpg`);
    expect(await readdir(dir)).toEqual([`${ID}.jpg`]);

    mockQuery.mockResolvedValueOnce({ rows: [{ ...row, user_id: 99 }] });
    const [copy] = await ingestRemoteDraftMedia(7, [`https://mb.example/media/${ID}.jpg`]);
    expect(copy.publicId).not.toBe(ID);
    expect(await readdir(dir)).toHaveLength(2);

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
