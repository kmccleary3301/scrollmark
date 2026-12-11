import {
  getPreparedCorpusVocabulary,
  suggestCorpusTypoCorrections,
  type PreparedAdvancedTableSearchCorpus,
} from '@/utils/advanced-table-search';

export type SearchAutocompleteKind =
  | 'saved'
  | 'history'
  | 'operator'
  | 'author'
  | 'folder'
  | 'enum'
  | 'domain'
  | 'hashtag'
  | 'cashtag'
  | 'term'
  | 'did_you_mean';

export type SearchAutocompleteSuggestion = {
  kind: SearchAutocompleteKind;
  label: string;
  insertText: string;
  replaceStart: number;
  replaceEnd: number;
  description?: string;
  count?: number;
};

export type ExternalAuthorAutocompleteEntry = {
  handle: string;
  displayName?: string;
  count?: number;
  latestActivityMs?: number;
  affinity?: number;
};

export type SearchAutocompleteOptions = {
  limit?: number;
  fallbackFolders?: ReadonlyArray<{ value: string; label: string }>;
  fallbackAuthors?: readonly ExternalAuthorAutocompleteEntry[];
  authorNames?: Readonly<Record<string, string>>;
  authorNamesVersion?: number;
  savedQueries?: readonly string[];
  recentQueries?: readonly string[];
};

type OperatorSpec = {
  key: string;
  insertText: string;
  description: string;
  priority: number;
};

const OPERATOR_SPECS: readonly OperatorSpec[] = [
  { key: 'from:', insertText: 'from:', description: 'Tweets by author handle', priority: 100 },
  { key: 'folder:', insertText: 'folder:', description: 'Tweets in bookmark folder', priority: 98 },
  {
    key: 'is:',
    insertText: 'is:',
    description: 'State filter (bookmarked, liked, quote, reply)',
    priority: 95,
  },
  {
    key: 'has:',
    insertText: 'has:',
    description: 'Presence filter (media, images, videos, links)',
    priority: 93,
  },
  {
    key: 'domain:',
    insertText: 'domain:',
    description: 'Tweets linking to domain (e.g. github.com)',
    priority: 90,
  },
  { key: 'since:', insertText: 'since:', description: 'Tweets on/after YYYY-MM-DD', priority: 86 },
  { key: 'until:', insertText: 'until:', description: 'Tweets before YYYY-MM-DD', priority: 84 },
  { key: 'min_likes:', insertText: 'min_likes:', description: 'Minimum like count', priority: 80 },
  {
    key: 'min_bookmarks:',
    insertText: 'min_bookmarks:',
    description: 'Minimum bookmark count',
    priority: 78,
  },
  {
    key: 'min_retweets:',
    insertText: 'min_retweets:',
    description: 'Minimum retweet count',
    priority: 74,
  },
  { key: 'to:', insertText: 'to:', description: 'Replies addressed to handle', priority: 72 },
  {
    key: 'mention:',
    insertText: 'mention:',
    description: 'Tweets mentioning handle',
    priority: 70,
  },
  { key: 'lang:', insertText: 'lang:', description: 'Language code (e.g. en, ja)', priority: 66 },
  { key: 'url:', insertText: 'url:', description: 'Substring match on expanded URL', priority: 64 },
  { key: 'card_name:', insertText: 'card_name:', description: 'Link card type', priority: 58 },
  {
    key: 'conversation_id:',
    insertText: 'conversation_id:',
    description: 'Tweets in a specific thread',
    priority: 55,
  },
];

const ENUM_OPERATOR_VALUES: Record<
  string,
  ReadonlyArray<{ value: string; description: string; exactKey?: string }>
> = {
  is: [
    {
      value: 'bookmarked',
      description: 'Bookmarked or foldered tweets',
      exactKey: 'is:bookmarked',
    },
    { value: 'liked', description: 'Liked tweets', exactKey: 'is:liked' },
    { value: 'media', description: 'Tweets with photos, GIFs, or video', exactKey: 'is:media' },
    { value: 'images', description: 'Tweets with photos', exactKey: 'is:images' },
    { value: 'videos', description: 'Tweets with video or GIF', exactKey: 'is:videos' },
    { value: 'links', description: 'Tweets with external links', exactKey: 'is:links' },
    { value: 'quote', description: 'Quote tweets', exactKey: 'is:quote' },
    { value: 'reply', description: 'Reply tweets', exactKey: 'is:reply' },
    { value: 'verified', description: 'Verified authors', exactKey: 'is:verified' },
    { value: 'blue_verified', description: 'Blue-verified authors', exactKey: 'is:blue_verified' },
    { value: 'retweet', description: 'Retweets', exactKey: 'is:retweet' },
  ],
  has: [
    { value: 'media', description: 'Has attached media', exactKey: 'is:media' },
    { value: 'images', description: 'Has attached photos', exactKey: 'is:images' },
    { value: 'videos', description: 'Has attached video/GIF', exactKey: 'is:videos' },
    { value: 'links', description: 'Has URLs', exactKey: 'is:links' },
    { value: 'mentions', description: 'Mentions another user' },
    { value: 'hashtags', description: 'Contains hashtags' },
    { value: 'cashtags', description: 'Contains $cashtags' },
    { value: 'engagement', description: 'Has likes, retweets, or replies' },
    { value: 'polls', description: 'Contains a poll card' },
  ],
  filter: [
    { value: 'media', description: 'Has media', exactKey: 'is:media' },
    { value: 'images', description: 'Has images', exactKey: 'is:images' },
    { value: 'videos', description: 'Has video', exactKey: 'is:videos' },
    { value: 'links', description: 'Has links', exactKey: 'is:links' },
    { value: 'quote', description: 'Quote tweets', exactKey: 'is:quote' },
    { value: 'replies', description: 'Replies', exactKey: 'is:reply' },
  ],
};

