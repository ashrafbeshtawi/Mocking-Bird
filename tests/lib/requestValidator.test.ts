import { hasAnyDestination, parsePublishRequest } from '@/lib/publish/validators/requestValidator';
import type { PublishRequest } from '@/lib/publish/types';

const parsed = async (body: object) => (await parsePublishRequest({ text: 'hi', ...body })).data as PublishRequest;

describe('hasAnyDestination', () => {
  it('is false when no account is selected on any platform', async () => {
    expect(hasAnyDestination(await parsed({}))).toBe(false);
  });

  it.each([
    ['facebookPages', ['p1']],
    ['instagramStoryAccounts', ['ig1']],
    ['tiktokAccounts', ['oid-1']],
  ])('is true when %s has an account', async (field, ids) => {
    const extra = field === 'tiktokAccounts' ? { tiktokSettings: { privacyLevel: 'SELF_ONLY' } } : {};
    expect(hasAnyDestination(await parsed({ [field]: ids, ...extra }))).toBe(true);
  });
});

describe('parsePublishRequest media', () => {
  const thumbnail = { publicId: 'thumb1', publicUrl: `https://mb.example/media/${'t'.repeat(22)}.jpg` };
  const item = (resourceType: 'image' | 'video', extra: object) => ({
    publicId: 'm1',
    publicUrl: `https://mb.example/media/${'m'.repeat(22)}.jpg`,
    resourceType,
    ...extra,
  });

  it('keeps the thumbnail of a video', async () => {
    const { media } = await parsed({ media: [item('video', { thumbnail })] });

    expect(media[0].thumbnail).toEqual(thumbnail);
  });

  it.each([
    ['an image', item('image', { thumbnail })],
    ['a video with a malformed thumbnail', item('video', { thumbnail: { publicUrl: 42 } })],
  ])('drops the thumbnail of %s', async (_case, input) => {
    const { media } = await parsed({ media: [input] });

    expect(media).toHaveLength(1);
    expect(media[0]).not.toHaveProperty('thumbnail');
  });
});

describe('parsePublishRequest media URLs', () => {
  const item = { publicId: 'm1', publicUrl: `https://mb.example/media/${'m'.repeat(22)}.jpg`, resourceType: 'video', originalFilename: 'clip.mp4' };

  it.each([
    ['a file on another host', { ...item, publicUrl: 'https://cdn.example/clip.mp4' }],
    ['a thumbnail on another host', { ...item, thumbnail: { publicId: 't1', publicUrl: 'https://cdn.example/t1.jpg' } }],
  ])('refuses %s', async (_case, input) => {
    const result = await parsePublishRequest({ text: 'hi', media: [input] });

    expect(result).toEqual({
      success: false,
      error: expect.stringMatching(/^Media "clip\.mp4": https:\/\/cdn\.example\/\S+ is not a media URL of this app/),
    });
  });
});
