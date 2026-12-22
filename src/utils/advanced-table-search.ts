import { parseTwitterDateTime } from '@/utils/common';
import { extractTweetCardText, extractTweetMediaAltText } from '@/utils/api';
import { stemToken } from '@/utils/stemmer';
import { getCuratedSynonyms } from '@/utils/search-synonyms';
import { extractTwitterArticleMarkdown } from '@/utils/twitter-article-markdown';
import type { TweetArticleResult } from '@/types';
import {
  SEARCH_FREE_TEXT_STOP_TERMS,
  SEARCH_FUZZY,
  SEARCH_PREFIX,
} from '@/contracts/search-contract';
import {
  ParsedSearchQuery,
  SearchLexicalNode,
  SearchLexicalToken,
  SearchQueryFilter,
  SearchQueryWarning,
  parseSearchQuery,
} from '@/utils/search-query';

type SearchOperator = {
  key: string;
  value: string;
  negated: boolean;
};

type SearchTermToken = {
  value: string;
  boost: number;
};

type SearchPhrase = {
  text: string;
  tokens: string[];
  slop: number;
  boost: number;
};

type SearchClause = {
  terms: SearchTermToken[];
  phrases: SearchPhrase[];
};

type SearchPlan = {
  clauses: SearchClause[];
  operators: SearchOperator[];
  negativeTerms: string[];
  negativePhrases: SearchPhrase[];
  highlightTerms: string[];
  orderedTerms: string[];
  hasPositiveLexical: boolean;
};

type SearchDoc<T> = {
  raw: T;
  id: string;
  text: string;
  primaryText: string;
  quotedText: string;
  tokens: string[];
  primaryTokens: string[];
  bodyTokens: string[];
  quotedTokens: string[];
  tokenFreq: Map<string, number>;
  /**
   * Combined primary token map: positive values (> 0) store body TF (`fullText + cardText + mediaAltText`),
   * while `0` marks metadata-only tokens (author/folder/URL/domain/hashtag) without cloning a second Map.
   */
  primaryTokenFreq: Map<string, number>;
  quotedTokenFreq: Map<string, number>;
  createdAtMs: number;
  activityAtMs: number;
  quoteRevisitAtMs: number;
  authorScreenName: string;
  authorNameTokens: string[];
  authorId: string;
  toUser: string;
  toUserId: string;
  inReplyToId: string;
  conversationId: string;
  lang: string;
  routeType: string;
  sourceText: string;
  cardName: string;
  bookmarkFolderId: string;
  bookmarkFolderName: string;
  mentions: string[];
  hashtags: string[];
  cashtags: string[];
  urls: string[];
  domains: string[];
  favoriteCount: number;
  retweetCount: number;
  replyCount: number;
  bookmarkCount: number;
  favorited: boolean;
  retweeted: boolean;
  bookmarked: boolean;
  hasMedia: boolean;
  hasImages: boolean;
  hasVideo: boolean;
  hasLinks: boolean;
  isReply: boolean;
  isRetweet: boolean;
  isQuote: boolean;
  isVerified: boolean;
  isBlueVerified: boolean;
  hasCardText: boolean;
  hasAltText: boolean;
  fieldSearchCache: Map<string, FieldSearchData> | null;
  dedupSignature: string | null;
  dedupBucketHash: number;
  isAsciiDigitId: boolean;
};

export type SearchMatchReason =
  | 'body'
  | 'author'
  | 'card'
  | 'alt_text'
  | 'quote'
  | 'thread'
  | 'folder'
  | 'stem'
  | 'typo'
  | 'synonym';

export type SearchDidYouMean = {
  from: string;
  to: string;
};

type FieldSearchData = {
  text: string;
  tokens: string[];
  tokenFreq: Map<string, number>;
};

export type PreparedAdvancedTableSearchCorpus<T> = {
  records: T[];
  docs: SearchDoc<T>[];
  rankingContext: RankingContext;
  indexes: SearchCorpusIndexes;
};

export type AdvancedTableSearchResult<T> = {
  records: T[];
  matchedIndices?: number[];
  matchReasons?: SearchMatchReason[][];
  didYouMean?: SearchDidYouMean[];
  highlightTerms: string[];
  totalMatches: number;
  warnings: string[];
  warningObjects: SearchQueryWarning[];
  parsed: {
    query: string;
    lexicalExpression: string;
    filterBooleanSemantics: 'global_and';
  };
};

type AdvancedTableSearchOptions = {
  bookmarkFolderIds?: string[];
  limit?: number;
};

type RankingContext = {
  docCount: number;
  avgDocLength: number;
  tokenDocs: Map<string, number[]>;
};

type FolderNameIndexEntry = {
  name: string;
  docs: number[];
};

type SearchCorpusIndexes = {
  tokenDocs: Map<string, number[]>;
  exactFilterDocs: Map<string, number | number[]>;
  idToDocIndex: Map<string, number | number[]>;
  folderNameDocs: Map<string, number[]>;
  folderNameEntries: FolderNameIndexEntry[];
  tokenVocabulary: string[] | null;
  stemToTokens: Map<string, string[]> | null;
  trigramToTokens: Map<string, string[]> | null;
  threadTokenDocs: Map<string, number[]> | null;
  docThreadTokens: Array<readonly string[] | null> | null;
  authorAffinityById: Map<string, number>;
  authorAffinityByHandle: Map<string, number>;
};

type RankingValues = {
  bm25: number;
  lexical: number;
  cover_density: number;
  recency: number;
  intent_prior: number;
  proximity_span: number;
  term_match: number;
  phrase_match: number;
  quoted_phrase_match: number;
  cover_bigram: number;
  cover_trigram: number;
};

type ScoredMatch<T> = {
  doc: SearchDoc<T>;
  docIndex: number;
  score: number;
  weightedBm25: number;
  weightedLexical: number;
  weightedDensity: number;
  exactPhraseTerms: number;
  exactQuotedPhraseTerms: number;
  exactPrimaryPhraseTerms: number;
  exactPrimaryQuotedPhraseTerms: number;
};

const TERM_TOKEN_PATTERN = /[\p{L}\p{N}_]+(?:['’][\p{L}\p{N}_]+)*/gu;
const TERM_TOKEN_ASCII_PATTERN = /[a-z0-9_]+(?:'[a-z0-9_]+)*/g;
const NON_ASCII_PATTERN = /[^\p{ASCII}]/u;
const APOSTROPHE_PATTERN = /['’]/g;
const ASCII_APOSTROPHE_PATTERN = /'/g;
const MULTI_OR_NONSPACE_WS_PATTERN = /\s{2,}|[^\S ]/;
const WHITESPACE_RUN_PATTERN = /\s+/g;
const LEADING_REPLY_MENTIONS_PATTERN = /^(?:@[A-Za-z0-9_]+\s+)+/;
const TWITTER_BOILERPLATE_URL_HOST =
  /(?:^|\/\/)(?:www\.|mobile\.|pic\.|pbs\.)?(?:twitter\.com|x\.com|t\.co|twimg\.com)(?:\/|$)/i;
const META_BOILERPLATE_TOKENS = new Set([
  'https',
  'http',
  'www',
  'com',
  'net',
  'org',
  'twitter',
  'twimg',
  'status',
  'photo',
  'video',
  'web',
  'app',
  'iphone',
  'android',
  'ipad',
]);
const DIGITS_ONLY_PATTERN = /^\d+$/;
const EMPTY_TOKENS: string[] = [];
const EMPTY_TOKEN_FREQ: Map<string, number> = new Map();
const EMPTY_DOC_INDICES: number[] = [];
const QUERY_TOKEN_PATTERN = /"(?:[^"\\]|\\.)*"(?:~\d+)?(?:\^\d+(?:\.\d+)?)?|\(|\)|\S+/g;
const MAX_HIGHLIGHT_TERMS = 32;
const SEARCH_RANKING_DEFAULTS: RankingValues = {
  bm25: 1.0,
  lexical: 1.0,
  cover_density: 1.0,
  recency: 0.22,
  intent_prior: 0.22,
  proximity_span: 1.0,
  term_match: 1.0,
  phrase_match: 8.0,
  quoted_phrase_match: 256.0,
  cover_bigram: 10.0,
  cover_trigram: 30.0,
};
const SEARCH_RANKING_STORAGE_KEY = 'twe_raw_search_ranking_v1';
const SEARCH_QUERY_PARSE_CACHE_LIMIT = 128;
const SEARCH_PREFIX_MIN_TERM_LENGTH = Math.max(1, Number(SEARCH_PREFIX.min_term_length || 3));
const SEARCH_PREFIX_MAX_EXPANSIONS = Math.max(8, Number(SEARCH_PREFIX.max_expansions || 128));
const SEARCH_FUZZY_MIN_TERM_LENGTH = Math.max(1, Number(SEARCH_FUZZY.min_term_length || 5));
const SEARCH_FUZZY_MAX_EDIT_DISTANCE = Math.max(0, Number(SEARCH_FUZZY.max_edit_distance || 1));
const SEARCH_FUZZY_PREFIX_ROOT_LENGTH = Math.max(1, Number(SEARCH_FUZZY.prefix_root_length || 4));
const SEARCH_FUZZY_MAX_EXPANSIONS = Math.max(8, Number(SEARCH_FUZZY.max_expansions || 64));
const SEARCH_ANCHOR_MIN_TERMS = 3;
const SEARCH_ANCHOR_MAX_TERMS = 4;
const SEARCH_ANCHOR_COMMON_DOC_FRACTION = 0.65;
const SEARCH_ANCHOR_MAX_RELATIVE_DOC_FREQ = 1.5;
const parsedQueryCache = new Map<string, ParsedSearchQuery>();
const searchDocCache = new WeakMap<object, SearchDoc<object>>();

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function readPath(obj: Record<string, unknown>, path: string): unknown {
  let current: unknown = obj;
  let start = 0;
  while (start <= path.length) {
    if (!current || typeof current !== 'object') return null;
    const dot = path.indexOf('.', start);
    if (dot === -1) {
      return (current as Record<string, unknown>)[path.slice(start)];
    }
    current = (current as Record<string, unknown>)[path.slice(start, dot)];
    start = dot + 1;
  }
  return current;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function toBool(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value > 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === '1' || normalized === 'true' || normalized === 'yes';
  }
  return false;
}

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function normalizeTextToken(value: string): string {
  return value.trim().toLowerCase();
}

function tokenizeText(value: string): string[] {
  if (!value) return EMPTY_TOKENS;
  const lowered = value.toLowerCase();
  if (!NON_ASCII_PATTERN.test(lowered)) {
    const matches = lowered.match(TERM_TOKEN_ASCII_PATTERN);
    if (!matches) return EMPTY_TOKENS;
    if (lowered.indexOf("'") === -1) {
      return matches;
    }
    const out: string[] = [];
    for (let i = 0; i < matches.length; i += 1) {
      const token = matches[i]!;
      const cleaned =
        token.indexOf("'") !== -1 ? token.replace(ASCII_APOSTROPHE_PATTERN, '') : token;
      if (cleaned) out.push(cleaned);
    }
    return out;
  }

  const matches = lowered.match(TERM_TOKEN_PATTERN);
  if (!matches) return EMPTY_TOKENS;
  if (lowered.indexOf("'") === -1 && lowered.indexOf('’') === -1) {
    return matches;
  }
  const out: string[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const token = matches[i]!;
    const cleaned =
      token.indexOf("'") !== -1 || token.indexOf('’') !== -1
        ? token.replace(APOSTROPHE_PATTERN, '')
        : token;
    if (cleaned) out.push(cleaned);
  }
  return out;
}

function buildTokenFrequency(tokens: string[]): Map<string, number> {
  const tokenFreq = new Map<string, number>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    tokenFreq.set(token, (tokenFreq.get(token) || 0) + 1);
  }
  return tokenFreq;
}

/**
 * Extract sub-tokens from `camelCase`, `PascalCase`, `snake_case`, and `ACRONYMWord`
 * identifiers (e.g. `FlashAttention` -> `flash`, `attention`; `kv_cache` -> `kv`, `cache`;
 * `CUDAKernel` -> `cuda`, `kernel`; `getUserById` -> `get`, `user`, `by`, `id`) without
 * altering primary positional token order. Sub-tokens are stored at weight 0.75 when not
 * already present as whole words so exact whole-word matches always rank higher.
 */
function addCompoundSubTokensToFreq(rawText: string, primaryTokenFreq: Map<string, number>): void {
  if (!rawText || primaryTokenFreq === EMPTY_TOKEN_FREQ) return;
  const len = rawText.length;
  let i = 0;
  while (i < len) {
    // Advance to start of an ASCII word [A-Za-z0-9_]
    const c0 = rawText.charCodeAt(i);
    if (
      !((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122) || (c0 >= 48 && c0 <= 57) || c0 === 95)
    ) {
      i += 1;
      continue;
    }

    const wordStart = i;
    let hasUpper = false;
    let hasLower = false;
    let hasUnderscore = false;
    while (i < len) {
      const ch = rawText.charCodeAt(i);
      if (ch >= 65 && ch <= 90) {
        hasUpper = true;
        i += 1;
      } else if (ch >= 97 && ch <= 122) {
        hasLower = true;
        i += 1;
      } else if (ch >= 48 && ch <= 57) {
        i += 1;
      } else if (ch === 95) {
        hasUnderscore = true;
        i += 1;
      } else {
        break;
      }
    }

    const wordLen = i - wordStart;
    if (wordLen < 4 || wordLen > 64) continue;
    if (!hasUnderscore && !(hasUpper && hasLower)) continue;

    // Split on underscores and camelCase/PascalCase/ACRONYMWord boundaries.
    let segStart = wordStart;
    const emitSegment = (start: number, end: number) => {
      const segLen = end - start;
      if (segLen < 2 || segLen >= wordLen) return;
      const seg = rawText.slice(start, end).toLowerCase();
      // Skip common plural suffix splits like "GPUs" -> "gp"+"us" (single trailing 's').
      if (segLen === 1) return;
      const existing = primaryTokenFreq.get(seg);
      if (existing === undefined || existing === 0) {
        primaryTokenFreq.set(seg, 0.75);
      }
    };

    for (let p = wordStart; p < i; p += 1) {
      const ch = rawText.charCodeAt(p);
      if (ch === 95) {
        emitSegment(segStart, p);
        segStart = p + 1;
        continue;
      }
      if (p > segStart && ch >= 65 && ch <= 90) {
        const prev = rawText.charCodeAt(p - 1);
        const next = p + 1 < i ? rawText.charCodeAt(p + 1) : 0;
        const prevIsLowerOrDigit = (prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57);
        const prevIsUpper = prev >= 65 && prev <= 90;
        const nextIsLower = next >= 97 && next <= 122;
        // Avoid splitting pluralized acronyms like "GPUs" / "LLMs" / "TPUs" (single trailing 's')
        const isPluralAcronymS = prevIsUpper && next === 115 && p + 2 === i;
        if (prevIsLowerOrDigit || (prevIsUpper && nextIsLower && !isPluralAcronymS)) {
          emitSegment(segStart, p);
          segStart = p;
        }
      }
    }
    if (segStart > wordStart && segStart < i) {
      emitSegment(segStart, i);
    }
  }
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  const aLen = a.length;
  const bLen = b.length;
  if (!aLen) return bLen;
  if (!bLen) return aLen;

  // Optimal String Alignment (Damerau-Levenshtein) treats adjacent transpositions
  // like "transfromer" <-> "transformer" as edit distance 1.
  let prevPrev = new Array<number>(bLen + 1).fill(0);
  let previous = new Array<number>(bLen + 1);
  let current = new Array<number>(bLen + 1);
  for (let j = 0; j <= bLen; j += 1) previous[j] = j;

  for (let i = 1; i <= aLen; i += 1) {
    current[0] = i;
    const aChar = a.charCodeAt(i - 1);
    const aPrevChar = i > 1 ? a.charCodeAt(i - 2) : -1;
    for (let j = 1; j <= bLen; j += 1) {
      const bChar = b.charCodeAt(j - 1);
      const cost = aChar === bChar ? 0 : 1;
      let val = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + cost,
      );
      if (i > 1 && j > 1 && aChar === b.charCodeAt(j - 2) && aPrevChar === bChar) {
        const transposition = (prevPrev[j - 2] ?? 0) + 1;
        if (transposition < val) val = transposition;
      }
      current[j] = val;
    }
    const tmp = prevPrev;
    prevPrev = previous;
    previous = current;
    current = tmp;
  }

  return previous[bLen] ?? Math.max(aLen, bLen);
}

const RELATIVE_DATE_PATTERN = /^(\d+)([hdwmy])$/i;
const YEAR_MONTH_DATE_PATTERN = /^(\d{4})-(\d{2})$/;
const YEAR_ONLY_DATE_PATTERN = /^(\d{4})$/;

function parseDateToMs(value: string, endOfDay = false): number {
  const raw = String(value || '').trim();
  if (!raw) return 0;
  const lower = raw.toLowerCase();

  if (lower === 'today' || lower === 'now') {
    const d = new Date();
    if (endOfDay) {
      d.setUTCHours(23, 59, 59, 999);
    } else {
      d.setUTCHours(0, 0, 0, 0);
    }
    return d.getTime();
  }
  if (lower === 'yesterday') {
    const d = new Date(Date.now() - 86_400_000);
    if (endOfDay) {
      d.setUTCHours(23, 59, 59, 999);
    } else {
      d.setUTCHours(0, 0, 0, 0);
    }
    return d.getTime();
  }

  const relMatch = RELATIVE_DATE_PATTERN.exec(lower);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    const unit = relMatch[2]!;
    if (!Number.isFinite(amount) || amount < 0) return 0;
    const unitMs =
      unit === 'h'
        ? 3_600_000
        : unit === 'd'
          ? 86_400_000
          : unit === 'w'
            ? 7 * 86_400_000
            : unit === 'm'
              ? 30 * 86_400_000
              : 365 * 86_400_000;
    return Math.max(0, Date.now() - amount * unitMs);
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const suffix = endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z';
    const parsed = Date.parse(`${raw}${suffix}`);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  const ymMatch = YEAR_MONTH_DATE_PATTERN.exec(raw);
  if (ymMatch) {
    const year = Number(ymMatch[1]);
    const month = Number(ymMatch[2]);
    if (month < 1 || month > 12) return 0;
    return endOfDay
      ? Date.UTC(year, month, 0, 23, 59, 59, 999)
      : Date.UTC(year, month - 1, 1, 0, 0, 0, 0);
  }

  const yearMatch = YEAR_ONLY_DATE_PATTERN.exec(raw);
  if (yearMatch) {
    const year = Number(yearMatch[1]);
    if (year < 2000 || year > 2100) return 0;
    return endOfDay ? Date.UTC(year, 11, 31, 23, 59, 59, 999) : Date.UTC(year, 0, 1, 0, 0, 0, 0);
  }

  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parseSourceText(sourceHtml: string): string {
  if (!sourceHtml) return '';
  return sourceHtml
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractUrlsFromLegacy(legacy: Record<string, unknown> | null): string[] {
  if (!legacy) return [];
  const entities = asRecord(legacy.entities);
  if (!entities) return [];

  const descEntities = asRecord(entities.description);
  const urlEntities = asRecord(entities.url);
  const listA = entities.urls;
  const listB = entities.media;
  const listC = descEntities?.urls;
  const listD = urlEntities?.urls;

  if (
    (!Array.isArray(listA) || !listA.length) &&
    (!Array.isArray(listB) || !listB.length) &&
    (!Array.isArray(listC) || !listC.length) &&
    (!Array.isArray(listD) || !listD.length)
  ) {
    return [];
  }

  const out = new Set<string>();
  const collectUrlObjects = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const expanded = asString(row.expanded_url).trim();
      const display = asString(row.display_url).trim();
      const raw = asString(row.url).trim();
      if (expanded) out.add(expanded);
      if (display) out.add(display);
      if (raw) out.add(raw);
    }
  };

  collectUrlObjects(listA);
  collectUrlObjects(listB);
  collectUrlObjects(listC);
  collectUrlObjects(listD);

  return out.size ? [...out] : [];
}

function extractEntityArrayValues(value: unknown, key = 'text'): string[] {
  if (!Array.isArray(value) || !value.length) return [];
  const out = new Set<string>();
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const candidate = normalizeTextToken(asString(row[key]));
    if (candidate) {
      out.add(candidate);
    }
  }
  return out.size ? [...out] : [];
}

function extractMediaTypesFromLegacy(legacy: Record<string, unknown> | null): string[] {
  if (!legacy) return [];
  const extEntities = asRecord(legacy.extended_entities);
  const entities = asRecord(legacy.entities);
  const media = Array.isArray(extEntities?.media) ? extEntities.media : entities?.media;
  if (!Array.isArray(media) || !media.length) return [];

  const out = new Set<string>();
  for (let i = 0; i < media.length; i += 1) {
    const item = media[i];
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const candidate = normalizeTextToken(asString(row.type));
    if (candidate) {
      out.add(candidate);
    }
  }
  return out.size ? [...out] : [];
}

function extractArticleBlockTextsFromResult(
  articleResult: Record<string, unknown> | null,
): string[] {
  if (!articleResult) return [];
  const contentState = asRecord(articleResult.content_state);
  const blocks = contentState?.blocks;
  if (!Array.isArray(blocks) || !blocks.length) return [];

  const out: string[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const item = blocks[i];
    if (!item || typeof item !== 'object') continue;
    const text = asString((item as Record<string, unknown>).text).trim();
    if (text) out.push(text);
  }
  return out;
}

function extractDomains(urls: string[]): string[] {
  if (!urls.length) return [];
  const out = new Set<string>();
  for (let i = 0; i < urls.length; i += 1) {
    const value = urls[i]!;
    try {
      const normalized = value.startsWith('http') ? value : `https://${value}`;
      const domain = new URL(normalized).hostname.replace(/^www\./, '').toLowerCase();
      if (domain) out.add(domain);
    } catch {
      // ignore invalid URL input
    }
  }
  return out.size ? [...out] : [];
}

function clampBoost(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 1.0;
  return Math.max(0.05, Math.min(100, parsed));
}

function parseBoostedTerm(rawToken: string): SearchTermToken | null {
  const match = rawToken.match(/^(.*?)(?:\^([0-9]+(?:\.[0-9]+)?))?$/);
  if (!match) return null;
  const token = normalizeTextToken(match[1] || '');
  if (!token) return null;
  const boost = match[2] ? clampBoost(match[2]) : 1.0;
  return { value: token, boost };
}

function parseQuotedPhrase(rawToken: string): SearchPhrase | null {
  const match = rawToken.match(/^"((?:[^"\\]|\\.)*)"(?:~(\d+))?(?:\^([0-9]+(?:\.[0-9]+)?))?$/);
  if (!match) return null;

  const inner = String(match[1] || '')
    .replace(/\\"/g, '"')
    .trim();
  if (!inner) return null;

  const tokens = tokenizeText(inner);
  if (!tokens.length) return null;

  const slop = Math.max(0, Number(match[2] || '0'));
  const boost = match[3] ? clampBoost(match[3]) : 1.0;
  return { text: inner, tokens, slop, boost };
}

