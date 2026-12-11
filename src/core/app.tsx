import { Fragment, JSX } from 'preact';
import { ErrorBoundary } from '@/components/error-boundary';
import { TranslationKey, useTranslation } from '@/i18n';
import { useWorkspaceShellState } from './workspace-shell-state';
import { ControlPanelLauncher } from './control-panel-launcher';
import { ControlPanelShell, StatusRow } from './control-panel-shell';
import { BundleViewerPanel } from '@/components/bundles/bundle-viewer-panel';
import {
  compareWidgetExtensions,
  getWidgetGroupLabel,
  TOOLS_WIDGET_GROUP,
} from './widget-presentation';
import { BrowserRecoveryGate } from '@/components/durability/browser-recovery-gate';
import { browserSafetyState, initializeBrowserSafety } from './durability/browser-safety';
import { useScrollmarkTheme } from './theme';

export function App() {
  useScrollmarkTheme();
  const browserSafety = browserSafetyState.value;
  if (browserSafety.phase === 'recovery_required') {
    return (
      <BrowserRecoveryGate
        snapshot={browserSafety}
        onRetry={async () => {
          const next = await initializeBrowserSafety({ force: true });
          if (next.phase !== 'recovery_required') {
            window.location.reload();
          }
        }}
      />
    );
  }
  return <ArchiveApp />;
}

function ArchiveApp() {
  const { t } = useTranslation();
  const persistence = browserSafetyState.value;

  const {
    extensions,
    showControlPanel,
    hookStats,
    runtimeModes,
    rawCaptureStats,
    toggleControlPanel,
  } = useWorkspaceShellState(t('Open Control Panel'));

  const statusLabel = (value: string | boolean | undefined) => {
    if (typeof value === 'boolean') return value ? t('on') : t('off');
    return t(String(value || 'unknown') as TranslationKey);
  };
  const ageLabel = (seconds: number | null) =>
    seconds === null ? '' : t('{{seconds}}s ago', { seconds });
  const secondsSince = (at: number | undefined) =>
    at ? Math.max(0, Math.floor((Date.now() - at) / 1000)) : null;
  const joinParts = (...parts: string[]) => parts.filter(Boolean).join(' · ');

  const hs = hookStats.value;
  const modes = runtimeModes.value;
  const raw = rawCaptureStats.value;
  const statusRows: StatusRow[] = [
    {
      label: 'Hooks',
      value: hs
        ? `xhr ${hs.xhrMessages.toLocaleString()} · fetch ${hs.fetchMessages.toLocaleString()}`
        : t('unknown'),
    },
  ];
  if (hs?.lastUrl) {
    statusRows.push({
      label: 'Last call',
      value: joinParts(describeHookUrl(hs.lastUrl), ageLabel(secondsSince(hs.lastAt))),
    });
  }
  statusRows.push(
    {
      label: 'Mode',
      value: joinParts(
        `safe ${statusLabel(modes?.safeMode)}`,
        `hook ${statusLabel(modes?.hookMode)}`,
      ),
    },
    { label: 'Repair', value: statusLabel(modes?.repairMode) },
    {
      label: 'Raw',
      value: joinParts(
        `${Number(raw?.total || 0).toLocaleString()} events`,
        `spool ${Number(raw?.spool_count || 0).toLocaleString()}`,
        ageLabel(secondsSince(raw?.last_at)),
      ),
    },
    {
      label: 'Daemon',
      value: joinParts(
        statusLabel(raw?.daemon_online),
        `monitor ${statusLabel(raw?.monitor_role)}`,
      ),
    },
    { label: 'Persistence', value: persistence.persistence?.state || 'unknown' },
    {
      label: 'Continuity',
      value: joinParts(persistence.phase, persistence.reason.replace(/^continuity-/, '')),
    },
  );

  // Rows grouped in rank order (Library, People, …, Tools); Bundle Viewer leads the Tools group.
  const navGroups = new Map<string, JSX.Element[]>();
  for (const ext of extensions.value.slice().sort(compareWidgetExtensions)) {
    const Component = ext.enabled ? ext.render() : null;
    if (!Component) continue;
    const label = getWidgetGroupLabel(ext);
    const rows = navGroups.get(label) ?? [];
    rows.push(
      <ErrorBoundary key={ext.name}>
        <Component extension={ext} />
      </ErrorBoundary>,
    );
    navGroups.set(label, rows);
  }
  const toolRows = navGroups.get(TOOLS_WIDGET_GROUP) ?? [];
  navGroups.delete(TOOLS_WIDGET_GROUP);
  navGroups.set(TOOLS_WIDGET_GROUP, [
    <ErrorBoundary key="bundle-viewer">
      <BundleViewerPanel />
    </ErrorBoundary>,
    ...toolRows,
  ]);

  return (
    <Fragment>
      <ControlPanelLauncher onToggle={toggleControlPanel} />
      <ControlPanelShell
        show={!!showControlPanel.value}
        title="Scrollmark"
        byline="By Kyle McCleary"
        description={t('Browse around to capture more data.')}
        statusRows={statusRows}
        onToggle={toggleControlPanel}
      >
        <ErrorBoundary>
          {Array.from(navGroups, ([label, rows]) => (
            <section key={label} class="sm-cp-group">
              <h3 class="sm-cp-group-label">{label}</h3>
              {rows}
            </section>
          ))}
        </ErrorBoundary>
      </ControlPanelShell>
    </Fragment>
  );
}

/** "Bookmarks" for GraphQL operations, otherwise host + path, shortened. */
function describeHookUrl(url: string): string {
  try {
    const parsed = new URL(url, 'https://x.com');
    const segments = parsed.pathname.split('/').filter(Boolean);
    const graphqlIndex = segments.indexOf('graphql');
    if (graphqlIndex >= 0 && segments.length > graphqlIndex + 1) {
      return segments[segments.length - 1]!;
    }
    const path = `${parsed.hostname}${parsed.pathname}`;
    return path.length > 40 ? `${path.slice(0, 39)}…` : path;
  } catch {
    return url.length > 40 ? `${url.slice(0, 39)}…` : url;
  }
}
