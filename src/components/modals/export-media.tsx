import { saveAs } from 'file-saver-es';
import { useSignal } from '@preact/signals';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  IconCircleCheck,
  IconCircleDashed,
  IconFileDownload,
  IconHelp,
  IconInfoCircle,
} from '@tabler/icons-preact';

import {
  FileLike,
  ProgressCallback,
  ZipStreamDownloadOptions,
  zipStreamDownload,
} from '@/utils/download';
import { DEFAULT_MEDIA_TYPES, extractMedia, patterns } from '@/utils/media';
import { Modal, MultiSelect } from '@/components/common';
import { Callout, Button, SettingsRow, SettingsSection, Spinner } from '@/components/ui';
import { options } from '@/core/options';
import { nowMs, recordPerfMetric } from '@/core/perf/metrics';
import { TranslationKey, useTranslation } from '@/i18n';
import { Media, Tweet, User } from '@/types';
import { useSignalState, cx, useToggle } from '@/utils/common';
import logger from '@/utils/logger';
import { extractStableRecordId, ResultSetSnapshot } from '@/utils/result-set';

type ExportMediaModalProps<T> = {
  title: string;
  resultRecords: T[];
  selectedRecords: T[];
  streamResultMediaRows?: () => AsyncIterable<T>;
  resultMediaSourceCount?: number;
  selectionExcludedRecordIds?: string[];
  resultSetSnapshot: ResultSetSnapshot;
  selectionMode: 'all' | 'explicit';
  isTweet?: boolean;
  show?: boolean;
  onClose?: () => void;
};

type MediaFilterType = Media['type'] | 'retweet';
type ExportScopeType = 'selected' | 'result_set';

function cloneSnapshotValue<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }

  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // Fall through to JSON cloning.
    }
  }

  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

/**
 * Modal for exporting media.
 */
