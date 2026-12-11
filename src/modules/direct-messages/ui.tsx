import { ColumnDef } from '@tanstack/table-core';

import { ExtensionPanel, Modal } from '@/components/common';
import { Badge } from '@/components/ui';
import { BaseTableView } from '@/components/table/base';
import { useTranslation } from '@/i18n';
import { useToggle } from '@/utils/common';

import { messagesSignal } from './api';
import { columns } from './columns';
import { Message } from './types';

export function DirectMessagesUI() {
  const { t } = useTranslation();
  const [showModal, toggleShowModal] = useToggle();

  const title = t('Direct Messages');
  const count = messagesSignal.value.length;

  return (
    <ExtensionPanel
      title={title}
      description={`${t('Captured:')} ${count}`}
      count={count}
      active={count > 0}
      onClick={toggleShowModal}
      indicatorColor="bg-sm-accent"
    >
      <Modal
        class="h-[min(90vh,900px)] w-[min(99vw,1480px)] max-w-none overflow-hidden"
        title={title}
        actions={<Badge tone="neutral">{count}</Badge>}
        show={showModal}
        onClose={toggleShowModal}
        flush
      >
        <BaseTableView<Message>
          title={title}
          records={messagesSignal.value}
          columns={columns as ColumnDef<Message>[]}
          clear={() => (messagesSignal.value = [])}
        />
      </Modal>
    </ExtensionPanel>
  );
}
