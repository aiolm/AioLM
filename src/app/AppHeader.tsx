import type { ComponentProps, ReactNode, RefObject } from "react";
import type * as api from "../shared/api/index";
import { modelStatusKey } from "../shared/lib/serverLifecycle";
import { normalizeDisplayPath } from "../shared/lib/displayPaths";
import { modelActions } from "../shared/i18n/modelActions";
import { useI18n } from "../shared/i18n/i18n";
import ActivityCenter from "../shared/ui/centers/ActivityCenter";
import DownloadsCenter from "../shared/ui/DownloadsCenter";
import LaunchStatusCenter from "../shared/ui/centers/LaunchStatusCenter";
import ModelIcon from "../shared/ui/ModelIcon";
import RuntimeSelectionLabel from "../shared/ui/RuntimeSelectionLabel";
import StableLabel from "../shared/ui/StableLabel";
import { navigationText } from "./navigation";

interface AppHeaderProps {
  menuButtonRef: RefObject<HTMLButtonElement | null>;
  menuOpen: boolean;
  onOpenMenu: () => void;
  title: string;
  serverState: api.ServerState;
  serverStatusLabels: string[];
  liveModel: string | undefined;
  liveModelName: string;
  runtimeConfig: ComponentProps<typeof RuntimeSelectionLabel>["config"];
  backendLabel: string;
  serverActionLabel: string;
  canControlServer: boolean;
  onOpenModels: () => void;
  onOpenRuntimeSettings: () => void;
  onToggleServer: () => void;
  paletteOpen: boolean;
  paletteTriggerLabel: string;
  paletteShortcut: string;
  onOpenPalette: () => void;
  onConfigureDownloadedModel: (record: { path: string; projector?: boolean }) => void;
  activityHasAttention: boolean;
  activityHasError: boolean;
  activityErrorText: string;
  children: ReactNode;
}

export default function AppHeader({
  menuButtonRef,
  menuOpen,
  onOpenMenu,
  title,
  serverState,
  serverStatusLabels,
  liveModel,
  liveModelName,
  runtimeConfig,
  backendLabel,
  serverActionLabel,
  canControlServer,
  onOpenModels,
  onOpenRuntimeSettings,
  onToggleServer,
  paletteOpen,
  paletteTriggerLabel,
  paletteShortcut,
  onOpenPalette,
  onConfigureDownloadedModel,
  activityHasAttention,
  activityHasError,
  activityErrorText,
  children,
}: AppHeaderProps) {
  const { locale, t } = useI18n();
  const copy = navigationText[locale];
  const modelCopy = modelActions(locale);

  const statusTone =
    serverState === "running"
      ? "success"
      : serverState === "failed" || serverState === "crashed"
        ? "danger"
        : serverState === "starting" || serverState === "stopping"
          ? "warning"
          : "neutral";

  return (
    <header className="aiolm-header">
      <div className="aiolm-heading">
        <button
          ref={menuButtonRef}
          type="button"
          className="app-icon-button aiolm-menu-trigger"
          aria-label={copy.openMenu}
          aria-expanded={menuOpen}
          onClick={onOpenMenu}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            width="16"
            height="16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
          >
            <path d="M4 6h16M4 12h16M4 18h16" />
          </svg>
        </button>
        <span className="aiolm-location">{title}</span>
      </div>

      <div className="aiolm-runtime-context" role="group" aria-label={modelCopy.defaultScope}>
        <LaunchStatusCenter
          statusLabel={t(modelStatusKey(serverState))}
          statusLabels={serverStatusLabels}
          statusTone={statusTone}
          serverStarting={serverState === "starting"}
        />
        <button
          type="button"
          className="app-button app-button--ghost aiolm-context-model"
          aria-label={liveModel ? `${modelCopy.choose}: ${liveModelName}` : modelCopy.choose}
          title={liveModel ? normalizeDisplayPath(liveModel) : modelCopy.choose}
          onClick={onOpenModels}
        >
          {liveModel && <ModelIcon model={liveModel} />}
          <span className="aiolm-context-label">{liveModelName || modelCopy.choose}</span>
          <svg
            aria-hidden="true"
            className="aiolm-context-chevron"
            viewBox="0 0 20 20"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m6 8 4 4 4-4" />
          </svg>
        </button>
        <button
          type="button"
          className="app-button app-button--ghost aiolm-context-runtime"
          aria-label={modelCopy.settings}
          title={liveModel ? backendLabel : modelCopy.settings}
          onClick={onOpenRuntimeSettings}
        >
          <span className="aiolm-context-label">
            <RuntimeSelectionLabel config={runtimeConfig} separator=" · " />
          </span>
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            width="14"
            height="14"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
            <circle cx="16" cy="7" r="2" />
            <circle cx="10" cy="17" r="2" />
          </svg>
        </button>
        <button
          type="button"
          className="app-button app-button--secondary aiolm-context-action"
          disabled={!canControlServer}
          onClick={onToggleServer}
        >
          <StableLabel
            value={serverActionLabel}
            labels={[t("action.start"), t("action.stop"), t("status.working")]}
          />
        </button>
      </div>

      <div className="aiolm-header-end">
        <div className="aiolm-header-utilities">
          <button
            type="button"
            className="app-button app-button--ghost app-button--sm aiolm-palette-trigger"
            aria-haspopup="dialog"
            aria-expanded={paletteOpen}
            title={`${paletteTriggerLabel} (${paletteShortcut})`}
            onClick={onOpenPalette}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              width="15"
              height="15"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M21 21l-4.35-4.35" />
              <circle cx="11" cy="11" r="7" />
            </svg>
            <span className="aiolm-palette-trigger__label">{paletteTriggerLabel}</span>
            <kbd className="aiolm-kbd" aria-hidden="true">{paletteShortcut}</kbd>
          </button>
          <DownloadsCenter onConfigureModel={onConfigureDownloadedModel} />
          <ActivityCenter
            hasActivity={activityHasAttention}
            title={t("ui.taskStripTitle")}
            attentionMessage={t("error.attention")}
            globalError={activityHasError}
            globalAttentionKeys={activityErrorText ? [activityErrorText] : undefined}
          >
            {children}
          </ActivityCenter>
        </div>
      </div>
    </header>
  );
}
