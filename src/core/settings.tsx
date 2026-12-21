import { Fragment } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useSignal } from '@preact/signals';
import {
  IconSettings,
  IconBrandGithubFilled,
  IconHelp,
  IconDatabaseExport,
  IconTrashX,
  IconReportAnalytics,
  IconPalette,
  IconAdjustmentsHorizontal,
  IconDatabase,
  IconPuzzle,
  IconX,
  IconRefresh,
  IconBookmark,
} from '@tabler/icons-preact';
import { GM_registerMenuCommand } from '$';

import packageJson from '@/../package.json';
import { AppearanceStudio } from '@/components/appearance/appearance-studio';
import { Modal } from '@/components/common';
import {
  Button,
  Callout,
  Field,
  SectionLabel,
  SettingsRow,
  SettingsSection,
  StatePill,
  SwitchRow,
  Switch,
} from '@/components/ui';
import {
  importBundleZip,
  exportCanonicalBundleZip,
  importLegacyBundleFile,
  ImportedBundle,
  ImportedEntitySnapshot,
} from '@/core/bundles';
import { useTranslation, detectBrowserLanguage, LANGUAGES_CONFIG, TranslationKey } from '@/i18n';
import { useToggle } from '@/utils/common';
import { saveFile } from '@/utils/exporter';
import { zipBlobFiles } from '@/utils/download';
import {
  clearDiagnosticBuffers,
  isDiagnosticCaptureEnabled,
  setDiagnosticCaptureEnabled,
} from '@/utils/diagnostics';
import { exportDiagnosticsBundleZip } from '@/modules/runtime-logs/diagnostics-bundle';

import { db, getDurabilityStatus } from './database';
import { collectIndexedDbInventory } from './database/inventory';
import { clearBrowserCache } from './durability/browser-safety';
import {
  DEFAULT_LOCAL_INGEST_URL,
  fetchLocalIngestHealth,
  getConfiguredLocalIngestUrl,
  getPreferredLocalIngestUrl,
  LocalIngestHealth,
  setLocalIngestUrl,
} from './durability/local-ingest-client';
import {
  LocalIngestSyncMode,
  LocalIngestSyncProgress,
  syncArchiveToLocalIngest,
} from './durability/local-ingest-sync';
import extensionManager, { ExtensionType } from './extensions';
import { options } from './options';

type BundleModuleManifest = {
  extension: string;
  type: string;
  capture_count: number;
  record_count: number;
  filename: string;
};

function sanitizeFilename(value: string) {
  return String(value || '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_');
}

function extractSnapshotText(snapshot: ImportedEntitySnapshot): string {
  const data =
    snapshot.data && typeof snapshot.data === 'object'
      ? (snapshot.data as Record<string, unknown>)
      : {};
  const metadata =
    data.metadata && typeof data.metadata === 'object'
      ? (data.metadata as Record<string, unknown>)
      : {};
  const candidates = [
    data.full_text,
    data.text,
    data.description,
    metadata.legacy && typeof metadata.legacy === 'object'
      ? (metadata.legacy as Record<string, unknown>).full_text
      : undefined,
    data.name,
    data.screen_name,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return String(snapshot.search_text || '').slice(0, 240);
}

function safePreviewUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

function extractSnapshotMediaUrls(snapshot: ImportedEntitySnapshot): string[] {
  const urls = new Set<string>();
  for (const ref of snapshot.media_refs || []) {
    const preview = safePreviewUrl(ref.previewUrl);
    const url = safePreviewUrl(ref.url);
    if (preview) urls.add(preview);
    if (url) urls.add(url);
  }
  const data =
    snapshot.data && typeof snapshot.data === 'object'
      ? (snapshot.data as Record<string, unknown>)
      : {};
  const media = Array.isArray(data.media) ? data.media : [];
  for (const item of media) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    for (const key of ['thumbnail', 'original', 'url', 'media_url_https']) {
      const value = obj[key];
      const url = safePreviewUrl(value);
      if (url) urls.add(url);
    }
  }
  return [...urls].slice(0, 8);
}