export function ExportMediaModal<T>({
  title,
  resultRecords,
  selectedRecords,
  streamResultMediaRows,
  resultMediaSourceCount,
  selectionExcludedRecordIds = [],
  resultSetSnapshot,
  selectionMode,
  isTweet,
  show,
  onClose,
}: ExportMediaModalProps<T>) {
  const { t } = useTranslation('exporter');

  const [loading, setLoading] = useSignalState(false);
  const [copied, setCopied] = useSignalState(false);

  const [useAria2Format, toggleUseAria2Format] = useToggle(false);
  const [rateLimitInput, setRateLimitInput] = useState('75');
  const [globalConcurrencyInput, setGlobalConcurrencyInput] = useState('10');
  const [perHostConcurrencyInput, setPerHostConcurrencyInput] = useState('8');
  const [videoConcurrencyInput, setVideoConcurrencyInput] = useState('3');
  const [maxRetriesInput, setMaxRetriesInput] = useState('3');
  const [filenamePattern, setFilenamePattern] = useSignalState(options.get('filenamePattern'));
  const [currentProgress, setCurrentProgress] = useSignalState(0);
  const [totalProgress, setTotalProgress] = useSignalState(0);
  const [zipProgress, setZipProgress] = useSignalState(0);
  const [exportScope, setExportScope] = useSignalState<ExportScopeType>('result_set');
  const [pinnedResultRecords, setPinnedResultRecords] = useState<T[]>([]);
  const [pinnedSelectedRecords, setPinnedSelectedRecords] = useState<T[]>([]);
  const [sourceResultMediaList, setSourceResultMediaList] = useState<FileLike[]>([]);
  const [sourceResultMediaLoading, setSourceResultMediaLoading] = useState(false);
  const [sourceResultRowsScanned, setSourceResultRowsScanned] = useState(0);
  const [pinnedResultSetSnapshot, setPinnedResultSetSnapshot] = useState<ResultSetSnapshot | null>(
    null,
  );
  const taskStatusSignal = useSignal<Record<string, number>>({});
  const wasOpenRef = useRef(false);
  const lastProgressPublishRef = useRef(0);

  // Media type filters.
  const [filters, setFilters] = useSignalState<MediaFilterType[]>([
    ...DEFAULT_MEDIA_TYPES,
    ...(isTweet ? ['retweet' as const] : []),
  ]);

  const includeRetweets = filters.includes('retweet');
  const sourceResultAvailable = Boolean(streamResultMediaRows);
  const activeRecords = useMemo(
    () => (exportScope === 'selected' ? pinnedSelectedRecords : pinnedResultRecords),
    [exportScope, pinnedResultRecords, pinnedSelectedRecords],
  );
  const mediaList = useMemo(() => {
    const rawMedia =
      exportScope === 'result_set' && sourceResultAvailable
        ? sourceResultMediaList
        : extractMedia(activeRecords as Tweet[] | User[], includeRetweets, filenamePattern ?? '');
    return rawMedia.filter((media) => filters.includes(media.type as MediaFilterType));
  }, [
    activeRecords,
    exportScope,
    filenamePattern,
    filters,
    includeRetweets,
    sourceResultAvailable,
    sourceResultMediaList,
  ]);
  const previewMediaList = useMemo(() => mediaList.slice(0, 250), [mediaList]);
  const previewFilenameSet = useMemo(
    () => new Set(previewMediaList.map((media) => media.filename)),
    [previewMediaList],
  );

  useEffect(() => {
    if (!show) {
      wasOpenRef.current = false;
      setSourceResultMediaList([]);
      setSourceResultMediaLoading(false);
      setSourceResultRowsScanned(0);
      return;
    }
    if (wasOpenRef.current) {
      return;
    }

    wasOpenRef.current = true;

    const excludedIds =
      selectionMode === 'all' && selectionExcludedRecordIds.length
        ? new Set(selectionExcludedRecordIds)
        : null;
    setPinnedResultRecords(
      resultRecords
        .filter((row, index) => !excludedIds?.has(extractStableRecordId(row, index)))
        .map((row) => cloneSnapshotValue(row)),
    );
    setPinnedSelectedRecords(selectedRecords.map((row) => cloneSnapshotValue(row)));
    setPinnedResultSetSnapshot({
      ...resultSetSnapshot,
      ids: [...resultSetSnapshot.ids],
      warnings: [...resultSetSnapshot.warnings],
    });
    setExportScope(
      selectedRecords.length > 0 && selectionMode === 'explicit' ? 'selected' : 'result_set',
    );
    setCurrentProgress(0);
    setTotalProgress(0);
    setZipProgress(0);
    taskStatusSignal.value = {};
  }, [
    resultRecords,
    resultSetSnapshot,
    selectedRecords,
    selectionExcludedRecordIds,
    selectionMode,
    setCurrentProgress,
    setExportScope,
    setTotalProgress,
    setZipProgress,
    show,
    taskStatusSignal,
  ]);

  useEffect(() => {
    if (!show || !streamResultMediaRows) {
      setSourceResultMediaList([]);
      setSourceResultMediaLoading(false);
      setSourceResultRowsScanned(0);
      return;
    }

    let cancelled = false;
    const startedAt = nowMs();
    const gallery = new Map<string, FileLike>();
    let scannedRows = 0;

    const publish = () => {
      if (cancelled) return;
      setSourceResultMediaList([...gallery.values()]);
      setSourceResultRowsScanned(scannedRows);
    };

    const scan = async () => {
      setSourceResultMediaLoading(true);
      setSourceResultMediaList([]);
      setSourceResultRowsScanned(0);

      try {
        for await (const row of streamResultMediaRows()) {
          if (cancelled) return;
          scannedRows += 1;
          for (const media of extractMedia(
            [row] as unknown as Tweet[] | User[],
            includeRetweets,
            filenamePattern ?? '',
          )) {
            gallery.set(media.filename, media);
          }
          if (scannedRows % 200 === 0) {
            publish();
            await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
          }
        }
        publish();
        recordPerfMetric({
          kind: 'export',
          name: 'media-export-source-scan',
          durationMs: nowMs() - startedAt,
          value: gallery.size,
          tags: {
            rowsScanned: scannedRows,
            sourceRows: resultMediaSourceCount ?? 0,
            includeRetweets,
          },
        });
      } finally {
        if (!cancelled) {
          setSourceResultMediaLoading(false);
        }
      }
    };

    void scan().catch((error) => {
      if (!cancelled) {
        setSourceResultMediaLoading(false);
      }
      recordPerfMetric({
        kind: 'export',
        name: 'media-export-source-scan-error',
        durationMs: nowMs() - startedAt,
        tags: {
          error: error instanceof Error ? error.message : String(error),
          rowsScanned: scannedRows,
        },
      });
    });

    return () => {
      cancelled = true;
    };
  }, [filenamePattern, includeRetweets, resultMediaSourceCount, show, streamResultMediaRows]);

  const onProgress: ProgressCallback<FileLike> = (current, total, value) => {
    const now = Date.now();
    if (current === total || now - lastProgressPublishRef.current > 120) {
      lastProgressPublishRef.current = now;
      setCurrentProgress(current);
      setTotalProgress(total);
    }

    if (value?.filename && previewFilenameSet.has(value.filename)) {
      const updated = { ...taskStatusSignal.value, [value.filename]: 100 };
      taskStatusSignal.value = updated;
    }
  };

  const onExport = async () => {
    try {
      const schedulerOptions: ZipStreamDownloadOptions = {
        minDelayBetweenStartsMs: Math.max(0, parseInt(rateLimitInput, 10) || 0),
        globalConcurrency: Math.max(1, parseInt(globalConcurrencyInput, 10) || 1),
        perHostConcurrency: Math.max(1, parseInt(perHostConcurrencyInput, 10) || 1),
        videoConcurrency: Math.max(1, parseInt(videoConcurrencyInput, 10) || 1),
        maxRetries: Math.max(0, parseInt(maxRetriesInput, 10) || 0),
        onZipProgress: (current) => setZipProgress(current),
      };
      setLoading(true);
      lastProgressPublishRef.current = 0;
      setCurrentProgress(0);
      setTotalProgress(mediaList.length);
      setZipProgress(0);
      await zipStreamDownload(
        `twitter-${title}-${exportScope === 'selected' ? 'selected' : 'results'}-${Date.now()}-media.zip`,
        mediaList,
        onProgress,
        schedulerOptions,
      );
      setLoading(false);
    } catch (err) {
      setLoading(false);
      logger.error(t('Failed to export media. Open DevTools for more details.'), err);
    }
  };

  const onCopy = (saveAsFile = false) => {
    const text = mediaList
      .map((media) => (useAria2Format ? `${media.url}\n  out=${media.filename}` : media.url))
      .join('\n');

    try {
      if (saveAsFile) {
        saveAs(new Blob([text], { type: 'text/plain;charset=utf-8' }), 'media-urls.txt');
        return;
      }

      navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      logger.error(t('Failed to copy media URLs. Open DevTools for more details.'), err);
    }
  };

  return (
    <Modal
      class="w-[min(96vw,960px)] max-w-none max-h-[calc(100vh-48px)]"
      title={`${title} ${t('Media')}`}
      show={show}
      onClose={onClose}
      footer={
        <div class="flex w-full flex-wrap items-center gap-2">
          <Button variant="ghost" class="mr-auto" onClick={onClose}>
            {t('Cancel')}
          </Button>
          <Button variant="outline" onClick={() => onCopy()} disabled={sourceResultMediaLoading}>
            {copied ? t('Copied!') : t('Copy URLs')}
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => onCopy(true)}
            disabled={sourceResultMediaLoading}
            title="Save media URLs as a text file"
            aria-label="Save media URLs as a text file"
          >
            <IconFileDownload size={16} />
          </Button>
          <Button
            variant="primary"
            onClick={onExport}
            disabled={loading || sourceResultMediaLoading || mediaList.length === 0}
          >
            {loading ? <Spinner size="xs" /> : null}
            {t('Start Export')}
          </Button>
        </div>
      }
    >
      <div class="space-y-5 text-ui-sm">
        <p
          class="text-ui-xs leading-relaxed text-sm-fg-muted"
          title={t(
            'Download and save media files from captured data. This may take a while depending on the amount of data. Media that will be downloaded includes: profile images, profile banners (for users), images, videos (for tweets).',
          )}
        >
          Download media files referenced by captured records. Filters and naming can be adjusted
          below.
        </p>

        <div class="sm-inset grid grid-cols-3">
          <div class="min-w-0 px-3 py-2.5">
            <p class="text-ui-2xs font-medium text-sm-fg-muted">Media URLs</p>
            <p class="mt-1 font-sm-mono text-mono-sm tabular-nums text-sm-fg">
              {mediaList.length.toLocaleString()}
            </p>
          </div>
          <div class="min-w-0 border-l border-sm-border px-3 py-2.5">
            <p class="text-ui-2xs font-medium text-sm-fg-muted">Result count</p>
            <p class="mt-1 font-sm-mono text-mono-sm tabular-nums text-sm-fg">
              {(
                pinnedResultSetSnapshot?.totalMatches ?? pinnedResultRecords.length
              ).toLocaleString()}
            </p>
          </div>
          <div class="min-w-0 border-l border-sm-border px-3 py-2.5">
            <p class="text-ui-2xs font-medium text-sm-fg-muted">Selected count</p>
            <p class="mt-1 font-sm-mono text-mono-sm tabular-nums text-sm-fg">
              {pinnedSelectedRecords.length.toLocaleString()}
            </p>
          </div>
        </div>

        <section class="space-y-1.5">
          <div class="flex items-center justify-between gap-3">
            <span class="text-ui-xs font-medium text-sm-fg-muted">Export progress</span>
            <span class="font-sm-mono text-mono-xs tabular-nums text-sm-fg-secondary">
              {zipProgress
                ? `${t('Zipping')}: ${zipProgress}/${mediaList.length}`
                : `${currentProgress}/${mediaList.length}`}
            </span>
          </div>
          <progress
            class="sm-progress h-1"
            value={(currentProgress / (totalProgress || 1)) * 100}
            max="100"
          />
        </section>

        <SettingsSection title="Scope">
          <SettingsRow
            title="Export"
            description="Choose which captured records to include."
            control={
              <div class="sm-segmented max-w-full" role="radiogroup" aria-label="Export scope">
                <label class="sm-segmented-btn" data-active={exportScope === 'result_set'}>
                  <input
                    type="radio"
                    name="media-export-scope"
                    class="sm-radio"
                    checked={exportScope === 'result_set'}
                    onChange={() => setExportScope('result_set')}
                  />
                  <span>{t('All current results')}</span>
                  <span class="font-sm-mono text-mono-2xs tabular-nums">
                    ({pinnedResultSetSnapshot?.totalMatches ?? pinnedResultRecords.length})
                  </span>
                </label>
                <label
                  class={cx(
                    'sm-segmented-btn',
                    !pinnedSelectedRecords.length && 'cursor-not-allowed opacity-50',
                  )}
                  data-active={exportScope === 'selected'}
                  aria-disabled={!pinnedSelectedRecords.length}
                >
                  <input
                    type="radio"
                    name="media-export-scope"
                    class="sm-radio"
                    checked={exportScope === 'selected'}
                    disabled={!pinnedSelectedRecords.length}
                    onChange={() => setExportScope('selected')}
                  />
                  <span>{t('Selected rows')}</span>
                  <span class="font-sm-mono text-mono-2xs tabular-nums">
                    ({pinnedSelectedRecords.length})
                  </span>
                </label>
              </div>
            }
          >
            {sourceResultAvailable && exportScope === 'result_set' ? (
              <div class="space-y-1 rounded-sm-control border border-sm-border bg-sm-inset px-3 py-2 text-ui-2xs text-sm-fg-muted">
                <p class="font-medium text-sm-fg-secondary">{t('Source-backed media')}</p>
                <p>
                  {t('rows scanned:')}{' '}
                  <span class="font-sm-mono text-mono-2xs tabular-nums text-sm-fg-secondary">
                    {sourceResultRowsScanned}
                    {resultMediaSourceCount ? `/${resultMediaSourceCount}` : ''}
                  </span>
                  <span class="mx-2 text-sm-fg-faint">·</span>
                  {t('media URLs:')}{' '}
                  <span class="font-sm-mono text-mono-2xs tabular-nums text-sm-fg-secondary">
                    {mediaList.length}
                    {sourceResultMediaLoading ? ` ${t('loading')}` : ''}
                  </span>
                </p>
              </div>
            ) : null}
            {pinnedResultSetSnapshot ? (
              <div class="mt-2 space-y-1 rounded-sm-control border border-sm-border bg-sm-inset px-3 py-2 text-ui-2xs text-sm-fg-muted">
                <p class="font-medium text-sm-fg-secondary">{t('Pinned result set')}</p>
                <p class="break-all font-sm-mono text-mono-2xs">
                  {pinnedResultSetSnapshot.resultSetId}
                </p>
                <p>
                  {t('Query')}:{' '}
                  <span class="break-all font-sm-mono text-mono-2xs">
                    {pinnedResultSetSnapshot.queryText || '-'}
                  </span>
                </p>
                <p>
                  {t('Sort')}:{' '}
                  <span class="font-sm-mono text-mono-2xs">{pinnedResultSetSnapshot.sort}</span>
                </p>
              </div>
            ) : null}
          </SettingsRow>
        </SettingsSection>

        <SettingsSection title="Content">
          <SettingsRow
            title={t('Media Filter:')}
            description="Choose which media types to include."
            control={
              <MultiSelect<MediaFilterType>
                class="w-64 max-w-full"
                options={[
                  { label: t('filter.photo'), value: 'photo' },
                  { label: t('filter.video'), value: 'video' },
                  { label: t('filter.animated_gif'), value: 'animated_gif' },
                  ...(isTweet ? [{ label: t('filter.retweet'), value: 'retweet' as const }] : []),
                ]}
                selected={filters}
                onChange={setFilters}
                searchable={false}
              />
            }
          />
        </SettingsSection>

        {isTweet ? (
          <SettingsSection title="Naming">
            <SettingsRow
              title={t('Filename template:')}
              description="Set the pattern used to name downloaded files."
              control={
                <label
                  class="sm-tooltip w-80 max-w-full"
                  data-tip={Object.entries(patterns)
                    .map(([key, value]) => `{${key}} - ${t(value.description as TranslationKey)}`)
                    .reduce((acc, cur) => acc + cur + '\n', '')}
                >
                  <input
                    type="text"
                    class="sm-input sm-input-sm w-full"
                    value={filenamePattern}
                    onChange={(e) => {
                      const value = (e?.target as HTMLInputElement)?.value;
                      setFilenamePattern(value);
                      options.set('filenamePattern', value);
                    }}
                  />
                </label>
              }
            />
          </SettingsSection>
        ) : null}

        <SettingsSection title="Packaging">
          <SettingsRow
            title={t('Use aria2 format:')}
            description="Add each file's name beside its URL when copying."
            control={
              <div class="flex items-center gap-2">
                <input
                  type="checkbox"
                  role="switch"
                  class="sm-switch"
                  aria-label={t('Use aria2 format:')}
                  checked={useAria2Format}
                  onChange={toggleUseAria2Format}
                />
                <a
                  href="https://aria2.github.io/manual/en/html/aria2c.html#input-file"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="sm-tooltip inline-flex items-center rounded-sm-control p-1 text-sm-fg-secondary hover:text-sm-fg"
                  aria-label="aria2 format help"
                  data-tip={t(
                    'Click for more information. Each URL will be on a new line, with its filename on the next line. This format is compatible with aria2.',
                  )}
                >
                  <IconHelp size={18} />
                </a>
              </div>
            }
          />
          <SettingsRow title="Browser ZIP export">
            <Callout tone="info" icon={<IconInfoCircle size={18} />} class="text-ui-xs">
              {t(
                'Browser ZIP export now uses bounded parallel downloads. For very large video-heavy jobs, URL or aria2 export is still the safest low-memory path.',
              )}
            </Callout>
          </SettingsRow>
        </SettingsSection>

        <SettingsSection
          title={t('Download scheduler')}
          description={t('Faster defaults are intended for bulk CDN transfer.')}
        >
          <SettingsRow
            title="Download limits"
            description="Adjust start delay, parallel downloads, video concurrency, and retries."
          >
            <div class="grid grid-cols-2 gap-2 sm:grid-cols-5">
              <label class="sm-field">
                <span class="sm-label">{t('Start delay (ms)')}</span>
                <input
                  type="number"
                  min="0"
                  class="sm-input sm-input-sm w-full"
                  value={rateLimitInput}
                  onInput={(e) => setRateLimitInput((e.currentTarget as HTMLInputElement).value)}
                />
              </label>
              <label class="sm-field">
                <span class="sm-label">{t('Global parallel')}</span>
                <input
                  type="number"
                  min="1"
                  max="32"
                  class="sm-input sm-input-sm w-full"
                  value={globalConcurrencyInput}
                  onInput={(e) =>
                    setGlobalConcurrencyInput((e.currentTarget as HTMLInputElement).value)
                  }
                />
              </label>
              <label class="sm-field">
                <span class="sm-label">{t('Per host')}</span>
                <input
                  type="number"
                  min="1"
                  max="32"
                  class="sm-input sm-input-sm w-full"
                  value={perHostConcurrencyInput}
                  onInput={(e) =>
                    setPerHostConcurrencyInput((e.currentTarget as HTMLInputElement).value)
                  }
                />
              </label>
              <label class="sm-field">
                <span class="sm-label">{t('Videos')}</span>
                <input
                  type="number"
                  min="1"
                  max="16"
                  class="sm-input sm-input-sm w-full"
                  value={videoConcurrencyInput}
                  onInput={(e) =>
                    setVideoConcurrencyInput((e.currentTarget as HTMLInputElement).value)
                  }
                />
              </label>
              <label class="sm-field">
                <span class="sm-label">{t('Retries')}</span>
                <input
                  type="number"
                  min="0"
                  max="8"
                  class="sm-input sm-input-sm w-full"
                  value={maxRetriesInput}
                  onInput={(e) => setMaxRetriesInput((e.currentTarget as HTMLInputElement).value)}
                />
              </label>
            </div>
          </SettingsRow>
        </SettingsSection>

        <SettingsSection title="Preview">
          <SettingsRow
            title="Media files"
            description={
              sourceResultMediaLoading ? t('Loading media...') : 'Preview of matching media files.'
            }
            control={
              <span class="font-sm-mono text-mono-xs tabular-nums text-sm-fg-secondary">
                {mediaList.length.toLocaleString()} items
              </span>
            }
          >
            {mediaList.length > 0 ? (
              <div class="sm-table-wrap">
                <table class="sm-table min-w-[720px] table-fixed">
                  <thead>
                    <tr>
                      <th class="w-9"></th>
                      <th class="w-12">#</th>
                      <th class="w-[32%]">{t('File Name')}</th>
                      <th class="w-32">{t('Media Type')}</th>
                      <th>{t('Download URL')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {previewMediaList.map((media, index) => (
                      <tr key={media.filename}>
                        <td>
                          {taskStatusSignal.value[media.filename] ? (
                            <IconCircleCheck class="text-sm-success" size={14} />
                          ) : (
                            <IconCircleDashed class="text-sm-fg-muted" size={14} />
                          )}
                        </td>
                        <td class="font-sm-mono text-mono-2xs tabular-nums">{index + 1}</td>
                        <td class="max-w-0">
                          <span class="block truncate" title={media.filename}>
                            {media.filename}
                          </span>
                        </td>
                        <td>{t(`filter.${media.type}` as TranslationKey)}</td>
                        <td class="max-w-0">
                          <a
                            class="sm-link block truncate"
                            href={media.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={media.url}
                          >
                            {media.url}
                          </a>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Callout tone="neutral" class="justify-center text-center">
                {sourceResultMediaLoading ? t('Loading media...') : t('No media selected.')}
              </Callout>
            )}
            {mediaList.length > 250 ? (
              <p class="mt-2 text-ui-xs text-sm-fg-muted">
                {t('Preview limited to first 250 media items.')}
              </p>
            ) : null}
          </SettingsRow>
        </SettingsSection>
      </div>
    </Modal>
  );
}
