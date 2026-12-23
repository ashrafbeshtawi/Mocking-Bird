jest.mock('@/lib/media/bucket', () => jest.requireActual('../helpers/memoryBucket').createMemoryBucket());

import { existsSync, readdirSync } from 'fs';
import { readFile, unlink } from 'fs/promises';
import os from 'os';
import path from 'path';
import { getObject } from '@/lib/media/bucket';
import {
  fetchMedia,
  matchesSignature,
  buildMediaKey,
  buildMediaPublicUrl,
  MediaError,
  generateMediaId,
  parseOwnMediaUrl,
  parseMediaFileName,
  sniffMime,
  writeMediaFile,
} from '@/lib/media/files';
import { checkMediaFiles, downloadMediaFile } from '@/lib/publish/mediaFiles';
import { clearBucket, getStoredBytes, listStoredKeys, storeObject } from '../helpers/memoryBucket';

const ID = 'AbCdEfGhIjKlMnOp_rSt-v';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 1]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0]);

const createStream = (...chunks: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(chunk));
      controller.close();
    },
  });

const originalEnv = { ...process.env };
const partFile = path.join(os.tmpdir(), `mockingbird-${ID}.jpg.part`);

beforeEach(() => {
  clearBucket();
  process.env.NEXTAUTH_URL = 'https://mb.example';
});

afterEach(() => {
  process.env = { ...originalEnv };
  jest.restoreAllMocks();
});

describe('media ids and file names', () => {
  it('creates 22-character url-safe ids that make valid file names', () => {
    const id = generateMediaId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(generateMediaId()).not.toBe(id);
    expect(parseMediaFileName(`${id}.mp4`)).toEqual({ id, ext: 'mp4' });
  });

  it.each([
    '../../etc/passwd',
    `${ID}.php`,
    `${ID}.mp4.part`,
    `${ID}.MP4`,
    `short.jpg`,
    `${ID}x.jpg`,
    `..%2F${ID}.jpg`,
    `${ID}.jpg/..`,
  ])('rejects %s', (name) => {
    expect(() => parseMediaFileName(name)).toThrow(`"${name}" is not a media file name`);
  });

  it('only builds bucket keys for valid references', () => {
    expect(buildMediaKey({ id: ID, ext: 'jpg' })).toBe(`${ID}.jpg`);
    expect(() => buildMediaKey({ id: '../x', ext: 'jpg' })).toThrow('Invalid media file reference');
    expect(() => buildMediaKey({ id: ID, ext: 'sh' })).toThrow('Invalid media file reference');
  });
});

describe('media URLs', () => {
  it('builds public URLs on NEXTAUTH_URL', () => {
    expect(buildMediaPublicUrl({ id: ID, ext: 'mp4' })).toBe(`https://mb.example/media/${ID}.mp4`);
  });

  it('parses the URLs it builds', () => {
    expect(parseOwnMediaUrl(buildMediaPublicUrl({ id: ID, ext: 'mp4' }))).toEqual({ id: ID, ext: 'mp4' });
  });

  it.each([
    `https://cdn.example/video/upload/v1/${ID}.mp4`,
    `https://evil.example/media/${ID}.mp4`,
    `http://mb.example/media/${ID}.mp4`,
    `https://mb.example:8443/media/${ID}.mp4`,
    `https://user:pw@mb.example/media/${ID}.mp4`,
    `https://mb.example/media/../${ID}.mp4`,
    `https://mb.example/media/x/../../etc/${ID}.mp4`,
    `https://mb.example/media/%2E%2E%2F${ID}.mp4`,
    `https://mb.example/media/${ID}.mp4?x=1`,
    `https://mb.example/media/${ID}.mp4#x`,
    `https://mb.example/media/${ID}.php`,
    `file:///media/${ID}.mp4`,
    'not a url',
  ])('throws for %s', (url) => {
    expect(() => parseOwnMediaUrl(url)).toThrow(/is not a media (URL of this app|file name)/);
  });
});

describe('file signatures', () => {
  it('matches content to the declared type', () => {
    expect(matchesSignature(JPEG, 'image/jpeg')).toBe(true);
    expect(matchesSignature(MP4, 'video/mp4')).toBe(true);
    expect(matchesSignature(MP4, 'video/quicktime')).toBe(true);
    expect(matchesSignature(new TextEncoder().encode('<html><script>'), 'image/jpeg')).toBe(false);
    expect(matchesSignature(JPEG, 'video/mp4')).toBe(false);
    expect(sniffMime(JPEG)).toBe('image/jpeg');
    expect(sniffMime(new TextEncoder().encode('hello world!'))).toBeUndefined();
  });
});

