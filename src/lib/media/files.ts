import { randomBytes } from 'crypto';
import { createReadStream } from 'fs';
import { mkdir, open, readFile, rename, stat, unlink } from 'fs/promises';
import path from 'path';
import { Readable } from 'stream';

/**
 * Uploaded media lives on our own server: one file per upload in MEDIA_DIR, named
 * `<id>.<ext>` with a random, unguessable id, and served publicly at /media/<id>.<ext>.
 * This module only touches the file system (no database), so publishers can use it.
 */

/** Directory the media volume is mounted at. */
export function mediaDir(): string {
  return process.env.MEDIA_DIR || '/data/media';
}

/** URL path prefix media is served under (src/app/media/[file]/route.ts). */
export const MEDIA_PATH_PREFIX = '/media/';

export type MediaResourceType = 'image' | 'video';

interface MediaType {
  ext: string;
  mime: string;
  resourceType: MediaResourceType;
}

/** The only types we store and serve; anything else is refused at upload. */
export const MEDIA_TYPES: readonly MediaType[] = [
  { ext: 'jpg', mime: 'image/jpeg', resourceType: 'image' },
  { ext: 'png', mime: 'image/png', resourceType: 'image' },
  { ext: 'webp', mime: 'image/webp', resourceType: 'image' },
  { ext: 'gif', mime: 'image/gif', resourceType: 'image' },
  { ext: 'mp4', mime: 'video/mp4', resourceType: 'video' },
  { ext: 'mov', mime: 'video/quicktime', resourceType: 'video' },
  { ext: 'webm', mime: 'video/webm', resourceType: 'video' },
];

export const mediaTypeForMime = (mime: string): MediaType | undefined =>
  MEDIA_TYPES.find((t) => t.mime === mime.split(';')[0].trim().toLowerCase());

export const mediaTypeForExt = (ext: string): MediaType | undefined => MEDIA_TYPES.find((t) => t.ext === ext);

const MB = 1024 * 1024;

const envMegabytes = (name: string, fallback: number): number => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/** Largest upload accepted per resource type (MEDIA_MAX_IMAGE_MB / MEDIA_MAX_VIDEO_MB). */
export function maxBytesFor(resourceType: MediaResourceType): number {
  return resourceType === 'video'
    ? envMegabytes('MEDIA_MAX_VIDEO_MB', 512) * MB
    : envMegabytes('MEDIA_MAX_IMAGE_MB', 25) * MB;
}

/**
 * Most a single user may have stored at once (MEDIA_MAX_USER_MB, default 2048).
 * Anyone can sign in, and the files sit on the same disk as Postgres and the
 * other services, so one account must not be able to fill it.
 */
export function maxUserBytes(): number {
  return envMegabytes('MEDIA_MAX_USER_MB', 2048) * MB;
}

/** Custom video thumbnails: JPEG, at most YouTube's 2 MB. */
export const THUMBNAIL_MIME = 'image/jpeg';
export const THUMBNAIL_MAX_BYTES = 2 * MB;

// 16 random bytes as base64url: 22 characters, 128 bits, not guessable.
const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const FILE_NAME_PATTERN = /^([A-Za-z0-9_-]{22})\.([a-z0-9]{2,5})$/;

export const newMediaId = (): string => randomBytes(16).toString('base64url');

export interface MediaFileRef {
  id: string;
  ext: string;
}

/** `<id>.<ext>` when it is exactly a media file name we could have written, otherwise null. */
export function parseMediaFileName(name: string): MediaFileRef | null {
  const match = FILE_NAME_PATTERN.exec(name);
  if (!match || !mediaTypeForExt(match[2])) return null;
  return { id: match[1], ext: match[2] };
}

/**
 * Absolute path of a media file. Only validated ids and known extensions get here,
 * so the result can never point outside MEDIA_DIR.
 */
