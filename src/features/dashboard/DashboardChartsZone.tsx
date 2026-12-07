import type {
  DashboardSnapshot,
  SessionTelemetry,
  ThroughputStats,
} from "../../shared/api/telemetry";
import type { DashboardCopy } from "../../shared/i18n/dashboardCopy";
import DashboardLineChart from "./DashboardLineChart";
import {
  CHART_WINDOW_MS,
  chartWindow,
  formatDeltaPercent,
  formatTps,
  formatTpsTick,
} from "./dashboardFormat";

interface DashboardChartsZoneProps {
  snapshot: DashboardSnapshot | null;
  selectedSession: SessionTelemetry | undefined;
  copy: DashboardCopy["throughput"];
}

const EMPTY_THROUGHPUT: ThroughputStats = {
  livePpTps: null,
  liveTgTps: null,
  lastPpTps: null,
  lastTgTps: null,
  avgPpTps: null,
  avgTgTps: null,
  completedRequests: 0,
  totalPromptTokens: 0,
  totalDecodeTokens: 0,
};

function niceThroughputCeiling(values: (number | null)[], avg: number | null | undefined): number {
  let peak = avg ?? 0;
  for (const val of values) {
    if (val !== null && Number.isFinite(val) && val > peak) peak = val;
  }
  if (peak <= 0) return 100;
  const padded = peak * 1.2;
  const magnitude = 10 ** Math.floor(Math.log10(padded));
  const step = magnitude >= 100 ? magnitude / 2 : Math.max(10, magnitude);
  return Math.ceil(padded / step) * step;
}

