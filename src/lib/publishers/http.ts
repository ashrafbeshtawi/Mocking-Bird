// /lib/publishers/http.ts
import axios, { type AxiosInstance } from 'axios';
import type { ITwitterApiClientPlugin } from 'twitter-api-v2';

/**
 * Upper bound for a single publisher HTTP call (upload, post, status poll,
 * media download). Neither axios nor Node's fetch has a total timeout by
 * default, so one stalled connection would stall the whole publish: no
 * history row, no retry, the SSE stream left open.
 */
export const PUBLISH_TIMEOUT_MS = 2 * 60 * 1000;

/** The axios instance the Graph API publishers (Facebook, Instagram) use. */
export function createPublishHttp(timeoutMs = PUBLISH_TIMEOUT_MS): AxiosInstance {
  return axios.create({ timeout: timeoutMs });
}

/** fetch with an abort after `timeoutMs`, unless the caller passes its own signal. */
export function fetchWithTimeout(
  input: string | URL,
  init: RequestInit = {},
  timeoutMs = PUBLISH_TIMEOUT_MS
): Promise<Response> {
  return fetch(input, { ...init, signal: init.signal ?? AbortSignal.timeout(timeoutMs) });
}

/**
 * twitter-api-v2 plugin that gives every request (media upload chunks, tweet)
 * a socket timeout, unless the call sets its own. The client has no default.
 */
export function publishTimeoutPlugin(timeoutMs = PUBLISH_TIMEOUT_MS): ITwitterApiClientPlugin {
  return {
    onBeforeRequestConfig({ params }) {
      params.timeout ??= timeoutMs;
    },
  };
}
