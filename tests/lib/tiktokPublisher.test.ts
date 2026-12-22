import type { Pool } from 'pg';
import { TikTokPublisher, revokeTikTokTokens, type TikTokAccountToken } from '@/lib/publishers/tiktok';
import { EMPTY_TIKTOK_SETTINGS, type TikTokPostSettings } from '@/lib/tiktok';
import type { MediaInfo } from '@/lib/publish/types';

const account = (expiresInMs: number): TikTokAccountToken => ({
  open_id: 'oid-1',
  display_name: 'Ada Dances',
  access_token: 'access',
  refresh_token: 'refresh',
  expires_at: new Date(Date.now() + expiresInMs),
});

const video: MediaInfo = {
  publicId: 'AbCdEfGhIjKlMnOpQrStUv',
  publicUrl: 'https://mb.example/media/AbCdEfGhIjKlMnOpQrStUv.mp4',
  resourceType: 'video',
  format: 'mp4',
  originalFilename: 'dance.mp4',
};

const settings: TikTokPostSettings = { ...EMPTY_TIKTOK_SETTINGS, privacyLevel: 'SELF_ONLY', allowComment: true };

const creatorData = {
  creator_nickname: 'ada',
  privacy_level_options: ['PUBLIC_TO_EVERYONE', 'SELF_ONLY'],
  comment_disabled: false,
  duet_disabled: true,
  stitch_disabled: false,
  max_video_post_duration_sec: 600,
};

