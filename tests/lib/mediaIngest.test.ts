jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: { query: jest.fn() },
}));

jest.mock('dns', () => ({
  lookup: jest.fn(),
}));

jest.mock('@/lib/media/bucket', () => jest.requireActual('../helpers/memoryBucket').createMemoryBucket());

import { lookup } from 'dns';
import { EventEmitter } from 'events';
import http, { type ClientRequest, type IncomingMessage, type RequestOptions } from 'http';
import https from 'https';
import { isIP, type AddressInfo } from 'net';
import { Readable } from 'stream';
import pool from '@/lib/db';
import { ingestRemoteDraftMedia, isBlockedAddress } from '@/lib/media/ingest';
import { clearBucket, listStoredKeys, storeObject } from '../helpers/memoryBucket';

const mockQuery = pool.query as jest.Mock;
const mockLookup = lookup as unknown as jest.Mock;

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 1]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0]);

type LookupCallback = (error: Error | null, addresses: { address: string; family: number }[]) => void;

/** Makes every DNS lookup answer with `address`. */
const answerLookup = (address: string) =>
  mockLookup.mockImplementation((_host: string, _options: unknown, callback: LookupCallback) =>
    callback(null, [{ address, family: isIP(address) }])
  );

const originalEnv = { ...process.env };

