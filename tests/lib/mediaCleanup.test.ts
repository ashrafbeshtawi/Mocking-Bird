jest.mock('@/lib/media/bucket', () => jest.requireActual('../helpers/memoryBucket').memoryBucket());

import type { Pool } from 'pg';
import { cleanupMedia, retentionDays } from '@/lib/media/cleanup';
import { clearBucket, storedKeys, storeObject } from '../helpers/memoryBucket';

const DAY = 24 * 60 * 60 * 1000;
const id = (c: string) => c.repeat(22);

let query: jest.Mock;
const originalEnv = { ...process.env };

const store = (key: string, ageMs: number) => storeObject(key, new Uint8Array([1]), Date.now() - ageMs);

beforeEach(() => {
  clearBucket();
  query = jest.fn();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  process.env = { ...originalEnv };
  jest.restoreAllMocks();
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
    store(`${id('A')}.jpg`, 30 * DAY);
    store(`${id('B')}.mp4`, 30 * DAY);
    query
      .mockResolvedValueOnce({ rows: [{ id: id('A'), ext: 'jpg' }] }) // unreferenced and old
      .mockResolvedValueOnce({ rowCount: 1 }) // DELETE A
      .mockResolvedValueOnce({ rows: [{ id: id('B') }] }); // B is still a known record

    const result = await cleanupMedia({ query } as unknown as Pool);

    expect(result).toEqual({ deleted: 1, orphansDeleted: 0 });
    expect(storedKeys()).toEqual([`${id('B')}.mp4`]);
    const [sql, params] = query.mock.calls[0];
    expect(params).toEqual([7]);
    // Referenced by a draft, or by a stored post with a failed destination (retry)
    expect(sql).toContain('FROM drafts d');
    expect(sql).toContain('FROM publish_history h');
    expect(sql).toContain("dest->>'success' = 'false'");
    expect(sql).toContain('h.post_text IS NOT NULL');
    expect(query).toHaveBeenCalledWith('DELETE FROM media WHERE id = $1', [id('A')]);
  });

  it('removes old objects without a record, and nothing else', async () => {
    store(`${id('C')}.jpg`, 30 * DAY); // orphan, old → deleted
    store(`${id('D')}.jpg`, 1 * DAY); // orphan, recent → kept
    store(`${id('E')}.mp4`, 30 * DAY); // old, still has its record → kept
    store('README.txt', 365 * DAY); // not ours → kept
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ id: id('E') }] });

    const result = await cleanupMedia({ query } as unknown as Pool);

    expect(result).toEqual({ deleted: 0, orphansDeleted: 1 });
    expect(storedKeys()).toEqual([`${id('D')}.jpg`, `${id('E')}.mp4`, 'README.txt']);
    expect(query).toHaveBeenLastCalledWith('SELECT id FROM media WHERE id = ANY($1::text[])', [[id('C'), id('E')]]);
  });

  it('copes with an empty bucket', async () => {
    query.mockResolvedValueOnce({ rows: [] });

    await expect(cleanupMedia({ query } as unknown as Pool)).resolves.toEqual({ deleted: 0, orphansDeleted: 0 });
  });
});
