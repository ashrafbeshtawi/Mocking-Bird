import type { Pool } from 'pg';
import { YouTubePublisher, revokeYouTubeTokens, videoMetadata, type YouTubeChannelToken } from '@/lib/publishers/youtube';
jest.mock('@/lib/media/bucket', () => jest.requireActual('../helpers/memoryBucket').createMemoryBucket());

import type { MediaInfo } from '@/lib/publish/types';
import { clearBucket, buildMediaUrl, storeMedia } from '../helpers/memoryBucket';

const channel = (expiresInMs: number): YouTubeChannelToken => ({
  channel_id: 'UC123',
  title: 'Ada Videos',
  access_token: 'access',
  refresh_token: 'refresh',
  expires_at: new Date(Date.now() + expiresInMs),
});

const video: MediaInfo = {
  publicId: 'vid1',
  publicUrl: buildMediaUrl('vid1', 'mp4'),
  resourceType: 'video',
  format: 'mp4',
  originalFilename: 'launch-day.mp4',
};

const json = (body: object) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

describe('videoMetadata', () => {
  it('uses the title as given and the post text as the description', () => {
    expect(videoMetadata(' Launch day ', 'We shipped <it>.', 'clip.mp4')).toEqual({
      title: 'Launch day',
      description: 'We shipped ‹it›.',
    });
  });

  it('titles the video with its file name when the title is blank', () => {
    expect(videoMetadata('', '', 'launch-day.mp4')).toEqual({ title: 'launch-day', description: '' });
  });

  it('cuts the title to 100 characters', () => {
    expect(videoMetadata('a'.repeat(150), '', 'clip.mp4').title).toHaveLength(100);
  });
});