export function parseSearchPlan(query: string): SearchPlan {
  const source = String(query || '').trim();
  if (!source) {
    return {
      clauses: [{ terms: [], phrases: [] }],
      operators: [],
      negativeTerms: [],
      negativePhrases: [],
      highlightTerms: [],
      orderedTerms: [],
      hasPositiveLexical: false,
    };
  }

  const rawTokens = source.match(QUERY_TOKEN_PATTERN) || [];
  const operators: SearchOperator[] = [];
  const clauses: SearchClause[] = [{ terms: [], phrases: [] }];
  const negativeTerms = new Set<string>();
  const negativePhrases: SearchPhrase[] = [];
  const highlightTerms = new Set<string>();
  const orderedTerms: string[] = [];
  let negateNext = false;

  const currentClause = () => clauses[clauses.length - 1];

  for (const token of rawTokens) {
    const upper = token.toUpperCase();
    if (upper === 'AND' || token === '(' || token === ')') {
      continue;
    }
    if (upper === 'OR') {
      const clause = currentClause();
      if (clause && (clause.terms.length || clause.phrases.length)) {
        clauses.push({ terms: [], phrases: [] });
      }
      continue;
    }
    if (upper === 'NOT') {
      negateNext = true;
      continue;
    }

    let negated = negateNext;
    negateNext = false;

    let value = token;
    if (value.startsWith('-') && value.length > 1) {
      negated = true;
      value = value.slice(1);
    }

    const phrase = parseQuotedPhrase(value);
    if (phrase) {
      if (negated) {
        negativePhrases.push(phrase);
      } else {
        const clause = currentClause();
        if (!clause) continue;
        clause.phrases.push(phrase);
        orderedTerms.push(...phrase.tokens);
        for (const phraseToken of phrase.tokens) {
          highlightTerms.add(phraseToken);
        }
      }
      continue;
    }

    const operatorIndex = value.indexOf(':');
    if (operatorIndex > 0) {
      const key = normalizeTextToken(value.slice(0, operatorIndex));
      const rawOperatorValue = value.slice(operatorIndex + 1).trim();
      if (key && rawOperatorValue) {
        operators.push({ key, value: rawOperatorValue, negated });
        if (
          !negated &&
          ![
            'since',
            'until',
            'min_faves',
            'min_likes',
            'min_retweets',
            'min_replies',
            'min_bookmarks',
            'is',
            'has',
            'filter',
            'lang',
            'card_name',
            'conversation_id',
          ].includes(key)
        ) {
          for (const part of tokenizeText(rawOperatorValue)) {
            highlightTerms.add(part);
          }
        }
        continue;
      }
    }

    const boostedTerm = parseBoostedTerm(value);
    if (!boostedTerm) continue;

    if (negated) {
      negativeTerms.add(boostedTerm.value);
    } else {
      const clause = currentClause();
      if (!clause) continue;
      clause.terms.push(boostedTerm);
      orderedTerms.push(boostedTerm.value);
      highlightTerms.add(boostedTerm.value);
    }
  }

  const compactClauses = clauses.filter((clause) => clause.terms.length || clause.phrases.length);
  return {
    clauses: compactClauses.length ? compactClauses : [{ terms: [], phrases: [] }],
    operators,
    negativeTerms: [...negativeTerms],
    negativePhrases,
    highlightTerms: [...highlightTerms].slice(0, MAX_HIGHLIGHT_TERMS),
    orderedTerms,
    hasPositiveLexical: compactClauses.length > 0,
  };
}

function phraseSlop(
  tokens: string[],
  phraseTerms: string[],
  prefixLastTerm = false,
  tokenFreq?: Map<string, number>,
): number | null {
  const phraseLen = phraseTerms.length;
  if (!phraseLen) return 0;
  if (tokens.length < phraseLen) return null;

  const first = phraseTerms[0]!;
  if (tokenFreq) {
    if (!tokenFreq.has(first)) return null;
    const checkLimit = prefixLastTerm ? phraseLen - 1 : phraseLen;
    for (let t = 1; t < checkLimit; t += 1) {
      if (!tokenFreq.has(phraseTerms[t]!)) return null;
    }
  }

  let best: number | null = null;
  const maxStart = tokens.length - phraseLen;
  const baseSpan = phraseLen - 1;

  for (let startPos = 0; startPos <= maxStart; startPos += 1) {
    if (tokens[startPos] !== first) continue;

    let prev = startPos;
    let ok = true;

    for (let termIndex = 1; termIndex < phraseLen; termIndex += 1) {
      const needle = phraseTerms[termIndex]!;
      const isLastNeedle = prefixLastTerm && termIndex === phraseLen - 1;
      let nextPos = -1;
      const maxCursor = tokens.length - (phraseLen - termIndex);
      for (let cursor = prev + 1; cursor <= maxCursor; cursor += 1) {
        const candidate = tokens[cursor];
        if (candidate === needle || (isLastNeedle && needle && candidate?.startsWith(needle))) {
          nextPos = cursor;
          break;
        }
      }
      if (nextPos < 0) {
        ok = false;
        break;
      }
      prev = nextPos;
    }

    if (!ok) continue;
    const slop = Math.max(0, prev - startPos - baseSpan);
    if (best === null || slop < best) {
      best = slop;
      if (best === 0) return 0;
    }
  }

  return best;
}

export function phraseMatch(
  tokens: string[],
  phrase: SearchPhrase,
): { matched: boolean; slopUsed: number } {
  const slop = phraseSlop(tokens, phrase.tokens, false);
  if (slop === null) return { matched: false, slopUsed: Number.POSITIVE_INFINITY };
  if (slop > phrase.slop) return { matched: false, slopUsed: slop };
  return { matched: true, slopUsed: slop };
}

function extractSearchDoc<T>(record: T): SearchDoc<T> {
  const obj = (record || {}) as Record<string, unknown>;
  const legacy = asRecord(obj.legacy);
  const core = asRecord(obj.core);
  const coreUserResults = core ? asRecord(core.user_results) : null;
  const coreUser = coreUserResults ? asRecord(coreUserResults.result) : null;
  const coreUserCore = coreUser ? asRecord(coreUser.core) : null;
  const coreUserLegacy = coreUser ? asRecord(coreUser.legacy) : null;
  const privateFields = asRecord(obj.twe_private_fields);
  const article = asRecord(obj.article);
  const articleResults = article ? asRecord(article.article_results) : null;
  const articleResult = articleResults ? asRecord(articleResults.result) : null;
  const noteTweet = asRecord(obj.note_tweet);
  const noteTweetResults = noteTweet ? asRecord(noteTweet.note_tweet_results) : null;
  const noteTweetResult = noteTweetResults ? asRecord(noteTweetResults.result) : null;
  const quotedStatusResult = asRecord(obj.quoted_status_result);
  const quotedResult = quotedStatusResult ? asRecord(quotedStatusResult.result) : null;
  const card = asRecord(obj.card);
  const cardPlatform = card ? asRecord(card.card_platform) : null;
  const legacyEntities = legacy ? asRecord(legacy.entities) : null;
  const relFields = asRecord(obj.twe_relationship_fields);

  const id =
    asString(obj.rest_id) ||
    asString(legacy?.id_str) ||
    asString(obj.id_str) ||
    `${Math.random().toString(36).slice(2)}`;

  let fullText =
    asString(privateFields?.article_markdown) ||
    (articleResult ? extractTwitterArticleMarkdown(articleResult as TweetArticleResult) : '') ||
    asString(noteTweetResult?.text);

  if (!fullText && articleResult) {
    const articleParts = [
      asString(articleResult.title),
      asString(articleResult.preview_text),
      ...extractArticleBlockTextsFromResult(articleResult),
    ];
    const dedupedParts: string[] = [];
    for (let i = 0; i < articleParts.length; i += 1) {
      const trimmed = articleParts[i]!.trim();
      if (trimmed && !dedupedParts.includes(trimmed)) {
        dedupedParts.push(trimmed);
      }
    }
    if (dedupedParts.length) {
      fullText = dedupedParts.join('\n\n');
    }
  }

  if (!fullText) {
    fullText =
      asString(legacy?.full_text) || asString(legacy?.text) || asString(legacy?.description);
  }

  let quotedText = '';
  let quotedAuthorScreenName = '';
  let quotedAuthorName = '';
  if (quotedResult) {
    const quotedPrivate = asRecord(quotedResult.twe_private_fields);
    const quotedArticle = asRecord(quotedResult.article);
    const quotedArticleResults = quotedArticle ? asRecord(quotedArticle.article_results) : null;
    const quotedArticleResult = quotedArticleResults ? asRecord(quotedArticleResults.result) : null;
    const quotedNote = asRecord(quotedResult.note_tweet);
    const quotedNoteResults = quotedNote ? asRecord(quotedNote.note_tweet_results) : null;
    const quotedNoteResult = quotedNoteResults ? asRecord(quotedNoteResults.result) : null;
    const quotedLegacy = asRecord(quotedResult.legacy);
    const quotedCore = asRecord(quotedResult.core);
    const quotedUserResults = quotedCore ? asRecord(quotedCore.user_results) : null;
    const quotedUser = quotedUserResults ? asRecord(quotedUserResults.result) : null;
    const quotedUserCore = quotedUser ? asRecord(quotedUser.core) : null;
    const quotedUserLegacy = quotedUser ? asRecord(quotedUser.legacy) : null;

    quotedText =
      asString(quotedPrivate?.article_markdown) ||
      (quotedArticleResult
        ? extractTwitterArticleMarkdown(quotedArticleResult as TweetArticleResult)
        : '') ||
      asString(quotedNoteResult?.text) ||
      asString(quotedLegacy?.full_text) ||
      asString(quotedLegacy?.text) ||
      asString(quotedArticleResult?.title) ||
      asString(quotedArticleResult?.preview_text);
    quotedAuthorScreenName = normalizeTextToken(
      asString(quotedUserCore?.screen_name) || asString(quotedUserLegacy?.screen_name),
    );
    quotedAuthorName = asString(quotedUserCore?.name) || asString(quotedUserLegacy?.name);
  }

  const authorScreenName = normalizeTextToken(
    asString(coreUserCore?.screen_name) ||
      asString(coreUserLegacy?.screen_name) ||
      asString(core?.screen_name),
  );
  const authorName =
    asString(coreUserCore?.name) ||
    asString(coreUserLegacy?.name) ||
    asString(core?.name) ||
    asString(obj.author_name);
  const authorId = asString(coreUser?.rest_id) || asString(obj.rest_id);

  const privateCreatedAt = privateFields?.created_at;
  let createdAtMs: number;
  if (
    typeof privateCreatedAt === 'number' &&
    Number.isFinite(privateCreatedAt) &&
    privateCreatedAt > 0
  ) {
    createdAtMs = privateCreatedAt;
  } else {
    const createdAtRaw = asString(legacy?.created_at) || asString(core?.created_at);
    const articleMetadata = articleResult ? asRecord(articleResult.metadata) : null;
    createdAtMs = createdAtRaw
      ? Number(parseTwitterDateTime(createdAtRaw) || 0)
      : Number(articleMetadata?.first_published_at_secs || 0) * 1000;
  }

  const bookmarkedAtMs = toNumber(obj.__bookmarked_at_ms);
  const likedAtMs = toNumber(obj.__liked_at_ms);
  const quoteRevisitAtMs = toNumber(obj.__quote_revisit_at_ms);
  const privateUpdatedAt = toNumber(privateFields?.updated_at);
  const observedAtMs = toNumber(obj.observed_at_ms);
  const activityAtMs = Math.max(
    bookmarkedAtMs,
    likedAtMs,
    quoteRevisitAtMs,
    privateUpdatedAt,
    observedAtMs,
  );

  const cardText = card ? extractTweetCardText(obj) : '';
  const mediaAltText = extractTweetMediaAltText(obj);
  const sourceText = parseSourceText(asString(legacy?.source));

  const cardName = normalizeTextToken(
    asString(cardPlatform?.card_name) || asString(card?.name) || asString(obj.__card_name),
  );

  const bookmarkFolderId = asString(obj.__bookmark_folder_id).trim();
  const bookmarkFolderName = asString(obj.__bookmark_folder_name).trim();

  const urls = extractUrlsFromLegacy(legacy);
  const domains = urls.length ? extractDomains(urls) : EMPTY_TOKENS;
  const mentions = legacyEntities
    ? extractEntityArrayValues(legacyEntities.user_mentions, 'screen_name')
    : EMPTY_TOKENS;
  const hashtags = legacyEntities
    ? extractEntityArrayValues(legacyEntities.hashtags)
    : EMPTY_TOKENS;
  const cashtags = legacyEntities ? extractEntityArrayValues(legacyEntities.symbols) : EMPTY_TOKENS;
  const mediaTypes = extractMediaTypesFromLegacy(legacy);

  const relationshipSubjectScreenNames = relFields?.subject_screen_names
    ? flattenFieldValues(relFields.subject_screen_names).map((value) => normalizeTextToken(value))
    : EMPTY_TOKENS;
  const relationshipSubjectUserIds = relFields?.subject_user_ids
    ? flattenFieldValues(relFields.subject_user_ids).map((value) => String(value).trim())
    : EMPTY_TOKENS;
  const relationshipTypes = relFields?.relation_types
    ? flattenFieldValues(relFields.relation_types).map((value) => normalizeTextToken(value))
    : EMPTY_TOKENS;

  const toUser = normalizeTextToken(asString(legacy?.in_reply_to_screen_name));
  const toUserId = asString(legacy?.in_reply_to_user_id_str).trim();
  const inReplyToId = asString(legacy?.in_reply_to_status_id_str).trim();
  const conversationId = asString(legacy?.conversation_id_str) || asString(obj.conversation_id_str);

  const lang = normalizeTextToken(asString(legacy?.lang));
  const routeType = normalizeTextToken(asString(obj.__route_type));

  const hasMedia = mediaTypes.length > 0 || toBool(obj.__has_media) || toBool(obj.has_media);
  const hasImages = hasMedia && mediaTypes.includes('photo');
  const hasVideo =
    hasMedia && (mediaTypes.includes('video') || mediaTypes.includes('animated_gif'));
  const hasLinks = urls.length > 0;

  const legacyFullText = asString(legacy?.full_text);
  const isRetweet = !!legacy?.retweeted_status_result || legacyFullText.startsWith('RT @');
  const isQuote = !!quotedStatusResult;
  const isReply = !!inReplyToId;

  const coreUserVerification = coreUser ? asRecord(coreUser.verification) : null;
  const objVerification = asRecord(obj.verification);
  const isVerified =
    normalizeTextToken(asString(coreUserVerification?.verified_type)) === 'verified' ||
    normalizeTextToken(asString(objVerification?.verified_type)) === 'verified';

  const isBlueVerified = toBool(coreUser?.is_blue_verified) || toBool(obj.is_blue_verified);

  const favorited = toBool(legacy?.favorited);
  const retweeted = toBool(legacy?.retweeted);
  const bookmarked = toBool(legacy?.bookmarked) || Boolean(bookmarkFolderId);

  const favoriteCount = toNumber(legacy?.favorite_count);
  const retweetCount = toNumber(legacy?.retweet_count);
  const replyCount = toNumber(legacy?.reply_count);
  const bookmarkCount = toNumber(legacy?.bookmark_count);

  const quoteAuxParts: string[] = [];
  if (quotedText) quoteAuxParts.push(quotedText);
  if (quotedAuthorScreenName) quoteAuxParts.push(quotedAuthorScreenName);
  if (quotedAuthorName) quoteAuxParts.push(quotedAuthorName);
  const quoteAuxText = quoteAuxParts.length ? quoteAuxParts.join(' ').trim() : '';

  // For replies, strip leading addressee "@handle @handle " prefixes from bodyText so
  // addressing someone in a reply doesn't inflate body TF (addressees remain indexed in metaText).
  const bodyFullText =
    isReply && fullText && fullText.charCodeAt(0) === 64 /* '@' */
      ? fullText.replace(LEADING_REPLY_MENTIONS_PATTERN, '').trim()
      : fullText;

  const bodyParts: string[] = [];
  if (bodyFullText) bodyParts.push(bodyFullText);
  if (cardText) bodyParts.push(cardText);
  if (mediaAltText) bodyParts.push(mediaAltText);
  const bodyText = bodyParts.length ? bodyParts.join(' ').trim() : '';

  const metaParts: string[] = [];
  if (sourceText) metaParts.push(sourceText);
  if (authorScreenName) metaParts.push(authorScreenName);
  if (authorName) metaParts.push(authorName);
  if (toUser) metaParts.push(toUser);
  if (bookmarkFolderId) metaParts.push(bookmarkFolderId);
  if (bookmarkFolderName) metaParts.push(bookmarkFolderName);
  if (cardName) metaParts.push(cardName);
  for (let i = 0; i < relationshipSubjectScreenNames.length; i += 1) {
    if (relationshipSubjectScreenNames[i]) metaParts.push(relationshipSubjectScreenNames[i]!);
  }
  for (let i = 0; i < relationshipSubjectUserIds.length; i += 1) {
    if (relationshipSubjectUserIds[i]) metaParts.push(relationshipSubjectUserIds[i]!);
  }
  for (let i = 0; i < relationshipTypes.length; i += 1) {
    if (relationshipTypes[i]) metaParts.push(relationshipTypes[i]!);
  }
  for (let i = 0; i < mentions.length; i += 1) {
    if (mentions[i]) metaParts.push(mentions[i]!);
  }
  for (let i = 0; i < hashtags.length; i += 1) {
    if (hashtags[i]) metaParts.push(hashtags[i]!);
  }
  for (let i = 0; i < cashtags.length; i += 1) {
    if (cashtags[i]) metaParts.push(cashtags[i]!);
  }
  for (let i = 0; i < urls.length; i += 1) {
    const u = urls[i];
    // Exclude boilerplate t.co / twitter.com / x.com / twimg.com URLs from free-text metadata
    // so searching "twitter" or "status" never matches unrelated media/quote URLs (url:/domain: still use doc.urls/doc.domains).
    if (u && !TWITTER_BOILERPLATE_URL_HOST.test(u)) {
      metaParts.push(u);
    }
  }
  for (let i = 0; i < domains.length; i += 1) {
    const d = domains[i];
    if (
      d &&
      d !== 't.co' &&
      d !== 'x.com' &&
      d !== 'twitter.com' &&
      !d.endsWith('.twimg.com') &&
      !d.endsWith('.twitter.com')
    ) {
      metaParts.push(d);
    }
  }
  const metaText = metaParts.length ? metaParts.join(' ').trim() : '';
  const primaryText = bodyText && metaText ? `${bodyText} ${metaText}` : bodyText || metaText;
  const searchText =
    primaryText && quoteAuxText ? `${primaryText} ${quoteAuxText}` : primaryText || quoteAuxText;

  const bodyTokens = bodyText ? tokenizeText(bodyText) : EMPTY_TOKENS;
  const rawMetaTokens = metaText ? tokenizeText(metaText) : EMPTY_TOKENS;
  const metaTokens = rawMetaTokens.length
    ? rawMetaTokens.filter((tok) => !META_BOILERPLATE_TOKENS.has(tok))
    : EMPTY_TOKENS;
  const primaryTokens =
    bodyTokens.length && metaTokens.length
      ? bodyTokens.concat(metaTokens)
      : bodyTokens.length
        ? bodyTokens
        : metaTokens;
  const quotedTokens = quoteAuxText ? tokenizeText(quoteAuxText) : EMPTY_TOKENS;
  const tokens =
    primaryTokens.length && quotedTokens.length
      ? primaryTokens.concat(quotedTokens)
      : primaryTokens.length
        ? primaryTokens
        : quotedTokens;

  const primaryTokenFreq = bodyTokens.length
    ? buildTokenFrequency(bodyTokens)
    : metaTokens.length
      ? new Map<string, number>()
      : EMPTY_TOKEN_FREQ;
  if (bodyText && primaryTokenFreq !== EMPTY_TOKEN_FREQ) {
    addCompoundSubTokensToFreq(bodyText, primaryTokenFreq);
  }
  for (let i = 0; i < metaTokens.length; i += 1) {
    const tok = metaTokens[i]!;
    // Mark metadata-only tokens with 0 so body TF is never inflated by duplicate @mentions/toUser
    // and we avoid allocating a second per-doc Map.
    if (!primaryTokenFreq.has(tok)) {
      primaryTokenFreq.set(tok, 0);
    }
  }

  const quotedTokenFreq = quotedTokens.length
    ? buildTokenFrequency(quotedTokens)
    : EMPTY_TOKEN_FREQ;

  let tokenFreq: Map<string, number>;
  if (!quotedTokens.length) {
    tokenFreq = primaryTokenFreq;
  } else {
    tokenFreq = new Map<string, number>(primaryTokenFreq);
    for (const [tok, count] of quotedTokenFreq) {
      tokenFreq.set(tok, (tokenFreq.get(tok) || 0) + count);
    }
  }

  const authorNameTokens = authorName ? tokenizeText(authorName) : EMPTY_TOKENS;

  return {
    raw: record,
    id,
    text: searchText,
    primaryText,
    quotedText: quoteAuxText,
    tokens,
    primaryTokens,
    bodyTokens,
    quotedTokens,
    tokenFreq,
    primaryTokenFreq,
    quotedTokenFreq,
    createdAtMs,
    activityAtMs,
    quoteRevisitAtMs,
    authorScreenName,
    authorNameTokens,
    authorId,
    toUser,
    toUserId,
    inReplyToId,
    conversationId,
    lang,
    routeType,
    sourceText: sourceText ? normalizeTextToken(sourceText) : '',
    cardName,
    bookmarkFolderId,
    bookmarkFolderName: bookmarkFolderName ? normalizeTextToken(bookmarkFolderName) : '',
    mentions,
    hashtags,
    cashtags,
    urls: urls.length ? urls.map((value) => value.toLowerCase()) : EMPTY_TOKENS,
    domains,
    favoriteCount,
    retweetCount,
    replyCount,
    bookmarkCount,
    favorited,
    retweeted,
    bookmarked,
    hasMedia,
    hasImages,
    hasVideo,
    hasLinks,
    isReply,
    isRetweet,
    isQuote,
    isVerified,
    isBlueVerified,
    hasCardText: cardText.length > 0,
    hasAltText: mediaAltText.length > 0,
    fieldSearchCache: null,
    dedupSignature: null,
    dedupBucketHash: -1,
    isAsciiDigitId: DIGITS_ONLY_PATTERN.test(id),
  };
}

function getCachedSearchDoc<T>(record: T): SearchDoc<T> {
  if (!record || typeof record !== 'object') {
    return extractSearchDoc(record);
  }

  const cached = searchDocCache.get(record as object) as SearchDoc<T> | undefined;
  if (cached) {
    return cached;
  }

  const built = extractSearchDoc(record);
  searchDocCache.set(record as object, built as SearchDoc<object>);
  return built;
}

function flattenFieldValues(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (typeof value === 'string') {
    const text = value.trim();
    return text ? [text] : [];
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return [String(value)];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => flattenFieldValues(item));
  }
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).flatMap((item) =>
      flattenFieldValues(item),
    );
  }
  return [];
}

function resolveFieldValue<T>(doc: SearchDoc<T>, fieldPath: string): unknown {
  switch (fieldPath) {
    case 'text':
      return doc.text;
    case 'id':
      return doc.id;
    case 'author_screen_name':
      return doc.authorScreenName;
    case 'author_id':
      return doc.authorId;
    case 'to_user':
      return doc.toUser;
    case 'to_user_id':
      return doc.toUserId;
    case 'conversation_id':
      return doc.conversationId;
    case 'lang':
      return doc.lang;
    case 'route':
    case 'route_type':
      return doc.routeType;
    case 'source':
    case 'source_text':
      return doc.sourceText;
    case 'card_name':
      return doc.cardName;
    case 'bookmark_folder_id':
      return doc.bookmarkFolderId;
    case 'bookmark_folder_name':
      return doc.bookmarkFolderName;
    case 'subject_screen_names':
      return flattenFieldValues(
        readPath(
          (doc.raw || {}) as Record<string, unknown>,
          'twe_relationship_fields.subject_screen_names',
        ),
      );
    case 'subject_user_ids':
      return flattenFieldValues(
        readPath(
          (doc.raw || {}) as Record<string, unknown>,
          'twe_relationship_fields.subject_user_ids',
        ),
      );
    case 'relation_types':
      return flattenFieldValues(
        readPath(
          (doc.raw || {}) as Record<string, unknown>,
          'twe_relationship_fields.relation_types',
        ),
      );
    case 'mentions':
      return doc.mentions;
    case 'hashtags':
      return doc.hashtags;
    case 'cashtags':
      return doc.cashtags;
    case 'urls':
      return doc.urls;
    case 'domains':
      return doc.domains;
    default:
      return readPath((doc.raw || {}) as Record<string, unknown>, fieldPath);
  }
}

