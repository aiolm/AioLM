import { formatModelLabel } from '@/shared/lib/displayPaths';
import ConfirmDialog from '@/shared/components/feedback/ConfirmDialog';
import FolderPath from '@/shared/components/display/FolderPath';
import PageFrame, { usePageFrame } from '@/shared/components/navigation/PageFrame';
import { providerCopy } from '@/shared/i18n/copy/providerCopy';
import HfTokenDialog from './HfTokenDialog';
import { DiscoverToolbar } from './DiscoverToolbar';
import { DiscoverRepoList } from './DiscoverRepoList';
import { DiscoverDetailPane } from './DiscoverDetailPane';
import type { useDiscoverController } from '../hooks/useDiscoverController';

export default function DiscoverView({ controller }: { controller: ReturnType<typeof useDiscoverController> }) {
  const {
    store,
    t,
    locale,
    discarding,
    discardBusy,
    discardPending,
    setDiscarding,
    hfTokenDialogOpen,
    closeHfTokenDialog,
    handleHfTokenSaved,
  } = controller;

  const frame = usePageFrame();

  return (
    <PageFrame frame={frame} className="discover-panel relative flex h-full min-h-0 flex-col" title={providerCopy[locale].discoverTitle}
      actions={<FolderPath label={t("panel.destination")} path={store.cfg?.models_dir} empty={t("panel.loading")} />}>
      <DiscoverToolbar controller={controller} />

      <div className="discover-columns grid min-h-0 flex-1 gap-4">
        <DiscoverRepoList controller={controller} />
        <DiscoverDetailPane controller={controller} />
      </div>

      <ConfirmDialog
        open={discarding !== null}
        title={t("ui.pendingDiscardTitle")}
        description={t("ui.pendingDiscardBody", { file: discarding ? formatModelLabel(discarding.label) : "" })}
        confirmLabel={t("ui.pendingDiscard")}
        cancelLabel={t("common.cancel")}
        busy={discardBusy}
        onConfirm={() => {
          if (discarding) void discardPending(discarding);
        }}
        onCancel={() => {
          if (!discardBusy) setDiscarding(null);
        }}
      />
      <HfTokenDialog
        open={hfTokenDialogOpen}
        onClose={closeHfTokenDialog}
        onSaved={handleHfTokenSaved}
      />
    </PageFrame>
  );
}