export default function DashboardChartsZone({
  snapshot,
  selectedSession,
  copy,
}: DashboardChartsZoneProps) {
  const overall = snapshot?.throughput ?? EMPTY_THROUGHPUT;
  const sessions = snapshot?.sessions ?? [];
  const totalActiveRequests = sessions.reduce((acc, session) => acc + session.activeRequests, 0);

  const overallPp = overall.livePpTps ?? overall.lastPpTps;
  const overallTg = overall.liveTgTps ?? overall.lastTgTps;
  const ppDelta = formatDeltaPercent(overall.livePpTps, overall.avgPpTps);
  const tgDelta = formatDeltaPercent(overall.liveTgTps, overall.avgTgTps);

  const showSelectedBreakdown = sessions.length > 1 && selectedSession !== undefined;
  const selectedPp = selectedSession
    ? (selectedSession.throughput.livePpTps ?? selectedSession.throughput.lastPpTps)
    : null;
  const selectedTg = selectedSession
    ? (selectedSession.throughput.liveTgTps ?? selectedSession.throughput.lastTgTps)
    : null;

  const windowed = chartWindow(snapshot?.throughputHistory ?? [], snapshot?.timestampMs);
  const ppSeries = windowed.points.map((point) => point.ppTps ?? null);
  const tgSeries = windowed.points.map((point) => point.tgTps ?? null);
  const ppMax = niceThroughputCeiling(ppSeries, overall.avgPpTps);
  const tgMax = niceThroughputCeiling(tgSeries, overall.avgTgTps);

  const windowSeconds = Math.round(CHART_WINDOW_MS / 1000);
  const startLabel = copy.windowStartSeconds.replace("{seconds}", String(windowSeconds));
  const midLabel = copy.windowMidSeconds.replace("{seconds}", String(windowSeconds / 2));

  return (
    <section
      aria-label={copy.sectionTitle}
      className="dashboard-zone dashboard-throughput-zone"
      data-testid="dashboard-throughput-zone"
    >
      <div className="dashboard-zone-header">
        <div className="dashboard-zone-header-left">
          <h2 className="dashboard-zone-title">{copy.sectionTitle}</h2>
        </div>
        <div className="dashboard-throughput-totals app-mono">
          <span>
            {copy.allLabel} {copy.requestsCount.replace("{count}", String(overall.completedRequests))}
          </span>
          <span>
            {copy.activeRequests.replace("{count}", String(totalActiveRequests))}
          </span>
        </div>
      </div>

      <div className="dashboard-throughput-stack">
        <div className="dashboard-throughput-panel">
          <div className="dashboard-tp-headline">
            <div className="dashboard-tp-left">
              <span className="dashboard-hw-dot dashboard-hw-dot--pp" aria-hidden="true" />
              <h3 className="dashboard-tp-title">{copy.prefillTitle}</h3>
              <strong className="dashboard-tp-value app-mono">{formatTps(overallPp)}</strong>
              <span className="dashboard-tp-unit app-mono">tok/s</span>
              {ppDelta ? (
                <span className={`dashboard-kpi-delta dashboard-kpi-delta--${ppDelta.tone} app-mono`}>
                  {ppDelta.text}
                </span>
              ) : null}
            </div>
            <div className="dashboard-tp-right app-mono">
              {showSelectedBreakdown ? (
                <span className="dashboard-tp-selected-pill">
                  {copy.selectedLabel} {formatTps(selectedPp)}
                </span>
              ) : null}
              <span>
                {copy.avgLabel} {formatTps(overall.avgPpTps)} tok/s
              </span>
            </div>
          </div>

          <DashboardLineChart
            title={copy.prefillTitle}
            series={[
              {
                id: "pp",
                label: copy.liveLegend,
                color: "var(--dash-pp)",
                values: ppSeries,
                fill: true,
              },
            ]}
            xFractions={windowed.xFractions}
            yMax={ppMax}
            yMaxLabel={formatTpsTick(ppMax)}
            yMidLabel={formatTpsTick(ppMax / 2)}
            yMinLabel="0"
            averageLine={
              overall.avgPpTps
                ? {
                    value: overall.avgPpTps,
                    color: "var(--ui-muted)",
                    label: copy.avgLegend,
                  }
                : undefined
            }
            xStartLabel={startLabel}
            xMidLabel={midLabel}
            xEndLabel={copy.nowLabel}
            emptyText={copy.sendRequestEmpty}
            hideHeader
          />
        </div>

        <div className="dashboard-throughput-panel">
          <div className="dashboard-tp-headline">
            <div className="dashboard-tp-left">
              <span className="dashboard-hw-dot dashboard-hw-dot--tg" aria-hidden="true" />
              <h3 className="dashboard-tp-title">{copy.decodeTitle}</h3>
              <strong className="dashboard-tp-value app-mono">{formatTps(overallTg)}</strong>
              <span className="dashboard-tp-unit app-mono">tok/s</span>
              {tgDelta ? (
                <span className={`dashboard-kpi-delta dashboard-kpi-delta--${tgDelta.tone} app-mono`}>
                  {tgDelta.text}
                </span>
              ) : null}
            </div>
            <div className="dashboard-tp-right app-mono">
              {showSelectedBreakdown ? (
                <span className="dashboard-tp-selected-pill">
                  {copy.selectedLabel} {formatTps(selectedTg)}
                </span>
              ) : null}
              <span>
                {copy.avgLabel} {formatTps(overall.avgTgTps)} tok/s
              </span>
            </div>
          </div>

          <DashboardLineChart
            title={copy.decodeTitle}
            series={[
              {
                id: "tg",
                label: copy.liveLegend,
                color: "var(--dash-tg)",
                values: tgSeries,
                fill: true,
              },
            ]}
            xFractions={windowed.xFractions}
            yMax={tgMax}
            yMaxLabel={formatTpsTick(tgMax)}
            yMidLabel={formatTpsTick(tgMax / 2)}
            yMinLabel="0"
            averageLine={
              overall.avgTgTps
                ? {
                    value: overall.avgTgTps,
                    color: "var(--ui-muted)",
                    label: copy.avgLegend,
                  }
                : undefined
            }
            xStartLabel={startLabel}
            xMidLabel={midLabel}
            xEndLabel={copy.nowLabel}
            emptyText={copy.sendRequestEmpty}
            hideHeader
          />
        </div>
      </div>
    </section>
  );
}
