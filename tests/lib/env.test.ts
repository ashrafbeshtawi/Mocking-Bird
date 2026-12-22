import { checkEnv, readEnvNumber } from '@/lib/env';

const VALID = {
  DATABASE_STRING: 'postgresql://postgres:test@localhost:5432/mockingbird',
  NEXTAUTH_URL: 'https://mb.example',
  S3_ENDPOINT: 'http://garage:3900',
  S3_BUCKET: 'mockingbird-media',
  S3_ACCESS_KEY_ID: 'GK1',
  S3_SECRET_ACCESS_KEY: 'secret',
};

describe('checkEnv', () => {
  it('accepts the required settings, with or without the optional numbers', () => {
    expect(() => checkEnv(VALID)).not.toThrow();
    expect(() =>
      checkEnv({ ...VALID, MEDIA_MAX_IMAGE_MB: '25', MEDIA_MAX_VIDEO_MB: '0.5', MEDIA_MAX_USER_MB: '2048', MEDIA_RETENTION_DAYS: '14' })
    ).not.toThrow();
  });

  it('lists every missing or malformed setting at once', () => {
    expect(() =>
      checkEnv({
        ...VALID,
        DATABASE_STRING: undefined,
        S3_BUCKET: '',
        NEXTAUTH_URL: 'mockingbird.example',
        MEDIA_MAX_VIDEO_MB: '512MB',
        MEDIA_MAX_USER_MB: '0',
        MEDIA_RETENTION_DAYS: '1.5',
      })
    ).toThrow(
      'Invalid environment: DATABASE_STRING is not set; S3_BUCKET is not set; NEXTAUTH_URL is not a URL; ' +
        'MEDIA_MAX_VIDEO_MB is not a positive number; MEDIA_MAX_USER_MB is not a positive number; ' +
        'MEDIA_RETENTION_DAYS is not a positive whole number'
    );
  });
});

describe('readEnvNumber', () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('reads the number, or the default when unset or empty', () => {
    process.env.MEDIA_MAX_USER_MB = '100';
    expect(readEnvNumber('MEDIA_MAX_USER_MB', 2048)).toBe(100);
    process.env.MEDIA_MAX_USER_MB = '';
    expect(readEnvNumber('MEDIA_MAX_USER_MB', 2048)).toBe(2048);
    delete process.env.MEDIA_MAX_USER_MB;
    expect(readEnvNumber('MEDIA_MAX_USER_MB', 2048)).toBe(2048);
  });
});
