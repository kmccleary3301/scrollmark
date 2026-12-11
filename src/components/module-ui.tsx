import { ExtensionPanel, Modal } from '@/components/common';
import { TableView } from '@/components/table/table-view';
import { useCaptureCount } from '@/core/database/hooks';
import { Extension, ExtensionType } from '@/core/extensions';
import { getWidgetPresentation } from '@/core/widget-presentation';
import { TranslationKey, useTranslation } from '@/i18n';
import { useToggle } from '@/utils/common';
import { useState } from 'preact/hooks';

export type CommonModuleUIProps = {
  extension: Extension;
};

/**
 * A common UI boilerplate for modules.
 */
export function CommonModuleUI({ extension }: CommonModuleUIProps) {
  const { t } = useTranslation();
  const [showModal, toggleShowModal] = useToggle();
  const [isViewerFullscreen, setIsViewerFullscreen] = useState(false);

  const count = useCaptureCount(extension.name);

  if (extension.type !== ExtensionType.TWEET && extension.type !== ExtensionType.USER) {
    throw new Error('Incorrect use of CommonModuleUI component.');
  }

  const presentation = getWidgetPresentation(extension);
  const titleKey =
    presentation.titleKey ?? (extension.name.replace('Module', '') as TranslationKey);
  const title = t(titleKey);

  return (
    <ExtensionPanel
      title={title}
      description={`${t('Captured:')} ${count}`}
      count={count}
      active={count > 0}
      onClick={toggleShowModal}
      indicatorColor={presentation.indicatorColor}
    >
      <Modal
        class={
          isViewerFullscreen
            ? 'h-screen max-h-screen max-w-none'
            : 'h-[min(88vh,960px)] w-[min(96vw,1240px)] max-w-none'
        }
        flush
        title={title}
        show={showModal}
        fullscreen={isViewerFullscreen}
        onClose={() => {
          setIsViewerFullscreen(false);
          toggleShowModal();
        }}
      >
        <TableView
          title={title}
          extension={extension}
          fullscreen={isViewerFullscreen}
          onFullscreenChange={setIsViewerFullscreen}
        />
      </Modal>
    </ExtensionPanel>
  );
}
