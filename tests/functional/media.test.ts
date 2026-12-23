import { cleanUpMedia } from '@/lib/media/cleanup';
import { authedFetch, db, fetchPage } from './helpers';

// The production image stores uploads in the Garage bucket of compose.yaml and
// serves them from there, ranges included.

// A PNG signature followed by filler: enough for the content check.
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 56 }, (_, i) => i)]);

let userId: number;

beforeAll(async () => {
  userId = (await db.query(`INSERT INTO users (name, email) VALUES ('Media Test', $1) RETURNING id`, [`media-${Date.now()}@example.com`]))
    .rows[0].id;
});

afterAll(async () => {
  await db.query('DELETE FROM users WHERE id = $1', [userId]);
  await db.end();
});

const upload = (body: Uint8Array, contentType: string, query = '') =>
  authedFetch(userId, `/api/media/upload${query}`, {
    method: 'POST',
    headers: { 'content-type': contentType, 'x-file-name': encodeURIComponent('pic.png') },
    body,
  });

const insertRecord = (id: string, ageDays: number, size = 1) =>
  db.query(
    `INSERT INTO media (id, user_id, ext, mime, size, created_at)
     VALUES ($1, $2, 'png', 'image/png', $3, NOW() - make_interval(days => $4))`,
    [id, userId, size, ageDays]
  );

describe('media store', () => {
  it('refuses uploads without a session', async () => {
    const response = await fetchPage('/api/media/upload', { method: 'POST', headers: { 'content-type': 'image/png' }, body: png });
    expect(response.status).toBe(401);
  });

  it('refuses content that does not match its type', async () => {
    const response = await upload(new TextEncoder().encode('<html><script>alert(1)</script></html>'), 'image/png');
    expect(response.status).toBe(415);
  });

  it('stores an upload and serves it publicly, with ranges', async () => {
    const response = await upload(png, 'image/png');
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body).toEqual(
      expect.objectContaining({ resourceType: 'image', format: 'png', bytes: png.byteLength, originalFilename: 'pic.png' })
    );
    const { pathname } = new URL(body.publicUrl);
    expect(pathname).toMatch(/^\/media\/[A-Za-z0-9_-]{22}\.png$/);

    const { rows } = await db.query('SELECT user_id, size FROM media WHERE id = $1', [body.publicId]);
    expect(rows).toEqual([{ user_id: userId, size: String(png.byteLength) }]);

    // No session: the platforms fetch it anonymously
    const file = await fetchPage(pathname);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-type')).toBe('image/png');
    expect(file.headers.get('accept-ranges')).toBe('bytes');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(png);

    const part = await fetchPage(pathname, { headers: { range: 'bytes=0-7' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 0-7/${png.byteLength}`);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(png.subarray(0, 8));

    const tail = await fetchPage(pathname, { headers: { range: 'bytes=-4' } });
    expect(tail.status).toBe(206);
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(png.subarray(-4));

    const past = await fetchPage(pathname, { headers: { range: 'bytes=1000-' } });
    expect(past.status).toBe(416);
    expect(past.headers.get('content-range')).toBe(`bytes */${png.byteLength}`);

    const head = await fetchPage(pathname, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(String(png.byteLength));
  });

  it('answers 404 for unknown files', async () => {
    expect((await fetchPage('/media/AAAAAAAAAAAAAAAAAAAAAA.png')).status).toBe(404);
  });

  it('the cleanup deletes the records older than MEDIA_RETENTION_DAYS (default 7) and keeps newer ones', async () => {
    await insertRecord('ExpiredExpiredExpired0', 8);
    await insertRecord('RecentRecentRecentRec0', 6);

    await cleanUpMedia(db);

    const { rows } = await db.query('SELECT id FROM media WHERE id = ANY($1::text[]) ORDER BY id', [
      ['ExpiredExpiredExpired0', 'RecentRecentRecentRec0'],
    ]);
    expect(rows).toEqual([{ id: 'RecentRecentRecentRec0' }]);
  });

  it('counts only records younger than MEDIA_RETENTION_DAYS toward the quota (MEDIA_MAX_USER_MB, default 2048)', async () => {
    const fullQuota = 2048 * 1024 * 1024;
    const ids = ['OldFullOldFullOldFull0', 'NewFullNewFullNewFull0'];
    try {
      await insertRecord(ids[0], 8, fullQuota);
      expect((await upload(png, 'image/png')).status).toBe(201);

      await insertRecord(ids[1], 1, fullQuota);
      expect((await upload(png, 'image/png')).status).toBe(413);
    } finally {
      await db.query('DELETE FROM media WHERE id = ANY($1::text[])', [ids]);
    }
  });

  it('deletes the files with the account', async () => {
    const owner = (await db.query(`INSERT INTO users (name, email) VALUES ('Media Owner', $1) RETURNING id`, [`media-owner-${Date.now()}@example.com`]))
      .rows[0].id;
    const uploaded = await authedFetch(owner, '/api/media/upload', {
      method: 'POST',
      headers: { 'content-type': 'image/png' },
      body: png,
    });
    expect(uploaded.status).toBe(201);
    const { pathname } = new URL((await uploaded.json()).publicUrl);
    expect((await fetchPage(pathname)).status).toBe(200);

    expect((await authedFetch(owner, '/api/account', { method: 'DELETE' })).status).toBe(200);
    expect((await fetchPage(pathname)).status).toBe(404);
  });
});