function getFieldSearchData<T>(doc: SearchDoc<T>, fieldPath: string): FieldSearchData {
  const key = String(fieldPath || '').trim();
  if (!key) {
    return {
      text: doc.text,
      tokens: doc.tokens,
      tokenFreq: doc.tokenFreq,
    };
  }
  const cached = doc.fieldSearchCache?.get(key);
  if (cached) return cached;

  const values = flattenFieldValues(resolveFieldValue(doc, key));
  const text = values.join(' ').trim();
  const tokens = tokenizeText(text);
  const tokenFreq = tokens.length ? buildTokenFrequency(tokens) : EMPTY_TOKEN_FREQ;

  const built = { text, tokens, tokenFreq };
  if (!doc.fieldSearchCache) {
    doc.fieldSearchCache = new Map<string, FieldSearchData>();
  }
  doc.fieldSearchCache.set(key, built);
  return built;
}

function pushIndexedValue(index: Map<string, number[]>, key: string, docIndex: number) {
  if (!key) return;
  const existing = index.get(key);
  if (existing) {
    existing.push(docIndex);
    return;
  }
  index.set(key, [docIndex]);
}

function pushCompactIndexedValue(
  index: Map<string, number | number[]>,
  key: string,
  docIndex: number,
) {
  if (!key) return;
  const existing = index.get(key);
  if (existing === undefined) {
    index.set(key, docIndex);
    return;
  }
  if (typeof existing === 'number') {
    index.set(key, [existing, docIndex]);
    return;
  }
  existing.push(docIndex);
}

function compactEntryToArray(entry: number | number[] | undefined): number[] {
  if (entry === undefined) return EMPTY_DOC_INDICES;
  return typeof entry === 'number' ? [entry] : entry;
}

function buildExactFilterKey(name: string, value: string): string {
  return `${name}:${value}`;
}

function getTokenVocabulary(indexes: SearchCorpusIndexes): string[] {
  if (indexes.tokenVocabulary === null) {
    indexes.tokenVocabulary = [...indexes.tokenDocs.keys()].sort();
  }
  return indexes.tokenVocabulary;
}

function getStemToTokens(indexes: SearchCorpusIndexes): Map<string, string[]> {
  if (indexes.stemToTokens !== null) {
    return indexes.stemToTokens;
  }
  const stemToTokens = new Map<string, string[]>();
  for (const token of indexes.tokenDocs.keys()) {
    if (token.length < 4) continue;
    const stem = stemToken(token);
    let bucket = stemToTokens.get(stem);
    if (!bucket) {
      bucket = [token];
      stemToTokens.set(stem, bucket);
    } else {
      bucket.push(token);
    }
  }
  indexes.stemToTokens = stemToTokens;
  return stemToTokens;
}

const TRIGRAM_MAX_TOKEN_LEN = 28;
const TRIGRAM_MIN_TOKEN_LEN = 4;
const THREAD_MAX_ROOT_TOKENS = 14;
const AUTHOR_AFFINITY_MAX_BOOST = 0.16;
const AUTHOR_AFFINITY_LOG_SCALE = 0.032;

function getTrigramToTokens(indexes: SearchCorpusIndexes, docCount: number): Map<string, string[]> {
  if (indexes.trigramToTokens !== null) {
    return indexes.trigramToTokens;
  }
  const minDf = docCount >= 200 ? 2 : 1;
  const trigramToTokens = new Map<string, string[]>();
  for (const [token, docs] of indexes.tokenDocs) {
    if (docs.length < minDf) continue;
    const len = token.length;
    if (len < TRIGRAM_MIN_TOKEN_LEN || len > TRIGRAM_MAX_TOKEN_LEN) continue;
    // Only index ASCII-ish lexical words (skip URL slugs / random hashes with digits)
    let hasAlpha = false;
    let digitCount = 0;
    let valid = true;
    for (let i = 0; i < len; i += 1) {
      const code = token.charCodeAt(i);
      if (code >= 97 && code <= 122) {
        hasAlpha = true;
      } else if (code >= 48 && code <= 57) {
        digitCount += 1;
      } else {
        valid = false;
        break;
      }
    }
    if (!valid || !hasAlpha) continue;
    if (digitCount > 0 && len >= 8) continue;

    const padded = `^${token}$`;
    const seenGrams = new Set<string>();
    for (let i = 0; i <= padded.length - 3; i += 1) {
      const gram = padded.slice(i, i + 3);
      if (seenGrams.has(gram)) continue;
      seenGrams.add(gram);
      let bucket = trigramToTokens.get(gram);
      if (!bucket) {
        bucket = [token];
        trigramToTokens.set(gram, bucket);
      } else {
        bucket.push(token);
      }
    }
  }
  indexes.trigramToTokens = trigramToTokens;
  return trigramToTokens;
}

/**
 * Prefix-agnostic character 3-gram typo rescue supporting first-character swaps
 * (`karpthy` -> `karpathy`, `sqilte` -> `sqlite`, `trnasformer` -> `transformer`)
 * and edit distance 2 on longer terms (`quantiztion` -> `quantization`).
 */
function getTrigramFuzzyExpandedTerms(
  indexes: SearchCorpusIndexes,
  docCount: number,
  value: string,
  maxExpansions: number,
): string[] {
  const len = value.length;
  if (len < SEARCH_FUZZY_MIN_TERM_LENGTH || len > TRIGRAM_MAX_TOKEN_LEN) {
    return EMPTY_TOKENS;
  }
  const maxDist = len >= 7 ? 2 : 1;
  const trigramIndex = getTrigramToTokens(indexes, docCount);
  const padded = `^${value}$`;
  const qGrams: string[] = [];
  const seenQ = new Set<string>();
  for (let i = 0; i <= padded.length - 3; i += 1) {
    const gram = padded.slice(i, i + 3);
    if (!seenQ.has(gram)) {
      seenQ.add(gram);
      qGrams.push(gram);
    }
  }
  if (!qGrams.length) return EMPTY_TOKENS;

  const overlapCounts = new Map<string, number>();
  for (let i = 0; i < qGrams.length; i += 1) {
    const bucket = trigramIndex.get(qGrams[i]!);
    if (!bucket) continue;
    for (let j = 0; j < bucket.length; j += 1) {
      const candidate = bucket[j]!;
      const lenDiff = candidate.length - len;
      if (lenDiff > maxDist || lenDiff < -maxDist) continue;
      overlapCounts.set(candidate, (overlapCounts.get(candidate) || 0) + 1);
    }
  }
  if (!overlapCounts.size) return EMPTY_TOKENS;

  // Minimum trigram overlap floor to quickly prune unrelated strings before Damerau-Levenshtein.
  const minOverlap = Math.max(2, qGrams.length - 3 * maxDist - 1);
  const shortlisted: Array<{ token: string; overlap: number }> = [];
  for (const [token, overlap] of overlapCounts) {
    if (overlap >= minOverlap) {
      shortlisted.push({ token, overlap });
    }
  }
  if (!shortlisted.length) return EMPTY_TOKENS;
  if (shortlisted.length > 160) {
    shortlisted.sort((a, b) => b.overlap - a.overlap);
    shortlisted.length = 160;
  }

  const tokenDocs = indexes.tokenDocs;
  const verified: Array<{ token: string; dist: number; df: number }> = [];
  for (let i = 0; i < shortlisted.length; i += 1) {
    const candidate = shortlisted[i]!.token;
    if (candidate === value) continue;
    const dist = levenshteinDistance(candidate, value);
    if (dist > maxDist) continue;
    const df = tokenDocs.get(candidate)?.length || 0;
    if (df <= 0) continue;
    verified.push({ token: candidate, dist, df });
  }
  if (!verified.length) return EMPTY_TOKENS;

  verified.sort((a, b) => {
    if (a.dist !== b.dist) return a.dist - b.dist;
    return b.df - a.df;
  });
  const limit = Math.min(maxExpansions, verified.length);
  const out = new Array<string>(limit);
  for (let i = 0; i < limit; i += 1) {
    out[i] = verified[i]!.token;
  }
  return out;
}

/**
 * Lazily propagate high-signal root tokens from thread roots (`conversation_id`)
 * to sibling/reply tweets in the same conversation so open-ended queries find
 * replies/follow-ups whose topic framing lives in the parent thread.
 */
function getThreadContext<T>(
  docs: SearchDoc<T>[],
  indexes: SearchCorpusIndexes,
): {
  threadTokenDocs: Map<string, number[]>;
  docThreadTokens: Array<readonly string[] | null>;
} {
  if (indexes.threadTokenDocs !== null && indexes.docThreadTokens !== null) {
    return {
      threadTokenDocs: indexes.threadTokenDocs,
      docThreadTokens: indexes.docThreadTokens,
    };
  }

  const threadTokenDocs = new Map<string, number[]>();
  const docThreadTokens = new Array<readonly string[] | null>(docs.length).fill(null);

  // Group doc indices by conversationId
  const convGroups = new Map<string, number[]>();
  for (let i = 0; i < docs.length; i += 1) {
    const convId = docs[i]!.conversationId;
    if (!convId) continue;
    let group = convGroups.get(convId);
    if (!group) {
      group = [i];
      convGroups.set(convId, group);
    } else {
      group.push(i);
    }
  }

  const tokenDocs = indexes.tokenDocs;
  const maxRootDf = Math.max(10, Math.floor(docs.length * 0.15));

  for (const [convId, group] of convGroups) {
    if (group.length < 2) continue;

    // Pick thread root: prefer id === conversationId, else earliest non-reply, else earliest tweet.
    let rootIdx = group[0]!;
    let rootDoc = docs[rootIdx]!;
    for (let i = 0; i < group.length; i += 1) {
      const idx = group[i]!;
      const cand = docs[idx]!;
      if (cand.id === convId) {
        rootIdx = idx;
        rootDoc = cand;
        break;
      }
      const rootIsReply = rootDoc.isReply;
      const candIsReply = cand.isReply;
      if (rootIsReply && !candIsReply) {
        rootIdx = idx;
        rootDoc = cand;
      } else if (rootIsReply === candIsReply && cand.createdAtMs > 0) {
        if (!rootDoc.createdAtMs || cand.createdAtMs < rootDoc.createdAtMs) {
          rootIdx = idx;
          rootDoc = cand;
        }
      }
    }

    // Extract up to THREAD_MAX_ROOT_TOKENS high-signal body tokens from the root tweet.
    const rootCandidates: Array<{ token: string; df: number }> = [];
    for (const [tok, tf] of rootDoc.primaryTokenFreq) {
      if (tf <= 0) continue;
      if (tok.length < 3 || tok.length > 32) continue;
      if (SEARCH_FREE_TEXT_STOP_TERMS.has(tok)) continue;
      if (tok === 'https' || tok === 'http' || tok === 'com') continue;
      const df = tokenDocs.get(tok)?.length || 0;
      if (df <= 0 || df > maxRootDf) continue;
      rootCandidates.push({ token: tok, df });
    }
    if (!rootCandidates.length) continue;

    if (rootCandidates.length > THREAD_MAX_ROOT_TOKENS) {
      // Favor rarer, more topical root terms (lower df = higher IDF)
      rootCandidates.sort((a, b) => a.df - b.df);
      rootCandidates.length = THREAD_MAX_ROOT_TOKENS;
    }

    // Propagate missing root terms into sibling tweets in the conversation.
    for (let i = 0; i < group.length; i += 1) {
      const memberIdx = group[i]!;
      if (memberIdx === rootIdx) continue;
      const member = docs[memberIdx]!;
      const inherited: string[] = [];
      for (let t = 0; t < rootCandidates.length; t += 1) {
        const tok = rootCandidates[t]!.token;
        if (member.primaryTokenFreq.has(tok)) continue;
        inherited.push(tok);
        pushIndexedValue(threadTokenDocs, tok, memberIdx);
      }
      if (inherited.length) {
        docThreadTokens[memberIdx] = inherited;
      }
    }
  }

  // Ensure every threadTokenDocs posting list is sorted ascending for binary/merge ops.
  for (const list of threadTokenDocs.values()) {
    if (list.length > 1) {
      let sorted = true;
      for (let i = 1; i < list.length; i += 1) {
        if (list[i]! < list[i - 1]!) {
          sorted = false;
          break;
        }
      }
      if (!sorted) list.sort((a, b) => a - b);
    }
  }

  indexes.threadTokenDocs = threadTokenDocs;
  indexes.docThreadTokens = docThreadTokens;
  return { threadTokenDocs, docThreadTokens };
}

function buildSearchCorpusData<T>(docs: SearchDoc<T>[]): {
  rankingContext: RankingContext;
  indexes: SearchCorpusIndexes;
} {
  const tokenDocs = new Map<string, number[]>();
  const exactFilterDocs = new Map<string, number | number[]>();
  const idToDocIndex = new Map<string, number | number[]>();
  const folderNameDocs = new Map<string, number[]>();
  const authorSignalById = new Map<string, number>();
  const authorSignalByHandle = new Map<string, number>();
  let totalLength = 0;

  for (let docIndex = 0; docIndex < docs.length; docIndex += 1) {
    const doc = docs[docIndex];
    if (!doc) continue;

    totalLength += doc.tokens.length;

    for (const token of doc.tokenFreq.keys()) {
      pushIndexedValue(tokenDocs, token, docIndex);
    }

    pushCompactIndexedValue(idToDocIndex, doc.id, docIndex);
    if (doc.authorScreenName) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('from', doc.authorScreenName),
        docIndex,
      );
    }
    if (doc.authorId) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('author_id', doc.authorId),
        docIndex,
      );
    }
    if (doc.toUser) {
      pushCompactIndexedValue(exactFilterDocs, buildExactFilterKey('to', doc.toUser), docIndex);
    }
    if (doc.toUserId) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('to_id', doc.toUserId),
        docIndex,
      );
    }
    if (doc.inReplyToId) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('in_reply_to_id', doc.inReplyToId),
        docIndex,
      );
    }
    if (doc.conversationId) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('conversation_id', doc.conversationId),
        docIndex,
      );
    }
    if (doc.lang) {
      pushCompactIndexedValue(exactFilterDocs, buildExactFilterKey('lang', doc.lang), docIndex);
    }
    if (doc.routeType) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('route', doc.routeType),
        docIndex,
      );
    }
    if (doc.bookmarkFolderId) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('bookmark_folder', doc.bookmarkFolderId),
        docIndex,
      );
    }
    if (doc.bookmarkFolderName) {
      pushIndexedValue(folderNameDocs, doc.bookmarkFolderName, docIndex);
    }

    for (let i = 0; i < doc.mentions.length; i += 1) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('mention', doc.mentions[i]!),
        docIndex,
      );
    }
    for (let i = 0; i < doc.hashtags.length; i += 1) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('hashtag', doc.hashtags[i]!),
        docIndex,
      );
    }
    for (let i = 0; i < doc.cashtags.length; i += 1) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('cashtag', doc.cashtags[i]!),
        docIndex,
      );
    }

    if (doc.hasMedia) pushCompactIndexedValue(exactFilterDocs, 'is:media', docIndex);
    if (doc.hasImages) pushCompactIndexedValue(exactFilterDocs, 'is:images', docIndex);
    if (doc.hasVideo) pushCompactIndexedValue(exactFilterDocs, 'is:videos', docIndex);
    if (doc.hasLinks) pushCompactIndexedValue(exactFilterDocs, 'is:links', docIndex);
    if (doc.bookmarked) pushCompactIndexedValue(exactFilterDocs, 'is:bookmarked', docIndex);
    if (doc.favorited) pushCompactIndexedValue(exactFilterDocs, 'is:liked', docIndex);
    if (doc.bookmarked || doc.favorited) {
      const signalDelta =
        (doc.bookmarkFolderId ? 2.5 : doc.bookmarked ? 2.0 : 0) + (doc.favorited ? 1.0 : 0);
      if (doc.authorId) {
        authorSignalById.set(doc.authorId, (authorSignalById.get(doc.authorId) || 0) + signalDelta);
      }
      if (doc.authorScreenName) {
        authorSignalByHandle.set(
          doc.authorScreenName,
          (authorSignalByHandle.get(doc.authorScreenName) || 0) + signalDelta,
        );
      }
    }
    if (doc.retweeted) pushCompactIndexedValue(exactFilterDocs, 'is:retweeted', docIndex);
    if (doc.isReply) pushCompactIndexedValue(exactFilterDocs, 'is:reply', docIndex);
    if (doc.isRetweet) pushCompactIndexedValue(exactFilterDocs, 'is:retweet', docIndex);
    if (doc.isQuote) pushCompactIndexedValue(exactFilterDocs, 'is:quote', docIndex);
    if (doc.isVerified) pushCompactIndexedValue(exactFilterDocs, 'is:verified', docIndex);
    if (doc.isBlueVerified) pushCompactIndexedValue(exactFilterDocs, 'is:blue_verified', docIndex);
  }

  const folderNameEntries: FolderNameIndexEntry[] = [];
  for (const [name, list] of folderNameDocs) {
    folderNameEntries.push({ name, docs: list });
  }

  const authorAffinityById = new Map<string, number>();
  for (const [id, signal] of authorSignalById) {
    // Only boost authors the user has saved/liked multiple times (>= 2 bookmark equivalents)
    if (signal >= 3) {
      authorAffinityById.set(
        id,
        Math.min(AUTHOR_AFFINITY_MAX_BOOST, Math.log1p(signal) * AUTHOR_AFFINITY_LOG_SCALE),
      );
    }
  }
  const authorAffinityByHandle = new Map<string, number>();
  for (const [handle, signal] of authorSignalByHandle) {
    if (signal >= 3) {
      authorAffinityByHandle.set(
        handle,
        Math.min(AUTHOR_AFFINITY_MAX_BOOST, Math.log1p(signal) * AUTHOR_AFFINITY_LOG_SCALE),
      );
    }
  }

  return {
    rankingContext: {
      docCount: docs.length,
      avgDocLength: docs.length ? totalLength / docs.length : 1,
      tokenDocs,
    },
    indexes: {
      tokenDocs,
      exactFilterDocs,
      idToDocIndex,
      folderNameDocs,
      folderNameEntries,
      tokenVocabulary: null,
      stemToTokens: null,
      trigramToTokens: null,
      threadTokenDocs: null,
      docThreadTokens: null,
      authorAffinityById,
      authorAffinityByHandle,
    },
  };
}

function lowerBoundString(sorted: readonly string[], target: string): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function binarySearchNumber(sorted: readonly number[], target: number, start: number): number {
  let lo = start;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = sorted[mid]!;
    if (val === target) return mid;
    if (val < target) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ~lo;
}