describe('YouTubePublisher', () => {
  let query: jest.Mock;
  let publisher: YouTubePublisher;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    query = jest.fn().mockResolvedValue({ rows: [] });
    publisher = new YouTubePublisher({ query } as unknown as Pool, [0, 0, 0], [0, 0, 0]);
    storeMedia(video.publicUrl, new Uint8Array([1, 2, 3]));
    fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      if (u.startsWith('https://www.googleapis.com/upload/')) {
        return new Response(null, { status: 200, headers: { location: 'https://upload.youtube/session' } });
      }
      if (u === 'https://upload.youtube/session') return json({ id: 'vid-42' });
      if (u.startsWith('https://www.googleapis.com/youtube/v3/videos?')) {
        return json({ items: [{ processingDetails: { processingStatus: 'succeeded' } }] });
      }
      if (u === 'https://oauth2.googleapis.com/token') return json({ access_token: 'fresh', expires_in: 3599 });
      throw new Error(`unexpected fetch ${u}`);
    });
    jest.spyOn(console, 'info').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    clearBucket();
  });

  const callTo = (prefix: string) => fetchMock.mock.calls.find(([url]) => String(url).startsWith(prefix));

  it('uploads the video as private with the post text as its metadata', async () => {
    const { successful, failed } = await publisher.publishToAccounts(
      { title: 'Launch day', text: 'We shipped it.', media: [video] },
      [channel(3_600_000)]
    );

    expect(failed).toEqual([]);
    expect(successful).toEqual([{ platform: 'youtube', account_id: 'UC123', name: 'Ada Videos', post_id: 'vid-42' }]);
    const [, init] = callTo('https://www.googleapis.com/upload/');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer access', 'X-Upload-Content-Length': '3' });
    expect(JSON.parse(init.body)).toEqual({
      snippet: { title: 'Launch day', description: 'We shipped it.' },
      status: { privacyStatus: 'private', selfDeclaredMadeForKids: false },
    });
    expect(callTo('https://oauth2.googleapis.com/token')).toBeUndefined();
  });

  it('refreshes and stores an access token that is about to expire', async () => {
    await publisher.publishToAccounts({ title: '', text: '', media: [video] }, [channel(60_000)]);

    expect(callTo('https://oauth2.googleapis.com/token')).toBeDefined();
    expect(query).toHaveBeenCalledWith(expect.stringContaining('UPDATE connected_youtube_channels'), ['fresh', 3599, 'UC123', 'refresh']);
    expect(callTo('https://www.googleapis.com/upload/')[1].headers.Authorization).toBe('Bearer fresh');
  });

  it('refreshes an access token that would expire while YouTube processes the video', async () => {
    await publisher.publishToAccounts({ title: '', text: '', media: [video] }, [channel(10 * 60_000)]);

    expect(callTo('https://oauth2.googleapis.com/token')).toBeDefined();
    expect(callTo('https://www.googleapis.com/upload/')[1].headers.Authorization).toBe('Bearer fresh');
  });

  it('asks to reconnect when the refresh token is rejected', async () => {
    fetchMock.mockImplementation(async () => new Response('{"error":"invalid_grant"}', { status: 400 }));

    const { failed } = await publisher.publishToAccounts({ title: '', text: '', media: [video] }, [channel(0)]);

    expect(failed[0].error.message).toMatch(/Reconnect the channel/);
  });

  it('fails a post that is not exactly one video', async () => {
    const { failed } = await publisher.publishToAccounts({ title: '', text: 'hi', media: [video, video] }, [channel(3_600_000)]);

    expect(failed[0].error.message).toBe('YouTube uploads take exactly one video.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('with a custom thumbnail', () => {
    const thumbnailUrl = buildMediaUrl('thumb1');
    const withThumbnail = { ...video, thumbnail: { publicId: 'thumb1', publicUrl: thumbnailUrl } };
    const thumbnailCall = () => callTo('https://www.googleapis.com/upload/youtube/v3/thumbnails/set');

    beforeEach(() => storeMedia(thumbnailUrl, new Uint8Array([9, 9])));

    it('sets the thumbnail on the uploaded video', async () => {
      const { successful } = await publisher.publishToAccounts(
        { title: '', text: '', media: [withThumbnail] },
        [channel(3_600_000)]
      );

      expect(successful).toEqual([{ platform: 'youtube', account_id: 'UC123', name: 'Ada Videos', post_id: 'vid-42' }]);
      const [url, init] = thumbnailCall();
      expect(url).toBe('https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=vid-42&uploadType=media');
      expect(init.headers).toMatchObject({ Authorization: 'Bearer access', 'Content-Type': 'image/jpeg' });
      expect(new Uint8Array(init.body)).toEqual(new Uint8Array([9, 9]));
    });

    const statusCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('https://www.googleapis.com/youtube/v3/videos?'));
    const answerStatus = (...statuses: (string | Response)[]) => {
      const defaults = fetchMock.getMockImplementation()!;
      let checks = 0;
      fetchMock.mockImplementation(async (url, init) => {
        if (!String(url).startsWith('https://www.googleapis.com/youtube/v3/videos?')) return defaults(url, init);
        const answer = statuses[Math.min(checks++, statuses.length - 1)];
        return answer instanceof Response ? answer : json({ items: [{ processingDetails: { processingStatus: answer } }] });
      });
    };

    it('sets the thumbnail only once YouTube has processed the video', async () => {
      answerStatus('processing', 'processing', 'succeeded');

      const { successful } = await publisher.publishToAccounts(
        { title: '', text: '', media: [withThumbnail] },
        [channel(3_600_000)]
      );

      expect(successful).toEqual([{ platform: 'youtube', account_id: 'UC123', name: 'Ada Videos', post_id: 'vid-42' }]);
      expect(statusCalls()).toHaveLength(3);
      expect(statusCalls()[0]).toEqual([
        'https://www.googleapis.com/youtube/v3/videos?part=processingDetails&id=vid-42',
        { headers: { Authorization: 'Bearer access' } },
      ]);
      const calls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(calls.findIndex((u) => u.includes('/thumbnails/set'))).toBeGreaterThan(calls.lastIndexOf(String(statusCalls()[2][0])));
    });

    it('sets the thumbnail anyway and warns when YouTube is still processing after the last check', async () => {
      answerStatus('processing');

      const { successful } = await publisher.publishToAccounts(
        { title: '', text: '', media: [withThumbnail] },
        [channel(3_600_000)]
      );

      expect(statusCalls()).toHaveLength(4);
      expect(thumbnailCall()).toBeDefined();
      expect(successful[0].warning).toBe(
        'YouTube was still processing the video when its thumbnail was set; if it is a Short, check the thumbnail in YouTube Studio.'
      );
    });

    it('skips the thumbnail and warns when YouTube could not process the video', async () => {
      answerStatus('failed');

      const { successful, failed } = await publisher.publishToAccounts(
        { title: '', text: '', media: [withThumbnail] },
        [channel(3_600_000)]
      );

      expect(failed).toEqual([]);
      expect(thumbnailCall()).toBeUndefined();
      expect(successful[0].warning).toBe('The video was uploaded, but YouTube could not process it (failed), so its thumbnail was not set.');
    });

    it('sets the thumbnail right away when the processing status cannot be read', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      answerStatus(new Response('{}', { status: 500 }));

      const { successful } = await publisher.publishToAccounts(
        { title: '', text: '', media: [withThumbnail] },
        [channel(3_600_000)]
      );

      expect(statusCalls()).toHaveLength(1);
      expect(thumbnailCall()).toBeDefined();
      expect(successful).toEqual([{ platform: 'youtube', account_id: 'UC123', name: 'Ada Videos', post_id: 'vid-42' }]);
    });

    it('keeps the upload and warns when the channel cannot use custom thumbnails', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      const thumbnailMock = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url, init) =>
        String(url).includes('/thumbnails/set') ? new Response('{}', { status: 403 }) : thumbnailMock(url, init)
      );

      const { successful, failed } = await publisher.publishToAccounts(
        { title: '', text: '', media: [withThumbnail] },
        [channel(3_600_000)]
      );

      expect(failed).toEqual([]);
      expect(successful[0].post_id).toBe('vid-42');
      expect(successful[0].warning).toMatch(/thumbnail was not set: This channel cannot use custom thumbnails yet/);
      // Verifying the channel is a manual step, so retrying cannot help
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/thumbnails/set'))).toHaveLength(1);
    });

    it('retries a thumbnail YouTube rejects while the video is still processing', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      const thumbnailMock = fetchMock.getMockImplementation()!;
      let attempts = 0;
      fetchMock.mockImplementation(async (url, init) => {
        if (!String(url).includes('/thumbnails/set')) return thumbnailMock(url, init);
        attempts++;
        return attempts === 1 ? new Response('{}', { status: 503 }) : json({});
      });

      const { successful } = await publisher.publishToAccounts(
        { title: '', text: '', media: [withThumbnail] },
        [channel(3_600_000)]
      );

      expect(attempts).toBe(2);
      expect(successful).toEqual([{ platform: 'youtube', account_id: 'UC123', name: 'Ada Videos', post_id: 'vid-42' }]);
    });

    it('warns with YouTube\'s reason when every attempt fails', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      const thumbnailMock = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url, init) =>
        String(url).includes('/thumbnails/set')
          ? new Response(JSON.stringify({ error: { message: 'Backend Error', errors: [{ reason: 'backendError' }] } }), {
              status: 500,
            })
          : thumbnailMock(url, init)
      );

      const { successful, failed } = await publisher.publishToAccounts(
        { title: '', text: '', media: [withThumbnail] },
        [channel(3_600_000)]
      );

      expect(failed).toEqual([]);
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/thumbnails/set'))).toHaveLength(4);
      expect(successful[0].warning).toBe(
        'The video was uploaded, but its thumbnail was not set: YouTube could not set the thumbnail (HTTP 500, backendError): Backend Error. Set it by hand in YouTube Studio.'
      );
    });
  });
});

describe('revokeYouTubeTokens', () => {
  afterEach(() => jest.restoreAllMocks());

  it('revokes each refresh token at Google', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));

    await revokeYouTubeTokens(['r1', 'r2']);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://oauth2.googleapis.com/revoke');
    expect(String(init?.body)).toBe('token=r1');
  });

  it('resolves when Google rejects or is unreachable', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockRejectedValueOnce(new Error('offline'));

    await expect(revokeYouTubeTokens(['r1', 'r2'])).resolves.toBeUndefined();
  });
});
