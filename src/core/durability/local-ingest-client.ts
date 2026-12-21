/**
 * Opt-in zero-pairing loopback HTTP push client for Issue #4.
 *
 * Disabled by default (zero timers, zero network requests, zero allocations).
 * Enable via Settings -> Storage -> Local SQLite & Agent Sync, or in browser storage:
 *   localStorage.setItem('twe_local_ingest_url_v1', 'http://127.0.0.1:8755')
 * or:
 *   window.__twe_local_ingest_url_v1 = 'http://127.0.0.1:8755'
 *
 * Strictly enforces loopback destinations (127.0.0.1 / localhost / [::1]) so
 * captures can never be forwarded to a remote host.
 */
import type { Tweet, User } from '@/types';
import { getUnsafeWindow } from '@/utils/unsafe-window';

export const DEFAULT_LOCAL_INGEST_URL = 'http://127.0.0.1:8755';

const LOCAL_INGEST_URL_STORAGE_KEY = 'twe_local_ingest_url_v1';
const LOCAL_INGEST_LAST_URL_STORAGE_KEY = 'twe_local_ingest_last_url_v1';
const LOCAL_INGEST_URL_GLOBAL_KEY = '__twe_local_ingest_url_v1';
const LOCAL_INGEST_FLUSH_DELAY_MS = 1500;
const LOCAL_INGEST_BATCH_THRESHOLD = 50;
const LOCAL_INGEST_MAX_QUEUE = 500;
const LOCAL_INGEST_BACKOFF_INITIAL_MS = 2000;
const LOCAL_INGEST_BACKOFF_MAX_MS = 60_000;

interface GmXmlHttpRequestDetails {
  method: string;
  url: string;
  headers?: Record<string, string>;
  data?: string;
  timeout?: number;
  onload?: (response: { status: number; responseText: string }) => void;
  onerror?: (error: unknown) => void;
  ontimeout?: () => void;
}

type GmXmlHttpRequestFn = (details: GmXmlHttpRequestDetails) => void;

export interface LocalIngestHealth {
  ok: boolean;
  baseUrl: string;
  mode?: string;
  archiveId?: string;
  tweetCount?: number;
  userCount?: number;
  lastIngestedMs?: number;
  error?: string;
}

export interface LocalIngestQueueStats {
  pendingTweets: number;
  pendingUsers: number;
  consecutiveFailures: number;
}

let cachedConfigAt = 0;
let cachedBaseUrl: string | null = null;
const pendingTweets = new Map<string, { source: string; tweet: Tweet }>();
const pendingUsers = new Map<string, { source: string; user: User }>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushInFlight = false;
let consecutiveFailures = 0;
let nextAllowedAttemptAt = 0;

export function isLoopbackUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveLocalIngestBaseUrl(): string | null {
  const now = Date.now();
  if (now - cachedConfigAt < 2000) {
    return cachedBaseUrl;
  }
  cachedConfigAt = now;

  let raw = '';
  try {
    const globals = getUnsafeWindow() as unknown as Record<string, unknown>;
    const globalVal = globals[LOCAL_INGEST_URL_GLOBAL_KEY];
    if (typeof globalVal === 'string' && globalVal.trim()) {
      raw = globalVal.trim();
    }
  } catch {
    // ignore
  }

  if (!raw) {
    try {
      if (typeof localStorage !== 'undefined') {
        raw = (localStorage.getItem(LOCAL_INGEST_URL_STORAGE_KEY) || '').trim();
      }
    } catch {
      // ignore
    }
  }

  cachedBaseUrl = raw ? isLoopbackUrl(raw) : null;
  return cachedBaseUrl;
}

export function getConfiguredLocalIngestUrl(): string {
  cachedConfigAt = 0;
  return resolveLocalIngestBaseUrl() ?? '';
}

export function getPreferredLocalIngestUrl(): string {
  const active = getConfiguredLocalIngestUrl();
  if (active) return active;
  try {
    if (typeof localStorage !== 'undefined') {
      const remembered = (localStorage.getItem(LOCAL_INGEST_LAST_URL_STORAGE_KEY) || '').trim();
      const valid = remembered ? isLoopbackUrl(remembered) : null;
      if (valid) return valid;
    }
  } catch {
    // ignore
  }
  return DEFAULT_LOCAL_INGEST_URL;
}

export function setLocalIngestUrl(rawUrl: string | null): string | null {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(LOCAL_INGEST_URL_STORAGE_KEY);
      }
    } catch {
      // ignore
    }
    try {
      const globals = getUnsafeWindow() as unknown as Record<string, unknown>;
      if (LOCAL_INGEST_URL_GLOBAL_KEY in globals) {
        delete globals[LOCAL_INGEST_URL_GLOBAL_KEY];
      }
    } catch {
      // ignore
    }
    if (flushTimer !== null) {
      globalThis.clearTimeout(flushTimer);
      flushTimer = null;
    }
    pendingTweets.clear();
    pendingUsers.clear();
    consecutiveFailures = 0;
    nextAllowedAttemptAt = 0;
    cachedBaseUrl = null;
    cachedConfigAt = Date.now();
    return null;
  }

  const normalized = isLoopbackUrl(trimmed);
  if (!normalized) {
    throw new Error(
      'Only loopback URLs (http://127.0.0.1:<port> or http://localhost:<port>) are allowed.',
    );
  }

  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LOCAL_INGEST_URL_STORAGE_KEY, normalized);
      localStorage.setItem(LOCAL_INGEST_LAST_URL_STORAGE_KEY, normalized);
    }
  } catch {
    // ignore
  }
  consecutiveFailures = 0;
  nextAllowedAttemptAt = 0;
  cachedBaseUrl = normalized;
  cachedConfigAt = Date.now();
  return normalized;
}

