import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';

import { useTranslation } from '@/i18n';
import { recordPerfMetric } from '@/core/perf/metrics';
import { applyTextHighlights, clearTextHighlights } from '@/utils/text-highlight';
import { Spinner } from '@/components/ui';
import type { Tweet } from '@/types';
import { db } from '@/core/database';
import type { ResultWindow, SearchDocumentResultCursor } from '@/core/database/result-source';
import {
  IconLayoutColumns,
  IconLayoutDashboard,
  IconMessageCircle,
  IconPhoto,
  IconTable,
} from '@tabler/icons-preact';
import type { BaseTableAlternateViewDiagnostics } from './base';
import type { MediaPreviewContext } from './media-preview-modal';
import {
  MAX_QUOTE_DEPTH,
  MEDIA_MULTI_MODE_STORAGE_KEY,
  MasonryContentMode,
  MasonryItem,
  MasonryMultiMediaMode,
  MasonryQuote,
  MediaWallTile,
  TweetCard,
  buildMasonryItems,
  buildMasonryQuote,
  estimateItemHeight,
  readSavedMultiMediaMode,
} from './tweet-card';
import { TweetDetailModal } from './tweet-detail-modal';

type TweetMediaMasonryProps = {
  records: Tweet[];
  scrollParentRef: { current: HTMLElement | null };
  onOpenMedia: (url: string, context?: MediaPreviewContext) => void;
  storageKey?: string;
  fullscreen?: boolean;
  sourceMode?: boolean;
  sourceTotalCount?: number;
  streamSourceRows?: () => AsyncIterable<Tweet>;
  mediaSourceKey?: string;
  mediaSourceTotalCount?: number;
  getMediaWindow?: (
    startIndex: number,
    limit: number,
  ) => Promise<ResultWindow<Tweet, SearchDocumentResultCursor>>;
  streamMediaRows?: () => AsyncIterable<Tweet>;
  onDiagnosticsChange?: (diagnostics: BaseTableAlternateViewDiagnostics | null) => void;
  highlightTerms?: string[];
};

const MASONRY_HIGHLIGHT_SKIP_SELECTOR = '.sm-tweet-engagement,time,.sm-badge';

type MasonryColumn = {
  items: MasonryItem[];
  estimatedHeight: number;
};

type MasonryViewportRange = {
  start: number;
  end: number;
  count: number;
};

/** The card nearest the viewport top, in scroll-content coordinates of the scroll parent. */
type MasonryScrollAnchor = {
  key: string;
  contentTop: number;
};

const INITIAL_BATCH = 42;
const BATCH_SIZE = 24;
const SCROLL_THRESHOLD_PX = 900;
/** Cards within this many viewports of the visible area always render. */
const MASONRY_RENDER_AHEAD_VIEWPORTS = 2;
const COMFORTABLE_CARD_WIDTH = 320;
const COMPACT_CARD_WIDTH = 264;
const NARROW_COMFORTABLE_CARD_WIDTH = 228;
const NARROW_COMPACT_CARD_WIDTH = 196;
const COMFORTABLE_GAP = 16;
const COMPACT_GAP = 14;
const SOURCE_SCAN_BATCH_ROWS = 360;
const SOURCE_INITIAL_WINDOW_BATCH_ROWS = 48;
const SOURCE_WINDOW_BATCH_ROWS = 160;
const SOURCE_INITIAL_MEDIA_TARGET = 42;
const SOURCE_PREFETCH_MEDIA_AHEAD = 144;
const MASONRY_SOURCE_CACHE_LIMIT = 8;

type MasonrySourceCache = {
  items: MasonryItem[];
  nextRowIndex: number;
  scannedRows: number;
  exhausted: boolean;
  totalCount: number;
  updatedAt: number;
};

const masonrySourceCache = new Map<string, MasonrySourceCache>();

function readMasonrySourceCache(cacheKey: string): MasonrySourceCache | null {
  return masonrySourceCache.get(cacheKey) ?? null;
}

function writeMasonrySourceCache(cacheKey: string, cache: MasonrySourceCache) {
  cache.updatedAt = Date.now();
  masonrySourceCache.set(cacheKey, cache);
  if (masonrySourceCache.size <= MASONRY_SOURCE_CACHE_LIMIT) return;
  const oldest = [...masonrySourceCache.entries()].sort(
    (left, right) => left[1].updatedAt - right[1].updatedAt,
  )[0]?.[0];
  if (oldest) {
    masonrySourceCache.delete(oldest);
  }
}

function createEmptyMasonrySourceCache(totalCount: number): MasonrySourceCache {
  return {
    items: [],
    nextRowIndex: 0,
    scannedRows: 0,
    exhausted: false,
    totalCount,
    updatedAt: Date.now(),
  };
}

/**
 * Scrolls by however far the anchored card moved, so a layout change above it (a column
 * reflow, a card above changing height) leaves what the reader is looking at in place.
 */