export function mediaFilePath({ id, ext }: MediaFileRef): string {
  if (!ID_PATTERN.test(id) || !mediaTypeForExt(ext)) {
    throw new Error('Invalid media file reference');
  }
  return path.join(mediaDir(), `${id}.${ext}`);
}

/** Public base URL of the app (NEXTAUTH_URL), falling back to the request's origin. */
function publicBase(requestUrl?: string): string {
  return process.env.NEXTAUTH_URL || requestUrl || 'http://localhost:3000';
}

/** Public URL of a media file, e.g. https://mockingbird.datenflow.de/media/<id>.mp4 */
export function mediaPublicUrl(ref: MediaFileRef, requestUrl?: string): string {
  return new URL(`${MEDIA_PATH_PREFIX}${ref.id}.${ref.ext}`, publicBase(requestUrl)).toString();
}

/**
 * The media file a URL points to, when it is one of ours: a /media/<id>.<ext> path
 * on our public origin (any origin when NEXTAUTH_URL is not set). Everything else,
 * old Cloudinary URLs included, is null and handled as a remote URL.
 */
export function ownMediaFromUrl(url: string): MediaFileRef | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const base = process.env.NEXTAUTH_URL;
  if (base) {
    try {
      if (new URL(base).origin !== parsed.origin) return null;
    } catch {
      return null;
    }
  }
  if (!parsed.pathname.startsWith(MEDIA_PATH_PREFIX)) return null;
  return parseMediaFileName(parsed.pathname.slice(MEDIA_PATH_PREFIX.length));
}

export const isOwnMediaUrl = (url: string): boolean => ownMediaFromUrl(url) !== null;

/** Size of a stored file, or null when it does not exist. */
export async function mediaFileSize(ref: MediaFileRef): Promise<number | null> {
  try {
    const info = await stat(mediaFilePath(ref));
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

/** Streams (part of) a stored file; `end` is inclusive like in HTTP ranges. */
export function mediaReadStream(ref: MediaFileRef, range?: { start: number; end: number }): ReadableStream<Uint8Array> {
  const stream = createReadStream(mediaFilePath(ref), range);
  return Readable.toWeb(stream) as ReadableStream<Uint8Array>;
}

/** The bytes of one of our media URLs, read from disk; null for any other URL. */
export async function readOwnMedia(url: string): Promise<{ buffer: Buffer; mime: string } | null> {
  const ref = ownMediaFromUrl(url);
  if (!ref) return null;
  const buffer = await readFile(mediaFilePath(ref));
  return { buffer, mime: mediaTypeForExt(ref.ext)!.mime };
}

/**
 * Like fetch(url), but our own media is read from disk instead of being downloaded
 * from ourselves. Old Cloudinary (and any other) URLs are fetched as before.
 */
export async function fetchMedia(url: string): Promise<Response> {
  const ref = ownMediaFromUrl(url);
  if (!ref) return fetch(url);
  const size = await mediaFileSize(ref);
  if (size === null) return new Response(null, { status: 404, statusText: 'Not Found' });
  return new Response(mediaReadStream(ref), {
    status: 200,
    headers: { 'content-type': mediaTypeForExt(ref.ext)!.mime, 'content-length': String(size) },
  });
}

/**
 * The byte range an HTTP Range header asks for: a range (end inclusive),
 * 'unsatisfiable' (answer 416), or null to send the whole file.
 */
export function parseRange(header: string | null, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  // Multiple ranges or other units: answering with the whole file is allowed
  if (!match || (match[1] === '' && match[2] === '')) return null;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (suffix === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(size - suffix, 0), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (start >= size || start > end) return 'unsatisfiable';
  return { start, end };
}

/** An upload that cannot be stored; `status` is the HTTP status to answer with. */
export class MediaError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'MediaError';
  }
}

const startsWith = (bytes: Uint8Array, signature: number[], offset = 0) =>
  bytes.length >= offset + signature.length && signature.every((b, i) => bytes[offset + i] === b);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/**
 * Whether the first bytes of a file match its declared type, so a script or HTML
 * page cannot be stored under an image or video type.
 */
export function matchesSignature(head: Uint8Array, mime: string): boolean {
  switch (mime) {
    case 'image/jpeg':
      return startsWith(head, [0xff, 0xd8, 0xff]);
    case 'image/png':
      return startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/gif':
      return startsWith(head, ascii('GIF87a')) || startsWith(head, ascii('GIF89a'));
    case 'image/webp':
      return startsWith(head, ascii('RIFF')) && startsWith(head, ascii('WEBP'), 8);
    case 'video/webm':
      return startsWith(head, [0x1a, 0x45, 0xdf, 0xa3]);
    case 'video/mp4':
    case 'video/quicktime':
      // ISO base media: a box size, then the box type (ftyp; old QuickTime files may start with other atoms)
      return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].some((box) => startsWith(head, ascii(box), 4));
    default:
      return false;
  }
}

