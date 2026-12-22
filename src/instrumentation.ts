import * as Sentry from '@sentry/nextjs';
import type { Instrumentation } from 'next';
import { checkEnv } from './lib/env';
import { createLogger } from './lib/logger';

export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // Stops the server when a required setting is missing or malformed. Next.js
    // only logs an error thrown here and keeps serving, so the process exits itself.
    try {
      checkEnv();
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    }
    await import('../sentry.server.config');

    // Deletes the media rows of files the bucket has expired, every few hours.
    // Never blocks the server from starting.
    try {
      const [{ startMediaCleanup }, { default: pool }] = await Promise.all([
        import('./lib/media/cleanup'),
        import('./lib/db'),
      ]);
      startMediaCleanup(pool);
    } catch (error) {
      createLogger('Instrumentation').error('Media cleanup not started', error);
    }
  }
}

// Errors thrown in route handlers and server components (Next.js 15 hook).
export const onRequestError: Instrumentation.onRequestError = Sentry.captureRequestError;
