import { IconSearch } from '@tabler/icons-preact';
import { Signal } from '@preact/signals';
import { Fragment } from 'preact';
import { ExtensionPanel, Modal } from '@/components/common';
import { useToggle } from '@/utils/common';
import { useEffect, useState } from 'preact/hooks';
import { options } from '@/core/options';
import {
  Badge,
  Button,
  Callout,
  Checkbox,
  SegmentedControl,
  Spinner,
  SurfaceCard,
  Switch,
} from '@/components/ui';
import { TranslationKey, useTranslation } from '@/i18n';
import { LogLine, logLinesSignal } from '@/utils/logger';
import {
  clearDiagnosticBuffers,
  diagnosticKeys,
  isDiagnosticCaptureEnabled,
  setDiagnosticCaptureEnabled,
} from '@/utils/diagnostics';
import { downloadJson, exportDiagnosticsBundleZip, readRawStats } from './diagnostics-bundle';

type LogLevelFilter = 'all' | LogLine['type'];

const LOG_FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'info', label: 'Info' },
  { value: 'warn', label: 'Warn' },
  { value: 'error', label: 'Error' },
] as const;

const LOG_LEVEL_TONE: Record<LogLine['type'], 'info' | 'warning' | 'danger'> = {
  info: 'info',
  warn: 'warning',
  error: 'danger',
};

