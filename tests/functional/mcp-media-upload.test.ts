import { createHash, randomBytes } from 'crypto';
import { callMcpTool, db, fetchPage, mcpToolJson } from './helpers';

// An MCP client uploads a file through a one-time link from create_media_upload,
// finds it with list_media and attaches it to a draft.

// A PNG signature followed by filler: enough for the content check.
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 56 }, (_, i) => i)]);

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

let userId: number;
let token: string;

const callTool = (name: string, args: Record<string, unknown>) => callMcpTool(token, name, args);

/** POSTs a file to an upload link. The link names NEXTAUTH_URL; the test app answers on baseUrl. */
const uploadTo = (uploadUrl: string) =>
  fetchPage(new URL(uploadUrl).pathname, { method: 'POST', headers: { 'content-type': 'image/png' }, body: png });

beforeAll(async () => {
  userId = (
    await db.query(`INSERT INTO users (name, email) VALUES ('MCP Upload', $1) RETURNING id`, [
      `mcp-upload-${Date.now()}@example.com`,
    ])
  ).rows[0].id;
  token = randomBytes(24).toString('hex');
  await db.query("INSERT INTO mcp_tokens (user_id, token_hash, title, account_access) VALUES ($1, $2, 'Uploads', $3)", [
    userId,
    sha256(token),
    ['all'],
  ]);
});

afterAll(async () => {
  await db.query('DELETE FROM users WHERE id = $1', [userId]);
  await db.end();
});

describe('MCP media upload', () => {
  it('uploads a file through a one-time link, lists it and attaches it to a draft as it is', async () => {
    const link = mcpToolJson(await callTool('create_media_upload', {}));
    expect(link.upload_url).toMatch(/^https:\/\/localhost:3000\/api\/media\/upload\/[A-Za-z0-9_-]{43}$/);
    expect(new Date(link.expires_at).getTime()).toBeGreaterThan(Date.now());

    const upload = await uploadTo(link.upload_url);
    expect(upload.status).toBe(201);
    const { publicUrl } = await upload.json();

    // The link works for one upload only
    expect((await uploadTo(link.upload_url)).status).toBe(401);

    const listed = mcpToolJson(await callTool('list_media', {}));
    expect(listed).toEqual(expect.objectContaining({ total: 1, limit: 20, offset: 0 }));
    expect(listed.media).toEqual([expect.objectContaining({ url: publicUrl, type: 'image/png', size: png.byteLength })]);
    const lifetime = new Date(listed.media[0].expires_at).getTime() - new Date(listed.media[0].uploaded_at).getTime();
    expect(lifetime).toBe(7 * 24 * 60 * 60 * 1000);

    const { draft } = mcpToolJson(await callTool('add_draft', { text: 'with an upload', media: [publicUrl] }));
    expect(draft.media).toEqual([expect.objectContaining({ publicUrl })]);
    const { rows } = await db.query('SELECT COUNT(*)::int AS count FROM media WHERE user_id = $1', [userId]);
    expect(rows[0].count).toBe(1);
  });

  it('refuses an expired link', async () => {
    const link = mcpToolJson(await callTool('create_media_upload', {}));
    await db.query("UPDATE media_upload_links SET expires_at = NOW() - interval '1 minute' WHERE token_hash = $1", [
      sha256(new URL(link.upload_url).pathname.split('/').pop()!),
    ]);

    const response = await uploadTo(link.upload_url);

    expect(response.status).toBe(401);
    expect((await response.json()).error).toMatch(/create_media_upload/);
  });
});
