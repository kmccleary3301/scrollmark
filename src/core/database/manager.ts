import Dexie, { IndexableType, KeyPaths, Table } from 'dexie';
import { exportDB, importInto, type ImportOptions } from 'dexie-export-import';
import { canonicalize } from '@/core/durability/contracts';
import { IncrementalSha256 } from '@/core/durability/incremental-sha256';
import {
  enqueueLocalIngestTweets,
  enqueueLocalIngestUsers,
} from '@/core/durability/local-ingest-client';

import {
  ImportedBundle,
  ImportedBundleCollection,
  ImportedBundleImportReport,
  ImportedBundleItem,
  ImportedEntitySnapshot,
  projectImportedSnapshot,
} from '@/core/bundles';
import { Capture, SocialEdge, Tweet, User } from '@/types';
import {
  extractQuotedTweet,
  extractTweetCardText,
  extractTweetCreatedAtMs,
  extractTweetFullText,
  extractTweetMedia,
  extractTweetMediaAltText,
} from '@/utils/api';
import { parseTwitterDateTime } from '@/utils/common';
import { migration_20250609 } from '@/utils/migration';
import { enrichUsersWithRelationshipFields } from '@/utils/social-edges';
import { nowMs, recordPerfMetric } from '@/core/perf/metrics';
import logger from '@/utils/logger';
import { getUnsafeWindow } from '@/utils/unsafe-window';
import {
  extractTwitterArticleMarkdown,
  TWITTER_ARTICLE_MARKDOWN_VERSION,
} from '@/utils/twitter-article-markdown';
import { ExtensionType } from '../extensions/extension';
import { options } from '../options';
import { emitDatabaseMutation } from './mutation';
import type {
  CaptureResultCursor,
  ResultEntityType,
  SearchDocumentResultCursor,
} from './result-source';

// Keep the original database name permanently. Scrollmark is a rebrand, not a data reset:
// deriving this from package.json.name would strand existing captures in the legacy DB.
const DB_NAME = 'twitter-web-exporter';
const DB_VERSION = 10;
const CAPTURE_COUNT_SNAPSHOT_KEY = '__twe_capture_counts_v1';
const CAPTURE_COUNT_SNAPSHOT_V2_KEY = '__twe_capture_counts_v2';
const ACTIVE_DB_NAME_KEY = '__twe_active_db_name_v1';
const CAPTURE_INDEX_REVISION_KEY = '__twe_capture_index_revisions_v1';
const FOLDER_SOURCE_INDEX_REVISION_KEY = '__twe_folder_source_index_revisions_v1';
const CAPTURE_COUNT_EVENT_NAME = 'twe:capture-count-updated-v1';
const ARTICLE_MARKDOWN_BACKFILL_KEY_PREFIX = 'twe_article_markdown_backfill_v1';
const DB_WRITE_CHUNK_SIZE = 500;
const CAPTURE_INDEX_PAGE_SIZE = 256;
const FOLDER_SOURCE_INDEX_PAGE_SIZE = 256;
const CAPTURE_INDEX_BACKGROUND_BUILD_MIN_COUNT = 1000;
const CAPTURE_INDEX_BACKGROUND_BUILD_DELAY_MS = 1500;
const MIN_TIME_INDEX_KEY = 0;
const MAX_TIME_INDEX_KEY = Number.MAX_SAFE_INTEGER;
const MIN_STRING_INDEX_KEY = '';
const MAX_STRING_INDEX_KEY = '\uffff';

const BOOKMARK_CONTEXT_FIELDS = [
  '__bookmark_folder_id',
  '__bookmark_folder_name',
  '__bookmark_folder_name_source',
  '__bookmark_folder_url',
  '__bookmarked_sort_index',
  '__bookmarked_at_ms',
  '__liked_sort_index',
  '__liked_at_ms',
  '__quote_revisit_at_ms',
  '__quote_revisit_ids',
] as const;

const MAX_QUOTE_REVISIT_IDS = 12;

function isDomSnapshotTweet(value: unknown): boolean {
  return isObjectRecord(value) && value.source === 'dom-snapshot';
}

