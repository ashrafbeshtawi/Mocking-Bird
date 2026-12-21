jest.mock('@/lib/api-auth', () => ({
  getAuthUserId: jest.fn(),
}));

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: { query: jest.fn() },
}));

jest.mock('@/lib/media/store', () => ({
  deleteUserMedia: jest.fn().mockResolvedValue(0),
}));

jest.mock('@/lib/publishers/youtube', () => ({
  revokeYouTubeTokens: jest.fn(),
}));

jest.mock('@/lib/publishers/tiktok', () => ({
  revokeTikTokTokens: jest.fn(),
}));

import { DELETE } from '@/app/api/account/route';
import { getAuthUserId } from '@/lib/api-auth';
import { deleteUserMedia } from '@/lib/media/store';
import pool from '@/lib/db';
import { revokeYouTubeTokens } from '@/lib/publishers/youtube';
import { revokeTikTokTokens } from '@/lib/publishers/tiktok';

const mockGetAuthUserId = getAuthUserId as jest.MockedFunction<typeof getAuthUserId>;
const mockQuery = pool.query as jest.Mock;

describe('DELETE /api/account', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetAuthUserId.mockResolvedValue('42');
  });

  it('rejects unauthenticated requests', async () => {
    mockGetAuthUserId.mockResolvedValue(null);

    const response = await DELETE();

    expect(response.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("deletes the user's uploaded files before the user row", async () => {
    const deleteMock = deleteUserMedia as jest.Mock;
    mockQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rowCount: 1 });

    const response = await DELETE();

    expect(response.status).toBe(200);
    expect(deleteMock).toHaveBeenCalledWith('42');
    expect(deleteMock.mock.invocationCallOrder[0]).toBeLessThan(
      mockQuery.mock.invocationCallOrder[mockQuery.mock.calls.length - 1]
    );
  });

  it("revokes the user's YouTube access at Google before deleting the user row", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ refresh_token: 'r1' }, { refresh_token: 'r2' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rowCount: 1 });

    const response = await DELETE();

    expect(response.status).toBe(200);
    expect(revokeYouTubeTokens).toHaveBeenCalledWith(['r1', 'r2']);
    expect(mockQuery).toHaveBeenLastCalledWith(expect.stringContaining('DELETE FROM users WHERE id = $1'), ['42']);
  });

  it("revokes the user's TikTok access before deleting the user row", async () => {
    const tiktokAccount = { access_token: 'a1', refresh_token: 'r1', expires_at: new Date() };
    mockQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [tiktokAccount] })
      .mockResolvedValueOnce({ rowCount: 1 });

    const response = await DELETE();

    expect(response.status).toBe(200);
    expect(revokeTikTokTokens).toHaveBeenCalledWith([tiktokAccount]);
    expect(mockQuery).toHaveBeenLastCalledWith(expect.stringContaining('DELETE FROM users WHERE id = $1'), ['42']);
  });

  it('returns 500 and keeps the account when the database fails', async () => {
    (deleteUserMedia as jest.Mock).mockResolvedValueOnce(0);
    mockQuery.mockRejectedValueOnce(new Error('connection refused'));

    const response = await DELETE();

    expect(response.status).toBe(500);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });
});
