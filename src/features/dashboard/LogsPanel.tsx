import { dashboardCopy } from "./copy/dashboardCopy";
import { useI18n } from "@/shared/i18n/i18n";
import type { AppStore } from "@/shared/state/store";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import PanelFeedback from "@/shared/components/feedback/PanelFeedback";
import { useDashboardTelemetry } from "./hooks/useDashboardTelemetry";
import LogsConsole from "./components/LogsConsole";
import "./logs.css";

interface LogsPanelProps {
  store: AppStore;
  active: boolean;
}

/**
 * The event log and process terminal on a page of their own, so they can use
 * the full window height. The stream polls only while this view is shown.
 */
export default function LogsPanel({ store, active }: LogsPanelProps) {
  const { locale, t } = useI18n();
  const copy = dashboardCopy[locale];
  const telemetry = useDashboardTelemetry({ active, store });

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
          defaultSessionLabel={copy.sessions.defaultBadge}
          copy={copy.console}
          onSelectTerminalSession={telemetry.selectTerminalSession}
          onClearEvents={() => void telemetry.clearEvents()}
          onClearTerminal={() => void telemetry.clearTerminal()}
        />
      </div>
    </div>
  );
}