function restoreScrollAnchor(
  anchor: MasonryScrollAnchor | null,
  root: HTMLElement,
  scrollParent: HTMLElement,
) {
  if (!anchor) return;
  const card = root.querySelector<HTMLElement>(
    `article[data-masonry-key="${CSS.escape(anchor.key)}"]`,
  );
  if (!card) return;
  const contentTop =
    card.getBoundingClientRect().top -
    scrollParent.getBoundingClientRect().top +
    scrollParent.scrollTop;
  const drift = contentTop - anchor.contentTop;
  anchor.contentTop = contentTop;
  if (Math.abs(drift) >= 1) scrollParent.scrollTop += drift;
}

function buildStableColumns(
  items: MasonryItem[],
  columnCount: number,
  columnWidth: number,
  density: 'comfortable' | 'compact',
  multiMediaMode: MasonryMultiMediaMode,
): MasonryColumn[] {
  const normalizedCount = Math.max(1, columnCount);
  const columns: MasonryColumn[] = Array.from({ length: normalizedCount }, () => ({
    items: [],
    estimatedHeight: 0,
  }));

  for (const item of items) {
    let targetIndex = 0;
    for (let index = 1; index < columns.length; index += 1) {
      if (columns[index]!.estimatedHeight < columns[targetIndex]!.estimatedHeight) {
        targetIndex = index;
      }
    }

    columns[targetIndex]!.items.push(item);
    columns[targetIndex]!.estimatedHeight += estimateItemHeight(
      item,
      columnWidth,
      density,
      multiMediaMode,
    );
  }

  return columns;
}