describe('writeMediaFile', () => {
  it('stores the file in the bucket and leaves no temporary file', async () => {
    const size = await writeMediaFile({ id: ID, ext: 'jpg' }, createStream(JPEG.subarray(0, 3), JPEG.subarray(3)), {
      mime: 'image/jpeg',
      maxBytes: 1000,
    });

    expect(size).toBe(JPEG.length);
    expect(getStoredBytes(`${ID}.jpg`)).toEqual(JPEG);
    expect(listStoredKeys()).toEqual([`${ID}.jpg`]);
    expect(existsSync(partFile)).toBe(false);
  });

  it('aborts with 413 once the stream passes the limit and keeps nothing', async () => {
    const write = writeMediaFile({ id: ID, ext: 'jpg' }, createStream(JPEG, JPEG), { mime: 'image/jpeg', maxBytes: 20 });

    await expect(write).rejects.toEqual(expect.objectContaining({ status: 413 }));
    await expect(write).rejects.toBeInstanceOf(MediaError);
    expect(listStoredKeys()).toEqual([]);
    expect(existsSync(partFile)).toBe(false);
  });

  it('rejects content that does not match the type with 415', async () => {
    const html = new TextEncoder().encode('<!doctype html><script>alert(1)</script>');

    await expect(
      writeMediaFile({ id: ID, ext: 'jpg' }, createStream(html), { mime: 'image/jpeg', maxBytes: 1000 })
    ).rejects.toEqual(expect.objectContaining({ status: 415 }));
    expect(listStoredKeys()).toEqual([]);
  });

  it('rejects an empty body', async () => {
    await expect(
      writeMediaFile({ id: ID, ext: 'jpg' }, createStream(), { mime: 'image/jpeg', maxBytes: 1000 })
    ).rejects.toEqual(expect.objectContaining({ status: 400 }));
  });
});

describe('reading our own media', () => {
  const cat = {
    publicId: ID,
    publicUrl: `https://mb.example/media/${ID}.jpg`,
    resourceType: 'image' as const,
    format: 'jpg',
    originalFilename: 'cat.jpg',
  };

  beforeEach(() => {
    storeObject(`${ID}.jpg`, JPEG);
  });

  it('reads our media from the bucket and refuses every other URL', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');

    const own = await fetchMedia(`https://mb.example/media/${ID}.jpg`);
    expect(own.status).toBe(200);
    expect(own.headers.get('content-type')).toBe('image/jpeg');
    expect(new Uint8Array(await own.arrayBuffer())).toEqual(JPEG);
    expect(fetchSpy).not.toHaveBeenCalled();

    const missing = await fetchMedia(`https://mb.example/media/${'Z'.repeat(22)}.jpg`);
    expect(missing.status).toBe(404);

    await expect(fetchMedia('https://cdn.example/old.jpg')).rejects.toThrow('is not a media URL of this app');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('checks our files in the bucket with HEAD and describes them without reading them', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const thumbnail = { publicId: 'thumb', publicUrl: `https://mb.example/media/${'T'.repeat(22)}.jpg` };
    (getObject as jest.Mock).mockClear();

    const files = await checkMediaFiles([{ ...cat, thumbnail }]);

    expect(files).toEqual([
      {
        url: cat.publicUrl,
        filename: 'cat.jpg',
        mimetype: 'image/jpeg',
        size: JPEG.length,
        thumbnailUrl: thumbnail.publicUrl,
      },
    ]);
    expect(getObject).toHaveBeenCalledTimes(1);
    expect(getObject).toHaveBeenCalledWith(`${ID}.jpg`, expect.objectContaining({ method: 'HEAD' }));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('checks all files of a post or none: a file that is gone fails the check, naming it', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const gone = { ...cat, publicUrl: `https://mb.example/media/${'Z'.repeat(22)}.jpg`, originalFilename: 'dog.jpg' };

    await expect(checkMediaFiles([cat, gone])).rejects.toThrow(
      'Could not read "dog.jpg": the file is gone (uploaded files are deleted 7 days after upload)'
    );
  });

  it('streams a file to a temporary file for X, which the caller deletes', async () => {
    const [file] = await checkMediaFiles([cat]);

    const filePath = await downloadMediaFile(file);

    try {
      expect(path.dirname(filePath)).toBe(os.tmpdir());
      expect(filePath).toMatch(/mockingbird-publish-[A-Za-z0-9_-]{22}\.jpg$/);
      expect(new Uint8Array(await readFile(filePath))).toEqual(JPEG);
    } finally {
      await unlink(filePath);
    }
  });

  it('names the file and leaves nothing behind when the download fails', async () => {
    const [file] = await checkMediaFiles([cat]);
    clearBucket();
    const before = readdirSync(os.tmpdir()).filter((f) => f.startsWith('mockingbird-publish-'));

    await expect(downloadMediaFile(file)).rejects.toThrow('Could not read "cat.jpg": the file is gone');
    expect(readdirSync(os.tmpdir()).filter((f) => f.startsWith('mockingbird-publish-'))).toEqual(before);
  });
});
