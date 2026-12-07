import { dashboardCopy } from "../../shared/i18n/dashboardCopy";
import { useI18n } from "../../shared/i18n/i18n";
import type { AppStore } from "../../shared/state/store";
import FeedbackBanner from "../../shared/ui/FeedbackBanner";
import PanelFeedback from "../../shared/ui/PanelFeedback";
import { useDashboardTelemetry } from "../dashboard/useDashboardTelemetry";
import LogsConsole from "./LogsConsole";
import "./logs.css";

interface LogsPanelProps {
  store: AppStore;
  active: boolean;
  onOpenModels: () => void;
  onOpenDefaultSettings: () => void;
  onOpenSessionSettings: (sessionId: string) => void;
}

/**
 * The event log and process terminal on a page of their own, so they can use
 * the full window height. The stream polls only while this view is shown.
 */
export default function LogsPanel({
  store,
  active,
  onOpenModels,
  onOpenDefaultSettings,
  onOpenSessionSettings,
}: LogsPanelProps) {
  const { locale, t } = useI18n();
  const copy = dashboardCopy[locale];
  const telemetry = useDashboardTelemetry({
    active,
    store,
    onOpenModels,
    onOpenDefaultSettings,
    onOpenSessionSettings,
  });

  return (
    <div className="app-page-scroll logs-scroll">
      <div className="logs-page" data-testid="logs-page">
        <h1 className="sr-only">{t("section.logs")}</h1>

        <PanelFeedback>
          {telemetry.pollError ? (
            <FeedbackBanner
              tone="warning"
              title={copy.snapshotErrorTitle}
              onDismiss={telemetry.clearPollError}
              action={{ label: copy.retry, onClick: telemetry.refreshNow }}
            >
              {telemetry.pollError}
            </FeedbackBanner>
          ) : null}

          {telemetry.actionError ? (
            <FeedbackBanner tone="error" onDismiss={telemetry.clearActionError}>
              {telemetry.actionError}
            </FeedbackBanner>
          ) : null}
        </PanelFeedback>

        <LogsConsole
          sessions={telemetry.sessions}
          events={telemetry.displayedEvents}
          terminalLines={telemetry.terminalLines}
          terminalSessionId={telemetry.terminalSessionId}
          consolePaused={telemetry.consolePaused}
          copy={copy.console}
          onSelectTerminalSession={telemetry.selectTerminalSession}
          onTogglePaused={telemetry.toggleConsolePaused}
          onClearEvents={() => void telemetry.clearEvents()}
          onClearTerminal={() => void telemetry.clearTerminal()}
        />
      </div>
    </div>
  );
}
