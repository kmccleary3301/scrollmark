import { ComponentType, JSX } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';

import { Modal, MultiSelect } from '@/components/common';
import { Kbd } from '@/components/ui';
import { TranslationKey, useTranslation } from '@/i18n';
import {
  extractHydrationRecordId,
  extractStableRecordId,
  ResultSetSnapshot,
} from '@/utils/result-set';
import { SEARCH_OPERATOR_HELP_ENTRIES } from '@/utils/search-query';
import {
  applySearchAutocompleteSuggestion,
  getActiveDateOperatorContext,
  type SearchAutocompleteSuggestion,
} from '@/utils/search-autocomplete';
import {
  appendSearchHistoryEntry,
  readRecentUniqueQueries,
  readSavedSearches,
  readSearchHistory,
  toggleSavedSearch,
} from '@/utils/search-history';
import type { SearchMatchReason } from '@/utils/advanced-table-search';
import { applyTextHighlights, clearTextHighlights } from '@/utils/text-highlight';
import { useSignalState, useToggle } from '@/utils/common';
import { nowMs, recordPerfMetric } from '@/core/perf/metrics';
import type { SearchDocumentRow } from '@/core/database/manager';
import type {
  ResultEntityType,
  ResultSourceDescriptor,
  ResultWindow,
  SearchDocumentResultCursor,
} from '@/core/database/result-source';
import { createExplicitSelectionResultSource } from '@/core/database/id-result-sources';
import { flexRender, useReactTable } from '@/utils/react-table';
import {
  IconBookmark,
  IconBookmarkFilled,
  IconInfoCircle,
  IconLayoutGrid,
  IconArrowsMaximize,
  IconArrowsMinimize,
  IconSearch,
  IconSortAscending,
  IconSortDescending,
  IconTable,
  IconX,
} from '@tabler/icons-preact';
import { ColumnDef, getCoreRowModel, Row, RowData, Table } from '@tanstack/table-core';

import { ExportDataModal } from '../modals/export-data';
import { MediaPreviewModal } from './media-preview-modal';
import { TweetDetailModal, isTweetRecord } from './tweet-detail-modal';
import type { Tweet } from '@/types';
import type { MediaPreviewContext } from './media-preview-modal';
import { useResultSetController } from './use-result-set-controller';

const VIRTUAL_OVERSCAN_ROWS = 12;
const VIRTUAL_INITIAL_ROW_HEIGHT = 74;
const VIEWER_PREFETCH_VIEWPORTS = 4;
const VIRTUAL_OVERSCAN_PX = 1600;
const VIRTUAL_MAX_WINDOW_ROWS = 90;
const VIRTUAL_SCROLL_UPDATE_PX = 24;
const ROW_HEIGHT_CACHE_LIMIT = 2500;
const ROW_HEIGHT_CHANGE_EPSILON = 2;
const ROW_HEIGHT_ESTIMATE_CALIBRATION_ROWS = 96;
/** Rows to keep loaded beyond the rendered range; source windows refetch only past this margin. */
const SOURCE_WINDOW_EDGE_ROWS = 24;
const SOURCE_WINDOW_PREFETCH_ROWS = 72;
const LARGE_ALTERNATE_VIEW_SOURCE_THRESHOLD = 10_000;
const MEDIA_PREVIEW_DOCK_KEY = 'scrollmark_media_preview_dock_after_close_v1';

type RowHeightCacheEntry = {
  height: number;
  touchedAt: number;
};

// For opening media preview modal in column definitions.
declare module '@tanstack/table-core' {
  interface TableMeta<TData extends RowData> {
    mediaPreview: string;
    setMediaPreview: (url: string, context?: MediaPreviewContext) => void;
    mediaPreviewContext?: MediaPreviewContext;
    rawDataPreview: TData | null;
    setRawDataPreview: (data: TData | null) => void;
    isAllResultRowsSelected?: () => boolean;
    isSomeResultRowsSelected?: () => boolean;
    toggleAllResultRowsSelected?: () => void;
    isResultRowSelected?: (rowId: string) => boolean;
    toggleResultRowSelected?: (rowId: string) => void;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface ColumnMeta<TData extends RowData, TValue> {
    exportable?: boolean;
    exportKey?: string;
    exportHeader?: string;
    defaultVisible?: boolean;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    exportValue?: (row: Row<TData>) => any;
  }
}

type BaseTableViewProps<T> = {
  title: string;
  viewStateKey?: string;
  searchHistoryScope?: string;
  fullscreen?: boolean;
  onFullscreenChange?: (value: boolean) => void;
  loading?: boolean;
  loadingMore?: boolean;
  loadedCount?: number;
  totalCount?: number;
  hasMore?: boolean;
  sourceMode?: boolean;
  sourceModeFiltersActive?: boolean;
  sourceWindowStartIndex?: number;
  resultSourceDescriptor?: ResultSourceDescriptor;
  resultEntityType?: ResultEntityType;
  onSourceWindowChange?: (startIndex: number, endIndex: number) => void;
  streamSourceRows?: () => AsyncIterable<T>;
  streamMediaRows?: () => AsyncIterable<T>;
  mediaSourceKey?: string;
  mediaSourceTotalCount?: number;
  getMediaWindow?: (
    startIndex: number,
    limit: number,
  ) => Promise<ResultWindow<T, SearchDocumentResultCursor>>;
  onBookmarkFolderSelectionChange?: (folderIds: string[]) => void;
  loadMore?: () => Promise<void>;
  loadAll?: () => Promise<void>;
  hydrateRecordsByIds?: (ids: string[]) => Promise<T[]>;
  records: T[];
  searchDocuments?: SearchDocumentRow[];
  searchDocumentsLoading?: boolean;
  searchDocumentsLoaded?: boolean;
  searchDocumentTotalCount?: number;
  searchDocumentsBlockedReason?: string;
  loadSearchDocuments?: () => Promise<SearchDocumentRow[]>;
  loadSearchDocumentChunks?: (args: {
    chunkSize?: number;
    isCancelled?: () => boolean;
    onChunk: (
      documents: SearchDocumentRow[],
      progress: { loaded: number; totalCount: number },
    ) => void;
  }) => Promise<{ loaded: number; totalCount: number; cancelled: boolean }>;
  columns: ColumnDef<T>[];
  clear: () => void;
  showClearButton?: boolean;
  renderActions?: (
    table: Table<T>,
    context: {
      loading: boolean;
      loadingMore: boolean;
      loadedCount: number;
      totalCount: number;
      resultRecords: T[];
      visibleRecords: T[];
    },
  ) => JSX.Element;
  renderExtra?: (table: Table<T>, context: BaseTableRenderContext<T>) => JSX.Element;
  bookmarkFolderOptions?: Array<{ label: string; value: string }>;
  alternateViews?: BaseTableAlternateView<T>[];
};

export type BaseTableRenderContext<T> = {
  resultSetSnapshot: ResultSetSnapshot;
  resultRecords: T[];
  selectedRecords: T[];
  selectionMode: 'all' | 'explicit';
  selectionExcludedRecordIds: string[];
};

export type BaseTableAlternateViewProps<T> = {
  records: T[];
  scrollParentRef: { current: HTMLElement | null };
  onOpenMedia: (url: string, context?: MediaPreviewContext) => void;
  storageKey?: string;
  fullscreen?: boolean;
  sourceMode?: boolean;
  sourceTotalCount?: number;
  streamSourceRows?: () => AsyncIterable<T>;
  streamMediaRows?: () => AsyncIterable<T>;
  mediaSourceKey?: string;
  mediaSourceTotalCount?: number;
  getMediaWindow?: (
    startIndex: number,
    limit: number,
  ) => Promise<ResultWindow<T, SearchDocumentResultCursor>>;
  onDiagnosticsChange?: (diagnostics: BaseTableAlternateViewDiagnostics | null) => void;
  highlightTerms?: string[];
};

export type BaseTableDiagnosticDetail = {
  key: string;
  label: string;
  minWidth?: 'sm' | 'md' | 'lg' | 'xl';
};

export type BaseTableAlternateViewDiagnostics = {
  primary: string;
  details?: BaseTableDiagnosticDetail[];
  actions?: JSX.Element;
};

export type BaseTableAlternateView<T> = {
  id: string;
  label: string;
  icon: 'table' | 'grid';
  sourceBacked?: boolean;
  component: ComponentType<BaseTableAlternateViewProps<T>>;
};

function diagnosticVisibilityClass(minWidth: BaseTableDiagnosticDetail['minWidth'] = 'sm'): string {
  switch (minWidth) {
    case 'md':
      return 'hidden md:inline';
    case 'lg':
      return 'hidden lg:inline';
    case 'xl':
      return 'hidden xl:inline';
    case 'sm':
    default:
      return 'hidden sm:inline';
  }
}

type RowOffsets = {
  total: number;
  offsetAt: (index: number) => number;
  indexAt: (offset: number) => number;
};

function findVirtualIndexForOffset(offsets: number[], offset: number): number {
  if (offset <= 0 || offsets.length <= 1) return 0;
  let low = 0;
  let high = offsets.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if ((offsets[mid] || 0) <= offset) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return Math.max(0, Math.min(offsets.length - 2, low));
}

/**
 * Offsets for a source-backed list whose rows are mostly not loaded: every row counts as
 * `estimate` tall except the rows measured so far. Keeping measured rows in the model means a
 * shifting render window lands rows exactly where they already were.
 */
function createSourceRowOffsets(
  measured: ReadonlyMap<number, number>,
  rowCount: number,
  estimate: number,
): RowOffsets {
  const indices = [...measured.keys()].filter((index) => index < rowCount).sort((a, b) => a - b);
  const prefix = new Float64Array(indices.length + 1);
  for (let k = 0; k < indices.length; k += 1) {
    prefix[k + 1] = prefix[k]! + measured.get(indices[k]!)! - estimate;
  }
  const offsetAt = (index: number) => {
    let low = 0;
    let high = indices.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (indices[mid]! < index) low = mid + 1;
      else high = mid;
    }
    return index * estimate + prefix[low]!;
  };
  return {
    total: offsetAt(rowCount),
    offsetAt,
    indexAt: (offset) => {
      if (offset <= 0 || rowCount <= 1) return 0;
      let low = 0;
      let high = rowCount - 1;
      while (low < high) {
        const mid = Math.floor((low + high + 1) / 2);
        if (offsetAt(mid) <= offset) low = mid;
        else high = mid - 1;
      }
      return low;
    },
  };
}

function trimRowHeightCache(cache: Map<string, RowHeightCacheEntry>) {
  if (cache.size <= ROW_HEIGHT_CACHE_LIMIT) return;
  const staleEntries = [...cache.entries()].sort(
    (left, right) => left[1].touchedAt - right[1].touchedAt,
  );
  for (const [key] of staleEntries.slice(0, cache.size - ROW_HEIGHT_CACHE_LIMIT)) {
    cache.delete(key);
  }
}

/**
 * Basic table view.
 */