export function TweetMediaMasonry({
  records,
  scrollParentRef,
  onOpenMedia,
  storageKey,
  fullscreen,
  sourceMode,
  sourceTotalCount = 0,
  streamSourceRows,
  mediaSourceKey,
  mediaSourceTotalCount,
  getMediaWindow,
  streamMediaRows,
  onDiagnosticsChange,
  highlightTerms,
}: TweetMediaMasonryProps) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const highlightHadTermsRef = useRef(false);
  const firstItemIdRef = useRef('');
  const iteratorRef = useRef<AsyncIterator<Tweet> | null>(null);
  const viewportRafRef = useRef<number | null>(null);
  const sourceGenerationRef = useRef(0);
  const loadingSourceRef = useRef(false);
  const exhaustedSourceRef = useRef(false);
  const scannedSourceRowsRef = useRef(0);
  const sourceItemsRef = useRef<MasonryItem[]>([]);
  const sourceCacheKeyRef = useRef('');
  const [visibleCount, setVisibleCount] = useState(INITIAL_BATCH);
  const [density, setDensity] = useState<'comfortable' | 'compact'>('comfortable');
  const [contentMode, setContentMode] = useState<MasonryContentMode>('media-only');
  const [multiMediaMode, setMultiMediaMode] =
    useState<MasonryMultiMediaMode>(readSavedMultiMediaMode);
  const [containerWidth, setContainerWidth] = useState(0);
  /** The post open in the detail dialog (a card or quote click). */
  const [detailTweet, setDetailTweet] = useState<Tweet | null>(null);
  const [sourceItems, setSourceItems] = useState<MasonryItem[]>([]);
  const [scannedSourceRows, setScannedSourceRows] = useState(0);
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourceExhausted, setSourceExhausted] = useState(false);
  const [viewportRange, setViewportRange] = useState<MasonryViewportRange>({
    start: 0,
    end: 0,
    count: 0,
  });
  /** Both media modes read the media-only source; visuals-only splits each post into tiles. */
  const mediaMode = contentMode !== 'all-tweets';
  const activeStreamRows = mediaMode ? (streamMediaRows ?? streamSourceRows) : streamSourceRows;
  const activeGetMediaWindow = mediaMode ? getMediaWindow : undefined;
  const activeSourceTotalCount = mediaMode
    ? (mediaSourceTotalCount ?? sourceTotalCount)
    : sourceTotalCount;
  // The source is read once per view: captures landing while the reader scrolls must not
  // restart it (that collapsed the wall to its first batch and threw the scroll to the top).
  // The total count only decides whether a cached read is still current when the view opens.
  const sourceCacheKey = useMemo(
    () =>
      [
        storageKey || 'media-masonry',
        contentMode,
        mediaMode ? mediaSourceKey || 'media-stream' : 'tweet-stream',
      ].join(':'),
    [contentMode, mediaMode, mediaSourceKey, storageKey],
  );
  const activeSourceTotalCountRef = useRef(activeSourceTotalCount);
  activeSourceTotalCountRef.current = activeSourceTotalCount;
  const useSourceStream = Boolean(sourceMode && (activeGetMediaWindow || activeStreamRows));

  useEffect(() => {
    try {
      if (typeof localStorage === 'undefined' || !storageKey) return;
      const raw = localStorage.getItem(`${storageKey}:density`);
      if (raw === 'compact' || raw === 'comfortable') {
        setDensity(raw);
      }
    } catch {
      // ignore storage failures
    }
  }, [storageKey]);

  useEffect(() => {
    try {
      if (typeof localStorage === 'undefined' || !storageKey) return;
      localStorage.setItem(`${storageKey}:density`, density);
    } catch {
      // ignore storage failures
    }
  }, [density, storageKey]);

  useEffect(() => {
    try {
      localStorage.setItem(MEDIA_MULTI_MODE_STORAGE_KEY, multiMediaMode);
    } catch {
      // ignore storage failures
    }
  }, [multiMediaMode]);

  useEffect(() => {
    try {
      if (typeof localStorage === 'undefined' || !storageKey) return;
      const raw = localStorage.getItem(`${storageKey}:mode`);
      if (raw === 'all-tweets' || raw === 'media-only' || raw === 'visuals-only') {
        setContentMode(raw);
      }
    } catch {
      // ignore storage failures
    }
  }, [storageKey]);

  useEffect(() => {
    try {
      if (typeof localStorage === 'undefined' || !storageKey) return;
      localStorage.setItem(`${storageKey}:mode`, contentMode);
    } catch {
      // ignore storage failures
    }
  }, [contentMode, storageKey]);

  const arrayItems = useMemo<MasonryItem[]>(
    () => records.flatMap((tweet) => buildMasonryItems(tweet, contentMode)),
    [contentMode, records],
  );
  const baseItems = useSourceStream ? sourceItems : arrayItems;
  // A refreshed result list (live captures matching the search) grows at the top. While the
  // reader is scrolled into the wall, those new cards wait above the first card shown so
  // nothing in view moves; they appear once the reader is back at the top.
  const heldLeadIdRef = useRef('');
  const lastBaseFirstIdRef = useRef('');
  const [, setRevealVersion] = useState(0);
  const baseFirstId = baseItems[0]?.id ?? '';
  if (baseFirstId !== lastBaseFirstIdRef.current) {
    const shownFirstId = heldLeadIdRef.current || lastBaseFirstIdRef.current;
    const scrolled = (scrollParentRef.current?.scrollTop ?? 0) > 0;
    heldLeadIdRef.current =
      scrolled && shownFirstId && baseItems.some((item) => item.id === shownFirstId)
        ? shownFirstId
        : '';
    lastBaseFirstIdRef.current = baseFirstId;
  }
  const heldLeadId = heldLeadIdRef.current;
  const heldItemCount = useMemo(
    () =>
      heldLeadId
        ? Math.max(
            0,
            baseItems.findIndex((item) => item.id === heldLeadId),
          )
        : 0,
    [baseItems, heldLeadId],
  );
  const items = useMemo(
    () => (heldItemCount ? baseItems.slice(heldItemCount) : baseItems),
    [baseItems, heldItemCount],
  );
  useEffect(() => {
    const scrollParent = scrollParentRef.current;
    if (!scrollParent || !heldItemCount) return;
    const reveal = () => {
      if (scrollParent.scrollTop > 0) return;
      heldLeadIdRef.current = '';
      setRevealVersion((version) => version + 1);
    };
    reveal();
    scrollParent.addEventListener('scroll', reveal, { passive: true });
    return () => scrollParent.removeEventListener('scroll', reveal);
  }, [heldItemCount, scrollParentRef]);

  useEffect(() => {
    sourceItemsRef.current = sourceItems;
  }, [sourceItems]);

  const loadSourceUntil = async (targetMediaCount: number) => {
    if (
      !useSourceStream ||
      (!activeStreamRows && !activeGetMediaWindow) ||
      loadingSourceRef.current ||
      exhaustedSourceRef.current
    ) {
      return;
    }
    if (sourceItemsRef.current.length >= targetMediaCount) {
      return;
    }
    loadingSourceRef.current = true;
    setSourceLoading(true);
    const sourceGeneration = sourceGenerationRef.current;
    const beforeRows = scannedSourceRowsRef.current;
    const cacheKey = sourceCacheKeyRef.current || sourceCacheKey;
    const cache =
      readMasonrySourceCache(cacheKey) ?? createEmptyMasonrySourceCache(activeSourceTotalCount);
    let scannedRows = 0;
    let appendedItems = 0;
    try {
      const nextItems: MasonryItem[] = [];

      if (activeGetMediaWindow) {
        while (
          sourceItemsRef.current.length + nextItems.length < targetMediaCount &&
          scannedRows < SOURCE_SCAN_BATCH_ROWS &&
          !cache.exhausted
        ) {
          if (sourceGenerationRef.current !== sourceGeneration) return;
          const windowLimit =
            cache.nextRowIndex <= 0 ? SOURCE_INITIAL_WINDOW_BATCH_ROWS : SOURCE_WINDOW_BATCH_ROWS;
          const window = await activeGetMediaWindow(cache.nextRowIndex, windowLimit);
          if (sourceGenerationRef.current !== sourceGeneration) return;
          scannedRows += window.rows.length;
          cache.nextRowIndex += window.rows.length;
          scannedSourceRowsRef.current = Math.max(scannedSourceRowsRef.current, cache.nextRowIndex);
          setScannedSourceRows(scannedSourceRowsRef.current);
          for (const row of window.rows) {
            for (const item of buildMasonryItems(row, contentMode)) {
              nextItems.push(item);
              appendedItems += 1;
            }
          }
          cache.totalCount = window.totalCount || activeSourceTotalCount;
          if (!window.hasAfter || !window.rows.length) {
            cache.exhausted = true;
            exhaustedSourceRef.current = true;
            setSourceExhausted(true);
            break;
          }
        }
      } else if (activeStreamRows) {
        const iterator = iteratorRef.current ?? activeStreamRows()[Symbol.asyncIterator]();
        iteratorRef.current = iterator;
        while (
          sourceItemsRef.current.length + nextItems.length < targetMediaCount &&
          scannedRows < SOURCE_SCAN_BATCH_ROWS
        ) {
          if (sourceGenerationRef.current !== sourceGeneration) return;
          const next = await iterator.next();
          if (sourceGenerationRef.current !== sourceGeneration) return;
          if (next.done) {
            cache.exhausted = true;
            exhaustedSourceRef.current = true;
            setSourceExhausted(true);
            break;
          }
          scannedRows += 1;
          cache.nextRowIndex += 1;
          scannedSourceRowsRef.current += 1;
          if (scannedRows % 12 === 0) {
            setScannedSourceRows(scannedSourceRowsRef.current);
          }
          for (const item of buildMasonryItems(next.value, contentMode)) {
            nextItems.push(item);
            appendedItems += 1;
          }
        }
      }
      if (nextItems.length) {
        setSourceItems((current) => {
          if (sourceGenerationRef.current !== sourceGeneration) return current;
          const existing = new Set(current.map((item) => item.id));
          const deduped = nextItems.filter((item) => {
            if (existing.has(item.id)) return false;
            existing.add(item.id);
            return true;
          });
          if (!deduped.length) return current;
          const next = [...current, ...deduped];
          cache.items = next;
          cache.scannedRows = scannedSourceRowsRef.current;
          cache.exhausted = exhaustedSourceRef.current;
          writeMasonrySourceCache(cacheKey, cache);
          sourceItemsRef.current = next;
          return next;
        });
      } else {
        cache.items = sourceItemsRef.current;
        cache.scannedRows = scannedSourceRowsRef.current;
        cache.exhausted = exhaustedSourceRef.current;
        writeMasonrySourceCache(cacheKey, cache);
      }
    } finally {
      if (sourceGenerationRef.current === sourceGeneration) {
        loadingSourceRef.current = false;
        setScannedSourceRows(scannedSourceRowsRef.current);
        setSourceLoading(false);
      }
      recordPerfMetric({
        kind: 'viewer',
        name: 'media-source-scan',
        value: appendedItems,
        tags: {
          scannedRows,
          scannedRowsTotal: scannedSourceRowsRef.current,
          scannedRowsBefore: beforeRows,
          mediaItems: sourceItemsRef.current.length + appendedItems,
          targetMediaCount,
          exhausted: exhaustedSourceRef.current,
          sourceTotalCount: activeSourceTotalCount,
          windowBacked: Boolean(activeGetMediaWindow),
        },
      });
    }
  };

  useEffect(() => {
    sourceGenerationRef.current += 1;
    iteratorRef.current = null;
    loadingSourceRef.current = false;
    setSourceLoading(false);
    sourceCacheKeyRef.current = sourceCacheKey;

    if (!useSourceStream) {
      exhaustedSourceRef.current = false;
      scannedSourceRowsRef.current = 0;
      sourceItemsRef.current = [];
      setSourceItems([]);
      setScannedSourceRows(0);
      setSourceExhausted(false);
      return;
    }

    const totalCount = activeSourceTotalCountRef.current;
    const cached = readMasonrySourceCache(sourceCacheKey);
    if (cached && totalCount > 0 && cached.totalCount === totalCount) {
      exhaustedSourceRef.current = cached.exhausted;
      scannedSourceRowsRef.current = cached.scannedRows;
      sourceItemsRef.current = cached.items;
      setSourceItems(cached.items);
      setScannedSourceRows(cached.scannedRows);
      setSourceExhausted(cached.exhausted);
      return;
    }

    const empty = createEmptyMasonrySourceCache(totalCount);
    writeMasonrySourceCache(sourceCacheKey, empty);
    exhaustedSourceRef.current = false;
    scannedSourceRowsRef.current = 0;
    sourceItemsRef.current = [];
    setSourceItems([]);
    setScannedSourceRows(0);
    setSourceExhausted(false);
  }, [sourceCacheKey, useSourceStream]);

  useEffect(() => {
    if (!useSourceStream) return;
    void loadSourceUntil(SOURCE_INITIAL_MEDIA_TARGET);
  }, [activeSourceTotalCount, sourceCacheKey, sourceItems.length, useSourceStream]);

  const firstItemId = items[0]?.id || '';

  useEffect(() => {
    setVisibleCount((current) => {
      if (firstItemIdRef.current !== firstItemId) {
        firstItemIdRef.current = firstItemId;
        return Math.min(INITIAL_BATCH, Math.max(0, items.length));
      }
      if (items.length <= INITIAL_BATCH) {
        return Math.min(INITIAL_BATCH, Math.max(0, items.length));
      }
      if (current > items.length) {
        return items.length;
      }
      return Math.max(current, Math.min(INITIAL_BATCH, items.length));
    });
  }, [firstItemId, items.length]);

  useEffect(() => {
    const scrollParent = scrollParentRef.current;
    if (!scrollParent) return;

    const maybeGrow = () => {
      const remaining =
        scrollParent.scrollHeight - (scrollParent.scrollTop + scrollParent.clientHeight);
      if (remaining <= SCROLL_THRESHOLD_PX) {
        const nextVisibleCount = Math.min(items.length, visibleCount + BATCH_SIZE);
        setVisibleCount(nextVisibleCount);
        if (
          useSourceStream &&
          !sourceExhausted &&
          items.length <= nextVisibleCount + SOURCE_PREFETCH_MEDIA_AHEAD
        ) {
          void loadSourceUntil(nextVisibleCount + SOURCE_PREFETCH_MEDIA_AHEAD);
        }
      }
    };

    maybeGrow();
    scrollParent.addEventListener('scroll', maybeGrow, { passive: true });
    return () => scrollParent.removeEventListener('scroll', maybeGrow);
  }, [items.length, scrollParentRef, sourceExhausted, useSourceStream, visibleCount]);

  useEffect(() => {
    if (!useSourceStream || sourceExhausted) return;
    if (items.length <= visibleCount + SOURCE_PREFETCH_MEDIA_AHEAD) {
      void loadSourceUntil(visibleCount + SOURCE_PREFETCH_MEDIA_AHEAD);
    }
  }, [items.length, sourceExhausted, useSourceStream, visibleCount]);

  useLayoutEffect(() => {
    const node = rootRef.current;
    const scrollParent = scrollParentRef.current;
    if (!node && !scrollParent) return;

    const measure = () => {
      const nodeWidth = node?.clientWidth || 0;
      const scrollParentWidth = scrollParent?.clientWidth || 0;
      setContainerWidth(Math.max(nodeWidth, scrollParentWidth, 0));
    };

    measure();
    const observer = new ResizeObserver(() => measure());
    if (node) observer.observe(node);
    if (scrollParent && scrollParent !== node) observer.observe(scrollParent);
    return () => observer.disconnect();
  }, [scrollParentRef]);

  // Quotes of quotes arrive from X as bare ids; resolve the requested ones from the local archive.
  const [resolvedQuotes, setResolvedQuotes] = useState<ReadonlyMap<string, MasonryQuote>>(
    () => new Map(),
  );
  /** Quote ids whose archive lookup finished, found or not. */
  const [settledQuoteIds, setSettledQuoteIds] = useState<ReadonlySet<string>>(() => new Set());
  const requestedQuoteIdsRef = useRef(new Set<string>());
  useEffect(() => {
    const ids: string[] = [];
    for (let index = 0; index < Math.min(visibleCount, items.length); index += 1) {
      const id = items[index]!.quotedTweet?.quotedTweetId;
      if (id && !requestedQuoteIdsRef.current.has(id)) {
        requestedQuoteIdsRef.current.add(id);
        ids.push(id);
      }
    }
    if (!ids.length) return;
    void db
      .extGetTweetsByIds(ids)
      .then((tweets) => {
        if (!tweets?.length) return;
        setResolvedQuotes((current) => {
          const next = new Map(current);
          for (const tweet of tweets)
            next.set(tweet.rest_id, buildMasonryQuote(tweet, MAX_QUOTE_DEPTH));
          return next;
        });
      })
      .catch(() => {
        // Unresolved quotes keep their link to x.com.
      })
      .finally(() => {
        setSettledQuoteIds((current) => {
          const next = new Set(current);
          for (const id of ids) next.add(id);
          return next;
        });
      });
  }, [items, visibleCount]);
  // A card mounted before its nested quote resolves grows once it does and pushes every card
  // below it in that column, even above the viewport. Cards wait from the first unresolved one.
  const readyCount = useMemo(() => {
    const limit = Math.min(visibleCount, items.length);
    for (let index = 0; index < limit; index += 1) {
      const id = items[index]!.quotedTweet?.quotedTweetId;
      if (id && !settledQuoteIds.has(id)) return index;
    }
    return limit;
  }, [items, settledQuoteIds, visibleCount]);
  const visibleItems = useMemo(() => items.slice(0, readyCount), [items, readyCount]);
  const visibleItemIndexById = useMemo(() => {
    const indexById = new Map<string, number>();
    visibleItems.forEach((item, index) => indexById.set(item.id, index));
    return indexById;
  }, [visibleItems]);
  const gapPx = density === 'compact' ? COMPACT_GAP : COMFORTABLE_GAP;
  const useNarrowCards = !fullscreen;
  const targetCardWidth =
    density === 'compact'
      ? useNarrowCards
        ? NARROW_COMPACT_CARD_WIDTH
        : COMPACT_CARD_WIDTH
      : useNarrowCards
        ? NARROW_COMFORTABLE_CARD_WIDTH
        : COMFORTABLE_CARD_WIDTH;
  const computedColumnCount = Math.max(
    1,
    containerWidth ? Math.floor((containerWidth + gapPx) / (targetCardWidth + gapPx)) : 1,
  );
  const minColumnCount = !fullscreen && containerWidth >= 520 ? 2 : 1;
  const maxColumnCount = fullscreen ? 6 : 4;
  const columnCount = Math.max(minColumnCount, Math.min(maxColumnCount, computedColumnCount));
  const columnWidth =
    containerWidth > 0
      ? (containerWidth - gapPx * Math.max(0, columnCount - 1)) / columnCount
      : targetCardWidth;

  const columns = useMemo(
    () => buildStableColumns(visibleItems, columnCount, columnWidth, density, multiMediaMode),
    [columnCount, columnWidth, density, multiMediaMode, visibleItems],
  );
  const scrollAnchorRef = useRef<MasonryScrollAnchor | null>(null);
  useEffect(() => {
    const root = rootRef.current;
    const scrollParent = scrollParentRef.current;
    if (!root || !scrollParent) return;

    const measure = () => {
      viewportRafRef.current = null;
      // A layout change in this frame (a resize rewrapping text) lands before the observers
      // report it; settle it against the old anchor before picking the new one.
      restoreScrollAnchor(scrollAnchorRef.current, root, scrollParent);
      const viewportRect = scrollParent.getBoundingClientRect();
      const scrollTop = scrollParent.scrollTop;
      const cards = Array.from(root.querySelectorAll<HTMLElement>('article[data-masonry-index]'));
      let start = Number.POSITIVE_INFINITY;
      let end = -1;
      let count = 0;
      let anchor: MasonryScrollAnchor | null = null;
      let anchorDistance = Number.POSITIVE_INFINITY;
      for (const card of cards) {
        const rect = card.getBoundingClientRect();
        if (rect.bottom < viewportRect.top || rect.top > viewportRect.bottom) continue;
        const index = Number(card.dataset.masonryIndex ?? -1);
        if (!Number.isFinite(index) || index < 0) continue;
        start = Math.min(start, index);
        end = Math.max(end, index);
        count += 1;
        const distance = Math.abs(rect.top - viewportRect.top);
        if (distance < anchorDistance && card.dataset.masonryKey) {
          anchorDistance = distance;
          anchor = {
            key: card.dataset.masonryKey,
            contentTop: rect.top - viewportRect.top + scrollTop,
          };
        }
      }
      // At the very top new content may push in from above; only anchor once scrolled.
      scrollAnchorRef.current = scrollTop > 0 ? anchor : null;
      const nextRange =
        count > 0
          ? { start, end, count }
          : {
              start: 0,
              end: Math.max(0, Math.min(visibleItems.length, visibleCount) - 1),
              count: 0,
            };
      setViewportRange((current) =>
        current.start === nextRange.start &&
        current.end === nextRange.end &&
        current.count === nextRange.count
          ? current
          : nextRange,
      );
    };

    const scheduleMeasure = () => {
      if (viewportRafRef.current !== null) return;
      viewportRafRef.current = window.requestAnimationFrame(measure);
    };

    scheduleMeasure();
    scrollParent.addEventListener('scroll', scheduleMeasure, { passive: true });
    window.addEventListener('resize', scheduleMeasure);
    return () => {
      scrollParent.removeEventListener('scroll', scheduleMeasure);
      window.removeEventListener('resize', scheduleMeasure);
      if (viewportRafRef.current !== null) {
        window.cancelAnimationFrame(viewportRafRef.current);
        viewportRafRef.current = null;
      }
    };
  }, [columnCount, density, scrollParentRef, visibleCount, visibleItems.length]);

  // Cards render normally until they sit far from the viewport, then skip rendering through
  // `content-visibility: auto`. Letting the browser decide alone paints cards that scroll (or are
  // appended) into view as empty shells for a frame, which flashes during fast scrolling.
  const farCardObserverRef = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    const scrollParent = scrollParentRef.current;
    if (!scrollParent || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          entry.target.toggleAttribute('data-masonry-far', !entry.isIntersecting);
        }
      },
      { root: scrollParent, rootMargin: `${MASONRY_RENDER_AHEAD_VIEWPORTS * 100}% 0px` },
    );
    farCardObserverRef.current = observer;
    return () => {
      observer.disconnect();
      farCardObserverRef.current = null;
    };
  }, [scrollParentRef]);
  useEffect(() => {
    const observer = farCardObserverRef.current;
    const root = rootRef.current;
    if (!observer || !root) return;
    for (const card of root.querySelectorAll('article[data-masonry-index]')) {
      observer.observe(card);
    }
  }, [columns]);

  // Keep the anchored card in place across layout changes: a reflow of the columns (resize,
  // density, inserted cards) commits here before paint, and a card changing height resizes its
  // column, which the observer reports before paint too.
  const columnResizeObserverRef = useRef<ResizeObserver | null>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const scrollParent = scrollParentRef.current;
    if (!root || !scrollParent) return;
    restoreScrollAnchor(scrollAnchorRef.current, root, scrollParent);
    if (typeof ResizeObserver === 'undefined') return;
    const observer =
      columnResizeObserverRef.current ??
      new ResizeObserver(() => {
        const currentRoot = rootRef.current;
        const currentScrollParent = scrollParentRef.current;
        if (currentRoot && currentScrollParent) {
          restoreScrollAnchor(scrollAnchorRef.current, currentRoot, currentScrollParent);
        }
      });
    columnResizeObserverRef.current = observer;
    observer.disconnect();
    for (const column of root.querySelectorAll('[data-masonry-column]')) observer.observe(column);
  }, [columns, scrollParentRef]);
  useEffect(() => () => columnResizeObserverRef.current?.disconnect(), []);

  const renderedStart = viewportRange.count ? viewportRange.start + 1 : visibleItems.length ? 1 : 0;
  const renderedEnd = viewportRange.count
    ? viewportRange.end + 1
    : Math.min(visibleItems.length, visibleCount);
  const renderedCount = viewportRange.count || visibleItems.length;
  const sourceStatus = sourceLoading ? 'loading' : sourceExhausted ? 'complete' : 'idle';
  const sourceTotalLabel = activeSourceTotalCount || '?';
  const primaryStatus = useSourceStream
    ? sourceLoading
      ? t('loading source {{scanned}}/{{total}}', {
          scanned: scannedSourceRows,
          total: sourceTotalLabel,
        })
      : t('source {{status}} {{scanned}}/{{total}}', {
          status: t(sourceStatus),
          scanned: scannedSourceRows,
          total: sourceTotalLabel,
        })
    : mediaMode
      ? t('media {{count}}', { count: items.length })
      : `tweets ${items.length}`;
  const diagnosticsActions = useMemo(
    () => (
      <div class="flex items-center gap-1.5">
        <div class="sm-segmented" role="group" aria-label="Tweet mode">
          <button
            type="button"
            class="sm-segmented-btn sm-btn sm-btn-icon-xs"
            data-active={contentMode === 'all-tweets' ? 'true' : undefined}
            onClick={() => setContentMode('all-tweets')}
            title="All Tweets"
            aria-label="All Tweets"
          >
            <IconMessageCircle size={13} />
          </button>
          <button
            type="button"
            class="sm-segmented-btn sm-btn sm-btn-icon-xs"
            data-active={contentMode === 'media-only' ? 'true' : undefined}
            onClick={() => setContentMode('media-only')}
            title="Media Only"
            aria-label="Media Only"
          >
            <IconPhoto size={13} />
          </button>
          <button
            type="button"
            class="sm-segmented-btn sm-btn sm-btn-icon-xs"
            data-active={contentMode === 'visuals-only' ? 'true' : undefined}
            onClick={() => setContentMode('visuals-only')}
            title="Visuals Only"
            aria-label="Visuals Only"
          >
            <IconLayoutDashboard size={13} />
          </button>
        </div>
        {contentMode === 'visuals-only' ? null : (
          <div class="sm-segmented" role="group" aria-label="Multi-media">
            <button
              type="button"
              class="sm-segmented-btn"
              data-active={multiMediaMode === 'mosaic' ? 'true' : undefined}
              onClick={() => setMultiMediaMode('mosaic')}
              title="Mosaic"
              aria-label="Mosaic"
            >
              Mosaic
            </button>
            <button
              type="button"
              class="sm-segmented-btn"
              data-active={multiMediaMode === 'carousel' ? 'true' : undefined}
              onClick={() => setMultiMediaMode('carousel')}
              title="Carousel"
              aria-label="Carousel"
            >
              Carousel
            </button>
          </div>
        )}
        <div class="sm-segmented" role="group" aria-label="Tweet density">
          <button
            type="button"
            class="sm-segmented-btn sm-btn sm-btn-icon-xs"
            data-active={density === 'comfortable' ? 'true' : undefined}
            onClick={() => setDensity('comfortable')}
            title={t('Comfortable density')}
            aria-label={t('Comfortable density')}
          >
            <IconTable size={13} />
          </button>
          <button
            type="button"
            class="sm-segmented-btn sm-btn sm-btn-icon-xs"
            data-active={density === 'compact' ? 'true' : undefined}
            onClick={() => setDensity('compact')}
            title={t('Compact density')}
            aria-label={t('Compact density')}
          >
            <IconLayoutColumns size={13} />
          </button>
        </div>
      </div>
    ),
    [contentMode, density, multiMediaMode, t],
  );
  const diagnostics = useMemo<BaseTableAlternateViewDiagnostics>(
    () => ({
      primary: primaryStatus,
      details: [
        ...(heldItemCount
          ? [
              {
                key: 'held',
                label: `${heldItemCount} new at top`,
                minWidth: 'sm' as const,
              },
            ]
          : []),
        {
          key: 'rendered',
          label: t('rendered {{rendered}}/{{total}} (window {{start}}-{{end}})', {
            rendered: renderedCount,
            total: items.length,
            start: renderedStart,
            end: renderedEnd,
          }),
          minWidth: 'sm',
        },
        {
          key: 'loaded-media',
          label: mediaMode
            ? t('loaded media {{count}}', { count: items.length })
            : `loaded tweets ${items.length}`,
          minWidth: 'md',
        },
        {
          key: 'source-rows',
          label: useSourceStream
            ? t('source rows {{scanned}}/{{total}} {{status}}', {
                scanned: scannedSourceRows,
                total: sourceTotalLabel,
                status: t(sourceStatus),
              })
            : `result rows ${records.length}`,
          minWidth: 'lg',
        },
      ],
      actions: diagnosticsActions,
    }),
    [
      contentMode,
      diagnosticsActions,
      heldItemCount,
      items.length,
      primaryStatus,
      records.length,
      multiMediaMode,
      renderedEnd,
      renderedStart,
      renderedCount,
      scannedSourceRows,
      sourceStatus,
      sourceTotalLabel,
      t,
      useSourceStream,
    ],
  );

  useEffect(() => {
    onDiagnosticsChange?.(diagnostics);
  }, [diagnostics, onDiagnosticsChange]);

  useEffect(() => {
    return () => onDiagnosticsChange?.(null);
  }, [onDiagnosticsChange]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    if (!highlightTerms?.length) {
      if (highlightHadTermsRef.current) {
        clearTextHighlights(root);
        highlightHadTermsRef.current = false;
      }
      return;
    }
    highlightHadTermsRef.current = true;
    applyTextHighlights(root, highlightTerms, {
      extraSkipSelector: MASONRY_HIGHLIGHT_SKIP_SELECTOR,
    });
    return () => {
      clearTextHighlights(root);
    };
  }, [columns, contentMode, density, highlightTerms, resolvedQuotes, viewportRange, visibleCount]);

  if (!items.length) {
    return (
      <div ref={rootRef} class="w-full min-w-0 px-3 py-3">
        <div class="flex h-[320px] items-center justify-center gap-2 font-sm-mono text-xs text-sm-fg-muted">
          {sourceLoading || (useSourceStream && !sourceExhausted) ? (
            <>
              <Spinner size="sm" label={mediaMode ? t('Loading media.') : 'Loading tweets.'} />
              {mediaMode ? t('Loading media.') : 'Loading tweets.'}
            </>
          ) : mediaMode ? (
            t('No media available.')
          ) : (
            'No tweets available.'
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      class="w-full min-w-0 px-3.5 py-3.5"
      onClick={(event) => {
        if (!highlightTerms?.length) return;
        const target = event.target as Element | null;
        if (!target?.closest('.sm-tweet-show-more')) return;
        const root = rootRef.current;
        if (!root) return;
        const schedule =
          globalThis.requestAnimationFrame ?? ((cb: () => void) => setTimeout(cb, 0));
        schedule(() => {
          if (rootRef.current && highlightTerms.length) {
            applyTextHighlights(rootRef.current, highlightTerms, {
              extraSkipSelector: MASONRY_HIGHLIGHT_SKIP_SELECTOR,
            });
          }
        });
      }}
    >
      <div class="flex items-start" style={{ gap: `${gapPx}px` }}>
        {columns.map((column, columnIndex) => (
          <div key={`column-${columnIndex}`} class="min-w-0 flex-1" data-masonry-column="">
            {column.items.map((item) =>
              contentMode === 'visuals-only' ? (
                <MediaWallTile
                  key={item.id}
                  item={item}
                  masonryIndex={visibleItemIndexById.get(item.id) ?? 0}
                  density={density}
                  onOpenMedia={onOpenMedia}
                />
              ) : (
                <TweetCard
                  key={item.id}
                  item={item}
                  masonryIndex={visibleItemIndexById.get(item.id) ?? 0}
                  density={density}
                  multiMediaMode={multiMediaMode}
                  resolvedQuotes={resolvedQuotes}
                  onOpenMedia={onOpenMedia}
                  onOpenTweet={setDetailTweet}
                />
              ),
            )}
          </div>
        ))}
      </div>
      <TweetDetailModal
        tweet={detailTweet}
        highlightTerms={highlightTerms}
        onClose={() => setDetailTweet(null)}
        onOpenMedia={onOpenMedia}
      />
    </div>
  );
}
