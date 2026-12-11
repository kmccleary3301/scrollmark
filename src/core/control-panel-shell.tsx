import { ComponentChildren, Fragment } from 'preact';
import { IconBrandTwitterFilled, IconX } from '@tabler/icons-preact';

import { ErrorBoundary } from '@/components/error-boundary';
import { cx } from '@/utils/common';
import packageJson from '@/../package.json';

import { Settings } from './settings';

export type StatusRow = { label: string; value: string };

type ControlPanelShellProps = {
  show: boolean;
  title: string;
  byline?: string;
  description: string;
  /** Capture diagnostics as label/value pairs; values wrap under their own column. */
  statusRows: ReadonlyArray<StatusRow>;
  onToggle: () => void;
  children: ComponentChildren;
};

/**
 * Pop-out control panel: header, diagnostics grid, then grouped nav rows.
 * Styles live in `classic-panel.css`.
 */
export function ControlPanelShell({
  show,
  title,
  byline,
  description,
  statusRows,
  onToggle,
  children,
}: ControlPanelShellProps) {
  return (
    <section
      class={cx(
        'sm-cp fixed left-8 top-8 flex flex-col transition-transform duration-500',
        show ? 'translate-x-0 transform-none' : 'translate-x-[-500px]',
      )}
      style={{ maxHeight: 'calc(100vh - 4rem)' }}
    >
      <header class="sm-cp-header">
        <IconBrandTwitterFilled size={16} class="sm-cp-logo" aria-hidden="true" />
        <div class="min-w-0 flex-1">
          <h2 class="sm-cp-title">
            <span>{title}</span>
            <span class="sm-cp-version">v{packageJson.version}</span>
          </h2>
          {byline ? <p class="sm-cp-byline">{byline}</p> : null}
        </div>
        <ErrorBoundary>
          <Settings />
        </ErrorBoundary>
        <button
          type="button"
          onClick={onToggle}
          title="Hide panel"
          aria-label="Hide panel"
          class="sm-classic-icon-btn"
        >
          <IconX size={16} />
        </button>
      </header>
      <div class="sm-cp-status">
        <p class="sm-cp-description">{description}</p>
        <dl class="sm-cp-diagnostics">
          {statusRows.map((row) => (
            <Fragment key={row.label}>
              <dt>{row.label}</dt>
              <dd>{row.value}</dd>
            </Fragment>
          ))}
        </dl>
      </div>
      <main class="sm-cp-nav min-h-0 grow overflow-y-auto overscroll-contain">{children}</main>
    </section>
  );
}
