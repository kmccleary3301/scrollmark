/**
 * Optional loopback client for querying the Scrollmark companion's persistent
 * SQLite FTS5 search & autocomplete endpoints (`/api/search`, `/api/autocomplete`)
 * when `--local-ingest` is active. Enables 0ms cold-start search beyond the
 * browser's 50K in-memory corpus threshold.
 */
import { resolveLocalIngestBaseUrl } from '@/core/durability/local-ingest-client';
import type { SearchAutocompleteSuggestion } from '@/utils/search-autocomplete';

export type CompanionSearchHit = {
  tweet_id: string;
  author_screen_name: string;
  author_name: string;
  full_text: string;
  card_text: string;
  alt_text: string;
  ocr_text?: string;
  snippet: string;
  bookmark_folder_id: string;
  bookmark_folder_name: string;
  bookmarked: boolean;
  favorited: boolean;
  created_at_ms: number;
  activity_at_ms: number;
  score: number;
};

export type CompanionSearchResponse = {
  ok: boolean;
  query: string;
  mode?: string;
  total_matches: number;
  elapsed_ms: number;
  results: CompanionSearchHit[];
};

export type CompanionSearchOptions = {
  limit?: number;
  folder?: string;
  author?: string;
  baseUrl?: string;
};

interface GmXhrDetails {
  method: string;
  url: string;
  headers?: Record<string, string>;
  timeout?: number;
  onload?: (res: { status: number; responseText: string }) => void;
  onerror?: (err: unknown) => void;
  ontimeout?: () => void;
}

type GmXhrFn = (details: GmXhrDetails) => void;

let healthCachedAt = 0;
let healthCachedOk = false;

function getGmXhr(): GmXhrFn | null {
  const g = globalThis as unknown as {
    GM_xmlhttpRequest?: unknown;
    GM?: { xmlHttpRequest?: unknown };
  };
  if (typeof g.GM_xmlhttpRequest === 'function') {
    return g.GM_xmlhttpRequest as GmXhrFn;
  }
  if (typeof g.GM?.xmlHttpRequest === 'function') {
    return g.GM.xmlHttpRequest as GmXhrFn;
  }
  return null;
}

function getJsonLoopback<T>(url: string, timeoutMs = 4000): Promise<T> {
  const gmXhr = getGmXhr();
  if (gmXhr) {
    return new Promise((resolve, reject) => {
      try {
        gmXhr({
          method: 'GET',
          url,
          timeout: timeoutMs,
          onload: (res) => {
            if (res.status >= 200 && res.status < 300) {
              try {
                resolve(JSON.parse(res.responseText) as T);
              } catch (err) {
                reject(err);
              }
            } else {
              reject(new Error(`companion-search-http-${res.status}`));
            }
          },
          onerror: (err) =>
            reject(err instanceof Error ? err : new Error('companion-search-gm-error')),
          ontimeout: () => reject(new Error('companion-search-timeout')),
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  if (typeof fetch !== 'function') {
    return Promise.reject(new Error('fetch-unavailable'));
  }

  return fetch(url, { method: 'GET' }).then(async (res) => {
    if (!res.ok) throw new Error(`companion-search-http-${res.status}`);
    return (await res.json()) as T;
  });
}

export async function isCompanionLocalSearchAvailable(baseUrlOverride?: string): Promise<boolean> {
  const baseUrl = baseUrlOverride || resolveLocalIngestBaseUrl();
  if (!baseUrl) return false;
  const now = Date.now();
  if (!baseUrlOverride && now - healthCachedAt < 10_000) {
    return healthCachedOk;
  }
  try {
    const res = await getJsonLoopback<{ ok?: boolean; mode?: string }>(`${baseUrl}/health`, 1500);
    const ok = Boolean(res?.ok && res?.mode === 'local_ingest');
    if (!baseUrlOverride) {
      healthCachedAt = now;
      healthCachedOk = ok;
    }
    return ok;
  } catch {
    if (!baseUrlOverride) {
      healthCachedAt = now;
      healthCachedOk = false;
    }
    return false;
  }
}

export async function queryCompanionLocalSearch(
  query: string,
  options: CompanionSearchOptions = {},
): Promise<CompanionSearchResponse | null> {
  const baseUrl = options.baseUrl || resolveLocalIngestBaseUrl();
  if (!baseUrl) return null;

  const params = new URLSearchParams();
  params.set('q', String(query || '').trim());
  if (options.limit && Number.isFinite(options.limit)) {
    params.set('limit', String(Math.max(1, Math.min(200, Math.floor(options.limit)))));
  }
  if (options.folder) params.set('folder', options.folder);
  if (options.author) params.set('author', options.author);

  try {
    return await getJsonLoopback<CompanionSearchResponse>(
      `${baseUrl}/api/search?${params.toString()}`,
    );
  } catch {
    return null;
  }
}

export async function queryCompanionAutocomplete(
  query: string,
  options: { limit?: number; baseUrl?: string } = {},
): Promise<SearchAutocompleteSuggestion[]> {
  const baseUrl = options.baseUrl || resolveLocalIngestBaseUrl();
  if (!baseUrl) return [];

  const params = new URLSearchParams();
  params.set('q', String(query || ''));
  if (options.limit && Number.isFinite(options.limit)) {
    params.set('limit', String(Math.max(1, Math.min(25, Math.floor(options.limit)))));
  }

  try {
    const res = await getJsonLoopback<{
      ok?: boolean;
      suggestions?: SearchAutocompleteSuggestion[];
    }>(`${baseUrl}/api/autocomplete?${params.toString()}`, 2000);
    return Array.isArray(res?.suggestions) ? res.suggestions : [];
  } catch {
    return [];
  }
}
