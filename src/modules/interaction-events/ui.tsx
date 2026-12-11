import { ExtensionPanel, Modal } from '@/components/common';
import { Badge, Callout } from '@/components/ui';
import { db } from '@/core/database';
import { useCaptureCount } from '@/core/database/hooks';
import { Extension } from '@/core/extensions';
import { useTranslation } from '@/i18n';
import { Capture } from '@/types';
import { useToggle } from '@/utils/common';
import { useLiveQuery } from '@/utils/observable';

type InteractionEventsPanelProps = {
  extension: Extension;
};

function sortByNewest(rows: Capture[]): Capture[] {
  return rows.slice().sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
}

function formatTimestamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '-';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

function splitDataKey(dataKey: string): { kind: string; target: string; operation: string } {
  const parts = String(dataKey || '').split('|');
  const kind = parts[0] || 'unknown';
  const target = parts.find((part) => part.startsWith('target:'))?.slice('target:'.length) || '-';
  const operation = parts.find((part) => part.startsWith('op:'))?.slice('op:'.length) || '-';
  return { kind, target, operation };
}

export function InteractionEventsPanel({ extension }: InteractionEventsPanelProps) {
  const { t } = useTranslation();
  const [showModal, toggleShowModal] = useToggle();
  const count = useCaptureCount(extension.name);
  const queryResult = useLiveQuery(() => db.extGetCaptures(extension.name), [extension.name]);
  const rows: Capture[] = Array.isArray(queryResult) ? queryResult : [];
  const recent = sortByNewest(rows).slice(0, 150);

  return (
    <ExtensionPanel
      title={t('Interaction Events')}
      description={`${t('Captured:')} ${count}`}
      count={count}
      active={count > 0}
      onClick={toggleShowModal}
      indicatorColor="bg-sm-fg-muted"
    >
      <Modal
        class="max-h-[min(88vh,820px)] w-[min(94vw,1040px)] max-w-none"
        title={t('Interaction Events')}
        actions={<Badge tone="neutral">{recent.length} recent</Badge>}
        show={showModal}
        onClose={toggleShowModal}
      >
        <p class="m-0 mb-3 text-ui-sm text-sm-fg-secondary">
          Captures request-level actions such as likes, bookmarks, follows, and reposts. Showing the
          latest {recent.length} events.
        </p>
        {recent.length ? (
          <div class="sm-table-wrap">
            <table class="sm-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Action</th>
                  <th>Target</th>
                  <th>Operation</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((row) => {
                  const parsed = splitDataKey(row.data_key);
                  return (
                    <tr key={row.id}>
                      <td class="whitespace-nowrap">
                        <time class="font-sm-mono text-mono-xs tabular-nums text-sm-fg-muted">
                          {formatTimestamp(Number(row.created_at || 0))}
                        </time>
                      </td>
                      <td class="font-sm-mono text-mono-xs text-sm-fg">{parsed.kind}</td>
                      <td class="max-w-64 break-all font-sm-mono text-mono-xs text-sm-fg-secondary">
                        {parsed.target}
                      </td>
                      <td class="max-w-64 break-all font-sm-mono text-mono-xs text-sm-fg-secondary">
                        {parsed.operation}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <Callout tone="neutral">
            {queryResult === undefined
              ? 'Loading interaction events…'
              : 'No interaction events have been captured yet.'}
          </Callout>
        )}
      </Modal>
    </ExtensionPanel>
  );
}
