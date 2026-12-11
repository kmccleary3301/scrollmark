import { ExtensionPanel, Modal } from '@/components/common';
import { useTranslation } from '@/i18n';
import { useToggle } from '@/utils/common';
import { RawRecorderSearchPanel } from '@/modules/runtime-logs/ui';

export function LocalSearchUI() {
  const { t } = useTranslation();
  const [showModal, toggleShowModal] = useToggle();

  return (
    <ExtensionPanel
      title={t('Local Search')}
      description={t('Search indexed tweets with Twitter-style operators')}
      active
      onClick={toggleShowModal}
      indicatorColor="bg-sm-accent"
    >
      <Modal
        class="h-[min(96vh,900px)] w-[min(94vw,1120px)] max-w-none"
        title={t('Local Recorder Search')}
        show={showModal}
        onClose={toggleShowModal}
      >
        <RawRecorderSearchPanel />
      </Modal>
    </ExtensionPanel>
  );
}
