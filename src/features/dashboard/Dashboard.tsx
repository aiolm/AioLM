import { dashboardCopy } from "./copy/dashboardCopy";
import { useI18n } from "@/shared/i18n/i18n";
import type { AppStore } from "@/shared/state/store";
import type { ViewId } from "@/shared/types/navigation";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import PanelFeedback from "@/shared/components/feedback/PanelFeedback";
import DashboardChartsZone from "./components/DashboardChartsZone";
import DashboardKpiStrip from "./components/DashboardKpiStrip";
import DashboardSessionsZone from "./components/DashboardSessionsZone";
import LogsPreview from "./components/LogsPreview";
import { useDashboardTelemetry } from "./hooks/useDashboardTelemetry";
import "./dashboard.css";

interface DashboardProps {
  store: AppStore;
  active: boolean;
  onOpenModels: () => void;
  onNavigate: (view: ViewId) => void;
}

export default function Dashboard({
  store,
  active,
  onOpenModels,
  onNavigate,
}: DashboardProps) {
  const { locale, t } = useI18n();
  const copy = dashboardCopy[locale];

  const telemetry = useDashboardTelemetry({ active, store });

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
            activeRequests={telemetry.snapshot?.activeRequests ?? []}
            selectedSession={telemetry.selectedSession}
            selectedSessionId={telemetry.selectedSessionId}
            apiListener={telemetry.snapshot?.api}
            busySessionId={telemetry.busySessionId}
            unloadingAll={telemetry.unloadingAll}
            copy={copy.sessions}
            onSelectSession={telemetry.selectSession}
            onStopSession={(id) => void telemetry.stopSession(id)}
            onUnloadAll={() => void telemetry.unloadAll()}
            onOpenModels={onOpenModels}
            onNavigate={onNavigate}
          />

          <DashboardChartsZone
            snapshot={telemetry.snapshot}
            copy={copy.throughput}
            resetting={telemetry.resettingThroughput}
            onReset={() => void telemetry.resetThroughput()}
          />
        </div>

        <LogsPreview
          events={telemetry.displayedEvents}
          terminalLines={telemetry.terminalLines}
          terminalSessionId={telemetry.terminalSessionId}
          sessions={telemetry.sessions}
          copy={copy.console}
          onOpenLogs={() => onNavigate("logs")}
          onClear={() => {
            void telemetry.clearEvents();
            void telemetry.clearTerminal();
          }}
        />
      </div>
    </div>
  );
}