export function BaseTableView<T>({
  title,
  viewStateKey,
  searchHistoryScope,
  fullscreen,
  onFullscreenChange,
  loading = false,
  loadingMore = false,
  loadedCount = 0,
  totalCount = 0,
  hasMore = false,
  sourceMode = false,
  sourceModeFiltersActive = false,
  sourceWindowStartIndex = 0,
  resultSourceDescriptor,
  resultEntityType,
  onSourceWindowChange,
  streamSourceRows,
  streamMediaRows,
  mediaSourceKey,
  mediaSourceTotalCount,
  getMediaWindow,
  onBookmarkFolderSelectionChange,
  loadMore,
  loadAll,
  hydrateRecordsByIds,
  records,
  searchDocuments,
  searchDocumentsLoading,
  searchDocumentsLoaded,
  searchDocumentTotalCount,
  searchDocumentsBlockedReason,
  loadSearchDocuments,
  loadSearchDocumentChunks,
  columns,
  clear,
  showClearButton = true,
  renderActions,
  renderExtra,
  bookmarkFolderOptions,
  alternateViews,
}: BaseTableViewProps<T>) {
  const { t } = useTranslation();
  const openedAtRef = useRef(nowMs());
  const firstRowsReportedRef = useRef(false);
  const firstInteractiveReportedRef = useRef(false);
  const firstStableLayoutReportedRef = useRef(false);

  // Control modal visibility for previewing media and JSON data.
  const [mediaPreview, setMediaPreview] = useSignalState('');
  const [mediaPreviewContext, setMediaPreviewContext] = useSignalState<
    MediaPreviewContext | undefined
  >(undefined);
  const [showMediaModal, setShowMediaModal] = useSignalState(false);
  const [dockMediaPreviewAfterClose, setDockMediaPreviewAfterClose] = useState(() => {
    try {
      return localStorage.getItem(MEDIA_PREVIEW_DOCK_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [rawDataPreview, setRawDataPreview] = useSignalState<T | null>(null);
  /** Tweet rows open as an enlarged card; other records open the raw inspector. */
  const [tweetDetail, setTweetDetail] = useState<Tweet | null>(null);
  const openRowDetail = (record: T) => {
    if (isTweetRecord(record)) setTweetDetail(record);
    else setRawDataPreview(record);
  };

  useEffect(() => {
    try {
      localStorage.setItem(MEDIA_PREVIEW_DOCK_KEY, dockMediaPreviewAfterClose ? '1' : '0');
    } catch {
      // ignore storage failures
    }
  }, [dockMediaPreviewAfterClose]);

  const closeMediaPreviewModal = useCallback(() => {
    setShowMediaModal(false);
    if (!dockMediaPreviewAfterClose) {
      setMediaPreview('');
      setMediaPreviewContext(undefined);
    }
  }, [dockMediaPreviewAfterClose, setMediaPreview, setMediaPreviewContext, setShowMediaModal]);

  const openMediaPreview = useCallback(
    (url: string, context?: MediaPreviewContext) => {
      setMediaPreview(url);
      setMediaPreviewContext(context);
      setShowMediaModal(true);
    },
    [setMediaPreview, setMediaPreviewContext, setShowMediaModal],
  );

  const [showSearchHelp, toggleShowSearchHelp] = useToggle(false);
  const [searchHistoryCount, setSearchHistoryCount] = useState(0);
  const [savedSearchQueries, setSavedSearchQueries] = useState<string[]>(() =>
    readSavedSearches().map((entry) => entry.query),
  );
  const searchInputRef = useRef<HTMLInputElement>(null);
  const autocompletePopoverRef = useRef<HTMLDivElement>(null);
  const autocompleteSeqRef = useRef(0);
  const [autocompleteSuggestions, setAutocompleteSuggestions] = useState<
    SearchAutocompleteSuggestion[]
  >([]);
  const [autocompleteOpen, setAutocompleteOpen] = useState(false);
  const [autocompleteActiveIndex, setAutocompleteActiveIndex] = useState(0);
  const [searchCursorOffset, setSearchCursorOffset] = useState(0);
  const {
    searchQuery,
    setSearchQuery,
    triggerSearchPrewarm,
    requestSearchAutocomplete,
    normalizedSearchQuery,
    selectedFolders,
    setSelectedFolders,
    rowSelection,
    setRowSelection,
    sorting,
    setSorting,
    selectionMode,
    setSelectionMode,
    isFullscreen,
    setIsFullscreen,
    activeViewId,
    setActiveViewId,
    searchResult,
    searchPending,
    searchReadinessState,
    sortedRecords,
    currentResultIds,
    handleRowSelectionChange,
    selectedRecords,
    selectedRecordIds,
    streamSearchResultRows,
    resultSetSnapshot,
    resolvedViewStateKey,
  } = useResultSetController({
    title,
    viewStateKey,
    fullscreen,
    onFullscreenChange,
    records,
    columns,
    alternateViews,
    searchDocuments,
    searchDocumentsLoading,
    searchDocumentsLoaded,
    searchDocumentTotalCount,
    searchDocumentsBlockedReason,
    loadSearchDocuments,
    loadSearchDocumentChunks,
    hydrateRecordsByIds,
    folderScopeSourceBacked: sourceModeFiltersActive,
    resultSourceDescriptor,
    resultEntityType,
    resultSourceTotalCount: totalCount,
  });

  const operatorHelpGroups = useMemo(() => {
    const groups = new Map<string, typeof SEARCH_OPERATOR_HELP_ENTRIES>();
    for (const entry of SEARCH_OPERATOR_HELP_ENTRIES) {
      const rows = groups.get(entry.category) || [];
      rows.push(entry);
      groups.set(entry.category, rows);
    }
    return [...groups.entries()];
  }, []);
  const activeAlternateView = useMemo(
    () => alternateViews?.find((view) => view.id === activeViewId) ?? null,
    [activeViewId, alternateViews],
  );
  const tableTelemetryActive = !activeAlternateView;
  const [alternateDiagnostics, setAlternateDiagnostics] =
    useState<BaseTableAlternateViewDiagnostics | null>(null);
  const handleAlternateDiagnosticsChange = useCallback(
    (diagnostics: BaseTableAlternateViewDiagnostics | null) => {
      setAlternateDiagnostics(diagnostics);
    },
    [],
  );
  useEffect(() => {
    setAlternateDiagnostics(null);
  }, [activeAlternateView?.id, normalizedSearchQuery]);
  const activeAlternateViewBlocked =
    Boolean(activeAlternateView) &&
    sourceMode &&
    totalCount > LARGE_ALTERNATE_VIEW_SOURCE_THRESHOLD &&
    activeAlternateView?.sourceBacked !== true &&
    !normalizedSearchQuery;
  const searchScopedAlternateView = Boolean(activeAlternateView && normalizedSearchQuery);
  const alternateSourceMode = searchScopedAlternateView ? false : sourceMode;
  const alternateSourceTotalCount = searchScopedAlternateView ? sortedRecords.length : totalCount;
  const alternateStreamSourceRows = searchScopedAlternateView ? undefined : streamSourceRows;
  const alternateMediaSourceKey = searchScopedAlternateView ? undefined : mediaSourceKey;
  const alternateMediaSourceTotalCount = searchScopedAlternateView
    ? undefined
    : mediaSourceTotalCount;
  const alternateGetMediaWindow = searchScopedAlternateView ? undefined : getMediaWindow;
  const alternateStreamMediaRows = searchScopedAlternateView ? undefined : streamMediaRows;
  const handleBookmarkFolderSelectionChange = (folderIds: string[]) => {
    onBookmarkFolderSelectionChange?.(folderIds);
    setSelectedFolders(folderIds);
  };

  useEffect(() => {
    onBookmarkFolderSelectionChange?.(selectedFolders);
  }, [onBookmarkFolderSelectionChange, selectedFolders]);
  const metricTags = useMemo(
    () => ({
      title,
      viewStateKey: viewStateKey || '',
      resolvedViewStateKey,
      activeViewId,
      fullscreen: isFullscreen,
    }),
    [activeViewId, isFullscreen, resolvedViewStateKey, title, viewStateKey],
  );

  useEffect(() => {
    recordPerfMetric({
      kind: 'viewer',
      name: 'table-open-start',
      value: totalCount,
      tags: {
        ...metricTags,
        loadedCount,
        totalCount,
        searchDocuments: searchDocuments?.length ?? 0,
      },
    });
  }, []);

  // Infinite scrolling batch renderer.
  const scrollAreaRef = useRef<HTMLElement | null>(null);
  const tbodyRef = useRef<HTMLTableSectionElement | null>(null);
  const scrollTopRef = useRef(0);
  const scrollRafRef = useRef<number | null>(null);
  const rowHeightsRef = useRef(new Map<string, RowHeightCacheEntry>());
  // Source mode measures by absolute row index; the map shifts on prepends and resets on scope change.
  const sourceRowHeightsRef = useRef(new Map<number, number>());
  const sourceRowHeightsScopeRef = useRef('');
  const previousSourceBrowseRef = useRef<{ scopePrefix: string; totalRows: number } | null>(null);
  const previousListPrependRef = useRef<{
    scopePrefix: string;
    totalRows: number;
    anchorKey: string;
    anchorIndex: number;
    anchorOffset: number;
  } | null>(null);
  // Protects `scrollAnchorRef` across the brief fetch window after a prepend scroll compensation.
  const pendingPrependAnchorRef = useRef<{ key: string; expiresAt: number } | null>(null);
  const programmaticScrollTopRef = useRef<number | null>(null);
  // The row the reader is looking at, in content coordinates; kept in place across re-renders.
  const scrollAnchorRef = useRef<{ key: string; contentTop: number } | null>(null);
  const highlightHadTermsRef = useRef(false);
  const [virtualScrollTop, setVirtualScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(520);
  const [estimatedRowHeight, setEstimatedRowHeight] = useState(VIRTUAL_INITIAL_ROW_HEIGHT);
  const [rowHeightsVersion, setRowHeightsVersion] = useState(0);
  useEffect(() => {
    const area = scrollAreaRef.current;
    if (area) {
      area.scrollTop = 0;
      scrollTopRef.current = 0;
      scrollAnchorRef.current = null;
      pendingPrependAnchorRef.current = null;
      programmaticScrollTopRef.current = null;
      previousSourceBrowseRef.current = null;
      previousListPrependRef.current = null;
      setVirtualScrollTop(0);
      setViewportHeight(Math.max(320, area.clientHeight || 520));
    }
  }, [activeViewId, normalizedSearchQuery, selectedFolders]);

  const captureScrollAnchor = () => {
    const area = scrollAreaRef.current;
    const body = tbodyRef.current;
    scrollAnchorRef.current = null;
    if (!area || !body) return;
    const areaTop = area.getBoundingClientRect().top;
    for (const row of body.querySelectorAll<HTMLTableRowElement>('tr[data-vrow="1"]')) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > areaTop) {
        scrollAnchorRef.current = {
          key: row.dataset.vrowKey || '',
          contentTop: rect.top - areaTop + area.scrollTop,
        };
        return;
      }
    }
  };

  const onTableScroll = () => {
    const area = scrollAreaRef.current;
    if (!area) return;
    scrollTopRef.current = area.scrollTop;
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const nextTop = scrollTopRef.current;
      const expectedProgrammatic = programmaticScrollTopRef.current;
      if (expectedProgrammatic !== null && Math.abs(nextTop - expectedProgrammatic) <= 2) {
        programmaticScrollTopRef.current = null;
      } else {
        programmaticScrollTopRef.current = null;
        if (pendingPrependAnchorRef.current) {
          pendingPrependAnchorRef.current = null;
        }
        captureScrollAnchor();
      }
      setVirtualScrollTop((current) => {
        if (Math.abs(nextTop - current) < VIRTUAL_SCROLL_UPDATE_PX) {
          return current;
        }
        return nextTop;
      });
    });
  };

  useEffect(() => {
    const area = scrollAreaRef.current;
    if (!area || typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(() => {
      const nextHeight = Math.max(320, area.clientHeight || 520);
      setViewportHeight((current) => (Math.abs(current - nextHeight) > 12 ? nextHeight : current));
    });
    observer.observe(area);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  const safeRowHeight = Math.max(32, estimatedRowHeight || VIRTUAL_INITIAL_ROW_HEIGHT);
  const sourceDescriptorBrowsing =
    sourceMode &&
    !normalizedSearchQuery &&
    (!selectedFolders.length || sourceModeFiltersActive) &&
    !activeAlternateView;
  const sourceSortingDisabled = sourceDescriptorBrowsing && totalCount > records.length;
  const sourceBrowsingActive = sourceDescriptorBrowsing && !sorting.length;
  const totalRows = sourceBrowsingActive
    ? Math.max(totalCount, records.length)
    : sortedRecords.length;
  const rowKeys = currentResultIds;
  const sourceBrowseScopePrefix = sourceBrowsingActive
    ? `${resolvedViewStateKey}|${sourceModeFiltersActive ? selectedFolders.join('\u0000') : ''}`
    : '';
  const sourceRowHeightsScope = sourceBrowsingActive
    ? `${sourceBrowseScopePrefix}|${totalRows}`
    : '';
  const rowOffsets = useMemo<RowOffsets>(() => {
    if (sourceBrowsingActive) {
      const prev = previousSourceBrowseRef.current;
      if (sourceRowHeightsScopeRef.current !== sourceRowHeightsScope) {
        sourceRowHeightsScopeRef.current = sourceRowHeightsScope;
        if (prev && prev.scopePrefix === sourceBrowseScopePrefix && totalRows > prev.totalRows) {
          // Captures prepended at index 0..delta-1: shift existing measured heights by +delta
          // instead of discarding them.
          const delta = totalRows - prev.totalRows;
          const shifted = new Map<number, number>();
          for (const [idx, height] of sourceRowHeightsRef.current) {
            shifted.set(idx + delta, height);
          }
          sourceRowHeightsRef.current = shifted;
        } else {
          sourceRowHeightsRef.current.clear();
        }
      }
      return createSourceRowOffsets(sourceRowHeightsRef.current, totalRows, safeRowHeight);
    }
    const offsets = new Array<number>(totalRows + 1);
    offsets[0] = 0;
    for (let index = 0; index < totalRows; index += 1) {
      const key = rowKeys[index] || `row-${index}`;
      const height = rowHeightsRef.current.get(key)?.height || safeRowHeight;
      offsets[index + 1] = (offsets[index] || 0) + Math.max(24, height);
    }
    const total = offsets[totalRows] || 0;
    return {
      total,
      offsetAt: (index) => offsets[index] ?? total,
      indexAt: (offset) => findVirtualIndexForOffset(offsets, offset),
    };
  }, [
    rowHeightsVersion,
    rowKeys,
    safeRowHeight,
    sourceBrowseScopePrefix,
    sourceBrowsingActive,
    sourceRowHeightsScope,
    totalRows,
  ]);
  const totalVirtualHeight = rowOffsets.total;
  const startIndex = Math.max(
    0,
    rowOffsets.indexAt(virtualScrollTop - VIRTUAL_OVERSCAN_PX) - VIRTUAL_OVERSCAN_ROWS,
  );
  const requestedEndIndex =
    rowOffsets.indexAt(virtualScrollTop + viewportHeight + VIRTUAL_OVERSCAN_PX) +
    VIRTUAL_OVERSCAN_ROWS +
    1;
  const endIndex = Math.min(
    totalRows,
    Math.max(startIndex + 1, Math.min(requestedEndIndex, startIndex + VIRTUAL_MAX_WINDOW_ROWS)),
  );
  const sourceWindowEndIndex = sourceWindowStartIndex + records.length;
  const sourceRenderStartIndex = sourceBrowsingActive
    ? Math.max(sourceWindowStartIndex, Math.min(startIndex, sourceWindowEndIndex))
    : startIndex;
  const sourceRenderEndIndex = sourceBrowsingActive
    ? Math.max(sourceRenderStartIndex, Math.min(endIndex, sourceWindowEndIndex, totalRows))
    : endIndex;
  const visibleRecords = useMemo(() => {
    if (sourceBrowsingActive) {
      const offsetStart = Math.max(0, sourceRenderStartIndex - sourceWindowStartIndex);
      const offsetEnd = Math.max(offsetStart, sourceRenderEndIndex - sourceWindowStartIndex);
      return records.slice(offsetStart, offsetEnd);
    }
    return sortedRecords.slice(startIndex, endIndex);
  }, [
    endIndex,
    records,
    sortedRecords,
    sourceBrowsingActive,
    sourceRenderEndIndex,
    sourceRenderStartIndex,
    sourceWindowStartIndex,
    startIndex,
  ]);

  useEffect(() => {
    if (!sourceBrowsingActive || !onSourceWindowChange) return;
    // Refetch only when the rendered range nears the loaded window's edge, then load well past
    // it, so scrolling through loaded rows never waits on (or re-renders for) a new window.
    const neededStart = Math.max(0, startIndex - SOURCE_WINDOW_EDGE_ROWS);
    const neededEnd = Math.min(totalRows, endIndex + SOURCE_WINDOW_EDGE_ROWS);
    if (
      records.length > 0 &&
      neededStart >= sourceWindowStartIndex &&
      neededEnd <= sourceWindowEndIndex
    ) {
      return;
    }
    onSourceWindowChange(
      Math.max(0, startIndex - SOURCE_WINDOW_PREFETCH_ROWS),
      Math.min(totalRows, endIndex + SOURCE_WINDOW_PREFETCH_ROWS),
    );
  }, [
    endIndex,
    onSourceWindowChange,
    records.length,
    sourceBrowsingActive,
    sourceWindowEndIndex,
    sourceWindowStartIndex,
    startIndex,
    totalRows,
  ]);

  useEffect(() => {
    if (
      sourceBrowsingActive ||
      !hasMore ||
      loading ||
      loadingMore ||
      activeAlternateView ||
      normalizedSearchQuery
    ) {
      return;
    }
    const remainingPx = Math.max(0, totalVirtualHeight - (virtualScrollTop + viewportHeight));
    const prefetchThresholdPx = Math.max(
      900,
      viewportHeight * VIEWER_PREFETCH_VIEWPORTS,
      safeRowHeight * 80,
    );
    if (
      totalRows > 0 &&
      (endIndex >= totalRows - VIRTUAL_OVERSCAN_ROWS || remainingPx <= prefetchThresholdPx)
    ) {
      void loadMore?.();
    }
  }, [
    activeAlternateView,
    endIndex,
    hasMore,
    loadMore,
    loading,
    loadingMore,
    normalizedSearchQuery,
    safeRowHeight,
    totalVirtualHeight,
    totalRows,
    virtualScrollTop,
    viewportHeight,
  ]);

  const sourceWindowBuffering =
    sourceBrowsingActive && loadingMore && totalRows > 0 && visibleRecords.length === 0;
  const visibleStartIndex = sourceWindowBuffering
    ? startIndex
    : sourceBrowsingActive
      ? sourceRenderStartIndex
      : startIndex;
  const visibleEndIndex = sourceBrowsingActive
    ? sourceWindowBuffering
      ? endIndex
      : Math.min(totalRows, sourceRenderStartIndex + visibleRecords.length)
    : endIndex;
  const selectionExcludedRecordIds = useMemo(
    () =>
      selectionMode === 'all'
        ? Object.entries(rowSelection)
            .filter(([, excluded]) => excluded)
            .map(([id]) => id)
        : [],
    [rowSelection, selectionMode],
  );
  const selectionExceptionCount = selectionExcludedRecordIds.length;
  const selectedResultCount =
    selectionMode === 'all'
      ? Math.max(0, totalRows - selectionExceptionCount)
      : selectedRecordIds.length;
  const streamSelectedSourceRows = useMemo(() => {
    if (
      selectionMode !== 'explicit' ||
      !selectedRecordIds.length ||
      !hydrateRecordsByIds ||
      !resultSourceDescriptor ||
      !resultEntityType
    ) {
      return undefined;
    }
    const hydrationIds = selectedRecordIds
      .map((id) => extractHydrationRecordId(id))
      .filter((id) => id.length > 0);
    if (!hydrationIds.length) {
      return undefined;
    }
    const selectedSource = createExplicitSelectionResultSource<T>({
      extensionName:
        'extensionName' in resultSourceDescriptor
          ? resultSourceDescriptor.extensionName
          : undefined,
      entityType: resultEntityType,
      ids: hydrationIds,
      source: resultSourceDescriptor,
      hydrateByIds: hydrateRecordsByIds,
    });
    return () => selectedSource.streamRows();
  }, [
    hydrateRecordsByIds,
    resultEntityType,
    resultSourceDescriptor,
    selectedRecordIds,
    selectionMode,
  ]);
  const topSpacerHeight = rowOffsets.offsetAt(visibleStartIndex);
  const sourceBufferingSpacerHeight = sourceWindowBuffering
    ? Math.max(
        safeRowHeight,
        rowOffsets.offsetAt(visibleEndIndex) - rowOffsets.offsetAt(visibleStartIndex),
      )
    : 0;
  const bottomSpacerHeight = Math.max(
    0,
    totalVirtualHeight - rowOffsets.offsetAt(sourceBrowsingActive ? visibleEndIndex : endIndex),
  );

  useEffect(() => {
    if (!sourceSortingDisabled || !sorting.length) return;
    setSorting([]);
    recordPerfMetric({
      kind: 'viewer',
      name: 'source-sort-cleared',
      value: totalCount,
      tags: metricTags,
    });
  }, [metricTags, setSorting, sorting.length, sourceSortingDisabled, totalCount]);

  const toggleResultRowSelected = (rowId: string) => {
    if (selectionMode === 'all') {
      setRowSelection((current) => {
        const next = { ...current };
        if (next[rowId]) {
          delete next[rowId];
        } else {
          next[rowId] = true;
        }
        recordPerfMetric({
          kind: 'viewer',
          name: 'selection-all-exception-toggle',
          value: Object.keys(next).length,
          tags: {
            ...metricTags,
            totalRows,
            rowId,
          },
        });
        return next;
      });
      recordPerfMetric({
        kind: 'viewer',
        name: 'selection-mode-retained-all',
        value: Math.max(0, totalRows - 1),
        tags: {
          ...metricTags,
          totalRows,
          rowId,
        },
      });
      return;
    }
    handleRowSelectionChange((current) => ({
      ...current,
      [rowId]: !current[rowId],
    }));
  };

  const toggleAllResultRowsSelected = () => {
    if (selectionMode === 'all') {
      if (selectionExceptionCount > 0) {
        setRowSelection({});
        recordPerfMetric({
          kind: 'viewer',
          name: 'selection-all-exceptions-cleared',
          value: totalRows,
          tags: metricTags,
        });
        return;
      }
      setSelectionMode('explicit');
      setRowSelection({});
      recordPerfMetric({
        kind: 'viewer',
        name: 'selection-all-cleared',
        value: 0,
        tags: metricTags,
      });
      return;
    }

    const allVisibleSelected =
      currentResultIds.length > 0 && currentResultIds.every((id) => !!rowSelection[id]);
    if (allVisibleSelected) {
      setRowSelection({});
      recordPerfMetric({
        kind: 'viewer',
        name: 'selection-explicit-visible-cleared',
        value: 0,
        tags: metricTags,
      });
      return;
    }

    setSelectionMode('all');
    setRowSelection({});
    recordPerfMetric({
      kind: 'viewer',
      name: 'selection-explicit-promoted-all',
      value: totalRows,
      tags: metricTags,
    });
  };

  const table = useReactTable<T>({
    data: visibleRecords,
    columns,
    defaultColumn: {
      size: 160,
      minSize: 48,
      maxSize: 520,
    },
    initialState: {
      // Columns opt in with meta.defaultVisible; a column set that never opts in shows everything.
      columnVisibility: columns.some((column) => column.meta?.defaultVisible)
        ? Object.fromEntries(
            columns.flatMap((column) => {
              const id =
                column.id ??
                ('accessorKey' in column
                  ? String(column.accessorKey).replace(/\./g, '_')
                  : undefined);
              return id && column.meta?.defaultVisible !== true ? [[id, false]] : [];
            }),
          )
        : {},
    },
    enableRowSelection: true,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (record, index) => extractStableRecordId(record, visibleStartIndex + index),
    enableSorting: !sourceSortingDisabled,
    manualSorting: true,
    onSortingChange: setSorting,
    onRowSelectionChange: handleRowSelectionChange,
    state: {
      rowSelection,
      sorting,
    },
    meta: {
      mediaPreview,
      mediaPreviewContext,
      setMediaPreview: openMediaPreview,
      rawDataPreview,
      setRawDataPreview: (data) => setRawDataPreview(data),
      isAllResultRowsSelected: () =>
        selectionMode === 'all'
          ? currentResultIds.length > 0 && selectionExceptionCount === 0
          : currentResultIds.length > 0 && currentResultIds.every((id) => !!rowSelection[id]),
      isSomeResultRowsSelected: () =>
        selectionMode === 'all'
          ? selectionExceptionCount > 0
          : currentResultIds.some((id) => !!rowSelection[id]),
      toggleAllResultRowsSelected,
      isResultRowSelected: (rowId) =>
        selectionMode === 'all' ? !rowSelection[rowId] : !!rowSelection[rowId],
      toggleResultRowSelected,
    },
  });
  const visibleRows = table.getRowModel().rows;
  const visibleLeafColumns = table.getVisibleLeafColumns();
  const stableTableWidth = visibleLeafColumns.reduce((sum, column) => sum + column.getSize(), 0);

  useEffect(() => {
    if (firstRowsReportedRef.current || !visibleRows.length) return;
    firstRowsReportedRef.current = true;
    recordPerfMetric({
      kind: 'viewer',
      name: 'first-visible-rows',
      durationMs: nowMs() - openedAtRef.current,
      value: visibleRows.length,
      tags: {
        ...metricTags,
        hydratedRecords: records.length,
        totalRows,
        loadedCount,
        totalCount,
        searchDocuments: searchDocuments?.length ?? 0,
        visibleRows: visibleRows.length,
        loading,
      },
    });
  }, [
    loadedCount,
    loading,
    metricTags,
    records.length,
    searchDocuments?.length,
    totalCount,
    totalRows,
    visibleRows.length,
  ]);

  useEffect(() => {
    if (firstInteractiveReportedRef.current || loading || !visibleRows.length) return;
    firstInteractiveReportedRef.current = true;
    recordPerfMetric({
      kind: 'viewer',
      name: 'first-interactive',
      durationMs: nowMs() - openedAtRef.current,
      value: visibleRows.length,
      tags: {
        ...metricTags,
        hydratedRecords: records.length,
        loadedCount,
        totalCount,
        totalRows,
        visibleRows: visibleRows.length,
      },
    });
  }, [loadedCount, loading, metricTags, records.length, totalCount, totalRows, visibleRows.length]);

  useEffect(() => {
    if (firstStableLayoutReportedRef.current || loading || loadingMore || !visibleRows.length) {
      return;
    }
    const handle = globalThis.setTimeout(() => {
      if (firstStableLayoutReportedRef.current) return;
      firstStableLayoutReportedRef.current = true;
      recordPerfMetric({
        kind: 'viewer',
        name: 'first-stable-layout',
        durationMs: nowMs() - openedAtRef.current,
        value: visibleRows.length,
        tags: {
          ...metricTags,
          hydratedRecords: records.length,
          loadedCount,
          totalCount,
          totalRows,
          visibleRows: visibleRows.length,
          safeRowHeight,
          measuredRows: rowHeightsRef.current.size,
          virtualHeight: totalVirtualHeight,
        },
      });
    }, 350);
    return () => globalThis.clearTimeout(handle);
  }, [
    loadedCount,
    loading,
    loadingMore,
    metricTags,
    records.length,
    safeRowHeight,
    totalCount,
    totalRows,
    totalVirtualHeight,
    visibleRows.length,
  ]);

  useEffect(() => {
    recordPerfMetric({
      kind: 'viewer',
      name: 'table-hydrated-records',
      value: records.length,
      tags: metricTags,
    });
    recordPerfMetric({
      kind: 'viewer',
      name: 'table-search-documents',
      value: searchDocuments?.length ?? 0,
      tags: metricTags,
    });
    recordPerfMetric({
      kind: 'viewer',
      name: 'table-result-ids',
      value: currentResultIds.length,
      tags: metricTags,
    });
    recordPerfMetric({
      kind: 'viewer',
      name: 'table-selected-records',
      value: selectedRecords.length,
      tags: { ...metricTags, selectionMode },
    });
    recordPerfMetric({
      kind: 'viewer',
      name: 'table-selection-exceptions',
      value: selectionExceptionCount,
      tags: { ...metricTags, selectionMode },
    });
    recordPerfMetric({
      kind: 'viewer',
      name: 'table-selected-result-count',
      value: selectedResultCount,
      tags: { ...metricTags, selectionMode },
    });
    recordPerfMetric({
      kind: 'viewer',
      name: 'table-visible-rows',
      value: visibleRows.length,
      tags: { ...metricTags, startIndex, endIndex },
    });
  }, [
    currentResultIds.length,
    endIndex,
    metricTags,
    records.length,
    searchDocuments?.length,
    selectedRecords.length,
    selectedResultCount,
    selectionExceptionCount,
    selectionMode,
    startIndex,
    visibleRows.length,
  ]);

  // When new captures prepend at the top while the reader is scrolled down (table view, no search),
  // shift scrollTop down by the prepended height so the reader stays on the exact same row.
  useLayoutEffect(() => {
    const area = scrollAreaRef.current;
    if (activeAlternateView || normalizedSearchQuery || sorting.length) {
      previousSourceBrowseRef.current = null;
      previousListPrependRef.current = null;
      return;
    }

    if (sourceBrowsingActive) {
      const prev = previousSourceBrowseRef.current;
      if (
        prev &&
        prev.scopePrefix === sourceBrowseScopePrefix &&
        totalRows > prev.totalRows &&
        area &&
        area.scrollTop > 2
      ) {
        const delta = totalRows - prev.totalRows;
        const prependHeight = delta * safeRowHeight;
        const nextTop = area.scrollTop + prependHeight;
        area.scrollTop = nextTop;
        scrollTopRef.current = area.scrollTop;
        programmaticScrollTopRef.current = area.scrollTop;
        if (scrollAnchorRef.current) {
          scrollAnchorRef.current = {
            key: scrollAnchorRef.current.key,
            contentTop: scrollAnchorRef.current.contentTop + prependHeight,
          };
          pendingPrependAnchorRef.current = {
            key: scrollAnchorRef.current.key,
            expiresAt: nowMs() + 1500,
          };
        }
        setVirtualScrollTop(area.scrollTop);
      }
      previousSourceBrowseRef.current = {
        scopePrefix: sourceBrowseScopePrefix,
        totalRows,
      };
      previousListPrependRef.current = null;
      return;
    }

    // Non-source browsing (smaller lists): track whether the anchored row shifted down by +delta.
    const listScopePrefix = `${resolvedViewStateKey}|${selectedFolders.join('\u0000')}`;
    const prevList = previousListPrependRef.current;
    const anchor = scrollAnchorRef.current;
    if (
      prevList &&
      prevList.scopePrefix === listScopePrefix &&
      totalRows > prevList.totalRows &&
      prevList.anchorKey &&
      area &&
      area.scrollTop > 2
    ) {
      const nextIndex = rowKeys.indexOf(prevList.anchorKey);
      if (nextIndex > prevList.anchorIndex) {
        const nextOffset = rowOffsets.offsetAt(nextIndex);
        const shiftPx = nextOffset - prevList.anchorOffset;
        if (shiftPx > 0) {
          const nextTop = area.scrollTop + shiftPx;
          area.scrollTop = nextTop;
          scrollTopRef.current = area.scrollTop;
          programmaticScrollTopRef.current = area.scrollTop;
          if (scrollAnchorRef.current) {
            scrollAnchorRef.current = {
              key: prevList.anchorKey,
              contentTop: scrollAnchorRef.current.contentTop + shiftPx,
            };
          }
          setVirtualScrollTop(area.scrollTop);
        }
      }
    }
    const anchorKey = anchor?.key || '';
    const anchorIndex = anchorKey ? rowKeys.indexOf(anchorKey) : -1;
    previousListPrependRef.current = {
      scopePrefix: listScopePrefix,
      totalRows,
      anchorKey,
      anchorIndex,
      anchorOffset: anchorIndex >= 0 ? rowOffsets.offsetAt(anchorIndex) : 0,
    };
    previousSourceBrowseRef.current = null;
  }, [
    activeAlternateView,
    normalizedSearchQuery,
    resolvedViewStateKey,
    rowKeys,
    rowOffsets,
    safeRowHeight,
    selectedFolders,
    sorting.length,
    sourceBrowseScopePrefix,
    sourceBrowsingActive,
    totalRows,
  ]);

  // Runs before paint: record row heights, then keep the anchored row where it was, so window
  // shifts, newly loaded windows and re-measured rows never move what the reader is looking at.
  useLayoutEffect(() => {
    const area = scrollAreaRef.current;
    const body = tbodyRef.current;
    if (!area || !body) return;
    const renderedRows = body.querySelectorAll<HTMLTableRowElement>('tr[data-vrow="1"]');
    if (!renderedRows.length) return;

    const areaTop = area.getBoundingClientRect().top;
    const scrollTop = area.scrollTop;
    const anchor = scrollAnchorRef.current;
    const now = nowMs();
    let anchorFound = false;
    let anchorDrift = 0;
    let totalHeight = 0;
    let changed = false;
    for (const row of renderedRows) {
      const rect = row.getBoundingClientRect();
      const key = row.dataset.vrowKey || '';
      if (anchor && key === anchor.key) {
        anchorFound = true;
        anchorDrift = rect.top - areaTop + scrollTop - anchor.contentTop;
      }
      const measuredHeight = rect.height;
      totalHeight += measuredHeight;
      if (!(measuredHeight > 0)) continue;
      if (sourceBrowsingActive) {
        const index = Number(row.dataset.vrowIndex);
        const height = Math.max(24, measuredHeight);
        if (
          Number.isInteger(index) &&
          Math.abs((sourceRowHeightsRef.current.get(index) ?? 0) - height) > 0.5
        ) {
          sourceRowHeightsRef.current.set(index, height);
          changed = true;
        }
        continue;
      }
      if (!key) continue;
      const previous = rowHeightsRef.current.get(key);
      const previousHeight = previous?.height ?? safeRowHeight;
      if (!previous || Math.abs(measuredHeight - previousHeight) > ROW_HEIGHT_CHANGE_EPSILON) {
        rowHeightsRef.current.set(key, { height: measuredHeight, touchedAt: now });
        trimRowHeightCache(rowHeightsRef.current);
        changed = true;
      } else {
        previous.touchedAt = now;
      }
    }
    if (anchorFound) {
      if (pendingPrependAnchorRef.current?.key === anchor?.key) {
        pendingPrependAnchorRef.current = null;
      }
      if (Math.abs(anchorDrift) >= 1) {
        area.scrollTop = scrollTop + anchorDrift;
        scrollTopRef.current = area.scrollTop;
        programmaticScrollTopRef.current = area.scrollTop;
      }
      captureScrollAnchor();
    } else {
      const pending = pendingPrependAnchorRef.current;
      if (!pending || now > pending.expiresAt) {
        pendingPrependAnchorRef.current = null;
        captureScrollAnchor();
      }
    }

    const measuredRows = sourceBrowsingActive
      ? sourceRowHeightsRef.current.size
      : rowHeightsRef.current.size;
    const average = totalHeight / renderedRows.length;
    const calibratingEstimate =
      measuredRows < ROW_HEIGHT_ESTIMATE_CALIBRATION_ROWS ||
      virtualScrollTop < viewportHeight * 2 ||
      totalRows <= VIRTUAL_MAX_WINDOW_ROWS;
    if (calibratingEstimate && Number.isFinite(average) && average > 16) {
      setEstimatedRowHeight((current) => {
        const next = Math.max(24, current * 0.92 + average * 0.08);
        return Math.abs(next - current) > 4 ? next : current;
      });
    }
    if (changed) {
      setRowHeightsVersion((version) => version + 1);
      recordPerfMetric({
        kind: 'viewer',
        name: 'table-row-height-cache',
        value: measuredRows,
        tags: {
          ...metricTags,
          limit: ROW_HEIGHT_CACHE_LIMIT,
          measuredRows: renderedRows.length,
          visibleRows: visibleRows.length,
        },
      });
    }
  }, [
    bottomSpacerHeight,
    metricTags,
    safeRowHeight,
    sourceBrowsingActive,
    sourceBufferingSpacerHeight,
    topSpacerHeight,
    totalRows,
    viewportHeight,
    virtualScrollTop,
    visibleRows,
  ]);

  useEffect(() => {
    const root = tbodyRef.current;
    if (!root) return;
    if (!searchResult.highlightTerms.length) {
      if (highlightHadTermsRef.current) {
        clearTextHighlights(root);
        highlightHadTermsRef.current = false;
      }
      return;
    }
    highlightHadTermsRef.current = true;
    applyTextHighlights(root, searchResult.highlightTerms);
    return () => {
      clearTextHighlights(root);
    };
  }, [visibleRows, searchResult.highlightTerms]);

  useEffect(() => {
    if (!isFullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        const target = event.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
        ) {
          return;
        }
        setIsFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isFullscreen]);

  const lastSearchHistoryKeyRef = useRef('');
  const pendingSearchHistoryWriteRef = useRef<number | null>(null);
  useEffect(() => {
    if (!searchHistoryScope || typeof localStorage === 'undefined') {
      return;
    }
    setSearchHistoryCount(readSearchHistory(searchHistoryScope).length);
  }, [searchHistoryScope]);

  useEffect(() => {
    if (!searchHistoryScope) return;

    if (!normalizedSearchQuery) {
      lastSearchHistoryKeyRef.current = '';
      return;
    }

    const folderKey = [...selectedFolders].sort().join(',');
    const identity = `${searchHistoryScope}::${normalizedSearchQuery}::${folderKey}`;
    if (lastSearchHistoryKeyRef.current === identity) {
      return;
    }

    lastSearchHistoryKeyRef.current = identity;

    const scheduleWrite = () => {
      const next = appendSearchHistoryEntry({
        scope: searchHistoryScope,
        title,
        query: searchQuery,
        normalized_query: normalizedSearchQuery,
        searched_at_ms: Date.now(),
        result_count: searchResult.totalMatches,
        total_records: records.length,
        selected_folders: selectedFolders,
        lexical_expression: searchResult.parsed.lexicalExpression,
        warning_messages: searchResult.warnings,
      });
      setSearchHistoryCount(next.filter((entry) => entry.scope === searchHistoryScope).length);
    };

    if (
      typeof window !== 'undefined' &&
      'requestIdleCallback' in window &&
      typeof (window as Window & { requestIdleCallback?: unknown }).requestIdleCallback ===
        'function'
    ) {
      pendingSearchHistoryWriteRef.current = (
        window as Window & { requestIdleCallback: (callback: IdleRequestCallback) => number }
      ).requestIdleCallback(() => {
        pendingSearchHistoryWriteRef.current = null;
        scheduleWrite();
      });
    } else {
      pendingSearchHistoryWriteRef.current = window.setTimeout(() => {
        pendingSearchHistoryWriteRef.current = null;
        scheduleWrite();
      }, 160);
    }

    return () => {
      if (pendingSearchHistoryWriteRef.current === null) return;
      if (
        typeof window !== 'undefined' &&
        'cancelIdleCallback' in window &&
        typeof (window as Window & { cancelIdleCallback?: unknown }).cancelIdleCallback ===
          'function'
      ) {
        (window as Window & { cancelIdleCallback: (handle: number) => void }).cancelIdleCallback(
          pendingSearchHistoryWriteRef.current,
        );
      } else {
        window.clearTimeout(pendingSearchHistoryWriteRef.current);
      }
      pendingSearchHistoryWriteRef.current = null;
    };
  }, [
    records.length,
    searchHistoryScope,
    searchQuery,
    searchResult.parsed.lexicalExpression,
    searchResult.totalMatches,
    searchResult.warnings,
    normalizedSearchQuery,
    selectedFolders,
    title,
  ]);

  useEffect(() => {
    if (!isFullscreen || typeof document === 'undefined') return;

    const { body } = document;
    const previousOverflow = body.style.overflow;
    body.style.overflow = 'hidden';

    return () => {
      body.style.overflow = previousOverflow;
    };
  }, [isFullscreen]);

  // Control modal visibility for exporting data.
  const [showExportDataModal, toggleShowExportDataModal] = useToggle();
  const [preparingExport, setPreparingExport] = useState(false);

  const openExportDataModal = () => {
    toggleShowExportDataModal();
    if (hasMore && !normalizedSearchQuery && loadAll && !preparingExport) {
      setPreparingExport(true);
      void loadAll().finally(() => {
        setPreparingExport(false);
      });
    }
  };

  const rootClass = isFullscreen
    ? 'relative flex min-h-0 grow flex-col overflow-hidden bg-sm-canvas text-sm-fg'
    : 'relative flex min-h-0 grow flex-col text-sm-fg';

  const ActiveAlternateView = activeAlternateView?.component;
  const rawDataPreviewObject =
    rawDataPreview && typeof rawDataPreview === 'object'
      ? (rawDataPreview as unknown as Record<string, unknown>)
      : null;
  const previewFields = rawDataPreviewObject
    ? Object.entries(rawDataPreviewObject).flatMap(([key, value]) => {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const childEntries = Object.entries(value as Record<string, unknown>);
          return childEntries.length
            ? childEntries.map(
                ([childKey, childValue]) => [`${key}.${childKey}`, childValue] as const,
              )
            : [[key, value] as const];
        }
        return [[key, value] as const];
      })
    : [];

  const refreshSearchAutocomplete = useCallback(
    (nextQuery: string, cursorOffset?: number, forceOpen = false) => {
      const resolvedCursor = cursorOffset ?? nextQuery.length;
      setSearchCursorOffset(resolvedCursor);
      const shouldOpen = forceOpen || nextQuery.length > 0;
      if (!shouldOpen) {
        setAutocompleteSuggestions([]);
        setAutocompleteOpen(false);
        return;
      }
      const seq = ++autocompleteSeqRef.current;
      const recentQueries = !nextQuery.trim()
        ? readRecentUniqueQueries(searchHistoryScope || undefined, 5)
        : undefined;
      void requestSearchAutocomplete(nextQuery, resolvedCursor, 8, {
        fallbackFolders: bookmarkFolderOptions,
        savedQueries: !nextQuery.trim() ? savedSearchQueries : undefined,
        recentQueries,
      }).then((suggestions) => {
        if (autocompleteSeqRef.current !== seq) return;
        setAutocompleteSuggestions(suggestions);
        setAutocompleteActiveIndex(0);
        setAutocompleteOpen(
          suggestions.length > 0 ||
            Boolean(getActiveDateOperatorContext(nextQuery, resolvedCursor)),
        );
      });
    },
    [bookmarkFolderOptions, requestSearchAutocomplete, savedSearchQueries, searchHistoryScope],
  );

  // Global `/` and `Cmd+K` / `Ctrl+K` keyboard shortcut to focus the search bar cleanly.
  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      const input = searchInputRef.current;
      if (!input || !input.isConnected) return;

      const isModK = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k';
      if (isModK) {
        event.preventDefault();
        input.focus();
        input.select();
        return;
      }

      if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const target = event.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
        ) {
          return;
        }
        event.preventDefault();
        input.focus();
        input.select();
      }
    };
    globalThis.addEventListener?.('keydown', onGlobalKeyDown);
    return () => globalThis.removeEventListener?.('keydown', onGlobalKeyDown);
  }, []);

  const isCurrentQuerySaved = useMemo(
    () => Boolean(normalizedSearchQuery && savedSearchQueries.includes(normalizedSearchQuery)),
    [normalizedSearchQuery, savedSearchQueries],
  );

  const handleToggleSaveCurrentQuery = useCallback(() => {
    if (!normalizedSearchQuery) return;
    const result = toggleSavedSearch(normalizedSearchQuery);
    setSavedSearchQueries(result.entries.map((entry) => entry.query));
  }, [normalizedSearchQuery]);

  const matchReasonsByRecord = useMemo(() => {
    const map = new WeakMap<object, SearchMatchReason[]>();
    const reasons = searchResult.matchReasons;
    if (!normalizedSearchQuery || !reasons?.length) return map;
    const recs = searchResult.records;
    const len = Math.min(recs.length, reasons.length);
    for (let i = 0; i < len; i += 1) {
      const rec = recs[i];
      const list = reasons[i];
      if (rec && typeof rec === 'object' && list?.length) {
        map.set(rec as unknown as object, list);
      }
    }
    return map;
  }, [normalizedSearchQuery, searchResult.matchReasons, searchResult.records]);

  const activeDateOperator = useMemo(
    () => (autocompleteOpen ? getActiveDateOperatorContext(searchQuery, searchCursorOffset) : null),
    [autocompleteOpen, searchCursorOffset, searchQuery],
  );

  const handleApplyAutocomplete = useCallback(
    (suggestion: SearchAutocompleteSuggestion) => {
      const applied = applySearchAutocompleteSuggestion(searchQuery, suggestion);
      setSearchQuery(applied.query);
      const shouldChainNext = suggestion.insertText.endsWith(':');
      if (shouldChainNext) {
        refreshSearchAutocomplete(applied.query, applied.cursorOffset, true);
      } else {
        setAutocompleteOpen(false);
      }
      globalThis.requestAnimationFrame?.(() => {
        const input = searchInputRef.current;
        if (!input) return;
        input.focus();
        input.setSelectionRange(applied.cursorOffset, applied.cursorOffset);
      });
    },
    [refreshSearchAutocomplete, searchQuery, setSearchQuery],
  );

  return (
    <div class={rootClass}>
      <section
        class={
          isFullscreen
            ? 'sticky top-0 z-20 border-b border-sm-border bg-sm-surface px-4 py-3'
            : 'sticky top-0 z-20 mb-2 rounded-sm-panel border border-sm-border bg-sm-surface px-3 py-3'
        }
      >
        <div class="flex flex-wrap items-center gap-2">
          <div class="relative min-w-[min(100%,320px)] flex-1">
            <div class="sm-input-group w-full">
              <IconSearch size={16} class="shrink-0 text-sm-fg-muted" />
              <input
                ref={searchInputRef}
                type="text"
                role="combobox"
                aria-expanded={autocompleteOpen}
                aria-autocomplete="list"
                class="min-w-0 grow bg-transparent text-ui-sm text-sm-fg"
                value={searchQuery}
                aria-label={t('Search...')}
                placeholder={t(
                  'Search with operators, phrases, and boolean logic: from:alice ("design system"~2 OR reliability)',
                )}
                onInput={(event) => {
                  const target = event.target as HTMLInputElement;
                  const nextValue = target.value;
                  setSearchQuery(nextValue);
                  refreshSearchAutocomplete(
                    nextValue,
                    target.selectionStart ?? nextValue.length,
                    false,
                  );
                }}
                onFocus={(event) => {
                  triggerSearchPrewarm();
                  const target = event.target as HTMLInputElement;
                  if (target.value.length > 0) {
                    refreshSearchAutocomplete(
                      target.value,
                      target.selectionStart ?? target.value.length,
                      false,
                    );
                  }
                }}
                onBlur={(event) => {
                  const nextFocus = event.relatedTarget as Node | null;
                  if (nextFocus && autocompletePopoverRef.current?.contains(nextFocus)) {
                    return;
                  }
                  setAutocompleteOpen(false);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    setAutocompleteOpen(false);
                    const input = event.currentTarget as HTMLInputElement;
                    const dialog = input.closest('dialog');
                    input.blur();
                    if (dialog instanceof HTMLElement) {
                      dialog.focus({ preventScroll: true });
                    }
                    return;
                  }
                  if (autocompleteOpen && autocompleteSuggestions.length > 0) {
                    if (event.key === 'ArrowDown') {
                      event.preventDefault();
                      setAutocompleteActiveIndex(
                        (current) => (current + 1) % autocompleteSuggestions.length,
                      );
                      return;
                    }
                    if (event.key === 'ArrowUp') {
                      event.preventDefault();
                      setAutocompleteActiveIndex(
                        (current) =>
                          (current - 1 + autocompleteSuggestions.length) %
                          autocompleteSuggestions.length,
                      );
                      return;
                    }
                    if (event.key === 'Tab' || event.key === 'Enter') {
                      const activeSuggestion = autocompleteSuggestions[autocompleteActiveIndex];
                      if (activeSuggestion) {
                        event.preventDefault();
                        handleApplyAutocomplete(activeSuggestion);
                        return;
                      }
                    }
                  } else if (event.key === 'ArrowDown') {
                    const target = event.target as HTMLInputElement;
                    event.preventDefault();
                    refreshSearchAutocomplete(
                      target.value,
                      target.selectionStart ?? target.value.length,
                      true,
                    );
                    return;
                  }
                }}
              />
              {searchQuery ? (
                <>
                  <button
                    type="button"
                    class={`sm-btn sm-btn-ghost sm-btn-icon-xs shrink-0 ${isCurrentQuerySaved ? 'text-sm-accent' : ''}`}
                    title={isCurrentQuerySaved ? 'Remove pinned search' : 'Pin search'}
                    aria-label={isCurrentQuerySaved ? 'Remove pinned search' : 'Pin search'}
                    onClick={handleToggleSaveCurrentQuery}
                  >
                    {isCurrentQuerySaved ? (
                      <IconBookmarkFilled size={13} />
                    ) : (
                      <IconBookmark size={13} />
                    )}
                  </button>
                  <button
                    type="button"
                    class="sm-btn sm-btn-ghost sm-btn-icon-xs shrink-0"
                    title={t('Clear search')}
                    aria-label={t('Clear search')}
                    onClick={() => {
                      setSearchQuery('');
                      setAutocompleteOpen(false);
                    }}
                  >
                    <IconX size={13} />
                  </button>
                </>
              ) : (
                <Kbd class="hidden shrink-0 sm:inline-flex">/</Kbd>
              )}
              <button
                type="button"
                class="sm-btn sm-btn-ghost sm-btn-icon-sm shrink-0"
                onClick={toggleShowSearchHelp}
                title={t('Search help')}
                aria-label={t('Search help')}
              >
                <IconInfoCircle size={16} />
              </button>
            </div>
            {autocompleteOpen && (autocompleteSuggestions.length > 0 || activeDateOperator) ? (
              <div
                ref={autocompletePopoverRef}
                role="listbox"
                class="absolute left-0 right-0 top-full z-40 mt-1 max-h-80 overflow-y-auto rounded-sm-panel border border-sm-border-strong bg-sm-surface p-1 shadow-lg"
              >
                {activeDateOperator ? (
                  <div class="mb-1 flex items-center justify-between gap-2 border-b border-sm-border px-2.5 py-1.5 text-ui-xs">
                    <span class="font-sm-mono text-sm-fg-muted">
                      {activeDateOperator.operator === 'since'
                        ? 'Pick start date'
                        : 'Pick end date'}
                    </span>
                    <input
                      type="date"
                      value={activeDateOperator.currentValue}
                      aria-label={
                        activeDateOperator.operator === 'since'
                          ? 'Pick start date'
                          : 'Pick end date'
                      }
                      class="rounded-sm-control border border-sm-border bg-sm-inset px-2 py-0.5 font-sm-mono text-ui-xs text-sm-fg"
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          event.stopPropagation();
                          setAutocompleteOpen(false);
                          const input = event.currentTarget as HTMLInputElement;
                          const dialog = input.closest('dialog');
                          input.blur();
                          if (dialog instanceof HTMLElement) {
                            dialog.focus({ preventScroll: true });
                          }
                        }
                      }}
                      onChange={(event) => {
                        const isoDate = (event.target as HTMLInputElement).value;
                        if (!isoDate) return;
                        handleApplyAutocomplete({
                          kind: 'enum',
                          label: `${activeDateOperator.prefix}${isoDate}`,
                          insertText: `${activeDateOperator.prefix}${isoDate} `,
                          replaceStart: activeDateOperator.replaceStart,
                          replaceEnd: activeDateOperator.replaceEnd,
                        });
                      }}
                    />
                  </div>
                ) : null}
                {autocompleteSuggestions.map((suggestion, index) => {
                  const isActive = index === autocompleteActiveIndex;
                  return (
                    <button
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      key={`${suggestion.kind}:${suggestion.label}:${index}`}
                      class={`flex w-full items-center justify-between gap-3 rounded-sm-control px-2.5 py-1.5 text-left text-ui-xs transition-colors ${
                        isActive
                          ? 'bg-sm-inset text-sm-fg'
                          : 'text-sm-fg-secondary hover:bg-sm-sunken'
                      }`}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        handleApplyAutocomplete(suggestion);
                      }}
                      onMouseEnter={() => setAutocompleteActiveIndex(index)}
                    >
                      <span class="min-w-0 truncate font-sm-mono text-sm-fg">
                        {suggestion.label}
                      </span>
                      <span class="flex shrink-0 items-center gap-2 text-ui-3xs text-sm-fg-muted">
                        {suggestion.description ? (
                          <span class="max-w-[220px] truncate">{suggestion.description}</span>
                        ) : null}
                        <span class="rounded-sm-control border border-sm-border bg-sm-sunken px-1.5 py-0.5 font-sm-mono text-[10px] uppercase text-sm-fg-faint">
                          {suggestion.kind === 'did_you_mean' ? 'fix' : suggestion.kind}
                        </span>
                      </span>
                    </button>
                  );
                })}
                <div class="mt-0.5 flex items-center justify-between border-t border-sm-border px-2 py-1 text-ui-3xs text-sm-fg-faint">
                  <span>
                    <Kbd>↑</Kbd> <Kbd>↓</Kbd> navigate · <Kbd>Tab</Kbd> / <Kbd>Enter</Kbd> apply
                  </span>
                  <span>
                    <Kbd>Esc</Kbd> unfocus
                  </span>
                </div>
              </div>
            ) : null}
          </div>
          {bookmarkFolderOptions?.length ? (
            <MultiSelect
              class="w-56 shrink-0"
              options={bookmarkFolderOptions}
              selected={selectedFolders}
              onChange={handleBookmarkFolderSelectionChange}
              placeholder={t('Bookmark folders')}
              searchPlaceholder="Search folders…"
              emptyText="No folders found."
              selectedSummary={(count) =>
                count === 1 ? t('1 folder selected') : t('{{count}} folders selected', { count })
              }
            />
          ) : null}
          {alternateViews?.length ? (
            <div class="sm-segmented shrink-0">
              <button
                type="button"
                class="sm-segmented-btn"
                data-active={activeViewId === 'table' ? 'true' : undefined}
                onClick={() => setActiveViewId('table')}
                title={t('Table view')}
                aria-label={t('Table view')}
              >
                <IconTable size={15} />
              </button>
              {alternateViews.map((view) => {
                const viewBlocked =
                  sourceMode &&
                  totalCount > LARGE_ALTERNATE_VIEW_SOURCE_THRESHOLD &&
                  view.sourceBacked !== true &&
                  !normalizedSearchQuery;
                const viewLabel = t(view.label as TranslationKey);
                return (
                  <button
                    type="button"
                    key={view.id}
                    class="sm-segmented-btn"
                    data-active={activeViewId === view.id ? 'true' : undefined}
                    onClick={() => setActiveViewId(view.id)}
                    disabled={viewBlocked}
                    title={
                      viewBlocked
                        ? t('{{view}} is disabled for large source-backed result sets.', {
                            view: viewLabel,
                          })
                        : viewLabel
                    }
                    aria-label={viewLabel}
                  >
                    {view.icon === 'grid' ? <IconLayoutGrid size={15} /> : <IconTable size={15} />}
                  </button>
                );
              })}
            </div>
          ) : null}
          <button
            type="button"
            class="sm-btn sm-btn-outline sm-btn-icon-md shrink-0"
            onClick={() => setIsFullscreen((current) => !current)}
            title={isFullscreen ? t('Exit fullscreen') : t('Fullscreen')}
            aria-label={isFullscreen ? t('Exit fullscreen') : t('Fullscreen')}
          >
            {isFullscreen ? <IconArrowsMinimize size={16} /> : <IconArrowsMaximize size={16} />}
          </button>
        </div>
        {normalizedSearchQuery ? (
          <div class="mt-2 space-y-1 text-ui-3xs leading-4">
            {searchReadinessState.phase !== 'idle' ? (
              <div
                class={`font-sm-mono ${
                  searchReadinessState.phase === 'degraded' ||
                  searchReadinessState.phase === 'failed'
                    ? 'text-sm-warning'
                    : 'text-sm-fg-muted'
                }`}
              >
                {searchReadinessState.label}
                {searchReadinessState.cancellable ? ' - cancellable on query change' : ''}
              </div>
            ) : null}
            {searchResult.didYouMean?.length ? (
              <div class="flex flex-wrap items-center gap-1.5 font-sm-mono text-sm-fg-muted">
                <span>Did you mean:</span>
                {searchResult.didYouMean.map((fix) => (
                  <button
                    type="button"
                    key={`${fix.from}->${fix.to}`}
                    class="rounded-sm-control border border-sm-border bg-sm-inset px-1.5 py-0.5 text-sm-accent hover:border-sm-border-strong"
                    onClick={() => {
                      const escaped = fix.from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                      setSearchQuery((current) =>
                        current.replace(new RegExp(`\\b${escaped}\\b`, 'i'), fix.to),
                      );
                    }}
                  >
                    {fix.to}
                  </button>
                ))}
              </div>
            ) : null}
            {searchResult.parsed.lexicalExpression ? (
              <div class="font-sm-mono text-sm-fg-muted break-all">
                parsed: {searchResult.parsed.lexicalExpression}
              </div>
            ) : null}
            {searchResult.warningObjects.length ? (
              <div class="rounded-sm-control border border-sm-warning bg-sm-warning-soft px-2.5 py-1.5 font-sm-mono text-sm-warning">
                {searchResult.warningObjects.map((warning, index) => (
                  <div key={`search-warning-${index}`}>
                    [{warning.code}] {warning.message}
                    {warning.token ? ` (${warning.token})` : ''}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        <div class="mt-1.5 flex min-w-0 items-center justify-between gap-3 overflow-hidden whitespace-nowrap font-mono font-sm-mono text-mono-2xs leading-4 text-sm-fg-muted tabular-nums">
          <span class="min-w-0 flex-1 truncate">
            {activeAlternateView
              ? alternateDiagnostics?.primary
                ? t('{{view}} view - {{status}}', {
                    view: t(activeAlternateView.label as TranslationKey),
                    status: alternateDiagnostics.primary,
                  })
                : t('{{view}} view', { view: t(activeAlternateView.label as TranslationKey) })
              : loading
                ? t('loading {{loaded}}/{{total}}', {
                    loaded: loadedCount,
                    total: Math.max(totalCount, records.length),
                  })
                : normalizedSearchQuery
                  ? searchPending
                    ? t('searching {{matches}}/{{total}}', {
                        matches: searchResult.totalMatches,
                        total: records.length,
                      })
                    : t('matches {{matches}}/{{total}}', {
                        matches: searchResult.totalMatches,
                        total: records.length,
                      })
                  : hasMore || totalCount > records.length
                    ? t('rows {{loaded}}/{{total}}', {
                        loaded: records.length,
                        total: Math.max(totalCount, records.length),
                      })
                    : t('rows {{count}}', { count: records.length })}
            {!activeAlternateView && !normalizedSearchQuery && loadingMore
              ? ` ${t('buffering...')}`
              : ''}
          </span>
          <div class="flex min-w-0 shrink items-center gap-3 overflow-hidden whitespace-nowrap">
            {activeAlternateView ? (
              <>
                {(alternateDiagnostics?.details ?? []).map((detail) => (
                  <span key={detail.key} class={diagnosticVisibilityClass(detail.minWidth)}>
                    {detail.label}
                  </span>
                ))}
                {alternateDiagnostics?.actions ? (
                  <span class="flex shrink-0 items-center">{alternateDiagnostics.actions}</span>
                ) : null}
              </>
            ) : (
              <>
                {searchHistoryScope ? (
                  <span class="hidden lg:inline">
                    {t('history {{count}}', { count: searchHistoryCount })}
                  </span>
                ) : null}
                <span class="hidden md:inline">
                  {t('selected {{count}} ({{mode}})', {
                    count: selectedResultCount,
                    mode: t(selectionMode as TranslationKey),
                  })}
                </span>
                {tableTelemetryActive ? (
                  <span class="hidden min-w-0 max-w-[min(40vw,420px)] truncate font-mono font-sm-mono tabular-nums whitespace-nowrap text-sm-fg-faint sm:inline">
                    {t('rendered {{rendered}}/{{total}} (window {{start}}-{{end}})', {
                      rendered: sourceWindowBuffering ? 0 : visibleRows.length,
                      total: totalRows,
                      start: visibleStartIndex + 1,
                      end: visibleEndIndex || 0,
                    })}
                  </span>
                ) : null}
              </>
            )}
          </div>
        </div>
      </section>

      {/* Data view. */}
      <main
        ref={scrollAreaRef}
        onScroll={onTableScroll}
        class={
          isFullscreen
            ? 'max-w-full min-h-0 grow overflow-y-auto overflow-x-auto bg-sm-canvas overscroll-none [overflow-anchor:none]'
            : 'max-w-full min-h-0 grow overflow-y-auto overflow-x-auto bg-sm-inset overscroll-none [overflow-anchor:none] rounded-sm-control border border-sm-border'
        }
      >
        {ActiveAlternateView && activeAlternateViewBlocked ? (
          <div class="flex h-[320px] flex-col items-center justify-center gap-3 px-4 text-center text-sm">
            <div class="max-w-md text-sm-fg-muted">
              {activeAlternateView?.label} is available after narrowing the result set or switching
              back to table mode.
            </div>
            <button
              type="button"
              class="sm-btn sm-btn-primary sm-btn-sm"
              onClick={() => setActiveViewId('table')}
            >
              <IconTable size={15} />
              Table
            </button>
          </div>
        ) : ActiveAlternateView ? (
          <ActiveAlternateView
            records={sortedRecords}
            scrollParentRef={scrollAreaRef}
            storageKey={`${resolvedViewStateKey}:${activeAlternateView?.id || 'table'}`}
            fullscreen={isFullscreen}
            sourceMode={alternateSourceMode}
            sourceTotalCount={alternateSourceTotalCount}
            streamSourceRows={alternateStreamSourceRows}
            mediaSourceKey={alternateMediaSourceKey}
            mediaSourceTotalCount={alternateMediaSourceTotalCount}
            getMediaWindow={alternateGetMediaWindow}
            streamMediaRows={alternateStreamMediaRows}
            onDiagnosticsChange={handleAlternateDiagnosticsChange}
            highlightTerms={searchResult.highlightTerms}
            onOpenMedia={(url, context) => openMediaPreview(url, context)}
          />
        ) : (
          <>
            <table
              class="sm-data-table table-fixed"
              style={{ width: `max(${stableTableWidth}px, 100%)` }}
            >
              <colgroup>
                {visibleLeafColumns.map((column) => (
                  <col
                    key={column.id}
                    style={{
                      width:
                        column.id === 'full_text' || column.id === 'description'
                          ? 'auto'
                          : `${column.getSize()}px`,
                    }}
                  />
                ))}
              </colgroup>
              <thead>
                {table.getHeaderGroups().map((headerGroup) => (
                  <tr key={headerGroup.id}>
                    {headerGroup.headers.map((header) => (
                      <th
                        key={header.id}
                        className={header.column.getCanSort() ? 'cursor-pointer select-none' : ''}
                        onClick={header.column.getToggleSortingHandler()}
                      >
                        {flexRender(header.column.columnDef.header, header.getContext())}
                        {header.column.getIsSorted() === 'asc' && (
                          <IconSortAscending
                            size={14}
                            class="ml-1 inline align-top text-sm-accent"
                          />
                        )}
                        {header.column.getIsSorted() === 'desc' && (
                          <IconSortDescending
                            size={14}
                            class="ml-1 inline align-top text-sm-accent"
                          />
                        )}
                      </th>
                    ))}
                  </tr>
                ))}
              </thead>
              <tbody ref={tbodyRef}>
                {topSpacerHeight > 0 ? (
                  <tr aria-hidden="true">
                    <td
                      colSpan={Math.max(1, table.getVisibleFlatColumns().length)}
                      style={{ height: `${topSpacerHeight}px`, padding: 0, border: 0 }}
                    />
                  </tr>
                ) : null}
                {visibleRows.map((row, index) => (
                  <tr
                    key={row.id}
                    class="group"
                    data-vrow="1"
                    data-vrow-key={
                      rowKeys[
                        sourceBrowsingActive
                          ? Math.max(0, visibleStartIndex - sourceWindowStartIndex) + index
                          : visibleStartIndex + index
                      ] || row.id
                    }
                    data-vrow-index={visibleStartIndex + index}
                    data-selected={row.getIsSelected() ? 'true' : undefined}
                    tabIndex={0}
                    aria-label={t('Details')}
                    onClick={(event) => {
                      const target = event.target;
                      if (
                        target instanceof Element &&
                        target.closest(
                          'button, a, input, select, textarea, video, summary, [data-row-inspector-ignore]',
                        )
                      ) {
                        return;
                      }
                      // Finishing a text selection inside a cell is not a click on the row.
                      if (!window.getSelection()?.isCollapsed) return;
                      openRowDetail(row.original);
                    }}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        openRowDetail(row.original);
                      }
                    }}
                  >
                    {row.getVisibleCells().map((cell, cellIndex) => {
                      const colId = cell.column.id;
                      const isPrimaryTextCell =
                        colId === 'full_text' ||
                        colId === 'text' ||
                        colId === 'tweet' ||
                        (cellIndex === 2 &&
                          !row.getVisibleCells().some((c) => c.column.id === 'full_text'));
                      const rowObj =
                        isPrimaryTextCell && row.original && typeof row.original === 'object'
                          ? (row.original as unknown as Record<string, unknown>)
                          : null;
                      const rawReasons = rowObj ? matchReasonsByRecord.get(rowObj) : undefined;
                      const nonObviousReasons = rawReasons
                        ? rawReasons.filter((r) => r !== 'body' && r !== 'author')
                        : [];
                      const rowLegacy = rowObj?.legacy as Record<string, unknown> | undefined;
                      const rowConvId =
                        typeof rowLegacy?.conversation_id_str === 'string'
                          ? rowLegacy.conversation_id_str
                          : '';
                      const rowAuthor = (
                        (
                          (rowObj?.core as Record<string, unknown> | undefined)?.user_results as
                            | Record<string, unknown>
                            | undefined
                        )?.result as Record<string, unknown> | undefined
                      )?.core as Record<string, unknown> | undefined;
                      const rowScreenName =
                        typeof rowAuthor?.screen_name === 'string' ? rowAuthor.screen_name : '';

                      return (
                        <td key={cell.id} class="scrollmark-table-cell">
                          <div class="scrollmark-table-cell-content">
                            {flexRender(cell.column.columnDef.cell, cell.getContext())}
                            {isPrimaryTextCell &&
                            (nonObviousReasons.length > 0 || rowConvId || rowScreenName) ? (
                              <div
                                data-row-inspector-ignore="1"
                                class="mt-1 flex flex-wrap items-center gap-1 text-[10px] leading-none"
                              >
                                {nonObviousReasons.map((reason) => {
                                  const label =
                                    reason === 'card'
                                      ? 'link card'
                                      : reason === 'alt_text'
                                        ? 'alt text'
                                        : reason === 'quote'
                                          ? 'quoted'
                                          : reason === 'thread'
                                            ? 'thread'
                                            : reason === 'typo'
                                              ? 'typo fix'
                                              : reason === 'synonym'
                                                ? 'synonym'
                                                : reason === 'stem'
                                                  ? 'stem'
                                                  : reason;
                                  return (
                                    <span
                                      key={reason}
                                      class="rounded-sm-control border border-sm-border bg-sm-inset px-1.5 py-0.5 font-sm-mono text-sm-fg-muted"
                                    >
                                      {label}
                                    </span>
                                  );
                                })}
                                {rowConvId ? (
                                  <button
                                    type="button"
                                    class="rounded-sm-control border border-sm-border bg-sm-surface px-1.5 py-0.5 font-sm-mono text-sm-fg-muted opacity-0 transition-opacity hover:border-sm-border-strong hover:text-sm-accent group-hover:opacity-100 focus:opacity-100"
                                    title="Filter to this full thread"
                                    onClick={() => setSearchQuery(`conversation_id:${rowConvId}`)}
                                  >
                                    thread
                                  </button>
                                ) : null}
                                {rowScreenName ? (
                                  <button
                                    type="button"
                                    class="rounded-sm-control border border-sm-border bg-sm-surface px-1.5 py-0.5 font-sm-mono text-sm-fg-muted opacity-0 transition-opacity hover:border-sm-border-strong hover:text-sm-accent group-hover:opacity-100 focus:opacity-100"
                                    title={`Filter to tweets by @${rowScreenName}`}
                                    onClick={() => setSearchQuery(`from:${rowScreenName}`)}
                                  >
                                    @{rowScreenName}
                                  </button>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                ))}
                {sourceBufferingSpacerHeight > 0 ? (
                  <tr aria-hidden="true" data-source-buffering-window="1">
                    <td
                      colSpan={Math.max(1, table.getVisibleFlatColumns().length)}
                      style={{ height: `${sourceBufferingSpacerHeight}px`, padding: 0, border: 0 }}
                    />
                  </tr>
                ) : null}
                {bottomSpacerHeight > 0 ? (
                  <tr aria-hidden="true">
                    <td
                      colSpan={Math.max(1, table.getVisibleFlatColumns().length)}
                      style={{ height: `${bottomSpacerHeight}px`, padding: 0, border: 0 }}
                    />
                  </tr>
                ) : null}
              </tbody>
            </table>

            {/* Empty view. */}
            {visibleRecords.length > 0 || sourceWindowBuffering ? null : (
              <div class="flex h-[320px] w-full items-center justify-center">
                <p class="font-sm-mono text-xs text-sm-fg-muted">{t('No data available.')}</p>
              </div>
            )}
          </>
        )}
      </main>

      {/* Action buttons. */}
      <div
        class={
          isFullscreen
            ? 'flex flex-wrap items-center gap-2 border-t border-sm-border bg-sm-surface px-3.5 py-2'
            : 'mt-2 flex flex-wrap items-center gap-2 border-t border-sm-border pt-2'
        }
      >
        {showClearButton ? (
          <button type="button" class="sm-btn sm-btn-ghost sm-btn-sm" onClick={clear}>
            {t('Clear')}
          </button>
        ) : null}
        <span class="flex-grow" />
        {renderActions?.(table, {
          loading,
          loadingMore,
          loadedCount,
          totalCount,
          resultRecords: sourceBrowsingActive ? visibleRecords : sortedRecords,
          visibleRecords,
        })}
        <button
          type="button"
          class="sm-btn sm-btn-primary sm-btn-sm"
          onClick={openExportDataModal}
          disabled={loading}
          title={
            preparingExport
              ? t('Export menu is open while remaining rows load in the background.')
              : loading
                ? t('Wait for records to finish loading before exporting.')
                : sourceBrowsingActive && streamSourceRows
                  ? t(
                      'Exports stream from the active source without loading all rows into the table.',
                    )
                  : hasMore && !normalizedSearchQuery
                    ? t('Opens immediately and loads remaining rows in the background.')
                    : undefined
          }
        >
          {preparingExport ? <span class="sm-spinner sm-spinner-xs" aria-hidden="true" /> : null}
          {t('Export Data')}
        </button>
      </div>

      {/* Media preview widget. */}
      {dockMediaPreviewAfterClose && mediaPreview && !showMediaModal ? (
        <aside class="absolute bottom-14 right-3 z-[2] w-60 overflow-hidden rounded-sm-panel border border-sm-border-strong bg-sm-surface shadow-sm-panel">
          <header class="flex items-center justify-between border-b border-sm-border bg-sm-sunken px-2.5 py-1.5 text-ui-2xs font-semibold text-sm-fg">
            <span>{t('Media View')}</span>
            <div class="flex items-center gap-1">
              <button
                type="button"
                class="sm-btn sm-btn-ghost sm-btn-xs"
                onClick={() => setShowMediaModal(true)}
              >
                Open
              </button>
              <button
                type="button"
                class="sm-btn sm-btn-ghost sm-btn-icon-xs"
                onClick={() => {
                  setShowMediaModal(false);
                  setMediaPreview('');
                  setMediaPreviewContext(undefined);
                }}
              >
                <IconX size={12} />
              </button>
            </div>
          </header>
          <div class="h-36 overflow-hidden bg-sm-canvas">
            {mediaPreview.includes('.mp4') ? (
              <video controls class="h-full w-full object-contain" src={mediaPreview} />
            ) : (
              <img
                class="h-full w-full object-contain"
                src={mediaPreview}
                loading="lazy"
                decoding="async"
              />
            )}
          </div>
        </aside>
      ) : null}

      {/* Extra modal for previewing JSON data. */}
      <Modal
        title={t('JSON View')}
        class="h-[min(88vh,860px)] w-[min(92vw,960px)] max-w-none"
        show={!!rawDataPreview}
        onClose={() => setRawDataPreview(null)}
        flush
      >
        <main class="min-h-0 grow overflow-y-auto p-4">
          {typeof rawDataPreview === 'string' ? (
            <p class="m-0 whitespace-pre-wrap text-ui-sm leading-relaxed text-sm-fg">
              {rawDataPreview}
            </p>
          ) : rawDataPreview ? (
            <>
              <div class="overflow-hidden rounded-sm-panel border border-sm-border bg-sm-inset">
                <table class="sm-table">
                  <thead>
                    <tr>
                      <th>Field</th>
                      <th>Value</th>
                    </tr>
                  </thead>
                  <tbody>
                    {previewFields.map(([key, value]) => (
                      <tr key={key}>
                        <td class="w-[min(36vw,240px)] break-all font-sm-mono text-ui-xs text-sm-fg-secondary">
                          {key}
                        </td>
                        <td class="min-w-0 text-ui-sm">
                          {value === null ? (
                            <span class="text-sm-fg-muted">null</span>
                          ) : typeof value === 'object' ? (
                            <details>
                              <summary class="cursor-pointer text-sm-fg-secondary">
                                {Array.isArray(value)
                                  ? `Array · ${value.length} items`
                                  : `Object · ${Object.keys(value).length} fields`}
                              </summary>
                              <pre class="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words font-sm-mono text-ui-xs text-sm-fg-secondary">
                                {JSON.stringify(value, null, 2)}
                              </pre>
                            </details>
                          ) : (
                            <span class="break-words">{String(value)}</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <details class="mt-4 rounded-sm-control border border-sm-border bg-sm-surface px-3 py-2">
                <summary class="cursor-pointer font-sm-mono text-ui-xs text-sm-fg-secondary">
                  Raw JSON
                </summary>
                <pre class="mt-2 max-h-[42vh] overflow-auto whitespace-pre-wrap break-words font-sm-mono text-ui-xs leading-relaxed text-sm-fg">
                  {JSON.stringify(rawDataPreview, null, 2)}
                </pre>
              </details>
            </>
          ) : null}
        </main>
      </Modal>

      {/* Extra modal for previewing images and videos. */}
      <MediaPreviewModal
        show={showMediaModal && !!mediaPreview}
        url={mediaPreview}
        context={mediaPreviewContext}
        dockAfterClose={dockMediaPreviewAfterClose}
        onDockAfterCloseChange={setDockMediaPreviewAfterClose}
        onClose={closeMediaPreviewModal}
      />

      {/* Enlarged tweet card for a clicked tweet row. */}
      <TweetDetailModal
        tweet={tweetDetail}
        highlightTerms={searchResult.highlightTerms}
        onClose={() => setTweetDetail(null)}
        onOpenMedia={openMediaPreview}
        onShowRaw={(tweet) => setRawDataPreview(tweet as unknown as T)}
      />

      {/* Search help modal. */}
      <Modal
        title={t('Search Operators')}
        class="h-[min(88vh,860px)] w-[min(94vw,1040px)] max-w-none"
        show={showSearchHelp}
        onClose={toggleShowSearchHelp}
        flush
      >
        <main class="min-h-0 grow overflow-y-auto p-4">
          <p class="mb-4 flex flex-wrap items-center gap-2 text-ui-sm leading-relaxed text-sm-fg-secondary">
            {t('Query semantics now follow recorder-style precedence:')}
            <Kbd>NOT</Kbd>
            <Kbd>AND</Kbd>
            <Kbd>OR</Kbd>
            {t('with implicit')}
            <Kbd>AND</Kbd>
            {t('between adjacent terms.')}
          </p>
          <div class="space-y-4">
            {operatorHelpGroups.map(([category, entries]) => (
              <section key={category}>
                <h4 class="sm-section-label mb-2.5">
                  {t(`search.category.${category}` as TranslationKey)}
                </h4>
                <div class="overflow-hidden rounded-sm-panel border border-sm-border bg-sm-inset">
                  <table class="sm-table">
                    <thead>
                      <tr>
                        <th>Operator</th>
                        <th>Meaning</th>
                        <th>Example</th>
                      </tr>
                    </thead>
                    <tbody>
                      {entries.map((entry) => (
                        <tr key={`${category}-${entry.syntax}`}>
                          <td class="font-sm-mono text-ui-xs font-medium text-sm-accent">
                            {entry.syntax}
                          </td>
                          <td class="text-ui-sm text-sm-fg">
                            {t(entry.description as TranslationKey)}
                          </td>
                          <td class="break-words font-sm-mono text-ui-xs text-sm-fg-secondary">
                            {entry.examples.join(' | ')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            ))}
          </div>
        </main>
      </Modal>

      {/* Extra modal for exporting JSON data. */}
      <ExportDataModal
        title={title}
        columns={columns}
        resultRecords={sourceBrowsingActive ? visibleRecords : sortedRecords}
        resultCount={sourceBrowsingActive ? totalRows : sortedRecords.length}
        streamResultRecords={sourceBrowsingActive ? streamSourceRows : streamSearchResultRows}
        selectedRecords={selectedRecords}
        selectedRecordCount={selectionMode === 'explicit' ? selectedRecordIds.length : undefined}
        streamSelectedRecords={streamSelectedSourceRows}
        selectionExcludedRecordIds={selectionExcludedRecordIds}
        resultSetSnapshot={resultSetSnapshot}
        selectionMode={selectionMode}
        preparingFullDataset={preparingExport}
        show={showExportDataModal}
        onClose={toggleShowExportDataModal}
      />

      {/* Extra contents. */}
      {renderExtra?.(table, {
        resultSetSnapshot,
        resultRecords: sourceBrowsingActive ? visibleRecords : sortedRecords,
        selectedRecords,
        selectionMode,
        selectionExcludedRecordIds,
      })}
    </div>
  );
}
