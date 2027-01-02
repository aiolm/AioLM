import { useI18n } from "@/shared/i18n/i18n";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import PanelFeedback from "@/shared/components/feedback/PanelFeedback";
import { dashboardCopy } from "./copy/dashboardCopy";
import LogPanel from "./components/LogPanel";
import SpeedSection, { type SpeedLoad } from "./components/SpeedSection";
import { useTelemetry } from "./telemetryContext";
import "./dashboard.css";

interface DashboardProps {
  /** The log fills the page and the speeds fold away. */
  logsExpanded: boolean;
  onLogsExpandedChange: (expanded: boolean) => void;
  /** Stands in for the speeds while no model is loaded, under its own title. */
  load: SpeedLoad;
}

/** The monitor: each model's latest speeds over the event log and process output. */
export default function Dashboard({ logsExpanded, onLogsExpandedChange, load }: DashboardProps) {
  const { locale, t } = useI18n();
  const copy = dashboardCopy[locale];
  const telemetry = useTelemetry();

  return (
    <div className="app-page-scroll monitor" data-logs-expanded={logsExpanded ? "" : undefined} data-testid="monitor">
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
          <FeedbackBanner tone="error" onDismiss={telemetry.clearActionError}>{telemetry.actionError}</FeedbackBanner>
        ) : null}
      </PanelFeedback>

      {logsExpanded && <h1 className="sr-only">{t("section.logs")}</h1>}
      {/* Hidden rather than removed: the load form keeps what was chosen in it. */}
      <SpeedSection
        hidden={logsExpanded}
        snapshot={telemetry.snapshot}
        copy={copy.throughput}
        resetting={telemetry.resettingThroughput}
        onReset={() => void telemetry.resetThroughput()}
        load={load}
      />

      <LogPanel
        sessions={telemetry.sessions}
        events={telemetry.displayedEvents}
        terminalLines={telemetry.terminalLines}
        terminalLoading={telemetry.terminalLoading}
        terminalSessionId={telemetry.terminalSessionId}
        copy={copy.console}
        expanded={logsExpanded}
        onToggleExpanded={() => onLogsExpandedChange(!logsExpanded)}
        onSelectTerminalSession={telemetry.selectTerminalSession}
        onClearEvents={() => void telemetry.clearEvents()}
        onClearTerminal={() => void telemetry.clearTerminal()}
      />
    </div>
  );
}