function formatLogTime(timestamp: number) {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

type LogsProps = {
  lines: Signal<LogLine[]>;
};

type LogTemplateMatch = {
  pattern: RegExp;
  key: TranslationKey;
  map: (match: RegExpMatchArray) => Record<string, unknown>;
};

const LOG_TEMPLATE_MATCHES: LogTemplateMatch[] = [
  {
    pattern: /^Database connected: (.+)$/,
    key: 'Database connected: {{name}}',
    map: (match) => ({ name: match[1] }),
  },
  {
    pattern: /^App options migrated from v(.+) to v(.+)$/,
    key: 'App options migrated from v{{oldVersion}} to v{{newVersion}}',
    map: (match) => ({ oldVersion: match[1], newVersion: match[2] }),
  },
  {
    pattern: /^Hooked into XMLHttpRequest \(installed=(true|false)\)$/,
    key: 'Hooked into XMLHttpRequest (installed={{installed}})',
    map: (match) => ({ installed: match[1] }),
  },
  {
    pattern: /^Hook safe mode enabled \((.+)\)$/,
    key: 'Hook safe mode enabled ({{reason}})',
    map: (match) => ({ reason: match[1] }),
  },
  {
    pattern: /^Hook repair failed \((\d+)\/(\d+)\)$/,
    key: 'Hook repair failed ({{failures}}/{{limit}})',
    map: (match) => ({ failures: match[1], limit: match[2] }),
  },
  {
    pattern: /^Bookmark context tracking install failed; continuing without tracker \((.+)\)$/,
    key: 'Bookmark context tracking install failed; continuing without tracker ({{details}})',
    map: (match) => ({ details: match[1] }),
  },
  {
    pattern: /^TWE_DIAG (.+)$/,
    key: 'TWE_DIAG {{phase}}',
    map: (match) => ({ phase: match[1] }),
  },
  {
    pattern: /^([A-Za-z]+): (\d+) items received$/,
    key: '{{module}}: {{count}} items received',
    map: (match) => ({ module: match[1], count: match[2] }),
  },
  {
    pattern: /^Exporting to ZIP file: (.+)$/,
    key: 'Exporting to ZIP file: {{filename}}',
    map: (match) => ({ filename: match[1] }),
  },
  {
    pattern: /^Exporting to (.+) file: (.+)$/,
    key: 'Exporting to {{format}} file: {{filename}}',
    map: (match) => ({ format: match[1], filename: match[2] }),
  },
  {
    pattern: /^Streaming export to (.+) file: (.+)$/,
    key: 'Streaming export to {{format}} file: {{filename}}',
    map: (match) => ({ format: match[1], filename: match[2] }),
  },
  {
    pattern: /^Migration completed: (\d+) users and (\d+) tweets updated\.$/,
    key: 'Migration completed: {{users}} users and {{tweets}} tweets updated.',
    map: (match) => ({ users: match[1], tweets: match[2] }),
  },
  {
    pattern: /^TweetTombstone received \(Reason: (.+)\)$/,
    key: 'TweetTombstone received (Reason: {{reason}})',
    map: (match) => ({ reason: match[1] }),
  },
];

const RAW_DAEMON_BASE_URL_STORAGE_KEY = 'twe_raw_capture_daemon_url_v1';
const RAW_SEARCH_QUERY_STORAGE_KEY = 'twe_raw_search_query_v1';
const RAW_SEARCH_SORT_STORAGE_KEY = 'twe_raw_search_sort_v1';
const RAW_SEARCH_LIMIT_STORAGE_KEY = 'twe_raw_search_limit_v1';
const RAW_SEARCH_SAVED_STORAGE_KEY = 'twe_raw_search_saved_v1';
const RAW_SEARCH_RANKING_STORAGE_KEY = 'twe_raw_search_ranking_v1';

function Logs({ lines }: LogsProps) {
  const { t } = useTranslation();
  const [level, setLevel] = useState<LogLevelFilter>('all');
  const [query, setQuery] = useState('');
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const translateLogLine = (line: string) => {
    for (const template of LOG_TEMPLATE_MATCHES) {
      const match = line.match(template.pattern);
      if (match) {
        return t(template.key, template.map(match));
      }
    }
    return t(line as TranslationKey);
  };
  const visible: Array<{ entry: LogLine; message: string }> = [];

  for (let index = lines.value.length - 1; index >= 0; index -= 1) {
    const entry = lines.value[index];
    if (!entry) continue;
    if (level !== 'all' && entry.type !== level) continue;
    const message = translateLogLine(entry.line);
    if (normalizedQuery && !message.toLocaleLowerCase().includes(normalizedQuery)) continue;
    visible.push({ entry, message });
  }

  return (
    <section class="space-y-2.5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <h3 class="sm-section-label">Runtime log</h3>
          <Badge tone="neutral" outline>
            {visible.length} / {lines.value.length}
          </Badge>
        </div>
        <SegmentedControl
          class="max-w-full"
          ariaLabel="Filter runtime logs by level"
          value={level}
          options={LOG_FILTERS}
          onChange={setLevel}
        />
      </div>
      <div class="sm-input-group" role="search">
        <IconSearch size={15} aria-hidden="true" />
        <input
          type="search"
          aria-label="Search runtime logs"
          placeholder="Filter messages"
          value={query}
          onInput={(event) => setQuery((event.target as HTMLInputElement).value)}
        />
      </div>
      {visible.length ? (
        <div class="sm-table-wrap">
          <table class="sm-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Level</th>
                <th>Message</th>
              </tr>
            </thead>
            <tbody>
              {visible.map(({ entry, message }) => {
                const date = new Date(entry.timestamp);
                return (
                  <tr key={entry.index}>
                    <td class="whitespace-nowrap">
                      <time
                        class="font-sm-mono text-mono-2xs tabular-nums text-sm-fg-faint"
                        dateTime={date.toISOString()}
                        title={date.toLocaleString()}
                      >
                        {formatLogTime(entry.timestamp)}
                      </time>
                    </td>
                    <td>
                      <Badge tone={LOG_LEVEL_TONE[entry.type]}>{entry.type}</Badge>
                    </td>
                    <td class="min-w-0 break-words whitespace-pre-wrap font-sm-mono text-mono-xs text-sm-fg">
                      #{entry.index} {message}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <Callout tone="neutral">
          {lines.value.length
            ? 'No log entries match these filters.'
            : 'Runtime messages will appear here as Scrollmark runs.'}
        </Callout>
      )}
    </section>
  );
}

type RawCaptureStatsView = {
  total?: number;
  dropped?: number;
  spool_count?: number;
  spool_enqueued?: number;
  spool_flushed?: number;
  spool_failed?: number;
  spool_drop_overflow?: number;
  spool_unavailable?: number;
  oldest_pending_age_ms?: number;
  daemon_online?: boolean;
  daemon_last_error?: string;
  monitor_role?: string;
  monitor_leader_tab_id?: string;
  monitor_last_heartbeat_ms?: number;
  monitor_ticks_route?: number;
  monitor_ticks_viewport?: number;
  monitor_suppressed_route?: number;
  monitor_suppressed_viewport?: number;
};

function RawCaptureHealth() {
  const { t } = useTranslation();
  const [stats, setStats] = useState<RawCaptureStatsView>(() => readRawStats());
  const statusLabel = (value: string | boolean | undefined) => {
    if (typeof value === 'boolean') return value ? t('online') : t('offline');
    return t(String(value || 'unknown') as TranslationKey);
  };

  useEffect(() => {
    const refresh = () => setStats(readRawStats());

    refresh();
    let timer: number | null = null;
    const schedule = () => {
      const delay = document.hidden ? 9000 : 2500;
      timer = window.setTimeout(() => {
        refresh();
        schedule();
      }, delay);
    };
    schedule();
    window.addEventListener('twe:raw-event-v1', refresh as EventListener);
    window.addEventListener('twe:raw-spool-state-v1', refresh as EventListener);
    window.addEventListener('twe:raw-monitor-role-v1', refresh as EventListener);

    return () => {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      window.removeEventListener('twe:raw-event-v1', refresh as EventListener);
      window.removeEventListener('twe:raw-spool-state-v1', refresh as EventListener);
      window.removeEventListener('twe:raw-monitor-role-v1', refresh as EventListener);
    };
  }, []);

  const metrics = [
    { label: 'Raw events', value: Number(stats.total || 0).toLocaleString() },
    { label: 'Dropped', value: Number(stats.dropped || 0).toLocaleString() },
    { label: 'Queued', value: Number(stats.spool_count || 0).toLocaleString() },
    { label: 'Enqueued', value: Number(stats.spool_enqueued || 0).toLocaleString() },
    { label: 'Flushed', value: Number(stats.spool_flushed || 0).toLocaleString() },
    { label: 'Failed', value: Number(stats.spool_failed || 0).toLocaleString() },
  ];

  return (
    <SurfaceCard inset class="space-y-3 p-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="sm-section-label">Capture health</h3>
        <Badge tone={stats.daemon_online ? 'success' : 'neutral'}>
          {statusLabel(stats.daemon_online)}
        </Badge>
      </div>
      <dl class="grid grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-3">
        {metrics.map((metric) => (
          <div key={metric.label} class="min-w-0">
            <dt class="text-ui-xs text-sm-fg-muted">{metric.label}</dt>
            <dd class="mt-0.5 break-words font-sm-mono text-mono-xs tabular-nums text-sm-fg">
              {metric.value}
            </dd>
          </div>
        ))}
      </dl>
      <div class="space-y-1 border-t border-sm-border pt-2">
        <p class="m-0 text-ui-xs text-sm-fg-secondary">
          {t(
            'spool overflow drops: {{drops}} | unavailable: {{unavailable}} | oldest pending: {{age}}ms',
            {
              drops: Number(stats.spool_drop_overflow || 0),
              unavailable: Number(stats.spool_unavailable || 0),
              age: Number(stats.oldest_pending_age_ms || 0),
            },
          )}
        </p>
        <p class="m-0 break-words text-ui-xs text-sm-fg-secondary">
          {t('monitor: {{role}} | leader: {{leader}} | lease: {{lease}}', {
            role: statusLabel(stats.monitor_role),
            leader: stats.monitor_leader_tab_id || '-',
            lease: Number(stats.monitor_last_heartbeat_ms || 0),
          })}
        </p>
        <p class="m-0 text-ui-xs text-sm-fg-secondary">
          {t(
            'monitor ticks route/viewport: {{route}}/{{viewport}} | suppressed route/viewport: {{suppressedRoute}}/{{suppressedViewport}}',
            {
              route: Number(stats.monitor_ticks_route || 0),
              viewport: Number(stats.monitor_ticks_viewport || 0),
              suppressedRoute: Number(stats.monitor_suppressed_route || 0),
              suppressedViewport: Number(stats.monitor_suppressed_viewport || 0),
            },
          )}
        </p>
      </div>
      {stats.daemon_last_error ? (
        <Callout tone="danger">
          <span class="break-words">
            {t('daemon: {{status}} | last error: {{error}}', {
              status: statusLabel(stats.daemon_online),
              error: stats.daemon_last_error,
            })}
          </span>
        </Callout>
      ) : null}
    </SurfaceCard>
  );
}

function DiagnosticsExport() {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [enabled, setEnabled] = useState<boolean>(() => isDiagnosticCaptureEnabled());

  useEffect(() => {
    const refresh = () => setEnabled(isDiagnosticCaptureEnabled());
    window.addEventListener(diagnosticKeys.eventName, refresh as EventListener);
    return () => window.removeEventListener(diagnosticKeys.eventName, refresh as EventListener);
  }, []);

  const onExport = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await exportDiagnosticsBundleZip();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="space-y-2">
      <label class="flex items-center gap-2">
        <Switch
          size="sm"
          ariaLabel={t('Diagnostic capture')}
          checked={enabled}
          onChange={(next) => {
            setDiagnosticCaptureEnabled(next);
            setEnabled(next);
          }}
        />
        <span class="text-ui-sm text-sm-fg-secondary">{t('Diagnostic capture')}</span>
      </label>
      <div class="flex flex-wrap items-center gap-2">
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            clearDiagnosticBuffers();
          }}
        >
          {t('Clear Buffers')}
        </Button>
        <Button class="ml-auto" size="sm" variant="primary" disabled={busy} onClick={onExport}>
          {busy ? <Spinner size="xs" /> : null}
          {busy ? t('Preparing diagnostics...') : t('Export Diagnostics Bundle')}
        </Button>
      </div>
    </div>
  );
}

type RecorderSearchSort = 'relevance' | 'newest' | 'oldest';

type RecorderSearchRow = {
  entity_id: string;
  observed_at_ms: number;
  route_type: string;
  text: string;
  author_screen_name: string;
  author_verified?: number;
  author_blue_verified?: number;
  source_text?: string;
  card_name?: string;
  score: number;
  score_components?: {
    bm25?: number;
    lexical?: number;
    cover_density?: number;
  };
  has_media?: number;
  has_links?: number;
  is_reply?: number;
  is_retweet?: number;
  is_quote?: number;
  favorited?: number;
  bookmarked?: number;
  favorite_count?: number;
  retweet_count?: number;
  reply_count?: number;
  quote_count?: number;
  bookmark_folder_id?: string;
  bookmark_folder_name?: string;
};

type RecorderSearchParsed = {
  has_positive_lexical?: boolean;
  positive_group_count?: number;
  positive_lexical_count?: number;
  negative_lexical_count?: number;
  filter_count?: number;
  positive_terms?: string[];
  lexical_expression?: string | null;
  filter_boolean_semantics?: string;
  fts_expression?: string | null;
};

type RecorderSearchPayload = {
  count: number;
  total_matches: number;
  limit: number;
  offset: number;
  sort: RecorderSearchSort;
  warnings?: string[];
  ranking?: Record<string, number>;
  parsed?: RecorderSearchParsed;
  warning_objects?: Array<{
    code?: string;
    message?: string;
    token?: string;
  }>;
  rows: RecorderSearchRow[];
};

type SavedSearchEntry = {
  id: string;
  name: string;
  query: string;
};

type FacetCount = {
  value: string;
  count: number;
};

type SearchRankingOverrides = {
  bm25: string;
  lexical: string;
  cover_density: string;
  recency: string;
  term_match: string;
  phrase_match: string;
  cover_bigram: string;
  cover_trigram: string;
};

const DEFAULT_SEARCH_RANKING_OVERRIDES: SearchRankingOverrides = {
  bm25: '',
  lexical: '',
  cover_density: '',
  recency: '',
  term_match: '',
  phrase_match: '',
  cover_bigram: '',
  cover_trigram: '',
};

function readLocalStorageString(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocalStorageString(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore
  }
}

function readSavedSearches(): SavedSearchEntry[] {
  try {
    const raw = readLocalStorageString(RAW_SEARCH_SAVED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: SavedSearchEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const id = String(row.id || '').trim();
      const name = String(row.name || '').trim();
      const query = String(row.query || '').trim();
      if (!id || !name) continue;
      out.push({ id, name, query });
    }
    return out.slice(0, 30);
  } catch {
    return [];
  }
}

function writeSavedSearches(entries: SavedSearchEntry[]) {
  try {
    const payload = JSON.stringify(entries.slice(0, 30));
    writeLocalStorageString(RAW_SEARCH_SAVED_STORAGE_KEY, payload);
  } catch {
    // ignore
  }
}

function readSearchRankingOverrides(): SearchRankingOverrides {
  try {
    const raw = readLocalStorageString(RAW_SEARCH_RANKING_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SEARCH_RANKING_OVERRIDES };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_SEARCH_RANKING_OVERRIDES };
    const value = parsed as Record<string, unknown>;
    return {
      bm25: String(value.bm25 || '').trim(),
      lexical: String(value.lexical || '').trim(),
      cover_density: String(value.cover_density || '').trim(),
      recency: String(value.recency || '').trim(),
      term_match: String(value.term_match || '').trim(),
      phrase_match: String(value.phrase_match || '').trim(),
      cover_bigram: String(value.cover_bigram || '').trim(),
      cover_trigram: String(value.cover_trigram || '').trim(),
    };
  } catch {
    return { ...DEFAULT_SEARCH_RANKING_OVERRIDES };
  }
}

function writeSearchRankingOverrides(value: SearchRankingOverrides) {
  try {
    writeLocalStorageString(
      RAW_SEARCH_RANKING_STORAGE_KEY,
      JSON.stringify({
        bm25: String(value.bm25 || '').trim(),
        lexical: String(value.lexical || '').trim(),
        cover_density: String(value.cover_density || '').trim(),
        recency: String(value.recency || '').trim(),
        term_match: String(value.term_match || '').trim(),
        phrase_match: String(value.phrase_match || '').trim(),
        cover_bigram: String(value.cover_bigram || '').trim(),
        cover_trigram: String(value.cover_trigram || '').trim(),
      }),
    );
  } catch {
    // ignore
  }
}

function normalizeRankValue(value: string): string {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';
  const numeric = Number(trimmed);
  if (!Number.isFinite(numeric)) return '';
  return String(numeric);
}

function resolveSearchRankingOverrides(raw: SearchRankingOverrides): Record<string, number> {
  const resolved: Record<string, number> = {};
  for (const key of Object.keys(DEFAULT_SEARCH_RANKING_OVERRIDES)) {
    const normalized = normalizeRankValue(raw[key as keyof SearchRankingOverrides]);
    if (!normalized) continue;
    resolved[key] = Number(normalized);
  }
  return resolved;
}

function normalizeDaemonBaseUrl(input: string): string {
  const trimmed = String(input || '').trim();
  if (!trimmed) return '';
  return trimmed.replace(/\/+$/g, '');
}

function resolveDaemonBaseUrl(): string {
  const optionValue = options.get('rawCaptureDaemonUrl', '');
  const fromOption = normalizeDaemonBaseUrl(String(optionValue || ''));
  if (fromOption) return fromOption;
  const fromStorage = normalizeDaemonBaseUrl(
    readLocalStorageString(RAW_DAEMON_BASE_URL_STORAGE_KEY) || '',
  );
  if (fromStorage) return fromStorage;
  return 'http://127.0.0.1:8754';
}

function appendOperator(query: string, operator: string): string {
  const base = String(query || '').trim();
  const next = String(operator || '').trim();
  if (!next) return base;
  if (!base) return next;
  return `${base} ${next}`;
}

function makeSearchId(): string {
  return `saved-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function computeTopFacets(rows: RecorderSearchRow[]) {
  const makeCounts = (values: string[]): FacetCount[] => {
    const counter = new Map<string, number>();
    for (const value of values) {
      const normalized = String(value || '').trim();
      if (!normalized) continue;
      counter.set(normalized, (counter.get(normalized) || 0) + 1);
    }
    return [...counter.entries()]
      .sort((a, b) => {
        if (b[1] !== a[1]) return b[1] - a[1];
        return a[0].localeCompare(b[0]);
      })
      .slice(0, 6)
      .map(([value, count]) => ({ value, count }));
  };

  return {
    authors: makeCounts(rows.map((row) => row.author_screen_name || '')),
    routes: makeCounts(rows.map((row) => row.route_type || '')),
    folders: makeCounts(rows.map((row) => row.bookmark_folder_id || '')),
  };
}

type StructuredSearchFilters = {
  fromUser: string;
  toUser: string;
  folderIdOrName: string;
  sourceContains: string;
  cardName: string;
  bookmarkedOnly: boolean;
  likedOnly: boolean;
  mediaOnly: boolean;
  repliesOnly: boolean;
  excludeRetweets: boolean;
  verifiedOnly: boolean;
  blueVerifiedOnly: boolean;
};

function buildStructuredSearchQuery(baseQuery: string, filters: StructuredSearchFilters): string {
  const tokens: string[] = [];
  const normalizedBase = String(baseQuery || '').trim();
  if (normalizedBase) tokens.push(normalizedBase);
  if (filters.fromUser.trim()) tokens.push(`from:${filters.fromUser.trim().replace(/^@+/, '')}`);
  if (filters.toUser.trim()) tokens.push(`to:${filters.toUser.trim().replace(/^@+/, '')}`);
  if (filters.folderIdOrName.trim())
    tokens.push(`bookmark_folder:${filters.folderIdOrName.trim()}`);
  if (filters.sourceContains.trim()) tokens.push(`source:${filters.sourceContains.trim()}`);
  if (filters.cardName.trim()) tokens.push(`card_name:${filters.cardName.trim()}`);
  if (filters.bookmarkedOnly) tokens.push('is:bookmarked');
  if (filters.likedOnly) tokens.push('is:liked');
  if (filters.mediaOnly) tokens.push('filter:media');
  if (filters.repliesOnly) tokens.push('filter:replies');
  if (filters.excludeRetweets) tokens.push('-filter:retweets');
  if (filters.verifiedOnly) tokens.push('filter:verified');
  if (filters.blueVerifiedOnly) tokens.push('filter:blue_verified');
  return tokens.join(' ').trim();
}

const SEARCH_OPERATOR_CHIPS = [
  'filter:replies',
  '-filter:replies',
  'filter:media',
  '-filter:retweets',
  'id:',
  'from_id:',
  'in_reply_to_id:',
  'domain:x.com',
  'is:bookmarked',
  'is:liked',
  'filter:verified',
  'filter:blue_verified',
  'source:iphone',
  'card_name:summary_large_image',
  'min_faves:100',
  'lang:en',
  'since:2026-01-01',
  'until:2026-12-31',
  'OR',
];

const SEARCH_OPERATOR_AUTOCOMPLETE = [
  'AND',
  'OR',
  'NOT',
  'from:',
  'from_id:',
  'author_id:',
  'to:',
  'to_id:',
  'in_reply_to_id:',
  'id:',
  'lang:',
  'route:',
  'bookmark_folder:',
  'conversation_id:',
  'source:',
  'card_name:',
  'url:',
  'domain:',
  'filter:replies',
  'filter:retweets',
  '-filter:retweets',
  'filter:media',
  'filter:links',
  'filter:verified',
  'filter:blue_verified',
  'is:bookmarked',
  'is:liked',
  'is:verified',
  'is:blue_verified',
  'has:links',
  'has:hashtags',
  'has:mentions',
  'has:cashtags',
  'min_faves:',
  'min_likes:',
  'min_retweets:',
  'min_replies:',
  'min_bookmarks:',
  'since:',
  'until:',
];

const SEARCH_EXPORT_SCHEMA_VERSION = 'search.export.v1';

function extractAutocompleteSeed(query: string): string {
  const value = String(query || '');
  if (!value.trim()) return '';
  const parts = value.split(/\s+/g);
  return String(parts[parts.length - 1] || '').trim();
}

function applyAutocompleteSuggestion(query: string, suggestion: string): string {
  const next = String(suggestion || '').trim();
  if (!next) return String(query || '');
  const source = String(query || '');
  if (!source.trim()) return next;
  if (/\s$/.test(source)) return `${source}${next}`;
  const replaced = source.replace(/\S+$/, next);
  return replaced.trim();
}

function computeAutocompleteSuggestions(query: string): string[] {
  const seed = extractAutocompleteSeed(query).toLowerCase();
  if (!seed) return SEARCH_OPERATOR_AUTOCOMPLETE.slice(0, 10);
  return SEARCH_OPERATOR_AUTOCOMPLETE.filter(
    (value) => value.toLowerCase().startsWith(seed) || value.toLowerCase().includes(seed),
  ).slice(0, 10);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function highlightMatchedText(text: string, terms: string[]) {
  const source = String(text || '');
  const normalizedTerms = [
    ...new Set(
      terms.map((term) =>
        String(term || '')
          .trim()
          .toLowerCase(),
      ),
    ),
  ]
    .filter((term) => term.length >= 2)
    .sort((a, b) => b.length - a.length)
    .slice(0, 24);
  if (!source || !normalizedTerms.length) return <Fragment>{source}</Fragment>;

  const pattern = new RegExp(
    `(${normalizedTerms.map((term) => escapeRegExp(term)).join('|')})`,
    'ig',
  );
  const chunks = source.split(pattern);
  return (
    <Fragment>
      {chunks.map((chunk, index) => {
        const lower = chunk.toLowerCase();
        const matched = normalizedTerms.includes(lower);
        if (!matched) return <Fragment key={`txt-${index}`}>{chunk}</Fragment>;
        return (
          <mark key={`hl-${index}`} class="bg-sm-warning-soft text-sm-fg px-[1px] rounded-[2px]">
            {chunk}
          </mark>
        );
      })}
    </Fragment>
  );
}

function buildRowNarrowingOperators(row: RecorderSearchRow): string[] {
  const out: string[] = [];
  if (row.author_screen_name) out.push(`from:${row.author_screen_name}`);
  if (row.route_type) out.push(`route:${row.route_type}`);
  if (row.bookmark_folder_id) out.push(`bookmark_folder:${row.bookmark_folder_id}`);
  if (row.has_media) out.push('filter:media');
  if (row.has_links) out.push('has:links');
  if (row.bookmarked) out.push('is:bookmarked');
  if (row.favorited) out.push('is:liked');
  if (row.author_verified) out.push('is:verified');
  if (row.author_blue_verified) out.push('is:blue_verified');
  return [...new Set(out)].slice(0, 8);
}

function buildSearchExportBlob(args: {
  daemonBaseUrl: string;
  effectiveQuery: string;
  payload: RecorderSearchPayload;
  sort: RecorderSearchSort;
  limit: number;
  offset: number;
  ranking: Record<string, number>;
}) {
  const now = Date.now();
  return {
    schema_version: SEARCH_EXPORT_SCHEMA_VERSION,
    generated_at_ms: now,
    generated_at_iso: new Date(now).toISOString(),
    producer: {
      name: 'twitter-web-exporter.local-search',
      version: '1',
    },
    source: {
      daemon_base_url: args.daemonBaseUrl,
      page_url: typeof location !== 'undefined' ? location.href : '',
    },
    request: {
      query: args.effectiveQuery,
      sort: args.sort,
      limit: args.limit,
      offset: args.offset,
      ranking: args.ranking,
    },
    response: args.payload,
  };
}

export function RawRecorderSearchPanel() {
  const [daemonBaseUrl, setDaemonBaseUrl] = useState<string>(() => resolveDaemonBaseUrl());
  const [query, setQuery] = useState<string>(
    () => readLocalStorageString(RAW_SEARCH_QUERY_STORAGE_KEY) || '',
  );
  const [sort, setSort] = useState<RecorderSearchSort>(() => {
    const candidate = readLocalStorageString(RAW_SEARCH_SORT_STORAGE_KEY);
    if (candidate === 'newest' || candidate === 'oldest' || candidate === 'relevance') {
      return candidate;
    }
    return 'relevance';
  });
  const [limit, setLimit] = useState<number>(() => {
    const candidate = Number(readLocalStorageString(RAW_SEARCH_LIMIT_STORAGE_KEY) || '50');
    if (Number.isFinite(candidate) && candidate > 0 && candidate <= 500)
      return Math.floor(candidate);
    return 50;
  });
  const [offset, setOffset] = useState<number>(0);
  const [savedSearches, setSavedSearches] = useState<SavedSearchEntry[]>(() => readSavedSearches());
  const [saveName, setSaveName] = useState('');
  const [selectedSavedId, setSelectedSavedId] = useState('');
  const [fromUser, setFromUser] = useState('');
  const [toUser, setToUser] = useState('');
  const [folderIdOrName, setFolderIdOrName] = useState('');
  const [sourceContains, setSourceContains] = useState('');
  const [cardName, setCardName] = useState('');
  const [bookmarkedOnly, setBookmarkedOnly] = useState(false);
  const [likedOnly, setLikedOnly] = useState(false);
  const [mediaOnly, setMediaOnly] = useState(false);
  const [repliesOnly, setRepliesOnly] = useState(false);
  const [excludeRetweets, setExcludeRetweets] = useState(false);
  const [verifiedOnly, setVerifiedOnly] = useState(false);
  const [blueVerifiedOnly, setBlueVerifiedOnly] = useState(false);
  const [rankBm25, setRankBm25] = useState('');
  const [rankLexical, setRankLexical] = useState('');
  const [rankCoverDensity, setRankCoverDensity] = useState('');
  const [rankRecency, setRankRecency] = useState('');
  const [rankTermMatch, setRankTermMatch] = useState('');
  const [rankPhraseMatch, setRankPhraseMatch] = useState('');
  const [rankCoverBigram, setRankCoverBigram] = useState('');
  const [rankCoverTrigram, setRankCoverTrigram] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [payload, setPayload] = useState<RecorderSearchPayload | null>(null);
  const [lastEffectiveQuery, setLastEffectiveQuery] = useState('');

  useEffect(() => {
    const initial = readSearchRankingOverrides();
    setRankBm25(initial.bm25);
    setRankLexical(initial.lexical);
    setRankCoverDensity(initial.cover_density);
    setRankRecency(initial.recency);
    setRankTermMatch(initial.term_match);
    setRankPhraseMatch(initial.phrase_match);
    setRankCoverBigram(initial.cover_bigram);
    setRankCoverTrigram(initial.cover_trigram);
  }, []);

  useEffect(() => {
    writeLocalStorageString(RAW_SEARCH_QUERY_STORAGE_KEY, query);
  }, [query]);

  useEffect(() => {
    writeLocalStorageString(RAW_SEARCH_SORT_STORAGE_KEY, sort);
  }, [sort]);

  useEffect(() => {
    writeLocalStorageString(RAW_SEARCH_LIMIT_STORAGE_KEY, String(limit));
  }, [limit]);

  useEffect(() => {
    writeSavedSearches(savedSearches);
  }, [savedSearches]);

  useEffect(() => {
    writeSearchRankingOverrides({
      bm25: rankBm25,
      lexical: rankLexical,
      cover_density: rankCoverDensity,
      recency: rankRecency,
      term_match: rankTermMatch,
      phrase_match: rankPhraseMatch,
      cover_bigram: rankCoverBigram,
      cover_trigram: rankCoverTrigram,
    });
  }, [
    rankBm25,
    rankLexical,
    rankCoverDensity,
    rankRecency,
    rankTermMatch,
    rankPhraseMatch,
    rankCoverBigram,
    rankCoverTrigram,
  ]);

  const runSearch = async (nextOffset = offset) => {
    if (busy) return;
    const baseUrl = normalizeDaemonBaseUrl(daemonBaseUrl || resolveDaemonBaseUrl());
    if (!baseUrl) {
      setError('Missing recorder daemon URL.');
      return;
    }

    setBusy(true);
    setError('');
    try {
      const effectiveQuery = buildStructuredSearchQuery(query, {
        fromUser,
        toUser,
        folderIdOrName,
        sourceContains,
        cardName,
        bookmarkedOnly,
        likedOnly,
        mediaOnly,
        repliesOnly,
        excludeRetweets,
        verifiedOnly,
        blueVerifiedOnly,
      });
      const params = new URLSearchParams();
      if (effectiveQuery.trim()) params.set('q', effectiveQuery.trim());
      params.set('sort', sort);
      params.set('limit', String(limit));
      params.set('offset', String(Math.max(0, nextOffset)));
      const rankingOverrides = resolveSearchRankingOverrides({
        bm25: rankBm25,
        lexical: rankLexical,
        cover_density: rankCoverDensity,
        recency: rankRecency,
        term_match: rankTermMatch,
        phrase_match: rankPhraseMatch,
        cover_bigram: rankCoverBigram,
        cover_trigram: rankCoverTrigram,
      });
      for (const [key, value] of Object.entries(rankingOverrides)) {
        params.set(`rank_${key}`, String(value));
      }

      const response = await fetch(`${baseUrl}/query/search?${params.toString()}`);
      const parsed = (await response.json()) as {
        ok?: boolean;
        error?: string;
        query?: RecorderSearchPayload;
      };
      if (!response.ok || !parsed?.ok || !parsed.query) {
        throw new Error(parsed?.error || `HTTP ${response.status}`);
      }
      setPayload(parsed.query);
      setOffset(Math.max(0, nextOffset));
      setLastEffectiveQuery(effectiveQuery);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPayload(null);
    } finally {
      setBusy(false);
    }
  };

  const onOpenTweet = (tweetId: string) => {
    const id = String(tweetId || '').trim();
    if (!id) return;
    const url = `https://x.com/i/web/status/${id}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  const onPrevPage = () => {
    const next = Math.max(0, offset - limit);
    void runSearch(next);
  };

  const onNextPage = () => {
    const next = offset + limit;
    void runSearch(next);
  };

  const canPageForward = !!payload && offset + limit < payload.total_matches;
  const facets = computeTopFacets(payload?.rows || []);

  const onSaveSearch = () => {
    const effectiveQuery = buildStructuredSearchQuery(query, {
      fromUser,
      toUser,
      folderIdOrName,
      sourceContains,
      cardName,
      bookmarkedOnly,
      likedOnly,
      mediaOnly,
      repliesOnly,
      excludeRetweets,
      verifiedOnly,
      blueVerifiedOnly,
    }).trim();
    if (!effectiveQuery) return;
    const name = saveName.trim() || `Saved ${new Date().toLocaleString()}`;
    setSavedSearches((current) => {
      const next: SavedSearchEntry[] = [
        { id: makeSearchId(), name, query: effectiveQuery },
        ...current.filter((entry) => entry.query !== effectiveQuery),
      ];
      return next.slice(0, 30);
    });
    setSaveName('');
  };

  const onLoadSavedSearch = (id: string) => {
    const found = savedSearches.find((entry) => entry.id === id);
    if (!found) return;
    setQuery(found.query);
    setSelectedSavedId(id);
  };

  const onDeleteSavedSearch = () => {
    const id = selectedSavedId.trim();
    if (!id) return;
    setSavedSearches((current) => current.filter((entry) => entry.id !== id));
    setSelectedSavedId('');
  };

  const onExportSearchBlob = () => {
    if (!payload) return;
    const blob = buildSearchExportBlob({
      daemonBaseUrl: normalizeDaemonBaseUrl(daemonBaseUrl || resolveDaemonBaseUrl()),
      effectiveQuery:
        lastEffectiveQuery ||
        buildStructuredSearchQuery(query, {
          fromUser,
          toUser,
          folderIdOrName,
          sourceContains,
          cardName,
          bookmarkedOnly,
          likedOnly,
          mediaOnly,
          repliesOnly,
          excludeRetweets,
          verifiedOnly,
          blueVerifiedOnly,
        }),
      payload,
      sort,
      limit,
      offset,
      ranking: resolveSearchRankingOverrides({
        bm25: rankBm25,
        lexical: rankLexical,
        cover_density: rankCoverDensity,
        recency: rankRecency,
        term_match: rankTermMatch,
        phrase_match: rankPhraseMatch,
        cover_bigram: rankCoverBigram,
        cover_trigram: rankCoverTrigram,
      }),
    });
    downloadJson(blob, `twe-search-export-${Date.now()}.json`);
  };

  const autocompleteSuggestions = computeAutocompleteSuggestions(query);
  const highlightedTerms = payload?.parsed?.positive_terms || [];

  return (
    <section class="flex flex-col gap-4">
      <div class="flex flex-wrap items-end justify-between gap-3">
        <p class="m-0 max-w-3xl text-ui-sm leading-relaxed text-sm-fg-secondary">
          Search locally indexed tweets with recorder operators and structured filters.
        </p>
        <label class="sm-field min-w-0 flex-1 md:max-w-[34rem]">
          <span class="sm-label">Recorder daemon URL</span>
          <input
            type="text"
            class="sm-input font-sm-mono text-mono-xs"
            value={daemonBaseUrl}
            onInput={(event) => {
              const value = (event.target as HTMLInputElement).value;
              setDaemonBaseUrl(value);
              writeLocalStorageString(RAW_DAEMON_BASE_URL_STORAGE_KEY, value);
              options.set('rawCaptureDaemonUrl', value);
            }}
          />
        </label>
      </div>

      <section class="space-y-2">
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <label class="sm-label" for="sm-recorder-query">
            Search query
          </label>
          <span class="sm-hint">Press Ctrl/⌘ + Enter to search</span>
        </div>
        <textarea
          id="sm-recorder-query"
          class="sm-textarea min-h-24 font-sm-mono text-mono-xs"
          aria-label="Twitter-style search query"
          placeholder='from:alice has:media "launch day"'
          value={query}
          onInput={(event) => setQuery((event.target as HTMLTextAreaElement).value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void runSearch(0);
            }
          }}
        />
        {autocompleteSuggestions.length ? (
          <div class="flex flex-wrap gap-1.5" aria-label="Query suggestions">
            {autocompleteSuggestions.map((suggestion) => (
              <Button
                key={`suggest-${suggestion}`}
                size="xs"
                variant="ghost"
                class="font-sm-mono"
                onClick={() =>
                  setQuery((current) => applyAutocompleteSuggestion(current, suggestion))
                }
              >
                {suggestion}
              </Button>
            ))}
          </div>
        ) : null}
        <details class="sm-inset px-3 py-2">
          <summary class="cursor-pointer text-ui-xs font-medium text-sm-fg-secondary">
            Operator reference
          </summary>
          <div class="mt-2 space-y-1 text-ui-sm text-sm-fg-secondary">
            <p class="m-0">
              Boolean: <code class="font-sm-mono">AND OR NOT (…)</code> · filters combine with AND.
            </p>
            <p class="m-0">
              Core:{' '}
              <code class="font-sm-mono">
                from: to: id: domain: filter:* is:* has:* lang: since: until:
              </code>
            </p>
            <p class="m-0">
              Ranking:{' '}
              <code class="font-sm-mono">
                rank_bm25 rank_lexical rank_cover_density rank_recency
              </code>
            </p>
            <p class="m-0">
              Density:{' '}
              <code class="font-sm-mono">
                rank_term_match rank_phrase_match rank_cover_bigram rank_cover_trigram
              </code>
            </p>
          </div>
        </details>
        <div class="flex flex-wrap gap-1.5">
          {SEARCH_OPERATOR_CHIPS.map((chip) => (
            <Button
              key={chip}
              size="xs"
              variant="ghost"
              class="font-sm-mono"
              onClick={() => setQuery((current) => appendOperator(current, chip))}
            >
              {chip}
            </Button>
          ))}
        </div>
      </section>

      <section class="space-y-2">
        <h3 class="sm-section-label">Saved searches</h3>
        <div class="grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(9rem,0.5fr)_auto_auto]">
          <label class="sm-field min-w-0">
            <span class="sm-label">Load saved search</span>
            <select
              class="sm-select"
              value={selectedSavedId}
              onChange={(event) => onLoadSavedSearch((event.target as HTMLSelectElement).value)}
            >
              <option value="">Choose a search</option>
              {savedSearches.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </select>
          </label>
          <label class="sm-field min-w-0">
            <span class="sm-label">Save as</span>
            <input
              type="text"
              class="sm-input"
              placeholder="Search name"
              value={saveName}
              onInput={(event) => setSaveName((event.target as HTMLInputElement).value)}
            />
          </label>
          <Button class="self-end" size="sm" variant="outline" onClick={onSaveSearch}>
            Save
          </Button>
          <Button
            class="self-end"
            size="sm"
            variant="ghost"
            disabled={!selectedSavedId}
            onClick={onDeleteSavedSearch}
          >
            Delete
          </Button>
        </div>
      </section>

      <section class="space-y-2">
        <h3 class="sm-section-label">Structured filters</h3>
        <div class="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          <label class="sm-field">
            <span class="sm-label">From user</span>
            <input
              type="text"
              class="sm-input font-sm-mono text-mono-xs"
              placeholder="alice"
              value={fromUser}
              onInput={(event) => setFromUser((event.target as HTMLInputElement).value)}
            />
          </label>
          <label class="sm-field">
            <span class="sm-label">To user</span>
            <input
              type="text"
              class="sm-input font-sm-mono text-mono-xs"
              placeholder="bob"
              value={toUser}
              onInput={(event) => setToUser((event.target as HTMLInputElement).value)}
            />
          </label>
          <label class="sm-field">
            <span class="sm-label">Bookmark folder</span>
            <input
              type="text"
              class="sm-input font-sm-mono text-mono-xs"
              placeholder="Folder ID or name"
              value={folderIdOrName}
              onInput={(event) => setFolderIdOrName((event.target as HTMLInputElement).value)}
            />
          </label>
          <label class="sm-field">
            <span class="sm-label">Source contains</span>
            <input
              type="text"
              class="sm-input font-sm-mono text-mono-xs"
              placeholder="iphone"
              value={sourceContains}
              onInput={(event) => setSourceContains((event.target as HTMLInputElement).value)}
            />
          </label>
          <label class="sm-field">
            <span class="sm-label">Card name</span>
            <input
              type="text"
              class="sm-input font-sm-mono text-mono-xs"
              placeholder="summary_large_image"
              value={cardName}
              onInput={(event) => setCardName((event.target as HTMLInputElement).value)}
            />
          </label>
        </div>
        <div class="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {[
            { label: 'Bookmarked', checked: bookmarkedOnly, onChange: setBookmarkedOnly },
            { label: 'Liked', checked: likedOnly, onChange: setLikedOnly },
            { label: 'Has media', checked: mediaOnly, onChange: setMediaOnly },
            { label: 'Replies', checked: repliesOnly, onChange: setRepliesOnly },
            { label: 'Exclude retweets', checked: excludeRetweets, onChange: setExcludeRetweets },
            { label: 'Verified', checked: verifiedOnly, onChange: setVerifiedOnly },
            { label: 'Blue verified', checked: blueVerifiedOnly, onChange: setBlueVerifiedOnly },
          ].map((filter) => (
            <label key={filter.label} class="sm-choice items-center px-2.5 py-2 text-ui-xs">
              <Checkbox
                size="sm"
                checked={filter.checked}
                onChange={filter.onChange}
                ariaLabel={filter.label}
              />
              <span>{filter.label}</span>
            </label>
          ))}
        </div>
      </section>

      <div class="flex flex-wrap items-end gap-2 border-y border-sm-border py-3">
        <label class="sm-field">
          <span class="sm-label">Sort</span>
          <select
            class="sm-select"
            value={sort}
            onChange={(event) =>
              setSort((event.target as HTMLSelectElement).value as RecorderSearchSort)
            }
          >
            <option value="relevance">Relevance</option>
            <option value="newest">Newest</option>
            <option value="oldest">Oldest</option>
          </select>
        </label>
        <label class="sm-field">
          <span class="sm-label">Rows</span>
          <select
            class="sm-select"
            value={String(limit)}
            onChange={(event) => setLimit(Number((event.target as HTMLSelectElement).value))}
          >
            <option value="25">25</option>
            <option value="50">50</option>
            <option value="100">100</option>
            <option value="200">200</option>
          </select>
        </label>
        <Button
          class="ml-auto self-end"
          size="md"
          variant="primary"
          disabled={busy}
          onClick={() => void runSearch(0)}
        >
          {busy ? <Spinner size="xs" /> : null}
          {busy ? 'Searching…' : 'Search'}
        </Button>
        <Button size="sm" variant="outline" disabled={!payload} onClick={onExportSearchBlob}>
          Export JSON
        </Button>
        <Button size="sm" variant="ghost" disabled={busy || offset <= 0} onClick={onPrevPage}>
          Previous
        </Button>
        <Button size="sm" variant="ghost" disabled={busy || !canPageForward} onClick={onNextPage}>
          Next
        </Button>
      </div>

      <details class="sm-inset p-3">
        <summary class="cursor-pointer text-ui-sm font-medium text-sm-fg-secondary">
          Ranking overrides
          <span class="ml-1 text-ui-xs text-sm-fg-muted">(blank uses daemon defaults)</span>
        </summary>
        <div class="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <label class="sm-field">
            <span class="sm-label">BM25</span>
            <input
              class="sm-input font-sm-mono"
              value={rankBm25}
              onInput={(event) => setRankBm25((event.target as HTMLInputElement).value)}
            />
          </label>
          <label class="sm-field">
            <span class="sm-label">Lexical</span>
            <input
              class="sm-input font-sm-mono"
              value={rankLexical}
              onInput={(event) => setRankLexical((event.target as HTMLInputElement).value)}
            />
          </label>
          <label class="sm-field">
            <span class="sm-label">Cover density</span>
            <input
              class="sm-input font-sm-mono"
              value={rankCoverDensity}
              onInput={(event) => setRankCoverDensity((event.target as HTMLInputElement).value)}
            />
          </label>
          <label class="sm-field">
            <span class="sm-label">Recency</span>
            <input
              class="sm-input font-sm-mono"
              value={rankRecency}
              onInput={(event) => setRankRecency((event.target as HTMLInputElement).value)}
            />
          </label>
          <label class="sm-field">
            <span class="sm-label">Term match</span>
            <input
              class="sm-input font-sm-mono"
              value={rankTermMatch}
              onInput={(event) => setRankTermMatch((event.target as HTMLInputElement).value)}
            />
          </label>
          <label class="sm-field">
            <span class="sm-label">Phrase match</span>
            <input
              class="sm-input font-sm-mono"
              value={rankPhraseMatch}
              onInput={(event) => setRankPhraseMatch((event.target as HTMLInputElement).value)}
            />
          </label>
          <label class="sm-field">
            <span class="sm-label">Cover bigram</span>
            <input
              class="sm-input font-sm-mono"
              value={rankCoverBigram}
              onInput={(event) => setRankCoverBigram((event.target as HTMLInputElement).value)}
            />
          </label>
          <label class="sm-field">
            <span class="sm-label">Cover trigram</span>
            <input
              class="sm-input font-sm-mono"
              value={rankCoverTrigram}
              onInput={(event) => setRankCoverTrigram((event.target as HTMLInputElement).value)}
            />
          </label>
        </div>
      </details>

      <section class="space-y-3">
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <h3 class="sm-section-label">Results</h3>
          {payload ? (
            <Badge tone="neutral" outline>
              {payload.count} of {payload.total_matches} · offset {payload.offset} · {payload.sort}
            </Badge>
          ) : null}
        </div>
        {error ? <Callout tone="danger">Search failed: {error}</Callout> : null}
        {payload?.warning_objects?.length ? (
          <Callout tone="warning">
            <ul class="m-0 list-disc space-y-1 pl-4">
              {payload.warning_objects.map((warning, index) => (
                <li key={`warn-${index}`}>
                  [{warning.code || 'search_warning'}] {warning.message || 'search warning'}
                  {warning.token ? ` (${warning.token})` : ''}
                </li>
              ))}
            </ul>
          </Callout>
        ) : payload?.warnings?.length ? (
          <Callout tone="warning">Warnings: {payload.warnings.join(' · ')}</Callout>
        ) : null}
        {lastEffectiveQuery || payload?.parsed?.lexical_expression || payload?.ranking ? (
          <details class="sm-inset px-3 py-2">
            <summary class="cursor-pointer text-ui-xs font-medium text-sm-fg-secondary">
              Query diagnostics
            </summary>
            <div class="mt-2 space-y-1 font-sm-mono text-mono-2xs text-sm-fg-muted">
              {lastEffectiveQuery ? (
                <p class="m-0 break-words">effective: {lastEffectiveQuery}</p>
              ) : null}
              {payload?.parsed?.lexical_expression ? (
                <p class="m-0 break-words">
                  parse: {payload.parsed.lexical_expression}
                  {payload.parsed.filter_boolean_semantics
                    ? ` · filters=${payload.parsed.filter_boolean_semantics}`
                    : ''}
                </p>
              ) : null}
              {payload?.ranking ? (
                <p class="m-0 break-words">
                  weights: bm25={Number(payload.ranking.bm25 || 0).toFixed(2)} · lexical=
                  {Number(payload.ranking.lexical || 0).toFixed(2)} · density=
                  {Number(payload.ranking.cover_density || 0).toFixed(2)} · recency=
                  {Number(payload.ranking.recency || 0).toFixed(2)} · term=
                  {Number(payload.ranking.term_match || 0).toFixed(2)} · phrase=
                  {Number(payload.ranking.phrase_match || 0).toFixed(2)} · bigram=
                  {Number(payload.ranking.cover_bigram || 0).toFixed(2)} · trigram=
                  {Number(payload.ranking.cover_trigram || 0).toFixed(2)}
                </p>
              ) : null}
            </div>
          </details>
        ) : null}

        {payload?.rows?.length ? (
          <>
            <div class="space-y-2">
              <h4 class="sm-section-label">Quick filters</h4>
              {facets.authors.length ? (
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="text-ui-xs text-sm-fg-muted">Authors</span>
                  {facets.authors.map((entry) => (
                    <Button
                      key={`author-${entry.value}`}
                      size="xs"
                      variant="ghost"
                      class="font-sm-mono"
                      onClick={() =>
                        setQuery((current) => appendOperator(current, `from:${entry.value}`))
                      }
                    >
                      @{entry.value} · {entry.count}
                    </Button>
                  ))}
                </div>
              ) : null}
              {facets.routes.length ? (
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="text-ui-xs text-sm-fg-muted">Routes</span>
                  {facets.routes.map((entry) => (
                    <Button
                      key={`route-${entry.value}`}
                      size="xs"
                      variant="ghost"
                      class="font-sm-mono"
                      onClick={() =>
                        setQuery((current) => appendOperator(current, `route:${entry.value}`))
                      }
                    >
                      {entry.value} · {entry.count}
                    </Button>
                  ))}
                </div>
              ) : null}
              {facets.folders.length ? (
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="text-ui-xs text-sm-fg-muted">Folders</span>
                  {facets.folders.map((entry) => (
                    <Button
                      key={`folder-${entry.value}`}
                      size="xs"
                      variant="ghost"
                      class="font-sm-mono"
                      onClick={() =>
                        setQuery((current) =>
                          appendOperator(current, `bookmark_folder:${entry.value}`),
                        )
                      }
                    >
                      {entry.value} · {entry.count}
                    </Button>
                  ))}
                </div>
              ) : null}
            </div>

            <div class="space-y-3">
              {payload.rows.map((row) => (
                <article key={row.entity_id} class="sm-card space-y-2.5">
                  <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
                    <div class="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                      <span class="font-sm-mono text-mono-xs text-sm-fg">
                        @{row.author_screen_name || 'unknown'}
                      </span>
                      <span class="font-sm-mono text-mono-2xs text-sm-fg-muted">
                        {row.entity_id}
                      </span>
                      <Badge tone="info">{row.route_type}</Badge>
                    </div>
                    <Button size="xs" variant="outline" onClick={() => onOpenTweet(row.entity_id)}>
                      Open post
                    </Button>
                  </div>
                  <p class="m-0 whitespace-pre-line break-words text-ui-sm leading-relaxed text-sm-fg">
                    {highlightMatchedText(
                      row.text || '[no text available in snapshot]',
                      highlightedTerms,
                    )}
                  </p>
                  <details>
                    <summary class="cursor-pointer text-ui-xs text-sm-fg-secondary">
                      Record details
                    </summary>
                    <p class="mb-0 mt-2 break-words font-sm-mono text-mono-2xs leading-relaxed text-sm-fg-muted">
                      score={Number(row.score || 0).toFixed(3)} · fav=
                      {Number(row.favorite_count || 0)} · rt={Number(row.retweet_count || 0)} ·
                      replies={Number(row.reply_count || 0)} · quotes={Number(row.quote_count || 0)}
                      {row.bookmark_folder_id ? ` · folder=${row.bookmark_folder_id}` : ''}
                      {row.source_text ? ` · source=${row.source_text}` : ''}
                      {row.card_name ? ` · card=${row.card_name}` : ''}
                      {row.author_verified ? ' · verified' : ''}
                      {row.author_blue_verified ? ' · blue' : ''}
                      {row.has_media ? ' · media' : ''}
                      {row.has_links ? ' · links' : ''}
                      {row.is_reply ? ' · reply' : ''}
                      {row.is_retweet ? ' · retweet' : ''}
                      {row.is_quote ? ' · quote' : ''}
                      {row.bookmarked ? ' · bookmarked' : ''}
                      {row.favorited ? ' · liked' : ''}
                    </p>
                  </details>
                  <div class="flex flex-wrap gap-1.5">
                    {buildRowNarrowingOperators(row).map((operator) => (
                      <Button
                        key={`${row.entity_id}-${operator}`}
                        size="xs"
                        variant="ghost"
                        class="font-sm-mono"
                        onClick={() => setQuery((current) => appendOperator(current, operator))}
                      >
                        {operator}
                      </Button>
                    ))}
                  </div>
                </article>
              ))}
            </div>
          </>
        ) : payload ? (
          <Callout tone="neutral">No indexed tweets matched this query.</Callout>
        ) : (
          <Callout tone="neutral">Run a query to load matching tweets.</Callout>
        )}
      </section>
    </section>
  );
}

/** Tools row in the control panel; diagnostics, capture health and the log open in a modal. */
export function RuntimeLogsPanel() {
  const { t } = useTranslation();
  const [showModal, toggleShowModal] = useToggle();
  const title = t('Runtime Logs');
  const lineCount = logLinesSignal.value.length;

  return (
    <ExtensionPanel
      title={title}
      description={`${lineCount} log entries`}
      count={lineCount}
      active={lineCount > 0}
      onClick={toggleShowModal}
      indicatorColor="bg-sm-fg-muted"
    >
      <Modal
        class="h-[min(90vh,880px)] w-[min(94vw,980px)] max-w-none"
        title={title}
        show={showModal}
        onClose={toggleShowModal}
      >
        <div class="space-y-4">
          <DiagnosticsExport />
          <RawCaptureHealth />
          <Logs lines={logLinesSignal} />
        </div>
      </Modal>
    </ExtensionPanel>
  );
}