/** The stored type a file's first bytes reveal, for downloads with a missing or generic Content-Type. */
export function sniffMime(head: Uint8Array): string | undefined {
  return ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'video/webm', 'video/mp4'].find((mime) =>
    matchesSignature(head, mime)
  );
}

const SIGNATURE_BYTES = 12;

/**
 * Writes a stream to `<id>.<ext>` in MEDIA_DIR: first to a temporary `.part` file,
 * renamed once complete, so a half-written upload is never served. Aborts with a
 * 413 MediaError as soon as the stream passes `maxBytes`, and with a 415 when the
 * content does not match `mime`. Returns the size in bytes. `tooLargeMessage`
 * replaces the 413 message when the limit is not the per-file one.
 */
export async function writeMediaFile(
  ref: MediaFileRef,
  body: ReadableStream<Uint8Array>,
  { mime, maxBytes, tooLargeMessage }: { mime: string; maxBytes: number; tooLargeMessage?: string }
): Promise<number> {
  const finalPath = mediaFilePath(ref);
  const partPath = `${finalPath}.part`;
  await mkdir(mediaDir(), { recursive: true });

  // A file handle rather than a write stream: it is open before the first byte and
  // closed before the `.part` file is removed on error, so nothing is left behind.
  const out = await open(partPath, 'wx');
  let isClosed = false;
  const close = async () => {
    if (isClosed) return;
    isClosed = true;
    await out.close();
  };

  const reader = body.getReader();
  let size = 0;
  let head = new Uint8Array(0);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        throw new MediaError(tooLargeMessage ?? `The file is larger than ${Math.round(maxBytes / MB)} MB.`, 413);
      }
      if (head.length < SIGNATURE_BYTES) {
        const merged = new Uint8Array(head.length + value.byteLength);
        merged.set(head);
        merged.set(value, head.length);
        head = merged.subarray(0, SIGNATURE_BYTES);
        if (head.length >= SIGNATURE_BYTES && !matchesSignature(head, mime)) {
          throw new MediaError(`The file content is not a valid ${mime} file.`, 415);
        }
      }
      await out.write(value);
    }
    if (size === 0) throw new MediaError('The file is empty.', 400);
    if (head.length < SIGNATURE_BYTES && !matchesSignature(head, mime)) {
      throw new MediaError(`The file content is not a valid ${mime} file.`, 415);
    }
    await close();
    await rename(partPath, finalPath);
    return size;
  } catch (error) {
    reader.cancel().catch(() => {});
    await close().catch(() => {});
    await unlink(partPath).catch(() => {});
    throw error;
  }
}

/** Deletes stored files; a file that is already gone is fine. */
export async function deleteMediaFiles(refs: MediaFileRef[]): Promise<void> {
  await Promise.all(
    refs.map(async (ref) => {
      try {
        await unlink(mediaFilePath(ref));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    })
  );
}