function intersectSortedArrays(left: readonly number[], right: readonly number[]): number[] {
  const leftLen = left.length;
  const rightLen = right.length;
  if (!leftLen || !rightLen) return EMPTY_DOC_INDICES;
  if (left === right) return left as number[];

  const smaller = leftLen <= rightLen ? left : right;
  const larger = leftLen <= rightLen ? right : left;
  const sLen = smaller.length;
  const lLen = larger.length;

  // Quick range check: sorted arrays with disjoint ranges cannot intersect.
  if (smaller[sLen - 1]! < larger[0]! || larger[lLen - 1]! < smaller[0]!) {
    return EMPTY_DOC_INDICES;
  }

  const out: number[] = [];
  if (sLen * 16 < lLen) {
    let lPos = 0;
    for (let i = 0; i < sLen; i += 1) {
      const target = smaller[i]!;
      const found = binarySearchNumber(larger, target, lPos);
      if (found >= 0) {
        out.push(target);
        lPos = found + 1;
        if (lPos >= lLen) break;
      } else {
        lPos = ~found;
        if (lPos >= lLen) break;
      }
    }
    return out;
  }

  let i = 0;
  let j = 0;
  while (i < sLen && j < lLen) {
    const a = smaller[i]!;
    const b = larger[j]!;
    if (a === b) {
      out.push(a);
      i += 1;
      j += 1;
    } else if (a < b) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return out;
}

function unionTwoSortedArrays(left: readonly number[], right: readonly number[]): number[] {
  const lLen = left.length;
  const rLen = right.length;
  if (!lLen) return right as number[];
  if (!rLen) return left as number[];
  if (left === right) return left as number[];

  const out: number[] = [];
  let i = 0;
  let j = 0;
  while (i < lLen && j < rLen) {
    const a = left[i]!;
    const b = right[j]!;
    if (a === b) {
      out.push(a);
      i += 1;
      j += 1;
    } else if (a < b) {
      out.push(a);
      i += 1;
    } else {
      out.push(b);
      j += 1;
    }
  }
  while (i < lLen) {
    out.push(left[i]!);
    i += 1;
  }
  while (j < rLen) {
    out.push(right[j]!);
    j += 1;
  }
  return out;
}

function unionSortedArrays(groups: ReadonlyArray<readonly number[]>, docCount?: number): number[] {
  let nonEmptyCount = 0;
  let single: readonly number[] | null = null;
  let totalItems = 0;

  for (let i = 0; i < groups.length; i += 1) {
    const g = groups[i]!;
    if (g.length > 0) {
      nonEmptyCount += 1;
      single = g;
      totalItems += g.length;
    }
  }

  if (nonEmptyCount === 0) return EMPTY_DOC_INDICES;
  if (nonEmptyCount === 1) return single as number[];

  if (nonEmptyCount === 2) {
    let first: readonly number[] | null = null;
    for (let i = 0; i < groups.length; i += 1) {
      const g = groups[i]!;
      if (!g.length) continue;
      if (!first) {
        first = g;
      } else {
        return unionTwoSortedArrays(first, g);
      }
    }
  }

  // For multi-way unions with high density, a flat Uint8Array bitset is O(totalItems + docCount)
  // with zero sorting or hash overhead.
  if (docCount && docCount > 0 && totalItems > docCount / 6) {
    const seen = new Uint8Array(docCount);
    for (let i = 0; i < groups.length; i += 1) {
      const g = groups[i]!;
      for (let j = 0; j < g.length; j += 1) {
        seen[g[j]!] = 1;
      }
    }
    const out: number[] = [];
    for (let idx = 0; idx < docCount; idx += 1) {
      if (seen[idx]) out.push(idx);
    }
    return out;
  }

  // Pairwise balanced merge preserves sorted order in O(N log K).
  let current: Array<readonly number[]> = [];
  for (let i = 0; i < groups.length; i += 1) {
    if (groups[i]!.length > 0) current.push(groups[i]!);
  }
  while (current.length > 1) {
    const next: Array<readonly number[]> = [];
    for (let i = 0; i < current.length; i += 2) {
      if (i + 1 < current.length) {
        next.push(unionTwoSortedArrays(current[i]!, current[i + 1]!));
      } else {
        next.push(current[i]!);
      }
    }
    current = next;
  }
  return (current[0] as number[]) || EMPTY_DOC_INDICES;
}

function subtractSortedArrays(base: readonly number[], exclude: readonly number[]): number[] {
  const bLen = base.length;
  const eLen = exclude.length;
  if (!bLen || !eLen) return base as number[];
  if (base[bLen - 1]! < exclude[0]! || exclude[eLen - 1]! < base[0]!) {
    return base as number[];
  }

  const out: number[] = [];
  let i = 0;
  let j = 0;
  while (i < bLen && j < eLen) {
    const a = base[i]!;
    const b = exclude[j]!;
    if (a === b) {
      i += 1;
      j += 1;
    } else if (a < b) {
      out.push(a);
      i += 1;
    } else {
      j += 1;
    }
  }
  while (i < bLen) {
    out.push(base[i]!);
    i += 1;
  }
  return out;
}

function intersectNullableSorted(current: number[] | null, next: readonly number[]): number[] {
  if (current === null) return next as number[];
  if (!current.length || !next.length) return EMPTY_DOC_INDICES;
  return intersectSortedArrays(current, next);
}

function buildAdjacentTermAnchorCandidates<T>(
  prepared: PreparedAdvancedTableSearchCorpus<T>,
  parsed: ParsedSearchQuery,
): number[] | null {
  const orderedTerms = parsed.orderedTerms.filter(Boolean);
  if (orderedTerms.length < SEARCH_ANCHOR_MIN_TERMS) return null;

  const windowGroups: number[][] = [];
  for (let index = 0; index < orderedTerms.length - 1; index += 1) {
    const leftDocs = prepared.indexes.tokenDocs.get(orderedTerms[index] || '') || EMPTY_DOC_INDICES;
    const rightDocs =
      prepared.indexes.tokenDocs.get(orderedTerms[index + 1] || '') || EMPTY_DOC_INDICES;
    const windowDocs = intersectSortedArrays(leftDocs, rightDocs);
    if (windowDocs.length) {
      windowGroups.push(windowDocs);
    }
  }

  if (!windowGroups.length) return null;

  const candidates = unionSortedArrays(windowGroups, prepared.docs.length);
  if (!candidates.length || candidates.length >= prepared.docs.length) {
    return null;
  }

  return candidates;
}

function buildRareTermAnchorCandidates<T>(
  prepared: PreparedAdvancedTableSearchCorpus<T>,
  parsed: ParsedSearchQuery,
): number[] | null {
  const positiveTerms = parsed.positiveTerms.filter(Boolean);
  if (positiveTerms.length < SEARCH_ANCHOR_MIN_TERMS) return null;

  const docCount = Math.max(1, prepared.rankingContext.docCount);
  const tokenDocs = prepared.indexes.tokenDocs;
  const rankedTerms = positiveTerms
    .map((term) => ({
      term,
      docFreq: tokenDocs.get(term)?.length || 0,
    }))
    .filter((entry) => entry.docFreq > 0)
    .sort((left, right) => {
      if (left.docFreq !== right.docFreq) return left.docFreq - right.docFreq;
      return left.term.localeCompare(right.term);
    });

  if (!rankedTerms.length) return null;

  const nonCommon = rankedTerms.filter(
    (entry) => entry.docFreq / docCount <= SEARCH_ANCHOR_COMMON_DOC_FRACTION,
  );
  const anchorPool = nonCommon.length ? nonCommon : rankedTerms;
  const rarestDocFreq = anchorPool[0]?.docFreq || 0;
  const comparableRarity =
    rarestDocFreq > 0
      ? anchorPool.filter(
          (entry) => entry.docFreq <= rarestDocFreq * SEARCH_ANCHOR_MAX_RELATIVE_DOC_FREQ,
        )
      : anchorPool;
  const anchorTerms = (comparableRarity.length ? comparableRarity : anchorPool).slice(
    0,
    SEARCH_ANCHOR_MAX_TERMS,
  );
  if (!anchorTerms.length) return null;

  const candidates = unionSortedArrays(
    anchorTerms.map((entry) => tokenDocs.get(entry.term) || EMPTY_DOC_INDICES),
    prepared.docs.length,
  );

  if (!candidates.length || candidates.length >= prepared.docs.length) {
    return null;
  }

  return candidates;
}

function getPrefixExpandedTerms(
  sortedVocabulary: readonly string[],
  prefix: string,
  maxExpansions: number,
): string[] {
  if (!prefix || prefix.length < SEARCH_PREFIX_MIN_TERM_LENGTH) return EMPTY_TOKENS;
  const out: string[] = [];
  const start = lowerBoundString(sortedVocabulary, prefix);
  for (let i = start; i < sortedVocabulary.length; i += 1) {
    const candidate = sortedVocabulary[i]!;
    if (!candidate.startsWith(prefix)) break;
    out.push(candidate);
    if (out.length >= maxExpansions) break;
  }
  return out;
}

function getFuzzyExpandedTerms(
  sortedVocabulary: readonly string[],
  value: string,
  maxExpansions: number,
): string[] {
  if (
    !value ||
    value.length < SEARCH_FUZZY_MIN_TERM_LENGTH ||
    SEARCH_FUZZY_MAX_EDIT_DISTANCE <= 0
  ) {
    return EMPTY_TOKENS;
  }
  const prefixRoot = value.slice(0, SEARCH_FUZZY_PREFIX_ROOT_LENGTH);
  const out: string[] = [];
  const start = lowerBoundString(sortedVocabulary, prefixRoot);
  for (let i = start; i < sortedVocabulary.length; i += 1) {
    const candidate = sortedVocabulary[i]!;
    if (!candidate.startsWith(prefixRoot)) break;
    if (Math.abs(candidate.length - value.length) > SEARCH_FUZZY_MAX_EDIT_DISTANCE) continue;
    if (levenshteinDistance(candidate, value) > SEARCH_FUZZY_MAX_EDIT_DISTANCE) continue;
    out.push(candidate);
    if (out.length >= maxExpansions) break;
  }
  return out;
}

function getLexicalTokenCandidateDocs<T>(
  prepared: PreparedAdvancedTableSearchCorpus<T>,
  token: SearchLexicalToken,
): number[] | null {
  if (token.field) return null;

  const index = prepared.indexes.tokenDocs;
  const terms = tokenizeText(token.value);
  if (!terms.length) return EMPTY_DOC_INDICES;

  const lastIndex = terms.length - 1;
  const requiredLists: Array<readonly number[]> = [];

  for (let idx = 0; idx < terms.length; idx += 1) {
    const term = terms[idx]!;
    const isLast = idx === lastIndex;
    const expandPrefix = isLast && !!token.prefix && term.length >= SEARCH_PREFIX_MIN_TERM_LENGTH;
    const expandFuzzy = isLast && !!token.fuzzy && term.length >= SEARCH_FUZZY_MIN_TERM_LENGTH;

    if (!expandPrefix && !expandFuzzy) {
      const list = index.get(term);
      if (!list || !list.length) return EMPTY_DOC_INDICES;
      requiredLists.push(list);
      continue;
    }

    const vocabulary = getTokenVocabulary(prepared.indexes);
    const expandedGroups: Array<readonly number[]> = [];
    const seenTerms = new Set<string>();
    const exactList = index.get(term);
    if (exactList && exactList.length) {
      seenTerms.add(term);
      expandedGroups.push(exactList);
    }
    if (expandPrefix) {
      const expanded = getPrefixExpandedTerms(vocabulary, term, SEARCH_PREFIX_MAX_EXPANSIONS);
      for (let i = 0; i < expanded.length; i += 1) {
        const t = expanded[i]!;
        if (seenTerms.has(t)) continue;
        seenTerms.add(t);
        const list = index.get(t);
        if (list && list.length) expandedGroups.push(list);
      }
    }
    if (expandFuzzy) {
      const expanded = getFuzzyExpandedTerms(vocabulary, term, SEARCH_FUZZY_MAX_EXPANSIONS);
      for (let i = 0; i < expanded.length; i += 1) {
        const t = expanded[i]!;
        if (seenTerms.has(t)) continue;
        seenTerms.add(t);
        const list = index.get(t);
        if (list && list.length) expandedGroups.push(list);
      }
    }

    const combined = unionSortedArrays(expandedGroups, prepared.docs.length);
    if (!combined.length) return EMPTY_DOC_INDICES;
    requiredLists.push(combined);
  }

  if (!requiredLists.length) return EMPTY_DOC_INDICES;
  if (requiredLists.length === 1) return requiredLists[0] as number[];

  // Intersect smallest posting lists first for minimal work.
  requiredLists.sort((a, b) => a.length - b.length);
  let acc = requiredLists[0] as number[];
  for (let i = 1; i < requiredLists.length; i += 1) {
    acc = intersectSortedArrays(acc, requiredLists[i]!);
    if (!acc.length) return EMPTY_DOC_INDICES;
  }
  return acc;
}

function getExactNegatedTermDocs<T>(
  prepared: PreparedAdvancedTableSearchCorpus<T>,
  node: SearchLexicalNode,
): number[] | null {
  if (node.kind !== 'op' || node.op !== 'NOT') return null;
  const child = node.child;
  if (child.kind !== 'term' || child.field || child.prefix || child.fuzzy) return null;
  const terms = tokenizeText(child.value);
  if (terms.length !== 1) return null;
  return prepared.indexes.tokenDocs.get(terms[0]!) || EMPTY_DOC_INDICES;
}

function evaluateAstCandidateDocs<T>(
  prepared: PreparedAdvancedTableSearchCorpus<T>,
  node: SearchLexicalNode,
): number[] | null {
  if (node.kind === 'term' || node.kind === 'phrase') {
    return getLexicalTokenCandidateDocs(prepared, node);
  }
  if (node.kind !== 'op') return null;
  if (node.op === 'NOT') return null;

  if (node.op === 'AND') {
    const rightNeg = getExactNegatedTermDocs(prepared, node.right);
    if (rightNeg !== null) {
      const leftDocs = evaluateAstCandidateDocs(prepared, node.left);
      if (leftDocs === null) return null;
      return subtractSortedArrays(leftDocs, rightNeg);
    }
    const leftNeg = getExactNegatedTermDocs(prepared, node.left);
    if (leftNeg !== null) {
      const rightDocs = evaluateAstCandidateDocs(prepared, node.right);
      if (rightDocs === null) return null;
      return subtractSortedArrays(rightDocs, leftNeg);
    }

    const leftDocs = evaluateAstCandidateDocs(prepared, node.left);
    if (leftDocs !== null && !leftDocs.length) return EMPTY_DOC_INDICES;
    const rightDocs = evaluateAstCandidateDocs(prepared, node.right);
    if (rightDocs !== null && !rightDocs.length) return EMPTY_DOC_INDICES;

    if (leftDocs !== null && rightDocs !== null) {
      return intersectSortedArrays(leftDocs, rightDocs);
    }
    return leftDocs !== null ? leftDocs : rightDocs;
  }

  // OR
  const leftDocs = evaluateAstCandidateDocs(prepared, node.left);
  if (leftDocs === null) return null;
  const rightDocs = evaluateAstCandidateDocs(prepared, node.right);
  if (rightDocs === null) return null;
  return unionTwoSortedArrays(leftDocs, rightDocs);
}

function getIndexedFilterCandidates<T>(
  prepared: PreparedAdvancedTableSearchCorpus<T>,
  filter: SearchQueryFilter,
): number[] | null {
  const rawValue = String(filter.value || '').trim();
  const normalized = normalizeTextToken(rawValue);
  if (!rawValue) return null;

  const exactIndex = prepared.indexes.exactFilterDocs;
  switch (filter.name) {
    case 'id':
      return compactEntryToArray(prepared.indexes.idToDocIndex.get(rawValue));
    case 'from':
    case 'to':
    case 'lang':
    case 'route':
    case 'mention':
    case 'hashtag':
    case 'cashtag':
      return compactEntryToArray(exactIndex.get(buildExactFilterKey(filter.name, normalized)));
    case 'from_id':
    case 'author_id':
      return compactEntryToArray(exactIndex.get(buildExactFilterKey('author_id', rawValue)));
    case 'to_id':
    case 'in_reply_to_id':
    case 'conversation_id':
      return compactEntryToArray(exactIndex.get(buildExactFilterKey(filter.name, rawValue)));
    case 'bookmark_folder':
    case 'folder': {
      if (DIGITS_ONLY_PATTERN.test(rawValue)) {
        return compactEntryToArray(
          exactIndex.get(buildExactFilterKey('bookmark_folder', rawValue)),
        );
      }
      const matchingGroups: Array<readonly number[]> = [];
      const entries = prepared.indexes.folderNameEntries;
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (entry.name === normalized || entry.name.includes(normalized)) {
          matchingGroups.push(entry.docs);
        }
      }
      return unionSortedArrays(matchingGroups, prepared.docs.length);
    }
    case 'is':
      return compactEntryToArray(exactIndex.get(buildExactFilterKey('is', normalized)));
    default:
      return null;
  }
}

function buildIndexedCandidateIndices<T>(
  prepared: PreparedAdvancedTableSearchCorpus<T>,
  parsed: ParsedSearchQuery,
  scopedFolderIds: Set<string>,
): number[] | null {
  let candidateIndices: number[] | null = null;

  if (scopedFolderIds.size) {
    const folderGroups: Array<readonly number[]> = [];
    for (const folderId of scopedFolderIds) {
      const list = compactEntryToArray(
        prepared.indexes.exactFilterDocs.get(buildExactFilterKey('bookmark_folder', folderId)),
      );
      if (list.length) folderGroups.push(list);
    }
    const folderCandidates = unionSortedArrays(folderGroups, prepared.docs.length);
    if (!folderCandidates.length) return EMPTY_DOC_INDICES;
    candidateIndices = folderCandidates;
  }

  for (let i = 0; i < parsed.filters.length; i += 1) {
    const filter = parsed.filters[i]!;
    const indexed = getIndexedFilterCandidates(prepared, filter);
    if (indexed === null) continue;

    if (filter.negated) {
      if (candidateIndices !== null && indexed.length) {
        candidateIndices = subtractSortedArrays(candidateIndices, indexed);
        if (!candidateIndices.length) return EMPTY_DOC_INDICES;
      }
      continue;
    }

    if (!indexed.length) return EMPTY_DOC_INDICES;
    candidateIndices = intersectNullableSorted(candidateIndices, indexed);
    if (!candidateIndices.length) return EMPTY_DOC_INDICES;
  }

  const astCandidates = parsed.lexicalAst
    ? evaluateAstCandidateDocs(prepared, parsed.lexicalAst)
    : null;
  if (astCandidates !== null) {
    if (!astCandidates.length) return EMPTY_DOC_INDICES;
    candidateIndices = intersectNullableSorted(candidateIndices, astCandidates);
    if (!candidateIndices.length) return EMPTY_DOC_INDICES;
  }

  if (!parsed.negativeLexicalTokens.length) {
    const anchorCandidates =
      buildAdjacentTermAnchorCandidates(prepared, parsed) ||
      buildRareTermAnchorCandidates(prepared, parsed);
    if (anchorCandidates !== null) {
      candidateIndices = intersectNullableSorted(candidateIndices, anchorCandidates);
      if (!candidateIndices.length) return EMPTY_DOC_INDICES;
    }
  }

  return candidateIndices;
}

function resolveRankingFromStorage(): RankingValues {
  const ranking: RankingValues = { ...SEARCH_RANKING_DEFAULTS };
  try {
    if (typeof localStorage === 'undefined') return ranking;
    const raw = localStorage.getItem(SEARCH_RANKING_STORAGE_KEY);
    if (!raw) return ranking;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const key of Object.keys(SEARCH_RANKING_DEFAULTS) as Array<keyof RankingValues>) {
      const value = Number(parsed[key]);
      if (Number.isFinite(value)) ranking[key] = value;
    }
    return ranking;
  } catch {
    return ranking;
  }
}

function getCachedParsedSearchQuery(query: string): ParsedSearchQuery {
  const normalized = String(query || '').trim();
  const cached = parsedQueryCache.get(normalized);
  if (cached) {
    return cached;
  }

  const parsed = parseSearchQuery(normalized);
  parsedQueryCache.set(normalized, parsed);
  if (parsedQueryCache.size > SEARCH_QUERY_PARSE_CACHE_LIMIT) {
    const oldestKey = parsedQueryCache.keys().next().value;
    if (typeof oldestKey === 'string') {
      parsedQueryCache.delete(oldestKey);
    }
  }
  return parsed;
}

type CompiledBm25Term = {
  term: string;
  idf: number;
};

type CompiledSearchFilter = {
  filter: SearchQueryFilter;
  rawValue: string;
  value: string;
  isDigits: boolean;
  normalizedCard: string;
  dotDomain: string;
  dateMs: number;
  numericValue: number;
  epochMs: number;
};

function compileSearchFilters(filters: SearchQueryFilter[]): CompiledSearchFilter[] {
  const out: CompiledSearchFilter[] = [];
  for (let i = 0; i < filters.length; i += 1) {
    const filter = filters[i]!;
    const rawValue = String(filter.value || '').trim();
    if (!rawValue) continue;
    const value = normalizeTextToken(rawValue);
    const numericValue = Number(rawValue);
    out.push({
      filter,
      rawValue,
      value,
      isDigits: DIGITS_ONLY_PATTERN.test(rawValue),
      normalizedCard: filter.name === 'card_name' ? value.replace(/\s+/g, '_') : '',
      dotDomain: filter.name === 'domain' ? `.${value}` : '',
      dateMs:
        filter.name === 'since' || filter.name === 'until'
          ? parseDateToMs(rawValue, filter.name === 'until')
          : 0,
      numericValue,
      epochMs:
        filter.name === 'since_time' || filter.name === 'until_time' ? numericValue * 1000 : 0,
    });
  }
  return out;
}

function compileBm25Terms(
  positiveTerms: string[],
  rankingContext: RankingContext,
): CompiledBm25Term[] {
  if (!positiveTerms.length) return [];
  const docCount = Math.max(1, rankingContext.docCount);
  const tokenDocs = rankingContext.tokenDocs;
  const out: CompiledBm25Term[] = [];
  for (let i = 0; i < positiveTerms.length; i += 1) {
    const term = positiveTerms[i]!;
    if (!term) continue;
    const df = tokenDocs.get(term)?.length || 0;
    const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
    out.push({ term, idf });
  }
  return out;
}

function buildFilterWarnings(filters: SearchQueryFilter[]): SearchQueryWarning[] {
  const warnings: SearchQueryWarning[] = [];
  const isModes = new Set([
    'bookmarked',
    'liked',
    'retweeted',
    'reply',
    'retweet',
    'quote',
    'media',
    'images',
    'videos',
    'links',
    'verified',
    'blue_verified',
  ]);
  const hasModes = new Set([
    'media',
    'images',
    'videos',
    'links',
    'mentions',
    'hashtags',
    'cashtags',
    'engagement',
    'polls',
  ]);
  const compatibilityModes = new Set([
    'replies',
    'retweets',
    'nativeretweets',
    'quote',
    'media',
    'images',
    'videos',
    'links',
    'mentions',
    'hashtags',
    'verified',
    'blue_verified',
    'twimg',
    'native_video',
    'consumer_video',
    'pro_video',
    'has_engagement',
  ]);

  for (const filter of filters) {
    const token = `${filter.name}:${filter.value}`;
    const value = String(filter.value || '').trim();
    if (!value) continue;

    if (
      ['since', 'until'].includes(filter.name) &&
      !parseDateToMs(value, filter.name === 'until')
    ) {
      warnings.push({
        code: 'invalid_filter_value',
        message: `invalid ${token}`,
        token,
        severity: 'warn',
      });
      continue;
    }

    if (
      [
        'since_time',
        'until_time',
        'since_id',
        'max_id',
        'min_faves',
        'min_likes',
        'min_retweets',
        'min_replies',
        'min_bookmarks',
      ].includes(filter.name) &&
      !Number.isFinite(Number(value))
    ) {
      warnings.push({
        code: 'invalid_filter_value',
        message: `invalid ${token}`,
        token,
        severity: 'warn',
      });
      continue;
    }

    if (filter.name === 'is' && !isModes.has(normalizeTextToken(value))) {
      warnings.push({
        code: 'unsupported_filter',
        message: `unsupported ${token}`,
        token,
        severity: 'warn',
      });
      continue;
    }

    if (filter.name === 'has' && !hasModes.has(normalizeTextToken(value))) {
      warnings.push({
        code: 'unsupported_filter',
        message: `unsupported ${token}`,
        token,
        severity: 'warn',
      });
      continue;
    }

    if (
      ['filter', 'include'].includes(filter.name) &&
      !compatibilityModes.has(normalizeTextToken(value))
    ) {
      warnings.push({
        code: 'unsupported_filter',
        message: `unsupported ${token}`,
        token,
        severity: 'warn',
      });
      continue;
    }
  }

  return warnings;
}

function evaluateCompiledFilter<T>(doc: SearchDoc<T>, compiled: CompiledSearchFilter): boolean {
  const { filter, rawValue, value } = compiled;
  let matched: boolean;

  switch (filter.name) {
    case 'from':
      matched = doc.authorScreenName === value;
      break;
    case 'from_id':
    case 'author_id':
      matched = doc.authorId === rawValue;
      break;
    case 'to':
      matched = doc.toUser === value;
      break;
    case 'to_id':
      matched = doc.toUserId === rawValue;
      break;
    case 'in_reply_to_id':
      matched = doc.inReplyToId === rawValue;
      break;
    case 'id':
      matched = doc.id === rawValue;
      break;
    case 'lang':
      matched = doc.lang === value;
      break;
    case 'route':
      matched = doc.routeType === value;
      break;
    case 'conversation_id':
      matched = doc.conversationId === rawValue;
      break;
    case 'bookmark_folder':
    case 'folder':
      matched = compiled.isDigits
        ? doc.bookmarkFolderId === rawValue
        : doc.bookmarkFolderName === value || doc.bookmarkFolderName.includes(value);
      break;
    case 'mention':
      matched = doc.mentions.includes(value);
      break;
    case 'hashtag':
      matched = doc.hashtags.includes(value);
      break;
    case 'cashtag':
      matched = doc.cashtags.includes(value);
      break;
    case 'source':
      matched = doc.sourceText.includes(value);
      break;
    case 'card_name':
      matched =
        doc.cardName === compiled.normalizedCard || doc.cardName.includes(compiled.normalizedCard);
      break;
    case 'domain':
      matched = doc.domains.some(
        (domain) => domain === value || domain.endsWith(compiled.dotDomain),
      );
      break;
    case 'url':
      matched = doc.urls.some((url) => url.includes(value));
      break;
    case 'is':
      if (value === 'bookmarked') matched = doc.bookmarked;
      else if (value === 'liked') matched = doc.favorited;
      else if (value === 'retweeted') matched = doc.retweeted;
      else if (value === 'reply') matched = doc.isReply;
      else if (value === 'retweet') matched = doc.isRetweet;
      else if (value === 'quote') matched = doc.isQuote;
      else if (value === 'media') matched = doc.hasMedia;
      else if (value === 'images') matched = doc.hasImages;
      else if (value === 'videos') matched = doc.hasVideo;
      else if (value === 'links') matched = doc.hasLinks;
      else if (value === 'verified') matched = doc.isVerified;
      else if (value === 'blue_verified') matched = doc.isBlueVerified;
      else matched = true;
      break;
    case 'has':
      if (value === 'media') matched = doc.hasMedia;
      else if (value === 'images') matched = doc.hasImages;
      else if (value === 'videos') matched = doc.hasVideo;
      else if (value === 'links') matched = doc.hasLinks;
      else if (value === 'mentions') matched = doc.mentions.length > 0;
      else if (value === 'hashtags') matched = doc.hashtags.length > 0;
      else if (value === 'cashtags') matched = doc.cashtags.length > 0;
      else if (value === 'engagement') {
        matched = doc.favoriteCount + doc.retweetCount + doc.replyCount + doc.bookmarkCount > 0;
      } else if (value === 'polls') matched = doc.cardName.includes('poll');
      else matched = true;
      break;
    case 'filter':
    case 'include':
      if (filter.name === 'include' && value === 'nativeretweets' && !filter.negated) {
        matched = true;
      } else if (value === 'replies') matched = doc.isReply;
      else if (value === 'retweets') matched = doc.isRetweet || doc.isQuote;
      else if (value === 'nativeretweets') matched = doc.isRetweet;
      else if (value === 'quote') matched = doc.isQuote;
      else if (value === 'media') matched = doc.hasMedia;
      else if (value === 'images') matched = doc.hasImages;
      else if (
        value === 'videos' ||
        value === 'native_video' ||
        value === 'consumer_video' ||
        value === 'pro_video'
      ) {
        matched = doc.hasVideo;
      } else if (value === 'links') matched = doc.hasLinks;
      else if (value === 'mentions') matched = doc.mentions.length > 0;
      else if (value === 'hashtags') matched = doc.hashtags.length > 0;
      else if (value === 'verified') matched = doc.isVerified;
      else if (value === 'blue_verified') matched = doc.isBlueVerified;
      else if (value === 'twimg') {
        matched = doc.urls.some(
          (url) => url.includes('pbs.twimg.com') || url.includes('pic.twitter.com'),
        );
      } else if (value === 'has_engagement') {
        matched = doc.favoriteCount + doc.retweetCount + doc.replyCount + doc.bookmarkCount > 0;
      } else {
        matched = true;
      }
      break;
    case 'since':
      matched = !compiled.dateMs || !doc.createdAtMs ? true : doc.createdAtMs >= compiled.dateMs;
      break;
    case 'until':
      matched = !compiled.dateMs || !doc.createdAtMs ? true : doc.createdAtMs < compiled.dateMs;
      break;
    case 'since_time':
      matched =
        !Number.isFinite(compiled.epochMs) || !doc.createdAtMs
          ? true
          : doc.createdAtMs >= compiled.epochMs;
      break;
    case 'until_time':
      matched =
        !Number.isFinite(compiled.epochMs) || !doc.createdAtMs
          ? true
          : doc.createdAtMs < compiled.epochMs;
      break;
    case 'since_id':
      matched = DIGITS_ONLY_PATTERN.test(doc.id) && Number(doc.id) > compiled.numericValue;
      break;
    case 'max_id':
      matched = DIGITS_ONLY_PATTERN.test(doc.id) && Number(doc.id) <= compiled.numericValue;
      break;
    case 'min_faves':
    case 'min_likes':
      matched = doc.favoriteCount >= compiled.numericValue;
      break;
    case 'min_retweets':
      matched = doc.retweetCount >= compiled.numericValue;
      break;
    case 'min_replies':
      matched = doc.replyCount >= compiled.numericValue;
      break;
    case 'min_bookmarks':
      matched = doc.bookmarkCount >= compiled.numericValue;
      break;
    default:
      matched = true;
      break;
  }

  return filter.negated ? !matched : matched;
}