type CachedAuthorEntry = {
  handle: string;
  displayName: string;
  displayNameLower: string;
  displayNameCompact: string;
  displayNameWords: string[];
  count: number;
  affinity: number;
  latestActivityMs: number;
  priorScore: number;
};

type CachedMonthBucket = {
  ym: string; // YYYY-MM
  startIso: string; // YYYY-MM-01
  label: string; // e.g. "Nov 2026"
  searchKey: string; // e.g. "november nov 2026 2026-11"
  count: number;
};

type CachedFacetCatalog = {
  authors: CachedAuthorEntry[];
  domains: Array<{ domain: string; count: number }>;
  hashtags: Array<{ tag: string; count: number }>;
  cashtags: Array<{ tag: string; count: number }>;
  langs: Array<{ lang: string; count: number }>;
  months: CachedMonthBucket[];
  docCount: number;
  authorNamesVersion: number;
};

const MONTH_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const MONTH_LONG = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

const facetCatalogCache = new WeakMap<object, CachedFacetCatalog>();

function compactCount(entry: number | number[] | undefined): number {
  if (entry === undefined) return 0;
  return typeof entry === 'number' ? 1 : entry.length;
}

function damerauLevenshteinBounded(a: string, b: string, maxDist: number): number {
  if (a === b) return 0;
  const aLen = a.length;
  const bLen = b.length;
  if (Math.abs(aLen - bLen) > maxDist) return maxDist + 1;
  if (!aLen) return bLen;
  if (!bLen) return aLen;

  let prevPrev = new Array<number>(bLen + 1).fill(0);
  let prev = new Array<number>(bLen + 1);
  let curr = new Array<number>(bLen + 1);
  for (let j = 0; j <= bLen; j += 1) prev[j] = j;

  for (let i = 1; i <= aLen; i += 1) {
    curr[0] = i;
    let rowMin = i;
    const aCh = a.charCodeAt(i - 1);
    const aPrev = i > 1 ? a.charCodeAt(i - 2) : -1;
    for (let j = 1; j <= bLen; j += 1) {
      const bCh = b.charCodeAt(j - 1);
      const cost = aCh === bCh ? 0 : 1;
      let val = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && aCh === b.charCodeAt(j - 2) && aPrev === bCh) {
        const trans = prevPrev[j - 2]! + 1;
        if (trans < val) val = trans;
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prevPrev;
    prevPrev = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[bLen]!;
}

function normalizeAuthorSearchText(text: string): string {
  if (!text) return '';
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function extractRawDocDisplayName(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const rawObj = raw as Record<string, unknown>;
  const core = rawObj.core as Record<string, unknown> | undefined;
  const uRes = (core?.user_results as Record<string, unknown> | undefined)?.result as
    | Record<string, unknown>
    | undefined;
  const uCore = uRes?.core as Record<string, unknown> | undefined;
  const uLegacy = uRes?.legacy as Record<string, unknown> | undefined;
  const legacy = rawObj.legacy as Record<string, unknown> | undefined;
  const candidates = [uCore?.name, uLegacy?.name, core?.name, legacy?.name, rawObj.author_name];
  for (let i = 0; i < candidates.length; i += 1) {
    const val = candidates[i];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

function buildCachedAuthorEntry(
  handle: string,
  displayName: string,
  count: number,
  affinity: number,
  latestActivityMs: number,
  nowMs: number,
): CachedAuthorEntry {
  const ageDays =
    latestActivityMs > 0 ? Math.max(0, (nowMs - latestActivityMs) / 86_400_000) : 3650;
  const recencySignal = 1 / (1 + ageDays / 21);
  const priorScore = (1 + affinity * 4.5) * (1 + 0.7 * recencySignal) * Math.log2(count + 2);
  const displayNameLower = normalizeAuthorSearchText(displayName);
  const displayNameWords = displayNameLower
    ? displayNameLower.split(/[^a-z0-9_]+/).filter(Boolean)
    : [];
  const displayNameCompact = displayNameWords.join('');
  return {
    handle,
    displayName,
    displayNameLower,
    displayNameCompact,
    displayNameWords,
    count,
    affinity,
    latestActivityMs,
    priorScore,
  };
}

function isOrderedSubsequence(needle: string, haystack: string): boolean {
  if (!needle || !haystack || needle.length > haystack.length) return false;
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack.charCodeAt(hi) === needle.charCodeAt(ni)) {
      ni += 1;
    }
  }
  return ni === needle.length;
}

function getFacetCatalog<T>(
  prepared: PreparedAdvancedTableSearchCorpus<T>,
  authorNames?: Readonly<Record<string, string>>,
  authorNamesVersion = 0,
): CachedFacetCatalog {
  const existing = facetCatalogCache.get(prepared.indexes);
  if (
    existing &&
    existing.docCount === prepared.docs.length &&
    existing.authorNamesVersion === authorNamesVersion
  ) {
    return existing;
  }

  const nowMs = Date.now();
  const hashtags: CachedFacetCatalog['hashtags'] = [];
  const cashtags: CachedFacetCatalog['cashtags'] = [];
  const langs: CachedFacetCatalog['langs'] = [];

  for (const [key, value] of prepared.indexes.exactFilterDocs) {
    const count = compactCount(value);
    if (!count) continue;
    if (key.startsWith('hashtag:')) {
      const tag = key.slice(8);
      if (tag) hashtags.push({ tag, count });
    } else if (key.startsWith('cashtag:')) {
      const tag = key.slice(8);
      if (tag) cashtags.push({ tag, count });
    } else if (key.startsWith('lang:')) {
      const lang = key.slice(5);
      if (lang) langs.push({ lang, count });
    }
  }

  const authorAgg = new Map<
    string,
    { displayName: string; count: number; latestActivityMs: number }
  >();
  const domainCounts = new Map<string, number>();
  const monthCounts = new Map<string, number>();

  for (let i = 0; i < prepared.docs.length; i += 1) {
    const doc = prepared.docs[i]!;
    if (doc.authorScreenName) {
      const handle = doc.authorScreenName;
      const activityMs = doc.activityAtMs || doc.createdAtMs || 0;
      const rawName = extractRawDocDisplayName(doc.raw);
      let agg = authorAgg.get(handle);
      if (!agg) {
        agg = { displayName: rawName, count: 1, latestActivityMs: activityMs };
        authorAgg.set(handle, agg);
      } else {
        agg.count += 1;
        const isNewer = activityMs >= agg.latestActivityMs;
        if (isNewer) agg.latestActivityMs = activityMs;
        if (rawName) {
          const curIsMissingOrHandle = !agg.displayName || agg.displayName.toLowerCase() === handle;
          const nextIsDistinct = rawName.toLowerCase() !== handle;
          if (curIsMissingOrHandle || (isNewer && nextIsDistinct)) {
            agg.displayName = rawName;
          }
        }
      }
    }

    for (let d = 0; d < doc.domains.length; d += 1) {
      const domain = doc.domains[d]!;
      if (!domain || domain === 't.co' || domain === 'x.com' || domain === 'twitter.com') continue;
      domainCounts.set(domain, (domainCounts.get(domain) || 0) + 1);
    }

    if (doc.createdAtMs > 0) {
      const dt = new Date(doc.createdAtMs);
      const y = dt.getUTCFullYear();
      const m = dt.getUTCMonth() + 1;
      if (y >= 2006 && y <= 2100) {
        const ym = `${y}-${m < 10 ? '0' : ''}${m}`;
        monthCounts.set(ym, (monthCounts.get(ym) || 0) + 1);
      }
    }
  }

  const authors: CachedAuthorEntry[] = [];
  for (const [handle, agg] of authorAgg) {
    const affinity = prepared.indexes.authorAffinityByHandle.get(handle) || 0;
    const externalName = authorNames?.[handle]?.trim() || '';
    const resolvedDisplayName =
      agg.displayName && agg.displayName.toLowerCase() !== handle
        ? agg.displayName
        : externalName || agg.displayName;
    authors.push(
      buildCachedAuthorEntry(
        handle,
        resolvedDisplayName,
        agg.count,
        affinity,
        agg.latestActivityMs,
        nowMs,
      ),
    );
  }

  const domains: CachedFacetCatalog['domains'] = [];
  for (const [domain, count] of domainCounts) {
    domains.push({ domain, count });
  }

  const months: CachedMonthBucket[] = [];
  for (const [ym, count] of monthCounts) {
    const yearStr = ym.slice(0, 4);
    const monthIdx = Math.max(0, Math.min(11, Number(ym.slice(5, 7)) - 1));
    const shortName = MONTH_SHORT[monthIdx] || ym;
    const longName = MONTH_LONG[monthIdx] || ym;
    months.push({
      ym,
      startIso: `${ym}-01`,
      label: `${shortName} ${yearStr}`,
      searchKey: `${longName} ${shortName.toLowerCase()} ${yearStr} ${ym}`,
      count,
    });
  }

  authors.sort((a, b) => b.priorScore - a.priorScore);
  domains.sort((a, b) => b.count - a.count);
  hashtags.sort((a, b) => b.count - a.count);
  cashtags.sort((a, b) => b.count - a.count);
  langs.sort((a, b) => b.count - a.count);
  months.sort((a, b) => b.ym.localeCompare(a.ym));

  const built: CachedFacetCatalog = {
    authors,
    domains,
    hashtags,
    cashtags,
    langs,
    months,
    docCount: prepared.docs.length,
    authorNamesVersion,
  };
  facetCatalogCache.set(prepared.indexes, built);
  return built;
}

const fallbackAuthorCatalogCache = new WeakMap<
  readonly ExternalAuthorAutocompleteEntry[],
  CachedAuthorEntry[]
>();

function buildFallbackAuthorCatalog(
  entries: readonly ExternalAuthorAutocompleteEntry[],
): CachedAuthorEntry[] {
  const existing = fallbackAuthorCatalogCache.get(entries);
  if (existing) return existing;
  const nowMs = Date.now();
  const authors: CachedAuthorEntry[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i]!;
    const handle = String(item.handle || '')
      .trim()
      .toLowerCase();
    if (!handle) continue;
    authors.push(
      buildCachedAuthorEntry(
        handle,
        String(item.displayName || '').trim(),
        Math.max(1, Number(item.count || 1)),
        Math.max(0, Number(item.affinity || 0)),
        Math.max(0, Number(item.latestActivityMs || 0)),
        nowMs,
      ),
    );
  }
  authors.sort((a, b) => b.priorScore - a.priorScore);
  fallbackAuthorCatalogCache.set(entries, authors);
  return authors;
}

function minFuzzyDistanceAgainstField(field: string, query: string, maxDist: number): number {
  if (!field) return maxDist + 1;
  let best = damerauLevenshteinBounded(field, query, maxDist);
  if (best <= 1) return best;
  // Also allow fuzzy prefix match (e.g. "karpat" typo "krpat" against "karpathy")
  if (field.length > query.length + maxDist) {
    const sliceLen = Math.min(field.length, query.length + 1);
    const prefixDist = damerauLevenshteinBounded(field.slice(0, sliceLen), query, maxDist);
    if (prefixDist < best) best = prefixDist;
    const exactLenDist = damerauLevenshteinBounded(field.slice(0, query.length), query, maxDist);
    if (exactLenDist < best) best = exactLenDist;
  }
  return best;
}

function rankAuthorMatches(
  authors: readonly CachedAuthorEntry[],
  rawPartial: string,
  limit: number,
): CachedAuthorEntry[] {
  const partial = normalizeAuthorSearchText(rawPartial);
  if (!partial) {
    return authors.slice(0, limit);
  }
  const compactPartial = partial.replace(/[^a-z0-9_]+/g, '');

  const scored: Array<{ entry: CachedAuthorEntry; score: number }> = [];
  const fuzzyCandidates: CachedAuthorEntry[] = [];

  for (let i = 0; i < authors.length; i += 1) {
    const entry = authors[i]!;

    // 1. Exact handle match
    if (entry.handle === partial) {
      scored.push({ entry, score: 145 + entry.priorScore });
      continue;
    }

    // 2. Exact display name match (e.g. @roon -> @tszzl with displayName "roon")
    if (
      entry.displayNameLower === partial ||
      (compactPartial && entry.displayNameCompact === compactPartial)
    ) {
      scored.push({ entry, score: 134 + entry.priorScore });
      continue;
    }

    // 3. Handle prefix match
    if (entry.handle.startsWith(partial)) {
      scored.push({ entry, score: 110 + entry.priorScore });
      continue;
    }

    // 4. Display name word exact or prefix match (or compact display name prefix)
    let matchedDisplayExactWord = false;
    let matchedDisplayWordPrefix = false;
    for (let w = 0; w < entry.displayNameWords.length; w += 1) {
      const word = entry.displayNameWords[w]!;
      if (word === partial) {
        matchedDisplayExactWord = true;
        break;
      }
      if (word.startsWith(partial)) {
        matchedDisplayWordPrefix = true;
      }
    }
    if (matchedDisplayExactWord) {
      scored.push({ entry, score: 106 + entry.priorScore });
      continue;
    }
    if (
      matchedDisplayWordPrefix ||
      (compactPartial.length >= 2 && entry.displayNameCompact.startsWith(compactPartial))
    ) {
      scored.push({ entry, score: 92 + entry.priorScore });
      continue;
    }

    // 5. Substring match on handle or display name
    if (
      partial.length >= 2 &&
      (entry.handle.includes(partial) ||
        (entry.displayNameLower && entry.displayNameLower.includes(partial)) ||
        (compactPartial.length >= 2 && entry.displayNameCompact.includes(compactPartial)))
    ) {
      scored.push({ entry, score: 70 + entry.priorScore });
      continue;
    }

    if (partial.length >= 3 && fuzzyCandidates.length < 3000) {
      fuzzyCandidates.push(entry);
    }
  }

  // 6. Fuzzy matching over BOTH handles and display names (edit-distance 1-2 + ordered subsequence).
  // Always evaluate top-prior candidates so high-affinity typos (e.g. @ronn -> roon) still surface
  // even if obscure low-tweet handles matched by prefix.
  if (partial.length >= 3 && fuzzyCandidates.length > 0) {
    const maxDist = partial.length >= 6 ? 2 : 1;
    const queryForFuzzy = compactPartial || partial;
    for (let i = 0; i < fuzzyCandidates.length; i += 1) {
      const entry = fuzzyCandidates[i]!;
      let bestDist = minFuzzyDistanceAgainstField(entry.handle, queryForFuzzy, maxDist);
      if (bestDist > 0 && entry.displayNameWords.length) {
        for (let w = 0; w < entry.displayNameWords.length; w += 1) {
          const d = minFuzzyDistanceAgainstField(
            entry.displayNameWords[w]!,
            queryForFuzzy,
            maxDist,
          );
          if (d < bestDist) {
            bestDist = d;
            if (bestDist === 0) break;
          }
        }
      }
      if (bestDist > 0 && entry.displayNameCompact && entry.displayNameWords.length > 1) {
        const d = minFuzzyDistanceAgainstField(entry.displayNameCompact, queryForFuzzy, maxDist);
        if (d < bestDist) bestDist = d;
      }

      if (bestDist <= maxDist) {
        scored.push({ entry, score: 54 - bestDist * 12 + entry.priorScore });
        continue;
      }

      // Ordered subsequence fallback (e.g. "tszl" -> "tszzl", "akrp" -> "andrejkarpathy")
      if (
        scored.length < limit * 2 &&
        queryForFuzzy.length >= 3 &&
        (isOrderedSubsequence(queryForFuzzy, entry.handle) ||
          (entry.displayNameCompact &&
            isOrderedSubsequence(queryForFuzzy, entry.displayNameCompact)))
      ) {
        scored.push({ entry, score: 34 + entry.priorScore });
      }
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((item) => item.entry);
}

function formatAuthorDescription(entry: CachedAuthorEntry): string {
  const countLabel = entry.count === 1 ? '1 tweet' : `${entry.count} tweets`;
  return entry.displayName && entry.displayNameLower !== entry.handle
    ? `${entry.displayName} · ${countLabel}`
    : countLabel;
}

function lowerBoundString(sorted: readonly string[], target: string): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function extractActiveToken(
  query: string,
  cursorOffset: number,
): { token: string; start: number; end: number } {
  const safeCursor = Math.max(0, Math.min(query.length, cursorOffset));
  let inQuotes = false;
  let tokenStart = 0;

  for (let i = 0; i < safeCursor; i += 1) {
    const ch = query[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && /\s/.test(ch)) {
      tokenStart = i + 1;
    }
  }

  let tokenEnd = safeCursor;
  while (tokenEnd < query.length) {
    const ch = query[tokenEnd]!;
    if (ch === '"') {
      if (inQuotes) {
        tokenEnd += 1;
        inQuotes = false;
      }
      break;
    }
    if (!inQuotes && /\s/.test(ch)) break;
    tokenEnd += 1;
  }

  return {
    token: query.slice(tokenStart, safeCursor),
    start: tokenStart,
    end: tokenEnd,
  };
}

function formatFolderInsert(prefix: string, folderName: string): string {
  return /\s/.test(folderName) ? `${prefix}"${folderName}" ` : `${prefix}${folderName} `;
}

/**
 * Generate instant context-aware autocomplete suggestions for Scrollmark search:
 * - Operator keys (`from:`, `folder:`, `is:`, `has:`, `domain:`, `since:`, `min_likes:`, ...)
 * - Real corpus authors (`@handle`, `from:`, `to:`, `mention:`) ranked by personal bookmark affinity
 * - Real bookmark folders (`folder:"GPU Programming"`) ranked by size with auto-quoting
 * - Valid enum filters (`is:bookmarked`, `has:media`, `lang:en`) with live corpus counts
 * - External domains (`domain:github.com`), `#hashtags`, `$cashtags`
 * - Free-text vocabulary completions + 3-gram "Did you mean" typo fixes
 */
export function getSearchAutocompleteSuggestions<T>(
  prepared: PreparedAdvancedTableSearchCorpus<T> | null,
  query: string,
  cursorOffset = query.length,
  options: SearchAutocompleteOptions = {},
): SearchAutocompleteSuggestion[] {
  const limit = Math.max(1, Math.min(25, Number(options.limit || 10)));
  const rawQuery = String(query || '');
  const active = extractActiveToken(rawQuery, cursorOffset);
  const rawToken = active.token;

  // Empty query or right after trailing whitespace: suggest saved queries, recent history, then top operators
  if (!rawToken) {
    const out: SearchAutocompleteSuggestion[] = [];
    if (!rawQuery.trim()) {
      const seenQueries = new Set<string>();
      const saved = options.savedQueries || [];
      for (let i = 0; i < saved.length && out.length < Math.min(3, limit); i += 1) {
        const q = saved[i]!.trim();
        if (!q || seenQueries.has(q)) continue;
        seenQueries.add(q);
        out.push({
          kind: 'saved',
          label: q,
          insertText: q,
          replaceStart: 0,
          replaceEnd: rawQuery.length,
          description: 'Pinned search',
        });
      }
      const recent = options.recentQueries || [];
      for (let i = 0; i < recent.length && out.length < Math.min(6, limit); i += 1) {
        const q = recent[i]!.trim();
        if (!q || seenQueries.has(q)) continue;
        seenQueries.add(q);
        out.push({
          kind: 'history',
          label: q,
          insertText: q,
          replaceStart: 0,
          replaceEnd: rawQuery.length,
          description: 'Recent search',
        });
      }
    }
    for (let i = 0; i < OPERATOR_SPECS.length && out.length < limit; i += 1) {
      const spec = OPERATOR_SPECS[i]!;
      out.push({
        kind: 'operator',
        label: spec.key,
        insertText: spec.insertText,
        replaceStart: active.start,
        replaceEnd: active.end,
        description: spec.description,
      });
    }
    return out;
  }

  const negated = rawToken.startsWith('-') && rawToken.length > 1;
  const negPrefix = negated ? '-' : '';
  const bodyToken = negated ? rawToken.slice(1) : rawToken;
  const lowerBody = bodyToken.toLowerCase();

  // 1. Shorthand @author completion (recency + bookmark affinity + display-name + fuzzy matching)
  if (bodyToken.startsWith('@')) {
    const partial = lowerBody.slice(1);
    const authors = prepared
      ? getFacetCatalog(prepared, options.authorNames, options.authorNamesVersion || 0).authors
      : options.fallbackAuthors?.length
        ? buildFallbackAuthorCatalog(options.fallbackAuthors)
        : [];
    if (!authors.length) return [];
    const matched = rankAuthorMatches(authors, partial, limit);
    return matched.map((item) => ({
      kind: 'author',
      label: `@${item.handle}`,
      insertText: `${negPrefix}@${item.handle} `,
      replaceStart: active.start,
      replaceEnd: active.end,
      description: formatAuthorDescription(item),
      count: item.count,
    }));
  }

  // 2. Shorthand #hashtag or $cashtag completion
  if (bodyToken.startsWith('#') || bodyToken.startsWith('$')) {
    if (!prepared) return [];
    const isHash = bodyToken.startsWith('#');
    const partial = lowerBody.slice(1);
    const catalog = getFacetCatalog(prepared);
    const list = isHash ? catalog.hashtags : catalog.cashtags;
    const sigil = isHash ? '#' : '$';
    const out: SearchAutocompleteSuggestion[] = [];
    for (let i = 0; i < list.length && out.length < limit; i += 1) {
      const item = list[i]!;
      if (partial && !item.tag.startsWith(partial)) continue;
      out.push({
        kind: isHash ? 'hashtag' : 'cashtag',
        label: `${sigil}${item.tag}`,
        insertText: `${negPrefix}${sigil}${item.tag} `,
        replaceStart: active.start,
        replaceEnd: active.end,
        description: `${item.count} tweets`,
        count: item.count,
      });
    }
    return out;
  }

  // 3. Operator value completion (`key:value`)
  const colonIdx = bodyToken.indexOf(':');
  if (colonIdx > 0) {
    const opKey = lowerBody.slice(0, colonIdx);
    const rawVal = bodyToken.slice(colonIdx + 1);
    const unquotedVal = rawVal.replace(/^"/, '').replace(/"$/, '').toLowerCase();
    const prefix = `${negPrefix}${opKey}:`;

    // 3a. Author operators (recency + bookmark affinity + display-name + fuzzy matching)
    if (opKey === 'from' || opKey === 'to' || opKey === 'mention') {
      const authors = prepared
        ? getFacetCatalog(prepared, options.authorNames, options.authorNamesVersion || 0).authors
        : options.fallbackAuthors?.length
          ? buildFallbackAuthorCatalog(options.fallbackAuthors)
          : [];
      if (!authors.length) return [];
      const matched = rankAuthorMatches(authors, unquotedVal, limit);
      return matched.map((item) => ({
        kind: 'author',
        label: `${prefix}${item.handle}`,
        insertText: `${prefix}${item.handle} `,
        replaceStart: active.start,
        replaceEnd: active.end,
        description: formatAuthorDescription(item),
        count: item.count,
      }));
    }

    // 3b. Bookmark folder operators
    if (opKey === 'folder' || opKey === 'bookmark_folder') {
      if (!prepared) {
        const fallbacks = options.fallbackFolders || [];
        if (!fallbacks.length) return [];
        return fallbacks
          .filter((item) => {
            const labelLow = item.label.toLowerCase();
            return (
              !unquotedVal || labelLow.includes(unquotedVal) || item.value.includes(unquotedVal)
            );
          })
          .slice(0, limit)
          .map((item) => {
            const cleanLabel = item.label.replace(/\s*\(\d+\)\s*$/, '').trim() || item.value;
            return {
              kind: 'folder' as const,
              label: `${prefix}${/\s/.test(cleanLabel) ? `"${cleanLabel}"` : cleanLabel}`,
              insertText: formatFolderInsert(prefix, cleanLabel),
              replaceStart: active.start,
              replaceEnd: active.end,
              description: item.label,
            };
          });
      }
      const ranked = prepared.indexes.folderNameEntries
        .filter((entry) => !unquotedVal || entry.name.includes(unquotedVal))
        .map((entry) => ({
          name: entry.name,
          count: entry.docs.length,
          startsWith: unquotedVal ? entry.name.startsWith(unquotedVal) : true,
        }))
        .sort((a, b) => {
          if (a.startsWith !== b.startsWith) return a.startsWith ? -1 : 1;
          return b.count - a.count;
        })
        .slice(0, limit);

      // Recover original casing from the first matching doc in each folder.
      return ranked.map((item) => {
        const entry = prepared.indexes.folderNameDocs.get(item.name);
        const sampleDoc = entry?.length ? prepared.docs[entry[0]!] : undefined;
        const displayName = (sampleDoc?.raw as Record<string, unknown> | undefined)
          ?.__bookmark_folder_name;
        const labelName =
          typeof displayName === 'string' && displayName.trim() ? displayName.trim() : item.name;
        return {
          kind: 'folder',
          label: `${prefix}${/\s/.test(labelName) ? `"${labelName}"` : labelName}`,
          insertText: formatFolderInsert(prefix, labelName),
          replaceStart: active.start,
          replaceEnd: active.end,
          description: `${item.count} bookmarks`,
          count: item.count,
        };
      });
    }

    // 3c. Enum operators (`is:`, `has:`, `filter:`)
    const enumSpecs = ENUM_OPERATOR_VALUES[opKey];
    if (enumSpecs) {
      const out: SearchAutocompleteSuggestion[] = [];
      for (let i = 0; i < enumSpecs.length && out.length < limit; i += 1) {
        const spec = enumSpecs[i]!;
        if (unquotedVal && !spec.value.startsWith(unquotedVal)) continue;
        const count =
          prepared && spec.exactKey
            ? compactCount(prepared.indexes.exactFilterDocs.get(spec.exactKey))
            : undefined;
        out.push({
          kind: 'enum',
          label: `${prefix}${spec.value}`,
          insertText: `${prefix}${spec.value} `,
          replaceStart: active.start,
          replaceEnd: active.end,
          description: count !== undefined ? `${spec.description} (${count})` : spec.description,
          count,
        });
      }
      return out;
    }

    // 3d. Domain completion
    if (opKey === 'domain') {
      if (!prepared) return [];
      const catalog = getFacetCatalog(prepared);
      const out: SearchAutocompleteSuggestion[] = [];
      for (let i = 0; i < catalog.domains.length && out.length < limit; i += 1) {
        const item = catalog.domains[i]!;
        if (unquotedVal && !item.domain.includes(unquotedVal)) continue;
        out.push({
          kind: 'domain',
          label: `${prefix}${item.domain}`,
          insertText: `${prefix}${item.domain} `,
          replaceStart: active.start,
          replaceEnd: active.end,
          description: `${item.count} tweets`,
          count: item.count,
        });
      }
      return out;
    }

    // 3e. Language completion
    if (opKey === 'lang') {
      if (!prepared) return [];
      const catalog = getFacetCatalog(prepared);
      const out: SearchAutocompleteSuggestion[] = [];
      for (let i = 0; i < catalog.langs.length && out.length < limit; i += 1) {
        const item = catalog.langs[i]!;
        if (unquotedVal && !item.lang.startsWith(unquotedVal)) continue;
        out.push({
          kind: 'enum',
          label: `${prefix}${item.lang}`,
          insertText: `${prefix}${item.lang} `,
          replaceStart: active.start,
          replaceEnd: active.end,
          description: `${item.count} tweets`,
          count: item.count,
        });
      }
      return out;
    }

    // 3f. Date operator hints (`since:`, `until:`) with relative presets + real archive month buckets
    if (opKey === 'since' || opKey === 'until') {
      const now = new Date();
      const isoDaysAgo = (days: number) =>
        new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
      const relativePresets = [
        { val: 'today', desc: `Today (${isoDaysAgo(0)})`, keys: 'today 0d now' },
        { val: 'yesterday', desc: `Yesterday (${isoDaysAgo(1)})`, keys: 'yesterday 1d' },
        { val: '7d', desc: `Last 7 days (since ${isoDaysAgo(7)})`, keys: 'week 7d 7days' },
        { val: '30d', desc: `Last 30 days (since ${isoDaysAgo(30)})`, keys: 'month 30d 30days' },
        { val: '90d', desc: `Last 90 days (since ${isoDaysAgo(90)})`, keys: 'quarter 90d 3m' },
        { val: '1y', desc: `Last year (since ${isoDaysAgo(365)})`, keys: 'year 365d 1y' },
      ];

      const out: SearchAutocompleteSuggestion[] = [];
      const seenIso = new Set<string>();

      for (let i = 0; i < relativePresets.length && out.length < limit; i += 1) {
        const p = relativePresets[i]!;
        if (
          unquotedVal &&
          !p.val.startsWith(unquotedVal) &&
          !p.desc.toLowerCase().includes(unquotedVal) &&
          !p.keys.includes(unquotedVal)
        ) {
          continue;
        }
        seenIso.add(p.val);
        out.push({
          kind: 'enum',
          label: `${prefix}${p.val}`,
          insertText: `${prefix}${p.val} `,
          replaceStart: active.start,
          replaceEnd: active.end,
          description: p.desc,
        });
      }

      if (prepared && out.length < limit) {
        const catalog = getFacetCatalog(prepared);
        for (let i = 0; i < catalog.months.length && out.length < limit; i += 1) {
          const m = catalog.months[i]!;
          if (seenIso.has(m.startIso)) continue;
          if (
            unquotedVal &&
            !m.searchKey.includes(unquotedVal) &&
            !m.startIso.startsWith(unquotedVal)
          ) {
            continue;
          }
          seenIso.add(m.startIso);
          out.push({
            kind: 'enum',
            label: `${prefix}${m.startIso}`,
            insertText: `${prefix}${m.startIso} `,
            replaceStart: active.start,
            replaceEnd: active.end,
            description: `${m.label} (${m.count.toLocaleString()} tweets)`,
            count: m.count,
          });
        }
      }
      return out;
    }

    return [];
  }

  // 4. Plain token: combine matching operator keys + corpus vocabulary completions + typo fixes
  const out: SearchAutocompleteSuggestion[] = [];
  for (let i = 0; i < OPERATOR_SPECS.length && out.length < Math.min(4, limit); i += 1) {
    const spec = OPERATOR_SPECS[i]!;
    if (spec.key.startsWith(lowerBody)) {
      out.push({
        kind: 'operator',
        label: `${negPrefix}${spec.key}`,
        insertText: `${negPrefix}${spec.insertText}`,
        replaceStart: active.start,
        replaceEnd: active.end,
        description: spec.description,
      });
    }
  }

  if (!prepared || lowerBody.length < 2) {
    return out.slice(0, limit);
  }

  const remaining = limit - out.length;
  if (remaining <= 0) return out;

  const vocab = getPreparedCorpusVocabulary(prepared);
  const tokenDocs = prepared.indexes.tokenDocs;
  const startIdx = lowerBoundString(vocab, lowerBody);
  const candidates: Array<{ token: string; count: number }> = [];
  const scanCap = Math.min(vocab.length, startIdx + 256);

  for (let i = startIdx; i < scanCap; i += 1) {
    const word = vocab[i]!;
    if (!word.startsWith(lowerBody)) break;
    if (word.length > 32) continue;
    const count = tokenDocs.get(word)?.length || 0;
    if (count > 0) {
      candidates.push({ token: word, count });
    }
  }

  candidates.sort((a, b) => {
    if (a.token === lowerBody) return -1;
    if (b.token === lowerBody) return 1;
    return b.count - a.count;
  });

  const termLimit = Math.min(remaining, candidates.length);
  for (let i = 0; i < termLimit; i += 1) {
    const item = candidates[i]!;
    out.push({
      kind: 'term',
      label: `${negPrefix}${item.token}`,
      insertText: `${negPrefix}${item.token} `,
      replaceStart: active.start,
      replaceEnd: active.end,
      description: `${item.count} tweets`,
      count: item.count,
    });
  }

  // If no prefix matches exist for a >= 5-char word, offer 3-gram "Did you mean" typo fixes.
  if (candidates.length === 0 && lowerBody.length >= 5) {
    const fixes = suggestCorpusTypoCorrections(prepared, lowerBody, Math.min(4, remaining));
    for (let i = 0; i < fixes.length && out.length < limit; i += 1) {
      const fix = fixes[i]!;
      const count = tokenDocs.get(fix)?.length || 0;
      out.push({
        kind: 'did_you_mean',
        label: fix,
        insertText: `${negPrefix}${fix} `,
        replaceStart: active.start,
        replaceEnd: active.end,
        description: `Did you mean "${fix}"? (${count} tweets)`,
        count,
      });
    }
  }

  return out;
}

/**
 * Detect whether the cursor is currently positioned inside an author token (`@`, `from:`, `to:`, `mention:`).
 */
export function isAuthorAutocompleteContext(query: string, cursorOffset = query.length): boolean {
  const active = extractActiveToken(String(query || ''), cursorOffset);
  if (!active.token) return false;
  const body =
    active.token.startsWith('-') && active.token.length > 1 ? active.token.slice(1) : active.token;
  const lower = body.toLowerCase();
  if (lower.startsWith('@')) return true;
  const colonIdx = lower.indexOf(':');
  if (colonIdx <= 0) return false;
  const key = lower.slice(0, colonIdx);
  return key === 'from' || key === 'to' || key === 'mention';
}

/**
 * Detect whether the cursor is currently positioned inside a `since:` or `until:` operator
 * so the search bar can render an inline calendar date picker inside the autocomplete popover.
 */
export function getActiveDateOperatorContext(
  query: string,
  cursorOffset = query.length,
): {
  operator: 'since' | 'until';
  prefix: string;
  currentValue: string;
  replaceStart: number;
  replaceEnd: number;
} | null {
  const active = extractActiveToken(String(query || ''), cursorOffset);
  if (!active.token) return null;
  const negated = active.token.startsWith('-') && active.token.length > 1;
  const body = negated ? active.token.slice(1) : active.token;
  const colonIdx = body.indexOf(':');
  if (colonIdx <= 0) return null;
  const key = body.slice(0, colonIdx).toLowerCase();
  if (key !== 'since' && key !== 'until') return null;
  const rawVal = body.slice(colonIdx + 1).trim();
  const isoValue = /^\d{4}-\d{2}-\d{2}$/.test(rawVal) ? rawVal : '';
  return {
    operator: key,
    prefix: `${negated ? '-' : ''}${key}:`,
    currentValue: isoValue,
    replaceStart: active.start,
    replaceEnd: active.end,
  };
}

/**
 * Apply an autocomplete suggestion to a query string and return the updated query + cursor offset.
 */
export function applySearchAutocompleteSuggestion(
  query: string,
  suggestion: SearchAutocompleteSuggestion,
): { query: string; cursorOffset: number } {
  const before = query.slice(0, suggestion.replaceStart);
  const after = query.slice(suggestion.replaceEnd);
  const nextQuery = `${before}${suggestion.insertText}${after}`;
  return {
    query: nextQuery,
    cursorOffset: before.length + suggestion.insertText.length,
  };
}
