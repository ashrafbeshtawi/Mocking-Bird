/**
 * The environment, checked once when the server starts (src/instrumentation.ts).
 * A missing or malformed setting stops the process with every problem listed, so
 * the rest of the code reads these variables without checking them.
 */

const REQUIRED = ['DATABASE_STRING', 'NEXTAUTH_URL', 'S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'];
const URLS = ['NEXTAUTH_URL', 'S3_ENDPOINT'];
// Optional; when set, a positive number (MB) or a positive whole number (days)
const POSITIVE_NUMBERS = ['MEDIA_MAX_IMAGE_MB', 'MEDIA_MAX_VIDEO_MB', 'MEDIA_MAX_USER_MB'];
const POSITIVE_INTEGERS = ['MEDIA_RETENTION_DAYS'];

const isPositiveNumber = (value: string) => Number.isFinite(Number(value)) && Number(value) > 0;
const isPositiveInteger = (value: string) => Number.isInteger(Number(value)) && Number(value) > 0;

/** Throws with every required variable that is missing and every value that has the wrong form. */
export function checkEnv(env: Record<string, string | undefined> = process.env): void {
  const findSet = (names: string[]) => names.filter((name) => env[name]);
  const problems = [
    ...REQUIRED.filter((name) => !env[name]).map((name) => `${name} is not set`),
    ...findSet(URLS).filter((name) => !URL.canParse(env[name]!)).map((name) => `${name} is not a URL`),
    ...findSet(POSITIVE_NUMBERS).filter((name) => !isPositiveNumber(env[name]!)).map((name) => `${name} is not a positive number`),
    ...findSet(POSITIVE_INTEGERS).filter((name) => !isPositiveInteger(env[name]!)).map((name) => `${name} is not a positive whole number`),
  ];
  if (problems.length > 0) throw new Error(`Invalid environment: ${problems.join('; ')}`);
}

/** An optional numeric setting that checkEnv has checked, or its default when unset. */
export const readEnvNumber = (name: string, fallback: number): number => Number(process.env[name] || fallback);
