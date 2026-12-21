import { AwsClient } from 'aws4fetch';
import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import { request as httpRequest } from 'http';
import { request as httpsRequest } from 'https';
import { pipeline } from 'stream/promises';

/**
 * The S3 bucket uploaded media lives in: Garage in production, reached over the
 * internal Docker network and not exposed to the internet. The app is the only
 * client; files reach the outside world through /media/<id>.<ext>.
 * This module only speaks S3. Keys are `<id>.<ext>` names that files.ts has
 * validated, so they need no escaping.
 */

interface Bucket {
  /** Signs a request to `<S3_ENDPOINT>/<S3_BUCKET><path>`. */
  sign: (path: string, init?: RequestInit) => Promise<Request>;
  /** Signs and sends it with fetch. */
  send: (path: string, init?: RequestInit) => Promise<Response>;
}

function buildBucketClient(): Bucket {
  const { S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY } = process.env;
  if (!S3_ENDPOINT || !S3_BUCKET || !S3_ACCESS_KEY_ID || !S3_SECRET_ACCESS_KEY) {
    throw new Error('Media storage is not configured (S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY)');
  }
  const client = new AwsClient({
    accessKeyId: S3_ACCESS_KEY_ID,
    secretAccessKey: S3_SECRET_ACCESS_KEY,
    service: 's3',
    // Garage checks the region in the signature against its s3_region
    region: process.env.S3_REGION || 'garage',
    // A failed call surfaces right away: /media requests must not hang in back-off
    retries: 0,
  });
  const base = `${S3_ENDPOINT.replace(/\/+$/, '')}/${S3_BUCKET}`;
  const sign = (path: string, init: RequestInit = {}) => client.sign(`${base}${path}`, init);
  const send = async (path: string, init: RequestInit = {}) => {
    const signed = await sign(path, init);
    // Next.js patches fetch. Without `no-store` it treats these calls as cacheable;
    // without a signal of our own it dedupes GETs by keeping a tee'd copy of the
    // body for the rest of the request. Both hold whole videos in memory, and the
    // tee'd copy makes body.cancel() wait forever.
    return fetch(signed.url, {
      method: signed.method,
      headers: signed.headers,
      body: init.body,
      cache: 'no-store',
      signal: new AbortController().signal,
    });
  };
  return { sign, send };
}

async function buildS3Error(operation: string, key: string, response: Response): Promise<Error> {
  const detail = (await response.text().catch(() => '')).slice(0, 300);
  return new Error(`S3 ${operation} ${key} failed with ${response.status}: ${detail}`);
}

/**
 * Uploads a local file as `key`. Sent with node:http rather than fetch: fetch
 * reads the request body into memory faster than the bucket takes it (a whole
 * video), while a piped file stream waits for the socket.
 */
export async function putObject(key: string, filePath: string, mime: string): Promise<void> {
  const { size } = await stat(filePath);
  const signed = await buildBucketClient().sign(`/${key}`, {
    method: 'PUT',
    headers: { 'Content-Type': mime, 'Content-Length': String(size) },
  });
  const request = signed.url.startsWith('https:') ? httpsRequest : httpRequest;
  const { status, body } = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(signed.url, { method: 'PUT', headers: Object.fromEntries(signed.headers) }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    pipeline(createReadStream(filePath), req).catch(reject);
  });
  if (status < 200 || status >= 300) {
    throw new Error(`S3 PUT ${key} failed with ${status}: ${body.slice(0, 300)}`);
  }
}

/**
 * The bucket's answer for `key`, unchanged: 200 with the bytes, 206 or 416 for a
 * Range, 404 when there is no such object. The caller reads or cancels the body.
 */
export async function getObject(key: string, { method = 'GET', range }: { method?: 'GET' | 'HEAD'; range?: string | null } = {}): Promise<Response> {
  return buildBucketClient().send(`/${key}`, { method, headers: range ? { Range: range } : {} });
}

/** Deletes `key`; an object that is already gone is fine. */
export async function deleteObject(key: string): Promise<void> {
  const response = await buildBucketClient().send(`/${key}`, { method: 'DELETE' });
  if (!response.ok && response.status !== 404) throw await buildS3Error('DELETE', key, response);
  await response.body?.cancel();
}

const unescapeXml = (s: string) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** Every object in the bucket with its upload time (ms since epoch). */
export async function listObjects(): Promise<Array<{ key: string; lastModified: number }>> {
  const { send } = buildBucketClient();
  const objects: Array<{ key: string; lastModified: number }> = [];
  let token: string | undefined;
  do {
    const query = new URLSearchParams({ 'list-type': '2' });
    if (token) query.set('continuation-token', token);
    const response = await send(`?${query}`);
    if (!response.ok) throw await buildS3Error('LIST', '', response);
    const xml = await response.text();
    // ponytail: regex over ListObjectsV2 XML; enough for our own flat keys, use an XML parser if keys get structure
    for (const [, entry] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = /<Key>([\s\S]*?)<\/Key>/.exec(entry)?.[1];
      const lastModified = Date.parse(/<LastModified>([\s\S]*?)<\/LastModified>/.exec(entry)?.[1] ?? '');
      if (key) objects.push({ key: unescapeXml(key), lastModified });
    }
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
      ? unescapeXml(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? '') || undefined
      : undefined;
  } while (token);
  return objects;
}