const json = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('TikTokPublisher', () => {
  let query: jest.Mock;
  let publisher: TikTokPublisher;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    query = jest.fn().mockResolvedValue({ rows: [] });
    publisher = new TikTokPublisher({ query } as unknown as Pool);
    fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      if (u.endsWith('/v2/post/publish/creator_info/query/')) return json({ data: creatorData, error: { code: 'ok' } });
      if (u.endsWith('/v2/post/publish/video/init/')) {
        return json({ data: { publish_id: 'pub-42' }, error: { code: 'ok' } });
      }
      if (u.endsWith('/v2/oauth/token/')) return json({ access_token: 'fresh', refresh_token: 'rotated', expires_in: 86400 });
      throw new Error(`unexpected fetch ${u}`);
    });
    jest.spyOn(console, 'info').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  const callTo = (suffix: string) => fetchMock.mock.calls.find(([url]) => String(url).endsWith(suffix));

  it('lets TikTok pull the video from our URL, with the chosen settings and the post text as caption', async () => {
    const { successful, failed } = await publisher.publishToAccounts(
      { text: 'Watch this', settings, media: [video] },
      [account(3_600_000)]
    );

    expect(failed).toEqual([]);
    expect(successful).toEqual([{ platform: 'tiktok', account_id: 'oid-1', name: 'Ada Dances', post_id: 'pub-42' }]);
    const [, init] = callTo('/v2/post/publish/video/init/');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer access' });
    expect(JSON.parse(init.body)).toEqual({
      post_info: {
        title: 'Watch this',
        privacy_level: 'SELF_ONLY',
        disable_comment: false,
        // The account has duets turned off, so they stay off.
        disable_duet: true,
        disable_stitch: true,
        brand_organic_toggle: false,
        brand_content_toggle: false,
      },
      source_info: { source: 'PULL_FROM_URL', video_url: video.publicUrl },
    });
  });

  it('refreshes an expiring token and stores the rotated refresh token', async () => {
    await publisher.publishToAccounts({ text: '', settings, media: [video] }, [account(60_000)]);

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE connected_tiktok_accounts'),
      ['fresh', 'rotated', 86400, 'oid-1', 'refresh']
    );
    expect(callTo('/v2/post/publish/video/init/')[1].headers.Authorization).toBe('Bearer fresh');
  });

  it('fails a visibility the account does not offer', async () => {
    const { failed } = await publisher.publishToAccounts(
      { text: '', settings: { ...settings, privacyLevel: 'FOLLOWER_OF_CREATOR' }, media: [video] },
      [account(3_600_000)]
    );

    expect(failed[0].error.message).toMatch(/does not allow the chosen visibility/);
    expect(callTo('/v2/post/publish/video/init/')).toBeUndefined();
  });

  it('surfaces TikTok\'s reason when it refuses the post', async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).endsWith('/creator_info/query/')
        ? json({ error: { code: 'spam_risk_too_many_posts', message: 'Daily post cap reached' } }, 200)
        : new Response(null, { status: 500 })
    );

    const { failed } = await publisher.publishToAccounts({ text: '', settings, media: [video] }, [account(3_600_000)]);

    expect(failed[0].error.message).toBe(
      "TikTok could not read the account's posting options (HTTP 200, spam_risk_too_many_posts): Daily post cap reached"
    );
  });

  it('explains the sandbox restriction instead of TikTok\'s generic guidelines message', async () => {
    const init = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, options) =>
      String(url).endsWith('/v2/post/publish/video/init/')
        ? json({
            error: {
              code: 'unaudited_client_can_only_post_to_private_accounts',
              message: 'Please review our integration guidelines at https://developers.tiktok.com/doc/content-sharing-guidelines/',
            },
          }, 403)
        : init(url, options)
    );

    const { failed } = await publisher.publishToAccounts({ text: '', settings, media: [video] }, [account(3_600_000)]);

    expect(failed[0].error.message).toBe(
      'TikTok could not start the upload (HTTP 403, unaudited_client_can_only_post_to_private_accounts): ' +
      'Until TikTok has audited this app, it can only post to private TikTok accounts. ' +
      'Make the account private in the TikTok app (Settings and privacy → Privacy → Private account) and choose "Only me".'
    );
  });

  it('fails without settings or with anything but one video, before calling TikTok', async () => {
    const noPrivacy = await publisher.publishToAccounts(
      { text: '', settings: EMPTY_TIKTOK_SETTINGS, media: [video] },
      [account(3_600_000)]
    );
    const twoVideos = await publisher.publishToAccounts({ text: '', settings, media: [video, video] }, [account(3_600_000)]);

    expect(noPrivacy.failed[0].error.message).toBe('Choose who can view the TikTok post.');
    expect(twoVideos.failed[0].error.message).toBe('TikTok posts take exactly one video, or up to 35 photos.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('photo posts', () => {
    const originalBase = process.env.NEXTAUTH_URL;
    const buildOwnUrl = (id: string, ext: string) => `https://mb.example/media/${id}.${ext}`;
    const buildPhoto = (id: string, ext = 'jpg'): MediaInfo => ({
      publicId: id,
      publicUrl: buildOwnUrl(id, ext),
      resourceType: 'image',
      format: ext,
      originalFilename: `${id}.${ext}`,
    });

    beforeEach(() => {
      process.env.NEXTAUTH_URL = 'https://mb.example';
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url, options) =>
        String(url).endsWith('/v2/post/publish/content/init/')
          ? json({ data: { publish_id: 'photo-7' }, error: { code: 'ok' } })
          : base(url, options)
      );
    });

    afterEach(() => {
      process.env.NEXTAUTH_URL = originalBase;
    });

    it('posts our images as a TikTok photo post pulled from their URLs', async () => {
      const photos = [buildPhoto('AAAAAAAAAAAAAAAAAAAAAA'), buildPhoto('BBBBBBBBBBBBBBBBBBBBBB', 'webp')];

      const { successful, failed } = await publisher.publishToAccounts(
        { text: 'Gallery', settings, media: photos },
        [account(3_600_000)]
      );

      expect(failed).toEqual([]);
      expect(successful[0].post_id).toBe('photo-7');
      expect(JSON.parse(callTo('/v2/post/publish/content/init/')[1].body)).toEqual({
        post_info: {
          description: 'Gallery',
          privacy_level: 'SELF_ONLY',
          disable_comment: false,
          brand_organic_toggle: false,
          brand_content_toggle: false,
        },
        source_info: { source: 'PULL_FROM_URL', photo_cover_index: 0, photo_images: photos.map((p) => p.publicUrl) },
        post_mode: 'DIRECT_POST',
        media_type: 'PHOTO',
      });
    });

    it('refuses photos TikTok cannot pull, before calling TikTok', async () => {
      const foreignPhoto: MediaInfo = {
        publicId: 'old',
        publicUrl: 'https://cdn.example/old.jpg',
        resourceType: 'image',
        format: 'jpg',
        originalFilename: 'old.jpg',
      };
      const old = await publisher.publishToAccounts({ text: '', settings, media: [foreignPhoto] }, [account(3_600_000)]);
      const png = await publisher.publishToAccounts(
        { text: '', settings, media: [buildPhoto('CCCCCCCCCCCCCCCCCCCCCC', 'png')] },
        [account(3_600_000)]
      );

      expect(old.failed[0].error.message).toBe(
        'https://cdn.example/old.jpg is not a media URL of this app (https://mb.example/media/<id>.<ext>)'
      );
      expect(png.failed[0].error.message).toMatch(/JPEG or WebP images only/);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

describe('revokeTikTokTokens', () => {
  afterEach(() => jest.restoreAllMocks());

  it('revokes a live access token, refreshing an expired one first', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url) =>
      String(url).endsWith('/v2/oauth/token/')
        ? json({ access_token: 'fresh', refresh_token: 'r2', expires_in: 86400 })
        : new Response(null, { status: 200 })
    );

    await revokeTikTokTokens([
      { access_token: 'live', refresh_token: 'r', expires_at: new Date(Date.now() + 60_000) },
      { access_token: 'stale', refresh_token: 'r', expires_at: new Date(Date.now() - 60_000) },
    ]);

    const revoked = fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/v2/oauth/revoke/'))
      .map(([, init]) => new URLSearchParams(String(init?.body)).get('token'));
    expect(revoked.sort()).toEqual(['fresh', 'live']);
  });

  it('resolves when TikTok is unreachable', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('offline'));

    await expect(
      revokeTikTokTokens([{ access_token: 'a', refresh_token: 'r', expires_at: new Date(Date.now() + 60_000) }])
    ).resolves.toBeUndefined();
  });
});
