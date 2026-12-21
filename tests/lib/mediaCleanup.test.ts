jest.mock('@/lib/media/bucket', () => jest.requireActual('../helpers/memoryBucket').createMemoryBucket());

import type { Pool } from 'pg';
import { cleanUpMedia, getRetentionDays } from '@/lib/media/cleanup';
import { clearBucket, listStoredKeys, storeObject } from '../helpers/memoryBucket';

const DAY = 24 * 60 * 60 * 1000;
const buildId = (c: string) => c.repeat(22);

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

describe('getRetentionDays', () => {
  it('defaults to 7 and reads MEDIA_RETENTION_DAYS', () => {
    delete process.env.MEDIA_RETENTION_DAYS;
    expect(getRetentionDays()).toBe(7);
    process.env.MEDIA_RETENTION_DAYS = '30';
    expect(getRetentionDays()).toBe(30);
    process.env.MEDIA_RETENTION_DAYS = '0';
    expect(getRetentionDays()).toBe(7);
  });
});

describe('cleanUpMedia', () => {
  it('deletes old media no draft or retryable history entry references', async () => {
    store(`${buildId('A')}.jpg`, 30 * DAY);
    store(`${buildId('B')}.mp4`, 30 * DAY);
    query
      .mockResolvedValueOnce({ rows: [{ id: buildId('A'), ext: 'jpg' }] }) // unreferenced and old
      .mockResolvedValueOnce({ rowCount: 1 }) // DELETE A
      .mockResolvedValueOnce({ rows: [{ id: buildId('B') }] }); // B is still a known record

    const result = await cleanUpMedia({ query } as unknown as Pool);

    expect(result).toEqual({ deleted: 1, orphansDeleted: 0 });
    expect(listStoredKeys()).toEqual([`${buildId('B')}.mp4`]);
    const [sql, params] = query.mock.calls[0];
    expect(params).toEqual([7]);
    // Referenced by a draft, or by a stored post with a failed destination (retry)
    expect(sql).toContain('FROM drafts d');
    expect(sql).toContain('FROM publish_history h');
    expect(sql).toContain("dest->>'success' = 'false'");
    expect(sql).toContain('h.post_text IS NOT NULL');
    expect(query).toHaveBeenCalledWith('DELETE FROM media WHERE id = $1', [buildId('A')]);
  });

  it('removes old objects without a record, and nothing else', async () => {
    store(`${buildId('C')}.jpg`, 30 * DAY); // orphan, old → deleted
    store(`${buildId('D')}.jpg`, 1 * DAY); // orphan, recent → kept
    store(`${buildId('E')}.mp4`, 30 * DAY); // old, still has its record → kept
    store('README.txt', 365 * DAY); // not ours → kept
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ id: buildId('E') }] });

    const result = await cleanUpMedia({ query } as unknown as Pool);

    expect(result).toEqual({ deleted: 0, orphansDeleted: 1 });
    expect(listStoredKeys()).toEqual([`${buildId('D')}.jpg`, `${buildId('E')}.mp4`, 'README.txt']);
    expect(query).toHaveBeenLastCalledWith('SELECT id FROM media WHERE id = ANY($1::text[])', [[buildId('C'), buildId('E')]]);
  });

  it('copes with an empty bucket', async () => {
    query.mockResolvedValueOnce({ rows: [] });

    await expect(cleanUpMedia({ query } as unknown as Pool)).resolves.toEqual({ deleted: 0, orphansDeleted: 0 });
  });
});
