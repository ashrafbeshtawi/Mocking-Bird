import { mkdtemp, readdir, rm, utimes, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import type { Pool } from 'pg';
import { cleanupMedia, retentionDays } from '@/lib/media/cleanup';

const DAY = 24 * 60 * 60 * 1000;
const id = (c: string) => c.repeat(22);

let dir: string;
let query: jest.Mock;
const originalEnv = { ...process.env };

const touch = async (name: string, ageMs: number) => {
  const file = path.join(dir, name);
  await writeFile(file, 'x');
  const time = new Date(Date.now() - ageMs);
  await utimes(file, time, time);
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'mb-media-cleanup-'));
  process.env.MEDIA_DIR = dir;
  query = jest.fn();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  process.env = { ...originalEnv };
  jest.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('retentionDays', () => {
  it('defaults to 7 and reads MEDIA_RETENTION_DAYS', () => {
    delete process.env.MEDIA_RETENTION_DAYS;
    expect(retentionDays()).toBe(7);
    process.env.MEDIA_RETENTION_DAYS = '30';
    expect(retentionDays()).toBe(30);
    process.env.MEDIA_RETENTION_DAYS = '0';
    expect(retentionDays()).toBe(7);
  });
});

describe('cleanupMedia', () => {
  it('deletes old media no draft or retryable history entry references', async () => {
    await touch(`${id('A')}.jpg`, 30 * DAY);
    await touch(`${id('B')}.mp4`, 30 * DAY);
    query
      .mockResolvedValueOnce({ rows: [{ id: id('A'), ext: 'jpg' }] }) // unreferenced and old
      .mockResolvedValueOnce({ rowCount: 1 }) // DELETE A
      .mockResolvedValueOnce({ rows: [{ id: id('B') }] }); // B is still a known record

    const result = await cleanupMedia({ query } as unknown as Pool);

    expect(result).toEqual({ deleted: 1, orphansDeleted: 0 });
    expect(await readdir(dir)).toEqual([`${id('B')}.mp4`]);
    const [sql, params] = query.mock.calls[0];
    expect(params).toEqual([7]);
    // Referenced by a draft, or by a stored post with a failed destination (retry)
    expect(sql).toContain('FROM drafts d');
    expect(sql).toContain('FROM publish_history h');
    expect(sql).toContain("dest->>'success' = 'false'");
    expect(sql).toContain('h.post_text IS NOT NULL');
    expect(query).toHaveBeenCalledWith('DELETE FROM media WHERE id = $1', [id('A')]);
  });

  it('removes old files without a record and stale partial uploads, and nothing else', async () => {
    await touch(`${id('C')}.jpg`, 30 * DAY); // orphan, old → deleted
    await touch(`${id('D')}.jpg`, 1 * DAY); // orphan, recent → kept
    await touch(`${id('E')}.mp4.part`, 2 * DAY); // abandoned upload → deleted
    await touch(`${id('F')}.mp4.part`, 60_000); // upload in progress → kept
    await touch('README.txt', 365 * DAY); // not ours → kept
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] });

    const result = await cleanupMedia({ query } as unknown as Pool);

    expect(result).toEqual({ deleted: 0, orphansDeleted: 2 });
    expect((await readdir(dir)).sort()).toEqual([`${id('D')}.jpg`, `${id('F')}.mp4.part`, 'README.txt'].sort());
  });

  it('copes with a media directory that does not exist yet', async () => {
    process.env.MEDIA_DIR = path.join(dir, 'missing');
    query.mockResolvedValueOnce({ rows: [] });

    await expect(cleanupMedia({ query } as unknown as Pool)).resolves.toEqual({ deleted: 0, orphansDeleted: 0 });
  });
});
