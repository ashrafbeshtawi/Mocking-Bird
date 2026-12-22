import type { Pool } from 'pg';
import { cleanUpMedia, getRetentionDays } from '@/lib/media/cleanup';

const originalEnv = { ...process.env };

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  process.env = { ...originalEnv };
  jest.restoreAllMocks();
});

describe('getRetentionDays', () => {
  it('reads MEDIA_RETENTION_DAYS and defaults to 7', () => {
    delete process.env.MEDIA_RETENTION_DAYS;
    expect(getRetentionDays()).toBe(7);
    process.env.MEDIA_RETENTION_DAYS = '30';
    expect(getRetentionDays()).toBe(30);
    process.env.MEDIA_RETENTION_DAYS = '0';
    expect(getRetentionDays()).toBe(7);
    process.env.MEDIA_RETENTION_DAYS = '1.5';
    expect(getRetentionDays()).toBe(7);
  });
});

describe('cleanUpMedia', () => {
  it('deletes the media rows older than MEDIA_RETENTION_DAYS and returns how many', async () => {
    process.env.MEDIA_RETENTION_DAYS = '14';
    const query = jest.fn().mockResolvedValue({ rowCount: 3 });

    await expect(cleanUpMedia({ query } as unknown as Pool)).resolves.toBe(3);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM media'), [14]);
  });
});