export function getLocalIngestQueueStats(): LocalIngestQueueStats {
  return {
    pendingTweets: pendingTweets.size,
    pendingUsers: pendingUsers.size,
    consecutiveFailures,
  };
}

function getGmXhr(): GmXmlHttpRequestFn | null {
  const g = globalThis as unknown as {
    GM_xmlhttpRequest?: unknown;
    GM?: { xmlHttpRequest?: unknown };
  };
  if (typeof g.GM_xmlhttpRequest === 'function') {
    return g.GM_xmlhttpRequest as GmXmlHttpRequestFn;
  }
  if (typeof g.GM?.xmlHttpRequest === 'function') {
    return g.GM.xmlHttpRequest as GmXmlHttpRequestFn;
  }
  return null;
}

function requestLoopbackText(args: {
  method: 'GET' | 'POST';
  url: string;
  headers?: Record<string, string>;
  bodyText?: string;
  timeoutMs: number;
}): Promise<{ status: number; responseText: string }> {
  const gmXhr = getGmXhr();
  if (gmXhr) {
    return new Promise((resolve, reject) => {
      try {
        gmXhr({
          method: args.method,
          url: args.url,
          headers: args.headers,
          data: args.bodyText,
          timeout: args.timeoutMs,
          onload: (res) => resolve({ status: res.status, responseText: res.responseText || '' }),
          onerror: (err) => reject(err instanceof Error ? err : new Error('local-ingest-gm-error')),
          ontimeout: () => reject(new Error('local-ingest-timeout')),
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  if (typeof fetch !== 'function') {
    return Promise.reject(new Error('fetch-unavailable'));
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer =
    controller !== null ? globalThis.setTimeout(() => controller.abort(), args.timeoutMs) : null;

  return fetch(args.url, {
    method: args.method,
    headers: args.headers,
    body: args.bodyText,
    signal: controller?.signal,
  })
    .then(async (res) => ({
      status: res.status,
      responseText: await res.text(),
    }))
    .finally(() => {
      if (timer !== null) {
        globalThis.clearTimeout(timer);
      }
    });
}

async function postJsonLoopback(
  url: string,
  bodyText: string,
  source: string,
  timeoutMs = 8000,
): Promise<void> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Scrollmark-Source': source,
  };
  const res = await requestLoopbackText({
    method: 'POST',
    url,
    headers,
    bodyText,
    timeoutMs,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`local-ingest-http-${res.status}`);
  }
}

export async function fetchLocalIngestHealth(
  baseUrlOverride?: string | null,
): Promise<LocalIngestHealth> {
  const raw = baseUrlOverride ?? getConfiguredLocalIngestUrl();
  const baseUrl = raw ? isLoopbackUrl(raw) : null;
  if (!baseUrl) {
    return {
      ok: false,
      baseUrl: raw || '',
      error: raw ? 'URL must use 127.0.0.1, localhost, or [::1].' : 'Localhost ingest is disabled.',
    };
  }
  try {
    const res = await requestLoopbackText({
      method: 'GET',
      url: `${baseUrl}/health`,
      timeoutMs: 4000,
    });
    if (res.status < 200 || res.status >= 300) {
      return {
        ok: false,
        baseUrl,
        error: `Server responded with HTTP ${res.status}.`,
      };
    }
    const parsed = JSON.parse(res.responseText || '{}') as Record<string, unknown>;
    const counts =
      parsed.counts && typeof parsed.counts === 'object'
        ? (parsed.counts as Record<string, unknown>)
        : {};
    return {
      ok: parsed.ok === true,
      baseUrl,
      mode: typeof parsed.mode === 'string' ? parsed.mode : undefined,
      archiveId: typeof parsed.archive_id === 'string' ? parsed.archive_id : undefined,
      tweetCount: typeof counts.tweets === 'number' ? counts.tweets : undefined,
      userCount: typeof counts.users === 'number' ? counts.users : undefined,
      lastIngestedMs:
        typeof parsed.last_ingested_ms === 'number' ? parsed.last_ingested_ms : undefined,
    };
  } catch (error) {
    return {
      ok: false,
      baseUrl,
      error: error instanceof Error ? error.message : 'Unable to reach localhost daemon.',
    };
  }
}

export async function pushLocalIngestBatch(
  source: string,
  tweets: Tweet[],
  users: User[] = [],
  baseUrlOverride?: string | null,
): Promise<void> {
  if (!tweets.length && !users.length) return;
  const raw = baseUrlOverride ?? resolveLocalIngestBaseUrl();
  const baseUrl = raw ? isLoopbackUrl(raw) : null;
  if (!baseUrl) {
    throw new Error('Localhost SQLite ingest URL is not configured.');
  }
  const normalizedSource = source || 'scrollmark';
  const payload = {
    source: normalizedSource,
    tweets,
    users,
  };
  await postJsonLoopback(
    `${baseUrl}/api/push_tweets`,
    JSON.stringify(payload),
    normalizedSource,
    15_000,
  );
}

function trimBoundedMap<K, V>(map: Map<K, V>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function scheduleFlush(delayMs = LOCAL_INGEST_FLUSH_DELAY_MS): void {
  if (flushTimer !== null) {
    return;
  }
  const now = Date.now();
  const waitMs = Math.max(delayMs, nextAllowedAttemptAt - now);
  flushTimer = globalThis.setTimeout(() => {
    flushTimer = null;
    void flushLocalIngestQueue();
  }, waitMs);
}

async function flushLocalIngestQueue(): Promise<void> {
  if (flushInFlight) return;
  const baseUrl = resolveLocalIngestBaseUrl();
  if (!baseUrl) {
    pendingTweets.clear();
    pendingUsers.clear();
    return;
  }
  if (!pendingTweets.size && !pendingUsers.size) {
    return;
  }

  const now = Date.now();
  if (now < nextAllowedAttemptAt) {
    scheduleFlush(nextAllowedAttemptAt - now);
    return;
  }

  flushInFlight = true;
  const tweetBatchEntries = [...pendingTweets.entries()].slice(0, LOCAL_INGEST_BATCH_THRESHOLD);
  const userBatchEntries = [...pendingUsers.entries()].slice(0, LOCAL_INGEST_BATCH_THRESHOLD);
  for (const [key] of tweetBatchEntries) pendingTweets.delete(key);
  for (const [key] of userBatchEntries) pendingUsers.delete(key);

  const source =
    tweetBatchEntries[0]?.[1].source || userBatchEntries[0]?.[1].source || 'scrollmark';
  const payload = {
    source,
    tweets: tweetBatchEntries.map(([, item]) => item.tweet),
    users: userBatchEntries.map(([, item]) => item.user),
  };

  try {
    await postJsonLoopback(`${baseUrl}/api/push_tweets`, JSON.stringify(payload), source);
    consecutiveFailures = 0;
    nextAllowedAttemptAt = 0;
  } catch {
    consecutiveFailures += 1;
    const backoff = Math.min(
      LOCAL_INGEST_BACKOFF_MAX_MS,
      LOCAL_INGEST_BACKOFF_INITIAL_MS * 2 ** Math.min(5, consecutiveFailures - 1),
    );
    nextAllowedAttemptAt = Date.now() + backoff;

    // Re-queue failed batch within bounded queue limit so memory never balloons offline.
    for (const [key, item] of tweetBatchEntries) {
      if (!pendingTweets.has(key)) pendingTweets.set(key, item);
    }
    for (const [key, item] of userBatchEntries) {
      if (!pendingUsers.has(key)) pendingUsers.set(key, item);
    }
    trimBoundedMap(pendingTweets, LOCAL_INGEST_MAX_QUEUE);
    trimBoundedMap(pendingUsers, LOCAL_INGEST_MAX_QUEUE);
  } finally {
    flushInFlight = false;
    if (pendingTweets.size || pendingUsers.size) {
      scheduleFlush(consecutiveFailures > 0 ? nextAllowedAttemptAt - Date.now() : 250);
    }
  }
}

export function enqueueLocalIngestTweets(extName: string, tweets: Tweet[]): void {
  if (!tweets.length || !resolveLocalIngestBaseUrl()) {
    return;
  }
  for (let i = 0; i < tweets.length; i += 1) {
    const tweet = tweets[i];
    const id = tweet?.rest_id;
    if (!id) continue;
    pendingTweets.set(id, { source: extName || 'scrollmark', tweet });
  }
  trimBoundedMap(pendingTweets, LOCAL_INGEST_MAX_QUEUE);
  scheduleFlush(
    pendingTweets.size >= LOCAL_INGEST_BATCH_THRESHOLD ? 150 : LOCAL_INGEST_FLUSH_DELAY_MS,
  );
}

export function enqueueLocalIngestUsers(extName: string, users: User[]): void {
  if (!users.length || !resolveLocalIngestBaseUrl()) {
    return;
  }
  for (let i = 0; i < users.length; i += 1) {
    const user = users[i];
    const id = user?.rest_id;
    if (!id) continue;
    pendingUsers.set(id, { source: extName || 'scrollmark', user });
  }
  trimBoundedMap(pendingUsers, LOCAL_INGEST_MAX_QUEUE);
  scheduleFlush(
    pendingUsers.size >= LOCAL_INGEST_BATCH_THRESHOLD ? 150 : LOCAL_INGEST_FLUSH_DELAY_MS,
  );
}