type TokenMatchResult = {
  matched: boolean;
  slopUsed: number;
  primaryMatched: boolean;
  quotedMatched: boolean;
};

type CompiledLexicalToken = {
  kind: 'term' | 'phrase';
  token: SearchLexicalToken;
  terms: string[];
  firstTerm: string;
  lastTerm: string;
  fuzzyPrefixRoot: string;
  baseScore: number;
  isExactQuotedPhrase: boolean;
};

type CompiledLexicalNode =
  | CompiledLexicalToken
  | {
      kind: 'op';
      op: 'AND' | 'OR';
      left: CompiledLexicalNode;
      right: CompiledLexicalNode;
    }
  | {
      kind: 'op';
      op: 'NOT';
      child: CompiledLexicalNode;
    };

function compileLexicalToken(
  token: SearchLexicalToken,
  rankingValues: RankingValues,
): CompiledLexicalToken {
  const terms = tokenizeText(token.value);
  const firstTerm = terms[0] || '';
  const lastTerm = terms.length ? terms[terms.length - 1]! : '';
  const isExactQuotedPhrase = token.kind === 'phrase' && !!token.quoted && token.slop === 0;
  const baseScore =
    token.kind === 'phrase'
      ? (isExactQuotedPhrase ? rankingValues.quoted_phrase_match : rankingValues.phrase_match) *
        token.boost
      : rankingValues.term_match * token.boost;
  return {
    kind: token.kind,
    token,
    terms,
    firstTerm,
    lastTerm,
    fuzzyPrefixRoot:
      lastTerm.length >= SEARCH_FUZZY_MIN_TERM_LENGTH
        ? lastTerm.slice(0, SEARCH_FUZZY_PREFIX_ROOT_LENGTH)
        : '',
    baseScore,
    isExactQuotedPhrase,
  };
}

function compileLexicalAst(
  node: SearchLexicalNode,
  rankingValues: RankingValues,
): CompiledLexicalNode {
  if (node.kind !== 'op') {
    return compileLexicalToken(node, rankingValues);
  }
  if (node.op === 'NOT') {
    return {
      kind: 'op',
      op: 'NOT',
      child: compileLexicalAst(node.child, rankingValues),
    };
  }
  return {
    kind: 'op',
    op: node.op,
    left: compileLexicalAst(node.left, rankingValues),
    right: compileLexicalAst(node.right, rankingValues),
  };
}

function tokenMatchesTokenSetCompiled(
  targetTokens: string[],
  targetFreq: Map<string, number>,
  compiled: CompiledLexicalToken,
): { matched: boolean; slopUsed: number } {
  const { token, terms } = compiled;

  if (compiled.kind === 'phrase') {
    const slop = phraseSlop(targetTokens, terms, !!token.prefix, targetFreq);
    if (slop === null) {
      if (
        token.fuzzy &&
        terms.length &&
        compiled.lastTerm.length >= SEARCH_FUZZY_MIN_TERM_LENGTH &&
        SEARCH_FUZZY_MAX_EDIT_DISTANCE > 0
      ) {
        const fuzzyLast = compiled.lastTerm;
        const prefixRoot = compiled.fuzzyPrefixRoot;
        let checked = 0;
        for (const candidate of targetFreq.keys()) {
          if (!candidate.startsWith(prefixRoot)) continue;
          if (Math.abs(candidate.length - fuzzyLast.length) > SEARCH_FUZZY_MAX_EDIT_DISTANCE) {
            continue;
          }
          if (levenshteinDistance(candidate, fuzzyLast) > SEARCH_FUZZY_MAX_EDIT_DISTANCE) continue;
          const mutated = terms.slice();
          mutated[mutated.length - 1] = candidate;
          const fuzzySlop = phraseSlop(targetTokens, mutated, false, targetFreq);
          if (fuzzySlop !== null && fuzzySlop <= token.slop) {
            return { matched: true, slopUsed: fuzzySlop };
          }
          checked += 1;
          if (checked >= SEARCH_FUZZY_MAX_EXPANSIONS) break;
        }
      }
      return { matched: false, slopUsed: Number.POSITIVE_INFINITY };
    }
    if (slop > token.slop) return { matched: false, slopUsed: slop };
    return { matched: true, slopUsed: slop };
  }

  if (!terms.length) {
    return { matched: false, slopUsed: Number.POSITIVE_INFINITY };
  }
  if (terms.length === 1) {
    const first = compiled.firstTerm;
    if (!first) {
      return { matched: false, slopUsed: Number.POSITIVE_INFINITY };
    }
    let matched = targetFreq.has(first);
    if (!matched && token.prefix && first.length >= SEARCH_PREFIX_MIN_TERM_LENGTH) {
      for (const candidate of targetFreq.keys()) {
        if (candidate.startsWith(first)) {
          matched = true;
          break;
        }
      }
    }
    if (!matched && token.fuzzy && first.length >= SEARCH_FUZZY_MIN_TERM_LENGTH) {
      const prefixRoot = compiled.fuzzyPrefixRoot;
      for (const candidate of targetFreq.keys()) {
        if (
          candidate.startsWith(prefixRoot) &&
          Math.abs(candidate.length - first.length) <= SEARCH_FUZZY_MAX_EDIT_DISTANCE &&
          levenshteinDistance(candidate, first) <= SEARCH_FUZZY_MAX_EDIT_DISTANCE
        ) {
          matched = true;
          break;
        }
      }
    }
    return { matched, slopUsed: matched ? 0 : Number.POSITIVE_INFINITY };
  }

  const slopUsed = phraseSlop(targetTokens, terms, !!token.prefix, targetFreq);
  return {
    matched: slopUsed !== null && slopUsed <= 0,
    slopUsed: slopUsed ?? Number.POSITIVE_INFINITY,
  };
}

function tokenMatchesDocCompiled<T>(
  doc: SearchDoc<T>,
  compiled: CompiledLexicalToken,
): TokenMatchResult {
  const fieldPath = compiled.token.field;
  if (fieldPath) {
    const fieldSearch = getFieldSearchData(doc, fieldPath);
    const match = tokenMatchesTokenSetCompiled(fieldSearch.tokens, fieldSearch.tokenFreq, compiled);
    return {
      matched: match.matched,
      slopUsed: match.slopUsed,
      primaryMatched: match.matched,
      quotedMatched: false,
    };
  }

  // Fast path: unfielded exact single-term token without prefix/fuzzy.
  if (
    compiled.kind === 'term' &&
    compiled.terms.length === 1 &&
    !compiled.token.prefix &&
    !compiled.token.fuzzy
  ) {
    const term = compiled.firstTerm;
    const primaryMatched = doc.primaryTokenFreq.has(term);
    if (primaryMatched) {
      return {
        matched: true,
        slopUsed: 0,
        primaryMatched: true,
        quotedMatched: doc.quotedTokens.length > 0 && doc.quotedTokenFreq.has(term),
      };
    }
    if (doc.quotedTokens.length > 0 && doc.quotedTokenFreq.has(term)) {
      return {
        matched: true,
        slopUsed: 0,
        primaryMatched: false,
        quotedMatched: true,
      };
    }
    return {
      matched: false,
      slopUsed: Number.POSITIVE_INFINITY,
      primaryMatched: false,
      quotedMatched: false,
    };
  }

  const primary = tokenMatchesTokenSetCompiled(doc.primaryTokens, doc.primaryTokenFreq, compiled);
  const quoted =
    doc.quotedTokens.length > 0
      ? tokenMatchesTokenSetCompiled(doc.quotedTokens, doc.quotedTokenFreq, compiled)
      : null;

  const quotedMatched = !!quoted?.matched;
  if (!primary.matched && !quotedMatched) {
    return {
      matched: false,
      slopUsed: Number.POSITIVE_INFINITY,
      primaryMatched: false,
      quotedMatched: false,
    };
  }

  let slopUsed = Number.POSITIVE_INFINITY;
  if (primary.matched) slopUsed = Math.min(slopUsed, primary.slopUsed);
  if (quotedMatched && quoted) slopUsed = Math.min(slopUsed, quoted.slopUsed);

  return {
    matched: true,
    slopUsed,
    primaryMatched: primary.matched,
    quotedMatched,
  };
}

function compiledTokenScore(
  compiled: CompiledLexicalToken,
  slopUsed: number,
  quoteOnly = false,
): number {
  if (compiled.kind === 'phrase') {
    const scaled = compiled.baseScore / (1 + Math.max(0, slopUsed));
    return quoteOnly ? scaled * 0.2 : scaled;
  }
  return quoteOnly ? compiled.baseScore * 0.2 : compiled.baseScore;
}

function computeExactPhraseTieBreakCompiled<T>(
  doc: SearchDoc<T>,
  compiledPositivePhrases: CompiledLexicalToken[],
): {
  exactPhraseTerms: number;
  exactQuotedPhraseTerms: number;
  exactPrimaryPhraseTerms: number;
  exactPrimaryQuotedPhraseTerms: number;
} {
  let exactPhraseTerms = 0;
  let exactQuotedPhraseTerms = 0;
  let exactPrimaryPhraseTerms = 0;
  let exactPrimaryQuotedPhraseTerms = 0;
  for (let i = 0; i < compiledPositivePhrases.length; i += 1) {
    const compiled = compiledPositivePhrases[i]!;
    const match = tokenMatchesDocCompiled(doc, compiled);
    if (!match.matched || match.slopUsed !== 0) continue;
    const termCount = compiled.terms.length;
    if (termCount > exactPhraseTerms) {
      exactPhraseTerms = termCount;
    }
    if (match.primaryMatched && termCount > exactPrimaryPhraseTerms) {
      exactPrimaryPhraseTerms = termCount;
    }
    if (compiled.isExactQuotedPhrase && termCount > exactQuotedPhraseTerms) {
      exactQuotedPhraseTerms = termCount;
    }
    if (
      compiled.isExactQuotedPhrase &&
      match.primaryMatched &&
      termCount > exactPrimaryQuotedPhraseTerms
    ) {
      exactPrimaryQuotedPhraseTerms = termCount;
    }
  }
  return {
    exactPhraseTerms,
    exactQuotedPhraseTerms,
    exactPrimaryPhraseTerms,
    exactPrimaryQuotedPhraseTerms,
  };
}

function evaluateCompiledLexicalAst<T>(
  doc: SearchDoc<T>,
  node: CompiledLexicalNode,
): { matched: boolean; lexicalRaw: number } {
  if (node.kind !== 'op') {
    const match = tokenMatchesDocCompiled(doc, node);
    if (!match.matched) {
      return { matched: false, lexicalRaw: 0 };
    }
    return {
      matched: true,
      lexicalRaw: compiledTokenScore(
        node,
        match.slopUsed,
        match.quotedMatched && !match.primaryMatched,
      ),
    };
  }

  if (node.op === 'NOT') {
    const child = evaluateCompiledLexicalAst(doc, node.child);
    return { matched: !child.matched, lexicalRaw: 0 };
  }

  if (node.op === 'AND') {
    const left = evaluateCompiledLexicalAst(doc, node.left);
    if (!left.matched) return { matched: false, lexicalRaw: 0 };
    const right = evaluateCompiledLexicalAst(doc, node.right);
    if (!right.matched) return { matched: false, lexicalRaw: 0 };
    return { matched: true, lexicalRaw: left.lexicalRaw + right.lexicalRaw };
  }

  const left = evaluateCompiledLexicalAst(doc, node.left);
  const right = evaluateCompiledLexicalAst(doc, node.right);
  if (!left.matched && !right.matched) {
    return { matched: false, lexicalRaw: 0 };
  }
  if (left.matched && right.matched) {
    return { matched: true, lexicalRaw: left.lexicalRaw + right.lexicalRaw };
  }
  return left.matched ? left : right;
}

type CompiledCoverDensity = {
  bigrams: string[][];
  trigrams: string[][];
  bigramWeight: number;
  trigramWeight: number;
};

function compileCoverDensity(
  orderedTerms: string[],
  rankingValues: RankingValues,
): CompiledCoverDensity | null {
  const terms = orderedTerms.filter(Boolean);
  if (terms.length < 2) return null;

  const bigrams: string[][] = [];
  for (let index = 0; index < terms.length - 1; index += 1) {
    bigrams.push([terms[index]!, terms[index + 1]!]);
  }
  const trigrams: string[][] = [];
  for (let index = 0; index < terms.length - 2; index += 1) {
    trigrams.push([terms[index]!, terms[index + 1]!, terms[index + 2]!]);
  }
  return {
    bigrams,
    trigrams,
    bigramWeight: rankingValues.cover_bigram,
    trigramWeight: rankingValues.cover_trigram,
  };
}

function computeCoverDensityCompiled<T>(doc: SearchDoc<T>, compiled: CompiledCoverDensity): number {
  let density = 0;
  const { bigrams, trigrams, bigramWeight, trigramWeight } = compiled;

  for (let index = 0; index < bigrams.length; index += 1) {
    const slop = phraseSlop(doc.tokens, bigrams[index]!, false, doc.tokenFreq);
    if (slop === null || slop > 2) continue;
    density += bigramWeight / (1 + slop);
  }

  for (let index = 0; index < trigrams.length; index += 1) {
    const slop = phraseSlop(doc.tokens, trigrams[index]!, false, doc.tokenFreq);
    if (slop === null || slop > 3) continue;
    density += trigramWeight / (1 + slop);
  }

  return density;
}

function getDocDedupSignature<T>(doc: SearchDoc<T>): string {
  if (doc.dedupSignature !== null) {
    return doc.dedupSignature;
  }
  const author = doc.authorId || doc.authorScreenName || '';
  const rawText = doc.text;
  const normalizedText = rawText
    ? (MULTI_OR_NONSPACE_WS_PATTERN.test(rawText)
        ? rawText.replace(WHITESPACE_RUN_PATTERN, ' ').trim()
        : rawText.trim()
      ).toLowerCase()
    : '';
  const signature = `${author}::${normalizedText}`;
  doc.dedupSignature = signature;
  return signature;
}

