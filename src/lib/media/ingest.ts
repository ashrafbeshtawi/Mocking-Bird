import { lookup } from 'dns/promises';
import { BlockList, isIP } from 'net';
import { createLogger } from '@/lib/logger';
import type { DraftMedia } from '@/lib/drafts';
import {
  MediaError,
  getMediaObject,
  getMaxBytes,
  findMediaTypeByMime,
  isOwnMediaUrl,
  parseOwnMediaUrl,
  sniffMime,
} from './files';
import { findMedia, saveMedia, type StoredMedia } from './store';

/**
 * Copies remote media into our own store, so drafts written by AI clients (MCP)
 * reference files we control instead of external links that may expire.
 */

const logger = createLogger('MediaIngest');

// Custom video thumbnails: JPEG, the one format every platform's cover accepts, and at
// most YouTube's 2 MB.
const THUMBNAIL_MIME = 'image/jpeg';
const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

// Addresses a download must never reach: our own host, the private network and
// cloud metadata endpoints.
const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

/** Whether an IP address is private, loopback, link-local or otherwise not public. */
export function isBlockedAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return blocked.check(address, 'ipv4');
  if (version !== 6) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return blocked.check(mapped[1], 'ipv4');
  return blocked.check(address, 'ipv6');
}

/** Throws unless the URL is plain http(s) to a host that resolves only to public addresses. */
async function assertPublicUrl(url: URL): Promise<void> {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('only http and https URLs can be downloaded');
  }
  if (url.username || url.password) throw new Error('URLs with credentials are not allowed');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some(({ address }) => isBlockedAddress(address))) {
    throw new Error('the host is not a public address');
  }
}

/** Fetches a public URL, following up to 3 redirects and checking every hop. */
async function fetchPublic(url: string): Promise<Response> {
  let current = new URL(url);
  for (let hop = 0; ; hop++) {
    await assertPublicUrl(current);
    const response = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      if (hop >= MAX_REDIRECTS) throw new Error('too many redirects');
      await response.body?.cancel();
      current = new URL(location, current);
      continue;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  }
}

/** Puts the first bytes of a stream back in front of the rest. */
function prepend(head: Uint8Array, rest: ReadableStreamDefaultReader<Uint8Array>): ReadableStream<Uint8Array> {
  let sentHead = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentHead) {
        sentHead = true;
        if (head.byteLength > 0) {
          controller.enqueue(head);
          return;
        }
      }
      const { done, value } = await rest.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return rest.cancel(reason);
    },
  });
}

/**
 * Downloads a public URL into the store for the user. The type comes from the
 * Content-Type, or from the first bytes when the server sends a generic one;
 * size limits and content checks are the same as for uploads.
 */
async function downloadIntoStore(
  userId: number,
  url: string,
  { thumbnail = false }: { thumbnail?: boolean } = {}
): Promise<StoredMedia> {
  const response = await fetchPublic(url);
  if (!response.body) throw new Error('empty response');

  const reader = response.body.getReader();
  const first = await reader.read();
  const head = first.done ? new Uint8Array(0) : first.value;
  const declared = findMediaTypeByMime(response.headers.get('content-type') ?? '');
  const mime = declared?.mime ?? sniffMime(head);
  const type = mime ? findMediaTypeByMime(mime) : undefined;
  if (!type) {
    await reader.cancel();
    throw new Error('not a supported image or video (JPEG, PNG, WebP, GIF, MP4, MOV, WebM)');
  }
  if (thumbnail && type.mime !== THUMBNAIL_MIME) {
    await reader.cancel();
    throw new Error('thumbnails must be JPEG images');
  }
  const maxBytes = thumbnail ? THUMBNAIL_MAX_BYTES : getMaxBytes(type.resourceType);
  const declaredSize = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
    await reader.cancel();
    throw new MediaError(`the file is larger than ${Math.round(maxBytes / (1024 * 1024))} MB`, 413);
  }
  return saveMedia(userId, prepend(head, reader), {
    mime: type.mime,
    maxBytes,
    declaredSize: Number.isFinite(declaredSize) && declaredSize > 0 ? declaredSize : undefined,
  });
}

/**
 * The stored file for a URL: one of ours is reused as it is (no copy), anything
 * else is downloaded.
 */
async function storeUrl(userId: number, url: string, options: { thumbnail?: boolean } = {}): Promise<StoredMedia> {
  if (isOwnMediaUrl(url)) {
    const own = parseOwnMediaUrl(url);
    const existing = await findMedia(own);
    if (!existing) throw new Error('this media file no longer exists');
    if (options.thumbnail && existing.mime !== THUMBNAIL_MIME) throw new Error('thumbnails must be JPEG images');
    if (existing.userId === userId) return existing;
    // Another user's file goes when they delete their account, so this user gets a copy
    // (its known size, so the copy reserves only that much of the user's quota)
    const original = await getMediaObject(own);
    if (!original.ok || !original.body) {
      await original.body?.cancel();
      throw new Error('this media file no longer exists');
    }
    return saveMedia(userId, original.body, {
      mime: existing.mime,
      maxBytes: Number.MAX_SAFE_INTEGER,
      declaredSize: existing.size,
    });
  }
  return downloadIntoStore(userId, url, options);
}

/** A remote media URL, or a video URL with the URL of its custom thumbnail. */
export type RemoteMediaItem = string | { url: string; thumbnail_url?: string };

const getErrorMessage = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error');

/**
 * Stores the media of a draft written over MCP and returns the draft media.
 * Throws on the first URL that cannot be stored, naming it in the message.
 */
export async function ingestRemoteDraftMedia(userId: number, items: RemoteMediaItem[]): Promise<DraftMedia[]> {
  logger.info('Ingesting remote media', { userId, count: items.length });
  return Promise.all(
    items.map(async (item): Promise<DraftMedia> => {
      const url = typeof item === 'string' ? item : item.url;
      let media: StoredMedia;
      try {
        media = await storeUrl(userId, url);
      } catch (error) {
        logger.error('Remote media ingestion failed', { url, error: getErrorMessage(error) });
        throw new Error(`Could not ingest media URL "${url}": ${getErrorMessage(error)}`);
      }
      const draftMedia: DraftMedia = {
        publicId: media.id,
        publicUrl: media.publicUrl,
        resourceType: media.resourceType,
        format: media.ext,
        originalFilename: url,
      };
      if (typeof item === 'string' || !item.thumbnail_url) return draftMedia;
      if (media.resourceType !== 'video') {
        throw new Error(`thumbnail_url only applies to videos, and "${url}" is an image.`);
      }
      try {
        const thumbnail = await storeUrl(userId, item.thumbnail_url, { thumbnail: true });
        return { ...draftMedia, thumbnail: { publicId: thumbnail.id, publicUrl: thumbnail.publicUrl } };
      } catch (error) {
        logger.error('Remote thumbnail ingestion failed', { url: item.thumbnail_url, error: getErrorMessage(error) });
        throw new Error(`Could not ingest thumbnail URL "${item.thumbnail_url}": ${getErrorMessage(error)}`);
      }
    })
  );
}