beforeEach(() => {
  jest.clearAllMocks();
  clearBucket();
  process.env.NEXTAUTH_URL = 'https://mb.example';
  mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });
  answerLookup('93.184.216.34');
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  process.env = { ...originalEnv };
  jest.restoreAllMocks();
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
  // The network of these tests answers by the end of the URL. Like net.connect, it
  // resolves a host name with the request's own `lookup` before it connects, and
  // connects to an IP address directly.
  const requested: string[] = [];
  const responses: IncomingMessage[] = [];

  function respond(url: URL): IncomingMessage {
    const [statusCode, headers, body]: [number, Record<string, string>, Uint8Array | string] = url.pathname.endsWith('.jpg')
      ? [200, { 'content-type': 'image/jpeg' }, JPEG]
      : url.pathname.endsWith('.mp4')
        ? [200, { 'content-type': 'application/octet-stream' }, MP4]
        : url.pathname.endsWith('/redirect')
          ? [302, { location: 'http://169.254.169.254/latest' }, 'moved']
          : url.pathname.endsWith('.html')
            ? [200, { 'content-type': 'text/html' }, '<html></html>']
            : [404, {}, 'not found'];
    const response = Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers }) as unknown as IncomingMessage;
    responses.push(response);
    return response;
  }

  function requestFromTestNetwork(
    url: string | URL,
    { lookup: lookupHost }: RequestOptions,
    onResponse: (response: IncomingMessage) => void
  ): ClientRequest {
    const target = new URL(url);
    const request = new EventEmitter() as ClientRequest;
    request.end = (() => {
      const connect = (error: Error | null) => {
        if (error) return request.emit('error', error);
        requested.push(target.href);
        onResponse(respond(target));
      };
      const host = target.hostname.replace(/^\[|\]$/g, '');
      if (isIP(host)) connect(null);
      else lookupHost!(host, { all: true }, (error) => connect(error));
      return request;
    }) as ClientRequest['end'];
    return request;
  }

  beforeEach(() => {
    requested.length = 0;
    responses.length = 0;
    jest.spyOn(http, 'request').mockImplementation(requestFromTestNetwork as typeof http.request);
    jest.spyOn(https, 'request').mockImplementation(requestFromTestNetwork as typeof https.request);
  });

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
    expect(listStoredKeys()).toEqual(media.map((m) => `${m.publicId}.${m.format}`).sort());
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
    mockLookup.mockImplementationOnce((_host: string, _options: unknown, callback: LookupCallback) =>
      callback(null, [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }])
    );
    await expect(ingestRemoteDraftMedia(7, ['https://intranet.example/a.jpg'])).rejects.toThrow('the host is not a public address');

    await expect(ingestRemoteDraftMedia(7, ['http://127.0.0.1:3000/a.jpg'])).rejects.toThrow('the host is not a public address');
    await expect(ingestRemoteDraftMedia(7, ['http://[::1]/a.jpg'])).rejects.toThrow('the host is not a public address');
    await expect(ingestRemoteDraftMedia(7, ['https://cdn.example/redirect'])).rejects.toThrow('the host is not a public address');
    await expect(ingestRemoteDraftMedia(7, ['file:///etc/passwd'])).rejects.toThrow('only http and https URLs');

    expect(requested).toEqual(['https://cdn.example/redirect']);
    expect(listStoredKeys()).toEqual([]);
  });

  it('refuses anything that is not an image or video', async () => {
    await expect(ingestRemoteDraftMedia(7, ['https://cdn.example/page.html'])).rejects.toThrow(/not a supported image or video/);
    await expect(ingestRemoteDraftMedia(7, ['https://cdn.example/gone.png'])).rejects.toThrow(/HTTP 404/);
  });

  it('closes the connection of every response it does not read', async () => {
    await expect(ingestRemoteDraftMedia(7, ['https://cdn.example/gone.png'])).rejects.toThrow(/HTTP 404/);
    await expect(ingestRemoteDraftMedia(7, ['https://cdn.example/redirect'])).rejects.toThrow('the host is not a public address');

    expect(responses.map((response) => [response.statusCode, response.destroyed])).toEqual([
      [404, true],
      [302, true],
    ]);
  });

  it("reuses the user's own media URL without copying, and copies another user's", async () => {
    const ID = 'AbCdEfGhIjKlMnOpQrStUv';
    storeObject(`${ID}.jpg`, JPEG);
    const row = { id: ID, ext: 'jpg', mime: 'image/jpeg', size: String(JPEG.length) };

    mockQuery.mockResolvedValueOnce({ rows: [{ ...row, user_id: 7 }] });
    const [own] = await ingestRemoteDraftMedia(7, [`https://mb.example/media/${ID}.jpg`]);
    expect(own.publicUrl).toBe(`https://mb.example/media/${ID}.jpg`);
    expect(listStoredKeys()).toEqual([`${ID}.jpg`]);

    mockQuery.mockResolvedValueOnce({ rows: [{ ...row, user_id: 99 }] });
    const [copy] = await ingestRemoteDraftMedia(7, [`https://mb.example/media/${ID}.jpg`]);
    expect(copy.publicId).not.toBe(ID);
    expect(listStoredKeys()).toHaveLength(2);

    expect(requested).toEqual([]);
  });

  it('refuses one of our own JPEGs over 2 MB as a thumbnail', async () => {
    const ID = 'AbCdEfGhIjKlMnOpQrStUv';
    mockQuery.mockImplementation(async (sql: string) =>
      sql.includes('WHERE id = $1')
        ? { rows: [{ id: ID, ext: 'jpg', mime: 'image/jpeg', size: String(3 * 1024 * 1024), user_id: 7 }] }
        : { rows: [], rowCount: 1 }
    );

    await expect(
      ingestRemoteDraftMedia(7, [{ url: 'https://cdn.example/clip.mp4', thumbnail_url: `https://mb.example/media/${ID}.jpg` }])
    ).rejects.toThrow(`Could not ingest thumbnail URL "https://mb.example/media/${ID}.jpg": thumbnails must be at most 2 MB`);
  });

  it('stores all media of a draft or none: a failed URL deletes the files stored for the others', async () => {
    const OWN_ID = 'AbCdEfGhIjKlMnOpQrStUv';
    storeObject(`${OWN_ID}.jpg`, JPEG);
    mockQuery.mockImplementation(async (sql: string) =>
      sql.includes('WHERE id = $1')
        ? { rows: [{ id: OWN_ID, ext: 'jpg', mime: 'image/jpeg', size: String(JPEG.length), user_id: 7 }] }
        : { rows: [], rowCount: 1 }
    );

    await expect(
      ingestRemoteDraftMedia(7, [
        `https://mb.example/media/${OWN_ID}.jpg`,
        'https://cdn.example/photo.jpg',
        { url: 'https://cdn.example/clip.mp4', thumbnail_url: 'https://cdn.example/missing' },
      ])
    ).rejects.toThrow('Could not ingest thumbnail URL "https://cdn.example/missing": HTTP 404');

    // The photo and the video are gone again; the user's own file, used as it is, stays
    expect(listStoredKeys()).toEqual([`${OWN_ID}.jpg`]);
    const deleted = mockQuery.mock.calls.find(([sql]) => sql.startsWith('DELETE FROM media'));
    expect(deleted?.[1][0]).toBe(7);
    expect(deleted?.[1][1]).toHaveLength(2);
    expect(deleted?.[1][1]).not.toContain(OWN_ID);
  });
});

describe('the download connection', () => {
  it('checks the addresses it connects to, resolved once when it opens', async () => {
    const hits: string[] = [];
    const server = http.createServer((request, response) => {
      hits.push(request.url ?? '');
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    answerLookup('127.0.0.1');

    try {
      await expect(ingestRemoteDraftMedia(7, [`http://media.example:${port}/a.jpg`])).rejects.toThrow(
        'the host is not a public address'
      );
    } finally {
      server.close();
    }

    expect(mockLookup).toHaveBeenCalledTimes(1);
    expect(mockLookup).toHaveBeenCalledWith('media.example', expect.objectContaining({ all: true }), expect.any(Function));
    expect(hits).toEqual([]);
  });
});
