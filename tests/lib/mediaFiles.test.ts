import { mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  fetchMedia,
  matchesSignature,
  mediaFilePath,
  mediaPublicUrl,
  MediaError,
  newMediaId,
  ownMediaFromUrl,
  parseMediaFileName,
  parseRange,
  readOwnMedia,
  sniffMime,
  writeMediaFile,
} from '@/lib/media/files';
import { processCloudinaryMedia } from '@/lib/publish/validators/mediaValidator';

const ID = 'AbCdEfGhIjKlMnOp_rSt-v';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 1]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0]);

const streamOf = (...chunks: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(chunk));
      controller.close();
    },
  });

let dir: string;
const originalEnv = { ...process.env };

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'mb-media-'));
  process.env.MEDIA_DIR = dir;
  process.env.NEXTAUTH_URL = 'https://mb.example';
});

afterEach(async () => {
  process.env = { ...originalEnv };
  jest.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('media ids and file names', () => {
  it('creates 22-character url-safe ids that make valid file names', () => {
    const id = newMediaId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(newMediaId()).not.toBe(id);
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
    expect(parseMediaFileName(name)).toBeNull();
  });

  it('only builds paths inside MEDIA_DIR for valid references', () => {
    expect(mediaFilePath({ id: ID, ext: 'jpg' })).toBe(path.join(dir, `${ID}.jpg`));
    expect(() => mediaFilePath({ id: '../x', ext: 'jpg' })).toThrow('Invalid media file reference');
    expect(() => mediaFilePath({ id: ID, ext: 'sh' })).toThrow('Invalid media file reference');
  });
});

describe('media URLs', () => {
  it('builds public URLs on NEXTAUTH_URL', () => {
    expect(mediaPublicUrl({ id: ID, ext: 'mp4' })).toBe(`https://mb.example/media/${ID}.mp4`);
  });

  it('recognises our own media URLs only', () => {
    expect(ownMediaFromUrl(`https://mb.example/media/${ID}.mp4`)).toEqual({ id: ID, ext: 'mp4' });
    expect(ownMediaFromUrl(`https://res.cloudinary.com/demo/video/upload/v1/${ID}.mp4`)).toBeNull();
    expect(ownMediaFromUrl(`https://evil.example/media/${ID}.mp4`)).toBeNull();
    expect(ownMediaFromUrl(`https://mb.example/media/../${ID}.mp4`)).toBeNull(); // normalizes to /<id>.mp4
    expect(ownMediaFromUrl(`https://mb.example/media/x/../../etc/${ID}.mp4`)).toBeNull();
    expect(ownMediaFromUrl(`https://mb.example/media/%2E%2E%2F${ID}.mp4`)).toBeNull();
    expect(ownMediaFromUrl(`https://mb.example/media/${ID}.mp4?x=1`)).toBeNull();
    expect(ownMediaFromUrl(`https://user:pw@mb.example/media/${ID}.mp4`)).toBeNull();
    expect(ownMediaFromUrl(`file:///media/${ID}.mp4`)).toBeNull();
    expect(ownMediaFromUrl('not a url')).toBeNull();
  });
});

describe('parseRange', () => {
  it.each([
    [null, null],
    ['bytes=0-99', { start: 0, end: 99 }],
    ['bytes=100-', { start: 100, end: 999 }],
    ['bytes=-100', { start: 900, end: 999 }],
    ['bytes=900-5000', { start: 900, end: 999 }],
    ['bytes=1000-', 'unsatisfiable'],
    ['bytes=50-10', 'unsatisfiable'],
    ['bytes=-0', 'unsatisfiable'],
    ['bytes=0-1,5-6', null],
    ['items=0-1', null],
  ])('%s of 1000 bytes → %j', (header, expected) => {
    expect(parseRange(header, 1000)).toEqual(expected);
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
  it('streams the file to MEDIA_DIR and leaves no temporary file', async () => {
    const size = await writeMediaFile({ id: ID, ext: 'jpg' }, streamOf(JPEG.subarray(0, 3), JPEG.subarray(3)), {
      mime: 'image/jpeg',
      maxBytes: 1000,
    });

    expect(size).toBe(JPEG.length);
    expect(new Uint8Array(await readFile(path.join(dir, `${ID}.jpg`)))).toEqual(JPEG);
    expect(await readdir(dir)).toEqual([`${ID}.jpg`]);
  });

  it('aborts with 413 once the stream passes the limit and keeps nothing', async () => {
    const write = writeMediaFile({ id: ID, ext: 'jpg' }, streamOf(JPEG, JPEG), { mime: 'image/jpeg', maxBytes: 20 });

    await expect(write).rejects.toEqual(expect.objectContaining({ status: 413 }));
    await expect(write).rejects.toBeInstanceOf(MediaError);
    expect(await readdir(dir)).toEqual([]);
  });

  it('rejects content that does not match the type with 415', async () => {
    const html = new TextEncoder().encode('<!doctype html><script>alert(1)</script>');

    await expect(
      writeMediaFile({ id: ID, ext: 'jpg' }, streamOf(html), { mime: 'image/jpeg', maxBytes: 1000 })
    ).rejects.toEqual(expect.objectContaining({ status: 415 }));
    expect(await readdir(dir)).toEqual([]);
  });

  it('rejects an empty body', async () => {
    await expect(
      writeMediaFile({ id: ID, ext: 'jpg' }, streamOf(), { mime: 'image/jpeg', maxBytes: 1000 })
    ).rejects.toEqual(expect.objectContaining({ status: 400 }));
  });
});

describe('reading our own media', () => {
  beforeEach(async () => {
    await writeFile(path.join(dir, `${ID}.jpg`), JPEG);
  });

  it('reads our media from disk and fetches everything else', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('remote'));

    const own = await fetchMedia(`https://mb.example/media/${ID}.jpg`);
    expect(own.status).toBe(200);
    expect(own.headers.get('content-type')).toBe('image/jpeg');
    expect(new Uint8Array(await own.arrayBuffer())).toEqual(JPEG);
    expect(fetchSpy).not.toHaveBeenCalled();

    const missing = await fetchMedia(`https://mb.example/media/${'Z'.repeat(22)}.jpg`);
    expect(missing.status).toBe(404);

    await fetchMedia('https://res.cloudinary.com/demo/image/upload/old.jpg');
    expect(fetchSpy).toHaveBeenCalledWith('https://res.cloudinary.com/demo/image/upload/old.jpg');
  });

  it('readOwnMedia returns null for other URLs', async () => {
    expect((await readOwnMedia(`https://mb.example/media/${ID}.jpg`))?.buffer).toEqual(Buffer.from(JPEG));
    expect(await readOwnMedia('https://res.cloudinary.com/demo/old.jpg')).toBeNull();
  });

  it('gives Facebook and X our files from disk, with their real type', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    jest.spyOn(console, 'log').mockImplementation(() => {});

    const result = await processCloudinaryMedia([
      {
        publicId: ID,
        publicUrl: `https://mb.example/media/${ID}.jpg`,
        resourceType: 'image',
        format: 'jpg',
        originalFilename: 'cat.jpg',
      },
    ]);

    expect(result.errors).toEqual([]);
    expect(result.files).toEqual([{ buffer: Buffer.from(JPEG), filename: 'cat.jpg', mimetype: 'image/jpeg' }]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
