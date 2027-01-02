import type { ReactNode, RefObject } from "react";
import { useTelemetry } from "@/features/dashboard/telemetryContext";
import Icon from "@/shared/components/display/Icon";
import { useI18n } from "@/shared/i18n/i18n";
import { navigationText, primaryEntryOf, type ViewId } from "../../lib/navigation";
import { requestTotals } from "../../lib/statusSessions";
import ActivityCenter from "../centers/ActivityCenter";
import DownloadsCenter from "../downloads/DownloadsCenter";
import { AppBrand, PrimaryNav } from "./AppMenu";

interface AppHeaderProps {
  view: ViewId;
  navigate: (next: ViewId) => void;
  /** The window is too narrow for the menu row and the status panel. */
  compact: boolean;
  menuButtonRef: RefObject<HTMLButtonElement | null>;
  menuOpen: boolean;
  onOpenMenu: () => void;
  statusButtonRef: RefObject<HTMLButtonElement | null>;
  /** The status panel is beside the page, so the header does not offer to open it. */
  statusShown: boolean;
  statusOpen: boolean;
  statusNeedsAttention: boolean;
  onOpenStatus: () => void;
  theme: "light" | "dark";
  onToggleTheme: () => void;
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

/** Whether apps can reach the local API now, and on which port. */
function ApiStatus({ onOpen }: { onOpen: () => void }) {
  const { locale } = useI18n();
  const copy = navigationText[locale];
  const { snapshot, stale } = useTelemetry();
  const api = snapshot?.api;
  // Whether it still answers is unknown once readings stop arriving.
  if (!api || stale) return null;
  return (
    <button type="button" className="app-header__api" onClick={onOpen}>
      {api.running ? <>{copy.apiOn} <span>:{api.port}</span></> : copy.apiOff}
    </button>
  );
}

function StatusButton({ buttonRef, sheet, open, attention, onOpen }: { buttonRef: RefObject<HTMLButtonElement | null>; /** It opens over the page rather than beside it. */ sheet: boolean; open: boolean; attention: boolean; onOpen: () => void }) {
  const { locale } = useI18n();
  const copy = navigationText[locale];
  const telemetry = useTelemetry();
  const problem = attention || telemetry.stale;
  const running = telemetry.stale ? 0 : requestTotals(telemetry.sessions).running;
  const label = problem ? `${copy.openStatus}: ${copy.statusProblem}` : copy.openStatus;
  return (
    <button ref={buttonRef} type="button" className="app-icon-button app-header__icon app-header__status" aria-label={running > 0 ? `${label} (${running})` : label} title={sheet ? label : `${label} (Ctrl/⌘ B)`} aria-haspopup={sheet ? "dialog" : undefined} aria-expanded={open} onClick={onOpen}>
      <Icon name="panel" />
      {(problem || running > 0) && <span className={`app-header__count${problem ? " is-error" : ""}`} aria-hidden="true">{problem ? "!" : running > 9 ? "9+" : running}</span>}
    </button>
  );
}

export default function AppHeader({
  view,
  navigate,
  compact,
  menuButtonRef,
  menuOpen,
  onOpenMenu,
  statusButtonRef,
  statusShown,
  statusOpen,
  statusNeedsAttention,
  onOpenStatus,
  theme,
  onToggleTheme,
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
  const themeLabel = theme === "dark" ? copy.useLight : copy.useDark;

  // Empty parts of the header move the window; the attribute applies only to
  // the element that carries it, so the controls inside stay clickable.
  return (
    <header className="app-header" data-tauri-drag-region>
      {compact && (
        <button ref={menuButtonRef} type="button" className="app-icon-button app-header__icon" aria-label={copy.openMenu} title={copy.openMenu} aria-haspopup="dialog" aria-expanded={menuOpen} onClick={onOpenMenu}>
          <Icon name="menu" />
        </button>
      )}
      <AppBrand />
      {compact
        ? <span className="app-header__location">{copy[primaryEntryOf(view).id]}</span>
        : <PrimaryNav view={view} navigate={navigate} className="app-header__nav" />}
      <div className="app-header__end">
        <ApiStatus onOpen={() => navigate("api")} />
        {!statusShown && <StatusButton buttonRef={statusButtonRef} sheet={compact} open={statusOpen} attention={statusNeedsAttention} onOpen={onOpenStatus} />}
        <button type="button" className="app-icon-button app-header__icon app-header__search" aria-label={paletteTriggerLabel} title={`${paletteTriggerLabel} (${paletteShortcut})`} aria-haspopup="dialog" aria-expanded={paletteOpen} onClick={onOpenPalette}>
          <Icon name="search" />
        </button>
        <DownloadsCenter onConfigureModel={onConfigureDownloadedModel} />
        <ActivityCenter
          hasActivity={activityHasAttention}
          attentionMessage={t("error.attention")}
          globalError={activityHasError}
          globalAttentionKeys={activityErrorText ? [activityErrorText] : undefined}
        >
          {children}
        </ActivityCenter>
        <button type="button" className="app-icon-button app-header__icon app-header__theme" aria-label={themeLabel} title={themeLabel} onClick={onToggleTheme}>
          <Icon name={theme === "dark" ? "sun" : "moon"} />
        </button>
      </div>
    </header>
  );
}
