import { readFile } from 'fs/promises';

/**
 * In-memory stand-in for src/lib/media/bucket.ts in unit tests:
 *
 *   jest.mock('@/lib/media/bucket', () => jest.requireActual('../helpers/memoryBucket').createMemoryBucket());
 *
 * Range requests are not modelled; the real bucket's ranges are covered by the
 * functional tests against Garage.
 */

interface StoredObject {
  bytes: Uint8Array;
  mime: string;
  lastModified: number;
}

const objects = new Map<string, StoredObject>();

export const listStoredKeys = (): string[] => [...objects.keys()].sort();
export const getStoredBytes = (key: string): Uint8Array | undefined => objects.get(key)?.bytes;
export const clearBucket = () => objects.clear();

export function storeObject(key: string, bytes: Uint8Array, lastModified = Date.now(), mime = 'application/octet-stream') {
  objects.set(key, { bytes, mime, lastModified });
}

/** Public URL of a test media file; `name` is padded to a 22-character id. */
export const buildMediaUrl = (name: string, ext = 'jpg') => `https://mb.example/media/${name.padEnd(22, '0')}.${ext}`;

/** Stores `bytes` as the file behind a media URL. */
export function storeMedia(url: string, bytes: string | Uint8Array) {
  storeObject(url.slice(url.lastIndexOf('/') + 1), typeof bytes === 'string' ? Buffer.from(bytes) : bytes);
}

export const createMemoryBucket = () => ({
  putObject: jest.fn(async (key: string, filePath: string, mime: string) => {
    storeObject(key, new Uint8Array(await readFile(filePath)), Date.now(), mime);
  }),
  getObject: jest.fn(async (key: string, { method = 'GET' }: { method?: 'GET' | 'HEAD' } = {}) => {
    const object = objects.get(key);
    if (!object) return new Response('NoSuchKey', { status: 404 });
    return new Response(method === 'HEAD' ? null : object.bytes.slice(), {
      status: 200,
      headers: { 'content-length': String(object.bytes.length), 'content-type': object.mime },
    });
  }),
  deleteObject: jest.fn(async (key: string) => {
    objects.delete(key);
  }),
  listObjects: jest.fn(async () => [...objects].map(([key, { lastModified }]) => ({ key, lastModified }))),
});
