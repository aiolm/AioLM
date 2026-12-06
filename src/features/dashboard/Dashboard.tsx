import { dashboardCopy } from "../../shared/i18n/dashboardCopy";
import { useI18n } from "../../shared/i18n/i18n";
import type { AppStore } from "../../shared/state/store";
import type { ViewId } from "../../shared/types/navigation";
import FeedbackBanner from "../../shared/ui/FeedbackBanner";
import PanelFeedback from "../../shared/ui/PanelFeedback";
import DashboardChartsZone from "./DashboardChartsZone";
import DashboardConsoleZone from "./DashboardConsoleZone";
import DashboardKpiStrip from "./DashboardKpiStrip";
import DashboardSessionsZone from "./DashboardSessionsZone";
import { useDashboardTelemetry } from "./useDashboardTelemetry";
import "./Dashboard.css";

interface DashboardProps {
  store: AppStore;
  active: boolean;
  onOpenModels: () => void;
  onOpenDefaultSettings: () => void;
  onOpenSessionSettings: (sessionId: string) => void;
  onNavigate: (view: ViewId) => void;
}

export default function Dashboard({
  store,
  active,
  onOpenModels,
  onOpenDefaultSettings,
  onOpenSessionSettings,
  onNavigate,
}: DashboardProps) {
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
    <div className="app-page-scroll dashboard-scroll">
      <div className="dashboard-workspace" data-testid="dashboard-workspace">
        <h1 className="sr-only">{t("tab.dashboard")}</h1>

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
            <FeedbackBanner
              tone="error"
              onDismiss={telemetry.clearActionError}
            >
              {telemetry.actionError}
            </FeedbackBanner>
          ) : null}
        </PanelFeedback>

        <DashboardKpiStrip
          snapshot={telemetry.snapshot}
          copy={copy.hardware}
        />

        <div className="dashboard-middle">
          <DashboardSessionsZone
            sessions={telemetry.sessions}
            selectedSession={telemetry.selectedSession}
            selectedSessionId={telemetry.selectedSessionId}
            apiListener={telemetry.snapshot?.api}
            busySessionId={telemetry.busySessionId}
            unloadingAll={telemetry.unloadingAll}
            copy={copy.sessions}
            onSelectSession={telemetry.selectSession}
            onStartSession={(id) => void telemetry.startSession(id)}
            onStopSession={(id) => void telemetry.stopSession(id)}
            onUnloadAll={() => void telemetry.unloadAll()}
            onOpenModels={onOpenModels}
            onOpenSessionSettings={telemetry.openSessionSettings}
            onNavigate={onNavigate}
          />

          <DashboardChartsZone
            snapshot={telemetry.snapshot}
            selectedSession={telemetry.selectedSession}
            copy={copy.throughput}
          />
        </div>

        <DashboardConsoleZone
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
