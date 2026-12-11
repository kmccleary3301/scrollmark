/**
 * Opt-in zero-pairing loopback HTTP push client for Issue #4.
 *
 * Disabled by default (zero timers, zero network requests, zero allocations).
 * Enable in browser devtools / userscript storage:
 *   localStorage.setItem('twe_local_ingest_url_v1', 'http://127.0.0.1:8755')
 * or:
 *   window.__twe_local_ingest_url_v1 = 'http://127.0.0.1:8755'
 *
 * Strictly enforces loopback destinations (127.0.0.1 / localhost / [::1]) so
 * captures can never be forwarded to a remote host.
 */
import type { Tweet, User } from '@/types';
import { getUnsafeWindow } from '@/utils/unsafe-window';

const LOCAL_INGEST_URL_STORAGE_KEY = 'twe_local_ingest_url_v1';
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

let cachedConfigAt = 0;
let cachedBaseUrl: string | null = null;
const pendingTweets = new Map<string, { source: string; tweet: Tweet }>();
const pendingUsers = new Map<string, { source: string; user: User }>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushInFlight = false;
let consecutiveFailures = 0;
let nextAllowedAttemptAt = 0;

function isLoopbackUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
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

function postJsonLoopback(url: string, bodyText: string, source: string): Promise<void> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Scrollmark-Source': source,
  };

  const gmXhr = getGmXhr();
  if (gmXhr) {
    return new Promise((resolve, reject) => {
      try {
        gmXhr({
          method: 'POST',
          url,
          headers,
          data: bodyText,
          timeout: 8000,
          onload: (res) => {
            if (res.status >= 200 && res.status < 300) {
              resolve();
            } else {
              reject(new Error(`local-ingest-http-${res.status}`));
            }
          },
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

  return fetch(url, {
    method: 'POST',
    headers,
    body: bodyText,
  }).then((res) => {
    if (!res.ok) {
      throw new Error(`local-ingest-http-${res.status}`);
    }
  });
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