function mergeStringIdList(existing: unknown, incoming: unknown, maxItems: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (val: unknown) => {
    if (!Array.isArray(val)) return;
    for (const item of val) {
      const id = String(item || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  };
  add(existing);
  add(incoming);
  return out.length > maxItems ? out.slice(out.length - maxItems) : out;
}

function extractQuotedTweetId(tweet: Tweet): string | null {
  const quoted = extractQuotedTweet(tweet);
  if (quoted?.rest_id) {
    return String(quoted.rest_id).trim() || null;
  }
  const legacyQuotedId = String(tweet.legacy?.quoted_status_id_str || '').trim();
  if (legacyQuotedId) return legacyQuotedId;
  const obj = tweet as unknown as Record<string, unknown>;
  const qsr = isObjectRecord(obj.quoted_status_result) ? obj.quoted_status_result : null;
  const result = qsr && isObjectRecord(qsr.result) ? qsr.result : null;
  if (result) {
    const inner =
      result.__typename === 'TweetWithVisibilityResults' && isObjectRecord(result.tweet)
        ? result.tweet
        : result;
    const restId = String(inner.rest_id || '').trim();
    if (restId) return restId;
  }
  return null;
}

export interface TweetCaptureMirrorScope {
  extName: string;
  tweetIds?: string[];
}

interface PendingTweetFlush {
  tweetsById: Map<string, Tweet>;
  capturesByExt: Map<string, Set<string>>;
  localIngestSource: string;
  promise: Promise<void>;
}

interface PendingUserFlush {
  usersById: Map<string, User>;
  capturesByExt: Map<string, Set<string>>;
  localIngestSource: string;
  promise: Promise<void>;
}

interface BookmarkFolderNameBackfillOptions {
  candidateTweetIds?: string[];
  candidateLimit?: number;
  recentCaptureScanLimit?: number;
}

interface BookmarkFolderNameBackfillSummary {
  candidates: number;
  inspected: number;
  updated: number;
}

function chunkArray<T>(items: T[], size: number): T[][] {
  if (items.length <= size) {
    return [items];
  }

  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

export interface SearchDocumentRow {
  id: string;
  source_key: string;
  source_kind: 'live' | 'bundle';
  entity_type: 'tweet' | 'user' | 'bundle_item';
  entity_id: string;
  extension_name?: string;
  bundle_id?: string;
  bundle_item_id?: string;
  updated_at_ms: number;
  created_at_ms?: number;
  observed_at_ms?: number;
  primary_text: string;
  quoted_text?: string;
  auxiliary_text?: string;
  author_screen_name?: string;
  author_name?: string;
  author_id?: string;
  folder_id?: string;
  folder_name?: string;
  media_flag?: number;
  route_type?: string;
  lang?: string;
  flags_json?: Record<string, boolean>;
  exact_json?: Record<string, string | string[]>;
  numeric_json?: Record<string, number>;
  raw_ref_table: 'tweets' | 'users' | 'imported_entity_snapshots';
  raw_ref_key: string;
  doc_hash: string;
}

export interface CaptureCursorPage {
  captures: Capture[];
  cursorBefore?: CaptureResultCursor;
  cursorAfter?: CaptureResultCursor;
  hasBefore: boolean;
  hasAfter: boolean;
}

export interface AuthorDirectoryEntry {
  handle: string;
  displayName: string;
  count: number;
  latestActivityMs: number;
  affinity: number;
}

export interface SearchDocumentCursorPage {
  documents: SearchDocumentRow[];
  cursorBefore?: SearchDocumentResultCursor;
  cursorAfter?: SearchDocumentResultCursor;
  hasBefore: boolean;
  hasAfter: boolean;
}

export type BookmarkFolderStatus = 'api-name' | 'id-only' | 'none';

export interface SearchDocumentFolderFacet {
  folderId: string;
  label: string;
  count: number;
  status: BookmarkFolderStatus;
}

export interface SearchDocumentFolderFacetSummary {
  totalDocuments: number;
  statusCounts: Record<BookmarkFolderStatus, number>;
  facets: SearchDocumentFolderFacet[];
}

interface SyntheticSeedBulkRows {
  users?: User[];
  tweets?: Tweet[];
  captures?: Capture[];
  searchDocuments?: SearchDocumentRow[];
}

export interface CaptureIndexPageRow {
  id: string;
  extension: string;
  type: string;
  order: 'newest' | 'oldest';
  source_count: number;
  source_revision: number;
  page_start: number;
  page_size: number;
  data_keys: string[];
  built_at_ms: number;
}

export interface FolderSourceIndexPageRow {
  id: string;
  source_hash: string;
  source_key: string;
  extension_name: string;
  entity_type: ResultEntityType;
  folder_ids_key: string;
  source_count: number;
  source_revision: number;
  page_start: number;
  page_size: number;
  row_ids: string[];
  cursor_after?: SearchDocumentResultCursor;
  built_at_ms: number;
}

function readPath(obj: Record<string, unknown>, path: string): unknown {
  let current: unknown = obj;
  for (const part of path.split('.')) {
    if (!current || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function asSearchText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function entityTypeFromExtensionType(type?: ExtensionType): ResultEntityType | '' {
  if (type === ExtensionType.USER) return 'user';
  if (type === ExtensionType.TWEET) return 'tweet';
  return '';
}

function captureCursorFromRow(row: Capture | undefined): CaptureResultCursor | undefined {
  if (!row) return undefined;
  return {
    createdAt: Number(row.created_at) || 0,
    captureId: row.id,
  };
}

function searchDocumentCursorFromRow(
  row: SearchDocumentRow | undefined,
): SearchDocumentResultCursor | undefined {
  if (!row) return undefined;
  return {
    observedAtMs: Number(row.observed_at_ms || row.created_at_ms || row.updated_at_ms) || 0,
    documentId: row.id,
  };
}

function getBookmarkFolderStatus(row: SearchDocumentRow): BookmarkFolderStatus {
  if (row.folder_id && row.folder_name) return 'api-name';
  if (row.folder_id) return 'id-only';
  return 'none';
}

function simpleHash(value: string): string {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0;
  }
  return Math.abs(hash).toString(36);
}

function uniqText(values: string[]): string {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].join(' ');
}

function hasTweetChangedForStorage(existing: Tweet, merged: Tweet): boolean {
  const exObj = existing as unknown as Record<string, unknown>;
  const nextObj = merged as unknown as Record<string, unknown>;
  if (
    exObj.__bookmark_folder_id !== nextObj.__bookmark_folder_id ||
    exObj.__bookmark_folder_name !== nextObj.__bookmark_folder_name ||
    exObj.__bookmark_folder_name_source !== nextObj.__bookmark_folder_name_source ||
    exObj.__bookmark_folder_url !== nextObj.__bookmark_folder_url ||
    exObj.__bookmarked_sort_index !== nextObj.__bookmarked_sort_index ||
    exObj.__bookmarked_at_ms !== nextObj.__bookmarked_at_ms ||
    exObj.__liked_sort_index !== nextObj.__liked_sort_index ||
    exObj.__liked_at_ms !== nextObj.__liked_at_ms ||
    exObj.__quote_revisit_at_ms !== nextObj.__quote_revisit_at_ms ||
    exObj.__route_type !== nextObj.__route_type ||
    exObj.source !== nextObj.source
  ) {
    return true;
  }
  if (
    Boolean(existing.article) !== Boolean(merged.article) ||
    Boolean(exObj.quoted_status_result) !== Boolean(nextObj.quoted_status_result)
  ) {
    return true;
  }
  if (
    (existing.twe_private_fields?.media_count ?? 0) !==
      (merged.twe_private_fields?.media_count ?? 0) ||
    (existing.twe_private_fields?.article_markdown ?? '') !==
      (merged.twe_private_fields?.article_markdown ?? '')
  ) {
    return true;
  }
  const exLegacy = isObjectRecord(exObj.legacy) ? exObj.legacy : null;
  const nextLegacy = isObjectRecord(nextObj.legacy) ? nextObj.legacy : null;
  if (
    exLegacy?.full_text !== nextLegacy?.full_text ||
    exLegacy?.favorite_count !== nextLegacy?.favorite_count ||
    exLegacy?.retweet_count !== nextLegacy?.retweet_count ||
    exLegacy?.reply_count !== nextLegacy?.reply_count ||
    exLegacy?.bookmark_count !== nextLegacy?.bookmark_count ||
    exLegacy?.favorited !== nextLegacy?.favorited ||
    exLegacy?.retweeted !== nextLegacy?.retweeted ||
    exLegacy?.bookmarked !== nextLegacy?.bookmarked
  ) {
    return true;
  }
  return false;
}

function isSearchDocumentUnchanged(
  existing: SearchDocumentRow | undefined,
  next: SearchDocumentRow,
): boolean {
  if (!existing) return false;
  return (
    existing.doc_hash === next.doc_hash &&
    existing.folder_id === next.folder_id &&
    existing.folder_name === next.folder_name &&
    existing.media_flag === next.media_flag &&
    (existing.numeric_json?.media_count ?? 0) === (next.numeric_json?.media_count ?? 0) &&
    (existing.numeric_json?.bookmarked_at_ms ?? 0) === (next.numeric_json?.bookmarked_at_ms ?? 0) &&
    (existing.numeric_json?.quote_revisit_at_ms ?? 0) ===
      (next.numeric_json?.quote_revisit_at_ms ?? 0) &&
    existing.author_screen_name === next.author_screen_name &&
    existing.author_name === next.author_name &&
    existing.lang === next.lang
  );
}

function mergeTweetMetadata(existing: unknown, incoming: Tweet): Tweet {
  if (!existing || typeof existing !== 'object') {
    return incoming;
  }

  const existingObj = existing as unknown as Record<string, unknown>;
  const existingTweet = existing as Tweet;
  const incomingObj = incoming as unknown as Record<string, unknown>;

  // Never allow a low-fidelity DOM snapshot to clobber an API-captured tweet's rich
  // payload (videos/media, engagement metrics, views, verified user, quoted tweet, cards).
  const keepExistingBase = !isDomSnapshotTweet(existingObj) && isDomSnapshotTweet(incomingObj);
  const merged: Record<string, unknown> = keepExistingBase
    ? { ...existingObj }
    : { ...incomingObj };

  if (keepExistingBase) {
    const exLegacy = isObjectRecord(existingObj.legacy) ? existingObj.legacy : null;
    const inLegacy = isObjectRecord(incomingObj.legacy) ? incomingObj.legacy : null;
    if (exLegacy && inLegacy) {
      merged.legacy = {
        ...exLegacy,
        ...(inLegacy.bookmarked === true ? { bookmarked: true } : {}),
        ...(inLegacy.favorited === true ? { favorited: true } : {}),
      };
    }
  } else {
    // Preserve rich fields when a sparser API response arrives for an already-rich tweet.
    if (!incoming.quoted_status_result && existingTweet.quoted_status_result) {
      merged.quoted_status_result = existingTweet.quoted_status_result;
    }
    if (!incoming.note_tweet && existingTweet.note_tweet) {
      merged.note_tweet = existingTweet.note_tweet;
    }
    if (!incoming.card && existingTweet.card) {
      merged.card = existingTweet.card;
    }
    if (!incoming.unified_card && existingTweet.unified_card) {
      merged.unified_card = existingTweet.unified_card;
    }
    const existingMedia = extractTweetMedia(existingTweet);
    const incomingMedia = extractTweetMedia(incoming);
    if (existingMedia.length > 0 && incomingMedia.length === 0) {
      const exLegacy = isObjectRecord(existingObj.legacy) ? existingObj.legacy : null;
      const inLegacy = isObjectRecord(incomingObj.legacy) ? incomingObj.legacy : null;
      if (exLegacy && inLegacy) {
        merged.legacy = {
          ...inLegacy,
          ...(exLegacy.extended_entities ? { extended_entities: exLegacy.extended_entities } : {}),
          entities: {
            ...(isObjectRecord(inLegacy.entities) ? inLegacy.entities : {}),
            ...(isObjectRecord(exLegacy.entities) && exLegacy.entities.media
              ? { media: exLegacy.entities.media }
              : {}),
          },
        };
      }
    }
  }

  const existingPriv: Record<string, unknown> = isObjectRecord(existingObj.twe_private_fields)
    ? existingObj.twe_private_fields
    : {};
  const incomingPriv: Record<string, unknown> = isObjectRecord(incoming.twe_private_fields)
    ? incoming.twe_private_fields
    : {};
  const mergedPriv: Record<string, unknown> = keepExistingBase
    ? {
        ...existingPriv,
        updated_at: Math.max(
          Number(existingPriv.updated_at || 0) || 0,
          Number(incomingPriv.updated_at || 0) || 0,
        ),
      }
    : {
        ...existingPriv,
        ...incomingPriv,
      };
  if (
    typeof existingPriv.first_cached_at === 'number' &&
    Number.isFinite(existingPriv.first_cached_at) &&
    existingPriv.first_cached_at > 0
  ) {
    mergedPriv.first_cached_at = existingPriv.first_cached_at;
  } else if (
    typeof existingPriv.updated_at === 'number' &&
    Number.isFinite(existingPriv.updated_at) &&
    existingPriv.updated_at > 0
  ) {
    mergedPriv.first_cached_at = existingPriv.updated_at;
  }
  const mergedMediaCount = extractTweetMedia(merged as unknown as Tweet).length;
  if (mergedMediaCount > 0) {
    mergedPriv.media_count = mergedMediaCount;
  }
  merged.twe_private_fields = mergedPriv;

  if (existingTweet.article) {
    const incomingHasArticle = !!incoming.article;
    if (
      keepExistingBase ||
      !incomingHasArticle ||
      extractTweetFullText(existingTweet).length > extractTweetFullText(incoming).length
    ) {
      merged.article = existingTweet.article;
      if (existingTweet.twe_private_fields?.article_markdown) {
        (merged.twe_private_fields as Record<string, unknown>).article_markdown =
          existingTweet.twe_private_fields.article_markdown;
        (merged.twe_private_fields as Record<string, unknown>).article_markdown_version =
          existingTweet.twe_private_fields.article_markdown_version;
      }
    }
  }

  for (const field of BOOKMARK_CONTEXT_FIELDS) {
    const existingValue = existingObj[field];
    const incomingValue = incomingObj[field];

    if (
      field === '__bookmarked_at_ms' ||
      field === '__liked_at_ms' ||
      field === '__quote_revisit_at_ms'
    ) {
      const maxTs = Math.max(Number(existingValue || 0) || 0, Number(incomingValue || 0) || 0);
      if (maxTs > 0) {
        merged[field] = maxTs;
      }
      continue;
    }

    if (field === '__quote_revisit_ids') {
      const combinedIds = mergeStringIdList(existingValue, incomingValue, MAX_QUOTE_REVISIT_IDS);
      if (combinedIds.length > 0) {
        merged[field] = combinedIds;
      }
      continue;
    }

    if (incomingValue !== undefined && incomingValue !== null) {
      merged[field] = incomingValue;
    } else if (existingValue !== undefined) {
      merged[field] = existingValue;
    }

    if (field === '__bookmark_folder_name_source') {
      const incomingSource = String(incomingValue || '');
      const existingSource = String(existingValue || '');
      if (incomingSource === 'id-only' && existingSource === 'api') {
        merged[field] = existingSource;
      }
    }
  }

  return merged as unknown as Tweet;
}

declare global {
  interface Window {
    __META_DATA__: {
      userId: string;
      userHash: string;
    };
  }
}

export class DatabaseManager {
  private db: Dexie;
  private ready: Promise<void>;
  private writeQueue: Promise<void> = Promise.resolve();
  private captureIndexBuilds = new Map<string, Promise<boolean>>();
  private captureIndexRevisionFallback = new Map<string, number>();
  private emptyCaptureIndexScopes = new Set<string>();
  private emptyFolderSourceIndexExtensions = new Set<string>();
  private captureCountSnapshotTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private folderFacetCache = new Map<string, SearchDocumentFolderFacetSummary>();
  private authorDirectoryCache: Map<string, AuthorDirectoryEntry> | null = null;
  private authorDirectoryListCache: AuthorDirectoryEntry[] | null = null;
  private authorDirectoryPromise: Promise<Map<string, AuthorDirectoryEntry>> | null = null;
  private pendingTweetFlush: PendingTweetFlush | null = null;
  private pendingUserFlush: PendingUserFlush | null = null;
  constructor(managerOptions: { databaseName?: string; publishActiveName?: boolean } = {}) {
    let userId = 'unknown';
    try {
      const globalObject = getUnsafeWindow() as typeof globalThis & {
        __META_DATA__?: { userId?: string };
      };
      userId = globalObject.__META_DATA__?.userId ?? 'unknown';
    } catch {
      userId = 'unknown';
    }
    const suffix = options.get('dedicatedDbForAccounts') ? `_${userId}` : '';
    logger.debug(`Using database: ${DB_NAME}${suffix} for userId: ${userId}`);

    this.db = new Dexie(managerOptions.databaseName?.trim() || `${DB_NAME}${suffix}`);
    if (managerOptions.publishActiveName !== false) this.publishActiveDatabaseName();
    this.ready = this.init();
  }
  async whenReady(): Promise<void> {
    await this.ready;
  }

  private enqueueWrite<T>(operation: string, write: () => Promise<T>): Promise<T> {
    // Seal any open coalescing buffer whenever a different write operation enters
    // the queue so strict FIFO ordering across operations is always preserved.
    if (operation !== 'extAddTweets') {
      this.pendingTweetFlush = null;
    }
    if (operation !== 'extAddUsers') {
      this.pendingUserFlush = null;
    }
    const run = this.writeQueue.then(write, write);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run.catch((error) => {
      this.logError(error, operation);
      throw error;
    });
  }

  /*
|--------------------------------------------------------------------------
| Type-Safe Table Accessors
|--------------------------------------------------------------------------
*/

  private tweets() {
    return this.db.table<Tweet>('tweets');
  }

  private users() {
    return this.db.table<User>('users');
  }

  private captures() {
    return this.db.table<Capture>('captures');
  }

  private captureIndexPages() {
    return this.db.table<CaptureIndexPageRow>('capture_index_pages');
  }

  private folderSourceIndexPages() {
    return this.db.table<FolderSourceIndexPageRow>('folder_source_index_pages');
  }

  private socialEdges() {
    return this.db.table<SocialEdge>('social_edges');
  }

  private importedBundles() {
    return this.db.table<ImportedBundle>('imported_bundles');
  }

  private importedBundleCollections() {
    return this.db.table<ImportedBundleCollection>('imported_bundle_collections');
  }

  private importedBundleItems() {
    return this.db.table<ImportedBundleItem>('imported_bundle_items');
  }

  private importedEntitySnapshots() {
    return this.db.table<ImportedEntitySnapshot>('imported_entity_snapshots');
  }

  private importedBundleImportReports() {
    return this.db.table<ImportedBundleImportReport>('imported_bundle_import_reports');
  }

  private searchDocuments() {
    return this.db.table<SearchDocumentRow>('search_documents');
  }

  /*
|--------------------------------------------------------------------------
| Read Methods for Extensions
|--------------------------------------------------------------------------
*/

  private normalizeFolderSourceIds(folderIds: string[]): string[] {
    return [
      ...new Set(folderIds.map((folderId) => String(folderId || '').trim()).filter(Boolean)),
    ].sort();
  }

  private folderSourceIndexRevisionId(extName: string): string {
    return [this.db.name, extName].join('|');
  }

  private folderSourceHash(sourceKey: string): string {
    return simpleHash(sourceKey);
  }

  private folderSourceIndexPageId(args: {
    sourceKey: string;
    sourceCount: number;
    sourceRevision: number;
    pageStart: number;
  }): string {
    return [
      this.folderSourceHash(args.sourceKey),
      Math.max(0, Math.floor(args.sourceCount)),
      Math.max(0, Math.floor(args.sourceRevision)),
      Math.max(0, Math.floor(args.pageStart)),
    ].join('|');
  }

  private readFolderSourceIndexRevisionMap(): Record<string, number> {
    const collect = (source: unknown): Record<string, number> | null => {
      if (!source || typeof source !== 'object') return null;
      const value = (source as Record<string, unknown>)[FOLDER_SOURCE_INDEX_REVISION_KEY];
      if (!value || typeof value !== 'object') return null;
      const out: Record<string, number> = {};
      for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
        const revision = Number(raw);
        if (Number.isFinite(revision) && revision >= 0) {
          out[key] = Math.floor(revision);
        }
      }
      return out;
    };

    let map: Record<string, number> = {};
    try {
      map = { ...map, ...(collect(globalThis) ?? {}) };
    } catch {
      // ignore
    }
    try {
      if (typeof window !== 'undefined') {
        map = { ...map, ...(collect(window) ?? {}) };
      }
    } catch {
      // ignore
    }
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(FOLDER_SOURCE_INDEX_REVISION_KEY);
        if (raw) {
          map = {
            ...map,
            ...(collect({ [FOLDER_SOURCE_INDEX_REVISION_KEY]: JSON.parse(raw) }) ?? {}),
          };
        }
      }
    } catch {
      // ignore
    }
    return map;
  }

  private writeFolderSourceIndexRevisionMap(map: Record<string, number>): void {
    try {
      const normalized: Record<string, number> = {};
      for (const [key, raw] of Object.entries(map)) {
        const revision = Number(raw);
        if (Number.isFinite(revision) && revision >= 0) {
          normalized[key] = Math.floor(revision);
        }
      }
      (globalThis as Record<string, unknown>)[FOLDER_SOURCE_INDEX_REVISION_KEY] = normalized;
      if (typeof window !== 'undefined') {
        (window as unknown as Record<string, unknown>)[FOLDER_SOURCE_INDEX_REVISION_KEY] =
          normalized;
      }
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(FOLDER_SOURCE_INDEX_REVISION_KEY, JSON.stringify(normalized));
      }
    } catch {
      // ignore revision persistence failures
    }
  }

  private bumpFolderSourceIndexRevision(extName: string): number {
    const key = this.folderSourceIndexRevisionId(extName);
    const map = this.readFolderSourceIndexRevisionMap();
    const next = Math.max(0, Math.floor(Number(map[key]) || 0)) + 1;
    map[key] = next;
    this.writeFolderSourceIndexRevisionMap(map);
    return next;
  }

  readFolderSourceIndexRevision(extName: string): number {
    const key = this.folderSourceIndexRevisionId(extName);
    const map = this.readFolderSourceIndexRevisionMap();
    return Math.max(0, Math.floor(Number(map[key]) || 0));
  }

  private async deleteFolderSourceIndexPages(extName?: string): Promise<void> {
    if (!extName) {
      await this.folderSourceIndexPages()
        .clear()
        .catch((error) => this.logError(error, 'deleteFolderSourceIndexPages:clear'));
      this.emptyFolderSourceIndexExtensions.clear();
      return;
    }
    const cacheKey = `${this.db.name}|${extName}`;
    if (this.emptyFolderSourceIndexExtensions.has(cacheKey)) {
      return;
    }
    await this.folderSourceIndexPages()
      .where('extension_name')
      .equals(extName)
      .delete()
      .then(() => {
        this.emptyFolderSourceIndexExtensions.add(cacheKey);
      })
      .catch((error) => this.logError(error, 'deleteFolderSourceIndexPages:extension'));
  }

  private async invalidateFolderSourceIndexPages(extName?: string): Promise<void> {
    if (extName) {
      this.bumpFolderSourceIndexRevision(extName);
      this.clearFolderFacetCacheForExtension(extName);
      await this.deleteFolderSourceIndexPages(extName);
      return;
    }
    const map = this.readFolderSourceIndexRevisionMap();
    const prefix = `${this.db.name}|`;
    for (const key of Object.keys(map).filter((candidate) => candidate.startsWith(prefix))) {
      map[key] = Math.max(0, Math.floor(Number(map[key]) || 0)) + 1;
    }
    this.writeFolderSourceIndexRevisionMap(map);
    this.folderFacetCache.clear();
    await this.deleteFolderSourceIndexPages();
  }

  private clearFolderFacetCacheForExtension(extName: string): void {
    const prefix = `${this.db.name}|${extName}|`;
    for (const key of this.folderFacetCache.keys()) {
      if (key.startsWith(prefix)) {
        this.folderFacetCache.delete(key);
      }
    }
  }

  private searchDocumentExtensionNames(rows: SearchDocumentRow[]): string[] {
    return [...new Set(rows.map((row) => String(row.extension_name || '').trim()).filter(Boolean))];
  }

  private async invalidateFolderSourceIndexPagesForExtensions(extNames: string[]): Promise<void> {
    const uniqueExtNames = [...new Set(extNames.map((extName) => extName.trim()).filter(Boolean))];
    if (!uniqueExtNames.length) return;
    for (const extName of uniqueExtNames) {
      await this.invalidateFolderSourceIndexPages(extName);
    }
  }

  async extPutFolderSourceIndexPages(args: {
    sourceKey: string;
    extensionName: string;
    entityType: ResultEntityType;
    folderIds: string[];
    sourceCount: number;
    sourceRevision: number;
    pages: Array<{
      pageStart: number;
      rowIds: string[];
      cursorAfter?: SearchDocumentResultCursor;
    }>;
  }): Promise<void> {
    const folderIds = this.normalizeFolderSourceIds(args.folderIds);
    const folderIdsKey = folderIds.join('\n');
    const sourceCount = Math.max(0, Math.floor(Number(args.sourceCount) || 0));
    const sourceRevision = Math.max(0, Math.floor(Number(args.sourceRevision) || 0));
    const builtAt = Date.now();
    const rows: FolderSourceIndexPageRow[] = args.pages.map((page) => {
      const pageStart = Math.max(0, Math.floor(Number(page.pageStart) || 0));
      return {
        id: this.folderSourceIndexPageId({
          sourceKey: args.sourceKey,
          sourceCount,
          sourceRevision,
          pageStart,
        }),
        source_hash: this.folderSourceHash(args.sourceKey),
        source_key: args.sourceKey,
        extension_name: args.extensionName,
        entity_type: args.entityType,
        folder_ids_key: folderIdsKey,
        source_count: sourceCount,
        source_revision: sourceRevision,
        page_start: pageStart,
        page_size: FOLDER_SOURCE_INDEX_PAGE_SIZE,
        row_ids: this.normalizeDataKeys(page.rowIds),
        cursor_after: page.cursorAfter,
        built_at_ms: builtAt,
      };
    });

    await this.enqueueWrite('extPutFolderSourceIndexPages', async () => {
      await this.db.transaction('rw', this.folderSourceIndexPages(), async () => {
        await this.folderSourceIndexPages()
          .where('source_hash')
          .equals(this.folderSourceHash(args.sourceKey))
          .filter((row) => row.source_key === args.sourceKey)
          .delete();
        if (rows.length) {
          this.emptyFolderSourceIndexExtensions.delete(`${this.db.name}|${args.extensionName}`);
          await this.bulkPutInChunks(this.folderSourceIndexPages(), rows);
        }
      });
    });
    recordPerfMetric({
      kind: 'db',
      name: 'folder-source-index-pages-put',
      value: rows.length,
      tags: {
        extName: args.extensionName,
        entityType: args.entityType,
        folderCount: folderIds.length,
        sourceCount,
        sourceRevision,
      },
    });
  }

  async extGetFolderSourceIndexedPage(args: {
    sourceKey: string;
    extensionName: string;
    entityType: ResultEntityType;
    folderIds: string[];
    sourceCount: number;
    offset?: number;
    limit?: number;
  }): Promise<{ rowIds: string[]; cursorAfter?: SearchDocumentResultCursor } | null> {
    const startedAt = nowMs();
    const sourceCount = Math.max(0, Math.floor(Number(args.sourceCount) || 0));
    if (!sourceCount) return null;
    const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
    const limit = Math.max(1, Math.min(1000, Number(args.limit) || 100));
    const sourceRevision = this.readFolderSourceIndexRevision(args.extensionName);
    const firstPageStart =
      Math.floor(offset / FOLDER_SOURCE_INDEX_PAGE_SIZE) * FOLDER_SOURCE_INDEX_PAGE_SIZE;
    const lastIndex = Math.max(offset, offset + limit - 1);
    const lastPageStart =
      Math.floor(lastIndex / FOLDER_SOURCE_INDEX_PAGE_SIZE) * FOLDER_SOURCE_INDEX_PAGE_SIZE;
    const pageStarts: number[] = [];
    for (
      let pageStart = firstPageStart;
      pageStart <= lastPageStart;
      pageStart += FOLDER_SOURCE_INDEX_PAGE_SIZE
    ) {
      pageStarts.push(pageStart);
    }
    const pageIds = pageStarts.map((pageStart) =>
      this.folderSourceIndexPageId({
        sourceKey: args.sourceKey,
        sourceCount,
        sourceRevision,
        pageStart,
      }),
    );
    const pages = await this.folderSourceIndexPages().bulkGet(pageIds).catch(this.logError);
    if (!pages || pages.some((page) => !page)) {
      recordPerfMetric({
        kind: 'db',
        name: 'folder-source-index-page-miss',
        durationMs: nowMs() - startedAt,
        value: 0,
        tags: {
          extName: args.extensionName,
          entityType: args.entityType,
          offset,
          limit,
          sourceCount,
          sourceRevision,
        },
      });
      return null;
    }

    const folderIdsKey = this.normalizeFolderSourceIds(args.folderIds).join('\n');
    const typedPages = pages as FolderSourceIndexPageRow[];
    if (
      typedPages.some(
        (page) =>
          page.source_key !== args.sourceKey ||
          page.extension_name !== args.extensionName ||
          page.entity_type !== args.entityType ||
          page.folder_ids_key !== folderIdsKey ||
          page.source_count !== sourceCount ||
          page.source_revision !== sourceRevision ||
          page.page_size !== FOLDER_SOURCE_INDEX_PAGE_SIZE,
      )
    ) {
      recordPerfMetric({
        kind: 'db',
        name: 'folder-source-index-page-stale',
        durationMs: nowMs() - startedAt,
        value: 0,
        tags: {
          extName: args.extensionName,
          entityType: args.entityType,
          offset,
          limit,
          sourceCount,
          sourceRevision,
        },
      });
      return null;
    }

    const orderedPages = typedPages.sort((left, right) => left.page_start - right.page_start);
    const rowIds = orderedPages.flatMap((page) => page.row_ids);
    const sliceStart = offset - firstPageStart;
    const result = rowIds.slice(sliceStart, sliceStart + limit);
    recordPerfMetric({
      kind: 'db',
      name: 'folder-source-index-page',
      durationMs: nowMs() - startedAt,
      value: result.length,
      tags: {
        extName: args.extensionName,
        entityType: args.entityType,
        folderCount: args.folderIds.length,
        offset,
        limit,
        sourceCount,
        sourceRevision,
        pages: pageIds.length,
      },
    });
    return {
      rowIds: result,
      cursorAfter:
        sliceStart + result.length === rowIds.length
          ? orderedPages[orderedPages.length - 1]?.cursor_after
          : undefined,
    };
  }

  getCachedAuthorDirectory(): Map<string, AuthorDirectoryEntry> | null {
    return this.authorDirectoryCache;
  }

  getCachedAuthorDirectoryList(): AuthorDirectoryEntry[] {
    if (!this.authorDirectoryCache) return [];
    if (!this.authorDirectoryListCache) {
      this.authorDirectoryListCache = [...this.authorDirectoryCache.values()];
    }
    return this.authorDirectoryListCache;
  }

  getCachedAuthorDisplayNameRecord(): Record<string, string> | null {
    const cache = this.authorDirectoryCache;
    if (!cache) return null;
    const out: Record<string, string> = {};
    for (const [handle, entry] of cache) {
      if (entry.displayName && entry.displayName.toLowerCase() !== handle) {
        out[handle] = entry.displayName;
      }
    }
    return out;
  }

  private mergeTweetObjectIntoDirectory(
    directory: Map<string, AuthorDirectoryEntry>,
    tweet: unknown,
  ): void {
    if (!isObjectRecord(tweet)) return;
    const core = isObjectRecord(tweet.core) ? tweet.core : null;
    const userResults = core && isObjectRecord(core.user_results) ? core.user_results : null;
    const user = userResults && isObjectRecord(userResults.result) ? userResults.result : null;
    const uCore = user && isObjectRecord(user.core) ? user.core : null;
    const uLegacy = user && isObjectRecord(user.legacy) ? user.legacy : null;
    const handle = asSearchText(uCore?.screen_name || uLegacy?.screen_name || core?.screen_name)
      .trim()
      .toLowerCase();
    if (!handle) return;
    const displayName = asSearchText(uCore?.name || uLegacy?.name || core?.name).trim();
    const legacy = isObjectRecord(tweet.legacy) ? tweet.legacy : null;
    const priv = isObjectRecord(tweet.twe_private_fields) ? tweet.twe_private_fields : null;
    const bookmarked = Boolean(
      legacy?.bookmarked ||
      tweet.__bookmark_folder_id ||
      tweet.__bookmark_folder_name ||
      tweet.__bookmarked_at_ms,
    );
    const liked = Boolean(legacy?.favorited || tweet.__liked_at_ms);
    const activityMs = Math.max(
      Number(tweet.__bookmarked_at_ms || 0) || 0,
      Number(tweet.__liked_at_ms || 0) || 0,
      Number(priv?.updated_at || 0) || 0,
      Number(priv?.created_at || 0) || 0,
    );
    const affinityDelta = bookmarked ? 0.35 : liked ? 0.18 : 0;

    const existing = directory.get(handle);
    if (!existing) {
      directory.set(handle, {
        handle,
        displayName,
        count: 1,
        latestActivityMs: activityMs,
        affinity: Math.min(1, affinityDelta),
      });
      return;
    }
    existing.count += 1;
    if (affinityDelta > 0) {
      existing.affinity = Math.min(1, existing.affinity + affinityDelta);
    }
    if (activityMs >= existing.latestActivityMs) {
      existing.latestActivityMs = activityMs;
      if (displayName) {
        existing.displayName = displayName;
      }
    } else if (!existing.displayName && displayName) {
      existing.displayName = displayName;
    }
  }

  private mergeUserObjectIntoDirectory(
    directory: Map<string, AuthorDirectoryEntry>,
    user: unknown,
  ): void {
    if (!isObjectRecord(user)) return;
    const core = isObjectRecord(user.core) ? user.core : null;
    const legacy = isObjectRecord(user.legacy) ? user.legacy : null;
    const handle = asSearchText(core?.screen_name || legacy?.screen_name)
      .trim()
      .toLowerCase();
    if (!handle) return;
    const displayName = asSearchText(core?.name || legacy?.name).trim();
    const priv = isObjectRecord(user.twe_private_fields) ? user.twe_private_fields : null;
    const activityMs = Math.max(
      Number(priv?.updated_at || 0) || 0,
      Number(priv?.created_at || 0) || 0,
    );
    const existing = directory.get(handle);
    if (!existing) {
      directory.set(handle, {
        handle,
        displayName,
        count: 1,
        latestActivityMs: activityMs,
        affinity: 0.25,
      });
      return;
    }
    if (displayName && (!existing.displayName || activityMs >= existing.latestActivityMs)) {
      existing.displayName = displayName;
    }
    if (activityMs > existing.latestActivityMs) {
      existing.latestActivityMs = activityMs;
    }
  }

  private mergeTweetsIntoAuthorDirectory(tweets: Tweet[]): void {
    if (!this.authorDirectoryCache || !tweets.length) return;
    for (let i = 0; i < tweets.length; i += 1) {
      this.mergeTweetObjectIntoDirectory(this.authorDirectoryCache, tweets[i]);
    }
    this.authorDirectoryListCache = null;
  }

  private mergeUsersIntoAuthorDirectory(users: User[]): void {
    if (!this.authorDirectoryCache || !users.length) return;
    for (let i = 0; i < users.length; i += 1) {
      this.mergeUserObjectIntoDirectory(this.authorDirectoryCache, users[i]);
    }
    this.authorDirectoryListCache = null;
  }

  async getAuthorDirectory(): Promise<Map<string, AuthorDirectoryEntry>> {
    if (this.authorDirectoryCache) {
      return this.authorDirectoryCache;
    }
    if (this.authorDirectoryPromise) {
      return this.authorDirectoryPromise;
    }

    this.authorDirectoryPromise = (async () => {
      await this.ready;
      const directory = new Map<string, AuthorDirectoryEntry>();
      try {
        await this.db.transaction('r', this.users(), this.tweets(), async () => {
          await this.users().each((user) => {
            this.mergeUserObjectIntoDirectory(directory, user);
          });
          await this.tweets().each((tweet) => {
            this.mergeTweetObjectIntoDirectory(directory, tweet);
          });
        });
      } catch (error) {
        this.logError(error, 'getAuthorDirectory');
      }
      this.authorDirectoryCache = directory;
      this.authorDirectoryListCache = null;
      return directory;
    })().finally(() => {
      this.authorDirectoryPromise = null;
    });

    return this.authorDirectoryPromise;
  }

  async extGetCaptures(extName: string) {
    return this.captures().where('extension').equals(extName).toArray().catch(this.logError);
  }

  async extGetCaptureCount(extName: string, type?: ExtensionType) {
    const startedAt = nowMs();
    const count =
      (await (type
        ? this.captures()
            .where('[extension+type]')
            .equals([extName, type])
            .count()
            .catch(this.logError)
        : this.captures().where('extension').equals(extName).count().catch(this.logError))) ?? 0;
    recordPerfMetric({
      kind: 'db',
      name: 'capture-count',
      durationMs: nowMs() - startedAt,
      value: count,
      tags: { extName, type },
    });
    return count;
  }

  async extGetCaptureDataKeys(extName: string) {
    const captures = await this.extGetCaptures(extName);
    if (!captures) {
      return [];
    }
    return this.normalizeDataKeys(captures.map((capture) => capture.data_key));
  }

  async extGetCapturePage(
    extName: string,
    args: {
      type?: ExtensionType;
      offset?: number;
      limit?: number;
      order?: 'newest' | 'oldest';
    } = {},
  ) {
    const startedAt = nowMs();
    const offset = Math.max(0, Number(args.offset) || 0);
    const limit = Math.max(1, Math.min(1000, Number(args.limit) || 100));
    let collection = args.type
      ? this.captures()
          .where('[extension+type+created_at]')
          .between([extName, args.type, Dexie.minKey], [extName, args.type, Dexie.maxKey])
      : this.captures().where('extension').equals(extName);
    if (args.order !== 'oldest') {
      collection = collection.reverse();
    }
    let rows = await collection.offset(offset).limit(limit).toArray().catch(this.logError);
    rows ||= [];
    if (args.type && !rows.every((capture) => capture.type === args.type)) {
      rows = rows.filter((capture) => capture.type === args.type);
    }
    const result = rows.slice(0, limit);
    recordPerfMetric({
      kind: 'db',
      name: 'capture-page',
      durationMs: nowMs() - startedAt,
      value: result.length,
      tags: { extName, type: args.type, offset, limit },
    });
    return result;
  }

  async extGetCaptureIdsPage(
    extName: string,
    args: {
      type?: ExtensionType;
      offset?: number;
      limit?: number;
      order?: 'newest' | 'oldest';
    } = {},
  ) {
    const rows = await this.extGetCapturePage(extName, args);
    return this.normalizeDataKeys(rows.map((capture) => capture.data_key));
  }

  private captureIndexPageId(args: {
    extName: string;
    type: string;
    order: 'newest' | 'oldest';
    sourceCount: number;
    pageStart: number;
  }): string {
    return [
      args.extName,
      args.type,
      args.order,
      Math.max(0, Math.floor(args.sourceCount)),
      Math.max(0, Math.floor(args.pageStart)),
    ].join('|');
  }

  private captureIndexRevisionId(extName: string, type: string): string {
    return [this.db.name, extName, type].join('|');
  }

  private readCaptureIndexRevisionMap(): Record<string, number> {
    const collect = (source: unknown): Record<string, number> | null => {
      if (!source || typeof source !== 'object') return null;
      const value = (source as Record<string, unknown>)[CAPTURE_INDEX_REVISION_KEY];
      if (!value || typeof value !== 'object') return null;
      const out: Record<string, number> = {};
      for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
        const revision = Number(raw);
        if (Number.isFinite(revision) && revision >= 0) {
          out[key] = Math.floor(revision);
        }
      }
      return out;
    };

    let map: Record<string, number> = {};
    try {
      map = { ...map, ...(collect(globalThis) ?? {}) };
    } catch {
      // ignore
    }
    try {
      if (typeof window !== 'undefined') {
        map = { ...map, ...(collect(window) ?? {}) };
      }
    } catch {
      // ignore
    }
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(CAPTURE_INDEX_REVISION_KEY);
        if (raw) {
          map = { ...map, ...(collect({ [CAPTURE_INDEX_REVISION_KEY]: JSON.parse(raw) }) ?? {}) };
        }
      }
    } catch {
      // ignore
    }
    for (const [key, revision] of this.captureIndexRevisionFallback) {
      map[key] = Math.max(Number(map[key]) || 0, revision);
    }
    return map;
  }

  private writeCaptureIndexRevisionMap(map: Record<string, number>): void {
    try {
      const normalized: Record<string, number> = {};
      for (const [key, raw] of Object.entries(map)) {
        const revision = Number(raw);
        if (Number.isFinite(revision) && revision >= 0) {
          normalized[key] = Math.floor(revision);
          this.captureIndexRevisionFallback.set(key, Math.floor(revision));
        }
      }
      (globalThis as Record<string, unknown>)[CAPTURE_INDEX_REVISION_KEY] = normalized;
      if (typeof window !== 'undefined') {
        (window as unknown as Record<string, unknown>)[CAPTURE_INDEX_REVISION_KEY] = normalized;
      }
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(CAPTURE_INDEX_REVISION_KEY, JSON.stringify(normalized));
      }
    } catch {
      // ignore revision persistence failures
    }
  }

  private readCaptureIndexRevision(extName: string, type: string): number {
    const key = this.captureIndexRevisionId(extName, type);
    const map = this.readCaptureIndexRevisionMap();
    const revision = Math.max(0, Math.floor(Number(map[key]) || 0));
    if (!this.captureIndexRevisionFallback.has(key)) {
      this.captureIndexRevisionFallback.set(key, revision);
    }
    return revision;
  }

  private bumpCaptureIndexRevision(extName: string, type: string): number {
    const key = this.captureIndexRevisionId(extName, type);
    const map = this.readCaptureIndexRevisionMap();
    const next = Math.max(0, Math.floor(Number(map[key]) || 0)) + 1;
    map[key] = next;
    this.writeCaptureIndexRevisionMap(map);
    return next;
  }

  private bumpAllCaptureIndexRevisions(): void {
    const map = this.readCaptureIndexRevisionMap();
    const prefix = `${this.db.name}|`;
    for (const key of new Set([
      ...Object.keys(map).filter((candidate) => candidate.startsWith(prefix)),
      ...[...this.captureIndexRevisionFallback.keys()].filter((candidate) =>
        candidate.startsWith(prefix),
      ),
    ])) {
      map[key] = Math.max(0, Math.floor(Number(map[key]) || 0)) + 1;
    }
    this.writeCaptureIndexRevisionMap(map);
  }

  private async deleteCaptureIndexPagesForScope(
    extName: string,
    type?: string,
    order?: 'newest' | 'oldest',
  ): Promise<void> {
    const scopeKey = type && !order ? `${this.db.name}|${extName}|${type}` : '';
    if (scopeKey && this.emptyCaptureIndexScopes.has(scopeKey)) {
      return;
    }
    await this.captureIndexPages()
      .where('extension')
      .equals(extName)
      .filter((row) => {
        if (type && row.type !== type) return false;
        if (order && row.order !== order) return false;
        return true;
      })
      .delete()
      .then(() => {
        if (scopeKey) {
          this.emptyCaptureIndexScopes.add(scopeKey);
        }
      })
      .catch((error) => this.logError(error, 'deleteCaptureIndexPagesForScope'));
  }

  private async invalidateCaptureIndexPages(
    extName: string,
    type?: string,
    args: { deletePages?: boolean } = {},
  ): Promise<void> {
    if (!extName) return;
    const deletePages = args.deletePages ?? true;
    if (type) {
      this.bumpCaptureIndexRevision(extName, type);
      if (deletePages) {
        await this.deleteCaptureIndexPagesForScope(extName, type);
      }
      return;
    }

    const rows =
      (await this.captureIndexPages()
        .where('extension')
        .equals(extName)
        .toArray()
        .catch(this.logError)) ?? [];
    const types = new Set(rows.map((row) => String(row.type || '')).filter(Boolean));
    if (!types.size) {
      const revisionPrefix = `${this.db.name}|${extName}|`;
      for (const key of Object.keys(this.readCaptureIndexRevisionMap())) {
        if (key.startsWith(revisionPrefix)) {
          const rowType = key.slice(revisionPrefix.length);
          if (rowType) types.add(rowType);
        }
      }
    }
    for (const rowType of types) {
      this.bumpCaptureIndexRevision(extName, rowType);
    }
    if (deletePages) {
      await this.deleteCaptureIndexPagesForScope(extName);
    }
  }

  private async invalidateCaptureIndexPagesForRows(captures: Capture[]): Promise<void> {
    const scopes = new Map<string, Set<string>>();
    for (const capture of captures) {
      const extName = String(capture?.extension || '').trim();
      const type = String(capture?.type || '').trim();
      if (!extName || !type) continue;
      const set = scopes.get(extName) ?? new Set<string>();
      set.add(type);
      scopes.set(extName, set);
    }
    for (const [extName, types] of scopes) {
      for (const type of types) {
        await this.invalidateCaptureIndexPages(extName, type);
      }
    }
  }

  async extPutCaptureIndexPagesFromOrderedCaptures(
    extName: string,
    type: ExtensionType,
    captures: Capture[],
    sourceCount: number,
    order: 'newest' | 'oldest' = 'newest',
  ): Promise<void> {
    if (!captures.length) return;
    const normalizedSourceCount = Math.max(0, Math.floor(Number(sourceCount) || 0));
    const startedAt = nowMs();
    const builtAt = Date.now();
    const sourceRevision = this.readCaptureIndexRevision(extName, type);
    const pages: CaptureIndexPageRow[] = [];

    for (let pageStart = 0; pageStart < captures.length; pageStart += CAPTURE_INDEX_PAGE_SIZE) {
      const pageCaptures = captures.slice(pageStart, pageStart + CAPTURE_INDEX_PAGE_SIZE);
      pages.push({
        id: this.captureIndexPageId({
          extName,
          type,
          order,
          sourceCount: normalizedSourceCount,
          pageStart,
        }),
        extension: extName,
        type,
        order,
        source_count: normalizedSourceCount,
        source_revision: sourceRevision,
        page_start: pageStart,
        page_size: CAPTURE_INDEX_PAGE_SIZE,
        data_keys: this.normalizeDataKeys(pageCaptures.map((capture) => capture.data_key)),
        built_at_ms: builtAt,
      });
    }

    await this.enqueueWrite('extPutCaptureIndexPagesFromOrderedCaptures', async () => {
      await this.db.transaction('rw', this.captureIndexPages(), async () => {
        await this.deleteCaptureIndexPagesForScope(extName, type, order);
        if (pages.length) {
          this.emptyCaptureIndexScopes.delete(`${this.db.name}|${extName}|${type}`);
          await this.bulkPutInChunks(this.captureIndexPages(), pages);
        }
      });
    });
    recordPerfMetric({
      kind: 'db',
      name: 'capture-index-pages-put',
      durationMs: nowMs() - startedAt,
      value: pages.length,
      tags: { extName, type, order, sourceCount: normalizedSourceCount, sourceRevision },
    });
  }

  private scheduleCaptureIndexPageBuild(
    extName: string,
    args: {
      type: ExtensionType;
      order?: 'newest' | 'oldest';
      sourceCount?: number;
    },
  ): void {
    const sourceCount = Math.max(0, Math.floor(Number(args.sourceCount) || 0));
    if (sourceCount < CAPTURE_INDEX_BACKGROUND_BUILD_MIN_COUNT) return;
    const order = args.order ?? 'newest';
    const key = [this.db.name, extName, args.type, order, sourceCount].join('|');
    if (this.captureIndexBuilds.has(key)) return;
    const build = new Promise<boolean>((resolve, reject) => {
      globalThis.setTimeout(() => {
        this.extBuildCaptureIndexPages(extName, {
          type: args.type,
          order,
          sourceCount,
        }).then(resolve, reject);
      }, CAPTURE_INDEX_BACKGROUND_BUILD_DELAY_MS);
    }).finally(() => {
      this.captureIndexBuilds.delete(key);
    });
    this.captureIndexBuilds.set(key, build);
    void build.catch((error) => {
      this.logError(error, 'scheduleCaptureIndexPageBuild');
    });
  }

  async extBuildCaptureIndexPages(
    extName: string,
    args: {
      type: ExtensionType;
      order?: 'newest' | 'oldest';
      sourceCount?: number;
    },
  ): Promise<boolean> {
    const startedAt = nowMs();
    const order = args.order ?? 'newest';
    const expectedCount =
      typeof args.sourceCount === 'number' && Number.isFinite(args.sourceCount)
        ? Math.max(0, Math.floor(args.sourceCount))
        : Math.max(0, Math.floor(Number(await this.extGetCaptureCount(extName, args.type)) || 0));
    if (!expectedCount) return false;

    const sourceRevision = this.readCaptureIndexRevision(extName, args.type);
    const builtAt = Date.now();
    const pages: CaptureIndexPageRow[] = [];
    let pageStart = 0;
    let cursor: CaptureResultCursor | undefined;
    let pendingIds: string[] = [];

    while (true) {
      const page = await this.extGetCaptureCursorPage(extName, {
        type: args.type,
        after: cursor,
        limit: 1000,
        order,
      });
      pendingIds.push(...this.normalizeDataKeys(page.captures.map((capture) => capture.data_key)));
      while (pendingIds.length >= CAPTURE_INDEX_PAGE_SIZE) {
        const dataKeys = pendingIds.slice(0, CAPTURE_INDEX_PAGE_SIZE);
        pendingIds = pendingIds.slice(CAPTURE_INDEX_PAGE_SIZE);
        pages.push({
          id: this.captureIndexPageId({
            extName,
            type: args.type,
            order,
            sourceCount: expectedCount,
            pageStart,
          }),
          extension: extName,
          type: args.type,
          order,
          source_count: expectedCount,
          source_revision: sourceRevision,
          page_start: pageStart,
          page_size: CAPTURE_INDEX_PAGE_SIZE,
          data_keys: dataKeys,
          built_at_ms: builtAt,
        });
        pageStart += CAPTURE_INDEX_PAGE_SIZE;
      }

      if (!page.hasAfter || !page.cursorAfter || !page.captures.length) break;
      cursor = page.cursorAfter;
    }

    if (pendingIds.length) {
      pages.push({
        id: this.captureIndexPageId({
          extName,
          type: args.type,
          order,
          sourceCount: expectedCount,
          pageStart,
        }),
        extension: extName,
        type: args.type,
        order,
        source_count: expectedCount,
        source_revision: sourceRevision,
        page_start: pageStart,
        page_size: CAPTURE_INDEX_PAGE_SIZE,
        data_keys: pendingIds,
        built_at_ms: builtAt,
      });
    }

    const currentCount = Math.max(
      0,
      Math.floor(Number(await this.extGetCaptureCount(extName, args.type)) || 0),
    );
    const currentRevision = this.readCaptureIndexRevision(extName, args.type);
    if (currentCount !== expectedCount || currentRevision !== sourceRevision) {
      recordPerfMetric({
        kind: 'db',
        name: 'capture-index-build-stale',
        durationMs: nowMs() - startedAt,
        value: pages.length,
        tags: {
          extName,
          type: args.type,
          order,
          expectedCount,
          currentCount,
          sourceRevision,
          currentRevision,
        },
      });
      return false;
    }

    await this.enqueueWrite('extBuildCaptureIndexPages', async () => {
      if (this.readCaptureIndexRevision(extName, args.type) !== sourceRevision) {
        return;
      }
      await this.db.transaction('rw', this.captureIndexPages(), async () => {
        await this.deleteCaptureIndexPagesForScope(extName, args.type, order);
        if (pages.length) {
          this.emptyCaptureIndexScopes.delete(`${this.db.name}|${extName}|${args.type}`);
          await this.bulkPutInChunks(this.captureIndexPages(), pages);
        }
      });
    });
    recordPerfMetric({
      kind: 'db',
      name: 'capture-index-build',
      durationMs: nowMs() - startedAt,
      value: pages.length,
      tags: { extName, type: args.type, order, sourceCount: expectedCount, sourceRevision },
    });
    return true;
  }

  async extGetCaptureIdsIndexedPage(
    extName: string,
    args: {
      type: ExtensionType;
      offset?: number;
      limit?: number;
      order?: 'newest' | 'oldest';
      sourceCount?: number;
    },
  ): Promise<string[] | null> {
    const startedAt = nowMs();
    const sourceCount = Math.max(0, Math.floor(Number(args.sourceCount) || 0));
    if (!sourceCount) return null;

    const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
    const limit = Math.max(1, Math.min(1000, Number(args.limit) || 100));
    const order = args.order ?? 'newest';
    const firstPageStart = Math.floor(offset / CAPTURE_INDEX_PAGE_SIZE) * CAPTURE_INDEX_PAGE_SIZE;
    const lastIndex = Math.max(offset, offset + limit - 1);
    const lastPageStart = Math.floor(lastIndex / CAPTURE_INDEX_PAGE_SIZE) * CAPTURE_INDEX_PAGE_SIZE;
    const pageStarts: number[] = [];
    for (
      let pageStart = firstPageStart;
      pageStart <= lastPageStart;
      pageStart += CAPTURE_INDEX_PAGE_SIZE
    ) {
      pageStarts.push(pageStart);
    }

    const pageIds = pageStarts.map((pageStart) =>
      this.captureIndexPageId({ extName, type: args.type, order, sourceCount, pageStart }),
    );
    const pages = await this.captureIndexPages().bulkGet(pageIds).catch(this.logError);
    if (!pages || pages.some((page) => !page)) {
      this.scheduleCaptureIndexPageBuild(extName, {
        type: args.type,
        order,
        sourceCount,
      });
      recordPerfMetric({
        kind: 'db',
        name: 'capture-index-page-miss',
        durationMs: nowMs() - startedAt,
        value: 0,
        tags: { extName, type: args.type, offset, limit, order, sourceCount },
      });
      return null;
    }

    const sourceRevision = this.readCaptureIndexRevision(extName, args.type);
    const typedPages = pages as CaptureIndexPageRow[];
    if (
      typedPages.some(
        (page) =>
          page.source_revision !== sourceRevision ||
          page.source_count !== sourceCount ||
          page.page_size !== CAPTURE_INDEX_PAGE_SIZE,
      )
    ) {
      this.scheduleCaptureIndexPageBuild(extName, {
        type: args.type,
        order,
        sourceCount,
      });
      recordPerfMetric({
        kind: 'db',
        name: 'capture-index-page-stale',
        durationMs: nowMs() - startedAt,
        value: 0,
        tags: { extName, type: args.type, offset, limit, order, sourceCount, sourceRevision },
      });
      return null;
    }

    const dataKeys = typedPages
      .sort((left, right) => left.page_start - right.page_start)
      .flatMap((page) => page.data_keys);
    const sliceStart = offset - firstPageStart;
    const result = dataKeys.slice(sliceStart, sliceStart + limit);
    recordPerfMetric({
      kind: 'db',
      name: 'capture-index-page',
      durationMs: nowMs() - startedAt,
      value: result.length,
      tags: {
        extName,
        type: args.type,
        offset,
        limit,
        order,
        sourceCount,
        sourceRevision,
        pages: pageIds.length,
      },
    });
    return result;
  }

  async extGetCaptureCursorPage(
    extName: string,
    args: {
      type: ExtensionType;
      after?: CaptureResultCursor;
      before?: CaptureResultCursor;
      limit?: number;
      order?: 'newest' | 'oldest';
    },
  ): Promise<CaptureCursorPage> {
    const startedAt = nowMs();
    const limit = Math.max(1, Math.min(1000, Number(args.limit) || 100));
    const order = args.order ?? 'newest';
    const minKey = [
      extName,
      args.type,
      MIN_TIME_INDEX_KEY,
      MIN_STRING_INDEX_KEY,
    ] as IndexableType[];
    const maxKey = [
      extName,
      args.type,
      MAX_TIME_INDEX_KEY,
      MAX_STRING_INDEX_KEY,
    ] as IndexableType[];
    let lower = minKey;
    let upper = maxKey;
    let includeLower = true;
    let includeUpper = true;
    const cursor = args.after ?? args.before;

    if (cursor) {
      const cursorKey = [extName, args.type, cursor.createdAt, cursor.captureId] as IndexableType[];
      if (args.before) {
        if (order === 'newest') {
          lower = cursorKey;
          includeLower = false;
        } else {
          upper = cursorKey;
          includeUpper = false;
        }
      } else if (order === 'newest') {
        upper = cursorKey;
        includeUpper = false;
      } else {
        lower = cursorKey;
        includeLower = false;
      }
    }

    let collection = this.captures()
      .where('[extension+type+created_at+id]')
      .between(lower, upper, includeLower, includeUpper);
    if (order === 'newest') {
      collection = collection.reverse();
    }
    const rows =
      (await collection
        .limit(limit + 1)
        .toArray()
        .catch(this.logError)) ?? [];
    const captures = rows.slice(0, limit);
    const hasExtra = rows.length > limit;
    const result: CaptureCursorPage = {
      captures,
      cursorBefore: captureCursorFromRow(captures[0]),
      cursorAfter: captureCursorFromRow(captures[captures.length - 1]),
      hasBefore: Boolean(args.after || args.before),
      hasAfter: hasExtra,
    };

    recordPerfMetric({
      kind: 'db',
      name: 'capture-cursor-page',
      durationMs: nowMs() - startedAt,
      value: captures.length,
      tags: {
        extName,
        type: args.type,
        limit,
        order,
        hasAfter: result.hasAfter,
        cursorCreatedAt: cursor?.createdAt,
      },
    });
    return result;
  }

  async extGetCaptureIdsCursorPage(
    extName: string,
    args: {
      type: ExtensionType;
      after?: CaptureResultCursor;
      before?: CaptureResultCursor;
      limit?: number;
      order?: 'newest' | 'oldest';
    },
  ) {
    const page = await this.extGetCaptureCursorPage(extName, args);
    return {
      ...page,
      ids: this.normalizeDataKeys(page.captures.map((capture) => capture.data_key)),
    };
  }

  async extGetTweetsByIds(tweetIds: string[]) {
    const startedAt = nowMs();
    const ids = this.normalizeDataKeys(tweetIds);
    if (!ids.length) {
      return [];
    }
    return this.tweets()
      .bulkGet(ids)
      .then((rows) => {
        const result = rows.filter((row): row is Tweet => !!row && this.filterEmptyData(row));
        recordPerfMetric({
          kind: 'db',
          name: 'tweets-by-ids',
          durationMs: nowMs() - startedAt,
          value: result.length,
          tags: { requested: ids.length },
        });
        return result;
      })
      .catch(this.logError);
  }

  async getTweetsBatchAfterId(afterRestId: string | null, limit = 200): Promise<Tweet[]> {
    const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit || 200)));
    const collection =
      afterRestId && afterRestId.length > 0
        ? this.tweets().where('rest_id').above(afterRestId)
        : this.tweets().orderBy('rest_id');
    const rows = await collection.limit(safeLimit).toArray().catch(this.logError);
    if (!rows?.length) return [];
    return rows.filter((row): row is Tweet => !!row && this.filterEmptyData(row));
  }

  async extGetUsersByIds(userIds: string[]) {
    const startedAt = nowMs();
    const ids = this.normalizeDataKeys(userIds);
    if (!ids.length) {
      return [];
    }
    return this.users()
      .bulkGet(ids)
      .then((rows) => {
        const result = rows.filter((row): row is User => !!row && this.filterEmptyData(row));
        recordPerfMetric({
          kind: 'db',
          name: 'users-by-ids',
          durationMs: nowMs() - startedAt,
          value: result.length,
          tags: { requested: ids.length },
        });
        return result;
      })
      .catch(this.logError);
  }

  async extGetCapturedTweets(extName: string, capturesOverride?: Capture[]) {
    const captures = capturesOverride ?? (await this.extGetCaptures(extName));
    if (!captures) {
      return [];
    }
    return this.extGetTweetsByIds(captures.map((capture) => capture.data_key));
  }

  async extGetCapturedUsers(extName: string, capturesOverride?: Capture[]) {
    const captures = capturesOverride ?? (await this.extGetCaptures(extName));
    if (!captures) {
      return [];
    }
    const users = (await this.extGetUsersByIds(captures.map((capture) => capture.data_key))) ?? [];
    return this.enrichUsersWithRelationshipContext(extName, users);
  }

  async extGetSocialEdges(extName: string) {
    return this.socialEdges().where('extension').equals(extName).toArray().catch(this.logError);
  }

  async extGetSearchDocuments(extName: string, type?: ExtensionType) {
    const startedAt = nowMs();
    const entityType = entityTypeFromExtensionType(type);
    const rows =
      type && entityType
        ? await this.searchDocuments()
            .where('[extension_name+entity_type]')
            .equals([extName, entityType])
            .toArray()
            .catch(this.logError)
        : await this.searchDocuments()
            .where('extension_name')
            .equals(extName)
            .toArray()
            .catch(this.logError);
    const result = rows ?? [];
    recordPerfMetric({
      kind: 'db',
      name: 'search-documents',
      durationMs: nowMs() - startedAt,
      value: result.length,
      tags: { extName, type },
    });
    return result;
  }

  async extGetSearchDocumentPage(
    extName: string,
    args: {
      type?: ExtensionType;
      entityType?: ResultEntityType;
      offset?: number;
      limit?: number;
    } = {},
  ): Promise<SearchDocumentCursorPage> {
    const startedAt = nowMs();
    const entityType = args.entityType ?? entityTypeFromExtensionType(args.type);
    const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
    const limit = Math.max(1, Math.min(5000, Number(args.limit) || 1000));
    const collection = entityType
      ? this.searchDocuments().where('[extension_name+entity_type]').equals([extName, entityType])
      : this.searchDocuments().where('extension_name').equals(extName);
    const rows =
      (await collection
        .offset(offset)
        .limit(limit + 1)
        .toArray()
        .catch(this.logError)) ?? [];
    const documents = rows.slice(0, limit);
    const result: SearchDocumentCursorPage = {
      documents,
      cursorBefore: searchDocumentCursorFromRow(documents[0]),
      cursorAfter: searchDocumentCursorFromRow(documents[documents.length - 1]),
      hasBefore: offset > 0,
      hasAfter: rows.length > limit,
    };

    recordPerfMetric({
      kind: 'db',
      name: 'search-document-page',
      durationMs: nowMs() - startedAt,
      value: documents.length,
      tags: {
        extName,
        type: args.type,
        entityType,
        offset,
        limit,
        hasAfter: result.hasAfter,
      },
    });
    return result;
  }

  async extGetSearchDocumentCount(
    extName: string,
    args: {
      type?: ExtensionType;
      entityType?: ResultEntityType;
      folderId?: string;
      sourceKey?: string;
    } = {},
  ) {
    const startedAt = nowMs();
    const entityType = args.entityType ?? entityTypeFromExtensionType(args.type);
    const folderId = String(args.folderId || '').trim();
    const sourceKey = String(args.sourceKey || '').trim();

    let count = 0;
    if (entityType && folderId && !sourceKey) {
      count =
        (await this.searchDocuments()
          .where('[extension_name+entity_type+folder_id+observed_at_ms+id]')
          .between(
            [extName, entityType, folderId, MIN_TIME_INDEX_KEY, MIN_STRING_INDEX_KEY],
            [extName, entityType, folderId, MAX_TIME_INDEX_KEY, MAX_STRING_INDEX_KEY],
            true,
            true,
          )
          .count()
          .catch(this.logError)) ?? 0;
    } else if (sourceKey && entityType) {
      count =
        (await this.searchDocuments()
          .where('[source_key+entity_type]')
          .equals([sourceKey, entityType])
          .filter((row) => !folderId || row.folder_id === folderId)
          .count()
          .catch(this.logError)) ?? 0;
    } else if (entityType) {
      count =
        (await this.searchDocuments()
          .where('[extension_name+entity_type]')
          .equals([extName, entityType])
          .filter((row) => !folderId || row.folder_id === folderId)
          .count()
          .catch(this.logError)) ?? 0;
    } else {
      count =
        (await this.searchDocuments()
          .where('extension_name')
          .equals(extName)
          .filter((row) => !folderId || row.folder_id === folderId)
          .count()
          .catch(this.logError)) ?? 0;
    }

    recordPerfMetric({
      kind: 'db',
      name: 'search-document-count',
      durationMs: nowMs() - startedAt,
      value: count,
      tags: { extName, type: args.type, entityType, folderId, sourceKey },
    });
    return count;
  }

  async extGetSearchDocumentFolderFacets(
    extName: string,
    args: { type?: ExtensionType; entityType?: ResultEntityType } = {},
  ): Promise<SearchDocumentFolderFacetSummary> {
    const startedAt = nowMs();
    const entityType = args.entityType ?? entityTypeFromExtensionType(args.type);
    const rev = this.readFolderSourceIndexRevision(extName);
    const cacheKey = `${this.db.name}|${extName}|${entityType}|${rev}`;
    const cached = this.folderFacetCache.get(cacheKey);
    if (cached) {
      return cached;
    }
    const statusCounts: Record<BookmarkFolderStatus, number> = {
      'api-name': 0,
      'id-only': 0,
      none: 0,
    };
    const counters = new Map<string, SearchDocumentFolderFacet>();
    let totalDocuments = 0;

    const collection = entityType
      ? this.searchDocuments().where('[extension_name+entity_type]').equals([extName, entityType])
      : this.searchDocuments().where('extension_name').equals(extName);

    await collection
      .each((row) => {
        totalDocuments += 1;
        const status = getBookmarkFolderStatus(row);
        statusCounts[status] += 1;
        const folderId = String(row.folder_id || '').trim();
        if (!folderId) return;
        const folderName = String(row.folder_name || '').trim();
        const existing = counters.get(folderId);
        if (existing) {
          existing.count += 1;
          if (folderName && existing.status !== 'api-name') {
            existing.label = folderName;
            existing.status = 'api-name';
          }
          return;
        }
        counters.set(folderId, {
          folderId,
          label: folderName || `Folder ${folderId}`,
          count: 1,
          status,
        });
      })
      .catch(this.logError);

    const facets = [...counters.values()].sort((left, right) => {
      if (right.count !== left.count) return right.count - left.count;
      return left.label.localeCompare(right.label);
    });

    recordPerfMetric({
      kind: 'db',
      name: 'search-document-folder-facets',
      durationMs: nowMs() - startedAt,
      value: facets.length,
      tags: { extName, type: args.type, entityType, totalDocuments },
    });

    const summary: SearchDocumentFolderFacetSummary = { totalDocuments, statusCounts, facets };
    this.folderFacetCache.set(cacheKey, summary);
    if (this.folderFacetCache.size > 32) {
      const oldest = this.folderFacetCache.keys().next().value;
      if (oldest !== undefined) this.folderFacetCache.delete(oldest);
    }
    return summary;
  }

  async extGetSearchDocumentFolderCursorPage(
    extName: string,
    args: {
      type?: ExtensionType;
      entityType?: ResultEntityType;
      folderId: string;
      after?: SearchDocumentResultCursor;
      before?: SearchDocumentResultCursor;
      limit?: number;
      order?: 'newest' | 'oldest';
    },
  ): Promise<SearchDocumentCursorPage> {
    const startedAt = nowMs();
    const entityType = args.entityType ?? entityTypeFromExtensionType(args.type);
    const folderId = String(args.folderId || '').trim();
    const limit = Math.max(1, Math.min(1000, Number(args.limit) || 100));
    const order = args.order ?? 'newest';
    if (!entityType || !folderId) {
      return { documents: [], hasBefore: false, hasAfter: false };
    }

    const minKey = [
      extName,
      entityType,
      folderId,
      MIN_TIME_INDEX_KEY,
      MIN_STRING_INDEX_KEY,
    ] as IndexableType[];
    const maxKey = [
      extName,
      entityType,
      folderId,
      MAX_TIME_INDEX_KEY,
      MAX_STRING_INDEX_KEY,
    ] as IndexableType[];
    let lower = minKey;
    let upper = maxKey;
    let includeLower = true;
    let includeUpper = true;
    const cursor = args.after ?? args.before;

    if (cursor) {
      const cursorKey = [
        extName,
        entityType,
        folderId,
        cursor.observedAtMs,
        cursor.documentId,
      ] as IndexableType[];
      if (args.before) {
        if (order === 'newest') {
          lower = cursorKey;
          includeLower = false;
        } else {
          upper = cursorKey;
          includeUpper = false;
        }
      } else if (order === 'newest') {
        upper = cursorKey;
        includeUpper = false;
      } else {
        lower = cursorKey;
        includeLower = false;
      }
    }

    let collection = this.searchDocuments()
      .where('[extension_name+entity_type+folder_id+observed_at_ms+id]')
      .between(lower, upper, includeLower, includeUpper);
    if (order === 'newest') {
      collection = collection.reverse();
    }

    const rows =
      (await collection
        .limit(limit + 1)
        .toArray()
        .catch(this.logError)) ?? [];
    const documents = rows.slice(0, limit);
    const result: SearchDocumentCursorPage = {
      documents,
      cursorBefore: searchDocumentCursorFromRow(documents[0]),
      cursorAfter: searchDocumentCursorFromRow(documents[documents.length - 1]),
      hasBefore: Boolean(args.after || args.before),
      hasAfter: rows.length > limit,
    };

    recordPerfMetric({
      kind: 'db',
      name: 'search-document-folder-cursor-page',
      durationMs: nowMs() - startedAt,
      value: documents.length,
      tags: {
        extName,
        type: args.type,
        entityType,
        folderId,
        limit,
        order,
        hasAfter: result.hasAfter,
      },
    });
    return result;
  }

  async extGetSearchDocumentFolderPage(
    extName: string,
    args: {
      type?: ExtensionType;
      entityType?: ResultEntityType;
      folderId: string;
      offset?: number;
      limit?: number;
      order?: 'newest' | 'oldest';
    },
  ): Promise<SearchDocumentCursorPage> {
    const startedAt = nowMs();
    const entityType = args.entityType ?? entityTypeFromExtensionType(args.type);
    const folderId = String(args.folderId || '').trim();
    const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
    const limit = Math.max(1, Math.min(1000, Number(args.limit) || 100));
    const order = args.order ?? 'newest';
    if (!entityType || !folderId) {
      return { documents: [], hasBefore: false, hasAfter: false };
    }

    const minKey = [
      extName,
      entityType,
      folderId,
      MIN_TIME_INDEX_KEY,
      MIN_STRING_INDEX_KEY,
    ] as IndexableType[];
    const maxKey = [
      extName,
      entityType,
      folderId,
      MAX_TIME_INDEX_KEY,
      MAX_STRING_INDEX_KEY,
    ] as IndexableType[];
    let collection = this.searchDocuments()
      .where('[extension_name+entity_type+folder_id+observed_at_ms+id]')
      .between(minKey, maxKey, true, true);
    if (order === 'newest') {
      collection = collection.reverse();
    }

    const rows =
      (await collection
        .offset(offset)
        .limit(limit + 1)
        .toArray()
        .catch(this.logError)) ?? [];
    const documents = rows.slice(0, limit);
    const result: SearchDocumentCursorPage = {
      documents,
      cursorBefore: searchDocumentCursorFromRow(documents[0]),
      cursorAfter: searchDocumentCursorFromRow(documents[documents.length - 1]),
      hasBefore: offset > 0,
      hasAfter: rows.length > limit,
    };

    recordPerfMetric({
      kind: 'db',
      name: 'search-document-folder-page',
      durationMs: nowMs() - startedAt,
      value: documents.length,
      tags: {
        extName,
        type: args.type,
        entityType,
        folderId,
        offset,
        limit,
        order,
        hasAfter: result.hasAfter,
      },
    });
    return result;
  }

  private searchDocumentHasMedia(row: SearchDocumentRow): boolean {
    return Boolean(
      row.flags_json?.has_media ||
      Number(row.numeric_json?.media_count || 0) > 0 ||
      Number(row.media_flag || 0) > 0,
    );
  }

  private async getSearchDocumentMediaScanRows(
    extName: string,
    entityType: ResultEntityType,
    folderIds: Set<string>,
    order: 'newest' | 'oldest',
  ): Promise<SearchDocumentRow[]> {
    const rows =
      (await this.searchDocuments()
        .where('[extension_name+entity_type]')
        .equals([extName, entityType])
        .filter((row) => {
          if (folderIds.size && !folderIds.has(String(row.folder_id || '').trim())) {
            return false;
          }
          return this.searchDocumentHasMedia(row);
        })
        .toArray()
        .catch(this.logError)) ?? [];
    rows.sort((left, right) => {
      const leftObserved = Number(left.observed_at_ms || 0);
      const rightObserved = Number(right.observed_at_ms || 0);
      if (leftObserved !== rightObserved) {
        return order === 'newest' ? rightObserved - leftObserved : leftObserved - rightObserved;
      }
      return order === 'newest'
        ? String(right.id).localeCompare(String(left.id))
        : String(left.id).localeCompare(String(right.id));
    });
    return rows;
  }

  private async repairSearchDocumentMediaIndexes(rows: SearchDocumentRow[]): Promise<void> {
    const repairs = rows
      .filter(
        (row) =>
          this.searchDocumentHasMedia(row) &&
          (Number(row.media_flag || 0) !== 1 ||
            Number(row.numeric_json?.media_count || 0) <= 0 ||
            row.flags_json?.has_media !== true),
      )
      .map((row) => ({
        ...row,
        media_flag: 1,
        flags_json: {
          ...(row.flags_json ?? {}),
          has_media: true,
        },
        numeric_json: {
          ...(row.numeric_json ?? {}),
          media_count: Math.max(1, Number(row.numeric_json?.media_count || 0)),
        },
      }));
    if (!repairs.length) return;
    await this.upsertSearchDocuments(repairs);
  }

  async extGetSearchDocumentMediaCount(
    extName: string,
    args: {
      entityType?: ResultEntityType;
      folderIds?: string[];
    } = {},
  ) {
    const startedAt = nowMs();
    const entityType = args.entityType ?? 'tweet';
    const folderIds = new Set(
      (args.folderIds ?? []).map((folderId) => folderId.trim()).filter(Boolean),
    );
    const countFromMediaFlag =
      (await this.searchDocuments()
        .where('[extension_name+entity_type+media_flag+observed_at_ms+id]')
        .between(
          [extName, entityType, 1, MIN_TIME_INDEX_KEY, MIN_STRING_INDEX_KEY],
          [extName, entityType, 1, MAX_TIME_INDEX_KEY, MAX_STRING_INDEX_KEY],
          true,
          true,
        )
        .filter((row) => !folderIds.size || folderIds.has(String(row.folder_id || '').trim()))
        .count()
        .catch(this.logError)) ?? 0;
    const fallbackCount =
      (await this.searchDocuments()
        .where('[extension_name+entity_type+numeric_json.media_count+observed_at_ms+id]')
        .between(
          [extName, entityType, 1, MIN_TIME_INDEX_KEY, MIN_STRING_INDEX_KEY],
          [extName, entityType, MAX_TIME_INDEX_KEY, MAX_TIME_INDEX_KEY, MAX_STRING_INDEX_KEY],
          true,
          true,
        )
        .filter((row) => !folderIds.size || folderIds.has(String(row.folder_id || '').trim()))
        .count()
        .catch(this.logError)) ?? 0;
    const scannedRows = await this.getSearchDocumentMediaScanRows(
      extName,
      entityType,
      folderIds,
      'newest',
    );
    const scanCount = scannedRows.length;
    const indexedCount = Math.max(countFromMediaFlag, fallbackCount);
    if (scanCount > indexedCount) {
      await this.repairSearchDocumentMediaIndexes(scannedRows);
    }
    const fallbackMode =
      scanCount > indexedCount
        ? 'legacy_flags_scan'
        : countFromMediaFlag
          ? 'media_flag'
          : fallbackCount
            ? 'numeric_json'
            : 'none';
    const count = Math.max(indexedCount, scanCount);

    recordPerfMetric({
      kind: 'db',
      name: 'search-document-media-count',
      durationMs: nowMs() - startedAt,
      value: count,
      tags: { extName, entityType, folderIds: [...folderIds].join(','), fallbackMode },
    });
    return count;
  }

  async extGetSearchDocumentMediaCursorPage(
    extName: string,
    args: {
      entityType?: ResultEntityType;
      folderIds?: string[];
      after?: SearchDocumentResultCursor;
      before?: SearchDocumentResultCursor;
      offset?: number;
      limit?: number;
      order?: 'newest' | 'oldest';
    } = {},
  ): Promise<SearchDocumentCursorPage> {
    const startedAt = nowMs();
    const entityType = args.entityType ?? 'tweet';
    const folderIds = new Set(
      (args.folderIds ?? []).map((folderId) => folderId.trim()).filter(Boolean),
    );
    const limit = Math.max(1, Math.min(1000, Number(args.limit) || 100));
    const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
    const order = args.order ?? 'newest';

    const minKey = [
      extName,
      entityType,
      1,
      MIN_TIME_INDEX_KEY,
      MIN_STRING_INDEX_KEY,
    ] as IndexableType[];
    const maxKey = [
      extName,
      entityType,
      1,
      MAX_TIME_INDEX_KEY,
      MAX_STRING_INDEX_KEY,
    ] as IndexableType[];
    let lower = minKey;
    let upper = maxKey;
    let includeLower = true;
    let includeUpper = true;
    const cursor = args.after ?? args.before;

    if (cursor) {
      const cursorKey = [
        extName,
        entityType,
        1,
        cursor.observedAtMs,
        cursor.documentId,
      ] as IndexableType[];
      if (args.before) {
        if (order === 'newest') {
          lower = cursorKey;
          includeLower = false;
        } else {
          upper = cursorKey;
          includeUpper = false;
        }
      } else if (order === 'newest') {
        upper = cursorKey;
        includeUpper = false;
      } else {
        lower = cursorKey;
        includeLower = false;
      }
    }

    let collection = this.searchDocuments()
      .where('[extension_name+entity_type+media_flag+observed_at_ms+id]')
      .between(lower, upper, includeLower, includeUpper)
      .filter((row) => !folderIds.size || folderIds.has(String(row.folder_id || '').trim()));
    if (order === 'newest') {
      collection = collection.reverse();
    }

    let usedFallback = false;
    let rows =
      (await collection
        .offset(cursor ? 0 : offset)
        .limit(limit + 1)
        .toArray()
        .catch(this.logError)) ?? [];
    if (!rows.length && !cursor) {
      usedFallback = true;
      const fallbackMinKey = [
        extName,
        entityType,
        1,
        MIN_TIME_INDEX_KEY,
        MIN_STRING_INDEX_KEY,
      ] as IndexableType[];
      const fallbackMaxKey = [
        extName,
        entityType,
        MAX_TIME_INDEX_KEY,
        MAX_TIME_INDEX_KEY,
        MAX_STRING_INDEX_KEY,
      ] as IndexableType[];
      let fallbackCollection = this.searchDocuments()
        .where('[extension_name+entity_type+numeric_json.media_count+observed_at_ms+id]')
        .between(fallbackMinKey, fallbackMaxKey, true, true)
        .filter((row) => !folderIds.size || folderIds.has(String(row.folder_id || '').trim()));
      if (order === 'newest') {
        fallbackCollection = fallbackCollection.reverse();
      }
      rows =
        (await fallbackCollection
          .offset(offset)
          .limit(limit + 1)
          .toArray()
          .catch(this.logError)) ?? [];
    }
    const fallbackMode = usedFallback ? 'numeric_json' : 'media_flag';
    const documents = rows.slice(0, limit);
    const result: SearchDocumentCursorPage = {
      documents,
      cursorBefore: searchDocumentCursorFromRow(documents[0]),
      cursorAfter: searchDocumentCursorFromRow(documents[documents.length - 1]),
      hasBefore: Boolean(args.after || args.before || offset > 0),
      hasAfter: rows.length > limit,
    };

    recordPerfMetric({
      kind: 'db',
      name: 'search-document-media-cursor-page',
      durationMs: nowMs() - startedAt,
      value: documents.length,
      tags: {
        extName,
        entityType,
        folderIds: [...folderIds].join(','),
        offset: cursor ? 0 : offset,
        limit,
        order,
        hasAfter: result.hasAfter,
        fallback: usedFallback,
        fallbackMode,
      },
    });
    return result;
  }

  async searchDocumentsForSource(sourceKey: string, entityType?: SearchDocumentRow['entity_type']) {
    const rows = await this.searchDocuments()
      .where('source_key')
      .equals(sourceKey)
      .toArray()
      .catch(this.logError);
    if (!rows) return [];
    return entityType ? rows.filter((row) => row.entity_type === entityType) : rows;
  }

  async bundleList() {
    return this.importedBundles().orderBy('updatedAt').reverse().toArray().catch(this.logError);
  }

  async bundleGet(bundleId: string) {
    return this.importedBundles().get(bundleId).catch(this.logError);
  }

  async bundleGetCollections(bundleId: string) {
    return this.importedBundleCollections()
      .where('bundle_id')
      .equals(bundleId)
      .toArray()
      .catch(this.logError);
  }

  async bundleGetItems(bundleId: string, limit = 5000) {
    return this.importedBundleItems()
      .where('bundle_id')
      .equals(bundleId)
      .limit(limit)
      .toArray()
      .catch(this.logError);
  }

  async bundleGetSnapshots(bundleId: string, limit = 5000) {
    return this.importedEntitySnapshots()
      .where('bundle_id')
      .equals(bundleId)
      .limit(limit)
      .toArray()
      .catch(this.logError);
  }

  async bundleGetSnapshotCount(bundleId: string, kind?: ImportedEntitySnapshot['kind']) {
    if (kind) {
      return this.importedEntitySnapshots()
        .where('[bundle_id+kind]')
        .equals([bundleId, kind])
        .count()
        .catch(this.logError);
    }
    return this.importedEntitySnapshots()
      .where('bundle_id')
      .equals(bundleId)
      .count()
      .catch(this.logError);
  }

  async bundleGetSnapshotPage(
    bundleId: string,
    args: {
      kind?: ImportedEntitySnapshot['kind'];
      offset?: number;
      limit?: number;
      order?: 'newest' | 'oldest';
    } = {},
  ) {
    const offset = Math.max(0, Number(args.offset || 0));
    const limit = Math.max(1, Number(args.limit || 5000));
    const rows = args.kind
      ? await this.importedEntitySnapshots()
          .where('[bundle_id+kind]')
          .equals([bundleId, args.kind])
          .toArray()
          .catch(this.logError)
      : await this.importedEntitySnapshots()
          .where('bundle_id')
          .equals(bundleId)
          .toArray()
          .catch(this.logError);

    return (rows ?? [])
      .sort((left, right) => {
        const leftTime = Number(left.observed_at || left.created_at || left.updated_at || 0);
        const rightTime = Number(right.observed_at || right.created_at || right.updated_at || 0);
        if (leftTime !== rightTime) {
          return args.order === 'oldest' ? leftTime - rightTime : rightTime - leftTime;
        }
        return right.id.localeCompare(left.id);
      })
      .slice(offset, offset + limit);
  }

  async bundleGetSnapshotsByIds(snapshotIds: string[]) {
    const ids = this.normalizeDataKeys(snapshotIds);
    if (!ids.length) return [];
    return this.importedEntitySnapshots()
      .bulkGet(ids)
      .then((rows) => rows.filter((row): row is ImportedEntitySnapshot => !!row))
      .catch(this.logError);
  }

  async bundleSearchSnapshots(bundleId: string, query: string, limit = 5000) {
    const normalized = query.trim().toLowerCase();
    const table = this.importedEntitySnapshots().where('bundle_id').equals(bundleId);
    if (!normalized) {
      return table.limit(limit).toArray().catch(this.logError);
    }
    return table
      .filter((snapshot) =>
        String(snapshot.search_text || '')
          .toLowerCase()
          .includes(normalized),
      )
      .limit(limit)
      .toArray()
      .catch(this.logError);
  }

  /*
|--------------------------------------------------------------------------
| Write Methods for Extensions
|--------------------------------------------------------------------------
*/

  async extAddTweets(extName: string, tweets: Tweet[], mirrorScopes?: TweetCaptureMirrorScope[]) {
    const normalizedTweets = this.normalizeRowsByRestId(tweets);
    if (!normalizedTweets.length) {
      return;
    }

    const addIntoBatch = (batch: PendingTweetFlush) => {
      let extIds = batch.capturesByExt.get(extName);
      if (!extIds) {
        extIds = new Set<string>();
        batch.capturesByExt.set(extName, extIds);
      }

      for (let i = 0; i < normalizedTweets.length; i += 1) {
        const tweet = normalizedTweets[i]!;
        const id = tweet.rest_id;
        const existing = batch.tweetsById.get(id);
        batch.tweetsById.set(id, existing ? mergeTweetMetadata(existing, tweet) : tweet);
        extIds.add(id);
      }

      if (mirrorScopes && mirrorScopes.length) {
        for (let m = 0; m < mirrorScopes.length; m += 1) {
          const scope = mirrorScopes[m];
          if (!scope?.extName || scope.extName === extName) continue;
          let mirrorSet = batch.capturesByExt.get(scope.extName);
          if (!mirrorSet) {
            mirrorSet = new Set<string>();
            batch.capturesByExt.set(scope.extName, mirrorSet);
          }
          if (scope.tweetIds) {
            for (let k = 0; k < scope.tweetIds.length; k += 1) {
              const tid = String(scope.tweetIds[k] || '').trim();
              if (tid) mirrorSet.add(tid);
            }
          } else {
            for (let k = 0; k < normalizedTweets.length; k += 1) {
              mirrorSet.add(normalizedTweets[k]!.rest_id);
            }
          }
        }
      }
    };

    // If a tweet batch is already queued behind an in-flight IndexedDB write,
    // coalesce directly into it in memory instead of queuing another transaction.
    if (this.pendingTweetFlush) {
      addIntoBatch(this.pendingTweetFlush);
      await this.pendingTweetFlush.promise;
      return;
    }

    const batch: PendingTweetFlush = {
      tweetsById: new Map<string, Tweet>(),
      capturesByExt: new Map<string, Set<string>>(),
      localIngestSource: extName,
      promise: Promise.resolve(),
    };
    addIntoBatch(batch);
    this.pendingTweetFlush = batch;

    batch.promise = this.enqueueWrite('extAddTweets', async () => {
      // Seal this batch as soon as it starts executing so subsequent scroll bursts
      // coalesce into the next batch instead of mutating this one mid-transaction.
      if (this.pendingTweetFlush === batch) {
        this.pendingTweetFlush = null;
      }

      const batchTweets = [...batch.tweetsById.values()];
      if (!batchTweets.length) return;

      const now = Date.now();
      const captures: Capture[] = [];
      for (const [targetExt, idSet] of batch.capturesByExt) {
        for (const tweetId of idSet) {
          captures.push({
            id: `${targetExt}-${tweetId}`,
            extension: targetExt,
            type: ExtensionType.TWEET,
            data_key: tweetId,
            created_at: now,
          });
        }
      }

      let mergedTweets: Tweet[] = [];
      let bumpedQuotedOriginals: Tweet[] = [];
      let changedTweetCount = 0;
      const mutatedExtKeys = new Map<string, string[]>();

      await this.db.transaction(
        'rw',
        this.tweets(),
        this.captures(),
        this.searchDocuments(),
        async () => {
          const putResult = await this.putMergedTweetsDetailed(batchTweets);
          mergedTweets = putResult.merged;
          changedTweetCount = putResult.writtenCount;

          // Differential capture write: skip captures that already exist so scrolling past
          // previously-seen tweets does zero unnecessary IndexedDB B-tree churn.
          const newCaptures = await this.filterNewCaptures(captures);
          if (newCaptures.length) {
            await this.bulkPutInChunks(this.captures(), newCaptures);
          }

          // Differential search_documents write: skip rows whose doc_hash + indexed fields
          // are identical (avoids 24 B-tree index delete+insert operations per unchanged row).
          const candidateSearchDocs = this.buildTweetSearchDocumentsForExtensions(
            mergedTweets,
            batch.capturesByExt,
            now,
          );
          const changedSearchDocs = await this.filterChangedSearchDocuments(candidateSearchDocs);
          if (changedSearchDocs.length) {
            await this.bulkPutInChunks(this.searchDocuments(), changedSearchDocs);
          }

          // When newly-bookmarked tweets quote another previously-bookmarked tweet,
          // bump the original tweet's recency timestamp so its media surfaces first in search.
          const bookmarkedIdsInBatch = batch.capturesByExt.get('BookmarksModule');
          if (bookmarkedIdsInBatch?.size) {
            const newBookmarkIdSet = new Set(
              newCaptures
                .filter((cap) => cap.extension === 'BookmarksModule')
                .map((cap) => cap.data_key),
            );
            const bookmarkedTweetsInBatch = mergedTweets.filter((tweet) =>
              bookmarkedIdsInBatch.has(tweet.rest_id),
            );
            bumpedQuotedOriginals = await this.bumpQuotedBookmarkedOriginals(
              bookmarkedTweetsInBatch,
              newBookmarkIdSet,
              now,
            );
            if (bumpedQuotedOriginals.length) {
              const bumpedIds = bumpedQuotedOriginals.map((tweet) => tweet.rest_id);
              const existingBmKeys = mutatedExtKeys.get('BookmarksModule') ?? [];
              mutatedExtKeys.set('BookmarksModule', [
                ...new Set([...existingBmKeys, ...bumpedIds]),
              ]);
            }
          }

          if (changedTweetCount > 0) {
            for (const [targetExt, idSet] of batch.capturesByExt) {
              const prev = mutatedExtKeys.get(targetExt) ?? [];
              mutatedExtKeys.set(targetExt, [...new Set([...prev, ...idSet])]);
            }
          } else {
            for (let i = 0; i < newCaptures.length; i += 1) {
              const cap = newCaptures[i]!;
              const list = mutatedExtKeys.get(cap.extension);
              if (list) list.push(cap.data_key);
              else mutatedExtKeys.set(cap.extension, [cap.data_key]);
            }
            for (let i = 0; i < changedSearchDocs.length; i += 1) {
              const doc = changedSearchDocs[i]!;
              const ext = doc.extension_name || '';
              if (!ext || mutatedExtKeys.has(ext)) continue;
              mutatedExtKeys.set(ext, [...(batch.capturesByExt.get(ext) ?? [doc.entity_id])]);
            }
          }
        },
      );

      if (changedTweetCount > 0 || mutatedExtKeys.size > 0) {
        enqueueLocalIngestTweets(batch.localIngestSource, mergedTweets);
      }
      if (bumpedQuotedOriginals.length > 0) {
        enqueueLocalIngestTweets('BookmarksModule', bumpedQuotedOriginals);
      }
      this.mergeTweetsIntoAuthorDirectory(mergedTweets);

      for (const [targetExt, keys] of mutatedExtKeys) {
        await this.invalidateCaptureIndexPages(targetExt, ExtensionType.TWEET);
        await this.invalidateFolderSourceIndexPages(targetExt);

        emitDatabaseMutation({
          extension: targetExt,
          operation: 'extAddTweets',
          count: keys.length,
          keys,
        });
        this.scheduleCaptureCountSnapshot(targetExt);
      }
    });

    await batch.promise;
  }

  async extAddUsers(extName: string, users: User[]) {
    const normalizedUsers = this.normalizeRowsByRestId(users);
    if (!normalizedUsers.length) {
      return;
    }

    const addIntoBatch = (batch: PendingUserFlush) => {
      let extIds = batch.capturesByExt.get(extName);
      if (!extIds) {
        extIds = new Set<string>();
        batch.capturesByExt.set(extName, extIds);
      }
      for (let i = 0; i < normalizedUsers.length; i += 1) {
        const user = normalizedUsers[i]!;
        batch.usersById.set(user.rest_id, user);
        extIds.add(user.rest_id);
      }
    };

    if (this.pendingUserFlush) {
      addIntoBatch(this.pendingUserFlush);
      await this.pendingUserFlush.promise;
      return;
    }

    const batch: PendingUserFlush = {
      usersById: new Map<string, User>(),
      capturesByExt: new Map<string, Set<string>>(),
      localIngestSource: extName,
      promise: Promise.resolve(),
    };
    addIntoBatch(batch);
    this.pendingUserFlush = batch;

    batch.promise = this.enqueueWrite('extAddUsers', async () => {
      if (this.pendingUserFlush === batch) {
        this.pendingUserFlush = null;
      }

      const batchUsers = [...batch.usersById.values()];
      if (!batchUsers.length) return;

      const now = Date.now();
      const captures: Capture[] = [];
      const documents: SearchDocumentRow[] = [];
      for (const [targetExt, idSet] of batch.capturesByExt) {
        const extUsers: User[] = [];
        for (const userId of idSet) {
          captures.push({
            id: `${targetExt}-${userId}`,
            extension: targetExt,
            type: ExtensionType.USER,
            data_key: userId,
            created_at: now,
          });
          const user = batch.usersById.get(userId);
          if (user) extUsers.push(user);
        }
        if (extUsers.length) {
          documents.push(...this.buildUserSearchDocuments(targetExt, extUsers));
        }
      }

      let mutatedUsers = false;
      const mutatedExtKeys = new Map<string, string[]>();
      await this.db.transaction(
        'rw',
        this.users(),
        this.captures(),
        this.searchDocuments(),
        async () => {
          await this.putUsers(batchUsers);
          mutatedUsers = true;
          const newCaptures = await this.filterNewCaptures(captures);
          if (newCaptures.length) {
            await this.bulkPutInChunks(this.captures(), newCaptures);
          }
          const changedDocs = await this.filterChangedSearchDocuments(documents);
          if (changedDocs.length) {
            await this.bulkPutInChunks(this.searchDocuments(), changedDocs);
          }
          for (const [targetExt, idSet] of batch.capturesByExt) {
            mutatedExtKeys.set(targetExt, [...idSet]);
          }
        },
      );

      if (mutatedUsers) {
        enqueueLocalIngestUsers(batch.localIngestSource, batchUsers);
      }
      this.mergeUsersIntoAuthorDirectory(batchUsers);

      for (const [targetExt, keys] of mutatedExtKeys) {
        await this.invalidateCaptureIndexPages(targetExt, ExtensionType.USER);
        await this.invalidateFolderSourceIndexPages(targetExt);

        emitDatabaseMutation({
          extension: targetExt,
          operation: 'extAddUsers',
          count: keys.length,
          keys,
        });
        this.scheduleCaptureCountSnapshot(targetExt);
      }
    });

    await batch.promise;
  }

  async extAddCustomCaptures(
    extName: string,
    items: Array<{ id: string; data_key: string; created_at?: number }>,
  ) {
    if (!items.length) {
      return;
    }

    const captures: Capture[] = [];
    for (const item of items) {
      const id = String(item.id || '').trim();
      const dataKey = String(item.data_key || '').trim();
      if (!id || !dataKey) {
        continue;
      }
      captures.push({
        id: `${extName}-${id}`,
        extension: extName,
        type: ExtensionType.CUSTOM,
        data_key: dataKey,
        created_at: Number(item.created_at) || Date.now(),
      });
    }

    if (!captures.length) {
      return;
    }

    await this.enqueueWrite('extAddCustomCaptures', async () => {
      await this.db.transaction('rw', this.captures(), async () => {
        await this.bulkPutInChunks(this.captures(), captures);
      });
      await this.invalidateCaptureIndexPages(extName, ExtensionType.CUSTOM);
      emitDatabaseMutation({
        extension: extName,
        operation: 'extAddCustomCaptures',
        count: captures.length,
        keys: captures.map((capture) => capture.data_key),
      });
      void this.publishCaptureCountSnapshot(extName);
    });
  }

  async extAddSocialEdges(extName: string, edges: SocialEdge[]) {
    const normalized = edges
      .map((edge) => ({
        ...edge,
        extension: extName,
        observed_at: Number(edge.observed_at) || Date.now(),
      }))
      .filter(
        (edge) => edge.subject_user_id && edge.related_user_id && edge.relation_type && edge.id,
      );

    if (!normalized.length) {
      return;
    }

    await this.enqueueWrite('extAddSocialEdges', async () => {
      await this.db.transaction('rw', this.socialEdges(), async () => {
        await this.bulkPutInChunks(this.socialEdges(), normalized);
      });
      emitDatabaseMutation({
        extension: extName,
        operation: 'extAddSocialEdges',
        count: normalized.length,
        keys: normalized.map((edge) => edge.id),
      });
    });
  }

  async extAddTweetCaptureIds(
    extName: string,
    tweetIds: string[],
    mutateExisting?: (tweet: Tweet) => Tweet,
  ) {
    const ids = this.normalizeDataKeys(tweetIds);
    if (!ids.length) {
      return;
    }

    await this.enqueueWrite('extAddTweetCaptureIds', async () => {
      let didWriteAny = false;
      let syncedRows: Tweet[] = [];
      let bumpedQuotedOriginals: Tweet[] = [];
      await this.db.transaction(
        'rw',
        this.tweets(),
        this.captures(),
        this.searchDocuments(),
        async () => {
          const existingRows: Tweet[] = [];
          for (const chunk of chunkArray(ids, DB_WRITE_CHUNK_SIZE)) {
            const loaded = await this.tweets().bulkGet(chunk);
            for (let i = 0; i < loaded.length; i += 1) {
              const row = loaded[i];
              if (row) existingRows.push(row);
            }
          }

          let rowsForSearchDocs = existingRows;
          if (mutateExisting && existingRows.length) {
            rowsForSearchDocs = existingRows.map((row) => mutateExisting(row));
            await this.bulkPutInChunks(this.tweets(), rowsForSearchDocs);
            didWriteAny = true;
          }
          syncedRows = rowsForSearchDocs;

          const now = Date.now();
          const candidateCaptures: Capture[] = ids.map((tweetId) => ({
            id: `${extName}-${tweetId}`,
            extension: extName,
            type: ExtensionType.TWEET,
            data_key: tweetId,
            created_at: now,
          }));
          const newCaptures = await this.filterNewCaptures(candidateCaptures);
          if (newCaptures.length) {
            await this.bulkPutInChunks(this.captures(), newCaptures);
            didWriteAny = true;
          }

          const candidateDocs = this.buildTweetSearchDocuments(extName, rowsForSearchDocs);
          const changedDocs = await this.filterChangedSearchDocuments(candidateDocs);
          if (changedDocs.length) {
            await this.bulkPutInChunks(this.searchDocuments(), changedDocs);
            didWriteAny = true;
          }

          if (extName === 'BookmarksModule' && rowsForSearchDocs.length) {
            // Explicit user bookmark click / folder assignment: always treat as fresh interaction.
            const freshIds = new Set(rowsForSearchDocs.map((row) => row.rest_id));
            bumpedQuotedOriginals = await this.bumpQuotedBookmarkedOriginals(
              rowsForSearchDocs,
              freshIds,
              now,
            );
            if (bumpedQuotedOriginals.length) {
              didWriteAny = true;
            }
          }
        },
      );
      if (didWriteAny) {
        if (syncedRows.length) {
          enqueueLocalIngestTweets(extName, syncedRows);
        }
        if (bumpedQuotedOriginals.length) {
          enqueueLocalIngestTweets('BookmarksModule', bumpedQuotedOriginals);
        }
        const mutatedKeys = [
          ...new Set([...ids, ...bumpedQuotedOriginals.map((tweet) => tweet.rest_id)]),
        ];
        await this.invalidateCaptureIndexPages(extName, ExtensionType.TWEET);
        await this.invalidateFolderSourceIndexPages(extName);
        emitDatabaseMutation({
          extension: extName,
          operation: 'extAddTweetCaptureIds',
          count: mutatedKeys.length,
          keys: mutatedKeys,
        });
        this.scheduleCaptureCountSnapshot(extName);
      }
    });
  }

  /**
   * When a bookmarked tweet quote-tweets another tweet that was already bookmarked,
   * bump the original tweet's "last seen / bookmarked" timestamps and mark
   * `__quote_revisit_at_ms` so the original tweet (especially if it carries media)
   * rises to the front of search results.
   */
  private async bumpQuotedBookmarkedOriginals(
    citingTweets: Tweet[],
    freshBookmarkIds: Set<string>,
    now: number,
  ): Promise<Tweet[]> {
    const bumpRequests = new Map<string, { citingId: string; bumpMs: number }>();
    for (let i = 0; i < citingTweets.length; i += 1) {
      const tweet = citingTweets[i]!;
      const citingId = String(tweet.rest_id || '').trim();
      if (!citingId) continue;
      const quotedId = extractQuotedTweetId(tweet);
      if (!quotedId || quotedId === citingId) continue;

      const obj = tweet as unknown as Record<string, unknown>;
      const explicitBookmarkedAt = Number(obj.__bookmarked_at_ms || 0) || 0;
      const isFresh = freshBookmarkIds.has(citingId);
      const bumpMs = isFresh ? Math.max(explicitBookmarkedAt, now) : explicitBookmarkedAt;
      if (bumpMs <= 0) continue;

      const prev = bumpRequests.get(quotedId);
      if (!prev || bumpMs > prev.bumpMs) {
        bumpRequests.set(quotedId, { citingId, bumpMs });
      }
    }

    if (!bumpRequests.size) {
      return [];
    }

    const quotedIds = [...bumpRequests.keys()];
    const existingOriginals = await this.tweets().bulkGet(quotedIds);
    const captureKeys = quotedIds.map((id) => `BookmarksModule-${id}`);
    const existingBookmarkCaptures = await this.captures().bulkGet(captureKeys);

    const updatedOriginals: Tweet[] = [];
    for (let i = 0; i < quotedIds.length; i += 1) {
      const quotedId = quotedIds[i]!;
      const original = existingOriginals[i];
      if (!original) continue;

      const origObj = original as unknown as Record<string, unknown>;
      const isAlreadyBookmarked =
        Boolean(existingBookmarkCaptures[i]) ||
        Boolean(original.legacy?.bookmarked) ||
        Boolean(origObj.__bookmark_folder_id);
      if (!isAlreadyBookmarked) continue;

      const req = bumpRequests.get(quotedId)!;
      const prevRevisitIds = Array.isArray(origObj.__quote_revisit_ids)
        ? (origObj.__quote_revisit_ids as unknown[]).map((id) => String(id || ''))
        : [];
      const prevRevisitAt = Number(origObj.__quote_revisit_at_ms || 0) || 0;
      if (prevRevisitIds.includes(req.citingId) && req.bumpMs <= prevRevisitAt) {
        continue;
      }

      const prevPriv = isObjectRecord(origObj.twe_private_fields) ? origObj.twe_private_fields : {};
      const nextRevisitAt = Math.max(prevRevisitAt, req.bumpMs);
      const nextBookmarkedAt = Math.max(
        Number(origObj.__bookmarked_at_ms || 0) || 0,
        nextRevisitAt,
      );
      const nextUpdatedAt = Math.max(Number(prevPriv.updated_at || 0) || 0, nextRevisitAt);
      const nextRevisitIds = mergeStringIdList(
        prevRevisitIds,
        [req.citingId],
        MAX_QUOTE_REVISIT_IDS,
      );

      updatedOriginals.push({
        ...original,
        __bookmarked_at_ms: nextBookmarkedAt,
        __quote_revisit_at_ms: nextRevisitAt,
        __quote_revisit_ids: nextRevisitIds,
        twe_private_fields: {
          ...prevPriv,
          updated_at: nextUpdatedAt,
        },
      } as unknown as Tweet);
    }

    if (!updatedOriginals.length) {
      return [];
    }

    await this.bulkPutInChunks(this.tweets(), updatedOriginals);
    const updatedSearchDocs = this.buildTweetSearchDocuments('BookmarksModule', updatedOriginals);
    const changedSearchDocs = await this.filterChangedSearchDocuments(updatedSearchDocs);
    if (changedSearchDocs.length) {
      await this.bulkPutInChunks(this.searchDocuments(), changedSearchDocs);
    }
    return updatedOriginals;
  }

  async extBackfillTweetCapturesFromAllTweets(extName: string) {
    const existingCount = await this.extGetCaptureCount(extName);
    if (existingCount) {
      return;
    }

    const keys = await this.tweets()
      .toCollection()
      .primaryKeys()
      .then((items) => items.map((item) => String(item || '')).filter(Boolean))
      .catch(this.logError);

    if (!keys?.length) {
      return;
    }

    await this.extAddTweetCaptureIds(extName, keys);
  }

  async extRemoveTweetCaptureIds(
    extName: string,
    tweetIds: string[],
    mutateExisting?: (tweet: Tweet) => Tweet,
  ) {
    const ids = this.normalizeDataKeys(tweetIds);
    if (!ids.length) {
      return;
    }

    await this.db
      .transaction('rw', this.tweets(), this.captures(), this.searchDocuments(), async () => {
        if (mutateExisting) {
          const existingRows = await this.tweets().where('rest_id').anyOf(ids).toArray();
          if (existingRows.length) {
            await this.tweets().bulkPut(existingRows.map((row) => mutateExisting(row)));
          }
        }

        await this.captures().bulkDelete(ids.map((tweetId) => `${extName}-${tweetId}`));
        await this.searchDocuments().bulkDelete(
          ids.map((tweetId) => `live:${extName}:tweet:${tweetId}`),
        );
      })
      .catch(this.logError);
    await this.invalidateCaptureIndexPages(extName, ExtensionType.TWEET);
    await this.invalidateFolderSourceIndexPages(extName);

    emitDatabaseMutation({
      extension: extName,
      operation: 'extRemoveTweetCaptureIds',
      count: ids.length,
      keys: ids,
    });
    void this.publishCaptureCountSnapshot(extName);
  }

  async extAddUserCaptureIds(
    extName: string,
    userIds: string[],
    mutateExisting?: (user: User) => User,
  ) {
    const ids = this.normalizeDataKeys(userIds);
    if (!ids.length) {
      return;
    }

    await this.db
      .transaction('rw', this.users(), this.captures(), this.searchDocuments(), async () => {
        let existingRows: User[] = [];
        if (mutateExisting) {
          existingRows = await this.users().where('rest_id').anyOf(ids).toArray();
          if (existingRows.length) {
            await this.users().bulkPut(existingRows.map((row) => mutateExisting(row)));
          }
        } else {
          existingRows = await this.users().where('rest_id').anyOf(ids).toArray();
        }

        await this.captures().bulkPut(
          ids.map((userId) => ({
            id: `${extName}-${userId}`,
            extension: extName,
            type: ExtensionType.USER,
            data_key: userId,
            created_at: Date.now(),
          })),
        );
        await this.searchDocuments().bulkPut(this.buildUserSearchDocuments(extName, existingRows));
      })
      .catch(this.logError);
    await this.invalidateCaptureIndexPages(extName, ExtensionType.USER);
    await this.invalidateFolderSourceIndexPages(extName);

    emitDatabaseMutation({
      extension: extName,
      operation: 'extAddUserCaptureIds',
      count: ids.length,
      keys: ids,
    });
    void this.publishCaptureCountSnapshot(extName);
  }

  async extRemoveUserCaptureIds(
    extName: string,
    userIds: string[],
    mutateExisting?: (user: User) => User,
  ) {
    const ids = this.normalizeDataKeys(userIds);
    if (!ids.length) {
      return;
    }

    await this.db
      .transaction('rw', this.users(), this.captures(), this.searchDocuments(), async () => {
        if (mutateExisting) {
          const existingRows = await this.users().where('rest_id').anyOf(ids).toArray();
          if (existingRows.length) {
            await this.users().bulkPut(existingRows.map((row) => mutateExisting(row)));
          }
        }

        await this.captures().bulkDelete(ids.map((userId) => `${extName}-${userId}`));
        await this.searchDocuments().bulkDelete(
          ids.map((userId) => `live:${extName}:user:${userId}`),
        );
      })
      .catch(this.logError);
    await this.invalidateCaptureIndexPages(extName, ExtensionType.USER);
    await this.invalidateFolderSourceIndexPages(extName);

    emitDatabaseMutation({
      extension: extName,
      operation: 'extRemoveUserCaptureIds',
      count: ids.length,
      keys: ids,
    });
    void this.publishCaptureCountSnapshot(extName);
  }

  async bundlePutImportBatch(args: {
    bundle: ImportedBundle;
    collections?: ImportedBundleCollection[];
    items?: ImportedBundleItem[];
    snapshots?: ImportedEntitySnapshot[];
    report?: ImportedBundleImportReport;
  }) {
    const now = Date.now();
    const bundle = {
      ...args.bundle,
      updatedAt: now,
    };

    await this.db
      .transaction(
        'rw',
        [
          this.importedBundles(),
          this.importedBundleCollections(),
          this.importedBundleItems(),
          this.importedEntitySnapshots(),
          this.importedBundleImportReports(),
          this.searchDocuments(),
        ],
        async () => {
          await this.importedBundles().put(bundle);
          if (args.collections?.length) {
            await this.importedBundleCollections().bulkPut(args.collections);
          }
          if (args.items?.length) {
            await this.importedBundleItems().bulkPut(args.items);
          }
          if (args.snapshots?.length) {
            await this.importedEntitySnapshots().bulkPut(args.snapshots);
            await this.searchDocuments().bulkPut(
              this.buildImportedSnapshotSearchDocuments(bundle.id, args.snapshots),
            );
          }
          if (args.report) {
            await this.importedBundleImportReports().put(args.report);
          }
        },
      )
      .catch(this.logError);
    await this.invalidateFolderSourceIndexPages();

    emitDatabaseMutation({
      operation: 'bundlePutImportBatch',
      count: args.snapshots?.length ?? 0,
      keys: [bundle.id],
    });
  }

  async bundleMarkReady(bundleId: string) {
    await this.importedBundles()
      .update(bundleId, {
        status: 'ready',
        updatedAt: Date.now(),
      } satisfies Partial<ImportedBundle>)
      .catch(this.logError);
    emitDatabaseMutation({ operation: 'bundleMarkReady', keys: [bundleId] });
  }

  async bundleMarkFailed(bundleId: string, error: string) {
    await this.importedBundles()
      .update(bundleId, {
        status: 'failed',
        error,
        updatedAt: Date.now(),
      } satisfies Partial<ImportedBundle>)
      .catch(this.logError);
    emitDatabaseMutation({ operation: 'bundleMarkFailed', keys: [bundleId] });
  }

  /*
|--------------------------------------------------------------------------
| Delete Methods for Extensions
|--------------------------------------------------------------------------
*/

  async extClearCaptures(extName: string) {
    const captures = await this.extGetCaptures(extName);
    if (!captures) {
      return;
    }
    const result = await this.db
      .transaction('rw', this.captures(), this.searchDocuments(), async () => {
        const deleted = await this.captures().bulkDelete(captures.map((capture) => capture.id));
        const searchDocIds = captures
          .map((capture) => {
            if (capture.type === ExtensionType.TWEET) {
              return `live:${extName}:tweet:${capture.data_key}`;
            }
            if (capture.type === ExtensionType.USER) {
              return `live:${extName}:user:${capture.data_key}`;
            }
            return '';
          })
          .filter(Boolean);
        if (searchDocIds.length) {
          await this.searchDocuments().bulkDelete(searchDocIds);
        }
        return deleted;
      })
      .catch(this.logError);
    emitDatabaseMutation({
      extension: extName,
      operation: 'extClearCaptures',
      count: captures.length,
      keys: captures.map((capture) => capture.data_key),
    });
    await this.invalidateCaptureIndexPages(extName);
    await this.invalidateFolderSourceIndexPages(extName);
    void this.publishCaptureCountSnapshot(extName);
    return result;
  }

  async extBackfillRecentBookmarkFolderName(
    extName: string,
    folderId: string,
    folderName: string,
    options: BookmarkFolderNameBackfillOptions = {},
  ): Promise<BookmarkFolderNameBackfillSummary> {
    if (!extName || !folderId || !folderName) {
      return { candidates: 0, inspected: 0, updated: 0 };
    }

    const candidateLimit = Math.max(1, Math.min(1000, Number(options.candidateLimit) || 250));
    const recentCaptureScanLimit = Math.max(
      100,
      Math.min(5000, Number(options.recentCaptureScanLimit) || 1800),
    );

    const candidateIds = new Set<string>();
    for (const id of options.candidateTweetIds || []) {
      if (typeof id !== 'string') continue;
      const normalized = id.trim();
      if (!normalized) continue;
      candidateIds.add(normalized);
      if (candidateIds.size >= candidateLimit) break;
    }

    if (candidateIds.size < candidateLimit) {
      const recent = await this.captures()
        .orderBy('created_at')
        .reverse()
        .limit(recentCaptureScanLimit)
        .toArray()
        .catch(this.logError);

      for (const row of recent || []) {
        if (row?.extension !== extName || row?.type !== ExtensionType.TWEET) {
          continue;
        }

        const normalized = String(row?.data_key || '').trim();
        if (!normalized || candidateIds.has(normalized)) {
          continue;
        }

        candidateIds.add(normalized);
        if (candidateIds.size >= candidateLimit) {
          break;
        }
      }
    }

    if (!candidateIds.size) {
      return { candidates: 0, inspected: 0, updated: 0 };
    }

    const candidateArray = [...candidateIds];

    const result = await this.db
      .transaction('rw', this.tweets(), this.searchDocuments(), async () => {
        const rows = await this.tweets().where('rest_id').anyOf(candidateArray).toArray();

        const updates: Tweet[] = [];
        for (const row of rows) {
          const current = row as unknown as Record<string, unknown>;
          if (String(current.__bookmark_folder_id || '') !== folderId) {
            continue;
          }

          const currentName = String(current.__bookmark_folder_name || '');
          const currentSource = String(current.__bookmark_folder_name_source || '');
          if (currentName === folderName && currentSource === 'api') {
            continue;
          }

          updates.push({
            ...row,
            ...({
              __bookmark_folder_name: folderName,
              __bookmark_folder_name_source: 'api',
            } as unknown as Partial<Tweet>),
          } as Tweet);
        }

        if (updates.length) {
          await this.tweets().bulkPut(updates);
          await this.searchDocuments().bulkPut(this.buildTweetSearchDocuments(extName, updates));
          emitDatabaseMutation({
            extension: extName,
            operation: 'bookmarkFolderNameBackfill',
          });
        }

        return {
          candidates: candidateArray.length,
          inspected: rows.length,
          updated: updates.length,
        };
      })
      .catch((error) => {
        this.logError(error);
        return {
          candidates: candidateArray.length,
          inspected: 0,
          updated: 0,
        };
      });
    if (result.updated > 0) {
      await this.invalidateFolderSourceIndexPages(extName);
    }
    return result;
  }

  /*
|--------------------------------------------------------------------------
| Export and Import Methods
|--------------------------------------------------------------------------
*/

  async export() {
    return exportDB(this.db).catch(this.logError);
  }

  async import(data: Blob, options: Pick<ImportOptions, 'progressCallback'> = {}) {
    const result = await importInto(this.db, data, {
      acceptMissingTables: true,
      acceptVersionDiff: true,
      progressCallback: options.progressCallback,
    }).catch((error) => {
      this.logError(error, 'import');
      throw error;
    });
    this.bumpAllCaptureIndexRevisions();
    await this.deleteAllCaptureIndexPages();
    await this.invalidateFolderSourceIndexPages();
    emitDatabaseMutation({
      operation: 'import',
    });
    this.publishCaptureCountSnapshotForAllKnownExtensions();
    return result;
  }

  async clear() {
    this.bumpAllCaptureIndexRevisions();
    await this.deleteAllCaptures();
    await this.deleteAllCaptureIndexPages();
    await this.deleteAllSocialEdges();
    await this.deleteAllSearchDocuments();
    await this.invalidateFolderSourceIndexPages();
    await this.deleteAllTweets();
    await this.deleteAllUsers();
    emitDatabaseMutation({
      operation: 'clear',
    });
    this.publishCaptureCountSnapshotForAllKnownExtensions();
    logger.info('Database cleared');
  }

  async count() {
    try {
      return {
        tweets: await this.tweets().count(),
        users: await this.users().count(),
        captures: await this.captures().count(),
        social_edges: await this.socialEdges().count(),
        capture_index_pages: await this.captureIndexPages().count(),
        imported_bundles: await this.importedBundles().count(),
        imported_entity_snapshots: await this.importedEntitySnapshots().count(),
        search_documents: await this.searchDocuments().count(),
        folder_source_index_pages: await this.folderSourceIndexPages().count(),
      };
    } catch (error) {
      this.logError(error);
      return null;
    }
  }

  async publishKnownCaptureCountSnapshot(extName: string, count: number): Promise<void> {
    await this.writeCaptureCountSnapshot(extName, Math.max(0, Math.floor(Number(count) || 0)));
  }

  private scheduleCaptureCountSnapshot(extName: string): void {
    const existing = this.captureCountSnapshotTimers.get(extName);
    if (existing !== undefined) {
      return;
    }
    const timer = globalThis.setTimeout(() => {
      this.captureCountSnapshotTimers.delete(extName);
      void this.publishCaptureCountSnapshot(extName);
    }, 150);
    this.captureCountSnapshotTimers.set(extName, timer);
  }

  private async publishCaptureCountSnapshot(extName: string): Promise<void> {
    try {
      const count = Number((await this.extGetCaptureCount(extName)) || 0);
      await this.writeCaptureCountSnapshot(extName, count);
    } catch {
      // ignore snapshot failures
    }
  }

  private async writeCaptureCountSnapshot(extName: string, count: number): Promise<void> {
    try {
      const dbName = this.db.name;
      const updatedAt = Date.now();
      const globalObject = globalThis as Record<string, unknown>;
      const current = globalObject[CAPTURE_COUNT_SNAPSHOT_KEY];
      const map =
        current && typeof current === 'object'
          ? ({ ...(current as Record<string, number>) } as Record<string, number>)
          : ({} as Record<string, number>);
      map[extName] = count;

      const currentV2 = globalObject[CAPTURE_COUNT_SNAPSHOT_V2_KEY];
      const mapV2 =
        currentV2 && typeof currentV2 === 'object'
          ? ({ ...(currentV2 as Record<string, unknown>) } as Record<string, unknown>)
          : ({} as Record<string, unknown>);
      mapV2[extName] = { count, dbName, updatedAt };

      globalObject[CAPTURE_COUNT_SNAPSHOT_KEY] = map;
      globalObject[CAPTURE_COUNT_SNAPSHOT_V2_KEY] = mapV2;
      if (typeof window !== 'undefined') {
        (window as unknown as Record<string, unknown>)[CAPTURE_COUNT_SNAPSHOT_KEY] = map;
        (window as unknown as Record<string, unknown>)[CAPTURE_COUNT_SNAPSHOT_V2_KEY] = mapV2;
      }

      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(CAPTURE_COUNT_SNAPSHOT_KEY, JSON.stringify(map));
          localStorage.setItem(CAPTURE_COUNT_SNAPSHOT_V2_KEY, JSON.stringify(mapV2));
        }
      } catch {
        // ignore localStorage failures
      }

      try {
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
          const detail = {
            extension: extName,
            count,
            dbName,
            updatedAt,
          };
          try {
            window.dispatchEvent(
              new CustomEvent(CAPTURE_COUNT_EVENT_NAME, {
                detail,
              }),
            );
          } catch {
            window.dispatchEvent(new Event(CAPTURE_COUNT_EVENT_NAME));
          }
        }
      } catch {
        // ignore event dispatch failures
      }
    } catch {
      // ignore snapshot failures
    }
  }

  private publishCaptureCountSnapshotForAllKnownExtensions(): void {
    void this.captures()
      .toArray()
      .then((rows) => {
        const set = new Set<string>();
        for (const row of rows) {
          if (row?.extension) {
            set.add(String(row.extension));
          }
        }
        return Promise.all([...set].map((extName) => this.publishCaptureCountSnapshot(extName)));
      })
      .catch(() => {
        // ignore
      });
  }

  private publishActiveDatabaseName(): void {
    try {
      const dbName = this.db.name;
      const globalObject = globalThis as Record<string, unknown>;
      globalObject[ACTIVE_DB_NAME_KEY] = dbName;
      if (typeof window !== 'undefined') {
        (window as unknown as Record<string, unknown>)[ACTIVE_DB_NAME_KEY] = dbName;
      }
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(ACTIVE_DB_NAME_KEY, dbName);
      }
    } catch {
      // ignore
    }
  }

  /*
|--------------------------------------------------------------------------
| Common Methods
|--------------------------------------------------------------------------
*/

  private buildTweetSearchDocumentTemplate(
    tweet: Tweet,
    now: number,
  ): Omit<SearchDocumentRow, 'id' | 'source_key' | 'extension_name'> | null {
    const obj = tweet as unknown as Record<string, unknown>;
    const legacy = isObjectRecord(obj.legacy) ? obj.legacy : null;
    const id = String(tweet.rest_id || (legacy ? asSearchText(legacy.id_str) : '') || '').trim();
    if (!id) return null;

    const fullText = uniqText([
      extractTweetFullText(tweet),
      legacy ? asSearchText(legacy.text) : '',
    ]);
    const quotedTweet = extractQuotedTweet(tweet);
    let quotedText = '';
    if (quotedTweet || obj.quoted_status_result) {
      const qsr = isObjectRecord(obj.quoted_status_result) ? obj.quoted_status_result : null;
      const qRes = qsr && isObjectRecord(qsr.result) ? qsr.result : null;
      const qLegacy = qRes && isObjectRecord(qRes.legacy) ? qRes.legacy : null;
      quotedText = uniqText([
        quotedTweet ? extractTweetFullText(quotedTweet) : '',
        qLegacy ? asSearchText(qLegacy.text) : '',
      ]);
    }

    const core = isObjectRecord(obj.core) ? obj.core : null;
    const coreUserResults = core && isObjectRecord(core.user_results) ? core.user_results : null;
    const coreUser =
      coreUserResults && isObjectRecord(coreUserResults.result) ? coreUserResults.result : null;
    const coreUserCore = coreUser && isObjectRecord(coreUser.core) ? coreUser.core : null;
    const coreUserLegacy = coreUser && isObjectRecord(coreUser.legacy) ? coreUser.legacy : null;

    const authorScreenName = asSearchText(
      coreUserCore?.screen_name || coreUserLegacy?.screen_name || core?.screen_name,
    ).toLowerCase();
    const authorName = asSearchText(
      coreUserCore?.name || coreUserLegacy?.name || core?.name,
    ).trim();
    const authorId = asSearchText(coreUser?.rest_id || obj.author_id);
    const folderId = asSearchText(obj.__bookmark_folder_id);
    const folderName = asSearchText(obj.__bookmark_folder_name);

    const priv = isObjectRecord(obj.twe_private_fields) ? obj.twe_private_fields : null;
    const createdAtMs =
      typeof priv?.created_at === 'number' &&
      Number.isFinite(priv.created_at) &&
      priv.created_at > 0
        ? priv.created_at
        : extractTweetCreatedAtMs(tweet);

    const cardText = extractTweetCardText(obj);
    const mediaAltText = extractTweetMediaAltText(obj);
    const primaryText = uniqText([
      fullText,
      cardText,
      mediaAltText,
      authorScreenName,
      folderId,
      folderName,
    ]);
    const card = isObjectRecord(obj.card) ? obj.card : null;
    const cardPlatform = card && isObjectRecord(card.card_platform) ? card.card_platform : null;
    const lang = legacy ? asSearchText(legacy.lang) : '';
    const auxiliaryText = uniqText([
      lang,
      card ? asSearchText(card.name) : '',
      cardPlatform ? asSearchText(cardPlatform.card_name) : '',
    ]);

    const extractedMediaCount = extractTweetMedia(tweet).length;
    const privMediaCount =
      typeof priv?.media_count === 'number' && Number.isFinite(priv.media_count)
        ? priv.media_count
        : 0;
    const mediaCount = Math.max(extractedMediaCount, privMediaCount);
    const hasMedia = mediaCount > 0;
    const docHash = simpleHash(`${primaryText}\n${quotedText}\n${auxiliaryText}`);

    return {
      source_kind: 'live',
      entity_type: 'tweet',
      entity_id: id,
      updated_at_ms: now,
      created_at_ms: createdAtMs || undefined,
      observed_at_ms: now,
      primary_text: primaryText,
      quoted_text: quotedText || undefined,
      auxiliary_text: auxiliaryText || undefined,
      author_screen_name: authorScreenName || undefined,
      author_name: authorName || undefined,
      author_id: authorId || undefined,
      folder_id: folderId || undefined,
      folder_name: folderName || undefined,
      media_flag: hasMedia ? 1 : 0,
      route_type: asSearchText(obj.__route_type) || undefined,
      lang: lang || undefined,
      flags_json: { has_media: hasMedia },
      exact_json: {
        author: authorScreenName ? [authorScreenName, `@${authorScreenName}`] : [],
        folder: [folderId, folderName].filter(Boolean),
      },
      numeric_json: {
        favorite_count: Number(legacy?.favorite_count || 0),
        retweet_count: Number(legacy?.retweet_count || 0),
        reply_count: Number(legacy?.reply_count || 0),
        bookmark_count: Number(legacy?.bookmark_count || 0),
        media_count: mediaCount,
        ...(typeof obj.__bookmarked_at_ms === 'number' && Number.isFinite(obj.__bookmarked_at_ms)
          ? { bookmarked_at_ms: obj.__bookmarked_at_ms }
          : {}),
        ...(typeof obj.__liked_at_ms === 'number' && Number.isFinite(obj.__liked_at_ms)
          ? { liked_at_ms: obj.__liked_at_ms }
          : {}),
        ...(typeof obj.__quote_revisit_at_ms === 'number' &&
        Number.isFinite(obj.__quote_revisit_at_ms)
          ? { quote_revisit_at_ms: obj.__quote_revisit_at_ms }
          : {}),
      },
      raw_ref_table: 'tweets',
      raw_ref_key: id,
      doc_hash: docHash,
    };
  }

  private buildTweetSearchDocumentsForExtensions(
    tweets: Tweet[],
    capturesByExt: Map<string, Set<string>>,
    now = Date.now(),
  ): SearchDocumentRow[] {
    const extEntries = [...capturesByExt.entries()];
    const rows: SearchDocumentRow[] = [];
    for (let i = 0; i < tweets.length; i += 1) {
      const tweet = tweets[i]!;
      const template = this.buildTweetSearchDocumentTemplate(tweet, now);
      if (!template) continue;
      const id = template.entity_id;
      for (let e = 0; e < extEntries.length; e += 1) {
        const [extName, idSet] = extEntries[e]!;
        if (!idSet.has(id)) continue;
        rows.push({
          ...template,
          id: `live:${extName}:tweet:${id}`,
          source_key: `live:${extName}`,
          extension_name: extName,
        });
      }
    }
    return rows;
  }

  private buildTweetSearchDocuments(extName: string, tweets: Tweet[]): SearchDocumentRow[] {
    const now = Date.now();
    const rows: SearchDocumentRow[] = [];
    for (let i = 0; i < tweets.length; i += 1) {
      const template = this.buildTweetSearchDocumentTemplate(tweets[i]!, now);
      if (!template) continue;
      rows.push({
        ...template,
        id: `live:${extName}:tweet:${template.entity_id}`,
        source_key: `live:${extName}`,
        extension_name: extName,
      });
    }
    return rows;
  }

  private buildUserSearchDocuments(extName: string, users: User[]): SearchDocumentRow[] {
    const now = Date.now();
    const rows: SearchDocumentRow[] = [];
    for (let i = 0; i < users.length; i += 1) {
      const user = users[i]!;
      const obj = user as unknown as Record<string, unknown>;
      const id = String(user.rest_id || '').trim();
      if (!id) continue;
      const core = isObjectRecord(obj.core) ? obj.core : null;
      const legacy = isObjectRecord(obj.legacy) ? obj.legacy : null;
      const screenName = asSearchText(core?.screen_name || legacy?.screen_name).toLowerCase();
      const name = asSearchText(core?.name || legacy?.name).trim();
      const description = asSearchText(legacy?.description);
      const primaryText = uniqText([screenName, name, description]);
      rows.push({
        id: `live:${extName}:user:${id}`,
        source_key: `live:${extName}`,
        source_kind: 'live',
        entity_type: 'user',
        entity_id: id,
        extension_name: extName,
        updated_at_ms: now,
        created_at_ms: Number(user.twe_private_fields?.created_at || 0) || undefined,
        observed_at_ms: now,
        primary_text: primaryText,
        author_screen_name: screenName || undefined,
        author_name: name || undefined,
        author_id: id,
        flags_json: {
          is_blue_verified: Boolean(obj.is_blue_verified),
        },
        exact_json: {
          author: screenName ? [screenName, `@${screenName}`] : [],
        },
        raw_ref_table: 'users',
        raw_ref_key: id,
        doc_hash: simpleHash(primaryText),
      });
    }
    return rows;
  }

  private buildImportedSnapshotSearchDocuments(
    bundleId: string,
    snapshots: ImportedEntitySnapshot[],
  ): SearchDocumentRow[] {
    const now = Date.now();
    return snapshots.map((snapshot) => {
      const data = snapshot.data as Record<string, unknown>;
      const projected =
        snapshot.kind === 'tweet' || snapshot.kind === 'user'
          ? (projectImportedSnapshot(snapshot) as Record<string, unknown>)
          : data;
      const sourceId = String(snapshot.source_id || snapshot.id).trim();
      const searchText = asSearchText(snapshot.search_text) || uniqText([JSON.stringify(data)]);
      const folderId = asSearchText(readPath(projected, '__bookmark_folder_id'));
      const folderName = asSearchText(readPath(projected, '__bookmark_folder_name'));
      const authorScreenName = asSearchText(
        readPath(projected, 'core.user_results.result.core.screen_name') ||
          readPath(projected, 'core.user_results.result.legacy.screen_name') ||
          readPath(projected, 'core.screen_name') ||
          readPath(projected, 'legacy.screen_name'),
      ).toLowerCase();
      const authorName = asSearchText(
        readPath(projected, 'core.user_results.result.core.name') ||
          readPath(projected, 'core.user_results.result.legacy.name') ||
          readPath(projected, 'core.name') ||
          readPath(projected, 'legacy.name'),
      ).trim();
      const mediaCount = Number(readPath(projected, 'twe_private_fields.media_count') || 0);
      return {
        id: `bundle:${bundleId}:${snapshot.kind}:${snapshot.id}`,
        source_key: `bundle:${bundleId}`,
        source_kind: 'bundle',
        entity_type:
          snapshot.kind === 'user' ? 'user' : snapshot.kind === 'tweet' ? 'tweet' : 'bundle_item',
        entity_id: sourceId,
        bundle_id: bundleId,
        bundle_item_id: snapshot.id,
        extension_name: snapshot.source_extension,
        updated_at_ms: now,
        created_at_ms: snapshot.created_at,
        observed_at_ms: snapshot.observed_at,
        primary_text: searchText,
        author_screen_name: authorScreenName || undefined,
        author_name: authorName || undefined,
        folder_id: folderId || undefined,
        folder_name: folderName || undefined,
        media_flag: mediaCount > 0 ? 1 : 0,
        exact_json: {
          folder: [folderId, folderName].filter(Boolean),
        },
        numeric_json: {
          media_count: mediaCount,
        },
        raw_ref_table: 'imported_entity_snapshots',
        raw_ref_key: snapshot.id,
        doc_hash: simpleHash(searchText),
      } satisfies SearchDocumentRow;
    });
  }

  async upsertSearchDocuments(rows: SearchDocumentRow[]) {
    if (!rows.length) return;
    const startedAt = nowMs();
    const extensionNames = this.searchDocumentExtensionNames(rows);
    return this.enqueueWrite('upsertSearchDocuments', async () => {
      const result = await this.db.transaction('rw', this.searchDocuments(), async () => {
        await this.bulkPutInChunks(this.searchDocuments(), rows);
      });
      await this.invalidateFolderSourceIndexPagesForExtensions(extensionNames);
      recordPerfMetric({
        kind: 'db',
        name: 'search-documents-upsert',
        durationMs: nowMs() - startedAt,
        value: rows.length,
      });
      return result;
    });
  }

  async putSyntheticSeedRows(rows: SyntheticSeedBulkRows) {
    const users = rows.users ?? [];
    const tweets = rows.tweets ?? [];
    const captures = rows.captures ?? [];
    const searchDocuments = rows.searchDocuments ?? [];
    const totalRows = users.length + tweets.length + captures.length + searchDocuments.length;
    if (!totalRows) return;

    const startedAt = nowMs();
    const searchDocumentExtensionNames = this.searchDocumentExtensionNames(searchDocuments);
    return this.enqueueWrite('putSyntheticSeedRows', async () => {
      const result = await this.db.transaction(
        'rw',
        this.users(),
        this.tweets(),
        this.captures(),
        this.searchDocuments(),
        async () => {
          if (users.length) await this.bulkPutInChunks(this.users(), users);
          if (tweets.length) await this.bulkPutInChunks(this.tweets(), tweets);
          if (captures.length) await this.bulkPutInChunks(this.captures(), captures);
          if (searchDocuments.length) {
            await this.bulkPutInChunks(this.searchDocuments(), searchDocuments);
          }
        },
      );
      if (captures.length) {
        await this.invalidateCaptureIndexPagesForRows(captures);
      }
      await this.invalidateFolderSourceIndexPagesForExtensions(searchDocumentExtensionNames);
      recordPerfMetric({
        kind: 'db',
        name: 'synthetic-seed-bulk-put',
        durationMs: nowMs() - startedAt,
        value: totalRows,
        tags: {
          users: users.length,
          tweets: tweets.length,
          captures: captures.length,
          searchDocuments: searchDocuments.length,
        },
      });
      return result;
    });
  }

  async extBackfillSearchDocuments(extName: string, type: ExtensionType, chunkSize = 640) {
    const startedAt = nowMs();
    const entityType =
      type === ExtensionType.USER ? 'user' : type === ExtensionType.TWEET ? 'tweet' : null;
    if (!entityType) {
      return { processed: 0, documents: 0 };
    }

    let offset = 0;
    let processed = 0;
    let documents = 0;

    while (true) {
      const captures = await this.extGetCapturePage(extName, {
        type,
        offset,
        limit: chunkSize,
        order: 'newest',
      });
      if (!captures.length) break;
      const observedAtByKey = new Map(
        captures.map((capture) => [capture.data_key, Number(capture.created_at) || Date.now()]),
      );

      if (type === ExtensionType.USER) {
        const users = ((await this.extGetCapturedUsers(extName, captures)) ?? []) as User[];
        const rows = this.buildUserSearchDocuments(extName, users);
        rows.forEach((row) => {
          row.observed_at_ms = observedAtByKey.get(row.raw_ref_key) || row.observed_at_ms;
        });
        await this.upsertSearchDocuments(rows);
        documents += rows.length;
      } else {
        const tweets = ((await this.extGetCapturedTweets(extName, captures)) ?? []) as Tweet[];
        const rows = this.buildTweetSearchDocuments(extName, tweets);
        rows.forEach((row) => {
          row.observed_at_ms = observedAtByKey.get(row.raw_ref_key) || row.observed_at_ms;
        });
        await this.upsertSearchDocuments(rows);
        documents += rows.length;
      }

      processed += captures.length;
      offset += captures.length;
      if (captures.length < chunkSize) break;
    }

    recordPerfMetric({
      kind: 'db',
      name: 'search-documents-backfill',
      durationMs: nowMs() - startedAt,
      value: documents,
      tags: { extName, type, processed },
    });
    emitDatabaseMutation({ extension: extName, operation: 'searchDocumentsBackfill' });
    return { processed, documents };
  }

  private async backfillArticleMarkdownOnce(): Promise<void> {
    const storageKey = `${ARTICLE_MARKDOWN_BACKFILL_KEY_PREFIX}:${this.db.name}`;
    try {
      if (typeof localStorage !== 'undefined' && localStorage.getItem(storageKey) === '1') {
        return;
      }
    } catch {
      // Continue without a persistent completion marker.
    }

    await this.enqueueWrite('backfillArticleMarkdownOnce', async () => {
      const articleTweets = await this.tweets()
        .filter((tweet) => !!tweet.article)
        .toArray();
      let updatedTweets = 0;
      let updatedDocuments = 0;

      for (const chunk of chunkArray(articleTweets, DB_WRITE_CHUNK_SIZE)) {
        const enrichedTweets: Tweet[] = [];
        for (const tweet of chunk) {
          const article = tweet.article?.article_results?.result ?? null;
          const articleMarkdown = extractTwitterArticleMarkdown(article);
          if (!articleMarkdown) continue;
          enrichedTweets.push({
            ...tweet,
            twe_private_fields: {
              ...tweet.twe_private_fields,
              article_markdown: articleMarkdown,
              article_markdown_version: TWITTER_ARTICLE_MARKDOWN_VERSION,
            },
          });
        }
        if (!enrichedTweets.length) continue;

        const tweetById = new Map(enrichedTweets.map((tweet) => [tweet.rest_id, tweet]));
        const entityKeys = enrichedTweets.map(
          (tweet) => ['tweet', tweet.rest_id] as ['tweet', string],
        );
        const existingDocuments = await this.searchDocuments()
          .where('[entity_type+entity_id]')
          .anyOf(entityKeys)
          .toArray();
        const rebuiltDocuments: SearchDocumentRow[] = [];
        for (const document of existingDocuments) {
          if (
            document.source_kind !== 'live' ||
            document.raw_ref_table !== 'tweets' ||
            !document.extension_name
          ) {
            continue;
          }
          const tweet = tweetById.get(document.entity_id);
          if (!tweet) continue;
          const rebuilt = this.buildTweetSearchDocuments(document.extension_name, [tweet])[0];
          if (!rebuilt) continue;
          rebuiltDocuments.push({
            ...rebuilt,
            id: document.id,
            source_key: document.source_key,
            observed_at_ms: document.observed_at_ms,
          });
        }

        await this.db.transaction('rw', this.tweets(), this.searchDocuments(), async () => {
          await this.bulkPutInChunks(this.tweets(), enrichedTweets);
          await this.bulkPutInChunks(this.searchDocuments(), rebuiltDocuments);
        });
        updatedTweets += enrichedTweets.length;
        updatedDocuments += rebuiltDocuments.length;
        await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
      }

      recordPerfMetric({
        kind: 'db',
        name: 'article-markdown-backfill',
        value: updatedTweets,
        tags: { updatedDocuments },
      });
      if (updatedDocuments > 0) {
        emitDatabaseMutation({ operation: 'articleMarkdownBackfill', count: updatedDocuments });
      }
    });

    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(storageKey, '1');
    } catch {
      // ignore storage write failures
    }
  }

  private async filterNewCaptures(captures: Capture[]): Promise<Capture[]> {
    if (!captures.length) return [];
    const newRows: Capture[] = [];
    for (const chunk of chunkArray(captures, DB_WRITE_CHUNK_SIZE)) {
      const existing = await this.captures().bulkGet(chunk.map((row) => row.id));
      for (let i = 0; i < chunk.length; i += 1) {
        if (!existing[i]) {
          newRows.push(chunk[i]!);
        }
      }
    }
    return newRows;
  }

  private async filterChangedSearchDocuments(
    rows: SearchDocumentRow[],
  ): Promise<SearchDocumentRow[]> {
    if (!rows.length) return [];
    const changed: SearchDocumentRow[] = [];
    for (const chunk of chunkArray(rows, DB_WRITE_CHUNK_SIZE)) {
      const existing = await this.searchDocuments().bulkGet(chunk.map((row) => row.id));
      for (let i = 0; i < chunk.length; i += 1) {
        const candidate = chunk[i]!;
        if (!isSearchDocumentUnchanged(existing[i], candidate)) {
          changed.push(candidate);
        }
      }
    }
    return changed;
  }

  private async putMergedTweetsDetailed(
    tweets: Tweet[],
  ): Promise<{ merged: Tweet[]; writtenCount: number }> {
    if (!tweets.length) {
      return { merged: [], writtenCount: 0 };
    }

    const ids = this.normalizeDataKeys(tweets.map((tweet) => tweet.rest_id));
    const existingById = new Map<string, Tweet>();
    for (const chunk of chunkArray(ids, DB_WRITE_CHUNK_SIZE)) {
      const loaded = await this.tweets().bulkGet(chunk);
      for (let i = 0; i < loaded.length; i += 1) {
        const row = loaded[i];
        if (row?.rest_id) {
          existingById.set(String(row.rest_id), row);
        }
      }
    }

    const now = Date.now();
    const merged = new Array<Tweet>(tweets.length);
    const toWrite: Tweet[] = [];
    for (let i = 0; i < tweets.length; i += 1) {
      const tweet = tweets[i]!;
      const existing = existingById.get(tweet.rest_id) ?? null;
      const normalized = {
        ...tweet,
        twe_private_fields: {
          ...tweet.twe_private_fields,
          created_at: extractTweetCreatedAtMs(tweet),
          updated_at: now,
          media_count: extractTweetMedia(tweet).length,
        },
      };

      const nextRow = mergeTweetMetadata(existing, normalized);
      merged[i] = nextRow;
      if (!existing || hasTweetChangedForStorage(existing, nextRow)) {
        toWrite.push(nextRow);
      }
    }

    if (toWrite.length) {
      await this.bulkPutInChunks(this.tweets(), toWrite);
    }
    return { merged, writtenCount: toWrite.length };
  }

  private async putMergedTweets(tweets: Tweet[]) {
    const { merged } = await this.putMergedTweetsDetailed(tweets);
    return merged;
  }

  private async putUsers(users: User[]) {
    if (!users.length) {
      return;
    }

    const data: User[] = users.map((user) => ({
      ...user,
      twe_private_fields: {
        created_at: +parseTwitterDateTime(user.core.created_at),
        updated_at: Date.now(),
      },
    }));

    await this.bulkPutInChunks(this.users(), data);
  }

  private async bulkPutInChunks<T>(table: Table<T, IndexableType>, rows: T[]) {
    for (const chunk of chunkArray(rows, DB_WRITE_CHUNK_SIZE)) {
      await table.bulkPut(chunk);
    }
  }

  private normalizeRowsByRestId<T extends { rest_id?: string }>(rows: T[]): T[] {
    const byId = new Map<string, T>();
    for (const row of rows) {
      const id = String(row?.rest_id || '').trim();
      if (!id) continue;
      byId.set(id, { ...row, rest_id: id });
    }
    return [...byId.values()];
  }

  async upsertTweets(tweets: Tweet[]) {
    const normalizedTweets = this.normalizeRowsByRestId(tweets);
    if (!normalizedTweets.length) {
      return;
    }

    return this.enqueueWrite('upsertTweets', async () => {
      await this.db.transaction('rw', this.tweets(), async () => {
        await this.putMergedTweets(normalizedTweets);
      });
    });
  }

  async upsertUsers(users: User[]) {
    const normalizedUsers = this.normalizeRowsByRestId(users);
    if (!normalizedUsers.length) {
      return;
    }

    return this.enqueueWrite('upsertUsers', async () => {
      await this.db.transaction('rw', this.users(), async () => {
        await this.putUsers(normalizedUsers);
      });
    });
  }

  async upsertCaptures(captures: Capture[]) {
    if (!captures.length) return;
    return this.enqueueWrite('upsertCaptures', async () => {
      await this.db.transaction('rw', this.captures(), async () => {
        await this.bulkPutInChunks(this.captures(), captures);
      });
      await this.invalidateCaptureIndexPagesForRows(captures);
    });
  }

  async upsertSocialEdges(edges: SocialEdge[]) {
    if (!edges.length) return;
    return this.enqueueWrite('upsertSocialEdges', async () => {
      await this.db.transaction('rw', this.socialEdges(), async () => {
        await this.bulkPutInChunks(this.socialEdges(), edges);
      });
    });
  }

  async deleteAllTweets() {
    return this.tweets().clear().catch(this.logError);
  }

  async deleteAllUsers() {
    return this.users().clear().catch(this.logError);
  }

  async deleteAllCaptures() {
    this.bumpAllCaptureIndexRevisions();
    await this.deleteAllCaptureIndexPages();
    return this.captures().clear().catch(this.logError);
  }

  async deleteAllCaptureIndexPages() {
    return this.captureIndexPages().clear().catch(this.logError);
  }

  async deleteAllSocialEdges() {
    return this.socialEdges().clear().catch(this.logError);
  }

  async deleteAllSearchDocuments() {
    await this.invalidateFolderSourceIndexPages();
    return this.searchDocuments().clear().catch(this.logError);
  }

  async bundleDelete(bundleId: string) {
    await this.db
      .transaction(
        'rw',
        [
          this.importedBundles(),
          this.importedBundleCollections(),
          this.importedBundleItems(),
          this.importedEntitySnapshots(),
          this.importedBundleImportReports(),
          this.searchDocuments(),
        ],
        async () => {
          const collections = await this.importedBundleCollections()
            .where('bundle_id')
            .equals(bundleId)
            .primaryKeys();
          const items = await this.importedBundleItems()
            .where('bundle_id')
            .equals(bundleId)
            .primaryKeys();
          const snapshots = await this.importedEntitySnapshots()
            .where('bundle_id')
            .equals(bundleId)
            .primaryKeys();
          const reports = await this.importedBundleImportReports()
            .where('bundle_id')
            .equals(bundleId)
            .primaryKeys();
          const searchDocs = await this.searchDocuments()
            .where('bundle_id')
            .equals(bundleId)
            .primaryKeys();

          await this.importedBundleCollections().bulkDelete(collections);
          await this.importedBundleItems().bulkDelete(items);
          await this.importedEntitySnapshots().bulkDelete(snapshots);
          await this.importedBundleImportReports().bulkDelete(reports);
          await this.searchDocuments().bulkDelete(searchDocs);
          await this.importedBundles().delete(bundleId);
        },
      )
      .catch(this.logError);
    await this.invalidateFolderSourceIndexPages();

    emitDatabaseMutation({ operation: 'bundleDelete', keys: [bundleId] });
  }

  private async enrichUsersWithRelationshipContext(
    extName: string,
    users: User[],
  ): Promise<User[]> {
    if (!users.length || (extName !== 'FollowersModule' && extName !== 'FollowingModule')) {
      return users;
    }

    const ids = this.normalizeDataKeys(users.map((user) => user.rest_id));
    if (!ids.length) {
      return users;
    }

    const edgeRows = await this.socialEdges()
      .where('[extension+related_user_id]')
      .anyOf(ids.map((id) => [extName, id] as [string, string]))
      .toArray()
      .catch(this.logError);

    if (!edgeRows?.length) {
      return users;
    }

    return enrichUsersWithRelationshipFields(users, edgeRows);
  }

  private normalizeDataKeys(values: string[]): string[] {
    const normalized = new Set<string>();
    for (const value of values) {
      const key = String(value || '').trim();
      if (!key) continue;
      normalized.add(key);
    }
    return [...normalized];
  }

  private filterEmptyData(data: Tweet | User) {
    if (!data) {
      logger.warn('Empty data found in DB', data);
      return false;
    }

    if ((data as Tweet).__typename === 'Tweet') {
      const tweet = data as Tweet;
      if (!tweet.legacy && !tweet.article) {
        logger.warn('Empty data found in DB', data);
        return false;
      }
      return true;
    }

    if (!data.legacy) {
      logger.warn('Empty data found in DB', data);
      return false;
    }
    return true;
  }

  /*
|--------------------------------------------------------------------------
| Migrations
|--------------------------------------------------------------------------
*/

  async init() {
    // Indexes for the "tweets" table.
    const tweetIndexPaths: KeyPaths<Tweet>[] = [
      'rest_id',
      'twe_private_fields.created_at',
      'twe_private_fields.updated_at',
      'twe_private_fields.media_count',
      'core.user_results.result.core.screen_name',
      'legacy.favorite_count',
      'legacy.retweet_count',
      'legacy.bookmark_count',
      'legacy.quote_count',
      'legacy.reply_count',
      'views.count',
      'legacy.favorited',
      'legacy.retweeted',
      'legacy.bookmarked',
    ];

    // Indexes for the "users" table.
    const userIndexPaths: KeyPaths<User>[] = [
      'rest_id',
      'twe_private_fields.created_at',
      'twe_private_fields.updated_at',
      'core.screen_name',
      'legacy.followers_count',
      'legacy.friends_count',
      'legacy.statuses_count',
      'legacy.favourites_count',
      'legacy.listed_count',
      'verification.verified_type',
      'is_blue_verified',
      'relationship_perspectives.following',
      'relationship_perspectives.followed_by',
    ];

    // Indexes for the "captures" table.
    const captureIndexPaths = [
      'id',
      'extension',
      'type',
      'created_at',
      '[extension+type]',
      '[extension+type+created_at]',
      '[extension+type+created_at+id]',
    ] as Array<KeyPaths<Capture> | string>;

    const captureIndexPageIndexPaths = [
      'id',
      'extension',
      'type',
      'order',
      'source_count',
      'page_start',
      '[extension+type+order+source_count+page_start]',
    ] as Array<KeyPaths<CaptureIndexPageRow> | string>;

    const folderSourceIndexPageIndexPaths = [
      'id',
      'source_hash',
      'source_key',
      'extension_name',
      'entity_type',
      'source_count',
      'source_revision',
      'page_start',
      '[source_hash+source_count+source_revision+page_start]',
    ] as Array<KeyPaths<FolderSourceIndexPageRow> | string>;

    // Indexes for the "social_edges" table.
    const socialEdgeIndexPaths = [
      'id',
      'extension',
      'relation_type',
      'subject_user_id',
      'related_user_id',
      'observed_at',
      '[extension+relation_type]',
      '[extension+subject_user_id]',
      '[extension+related_user_id]',
    ] as Array<KeyPaths<SocialEdge> | string>;

    const importedBundleIndexPaths = [
      'id',
      'status',
      'visibility',
      'importedAt',
      'updatedAt',
      'recordCount',
    ] as Array<KeyPaths<ImportedBundle> | string>;

    const importedBundleCollectionIndexPaths = [
      'id',
      'bundle_id',
      'kind',
      '[bundle_id+kind]',
    ] as Array<KeyPaths<ImportedBundleCollection> | string>;

    const importedBundleItemIndexPaths = [
      'id',
      'bundle_id',
      'collection_id',
      'record_id',
      'kind',
      'source_id',
      'sort_time',
      '[bundle_id+kind]',
      '[bundle_id+sort_time]',
    ] as Array<KeyPaths<ImportedBundleItem> | string>;

    const importedEntitySnapshotIndexPaths = [
      'id',
      'bundle_id',
      'kind',
      'source_id',
      'source_extension',
      'observed_at',
      'updated_at',
      '[bundle_id+kind]',
      '[kind+source_id]',
    ] as Array<KeyPaths<ImportedEntitySnapshot> | string>;

    const importedBundleImportReportIndexPaths = [
      'id',
      'bundle_id',
      'started_at',
      'finished_at',
      'status',
    ] as Array<KeyPaths<ImportedBundleImportReport> | string>;

    const searchDocumentIndexPaths = [
      'id',
      'source_key',
      'source_kind',
      'entity_type',
      'entity_id',
      'extension_name',
      'bundle_id',
      'bundle_item_id',
      'updated_at_ms',
      'created_at_ms',
      'observed_at_ms',
      'author_screen_name',
      'author_id',
      'folder_id',
      'media_flag',
      'numeric_json.media_count',
      '[source_key+entity_type]',
      '[extension_name+entity_type]',
      '[extension_name+entity_type+media_flag+observed_at_ms+id]',
      '[extension_name+entity_type+numeric_json.media_count+observed_at_ms+id]',
      '[extension_name+entity_type+folder_id+observed_at_ms]',
      '[extension_name+entity_type+folder_id+observed_at_ms+id]',
      '[bundle_id+entity_type]',
      '[entity_type+entity_id]',
    ] as Array<KeyPaths<SearchDocumentRow> | string>;

    // Take care of database schemas and versioning.
    // See: https://dexie.org/docs/Tutorial/Design#database-versioning
    try {
      this.db
        .version(2)
        .stores({
          tweets: tweetIndexPaths.join(','),
          users: userIndexPaths.join(','),
          captures: captureIndexPaths.join(','),
        })
        .upgrade(async (tx) => {
          logger.info('Upgrading database schema...');
          await migration_20250609(tx);
          logger.info('Database upgraded');
        });

      this.db.version(DB_VERSION).stores({
        tweets: tweetIndexPaths.join(','),
        users: userIndexPaths.join(','),
        captures: captureIndexPaths.join(','),
        capture_index_pages: captureIndexPageIndexPaths.join(','),
        folder_source_index_pages: folderSourceIndexPageIndexPaths.join(','),
        social_edges: socialEdgeIndexPaths.join(','),
        imported_bundles: importedBundleIndexPaths.join(','),
        imported_bundle_collections: importedBundleCollectionIndexPaths.join(','),
        imported_bundle_items: importedBundleItemIndexPaths.join(','),
        imported_entity_snapshots: importedEntitySnapshotIndexPaths.join(','),
        imported_bundle_import_reports: importedBundleImportReportIndexPaths.join(','),
        search_documents: searchDocumentIndexPaths.join(','),
      });

      await this.db.open();
      logger.info(`Database connected: ${this.db.name}`);
      void this.backfillArticleMarkdownOnce().catch((error) => {
        logger.warn('Article Markdown backfill failed', error);
      });
    } catch (error) {
      this.logError(error);
    }
  }

  /*
|--------------------------------------------------------------------------
| Loggers
|--------------------------------------------------------------------------
*/

  logError(error: unknown, operation?: string) {
    const message = error instanceof Error ? error.message : String(error);
    const prefix = operation ? `Database Error (${operation})` : 'Database Error';
    logger.error(`${prefix}: ${message}`, error);
  }

  async deleteGenerationPatchStubs(): Promise<number> {
    await this.whenReady();
    return this.enqueueWrite('deleteGenerationPatchStubs', async () =>
      this.db.transaction('rw', this.tweets(), async () =>
        this.tweets()
          .filter(
            (tweet) =>
              (tweet as unknown as Record<string, unknown>).__scrollmark_generation_patch_stub ===
              true,
          )
          .delete(),
      ),
    );
  }

  async generationProjectionHash(): Promise<string> {
    await this.whenReady();
    const hash = new IncrementalSha256();
    const tables = [
      this.tweets(),
      this.users(),
      this.captures(),
      this.captureIndexPages(),
      this.folderSourceIndexPages(),
      this.socialEdges(),
      this.importedBundles(),
      this.importedBundleCollections(),
      this.importedBundleItems(),
      this.importedEntitySnapshots(),
      this.importedBundleImportReports(),
      this.searchDocuments(),
    ];
    for (const table of tables) {
      hash.update(`${canonicalize(table.name)}:[`);
      let first = true;
      await table.orderBy(':id').each((row) => {
        if (!first) hash.update(',');
        hash.update(canonicalize(row));
        first = false;
      });
      hash.update(']\n');
    }
    return hash.digestHex();
  }

  async applyGenerationProjection(args: {
    tweets?: Tweet[];
    tweetPatches?: Array<{ id: string; fields: Partial<Tweet> }>;
    users?: User[];
    captures?: Capture[];
    socialEdges?: SocialEdge[];
    deleteTweets?: string[];
    deleteUsers?: string[];
    deleteCaptures?: string[];
    deleteSocialEdges?: string[];
  }): Promise<void> {
    await this.whenReady();
    const tweets = args.tweets ?? [];
    const tweetPatches = args.tweetPatches ?? [];
    const users = args.users ?? [];
    const captures = args.captures ?? [];
    const socialEdges = args.socialEdges ?? [];
    const deleteTweets = [...new Set((args.deleteTweets ?? []).map(String).filter(Boolean))];
    const deleteUsers = [...new Set((args.deleteUsers ?? []).map(String).filter(Boolean))];
    const deleteCaptures = [...new Set((args.deleteCaptures ?? []).map(String).filter(Boolean))];
    const deleteSocialEdges = [
      ...new Set((args.deleteSocialEdges ?? []).map(String).filter(Boolean)),
    ];
    if (
      !tweets.length &&
      !tweetPatches.length &&
      !users.length &&
      !captures.length &&
      !socialEdges.length &&
      !deleteTweets.length &&
      !deleteUsers.length &&
      !deleteCaptures.length &&
      !deleteSocialEdges.length
    ) {
      return;
    }
    await this.enqueueWrite('applyGenerationProjection', async () => {
      await this.db.transaction(
        'rw',
        this.tweets(),
        this.users(),
        this.captures(),
        this.socialEdges(),
        async () => {
          if (deleteTweets.length) await this.tweets().bulkDelete(deleteTweets);
          if (deleteUsers.length) await this.users().bulkDelete(deleteUsers);
          if (deleteCaptures.length) await this.captures().bulkDelete(deleteCaptures);
          if (deleteSocialEdges.length) await this.socialEdges().bulkDelete(deleteSocialEdges);
          if (tweets.length) {
            const existing = await this.tweets().bulkGet(tweets.map((tweet) => tweet.rest_id));
            await this.bulkPutInChunks(
              this.tweets(),
              tweets.map((tweet, index) => mergeTweetMetadata(existing[index], tweet)),
            );
          }
          if (tweetPatches.length) {
            const existing = await this.tweets().bulkGet(tweetPatches.map((patch) => patch.id));
            const patched = tweetPatches.map((patch, index) => {
              const current =
                existing[index] ??
                ({
                  rest_id: patch.id,
                  __scrollmark_generation_patch_stub: true,
                } as unknown as Tweet);
              return {
                ...current,
                ...patch.fields,
                rest_id: patch.id,
                twe_private_fields: {
                  ...current.twe_private_fields,
                  ...patch.fields.twe_private_fields,
                },
              } as Tweet;
            });
            await this.bulkPutInChunks(this.tweets(), patched);
          }
          if (users.length) await this.bulkPutInChunks(this.users(), users);
          if (captures.length) await this.bulkPutInChunks(this.captures(), captures);
          if (socialEdges.length) await this.bulkPutInChunks(this.socialEdges(), socialEdges);
        },
      );
      const extensions = [
        ...captures.map((capture) => capture.extension),
        ...socialEdges.map((edge) => edge.extension),
      ];
      for (const extension of new Set(extensions.filter(Boolean))) {
        await this.invalidateFolderSourceIndexPagesForExtensions([extension]);
      }
    });
  }

  async rebuildGenerationSearchDocuments(
    onProgress?: (processed: number) => void,
  ): Promise<number> {
    await this.whenReady();
    return this.enqueueWrite('rebuildGenerationSearchDocuments', async () => {
      await this.db.transaction('rw', this.searchDocuments(), async () => {
        await this.searchDocuments().where('source_kind').equals('live').delete();
      });
      let processed = 0;
      let lastCaptureId: string | null = null;
      while (true) {
        const captures: Capture[] = await (
          lastCaptureId
            ? this.captures().where('id').above(lastCaptureId)
            : this.captures().orderBy('id')
        )
          .limit(DB_WRITE_CHUNK_SIZE)
          .toArray();
        if (!captures.length) break;
        const tweetIdsByExtension = new Map<string, Set<string>>();
        const userIdsByExtension = new Map<string, Set<string>>();
        for (const capture of captures) {
          const extension = String(capture.extension || '').trim();
          const dataKey = String(capture.data_key || '').trim();
          if (!extension || !dataKey) continue;
          const target =
            capture.type === ExtensionType.USER ? userIdsByExtension : tweetIdsByExtension;
          const ids = target.get(extension) ?? new Set<string>();
          ids.add(dataKey);
          target.set(extension, ids);
        }
        for (const [extension, ids] of tweetIdsByExtension) {
          const rows = (await this.tweets().bulkGet([...ids])).filter((tweet): tweet is Tweet =>
            Boolean(tweet),
          );
          const documents = this.buildTweetSearchDocuments(extension, rows);
          if (documents.length) {
            await this.db.transaction('rw', this.searchDocuments(), async () => {
              await this.bulkPutInChunks(this.searchDocuments(), documents);
            });
          }
        }
        for (const [extension, ids] of userIdsByExtension) {
          const rows = (await this.users().bulkGet([...ids])).filter((user): user is User =>
            Boolean(user),
          );
          const documents = this.buildUserSearchDocuments(extension, rows);
          if (documents.length) {
            await this.db.transaction('rw', this.searchDocuments(), async () => {
              await this.bulkPutInChunks(this.searchDocuments(), documents);
            });
          }
        }
        processed += captures.length;
        onProgress?.(processed);
        lastCaptureId = captures[captures.length - 1]?.id ?? null;
        if (!lastCaptureId || captures.length < DB_WRITE_CHUNK_SIZE) break;
      }
      this.publishCaptureCountSnapshotForAllKnownExtensions();
      return processed;
    });
  }

  async rebuildGenerationDerivedIndexes(): Promise<void> {
    await this.whenReady();
    const scopes = new Map<string, { extension: string; type: ExtensionType; count: number }>();
    await this.captures().each((capture) => {
      const extension = String(capture.extension || '').trim();
      if (!extension) return;
      const type = Object.values(ExtensionType).includes(capture.type as ExtensionType)
        ? (capture.type as ExtensionType)
        : ExtensionType.CUSTOM;
      const key = `${extension}|${type}`;
      const scope = scopes.get(key) ?? { extension, type, count: 0 };
      scope.count += 1;
      scopes.set(key, scope);
    });
    for (const scope of scopes.values()) {
      await this.extBuildCaptureIndexPages(scope.extension, {
        type: scope.type,
        order: 'newest',
        sourceCount: scope.count,
      });
      await this.extBuildCaptureIndexPages(scope.extension, {
        type: scope.type,
        order: 'oldest',
        sourceCount: scope.count,
      });
    }
  }

  close(): void {
    this.db.close();
  }

  async readGenerationSourceRows(): Promise<{
    tweets: Tweet[];
    users: User[];
    captures: Capture[];
    socialEdges: SocialEdge[];
  }> {
    await this.whenReady();
    return {
      tweets: await this.tweets().toArray(),
      users: await this.users().toArray(),
      captures: await this.captures().toArray(),
      socialEdges: await this.socialEdges().toArray(),
    };
  }
}
