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
  });
});

describe('cleanUpMedia', () => {
  it('deletes the media rows older than MEDIA_RETENTION_DAYS and the expired upload links, and returns how many media rows', async () => {
    process.env.MEDIA_RETENTION_DAYS = '14';
    const query = jest.fn().mockResolvedValue({ rowCount: 3 });

    await expect(cleanUpMedia({ query } as unknown as Pool)).resolves.toBe(3);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM media WHERE created_at'), [14]);
    expect(query).toHaveBeenCalledWith('DELETE FROM media_upload_links WHERE expires_at < NOW()');
  });
});