function getDocDedupBucketHash<T>(doc: SearchDoc<T>): number {
  if (doc.dedupBucketHash !== -1) {
    return doc.dedupBucketHash;
  }
  let h = 2166136261;
  const author = doc.authorId || doc.authorScreenName || '';
  for (let i = 0; i < author.length; i += 1) {
    h ^= author.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= 31;
  h = Math.imul(h, 16777619);

  const tokens = doc.tokens;
  const len = tokens.length;
  h ^= len;
  h = Math.imul(h, 16777619);
  for (let t = 0; t < len; t += 1) {
    const token = tokens[t]!;
    for (let i = 0; i < token.length; i += 1) {
      h ^= token.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    h ^= 31;
    h = Math.imul(h, 16777619);
  }
  const smi = h & 0x3fffffff;
  doc.dedupBucketHash = smi;
  return smi;
}

function compareScoredMatches<T>(left: ScoredMatch<T>, right: ScoredMatch<T>): number {
  if (right.score !== left.score) return right.score - left.score;
  if (right.exactPrimaryQuotedPhraseTerms !== left.exactPrimaryQuotedPhraseTerms) {
    return right.exactPrimaryQuotedPhraseTerms - left.exactPrimaryQuotedPhraseTerms;
  }
  if (right.exactPrimaryPhraseTerms !== left.exactPrimaryPhraseTerms) {
    return right.exactPrimaryPhraseTerms - left.exactPrimaryPhraseTerms;
  }
  if (right.exactQuotedPhraseTerms !== left.exactQuotedPhraseTerms) {
    return right.exactQuotedPhraseTerms - left.exactQuotedPhraseTerms;
  }
  if (right.exactPhraseTerms !== left.exactPhraseTerms) {
    return right.exactPhraseTerms - left.exactPhraseTerms;
  }
  if (right.weightedLexical !== left.weightedLexical) {
    return right.weightedLexical - left.weightedLexical;
  }
  if (right.weightedDensity !== left.weightedDensity) {
    return right.weightedDensity - left.weightedDensity;
  }
  if (right.doc.createdAtMs !== left.doc.createdAtMs) {
    return right.doc.createdAtMs - left.doc.createdAtMs;
  }
  const rightId = right.doc.id;
  const leftId = left.doc.id;
  if (rightId === leftId) return 0;
  if (right.doc.isAsciiDigitId && left.doc.isAsciiDigitId) {
    return rightId < leftId ? -1 : 1;
  }
  return rightId.localeCompare(leftId);
}

function selectTopKScoredMatches<T>(items: ScoredMatch<T>[], k: number): ScoredMatch<T>[] {
  if (k >= items.length) {
    items.sort(compareScoredMatches);
    return items;
  }
  if (k <= 0) return [];

  let left = 0;
  let right = items.length - 1;
  const target = k - 1;

  while (left < right) {
    // Median-of-3 pivot selection
    const mid = (left + right) >>> 1;
    if (compareScoredMatches(items[mid]!, items[left]!) < 0) {
      const tmp = items[left]!;
      items[left] = items[mid]!;
      items[mid] = tmp;
    }
    if (compareScoredMatches(items[right]!, items[left]!) < 0) {
      const tmp = items[left]!;
      items[left] = items[right]!;
      items[right] = tmp;
    }
    if (compareScoredMatches(items[right]!, items[mid]!) < 0) {
      const tmp = items[mid]!;
      items[mid] = items[right]!;
      items[right] = tmp;
    }
    const pivot = items[mid]!;

    // 3-way Dutch National Flag partition handles equal-score ties in linear time.
    let lt = left;
    let i = left;
    let gt = right;
    while (i <= gt) {
      const cmp = compareScoredMatches(items[i]!, pivot);
      if (cmp < 0) {
        const tmp = items[lt]!;
        items[lt] = items[i]!;
        items[i] = tmp;
        lt += 1;
        i += 1;
      } else if (cmp > 0) {
        const tmp = items[i]!;
        items[i] = items[gt]!;
        items[gt] = tmp;
        gt -= 1;
      } else {
        i += 1;
      }
    }

    if (target < lt) {
      right = lt - 1;
    } else if (target > gt) {
      left = gt + 1;
    } else {
      break;
    }
  }

  const top = items.slice(0, k);
  top.sort(compareScoredMatches);
  return top;
}

function applyBookmarkFolderFilter<T>(records: T[], folderIds: string[]): T[] {
  if (!folderIds.length) return records;
  const wanted = new Set(folderIds.map((value) => String(value || '').trim()).filter(Boolean));
  if (!wanted.size) return records;

  return records.filter((record) => {
    const row = (record || {}) as Record<string, unknown>;
    const folderId = String(row.__bookmark_folder_id || '').trim();
    return folderId ? wanted.has(folderId) : false;
  });
}

export function prepareAdvancedTableSearchCorpus<T>(
  records: T[],
): PreparedAdvancedTableSearchCorpus<T> {
  const docs = new Array<SearchDoc<T>>(records.length);
  for (let i = 0; i < records.length; i += 1) {
    docs[i] = getCachedSearchDoc(records[i]!);
  }
  const { rankingContext, indexes } = buildSearchCorpusData(docs);
  return {
    records,
    docs,
    rankingContext,
    indexes,
  };
}

type CompiledOpenEndedConcept = {
  index: number;
  exact: string;
  compoundVariants: string[];
  stemVariants: string[];
  synonymVariants: string[];
  prefixVariants: string[];
  fuzzyVariants: string[];
  conceptDocs: number[];
  idf: number;
};

type CompiledOpenEndedPlan = {
  concepts: CompiledOpenEndedConcept[];
  tokenToConceptIdx: Map<string, number>;
  docThreadTokens: Array<readonly string[] | null>;
  didYouMean: SearchDidYouMean[];
};

const OPEN_ENDED_COMPOUND_WEIGHT = 0.85;
const OPEN_ENDED_STEM_WEIGHT = 0.72;
const OPEN_ENDED_SYNONYM_WEIGHT = 0.45;
const OPEN_ENDED_PREFIX_WEIGHT = 0.72;
const OPEN_ENDED_META_PREFIX_WEIGHT = 0.22;
const OPEN_ENDED_FUZZY_WEIGHT = 0.5;
const OPEN_ENDED_MAX_STEM_VARIANTS = 24;
const OPEN_ENDED_TYPO_MIN_TERM_LENGTH = 5;
const OPEN_ENDED_TYPO_MAX_EXISTING_DF = 4;
const OPEN_ENDED_PREFIX_TRIGGER_MAX_DF = 15;
const BM25F_BODY_WEIGHT = 1.35;
const BM25F_META_WEIGHT = 0.75;
const BM25F_THREAD_WEIGHT = 0.42;
const BM25F_QUOTED_WEIGHT = 0.35;
const BM25F_AUTHOR_HANDLE_BOOST = 1.65;
const BM25F_AUTHOR_NAME_BOOST = 1.15;
const BM25F_MIN_DOC_LENGTH = 12;
const PROXIMITY_MAX_SCAN_TOKENS = 400;
const RECENCY_CACHE_HALF_LIFE_DAYS = 14;
const RECENCY_POST_HALF_LIFE_DAYS = 90;
const PRF_TOP_K_DOCS = 8;
const PRF_MAX_EXPANSION_TERMS = 3;
const PRF_MAX_EXTRA_CANDIDATES = 180;
const PRF_MIN_CORPUS_SIZE = 50;

function compileOpenEndedPlan<T>(
  prepared: PreparedAdvancedTableSearchCorpus<T>,
  parsed: ParsedSearchQuery,
): CompiledOpenEndedPlan | null {
  if (!parsed.isOpenEndedFreeText || !parsed.positiveTerms.length) {
    return null;
  }

  const tokenDocs = prepared.indexes.tokenDocs;
  const stemToTokens = getStemToTokens(prepared.indexes);
  const { threadTokenDocs, docThreadTokens } = getThreadContext(prepared.docs, prepared.indexes);
  const docCount = Math.max(1, prepared.rankingContext.docCount);

  // Query-side compound joins (e.g. "b-tree" -> "btree", "flash attention" -> "flashattention").
  const joinedCompoundsByTerm = new Map<string, string[]>();
  const orderedTerms = parsed.orderedTerms;
  for (let i = 0; i < orderedTerms.length - 1; i += 1) {
    const left = orderedTerms[i]!;
    const right = orderedTerms[i + 1]!;
    if (!left || !right) continue;
    const joined = left + right;
    if (joined.length < 4 || joined.length > 36) continue;
    if (tokenDocs.has(joined)) {
      let lb = joinedCompoundsByTerm.get(left);
      if (!lb) {
        lb = [joined];
        joinedCompoundsByTerm.set(left, lb);
      } else if (!lb.includes(joined)) {
        lb.push(joined);
      }
      let rb = joinedCompoundsByTerm.get(right);
      if (!rb) {
        rb = [joined];
        joinedCompoundsByTerm.set(right, rb);
      } else if (!rb.includes(joined)) {
        rb.push(joined);
      }
    }
  }

  // Identify terminal token prefix/fuzzy flags from the parsed lexical tokens.
  const terminalPrefixTerms = new Set<string>();
  const terminalFuzzyTerms = new Set<string>();
  for (let i = 0; i < parsed.positiveLexicalTokens.length; i += 1) {
    const tok = parsed.positiveLexicalTokens[i]!;
    if (tok.kind !== 'term' || tok.field || tok.quoted) continue;
    const normalized = tok.value;
    if (tok.prefix) terminalPrefixTerms.add(normalized);
    if (tok.fuzzy) terminalFuzzyTerms.add(normalized);
  }

  const concepts: CompiledOpenEndedConcept[] = [];
  const tokenToConceptIdx = new Map<string, number>();
  const didYouMean: SearchDidYouMean[] = [];

  for (let i = 0; i < parsed.positiveTerms.length; i += 1) {
    const term = parsed.positiveTerms[i]!;
    if (!term) continue;

    const conceptIdx = concepts.length;
    const seenVariants = new Set<string>([term]);
    const postingGroups: Array<readonly number[]> = [];

    const exactDocs = tokenDocs.get(term);
    let exactAndStemDf = 0;
    if (exactDocs && exactDocs.length) {
      postingGroups.push(exactDocs);
      exactAndStemDf += exactDocs.length;
    }
    const exactThreadDocs = threadTokenDocs.get(term);
    if (exactThreadDocs && exactThreadDocs.length) {
      postingGroups.push(exactThreadDocs);
    }

    const compoundVariants: string[] = [];
    const joinedList = joinedCompoundsByTerm.get(term);
    if (joinedList) {
      for (let j = 0; j < joinedList.length; j += 1) {
        const joined = joinedList[j]!;
        if (seenVariants.has(joined)) continue;
        seenVariants.add(joined);
        const docs = tokenDocs.get(joined);
        if (!docs || !docs.length) continue;
        compoundVariants.push(joined);
        postingGroups.push(docs);
        exactAndStemDf += docs.length;
      }
    }

    const stemVariants: string[] = [];
    if (term.length >= 4) {
      const stem = stemToken(term);
      const bucket = stemToTokens.get(stem);
      if (bucket && bucket.length) {
        if (bucket.length <= OPEN_ENDED_MAX_STEM_VARIANTS + 1) {
          for (let j = 0; j < bucket.length; j += 1) {
            const candidate = bucket[j]!;
            if (seenVariants.has(candidate)) continue;
            seenVariants.add(candidate);
            const docs = tokenDocs.get(candidate);
            if (!docs || !docs.length) continue;
            stemVariants.push(candidate);
            postingGroups.push(docs);
            exactAndStemDf += docs.length;
            const tDocs = threadTokenDocs.get(candidate);
            if (tDocs && tDocs.length) postingGroups.push(tDocs);
          }
        } else {
          const ranked = bucket
            .filter((candidate) => !seenVariants.has(candidate))
            .map((candidate) => ({
              candidate,
              docs: tokenDocs.get(candidate) || EMPTY_DOC_INDICES,
            }))
            .filter((entry) => entry.docs.length > 0)
            .sort((a, b) => b.docs.length - a.docs.length)
            .slice(0, OPEN_ENDED_MAX_STEM_VARIANTS);
          for (let j = 0; j < ranked.length; j += 1) {
            const entry = ranked[j]!;
            seenVariants.add(entry.candidate);
            stemVariants.push(entry.candidate);
            postingGroups.push(entry.docs);
            exactAndStemDf += entry.docs.length;
            const tDocs = threadTokenDocs.get(entry.candidate);
            if (tDocs && tDocs.length) postingGroups.push(tDocs);
          }
        }
      }
    }

    const synonymVariants: string[] = [];
    const curatedSynonyms = getCuratedSynonyms(term);
    for (let j = 0; j < curatedSynonyms.length; j += 1) {
      const syn = curatedSynonyms[j]!;
      if (seenVariants.has(syn)) continue;
      const synDocs = tokenDocs.get(syn);
      if (!synDocs || !synDocs.length) continue;
      seenVariants.add(syn);
      synonymVariants.push(syn);
      postingGroups.push(synDocs);
    }

    const prefixVariants: string[] = [];
    const shouldExpandPrefix =
      terminalPrefixTerms.has(term) &&
      term.length >= SEARCH_PREFIX_MIN_TERM_LENGTH &&
      exactAndStemDf <= OPEN_ENDED_PREFIX_TRIGGER_MAX_DF;
    if (shouldExpandPrefix) {
      const vocabulary = getTokenVocabulary(prepared.indexes);
      const expanded = getPrefixExpandedTerms(vocabulary, term, SEARCH_PREFIX_MAX_EXPANSIONS);
      for (let j = 0; j < expanded.length; j += 1) {
        const candidate = expanded[j]!;
        if (seenVariants.has(candidate)) continue;
        seenVariants.add(candidate);
        const docs = tokenDocs.get(candidate);
        if (!docs || !docs.length) continue;
        prefixVariants.push(candidate);
        postingGroups.push(docs);
      }
    }

    const fuzzyVariants: string[] = [];
    const shouldRescueTypo =
      (term.length >= OPEN_ENDED_TYPO_MIN_TERM_LENGTH &&
        exactAndStemDf <= (term.length >= 6 ? OPEN_ENDED_TYPO_MAX_EXISTING_DF : 0)) ||
      (terminalFuzzyTerms.has(term) &&
        term.length >= SEARCH_FUZZY_MIN_TERM_LENGTH &&
        exactAndStemDf === 0);
    if (shouldRescueTypo) {
      // Prefix-agnostic 3-gram typo rescue (catches first-char swaps & edit distance 2)
      const expanded = getTrigramFuzzyExpandedTerms(prepared.indexes, docCount, term, 10);
      if (expanded.length > 0 && exactAndStemDf === 0) {
        didYouMean.push({ from: term, to: expanded[0]! });
      }
      for (let j = 0; j < expanded.length; j += 1) {
        const candidate = expanded[j]!;
        if (seenVariants.has(candidate)) continue;
        seenVariants.add(candidate);
        const docs = tokenDocs.get(candidate);
        if (!docs || !docs.length) continue;
        fuzzyVariants.push(candidate);
        postingGroups.push(docs);

        // Also pull stem family of the rescued spelling (e.g. transfromer -> transformer + transformers).
        if (candidate.length >= 4) {
          const rescuedStem = stemToken(candidate);
          const rescuedBucket = stemToTokens.get(rescuedStem);
          if (rescuedBucket) {
            for (let k = 0; k < rescuedBucket.length && fuzzyVariants.length < 24; k += 1) {
              const sib = rescuedBucket[k]!;
              if (seenVariants.has(sib)) continue;
              seenVariants.add(sib);
              const sibDocs = tokenDocs.get(sib);
              if (!sibDocs || !sibDocs.length) continue;
              fuzzyVariants.push(sib);
              postingGroups.push(sibDocs);
            }
          }
        }
      }
    }

    const conceptDocs = unionSortedArrays(postingGroups, prepared.docs.length);
    const df = conceptDocs.length;
    const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));

    if (!tokenToConceptIdx.has(term)) tokenToConceptIdx.set(term, conceptIdx);
    for (let j = 0; j < compoundVariants.length; j += 1) {
      const v = compoundVariants[j]!;
      if (!tokenToConceptIdx.has(v)) tokenToConceptIdx.set(v, conceptIdx);
    }
    for (let j = 0; j < stemVariants.length; j += 1) {
      const v = stemVariants[j]!;
      if (!tokenToConceptIdx.has(v)) tokenToConceptIdx.set(v, conceptIdx);
    }
    for (let j = 0; j < synonymVariants.length; j += 1) {
      const v = synonymVariants[j]!;
      if (!tokenToConceptIdx.has(v)) tokenToConceptIdx.set(v, conceptIdx);
    }
    for (let j = 0; j < prefixVariants.length; j += 1) {
      const v = prefixVariants[j]!;
      if (!tokenToConceptIdx.has(v)) tokenToConceptIdx.set(v, conceptIdx);
    }
    for (let j = 0; j < fuzzyVariants.length; j += 1) {
      const v = fuzzyVariants[j]!;
      if (!tokenToConceptIdx.has(v)) tokenToConceptIdx.set(v, conceptIdx);
    }

    concepts.push({
      index: conceptIdx,
      exact: term,
      compoundVariants,
      stemVariants,
      synonymVariants,
      prefixVariants,
      fuzzyVariants,
      conceptDocs,
      idf,
    });
  }

  return concepts.length ? { concepts, tokenToConceptIdx, docThreadTokens, didYouMean } : null;
}

function buildOpenEndedCandidateIndices<T>(
  prepared: PreparedAdvancedTableSearchCorpus<T>,
  parsed: ParsedSearchQuery,
  scopedFolderIds: Set<string>,
  plan: CompiledOpenEndedPlan,
): number[] | null {
  let baseCandidates: number[] | null = null;

  if (scopedFolderIds.size) {
    const folderGroups: Array<readonly number[]> = [];
    for (const folderId of scopedFolderIds) {
      const list = compactEntryToArray(
        prepared.indexes.exactFilterDocs.get(buildExactFilterKey('bookmark_folder', folderId)),
      );
      if (list.length) folderGroups.push(list);
    }
    const folderCandidates = unionSortedArrays(folderGroups, prepared.docs.length);
    if (!folderCandidates.length) return EMPTY_DOC_INDICES;
    baseCandidates = folderCandidates;
  }

  for (let i = 0; i < parsed.filters.length; i += 1) {
    const filter = parsed.filters[i]!;
    const indexed = getIndexedFilterCandidates(prepared, filter);
    if (indexed === null) continue;

    if (filter.negated) {
      if (baseCandidates !== null && indexed.length) {
        baseCandidates = subtractSortedArrays(baseCandidates, indexed);
        if (!baseCandidates.length) return EMPTY_DOC_INDICES;
      }
      continue;
    }

    if (!indexed.length) return EMPTY_DOC_INDICES;
    baseCandidates = intersectNullableSorted(baseCandidates, indexed);
    if (!baseCandidates.length) return EMPTY_DOC_INDICES;
  }

  const concepts = plan.concepts;
  if (concepts.length === 1) {
    const singleDocs = concepts[0]!.conceptDocs;
    if (!singleDocs.length) return EMPTY_DOC_INDICES;
    return intersectNullableSorted(baseCandidates, singleDocs);
  }

  // Multi-concept open-ended candidate coordination:
  // Count how many distinct query concepts hit each document in O(sum of posting lengths).
  const docCount = prepared.docs.length;
  const counts = new Uint8Array(docCount);
  let totalPostings = 0;
  let nonEmptyConcepts = 0;
  for (let c = 0; c < concepts.length; c += 1) {
    const list = concepts[c]!.conceptDocs;
    if (list.length) {
      nonEmptyConcepts += 1;
      totalPostings += list.length;
    }
  }
  if (nonEmptyConcepts === 0) return EMPTY_DOC_INDICES;

  const touched: number[] | null = totalPostings < docCount / 4 ? [] : null;
  for (let c = 0; c < concepts.length; c += 1) {
    const list = concepts[c]!.conceptDocs;
    for (let i = 0; i < list.length; i += 1) {
      const docIdx = list[i]!;
      const prev = counts[docIdx]!;
      if (prev === 0 && touched !== null) {
        touched.push(docIdx);
      }
      if (prev < 255) {
        counts[docIdx] = prev + 1;
      }
    }
  }

  // If scoped by folder/filter, filter directly over baseCandidates so threshold counts are exact within scope!
  let atLeast2 = 0;
  let atLeast3 = 0;
  if (baseCandidates !== null) {
    for (let i = 0; i < baseCandidates.length; i += 1) {
      const cnt = counts[baseCandidates[i]!]!;
      if (cnt >= 2) {
        atLeast2 += 1;
        if (cnt >= 3) atLeast3 += 1;
      }
    }
    let minRequired = 1;
    if (concepts.length >= 4 && atLeast3 >= 100 && atLeast2 > 2000) {
      minRequired = 3;
    } else if (atLeast2 >= 10) {
      minRequired = 2;
    }
    const out: number[] = [];
    for (let i = 0; i < baseCandidates.length; i += 1) {
      const docIdx = baseCandidates[i]!;
      if (counts[docIdx]! >= minRequired) out.push(docIdx);
    }
    return out;
  }

  if (touched !== null) {
    for (let i = 0; i < touched.length; i += 1) {
      const cnt = counts[touched[i]!]!;
      if (cnt >= 2) {
        atLeast2 += 1;
        if (cnt >= 3) atLeast3 += 1;
      }
    }
    let minRequired = 1;
    if (concepts.length >= 4 && atLeast3 >= 100 && atLeast2 > 2000) {
      minRequired = 3;
    } else if (atLeast2 >= 10) {
      minRequired = 2;
    }
    const out: number[] = [];
    for (let i = 0; i < touched.length; i += 1) {
      const docIdx = touched[i]!;
      if (counts[docIdx]! >= minRequired) out.push(docIdx);
    }
    return out;
  }

  for (let docIdx = 0; docIdx < docCount; docIdx += 1) {
    const cnt = counts[docIdx]!;
    if (cnt >= 2) {
      atLeast2 += 1;
      if (cnt >= 3) atLeast3 += 1;
    }
  }
  let minRequired = 1;
  if (concepts.length >= 4 && atLeast3 >= 100 && atLeast2 > 2000) {
    minRequired = 3;
  } else if (atLeast2 >= 10) {
    minRequired = 2;
  }
  const out: number[] = [];
  for (let docIdx = 0; docIdx < docCount; docIdx += 1) {
    if (counts[docIdx]! >= minRequired) out.push(docIdx);
  }
  return out;
}

/**
 * Compute BOTH unordered minimum-span proximity AND ordered adjacent-concept
 * density in a single linear pass over body tokens (O(min(len, 400))).
 * This handles inflected/stemmed phrases (e.g. "quantized model", "inference speed")
 * as well as out-of-order clusters with zero redundant phraseSlop scans.
 */
function computeOpenEndedProximityAndOrder(
  tokens: string[],
  tokenToConceptIdx: Map<string, number>,
  conceptCount: number,
  targetDistinctConcepts: number,
  orderedConceptBigramKeys: Set<number> | null,
  orderedConceptTrigramKeys: Set<number> | null,
  conceptIdfs: readonly number[],
): { unorderedSpanBonus: number; orderedDensityBonus: number } {
  if (targetDistinctConcepts < 2 || tokens.length < 2) {
    return { unorderedSpanBonus: 0, orderedDensityBonus: 0 };
  }

  const limit = Math.min(tokens.length, PROXIMITY_MAX_SCAN_TOKENS);
  const hitPositions: number[] = [];
  const hitConcepts: number[] = [];

  for (let pos = 0; pos < limit; pos += 1) {
    const conceptIdx = tokenToConceptIdx.get(tokens[pos]!);
    if (conceptIdx !== undefined) {
      hitPositions.push(pos);
      hitConcepts.push(conceptIdx);
    }
  }

  const hitsLen = hitPositions.length;
  if (hitsLen < 2) return { unorderedSpanBonus: 0, orderedDensityBonus: 0 };

  // 1. IDF-weighted ordered concept-level bigram & trigram density (slop <= 2 / <= 3).
  let orderedDensityBonus = 0;
  if (orderedConceptBigramKeys && orderedConceptBigramKeys.size > 0) {
    let bestBigramBonus: Map<number, number> | null = null;
    let bestTrigramBonus: Map<number, number> | null = null;
    for (let i = 0; i < hitsLen - 1; i += 1) {
      const cA = hitConcepts[i]!;
      const posA = hitPositions[i]!;
      const idfA = Math.max(1.0, conceptIdfs[cA] ?? 2.0);
      for (let j = i + 1; j < hitsLen; j += 1) {
        const gap = hitPositions[j]! - posA - 1;
        if (gap > 2) break;
        const cB = hitConcepts[j]!;
        if (cA === cB) continue;
        const pairKey = (cA << 10) | cB;
        if (!orderedConceptBigramKeys.has(pairKey)) continue;
        const idfB = Math.max(1.0, conceptIdfs[cB] ?? 2.0);
        const avgIdf = (idfA + idfB) * 0.5;
        const bonus = (1.6 * avgIdf) / (1 + gap);
        if (bestBigramBonus === null) bestBigramBonus = new Map<number, number>();
        const prev = bestBigramBonus.get(pairKey) || 0;
        if (bonus > prev) bestBigramBonus.set(pairKey, bonus);

        // Concept-level trigram run (e.g. "Claude Code skill")
        if (orderedConceptTrigramKeys && orderedConceptTrigramKeys.size > 0) {
          const posB = hitPositions[j]!;
          for (let k = j + 1; k < hitsLen; k += 1) {
            const gapBC = hitPositions[k]! - posB - 1;
            if (gapBC > 2) break;
            const totalSlop = hitPositions[k]! - posA - 2;
            if (totalSlop > 3) break;
            const cC = hitConcepts[k]!;
            if (cC === cA || cC === cB) continue;
            const triKey = (cA << 16) | (cB << 8) | cC;
            if (!orderedConceptTrigramKeys.has(triKey)) continue;
            const idfC = Math.max(1.0, conceptIdfs[cC] ?? 2.0);
            const triBonus = (3.4 * ((idfA + idfB + idfC) / 3)) / (1 + totalSlop);
            if (bestTrigramBonus === null) bestTrigramBonus = new Map<number, number>();
            const prevTri = bestTrigramBonus.get(triKey) || 0;
            if (triBonus > prevTri) bestTrigramBonus.set(triKey, triBonus);
          }
        }
      }
    }
    if (bestBigramBonus !== null) {
      for (const val of bestBigramBonus.values()) {
        orderedDensityBonus += val;
      }
    }
    if (bestTrigramBonus !== null) {
      for (const val of bestTrigramBonus.values()) {
        orderedDensityBonus += val;
      }
    }
  }

  // 2. Unordered minimum-span window covering available distinct concepts.
  const seen = new Uint8Array(conceptCount);
  let availableDistinct = 0;
  for (let i = 0; i < hitsLen; i += 1) {
    const c = hitConcepts[i]!;
    if (!seen[c]) {
      seen[c] = 1;
      availableDistinct += 1;
    }
  }
  if (availableDistinct < 2) {
    return { unorderedSpanBonus: 0, orderedDensityBonus };
  }

  const target = Math.min(targetDistinctConcepts, availableDistinct);
  const windowCounts = new Int32Array(conceptCount);
  let have = 0;
  let left = 0;
  let bestSpan = Number.POSITIVE_INFINITY;

  for (let right = 0; right < hitsLen; right += 1) {
    const cRight = hitConcepts[right]!;
    if (windowCounts[cRight] === 0) {
      have += 1;
    }
    windowCounts[cRight] = windowCounts[cRight]! + 1;

    while (have === target && left <= right) {
      const span = hitPositions[right]! - hitPositions[left]! + 1;
      if (span < bestSpan) {
        bestSpan = span;
        if (bestSpan === target) {
          return { unorderedSpanBonus: (target - 1) * 4.5, orderedDensityBonus };
        }
      }
      const cLeft = hitConcepts[left]!;
      windowCounts[cLeft] = windowCounts[cLeft]! - 1;
      if (windowCounts[cLeft] === 0) {
        have -= 1;
      }
      left += 1;
    }
  }

  if (!Number.isFinite(bestSpan)) {
    return { unorderedSpanBonus: 0, orderedDensityBonus };
  }
  const extraTokens = Math.max(0, bestSpan - target);
  return {
    unorderedSpanBonus: ((target - 1) * 4.5) / (1 + extraTokens * 0.5),
    orderedDensityBonus,
  };
}

function computeRecencyMultiplier(
  doc: SearchDoc<unknown>,
  nowMs: number,
  recencyWeight: number,
): number {
  if (recencyWeight <= 0) return 1.0;
  const cacheTs = doc.activityAtMs || doc.createdAtMs;
  const cacheAgeDays = cacheTs > 0 ? Math.max(0, (nowMs - cacheTs) / 86_400_000) : 3650;
  const postAgeDays =
    doc.createdAtMs > 0 ? Math.max(0, (nowMs - doc.createdAtMs) / 86_400_000) : 3650;
  const cacheDecay = 1 / (1 + cacheAgeDays / RECENCY_CACHE_HALF_LIFE_DAYS);
  const postDecay = 1 / (1 + postAgeDays / RECENCY_POST_HALF_LIFE_DAYS);
  const recencySignal = 0.75 * cacheDecay + 0.25 * postDecay;
  return 1 + recencyWeight * recencySignal;
}

const QUOTE_REVISIT_HALF_LIFE_DAYS = 14;

/**
 * When a user bookmarks a quote-tweet whose quoted original tweet was already bookmarked,
 * the original tweet's `__quote_revisit_at_ms` is bumped. Bias original tweets—especially
 * those carrying media (photos/video)—to the front of search results while the revisit is fresh.
 */
function computeQuoteRevisitMediaMultiplier(doc: SearchDoc<unknown>, nowMs: number): number {
  if (doc.quoteRevisitAtMs <= 0) return 1.0;
  const ageDays = Math.max(0, (nowMs - doc.quoteRevisitAtMs) / 86_400_000);
  const decay = 1 / (1 + ageDays / QUOTE_REVISIT_HALF_LIFE_DAYS);
  const boost = doc.hasMedia ? 0.24 : 0.08;
  return 1 + boost * decay;
}

function computeIntentMultiplier(doc: SearchDoc<unknown>, intentPriorWeight: number): number {
  if (intentPriorWeight <= 0) return 1.0;
  if (doc.bookmarkFolderId) return 1 + intentPriorWeight;
  if (doc.bookmarked) return 1 + intentPriorWeight * 0.72;
  if (doc.favorited) return 1 + intentPriorWeight * 0.43;
  return 1.0;
}

function computeAuthorAffinityMultiplier(
  doc: SearchDoc<unknown>,
  indexes: SearchCorpusIndexes,
): number {
  const byId = doc.authorId ? indexes.authorAffinityById.get(doc.authorId) : undefined;
  if (byId !== undefined && byId > 0) return 1 + byId;
  const byHandle = doc.authorScreenName
    ? indexes.authorAffinityByHandle.get(doc.authorScreenName)
    : undefined;
  if (byHandle !== undefined && byHandle > 0) return 1 + byHandle;
  return 1.0;
}

/**
 * Pseudo-Relevance Feedback (RM3 local co-occurrence expansion) for sparse
 * open-ended queries. Extracts top co-occurring corpus terms from the highest-scoring
 * Pass-1 hits to boost coherent results and pull missed vocabulary-mismatched tweets.
 */