async function yieldToMainThread() {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

export function Settings() {
  const { t, i18n } = useTranslation();

  const settingsTabOrder = ['appearance', 'general', 'storage', 'modules'] as const;
  const [activeTab, setActiveTab] = useState<(typeof settingsTabOrder)[number]>('appearance');
  const handleSettingsTabKeyDown = (event: KeyboardEvent) => {
    const currentIndex = settingsTabOrder.indexOf(activeTab);
    const nextIndex =
      event.key === 'ArrowDown'
        ? (currentIndex + 1) % settingsTabOrder.length
        : event.key === 'ArrowUp'
          ? (currentIndex - 1 + settingsTabOrder.length) % settingsTabOrder.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? settingsTabOrder.length - 1
              : -1;
    if (nextIndex < 0) return;

    event.preventDefault();
    const nextTab = settingsTabOrder[nextIndex];
    if (!nextTab) return;
    setActiveTab(nextTab);
    document.getElementById(`settings-tab-${nextTab}`)?.focus();
  };
  const optionsVersion = useSignal(0);
  const [showSettings, toggleSettings] = useToggle(false);
  const [showBundleExport, toggleBundleExport] = useToggle(false);
  const [showBundleLibrary, toggleBundleLibrary] = useToggle(false);
  const [showQcSession, toggleQcSession] = useToggle(false);

  const bundleIncludeDb = useSignal(true);
  const bundleIncludeModules = useSignal(true);
  const bundleBusy = useSignal(false);
  const bundleProgress = useSignal({ current: 0, total: 0 });
  const bundleStatus = useSignal('');
  const bundleResult = useSignal<{
    modules: number;
    files: number;
    skipped: number;
  } | null>(null);
  const bundleLastFilename = useSignal('');
  const bundleLastDownloadUrl = useSignal('');
  const importedBundles = useSignal<ImportedBundle[]>([]);
  const importedBundleSnapshots = useSignal<ImportedEntitySnapshot[]>([]);
  const selectedBundleId = useSignal('');
  const bundleSearchQuery = useSignal('');
  const bundleKindFilter = useSignal<'all' | 'tweet' | 'user' | 'unknown'>('all');
  const bundleLibraryStatus = useSignal('');
  const bundleLibraryBusy = useSignal(false);
  const qcStatus = useSignal('');
  const qcBusy = useSignal(false);
  const qcDiagnosticCaptureEnabled = useSignal(isDiagnosticCaptureEnabled());

  const localIngestEnabled = useSignal(Boolean(getConfiguredLocalIngestUrl()));
  const localIngestUrlInput = useSignal(getPreferredLocalIngestUrl());
  const localIngestHealth = useSignal<LocalIngestHealth | null>(null);
  const localIngestChecking = useSignal(false);
  const localIngestError = useSignal('');
  const localIngestSyncing = useSignal(false);
  const localIngestSyncProgress = useSignal<LocalIngestSyncProgress | null>(null);
  const localIngestSyncMessage = useSignal('');
  const localIngestSyncAbortRef = useRef<AbortController | null>(null);

  const checkLocalIngestHealth = async (urlOverride?: string) => {
    const targetUrl = (urlOverride ?? localIngestUrlInput.value).trim() || DEFAULT_LOCAL_INGEST_URL;
    localIngestChecking.value = true;
    localIngestError.value = '';
    try {
      const result = await fetchLocalIngestHealth(targetUrl);
      localIngestHealth.value = result;
      if (!result.ok && result.error) {
        localIngestError.value = result.error;
      }
      return result;
    } finally {
      localIngestChecking.value = false;
    }
  };

  const onToggleLocalIngest = async (enabled: boolean) => {
    localIngestError.value = '';
    localIngestSyncMessage.value = '';
    if (!enabled) {
      localIngestSyncAbortRef.current?.abort();
      setLocalIngestUrl(null);
      localIngestEnabled.value = false;
      localIngestHealth.value = null;
      return;
    }
    try {
      const normalized = setLocalIngestUrl(localIngestUrlInput.value || DEFAULT_LOCAL_INGEST_URL);
      if (normalized) {
        localIngestUrlInput.value = normalized;
        localIngestEnabled.value = true;
        await checkLocalIngestHealth(normalized);
      }
    } catch (error) {
      localIngestEnabled.value = false;
      localIngestError.value = error instanceof Error ? error.message : String(error);
    }
  };

  const onSaveLocalIngestUrl = async () => {
    localIngestError.value = '';
    try {
      const normalized = setLocalIngestUrl(localIngestUrlInput.value || DEFAULT_LOCAL_INGEST_URL);
      if (normalized) {
        localIngestUrlInput.value = normalized;
        localIngestEnabled.value = true;
        await checkLocalIngestHealth(normalized);
      }
    } catch (error) {
      localIngestError.value = error instanceof Error ? error.message : String(error);
    }
  };

  const onStartLocalIngestSync = async (mode: LocalIngestSyncMode) => {
    if (localIngestSyncing.value) return;
    localIngestError.value = '';
    localIngestSyncMessage.value = '';

    let targetUrl: string | null = null;
    try {
      targetUrl = setLocalIngestUrl(localIngestUrlInput.value || DEFAULT_LOCAL_INGEST_URL);
      if (targetUrl) {
        localIngestUrlInput.value = targetUrl;
        localIngestEnabled.value = true;
      }
    } catch (error) {
      localIngestError.value = error instanceof Error ? error.message : String(error);
      return;
    }

    if (!targetUrl) return;

    const controller = new AbortController();
    localIngestSyncAbortRef.current = controller;
    localIngestSyncing.value = true;
    localIngestSyncProgress.value = {
      phase: 'checking',
      synced: 0,
      total: 0,
      bookmarksSynced: 0,
      likesSynced: 0,
      otherSynced: 0,
      batches: 0,
    };

    try {
      const result = await syncArchiveToLocalIngest({
        mode,
        baseUrl: targetUrl,
        signal: controller.signal,
        onProgress: (progress) => {
          localIngestSyncProgress.value = progress;
        },
      });
      const elapsedSec = (result.elapsedMs / 1000).toFixed(1);
      if (result.cancelled) {
        localIngestSyncMessage.value = `Sync cancelled after ${result.synced.toLocaleString()} tweets (${elapsedSec}s).`;
      } else if (mode === 'bookmarks') {
        localIngestSyncMessage.value = `Synced ${result.bookmarksSynced.toLocaleString()} bookmarks in ${elapsedSec}s.`;
      } else {
        localIngestSyncMessage.value = `Synced ${result.synced.toLocaleString()} tweets (${result.bookmarksSynced.toLocaleString()} bookmarks, ${result.likesSynced.toLocaleString()} likes) in ${elapsedSec}s.`;
      }
      await checkLocalIngestHealth(targetUrl);
    } catch (error) {
      localIngestError.value = error instanceof Error ? error.message : String(error);
    } finally {
      localIngestSyncing.value = false;
      localIngestSyncAbortRef.current = null;
    }
  };

  useEffect(() => {
    if (!showSettings || activeTab !== 'storage') return;
    const configured = getConfiguredLocalIngestUrl();
    localIngestEnabled.value = Boolean(configured);
    if (configured) {
      localIngestUrlInput.value = configured;
      void checkLocalIngestHealth(configured);
    }
  }, [showSettings, activeTab]);

  const onBundleExport = async () => {
    if (bundleBusy.value) {
      return;
    }

    bundleBusy.value = true;
    bundleResult.value = null;
    bundleStatus.value = 'Preparing export...';
    bundleProgress.value = { current: 0, total: 0 };

    const now = Date.now();
    const files: Array<{ filename: string; blob: Blob }> = [];
    const moduleManifest: BundleModuleManifest[] = [];
    let skippedModules = 0;

    try {
      if (bundleIncludeDb.value) {
        bundleStatus.value = 'Exporting DB snapshot...';
        const blob = await db.export();
        if (blob) {
          files.push({
            filename: 'database/twitter-web-exporter-db.json',
            blob,
          });
        }
      }

      if (bundleIncludeModules.value) {
        bundleStatus.value = 'Collecting module exports...';
        const extensions = extensionManager.getExtensions();
        const totalExtensions = extensions.length;

        for (const [index, extension] of extensions.entries()) {
          bundleStatus.value = `Collecting module exports (${index + 1}/${totalExtensions}): ${extension.name}`;
          const captures = (await db.extGetCaptures(extension.name)) ?? [];
          if (!captures.length) {
            skippedModules += 1;
            await yieldToMainThread();
            continue;
          }

          let records: unknown[] = [];
          if (extension.type === ExtensionType.TWEET) {
            records = (await db.extGetCapturedTweets(extension.name, captures)) ?? [];
          } else if (extension.type === ExtensionType.USER) {
            records = (await db.extGetCapturedUsers(extension.name, captures)) ?? [];
          }

          const safeName = sanitizeFilename(extension.name);
          const filename = `modules/${safeName}.json`;
          const payload = {
            extension: extension.name,
            type: extension.type,
            exported_at_ms: now,
            capture_count: captures.length,
            record_count: records.length,
            captures,
            records,
          };

          files.push({
            filename,
            blob: new Blob([JSON.stringify(payload)], {
              type: 'application/json',
            }),
          });

          moduleManifest.push({
            extension: extension.name,
            type: extension.type,
            capture_count: captures.length,
            record_count: records.length,
            filename,
          });

          await yieldToMainThread();
        }
      }

      const manifest = {
        generated_at_ms: now,
        generated_at_iso: new Date(now).toISOString(),
        include_db_snapshot: bundleIncludeDb.value,
        include_module_exports: bundleIncludeModules.value,
        files_total: files.length + 1,
        modules_exported: moduleManifest.length,
        modules_skipped_empty: skippedModules,
        modules: moduleManifest,
      };

      files.unshift({
        filename: 'manifest.json',
        blob: new Blob([JSON.stringify(manifest, undefined, 2)], {
          type: 'application/json',
        }),
      });

      if (!files.length) {
        throw new Error('No files prepared for bundle export.');
      }

      const zipFilename = `twitter-web-exporter-bundle-${now}.zip`;
      bundleStatus.value = 'Creating ZIP...';
      bundleProgress.value = { current: 0, total: files.length };

      const zipBlob = await zipBlobFiles(zipFilename, files, (current, total) => {
        bundleProgress.value = { current, total };
      });

      if (bundleLastDownloadUrl.value) {
        URL.revokeObjectURL(bundleLastDownloadUrl.value);
        bundleLastDownloadUrl.value = '';
      }
      bundleLastFilename.value = zipFilename;
      bundleLastDownloadUrl.value = URL.createObjectURL(zipBlob);

      bundleStatus.value = `Bundle export completed: ${zipFilename}`;
      bundleResult.value = {
        modules: moduleManifest.length,
        files: files.length,
        skipped: skippedModules,
      };
    } catch (err) {
      bundleStatus.value = `Bundle export failed: ${(err as Error)?.message ?? 'Unknown error'}`;
    } finally {
      bundleBusy.value = false;
    }
  };

  const refreshImportedBundles = async () => {
    importedBundles.value = ((await db.bundleList()) ?? []) as ImportedBundle[];
  };

  const onBundleImportFile = async (file: File | null | undefined) => {
    if (!file || bundleLibraryBusy.value) {
      return;
    }
    bundleLibraryBusy.value = true;
    bundleLibraryStatus.value = `Importing ${file.name}...`;
    try {
      const isZip =
        file.name.toLowerCase().endsWith('.zip') ||
        file.type === 'application/zip' ||
        file.type === 'application/x-zip-compressed';
      const result = isZip
        ? await importBundleZip(db, file)
        : await importLegacyBundleFile(db, file);
      bundleLibraryStatus.value = `Imported ${result.recordsImported}/${result.recordsSeen} records from ${file.name}`;
      await refreshImportedBundles();
    } catch (err) {
      bundleLibraryStatus.value = `Import failed: ${(err as Error).message}`;
    } finally {
      bundleLibraryBusy.value = false;
    }
  };

  const loadSelectedBundleSnapshots = async () => {
    if (!selectedBundleId.value) {
      importedBundleSnapshots.value = [];
      return;
    }
    const rows = ((await db.bundleSearchSnapshots(
      selectedBundleId.value,
      bundleSearchQuery.value,
      1000,
    )) ?? []) as ImportedEntitySnapshot[];
    importedBundleSnapshots.value =
      bundleKindFilter.value === 'all'
        ? rows
        : rows.filter((snapshot) => snapshot.kind === bundleKindFilter.value);
  };

  const exportLoadedImportedSnapshots = async () => {
    const bundle = importedBundles.value.find((item) => item.id === selectedBundleId.value);
    if (!bundle || !importedBundleSnapshots.value.length) return;
    await exportCanonicalBundleZip(
      importedBundleSnapshots.value.map((snapshot, index) => ({
        id: snapshot.source_id || snapshot.id || String(index),
        original: snapshot.data,
        record:
          snapshot.data && typeof snapshot.data === 'object'
            ? (snapshot.data as Record<string, unknown>)
            : { value: snapshot.data },
      })),
      {
        title: `${bundle.title}-subset`,
        description: `Re-exported subset from imported bundle ${bundle.id}`,
        scope: 'bundle',
        queryText: bundleSearchQuery.value,
      },
    );
  };

  const exportQcDiagnostics = async () => {
    if (qcBusy.value) return;
    qcBusy.value = true;
    qcStatus.value = 'Preparing QC diagnostics bundle...';
    try {
      await exportDiagnosticsBundleZip();
      qcStatus.value = 'QC diagnostics bundle exported.';
    } catch (err) {
      qcStatus.value = `QC diagnostics export failed: ${(err as Error).message}`;
    } finally {
      qcBusy.value = false;
    }
  };

  useEffect(() => {
    const disposeOptions = options.signal.subscribe(() => {
      optionsVersion.value++;
    });

    return () => {
      if (typeof disposeOptions === 'function') {
        disposeOptions();
      }
      if (bundleLastDownloadUrl.value) {
        URL.revokeObjectURL(bundleLastDownloadUrl.value);
      }
    };
  }, []);

  useEffect(() => {
    if (showBundleLibrary) {
      void refreshImportedBundles();
    }
  }, [showBundleLibrary]);

  useEffect(() => {
    if (typeof GM_registerMenuCommand === 'function') {
      GM_registerMenuCommand(`${t('Version')} ${packageJson.version}`, () => {
        window.open(packageJson.homepage, '_blank');
      });
    }
  }, []);

  const activeTabLabel =
    activeTab === 'appearance'
      ? 'Appearance'
      : activeTab === 'general'
        ? t('General')
        : activeTab === 'storage'
          ? 'Storage & Bundles'
          : 'Modules';

  return (
    <Fragment>
      {/* Settings button. */}
      <button
        type="button"
        onClick={toggleSettings}
        title={t('Settings')}
        aria-label={t('Settings')}
        class="sm-classic-icon-btn"
      >
        <IconSettings size={16} />
      </button>
      {/* Settings modal. */}
      <Modal
        title={t('Settings')}
        show={showSettings}
        onClose={toggleSettings}
        hideHeader
        flush
        class="sm-settings-modal h-[min(820px,90vh)] w-[min(1120px,94vw)] max-w-none"
      >
        <div class="sm-settings-layout">
          <aside class="sm-settings-sidebar">
            <div class="sm-settings-brand">
              <IconSettings size={18} stroke={1.8} />
              <span>Settings</span>
            </div>
            <nav
              class="sm-settings-nav"
              role="tablist"
              aria-label="Settings sections"
              aria-orientation="vertical"
            >
              <button
                id="settings-tab-appearance"
                type="button"
                role="tab"
                aria-label="Appearance"
                aria-selected={activeTab === 'appearance'}
                aria-controls="settings-panel-appearance"
                tabIndex={activeTab === 'appearance' ? 0 : -1}
                class="sm-settings-nav-tab"
                onClick={() => setActiveTab('appearance')}
                onKeyDown={handleSettingsTabKeyDown}
              >
                <IconPalette size={17} stroke={1.7} />
                <span class="sm-settings-nav-label">Appearance</span>
              </button>
              <button
                id="settings-tab-general"
                type="button"
                role="tab"
                aria-label="General"
                aria-selected={activeTab === 'general'}
                aria-controls="settings-panel-general"
                tabIndex={activeTab === 'general' ? 0 : -1}
                class="sm-settings-nav-tab"
                onClick={() => setActiveTab('general')}
                onKeyDown={handleSettingsTabKeyDown}
              >
                <IconAdjustmentsHorizontal size={17} stroke={1.7} />
                <span class="sm-settings-nav-label">{t('General')}</span>
              </button>
              <button
                id="settings-tab-storage"
                type="button"
                role="tab"
                aria-label="Storage & Bundles"
                aria-selected={activeTab === 'storage'}
                aria-controls="settings-panel-storage"
                tabIndex={activeTab === 'storage' ? 0 : -1}
                class="sm-settings-nav-tab"
                onClick={() => setActiveTab('storage')}
                onKeyDown={handleSettingsTabKeyDown}
              >
                <IconDatabase size={17} stroke={1.7} />
                <span class="sm-settings-nav-label">Storage &amp; Bundles</span>
              </button>
              <button
                id="settings-tab-modules"
                type="button"
                role="tab"
                aria-label="Modules"
                aria-selected={activeTab === 'modules'}
                aria-controls="settings-panel-modules"
                tabIndex={activeTab === 'modules' ? 0 : -1}
                class="sm-settings-nav-tab"
                onClick={() => setActiveTab('modules')}
                onKeyDown={handleSettingsTabKeyDown}
              >
                <IconPuzzle size={17} stroke={1.7} />
                <span class="sm-settings-nav-label">Modules</span>
              </button>
            </nav>
            <div class="sm-settings-sidebar-footer">
              <span class="sm-settings-version">
                Scrollmark {t('Version')} {packageJson.version}
              </span>
              <a
                class="sm-settings-github"
                target="_blank"
                rel="noopener noreferrer"
                href={packageJson.homepage}
                aria-label="GitHub"
              >
                <IconBrandGithubFilled size={14} class="[&>path]:stroke-0" />
                <span>GitHub</span>
              </a>
            </div>
          </aside>
          <div class="sm-settings-main">
            <header class="sm-settings-topbar">
              <div class="sm-settings-breadcrumb" aria-label={`Settings / ${activeTabLabel}`}>
                <span>Settings</span>
                <span class="sm-settings-breadcrumb-divider" aria-hidden="true">
                  /
                </span>
                <span class="sm-settings-breadcrumb-current" aria-current="page">
                  {activeTabLabel}
                </span>
              </div>
              <button
                type="button"
                onClick={toggleSettings}
                aria-label="Close"
                title="Close"
                class="sm-btn sm-btn-ghost sm-btn-icon-sm shrink-0"
              >
                <IconX size={17} stroke={1.75} />
              </button>
            </header>
            <main
              id={`settings-panel-${activeTab}`}
              role="tabpanel"
              aria-labelledby={`settings-tab-${activeTab}`}
              class="sm-settings-scroll"
            >
              <div class="sm-settings-content">
                {activeTab === 'appearance' ? <AppearanceStudio /> : null}

                {activeTab === 'general' ? (
                  <div class="space-y-7">
                    <SettingsSection
                      title="Language & format"
                      description="Set the language and date format used throughout Scrollmark."
                    >
                      <SettingsRow
                        title={t('Language')}
                        description="Choose the language used for interface controls."
                        control={
                          <select
                            class="sm-select w-52 max-w-[48vw]"
                            aria-label={t('Language')}
                            onChange={(e) => {
                              const language =
                                (e.target as HTMLSelectElement)?.value ?? detectBrowserLanguage();
                              i18n.changeLanguage(language);
                              options.set('language', language);
                            }}
                          >
                            {Object.entries(LANGUAGES_CONFIG).map(([langTag, langConf]) => (
                              <option
                                key={langTag}
                                value={langTag}
                                selected={options.get('language') === langTag}
                              >
                                {langConf.nameEn} - {langConf.name}
                              </option>
                            ))}
                          </select>
                        }
                      />
                      <SettingsRow
                        title={t('Date Time Format')}
                        description={t(
                          'Click for more information. This will take effect on both previewer and exported files.',
                        )}
                        control={
                          <div class="flex items-center gap-2">
                            <a
                              href="https://day.js.org/docs/en/display/format"
                              target="_blank"
                              rel="noopener noreferrer"
                              class="text-sm-fg-muted hover:text-sm-fg"
                              title={t(
                                'Click for more information. This will take effect on both previewer and exported files.',
                              )}
                              aria-label={`${t('Date Time Format')} help`}
                            >
                              <IconHelp size={14} />
                            </a>
                            <input
                              type="text"
                              class="sm-input w-52 max-w-[40vw] font-sm-mono text-ui-xs"
                              aria-label={t('Date Time Format')}
                              value={options.get('dateTimeFormat')}
                              onChange={(e) => {
                                options.set(
                                  'dateTimeFormat',
                                  (e.target as HTMLInputElement)?.value,
                                );
                              }}
                            />
                          </div>
                        }
                      />
                    </SettingsSection>

                    <SettingsSection
                      title="Capture behavior"
                      description="Control how Scrollmark observes and repairs capture hooks."
                    >
                      <SettingsRow
                        title={t('Debug')}
                        description="Write diagnostic details to the browser console."
                        control={
                          <Switch
                            checked={options.get('debug') ?? false}
                            onChange={(checked) => options.set('debug', checked)}
                            ariaLabel={t('Debug')}
                          />
                        }
                      />
                      <SettingsRow
                        key={`safe-mode-${optionsVersion.value}`}
                        title={t('Safe mode')}
                        description={t(
                          'Disables hook-based capture when enabled. Turn this off for normal browsing and diagnostic capture.',
                        )}
                        control={
                          <Switch
                            checked={options.get('safeMode') ?? false}
                            onChange={(checked) => options.set('safeMode', checked)}
                            ariaLabel={t('Safe mode')}
                          />
                        }
                      />
                      <SettingsRow
                        title={t('Hook mode')}
                        description={t(
                          'Controls whether the userscript hooks XHR, fetch, both, or neither.',
                        )}
                        control={
                          <select
                            class="sm-select w-36"
                            value={options.get('hookMode')}
                            aria-label={t('Hook mode')}
                            onChange={(e) => {
                              options.set(
                                'hookMode',
                                (e.target as HTMLSelectElement)?.value as
                                  | 'both'
                                  | 'xhr'
                                  | 'fetch'
                                  | 'off',
                              );
                            }}
                          >
                            <option value="both">{t('both')}</option>
                            <option value="xhr">{t('xhr')}</option>
                            <option value="fetch">{t('fetch')}</option>
                            <option value="off">{t('off')}</option>
                          </select>
                        }
                      />
                      <SettingsRow
                        title={t('Repair mode')}
                        description={t('Controls whether hook repair watchdog behavior is active.')}
                        control={
                          <select
                            class="sm-select w-36"
                            value={options.get('repairMode')}
                            aria-label={t('Repair mode')}
                            onChange={(e) => {
                              options.set(
                                'repairMode',
                                (e.target as HTMLSelectElement)?.value as 'watchdog' | 'off',
                              );
                            }}
                          >
                            <option value="watchdog">{t('watchdog')}</option>
                            <option value="off">{t('off')}</option>
                          </select>
                        }
                      />
                    </SettingsSection>
                  </div>
                ) : null}

                {activeTab === 'storage' ? (
                  <div class="space-y-7">
                    <SettingsSection
                      title="Local SQLite & Agent Sync"
                      description="Stream live browser captures directly to a loopback SQLite archive for instant CLI and agent search."
                      actions={
                        localIngestChecking.value ? (
                          <StatePill tone="info" dot>
                            Checking…
                          </StatePill>
                        ) : !localIngestEnabled.value ? (
                          <StatePill tone="neutral" dot>
                            Disabled
                          </StatePill>
                        ) : localIngestHealth.value?.ok ? (
                          <StatePill tone="success" dot>
                            Connected
                            {typeof localIngestHealth.value.tweetCount === 'number'
                              ? ` · ${localIngestHealth.value.tweetCount.toLocaleString()} tweets`
                              : ''}
                          </StatePill>
                        ) : (
                          <StatePill tone="warning" dot>
                            Daemon offline
                          </StatePill>
                        )
                      }
                    >
                      <SettingsRow
                        title="Live localhost ingest"
                        description="Automatically pushes newly captured bookmarks, likes, and tweets to your local SQLite daemon in the background."
                        control={
                          <Switch
                            checked={localIngestEnabled.value}
                            onChange={(checked) => void onToggleLocalIngest(checked)}
                            ariaLabel="Live localhost ingest"
                          />
                        }
                      />
                      <SettingsRow
                        title="Loopback endpoint"
                        description="Restricted to loopback addresses (127.0.0.1, localhost, [::1]). Captures never leave this machine."
                        control={
                          <div class="flex flex-wrap items-center justify-end gap-2">
                            <input
                              type="url"
                              class="sm-input sm-input-sm w-52 font-mono text-xs"
                              placeholder={DEFAULT_LOCAL_INGEST_URL}
                              value={localIngestUrlInput.value}
                              onInput={(e) => {
                                localIngestUrlInput.value = (e.target as HTMLInputElement).value;
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void onSaveLocalIngestUrl();
                                }
                              }}
                              aria-label="Localhost SQLite ingest URL"
                            />
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={localIngestChecking.value || localIngestSyncing.value}
                              onClick={() => void onSaveLocalIngestUrl()}
                            >
                              <IconRefresh size={14} />
                              {localIngestEnabled.value ? 'Save & Test' : 'Enable & Test'}
                            </Button>
                          </div>
                        }
                      />
                      <SettingsRow
                        title="Backfill existing browser archive"
                        description="Stream your current IndexedDB bookmarks or full cache into SQLite in bounded 200-tweet batches."
                        control={
                          localIngestSyncing.value ? (
                            <Button
                              variant="danger"
                              size="sm"
                              onClick={() => localIngestSyncAbortRef.current?.abort()}
                            >
                              Cancel Sync
                            </Button>
                          ) : (
                            <div class="flex flex-wrap items-center justify-end gap-2">
                              <Button
                                variant="primary"
                                size="sm"
                                disabled={localIngestChecking.value}
                                onClick={() => void onStartLocalIngestSync('bookmarks')}
                              >
                                <IconBookmark size={14} />
                                Sync Bookmarks
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={localIngestChecking.value}
                                onClick={() => void onStartLocalIngestSync('all')}
                              >
                                <IconDatabase size={14} />
                                Sync Full Archive
                              </Button>
                            </div>
                          )
                        }
                      >
                        {localIngestSyncing.value && localIngestSyncProgress.value ? (
                          <div class="space-y-1.5">
                            <div class="flex items-center justify-between text-xs text-[var(--sm-text-muted)]">
                              <span>
                                {localIngestSyncProgress.value.phase === 'checking'
                                  ? 'Connecting to localhost daemon…'
                                  : localIngestSyncProgress.value.phase === 'bookmarks'
                                    ? 'Syncing bookmarks…'
                                    : localIngestSyncProgress.value.phase === 'likes'
                                      ? 'Syncing likes…'
                                      : 'Syncing remaining cached tweets…'}
                              </span>
                              <span class="font-mono tabular-nums">
                                {localIngestSyncProgress.value.synced.toLocaleString()}
                                {localIngestSyncProgress.value.total > 0
                                  ? ` / ${localIngestSyncProgress.value.total.toLocaleString()}`
                                  : ''}
                              </span>
                            </div>
                            <progress
                              class="sm-progress w-full"
                              value={
                                localIngestSyncProgress.value.total > 0
                                  ? Math.min(
                                      localIngestSyncProgress.value.synced,
                                      localIngestSyncProgress.value.total,
                                    )
                                  : undefined
                              }
                              max={
                                localIngestSyncProgress.value.total > 0
                                  ? localIngestSyncProgress.value.total
                                  : undefined
                              }
                            />
                          </div>
                        ) : null}
                        {localIngestSyncMessage.value ? (
                          <Callout tone="success">{localIngestSyncMessage.value}</Callout>
                        ) : null}
                        {localIngestError.value ? (
                          <Callout tone="warning">
                            <div>{localIngestError.value}</div>
                            <div class="mt-1 font-mono text-[11px] opacity-80">
                              python3 -m scrollmark_companion --db ~/.scrollmark/local_ingest.sqlite
                              --local-ingest --ocr-bookmarks --port 8755
                            </div>
                          </Callout>
                        ) : null}
                      </SettingsRow>
                    </SettingsSection>

                    <SettingsSection
                      title={t('Local Database')}
                      description="Manage local storage, backups, and research bundles."
                    >
                      <SettingsRow
                        title={t('Use dedicated DB for accounts')}
                        description="Creates a separate database for each X account to reduce the chance of data mixing."
                        control={
                          <Switch
                            checked={options.get('dedicatedDbForAccounts') ?? false}
                            onChange={(checked) => options.set('dedicatedDbForAccounts', checked)}
                            ariaLabel={t('Use dedicated DB for accounts')}
                          />
                        }
                      />
                      <SettingsRow
                        title="Analyze DB"
                        description="Review browser storage usage and database inventory."
                        control={
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={async () => {
                              let storageUsageText = 'Storage usage: N/A';
                              if (typeof navigator.storage.estimate === 'function') {
                                const { quota = 1, usage = 0 } = await navigator.storage.estimate();
                                const usageMB = (usage / 1024 / 1024).toFixed(2);
                                const quotaMB = (quota / 1024 / 1024).toFixed(2);
                                storageUsageText = `Storage usage: ${usageMB}MB / ${quotaMB}MB`;
                              }

                              const count = await db.count();
                              const inventory = await collectIndexedDbInventory();
                              alert(
                                storageUsageText +
                                  '\n\nIndexedDB tables count:\n' +
                                  JSON.stringify(count, undefined, '  ') +
                                  '\n\nScrollmark database inventory:\n' +
                                  JSON.stringify(inventory, undefined, '  '),
                              );
                            }}
                          >
                            <IconReportAnalytics size={15} />
                            {t('Analyze DB')}
                          </Button>
                        }
                      />
                      <SettingsRow
                        title="Export DB"
                        description="Download a complete snapshot of the local database."
                        control={
                          <Button
                            variant="primary"
                            size="sm"
                            onClick={async () => {
                              const blob = await db.export();
                              if (blob) {
                                saveFile(`twitter-web-exporter-${Date.now()}.json`, blob);
                              }
                            }}
                          >
                            <IconDatabaseExport size={15} />
                            {t('Export DB')}
                          </Button>
                        }
                      />
                      <SettingsRow
                        title="Bundle Export"
                        description="Package the database snapshot and module exports into one ZIP."
                        control={
                          <Button variant="secondary" size="sm" onClick={toggleBundleExport}>
                            <IconDatabaseExport size={15} />
                            {t('Bundle Export')}
                          </Button>
                        }
                      />
                      <SettingsRow
                        title="Bundle Library"
                        description="Import and inspect isolated research bundles."
                        control={
                          <Button variant="outline" size="sm" onClick={toggleBundleLibrary}>
                            <IconDatabaseExport size={15} />
                            {t('Bundle Library')}
                          </Button>
                        }
                      />
                      <SettingsRow
                        title="Unified QC Session"
                        description="Open the release and browser-parity checklist."
                        control={
                          <Button variant="outline" size="sm" onClick={toggleQcSession}>
                            <IconReportAnalytics size={15} />
                            {t('QC Session')}
                          </Button>
                        }
                      />
                      <SettingsRow
                        title="Durability status"
                        description="Inspect the local companion archive connection."
                        control={
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              const status = getDurabilityStatus();
                              alert(
                                `Companion durability status\n\n${JSON.stringify(status, undefined, '  ')}`,
                              );
                            }}
                          >
                            <IconReportAnalytics size={15} />
                            Durability status
                          </Button>
                        }
                      />
                    </SettingsSection>

                    <SettingsSection
                      title="Cache & recovery"
                      description="Clear disposable browser data and inspect durable storage."
                    >
                      <SettingsRow
                        title="Clear browser cache"
                        description="Type the confirmation phrase before clearing local browser data."
                        control={
                          <Button
                            variant="danger"
                            size="sm"
                            onClick={async () => {
                              const confirmation = window.prompt(
                                'This clears the disposable browser cache. Type CLEAR BROWSER CACHE to continue.',
                              );
                              if (confirmation === 'CLEAR BROWSER CACHE') {
                                await clearBrowserCache();
                              }
                            }}
                          >
                            <IconTrashX size={15} />
                            Clear browser cache
                          </Button>
                        }
                      >
                        <Callout tone="warning">
                          Clearing the browser cache removes only the disposable local projection;
                          it does not delete a paired companion archive.
                        </Callout>
                      </SettingsRow>
                      <SettingsRow
                        title="Destroy durable archive"
                        description="Requires a paired local companion archive."
                        control={
                          <Button
                            variant="danger"
                            size="sm"
                            disabled
                            title="Requires the local companion archive"
                          >
                            <IconTrashX size={15} />
                            Destroy durable archive
                          </Button>
                        }
                      />
                    </SettingsSection>
                  </div>
                ) : null}

                {activeTab === 'modules' ? (
                  <SettingsSection
                    title="Modules"
                    description="Choose which capture modules run while you browse."
                  >
                    {extensionManager.getExtensions().map((extension) => (
                      <SettingsRow
                        key={extension.name}
                        title={`${t(extension.name.replace('Module', '') as TranslationKey)} ${t('Module')}`}
                        description={
                          extension.type === ExtensionType.TWEET
                            ? 'Captures tweet data while browsing X.'
                            : extension.type === ExtensionType.USER
                              ? 'Captures profile data while browsing X.'
                              : 'Controls this module’s capture and processing behavior.'
                        }
                        control={
                          <Switch
                            checked={extension.enabled}
                            onChange={(enabled) => {
                              if (enabled) {
                                extensionManager.enable(extension.name);
                              } else {
                                extensionManager.disable(extension.name);
                              }
                            }}
                            ariaLabel={`${t(extension.name.replace('Module', '') as TranslationKey)} ${t('Module')}`}
                          />
                        }
                      />
                    ))}
                  </SettingsSection>
                ) : null}
              </div>
            </main>
          </div>
        </div>
      </Modal>
      <Modal
        title="Bundle Export"
        show={showBundleExport}
        onClose={toggleBundleExport}
        class="w-[min(94vw,560px)] max-w-none"
        footer={
          <>
            <Button variant="outline" onClick={toggleBundleExport}>
              Cancel
            </Button>
            <Button variant="primary" disabled={bundleBusy.value} onClick={onBundleExport}>
              {bundleBusy.value ? (
                <span class="sm-spinner sm-spinner-xs" aria-hidden="true" />
              ) : null}
              Export Bundle ZIP
            </Button>
          </>
        }
      >
        <div class="space-y-3">
          <Callout tone="info">
            Create one ZIP with a database snapshot and per-module JSON exports.
          </Callout>
          <section class="sm-card space-y-1">
            <SectionLabel class="mb-2">Bundle contents</SectionLabel>
            <label class="flex min-h-10 items-center justify-between gap-4 border-b border-sm-border py-2">
              <span class="text-ui-sm text-sm-fg">Include DB snapshot</span>
              <input
                type="checkbox"
                class="sm-checkbox"
                checked={bundleIncludeDb.value}
                onChange={(e) => {
                  bundleIncludeDb.value = (e.target as HTMLInputElement)?.checked;
                }}
              />
            </label>
            <label class="flex min-h-10 items-center justify-between gap-4 py-2">
              <span class="text-ui-sm text-sm-fg">Include module exports</span>
              <input
                type="checkbox"
                class="sm-checkbox"
                checked={bundleIncludeModules.value}
                onChange={(e) => {
                  bundleIncludeModules.value = (e.target as HTMLInputElement)?.checked;
                }}
              />
            </label>
          </section>

          <section class="sm-card space-y-3">
            <SectionLabel>Export status</SectionLabel>
            <Callout
              tone={
                bundleStatus.value.startsWith('Bundle export failed')
                  ? 'danger'
                  : bundleResult.value
                    ? 'success'
                    : 'neutral'
              }
            >
              {bundleStatus.value || 'Ready to create a bundle ZIP.'}
            </Callout>
            {bundleProgress.value.total > 0 ? (
              <div class="space-y-1">
                <progress
                  class="sm-progress"
                  value={bundleProgress.value.current}
                  max={bundleProgress.value.total}
                />
                <div class="flex justify-between font-sm-mono text-mono-xs tabular-nums text-sm-fg-secondary">
                  <span>Files processed</span>
                  <span>
                    {bundleProgress.value.current}/{bundleProgress.value.total}
                  </span>
                </div>
              </div>
            ) : null}
            {bundleResult.value ? (
              <div class="sm-kv">
                <span>Modules exported</span>
                <span>{bundleResult.value.modules}</span>
                <span>Files included</span>
                <span>{bundleResult.value.files}</span>
                <span>Empty modules skipped</span>
                <span>{bundleResult.value.skipped}</span>
              </div>
            ) : null}
            {bundleLastFilename.value ? (
              <p class="m-0 break-all font-sm-mono text-mono-xs text-sm-fg-secondary">
                Last ZIP: <code>{bundleLastFilename.value}</code>
              </p>
            ) : null}
            {bundleLastDownloadUrl.value ? (
              <a
                class="sm-link text-ui-sm"
                href={bundleLastDownloadUrl.value}
                download={bundleLastFilename.value}
              >
                Download again
              </a>
            ) : null}
          </section>
        </div>
      </Modal>
      <Modal
        title="Bundle Library"
        show={showBundleLibrary}
        onClose={toggleBundleLibrary}
        class="w-[min(94vw,900px)] max-w-none max-h-[88vh]"
        footer={
          <Button variant="secondary" onClick={toggleBundleLibrary}>
            Close
          </Button>
        }
      >
        <div class="space-y-3">
          <Callout tone="info">
            Import canonical TWE bundle ZIPs into isolated local bundle tables. Imported bundles do
            not mutate live captures or your X account.
          </Callout>

          <section class="sm-card space-y-2">
            <SectionLabel>Import bundle</SectionLabel>
            <Field
              label="Bundle ZIP or legacy JSON/JSONL"
              hint="Imported records stay separate from live captures."
            >
              <input
                type="file"
                accept=".zip,.json,.jsonl,application/zip,application/json,application/x-ndjson"
                class="sm-file"
                disabled={bundleLibraryBusy.value}
                onChange={(event) => {
                  const input = event.target as HTMLInputElement;
                  void onBundleImportFile(input.files?.[0]);
                  input.value = '';
                }}
              />
            </Field>
            {bundleLibraryStatus.value ? (
              <Callout
                tone={bundleLibraryStatus.value.startsWith('Import failed:') ? 'danger' : 'info'}
              >
                {bundleLibraryBusy.value ? 'Importing… ' : ''}
                {bundleLibraryStatus.value}
              </Callout>
            ) : null}
          </section>

          <section class="sm-card space-y-2">
            <div class="flex items-center justify-between gap-3">
              <SectionLabel>Imported bundles</SectionLabel>
              <Button variant="outline" size="sm" onClick={() => void refreshImportedBundles()}>
                Refresh
              </Button>
            </div>
            {importedBundles.value.length ? (
              <div class="sm-table-wrap">
                <table class="sm-table min-w-[720px]">
                  <thead>
                    <tr>
                      <th>Title</th>
                      <th>Status</th>
                      <th>Records</th>
                      <th>Imported</th>
                      <th aria-label="Actions" />
                    </tr>
                  </thead>
                  <tbody>
                    {importedBundles.value.map((bundle) => (
                      <tr key={bundle.id}>
                        <td>
                          <div class="font-medium text-sm-fg">{bundle.title}</div>
                          <div class="mt-0.5 break-all font-sm-mono text-mono-xs text-sm-fg-muted">
                            {bundle.id}
                          </div>
                        </td>
                        <td>
                          <span class="sm-pill" data-tone="neutral">
                            {bundle.status}
                          </span>
                        </td>
                        <td class="font-sm-mono text-mono-xs tabular-nums">{bundle.recordCount}</td>
                        <td class="font-sm-mono text-mono-xs text-sm-fg-secondary">
                          {new Date(bundle.importedAt).toLocaleString()}
                        </td>
                        <td>
                          <div class="flex items-center gap-1.5">
                            <Button
                              variant="outline"
                              size="xs"
                              onClick={async () => {
                                selectedBundleId.value = bundle.id;
                                bundleSearchQuery.value = '';
                                bundleKindFilter.value = 'all';
                                await loadSelectedBundleSnapshots();
                              }}
                            >
                              View
                            </Button>
                            <Button
                              variant="danger"
                              size="xs"
                              onClick={async () => {
                                if (!confirm(`Delete imported bundle "${bundle.title}"?`)) return;
                                await db.bundleDelete(bundle.id);
                                if (selectedBundleId.value === bundle.id) {
                                  selectedBundleId.value = '';
                                  importedBundleSnapshots.value = [];
                                }
                                await refreshImportedBundles();
                              }}
                            >
                              Delete
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Callout tone="neutral">No imported bundles yet.</Callout>
            )}
          </section>

          {selectedBundleId.value ? (
            <section class="sm-card space-y-3">
              <div class="flex flex-wrap items-start justify-between gap-3">
                <div class="min-w-0">
                  <SectionLabel>Bundle viewer</SectionLabel>
                  <p class="m-0 mt-1 break-all font-sm-mono text-mono-xs text-sm-fg-muted">
                    {selectedBundleId.value}
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    selectedBundleId.value = '';
                    importedBundleSnapshots.value = [];
                  }}
                >
                  Close Viewer
                </Button>
              </div>

              <div class="sm-input-group">
                <span class="shrink-0 text-ui-xs text-sm-fg-muted">Search</span>
                <input
                  aria-label="Search imported snapshots"
                  value={bundleSearchQuery.value}
                  onInput={(event) => {
                    bundleSearchQuery.value = (event.target as HTMLInputElement).value;
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      void loadSelectedBundleSnapshots();
                    }
                  }}
                />
                <Button size="sm" onClick={() => void loadSelectedBundleSnapshots()}>
                  Run
                </Button>
              </div>

              <div class="flex flex-wrap items-center justify-between gap-3">
                <div class="flex items-center gap-3">
                  <select
                    aria-label="Filter snapshot kind"
                    class="sm-select sm-input-sm w-36"
                    value={bundleKindFilter.value}
                    onChange={(event) => {
                      bundleKindFilter.value = (event.target as HTMLSelectElement).value as
                        | 'all'
                        | 'tweet'
                        | 'user'
                        | 'unknown';
                      void loadSelectedBundleSnapshots();
                    }}
                  >
                    <option value="all">all kinds</option>
                    <option value="tweet">tweets</option>
                    <option value="user">users</option>
                    <option value="unknown">unknown</option>
                  </select>
                  <span class="font-sm-mono text-mono-xs tabular-nums text-sm-fg-secondary">
                    Showing {importedBundleSnapshots.value.length} snapshots
                  </span>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!importedBundleSnapshots.value.length}
                  onClick={() => void exportLoadedImportedSnapshots()}
                >
                  Export Loaded Subset
                </Button>
              </div>

              {importedBundleSnapshots.value.length ? (
                <div class="space-y-2">
                  {importedBundleSnapshots.value.map((snapshot) => (
                    <details class="sm-inset p-3" key={snapshot.id}>
                      <summary class="flex cursor-pointer flex-wrap items-center gap-2 text-ui-sm">
                        <span class="sm-pill" data-tone="neutral">
                          {snapshot.kind}
                        </span>
                        <span class="font-sm-mono text-mono-xs">
                          {snapshot.source_id || snapshot.id}
                        </span>
                        <span class="text-ui-xs text-sm-fg-muted">
                          {snapshot.observed_at
                            ? new Date(snapshot.observed_at).toLocaleString()
                            : ''}
                        </span>
                      </summary>
                      <div class="mt-3 rounded-sm-control border border-sm-border bg-sm-surface p-3">
                        <p class="m-0 whitespace-pre-wrap text-ui-sm leading-relaxed text-sm-fg-secondary">
                          {extractSnapshotText(snapshot) || '(no text preview)'}
                        </p>
                        {extractSnapshotMediaUrls(snapshot).length ? (
                          <div class="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
                            {extractSnapshotMediaUrls(snapshot).map((url) => (
                              <a
                                key={url}
                                href={url}
                                target="_blank"
                                rel="noopener noreferrer"
                                class="overflow-hidden rounded-sm-control border border-sm-border"
                              >
                                {url.includes('.mp4') ? (
                                  <video
                                    src={url}
                                    preload="none"
                                    class="h-20 w-full object-cover"
                                  />
                                ) : (
                                  <img
                                    src={url}
                                    class="h-20 w-full object-cover"
                                    loading="lazy"
                                    decoding="async"
                                  />
                                )}
                              </a>
                            ))}
                          </div>
                        ) : null}
                      </div>
                      <pre class="sm-inset mt-3 max-w-full overflow-x-auto whitespace-pre-wrap break-words p-3 font-sm-mono text-mono-xs leading-relaxed text-sm-fg-secondary">
                        {JSON.stringify(snapshot.data, null, 2)}
                      </pre>
                    </details>
                  ))}
                </div>
              ) : (
                <Callout tone="neutral">No snapshots loaded.</Callout>
              )}
            </section>
          ) : null}
        </div>
      </Modal>
      <Modal
        title="Unified QC Session"
        show={showQcSession}
        onClose={toggleQcSession}
        class="w-[min(94vw,820px)] max-w-none max-h-[88vh]"
        footer={
          <>
            <Button variant="secondary" onClick={toggleQcSession}>
              Close
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                clearDiagnosticBuffers();
                qcStatus.value = t('Diagnostic buffers cleared.');
              }}
            >
              {t('Clear Buffers')}
            </Button>
            <Button variant="primary" disabled={qcBusy.value} onClick={exportQcDiagnostics}>
              {qcBusy.value ? t('Preparing...') : t('Export QC Diagnostics')}
            </Button>
          </>
        }
      >
        <div class="space-y-3">
          <Callout tone="info">
            Use this single session to QC Bundle Library, core release workflows, and Firefox/Chrome
            parity. Run Firefox first, export diagnostics, then repeat the browser parity subset in
            Chrome and export diagnostics again.
          </Callout>
          <div class="grid gap-3 md:grid-cols-2">
            <section class="sm-card">
              <SectionLabel>Preparation</SectionLabel>
              <ol class="mt-2 list-decimal space-y-1 pl-5 text-ui-sm leading-relaxed text-sm-fg-secondary">
                <li>Install the current local userscript in Firefox.</li>
                <li>Open Settings and set Safe mode off, Hook mode both, Repair mode watchdog.</li>
                <li>Enable Diagnostic capture below.</li>
                <li>Browse X normally long enough to confirm counters increment.</li>
                <li>Repeat the parity subset in Chrome after Firefox is complete.</li>
              </ol>
            </section>
            <section class="sm-card">
              <SectionLabel>Bundle Library</SectionLabel>
              <ol class="mt-2 list-decimal space-y-1 pl-5 text-ui-sm leading-relaxed text-sm-fg-secondary">
                <li>Export a filtered result set with Export Data {'->'} Export Bundle ZIP.</li>
                <li>Import that ZIP through Settings {'->'} Bundle Library.</li>
                <li>Search exact text from one imported row.</li>
                <li>Filter by tweets/users, inspect text/media/raw JSON.</li>
                <li>Export Loaded Subset, then import that subset ZIP.</li>
                <li>Import the legacy and malicious fixtures from e2e/fixtures/bundles.</li>
              </ol>
            </section>
            <section class="sm-card">
              <SectionLabel>Core Release Smoke</SectionLabel>
              <ol class="mt-2 list-decimal space-y-1 pl-5 text-ui-sm leading-relaxed text-sm-fg-secondary">
                <li>Bookmarks folder scroll indexes rows and folder metadata.</li>
                <li>Bookmark-from-feed increments and later resolves folder details.</li>
                <li>Search exact snippets and phrases rank correctly enough for QC.</li>
                <li>Table fullscreen and masonry scrolling remain stable.</li>
                <li>Export Data and Export Media complete without browser freeze.</li>
              </ol>
            </section>
            <section class="sm-card">
              <SectionLabel>Chrome Parity</SectionLabel>
              <ol class="mt-2 list-decimal space-y-1 pl-5 text-ui-sm leading-relaxed text-sm-fg-secondary">
                <li>Install in Chrome userscript manager.</li>
                <li>Confirm widget loads on x.com and settings toggles work.</li>
                <li>Confirm hooks/counters increment with Safe mode off.</li>
                <li>Run Bundle ZIP export/import and legacy import.</li>
                <li>Run one media export and one diagnostics export.</li>
                <li>Record any Chrome-only console errors or CSP differences.</li>
              </ol>
            </section>
          </div>

          <section class="sm-card space-y-3">
            <SectionLabel>Diagnostic capture</SectionLabel>
            <SwitchRow
              label={t('Diagnostic capture')}
              description="Collect diagnostic events for the current QC run."
              checked={qcDiagnosticCaptureEnabled.value}
              onChange={(next) => {
                setDiagnosticCaptureEnabled(next);
                qcDiagnosticCaptureEnabled.value = next;
              }}
            />
            <Callout
              tone={
                qcStatus.value.toLowerCase().includes('failed')
                  ? 'danger'
                  : qcStatus.value.toLowerCase().includes('exported')
                    ? 'success'
                    : 'neutral'
              }
            >
              {qcStatus.value || t('QC idle.')}
            </Callout>
            <p class="m-0 text-ui-xs text-sm-fg-secondary">
              Full runbook:{' '}
              <code class="font-sm-mono">docs/release/unified-qc-session-runbook.md</code>
            </p>
          </section>
        </div>
      </Modal>
    </Fragment>
  );
}
