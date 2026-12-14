import { formatModelLabel } from '@/shared/lib/displayPaths';
import ConfirmDialog from '@/shared/components/feedback/ConfirmDialog';
import HfTokenDialog from './HfTokenDialog';
import { DiscoverToolbar } from './DiscoverToolbar';
import { DiscoverRepoList } from './DiscoverRepoList';
import { DiscoverDetailPane } from './DiscoverDetailPane';
import type { useDiscoverController } from '../hooks/useDiscoverController';

export default function DiscoverView({ controller }: { controller: ReturnType<typeof useDiscoverController> }) {
  const {
    t,
    discarding,
    discardBusy,
    discardPending,
    setDiscarding,
    hfTokenDialogOpen,
    closeHfTokenDialog,
    handleHfTokenSaved,
  } = controller;

  return (
    <div className="app-page-scroll discover-panel relative flex h-full min-h-0 flex-col">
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
    </div>
  );
}