function applySparsePseudoRelevanceFeedback<T>(
  prepared: PreparedAdvancedTableSearchCorpus<T>,
  plan: CompiledOpenEndedPlan,
  dedupedMatches: ScoredMatch<T>[],
  compiledFilters: CompiledSearchFilter[],
  scopedFolderIds: Set<string>,
  nowMs: number,
  rankingValues: RankingValues,
): void {
  const docs = prepared.docs;
  const docCount = docs.length;
  if (docCount < PRF_MIN_CORPUS_SIZE || dedupedMatches.length < 2) return;

  // Pick top-K Pass-1 matches without sorting the whole array.
  const topKCount = Math.min(PRF_TOP_K_DOCS, dedupedMatches.length);
  const topK = selectTopKScoredMatches(dedupedMatches.slice(), topKCount);
  const topScore = topK[0]?.score || 0;
  if (topScore <= 0) return;

  const tokenDocs = prepared.indexes.tokenDocs;
  const maxPrfDf = Math.max(12, Math.floor(docCount * 0.06));
  const termDocHits = new Map<string, number>();
  const termWeightSum = new Map<string, number>();

  for (let i = 0; i < topK.length; i += 1) {
    const match = topK[i]!;
    if (match.score <= topScore * 0.15) continue;
    const normDocWeight = match.score / topScore;
    const dl = Math.max(BM25F_MIN_DOC_LENGTH, match.doc.tokens.length);
    for (const [tok, tf] of match.doc.primaryTokenFreq) {
      if (tf <= 0) continue;
      if (tok.length < 4 || tok.length > 28) continue;
      if (SEARCH_FREE_TEXT_STOP_TERMS.has(tok)) continue;
      if (plan.tokenToConceptIdx.has(tok)) continue;
      if (tok === 'https' || tok === 'http' || tok === 'twitter') continue;
      const df = tokenDocs.get(tok)?.length || 0;
      if (df < 3 || df > maxPrfDf) continue;
      termDocHits.set(tok, (termDocHits.get(tok) || 0) + 1);
      termWeightSum.set(tok, (termWeightSum.get(tok) || 0) + normDocWeight * (tf / dl));
    }
  }

  const rankedExpansion: Array<{ term: string; score: number; idf: number }> = [];
  for (const [term, hits] of termDocHits) {
    if (hits < 2) continue;
    const df = tokenDocs.get(term)?.length || 0;
    const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
    const rm3Score = (termWeightSum.get(term) || 0) * idf;
    rankedExpansion.push({ term, score: rm3Score, idf });
  }
  if (!rankedExpansion.length) return;

  rankedExpansion.sort((a, b) => b.score - a.score);
  const expansionTerms = rankedExpansion.slice(0, PRF_MAX_EXPANSION_TERMS);

  // 1. Gently boost Pass-1 matches that cohere with the discovered local vocabulary.
  const existingDocIndices = new Set<number>();
  for (let i = 0; i < dedupedMatches.length; i += 1) {
    const match = dedupedMatches[i]!;
    existingDocIndices.add(match.docIndex);
    let prfHits = 0;
    for (let e = 0; e < expansionTerms.length; e += 1) {
      const tf = match.doc.primaryTokenFreq.get(expansionTerms[e]!.term);
      if (tf !== undefined && tf > 0) prfHits += 1;
    }
    if (prfHits > 0) {
      match.score *= 1 + Math.min(0.14, prfHits * 0.055);
    }
  }

  // 2. Surface up to PRF_MAX_EXTRA_CANDIDATES new tweets matching >= 2 expansion terms
  //    (so vocabulary-mismatched tweets in the same topical cluster still get recalled).
  if (expansionTerms.length < 2) return;
  const candidateHitCounts = new Map<number, number>();
  for (let e = 0; e < expansionTerms.length; e += 1) {
    const list = tokenDocs.get(expansionTerms[e]!.term);
    if (!list) continue;
    const cap = Math.min(list.length, 600);
    for (let i = 0; i < cap; i += 1) {
      const idx = list[i]!;
      if (existingDocIndices.has(idx)) continue;
      candidateHitCounts.set(idx, (candidateHitCounts.get(idx) || 0) + 1);
    }
  }

  const hasFolderScope = scopedFolderIds.size > 0;
  const filterCount = compiledFilters.length;
  const avgDocLength = Math.max(BM25F_MIN_DOC_LENGTH, prepared.rankingContext.avgDocLength);
  const k1BOverAvg = 0.9 / avgDocLength;
  let added = 0;

  for (const [docIndex, hits] of candidateHitCounts) {
    if (hits < 2) continue;
    if (added >= PRF_MAX_EXTRA_CANDIDATES) break;
    const doc = docs[docIndex];
    if (!doc) continue;
    if (hasFolderScope && (!doc.bookmarkFolderId || !scopedFolderIds.has(doc.bookmarkFolderId))) {
      continue;
    }
    if (filterCount > 0) {
      let ok = true;
      for (let f = 0; f < filterCount; f += 1) {
        if (!evaluateCompiledFilter(doc, compiledFilters[f]!)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
    }

    const dl = Math.max(BM25F_MIN_DOC_LENGTH, doc.tokens.length);
    const lengthNorm = 0.3 + k1BOverAvg * dl;
    let prfBm25 = 0;
    for (let e = 0; e < expansionTerms.length; e += 1) {
      const exp = expansionTerms[e]!;
      const tf = doc.primaryTokenFreq.get(exp.term);
      if (tf !== undefined && tf > 0) {
        prfBm25 += (exp.idf * tf * 2.2) / (tf + lengthNorm);
      }
    }
    if (prfBm25 <= 0) continue;

    // Cap PRF-only recall below direct top-1 matches so direct hits always lead.
    const prfScore =
      Math.min(topScore * 0.42, prfBm25 * 0.28) *
      computeRecencyMultiplier(doc, nowMs, rankingValues.recency) *
      computeQuoteRevisitMediaMultiplier(doc, nowMs) *
      computeIntentMultiplier(doc, rankingValues.intent_prior) *
      computeAuthorAffinityMultiplier(doc, prepared.indexes);

    dedupedMatches.push({
      doc,
      docIndex,
      score: prfScore,
      weightedBm25: prfBm25 * 0.28,
      weightedLexical: 0,
      weightedDensity: 0,
      exactPhraseTerms: 0,
      exactQuotedPhraseTerms: 0,
      exactPrimaryPhraseTerms: 0,
      exactPrimaryQuotedPhraseTerms: 0,
    });
    added += 1;
  }
}

export function runAdvancedTableSearchPrepared<T>(
  prepared: PreparedAdvancedTableSearchCorpus<T>,
  query: string,
  options: AdvancedTableSearchOptions = {},
): AdvancedTableSearchResult<T> {
  const normalizedQuery = String(query || '').trim();
  const scopedFolderIds = new Set(
    (options.bookmarkFolderIds || []).map((value) => String(value || '').trim()).filter(Boolean),
  );
  const hasFolderScope = scopedFolderIds.size > 0;

  if (!normalizedQuery) {
    if (!hasFolderScope) {
      const allIndices = new Array<number>(prepared.records.length);
      for (let i = 0; i < prepared.records.length; i += 1) allIndices[i] = i;
      return {
        records: prepared.records,
        matchedIndices: allIndices,
        highlightTerms: [],
        totalMatches: prepared.records.length,
        warnings: [],
        warningObjects: [],
        parsed: {
          query: '',
          lexicalExpression: '',
          filterBooleanSemantics: 'global_and',
        },
      };
    }

    const folderGroups: Array<readonly number[]> = [];
    for (const folderId of scopedFolderIds) {
      const list = compactEntryToArray(
        prepared.indexes.exactFilterDocs.get(buildExactFilterKey('bookmark_folder', folderId)),
      );
      if (list.length) folderGroups.push(list);
    }
    const matchedIndices = unionSortedArrays(folderGroups, prepared.docs.length);
    const records = new Array<T>(matchedIndices.length);
    for (let i = 0; i < matchedIndices.length; i += 1) {
      records[i] = prepared.docs[matchedIndices[i]!]!.raw;
    }

    return {
      records,
      matchedIndices,
      highlightTerms: [],
      totalMatches: records.length,
      warnings: [],
      warningObjects: [],
      parsed: {
        query: '',
        lexicalExpression: '',
        filterBooleanSemantics: 'global_and',
      },
    };
  }

  const rankingValues = resolveRankingFromStorage();
  const parsed = getCachedParsedSearchQuery(normalizedQuery);
  const warningObjects = [...parsed.warnings, ...buildFilterWarnings(parsed.filters)];
  const openEndedPlan = compileOpenEndedPlan(prepared, parsed);
  const candidateIndices = openEndedPlan
    ? buildOpenEndedCandidateIndices(prepared, parsed, scopedFolderIds, openEndedPlan)
    : buildIndexedCandidateIndices(prepared, parsed, scopedFolderIds);

  if (candidateIndices !== null && candidateIndices.length === 0) {
    return {
      records: [],
      matchedIndices: [],
      highlightTerms: parsed.highlightTerms,
      totalMatches: 0,
      warnings: warningObjects.map((item) => item.message),
      warningObjects,
      parsed: {
        query: parsed.query,
        lexicalExpression: parsed.lexicalExpression,
        filterBooleanSemantics: parsed.filterBooleanSemantics,
      },
    };
  }

  const now = Date.now();
  const compiledFilters = compileSearchFilters(parsed.filters);
  const compiledAst =
    !openEndedPlan && parsed.lexicalAst
      ? compileLexicalAst(parsed.lexicalAst, rankingValues)
      : null;
  const compiledBm25Terms = openEndedPlan
    ? []
    : compileBm25Terms(parsed.positiveTerms, prepared.rankingContext);
  const compiledCover = openEndedPlan
    ? null
    : compileCoverDensity(parsed.orderedTerms, rankingValues);
  const compiledPositivePhrases: CompiledLexicalToken[] = [];
  if (!openEndedPlan) {
    for (let i = 0; i < parsed.positiveLexicalTokens.length; i += 1) {
      const token = parsed.positiveLexicalTokens[i]!;
      if (token.kind === 'phrase') {
        compiledPositivePhrases.push(compileLexicalToken(token, rankingValues));
      }
    }
  }
  const hasPositivePhrases = compiledPositivePhrases.length > 0;

  let openTotalIdf = 0;
  let orderedConceptBigramKeys: Set<number> | null = null;
  let orderedConceptTrigramKeys: Set<number> | null = null;
  const openConceptIdfs: number[] = [];
  if (openEndedPlan) {
    for (let c = 0; c < openEndedPlan.concepts.length; c += 1) {
      const idf = Math.max(0.5, openEndedPlan.concepts[c]!.idf);
      openTotalIdf += idf;
      openConceptIdfs.push(idf);
    }
    if (parsed.orderedTerms.length >= 2) {
      orderedConceptBigramKeys = new Set<number>();
      for (let i = 0; i < parsed.orderedTerms.length - 1; i += 1) {
        const cA = openEndedPlan.tokenToConceptIdx.get(parsed.orderedTerms[i]!);
        const cB = openEndedPlan.tokenToConceptIdx.get(parsed.orderedTerms[i + 1]!);
        if (cA !== undefined && cB !== undefined && cA !== cB) {
          orderedConceptBigramKeys.add((cA << 10) | cB);
        }
      }
    }
    if (parsed.orderedTerms.length >= 3) {
      orderedConceptTrigramKeys = new Set<number>();
      for (let i = 0; i < parsed.orderedTerms.length - 2; i += 1) {
        const cA = openEndedPlan.tokenToConceptIdx.get(parsed.orderedTerms[i]!);
        const cB = openEndedPlan.tokenToConceptIdx.get(parsed.orderedTerms[i + 1]!);
        const cC = openEndedPlan.tokenToConceptIdx.get(parsed.orderedTerms[i + 2]!);
        if (
          cA !== undefined &&
          cB !== undefined &&
          cC !== undefined &&
          cA !== cB &&
          cB !== cC &&
          cA !== cC
        ) {
          orderedConceptTrigramKeys.add((cA << 16) | (cB << 8) | cC);
        }
      }
    }
  }
  const openFullRunTerms =
    openEndedPlan && parsed.orderedTerms.length >= 2 ? parsed.orderedTerms : null;

  const avgDocLength = Math.max(BM25F_MIN_DOC_LENGTH, prepared.rankingContext.avgDocLength);
  const k1Plus1 = 2.2; // k1 + 1 where k1 = 1.2
  // Sublinear BM25F length normalization (b = 0.45 + log tail above 2*avgDocLength)
  // prevents 10-word passive replies from getting a 5-10x unfair advantage over long essays/threads.
  const bm25B = 0.45;
  const k1OneMinusB = 1.2 * (1 - bm25B);
  const k1BOverAvg = (1.2 * bm25B) / avgDocLength;
  const doubleAvgLen = avgDocLength * 2;
  const authorFieldLengthNorm = 1.2; // b_author = 0: author handle match is independent of essay length!
  const bm25Weight = rankingValues.bm25;
  const lexicalWeight = rankingValues.lexical;
  const densityWeight = rankingValues.cover_density;
  const recencyWeight = rankingValues.recency;
  const intentPriorWeight = rankingValues.intent_prior;
  const proximityWeight = rankingValues.proximity_span;
  const termMatchBase = rankingValues.term_match;
  const hasBm25Terms = compiledBm25Terms.length > 0;
  const filterCount = compiledFilters.length;
  const docs = prepared.docs;
  const useCandidateIndices = candidateIndices !== null && candidateIndices.length < docs.length;
  const iterLen = useCandidateIndices ? candidateIndices.length : docs.length;
  const openConcepts = openEndedPlan ? openEndedPlan.concepts : null;
  const openConceptCount = openConcepts ? openConcepts.length : 0;

  const dedupedMatches: ScoredMatch<T>[] = [];
  const dedupBuckets = new Map<number, number | Map<string, number>>();
  const docThreadTokens = openEndedPlan ? openEndedPlan.docThreadTokens : null;
  let fullConceptMatchCount = 0;

  for (let iter = 0; iter < iterLen; iter += 1) {
    const docIndex = useCandidateIndices ? candidateIndices[iter]! : iter;
    const doc = docs[docIndex];
    if (!doc) continue;

    if (hasFolderScope && (!doc.bookmarkFolderId || !scopedFolderIds.has(doc.bookmarkFolderId))) {
      continue;
    }

    if (filterCount > 0) {
      let filtersOk = true;
      for (let f = 0; f < filterCount; f += 1) {
        if (!evaluateCompiledFilter(doc, compiledFilters[f]!)) {
          filtersOk = false;
          break;
        }
      }
      if (!filtersOk) continue;
    }

    const rawDl =
      doc.tokens.length > BM25F_MIN_DOC_LENGTH ? doc.tokens.length : BM25F_MIN_DOC_LENGTH;
    const dl = rawDl <= doubleAvgLen ? rawDl : doubleAvgLen + Math.log1p(rawDl - doubleAvgLen) * 18;
    const lengthNorm = k1OneMinusB + k1BOverAvg * dl;
    const primaryTokenFreq = doc.primaryTokenFreq;
    const quotedTokenFreq = doc.quotedTokenFreq;
    const hasQuoted = doc.quotedTokens.length > 0;

    let lexicalMatched = !parsed.hasPositiveLexical;
    let lexicalRaw = 0;
    let bm25Raw = 0;
    let coordFactor = 1.0;
    let proximitySpanRaw = 0;
    let coverDensityRaw = 0;
    let exactPhraseTerms = 0;
    let exactQuotedPhraseTerms = 0;
    let exactPrimaryPhraseTerms = 0;
    let exactPrimaryQuotedPhraseTerms = 0;

    if (openConcepts !== null) {
      let matchedConceptCount = 0;
      let matchedBodyConceptCount = 0;
      let matchedExactPrimaryCount = 0;
      let matchedAuthorIdentity = false;
      let idfCoverageSum = 0;
      let fallbackLexicalRaw = 0;

      const threadTokensForDoc = docThreadTokens ? docThreadTokens[docIndex] : null;
      for (let c = 0; c < openConceptCount; c += 1) {
        const concept = openConcepts[c]!;
        const exact = concept.exact;

        let effectiveTf = 0;
        let matchQuality = 0;
        let matchedInBody = false;
        let matchedExactPrimary = false;

        // 1. Exact term match across body, author identity, metadata, thread root, and quoted tweet
        let authorTf = 0;
        const exactPrimaryVal = primaryTokenFreq.get(exact);
        if (exactPrimaryVal !== undefined && exactPrimaryVal > 0) {
          effectiveTf += exactPrimaryVal * BM25F_BODY_WEIGHT;
          matchQuality = 1.0;
          matchedInBody = true;
          matchedExactPrimary = true;
        }
        if (doc.authorScreenName === exact) {
          authorTf = BM25F_AUTHOR_HANDLE_BOOST * 1.45;
          if (matchQuality < 1.0) matchQuality = 1.0;
          matchedExactPrimary = true;
          matchedAuthorIdentity = true;
        } else if (doc.authorNameTokens.length > 0 && doc.authorNameTokens.includes(exact)) {
          authorTf = BM25F_AUTHOR_NAME_BOOST * 1.25;
          if (matchQuality < 1.0) matchQuality = 1.0;
          matchedExactPrimary = true;
          matchedAuthorIdentity = true;
        } else if (exactPrimaryVal === 0) {
          effectiveTf += BM25F_META_WEIGHT;
          if (matchQuality < 0.9) matchQuality = 0.9;
          matchedExactPrimary = true;
        }
        if (threadTokensForDoc && threadTokensForDoc.includes(exact)) {
          effectiveTf += BM25F_THREAD_WEIGHT;
          if (matchQuality < 0.65) matchQuality = 0.65;
        }
        if (hasQuoted) {
          const exactQuotedTf = quotedTokenFreq.get(exact) || 0;
          if (exactQuotedTf > 0) {
            effectiveTf += exactQuotedTf * BM25F_QUOTED_WEIGHT;
            if (matchQuality < 0.55) matchQuality = 0.55;
          }
        }

        // 1b. Query-side compound joins (e.g. "b-tree" -> "btree", "flash attention" -> "flashattention")
        const compounds = concept.compoundVariants;
        for (let cp = 0; cp < compounds.length; cp += 1) {
          const variant = compounds[cp]!;
          const vPrimaryVal = primaryTokenFreq.get(variant);
          if (vPrimaryVal !== undefined) {
            if (vPrimaryVal > 0) {
              effectiveTf += vPrimaryVal * BM25F_BODY_WEIGHT * OPEN_ENDED_COMPOUND_WEIGHT;
              if (matchQuality < 0.92) matchQuality = 0.92;
              matchedInBody = true;
            } else {
              effectiveTf += BM25F_META_WEIGHT * OPEN_ENDED_COMPOUND_WEIGHT;
              if (matchQuality < 0.82) matchQuality = 0.82;
            }
          }
        }

        // 2. Stem variants (weighted below exact match)
        const stems = concept.stemVariants;
        for (let s = 0; s < stems.length; s += 1) {
          const variant = stems[s]!;
          const vPrimaryVal = primaryTokenFreq.get(variant);
          if (vPrimaryVal !== undefined) {
            if (vPrimaryVal > 0) {
              effectiveTf += vPrimaryVal * BM25F_BODY_WEIGHT * OPEN_ENDED_STEM_WEIGHT;
              if (matchQuality < 0.88) matchQuality = 0.88;
              matchedInBody = true;
            } else {
              effectiveTf += BM25F_META_WEIGHT * OPEN_ENDED_STEM_WEIGHT;
              if (matchQuality < 0.78) matchQuality = 0.78;
            }
          }
          if (threadTokensForDoc && threadTokensForDoc.includes(variant)) {
            effectiveTf += BM25F_THREAD_WEIGHT * OPEN_ENDED_STEM_WEIGHT;
            if (matchQuality < 0.52) matchQuality = 0.52;
          }
          if (hasQuoted) {
            const vQuotedTf = quotedTokenFreq.get(variant) || 0;
            if (vQuotedTf > 0) {
              effectiveTf += vQuotedTf * BM25F_QUOTED_WEIGHT * OPEN_ENDED_STEM_WEIGHT;
              if (matchQuality < 0.48) matchQuality = 0.48;
            }
          }
        }

        // 2b. Curated tech synonyms/aliases (conservative 0.45x weight so exact/stem always win)
        const synonyms = concept.synonymVariants;
        for (let sy = 0; sy < synonyms.length; sy += 1) {
          const variant = synonyms[sy]!;
          const vPrimaryVal = primaryTokenFreq.get(variant);
          if (vPrimaryVal !== undefined) {
            if (vPrimaryVal > 0) {
              effectiveTf += vPrimaryVal * BM25F_BODY_WEIGHT * OPEN_ENDED_SYNONYM_WEIGHT;
              if (matchQuality < 0.68) matchQuality = 0.68;
              matchedInBody = true;
            } else {
              effectiveTf += BM25F_META_WEIGHT * OPEN_ENDED_SYNONYM_WEIGHT;
              if (matchQuality < 0.58) matchQuality = 0.58;
            }
          }
          if (hasQuoted) {
            const vQuotedTf = quotedTokenFreq.get(variant) || 0;
            if (vQuotedTf > 0) {
              effectiveTf += vQuotedTf * BM25F_QUOTED_WEIGHT * OPEN_ENDED_SYNONYM_WEIGHT;
              if (matchQuality < 0.36) matchQuality = 0.36;
            }
          }
        }

        // 3. Terminal prefix variants (handle/metadata-only prefix matches heavily dampened
        //    so searching "ghostty" doesn't rank unrelated handle "@ghosttyped" ahead of real hits)
        const prefixes = concept.prefixVariants;
        for (let p = 0; p < prefixes.length; p += 1) {
          const variant = prefixes[p]!;
          const vPrimaryVal = primaryTokenFreq.get(variant);
          if (vPrimaryVal !== undefined) {
            if (vPrimaryVal > 0) {
              effectiveTf += vPrimaryVal * BM25F_BODY_WEIGHT * OPEN_ENDED_PREFIX_WEIGHT;
              if (matchQuality < 0.85) matchQuality = 0.85;
              matchedInBody = true;
            } else {
              effectiveTf += BM25F_META_WEIGHT * OPEN_ENDED_META_PREFIX_WEIGHT;
              if (matchQuality < 0.42) matchQuality = 0.42;
            }
          }
          if (hasQuoted) {
            const vQuotedTf = quotedTokenFreq.get(variant) || 0;
            if (vQuotedTf > 0) {
              effectiveTf += vQuotedTf * BM25F_QUOTED_WEIGHT * OPEN_ENDED_PREFIX_WEIGHT;
              if (matchQuality < 0.45) matchQuality = 0.45;
            }
          }
        }

        // 4. Typo-rescued fuzzy variants
        const fuzzies = concept.fuzzyVariants;
        for (let z = 0; z < fuzzies.length; z += 1) {
          const variant = fuzzies[z]!;
          const vPrimaryVal = primaryTokenFreq.get(variant);
          if (vPrimaryVal !== undefined) {
            if (vPrimaryVal > 0) {
              effectiveTf += vPrimaryVal * BM25F_BODY_WEIGHT * OPEN_ENDED_FUZZY_WEIGHT;
              if (matchQuality < 0.72) matchQuality = 0.72;
              matchedInBody = true;
            } else {
              effectiveTf += BM25F_META_WEIGHT * OPEN_ENDED_FUZZY_WEIGHT;
              if (matchQuality < 0.62) matchQuality = 0.62;
            }
          }
          if (hasQuoted) {
            const vQuotedTf = quotedTokenFreq.get(variant) || 0;
            if (vQuotedTf > 0) {
              effectiveTf += vQuotedTf * BM25F_QUOTED_WEIGHT * OPEN_ENDED_FUZZY_WEIGHT;
              if (matchQuality < 0.38) matchQuality = 0.38;
            }
          }
        }

        if (effectiveTf > 0 || authorTf > 0) {
          matchedConceptCount += 1;
          if (matchedInBody) matchedBodyConceptCount += 1;
          if (matchedExactPrimary) matchedExactPrimaryCount += 1;
          const conceptWeight = Math.max(0.5, concept.idf);
          idfCoverageSum += conceptWeight * matchQuality;
          if (effectiveTf > 0) {
            bm25Raw += (concept.idf * effectiveTf * k1Plus1) / (effectiveTf + lengthNorm);
          }
          if (authorTf > 0) {
            // Author identity uses b_author = 0 so long essays by an author aren't penalized vs short replies.
            bm25Raw += (concept.idf * authorTf * k1Plus1) / (authorTf + authorFieldLengthNorm);
          }
          fallbackLexicalRaw += termMatchBase * matchQuality;
        }
      }

      if (matchedConceptCount === 0) continue;
      lexicalMatched = true;
      lexicalRaw = fallbackLexicalRaw;

      // Author+topic synergy: when a free-text query names an author ("mitchellh terminal")
      // and matches additional body topic concepts, tweets authored BY that person should
      // outrank random replies mentioning them.
      if (matchedAuthorIdentity && matchedBodyConceptCount >= 1 && matchedConceptCount >= 2) {
        lexicalRaw += 6.5;
      }

      // Exact full-run phrase bonus when all exact query terms appear in primary text.
      if (openFullRunTerms !== null && matchedExactPrimaryCount >= openConceptCount) {
        const fullSlop = phraseSlop(
          doc.primaryTokens,
          openFullRunTerms,
          false,
          doc.primaryTokenFreq,
        );
        if (fullSlop !== null && fullSlop <= 3) {
          if (fullSlop === 0) {
            lexicalRaw += rankingValues.phrase_match * 4.0;
            exactPhraseTerms = openFullRunTerms.length;
            exactPrimaryPhraseTerms = openFullRunTerms.length;
          } else {
            lexicalRaw += (rankingValues.phrase_match * 1.5) / (1 + fullSlop);
          }
        }
      }

      if (openConceptCount >= 2 && openTotalIdf > 0) {
        const idfCoverage = Math.min(1, idfCoverageSum / openTotalIdf);
        coordFactor = 0.18 + 0.82 * Math.pow(idfCoverage, 2.1);
        if (matchedConceptCount === openConceptCount) {
          coordFactor *= 1.25;
          fullConceptMatchCount += 1;
        }
      }

      if (matchedBodyConceptCount >= 2 && openEndedPlan) {
        const prox = computeOpenEndedProximityAndOrder(
          doc.bodyTokens,
          openEndedPlan.tokenToConceptIdx,
          openConceptCount,
          matchedBodyConceptCount,
          orderedConceptBigramKeys,
          orderedConceptTrigramKeys,
          openConceptIdfs,
        );
        proximitySpanRaw = prox.unorderedSpanBonus;
        coverDensityRaw = prox.orderedDensityBonus;
      }
    } else {
      if (compiledAst !== null) {
        const lexical = evaluateCompiledLexicalAst(doc, compiledAst);
        lexicalMatched = lexical.matched;
        lexicalRaw = lexical.lexicalRaw;
      }
      if (!lexicalMatched) continue;

      if (hasBm25Terms) {
        for (let t = 0; t < compiledBm25Terms.length; t += 1) {
          const entry = compiledBm25Terms[t]!;
          const term = entry.term;
          let effectiveTf = 0;
          const pVal = primaryTokenFreq.get(term);
          if (pVal !== undefined) {
            effectiveTf += pVal > 0 ? pVal * BM25F_BODY_WEIGHT : BM25F_META_WEIGHT;
          }
          if (doc.authorScreenName === term) {
            effectiveTf += BM25F_AUTHOR_HANDLE_BOOST;
          }
          if (hasQuoted) {
            const qTf = quotedTokenFreq.get(term) || 0;
            if (qTf > 0) {
              effectiveTf += qTf * BM25F_QUOTED_WEIGHT;
            }
          }
          if (effectiveTf > 0) {
            bm25Raw += (entry.idf * effectiveTf * k1Plus1) / (effectiveTf + lengthNorm);
          }
        }
      }

      coverDensityRaw =
        compiledCover !== null ? computeCoverDensityCompiled(doc, compiledCover) : 0;

      if (hasPositivePhrases) {
        const phraseTieBreak = computeExactPhraseTieBreakCompiled(doc, compiledPositivePhrases);
        exactPhraseTerms = phraseTieBreak.exactPhraseTerms;
        exactQuotedPhraseTerms = phraseTieBreak.exactQuotedPhraseTerms;
        exactPrimaryPhraseTerms = phraseTieBreak.exactPrimaryPhraseTerms;
        exactPrimaryQuotedPhraseTerms = phraseTieBreak.exactPrimaryQuotedPhraseTerms;
      }
    }

    const weightedBm25 = bm25Raw * bm25Weight;
    const weightedLexical = lexicalRaw * lexicalWeight;
    const weightedDensity = coverDensityRaw * densityWeight;
    const weightedProximity = proximitySpanRaw * proximityWeight;

    let finalScore = 0;
    if (parsed.hasPositiveLexical) {
      const baseRelevance =
        (weightedBm25 + weightedLexical + weightedDensity + weightedProximity) * coordFactor;
      const recencyMultiplier = computeRecencyMultiplier(doc, now, recencyWeight);
      const quoteRevisitMultiplier = computeQuoteRevisitMediaMultiplier(doc, now);
      const intentMultiplier = computeIntentMultiplier(doc, intentPriorWeight);
      const authorAffinityMultiplier = computeAuthorAffinityMultiplier(doc, prepared.indexes);
      // Graduated passive-reply dampening: 72%+ of Twitter archives are passive replies;
      // keep strong direct reply matches competitive while stopping drive-by replies from
      // crowding out original root tweets and saved bookmarks.
      let substanceFactor = 1.0;
      if (doc.isReply && !doc.bookmarked && !doc.favorited) {
        if (doc.bodyTokens.length <= 10 && !doc.hasMedia && !doc.hasLinks) {
          substanceFactor = 0.65;
        } else {
          substanceFactor = 0.8;
        }
      }
      finalScore =
        baseRelevance *
        recencyMultiplier *
        quoteRevisitMultiplier *
        intentMultiplier *
        authorAffinityMultiplier *
        substanceFactor;
    }

    const entry: ScoredMatch<T> = {
      doc,
      docIndex,
      score: finalScore,
      weightedBm25,
      weightedLexical,
      weightedDensity,
      exactPhraseTerms,
      exactQuotedPhraseTerms,
      exactPrimaryPhraseTerms,
      exactPrimaryQuotedPhraseTerms,
    };

    if (!doc.authorId && !doc.authorScreenName && !doc.text) {
      dedupedMatches.push(entry);
      continue;
    }

    const bucketHash = getDocDedupBucketHash(doc);
    const existing = dedupBuckets.get(bucketHash);
    if (existing === undefined) {
      dedupBuckets.set(bucketHash, dedupedMatches.length);
      dedupedMatches.push(entry);
      continue;
    }

    const candidateSig = getDocDedupSignature(doc);
    if (candidateSig === '::') {
      dedupedMatches.push(entry);
      continue;
    }

    if (typeof existing === 'number') {
      const existingEntry = dedupedMatches[existing]!;
      const existingSig = getDocDedupSignature(existingEntry.doc);
      if (existingSig === candidateSig) {
        if (compareScoredMatches(entry, existingEntry) < 0) {
          dedupedMatches[existing] = entry;
        }
      } else {
        const bucketMap = new Map<string, number>();
        bucketMap.set(existingSig, existing);
        bucketMap.set(candidateSig, dedupedMatches.length);
        dedupBuckets.set(bucketHash, bucketMap);
        dedupedMatches.push(entry);
      }
      continue;
    }

    const matchedSlot = existing.get(candidateSig);
    if (matchedSlot !== undefined) {
      if (compareScoredMatches(entry, dedupedMatches[matchedSlot]!) < 0) {
        dedupedMatches[matchedSlot] = entry;
      }
    } else {
      existing.set(candidateSig, dedupedMatches.length);
      dedupedMatches.push(entry);
    }
  }

  if (
    openEndedPlan !== null &&
    openConceptCount >= 2 &&
    fullConceptMatchCount < 5 &&
    dedupedMatches.length >= 2 &&
    prepared.docs.length >= PRF_MIN_CORPUS_SIZE
  ) {
    applySparsePseudoRelevanceFeedback(
      prepared,
      openEndedPlan,
      dedupedMatches,
      compiledFilters,
      scopedFolderIds,
      now,
      rankingValues,
    );
  }

  // Thread-crowding + near-duplicate copypasta diversity pass on open-ended queries:
  // keep the #1 tweet per conversation/copypasta at 1.0x and gently dampen 2nd/3rd+
  // tweets from the same thread or containing >= 80% of an already-ranked tweet's body tokens.
  if (
    openEndedPlan !== null &&
    dedupedMatches.length > 3 &&
    !parsed.filters.some((f) => f.name === 'conversation_id')
  ) {
    const diversifyCount = Math.min(dedupedMatches.length, 40);
    const topWindow = selectTopKScoredMatches(dedupedMatches.slice(), diversifyCount);
    const convSeen = new Map<string, number>();
    const acceptedBodySets: Set<string>[] = [];

    for (let i = 0; i < topWindow.length; i += 1) {
      const match = topWindow[i]!;
      const convId = match.doc.conversationId;
      if (convId) {
        const seenCount = convSeen.get(convId) || 0;
        if (seenCount === 1) {
          match.score *= 0.86;
        } else if (seenCount >= 2) {
          match.score *= 0.74;
        }
        convSeen.set(convId, seenCount + 1);
      }

      // Near-duplicate / pasted quote-rehost collapse (e.g. copy-pasted text with a 4-word reaction prefix)
      const bodyToks = match.doc.bodyTokens;
      if (bodyToks.length >= 10) {
        const tokSet = new Set<string>();
        for (let t = 0; t < bodyToks.length; t += 1) {
          const w = bodyToks[t]!;
          if (w.length >= 3) tokSet.add(w);
        }
        if (tokSet.size >= 8) {
          let isNearDup = false;
          for (let a = 0; a < acceptedBodySets.length; a += 1) {
            const prevSet = acceptedBodySets[a]!;
            const smaller = tokSet.size <= prevSet.size ? tokSet : prevSet;
            const larger = tokSet.size <= prevSet.size ? prevSet : tokSet;
            let overlap = 0;
            for (const w of smaller) {
              if (larger.has(w)) overlap += 1;
            }
            const containment = overlap / smaller.size;
            const jaccard = overlap / (tokSet.size + prevSet.size - overlap);
            if (containment >= 0.82 || jaccard >= 0.7) {
              isNearDup = true;
              break;
            }
          }
          if (isNearDup) {
            match.score *= 0.58;
          } else if (acceptedBodySets.length < 15) {
            acceptedBodySets.push(tokSet);
          }
        }
      }
    }
  }

  const resultLimit = Number(options.limit || 0);
  const effectiveLimit =
    Number.isFinite(resultLimit) && resultLimit > 0 ? Math.max(1, Math.floor(resultLimit)) : 0;
  const resultMatches =
    effectiveLimit > 0 && effectiveLimit < dedupedMatches.length
      ? selectTopKScoredMatches(dedupedMatches, effectiveLimit)
      : (dedupedMatches.sort(compareScoredMatches), dedupedMatches);

  const resultRecords = new Array<T>(resultMatches.length);
  const resultIndices = new Array<number>(resultMatches.length);
  const resultMatchReasons: SearchMatchReason[][] = new Array<SearchMatchReason[]>(
    resultMatches.length,
  );
  const reasonProbeCap = Math.min(resultMatches.length, 100);
  for (let i = 0; i < resultMatches.length; i += 1) {
    const entry = resultMatches[i]!;
    resultRecords[i] = entry.doc.raw;
    resultIndices[i] = entry.docIndex;
    if (i < reasonProbeCap && parsed.hasPositiveLexical) {
      resultMatchReasons[i] = computeMatchReasonsForDoc(
        entry.doc,
        entry.docIndex,
        openEndedPlan,
        parsed.positiveTerms,
      );
    } else {
      resultMatchReasons[i] = [];
    }
  }

  return {
    records: resultRecords,
    matchedIndices: resultIndices,
    matchReasons: resultMatchReasons,
    didYouMean: openEndedPlan?.didYouMean.length ? openEndedPlan.didYouMean : undefined,
    highlightTerms: parsed.highlightTerms,
    totalMatches: dedupedMatches.length,
    warnings: warningObjects.map((item) => item.message),
    warningObjects,
    parsed: {
      query: parsed.query,
      lexicalExpression: parsed.lexicalExpression,
      filterBooleanSemantics: parsed.filterBooleanSemantics,
    },
  };
}

function computeMatchReasonsForDoc<T>(
  doc: SearchDoc<T>,
  docIndex: number,
  openEndedPlan: CompiledOpenEndedPlan | null,
  positiveTerms: string[],
): SearchMatchReason[] {
  const reasons = new Set<SearchMatchReason>();
  const rawObj = (doc.raw || {}) as Record<string, unknown>;
  const cardTokens = doc.hasCardText ? new Set(tokenizeText(extractTweetCardText(rawObj))) : null;
  const altTokens = doc.hasAltText ? new Set(tokenizeText(extractTweetMediaAltText(rawObj))) : null;
  const threadTokens = openEndedPlan?.docThreadTokens[docIndex] || null;

  const inspectToken = (tok: string, isSecondaryVariant: 'stem' | 'typo' | 'synonym' | null) => {
    if (doc.authorScreenName === tok || doc.authorNameTokens.includes(tok)) {
      reasons.add('author');
    }
    const pVal = doc.primaryTokenFreq.get(tok);
    if (pVal !== undefined && pVal > 0) {
      if (altTokens?.has(tok)) reasons.add('alt_text');
      if (cardTokens?.has(tok)) reasons.add('card');
      // Only mark 'body' if not exclusively from card/alt (or always mark body if text contains it)
      if (!altTokens?.has(tok) && !cardTokens?.has(tok)) {
        reasons.add('body');
      }
      if (isSecondaryVariant) reasons.add(isSecondaryVariant);
    } else if (pVal === 0) {
      if (doc.bookmarkFolderName && doc.bookmarkFolderName.includes(tok)) {
        reasons.add('folder');
      }
    }
    if (doc.quotedTokens.length > 0 && doc.quotedTokenFreq.has(tok)) {
      reasons.add('quote');
      if (isSecondaryVariant) reasons.add(isSecondaryVariant);
    }
    if (threadTokens && threadTokens.includes(tok)) {
      reasons.add('thread');
    }
  };

  if (openEndedPlan) {
    for (let c = 0; c < openEndedPlan.concepts.length; c += 1) {
      const concept = openEndedPlan.concepts[c]!;
      inspectToken(concept.exact, null);
      for (let i = 0; i < concept.compoundVariants.length; i += 1) {
        inspectToken(concept.compoundVariants[i]!, null);
      }
      for (let i = 0; i < concept.stemVariants.length; i += 1) {
        inspectToken(concept.stemVariants[i]!, 'stem');
      }
      for (let i = 0; i < concept.synonymVariants.length; i += 1) {
        inspectToken(concept.synonymVariants[i]!, 'synonym');
      }
      for (let i = 0; i < concept.fuzzyVariants.length; i += 1) {
        inspectToken(concept.fuzzyVariants[i]!, 'typo');
      }
    }
  } else {
    for (let i = 0; i < positiveTerms.length; i += 1) {
      inspectToken(positiveTerms[i]!, null);
    }
  }

  return [...reasons];
}

export function runAdvancedTableSearch<T>(
  records: T[],
  query: string,
  options: AdvancedTableSearchOptions = {},
): AdvancedTableSearchResult<T> {
  const scoped = applyBookmarkFolderFilter(records, options.bookmarkFolderIds || []);
  const normalizedQuery = String(query || '').trim();
  if (!normalizedQuery) {
    return {
      records: scoped,
      highlightTerms: [],
      totalMatches: scoped.length,
      warnings: [],
      warningObjects: [],
      parsed: {
        query: '',
        lexicalExpression: '',
        filterBooleanSemantics: 'global_and',
      },
    };
  }

  return runAdvancedTableSearchPrepared(prepareAdvancedTableSearchCorpus(scoped), normalizedQuery);
}

/**
 * Create an empty prepared search corpus suitable for incremental chunked streaming
 * (`appendPreparedSearchCorpusDocs`) without buffering all raw rows before indexing.
 */
export function createEmptyPreparedSearchCorpus<T>(): PreparedAdvancedTableSearchCorpus<T> {
  const tokenDocs = new Map<string, number[]>();
  return {
    records: [],
    docs: [],
    rankingContext: {
      docCount: 0,
      avgDocLength: 1,
      tokenDocs,
    },
    indexes: {
      tokenDocs,
      exactFilterDocs: new Map<string, number | number[]>(),
      idToDocIndex: new Map<string, number | number[]>(),
      folderNameDocs: new Map<string, number[]>(),
      folderNameEntries: [],
      tokenVocabulary: null,
      stemToTokens: null,
      trigramToTokens: null,
      threadTokenDocs: null,
      docThreadTokens: null,
      authorAffinityById: new Map<string, number>(),
      authorAffinityByHandle: new Map<string, number>(),
    },
  };
}

/**
 * Incrementally append new records into an existing prepared corpus in O(Δ) time
 * instead of rebuilding the entire inverted index from scratch.
 */
export function appendPreparedSearchCorpusDocs<T>(
  prepared: PreparedAdvancedTableSearchCorpus<T>,
  newRecords: T[],
): number {
  if (!newRecords.length) return 0;

  const { indexes, rankingContext } = prepared;
  const {
    tokenDocs,
    exactFilterDocs,
    idToDocIndex,
    folderNameDocs,
    authorAffinityById,
    authorAffinityByHandle,
  } = indexes;

  const prevCount = prepared.docs.length;
  let totalLength = prevCount > 0 ? rankingContext.avgDocLength * prevCount : 0;
  let folderMapDirty = false;
  let newVocabAdded = false;

  for (let i = 0; i < newRecords.length; i += 1) {
    const record = newRecords[i]!;
    const docIndex = prepared.docs.length;
    const doc = getCachedSearchDoc(record);
    prepared.records.push(record);
    prepared.docs.push(doc);
    totalLength += doc.tokens.length;

    for (const token of doc.tokenFreq.keys()) {
      const existing = tokenDocs.get(token);
      if (existing) {
        existing.push(docIndex);
      } else {
        tokenDocs.set(token, [docIndex]);
        newVocabAdded = true;
      }
    }

    pushCompactIndexedValue(idToDocIndex, doc.id, docIndex);
    if (doc.authorScreenName) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('from', doc.authorScreenName),
        docIndex,
      );
    }
    if (doc.authorId) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('author_id', doc.authorId),
        docIndex,
      );
    }
    if (doc.toUser) {
      pushCompactIndexedValue(exactFilterDocs, buildExactFilterKey('to', doc.toUser), docIndex);
    }
    if (doc.toUserId) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('to_id', doc.toUserId),
        docIndex,
      );
    }
    if (doc.inReplyToId) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('in_reply_to_id', doc.inReplyToId),
        docIndex,
      );
    }
    if (doc.conversationId) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('conversation_id', doc.conversationId),
        docIndex,
      );
    }
    if (doc.lang) {
      pushCompactIndexedValue(exactFilterDocs, buildExactFilterKey('lang', doc.lang), docIndex);
    }
    if (doc.routeType) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('route', doc.routeType),
        docIndex,
      );
    }
    if (doc.bookmarkFolderId) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('bookmark_folder', doc.bookmarkFolderId),
        docIndex,
      );
    }
    if (doc.bookmarkFolderName) {
      if (!folderNameDocs.has(doc.bookmarkFolderName)) {
        folderMapDirty = true;
      }
      pushIndexedValue(folderNameDocs, doc.bookmarkFolderName, docIndex);
    }

    for (let j = 0; j < doc.mentions.length; j += 1) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('mention', doc.mentions[j]!),
        docIndex,
      );
    }
    for (let j = 0; j < doc.hashtags.length; j += 1) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('hashtag', doc.hashtags[j]!),
        docIndex,
      );
    }
    for (let j = 0; j < doc.cashtags.length; j += 1) {
      pushCompactIndexedValue(
        exactFilterDocs,
        buildExactFilterKey('cashtag', doc.cashtags[j]!),
        docIndex,
      );
    }

    if (doc.hasMedia) pushCompactIndexedValue(exactFilterDocs, 'is:media', docIndex);
    if (doc.hasImages) pushCompactIndexedValue(exactFilterDocs, 'is:images', docIndex);
    if (doc.hasVideo) pushCompactIndexedValue(exactFilterDocs, 'is:videos', docIndex);
    if (doc.hasLinks) pushCompactIndexedValue(exactFilterDocs, 'is:links', docIndex);
    if (doc.bookmarked) pushCompactIndexedValue(exactFilterDocs, 'is:bookmarked', docIndex);
    if (doc.favorited) pushCompactIndexedValue(exactFilterDocs, 'is:liked', docIndex);
    if (doc.retweeted) pushCompactIndexedValue(exactFilterDocs, 'is:retweeted', docIndex);
    if (doc.isReply) pushCompactIndexedValue(exactFilterDocs, 'is:reply', docIndex);
    if (doc.isRetweet) pushCompactIndexedValue(exactFilterDocs, 'is:retweet', docIndex);
    if (doc.isQuote) pushCompactIndexedValue(exactFilterDocs, 'is:quote', docIndex);
    if (doc.isVerified) pushCompactIndexedValue(exactFilterDocs, 'is:verified', docIndex);
    if (doc.isBlueVerified) pushCompactIndexedValue(exactFilterDocs, 'is:blue_verified', docIndex);

    if (doc.bookmarked || doc.favorited) {
      const delta =
        (doc.bookmarkFolderId ? 0.025 : doc.bookmarked ? 0.02 : 0) + (doc.favorited ? 0.01 : 0);
      if (doc.authorId) {
        authorAffinityById.set(
          doc.authorId,
          Math.min(AUTHOR_AFFINITY_MAX_BOOST, (authorAffinityById.get(doc.authorId) || 0) + delta),
        );
      }
      if (doc.authorScreenName) {
        authorAffinityByHandle.set(
          doc.authorScreenName,
          Math.min(
            AUTHOR_AFFINITY_MAX_BOOST,
            (authorAffinityByHandle.get(doc.authorScreenName) || 0) + delta,
          ),
        );
      }
    }
  }

  rankingContext.docCount = prepared.docs.length;
  rankingContext.avgDocLength = prepared.docs.length ? totalLength / prepared.docs.length : 1;

  if (folderMapDirty) {
    const entries: FolderNameIndexEntry[] = [];
    for (const [name, list] of folderNameDocs) {
      entries.push({ name, docs: list });
    }
    indexes.folderNameEntries = entries;
  }

  // Invalidate lazy derived indexes only when needed so subsequent queries stay consistent.
  if (newVocabAdded) {
    indexes.tokenVocabulary = null;
    indexes.stemToTokens = null;
    indexes.trigramToTokens = null;
  }
  indexes.threadTokenDocs = null;
  indexes.docThreadTokens = null;

  return newRecords.length;
}

/**
 * Return the lazily sorted corpus token vocabulary (shared with autocomplete).
 */
export function getPreparedCorpusVocabulary<T>(
  prepared: PreparedAdvancedTableSearchCorpus<T>,
): readonly string[] {
  return getTokenVocabulary(prepared.indexes);
}

/**
 * Suggest spelling corrections for a misspelled query token using the corpus
 * 3-gram Damerau-Levenshtein index (shared with autocomplete).
 */
export function suggestCorpusTypoCorrections<T>(
  prepared: PreparedAdvancedTableSearchCorpus<T>,
  term: string,
  limit = 5,
): string[] {
  const normalized = normalizeTextToken(term);
  if (!normalized || normalized.length < SEARCH_FUZZY_MIN_TERM_LENGTH) return EMPTY_TOKENS;
  return getTrigramFuzzyExpandedTerms(
    prepared.indexes,
    prepared.rankingContext.docCount,
    normalized,
    limit,
  );
}
