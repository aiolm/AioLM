import type { CSSProperties } from "react";
import type { DashboardSnapshot, ThroughputStats } from "../../shared/api/telemetry";
import type { DashboardCopy } from "../../shared/i18n/dashboardCopy";
import {
  buildModelThroughputRows,
  formatDeltaPercent,
  formatDurationMs,
  formatTokenCount,
  formatTps,
} from "./dashboardFormat";

interface DashboardChartsZoneProps {
  snapshot: DashboardSnapshot | null;
  copy: DashboardCopy["throughput"];
  resetting?: boolean;
  onReset?: () => void;
}

const EMPTY_THROUGHPUT: ThroughputStats = {
  livePpTps: null,
  liveTgTps: null,
  lastPpTps: null,
  lastTgTps: null,
  avgPpTps: null,
  avgTgTps: null,
  lastTtftMs: null,
  avgTtftMs: null,
  completedRequests: 0,
  totalPromptTokens: 0,
  totalDecodeTokens: 0,
};

function positiveRate(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
}

export default function DashboardChartsZone({
  snapshot,
  copy,
  resetting = false,
  onReset,
}: DashboardChartsZoneProps) {
  const overall = snapshot?.throughput ?? EMPTY_THROUGHPUT;
  const sessions = snapshot?.sessions ?? [];
  const totalActiveRequests = sessions.reduce((acc, session) => acc + session.activeRequests, 0);
  const modelRows = buildModelThroughputRows(snapshot);
  const hasRecordedSpeeds =
    overall.completedRequests > 0 ||
    modelRows.some((row) => row.throughput.completedRequests > 0) ||
    (snapshot?.throughputHistory.length ?? 0) > 0;

  const livePp = positiveRate(overall.livePpTps);
  const liveTg = positiveRate(overall.liveTgTps);
  const currentPp = livePp ?? positiveRate(overall.lastPpTps);
  const currentTg = liveTg ?? positiveRate(overall.lastTgTps);
  const ppDelta = livePp !== null ? null : formatDeltaPercent(overall.lastPpTps, overall.avgPpTps);
  const tgDelta = liveTg !== null ? null : formatDeltaPercent(overall.lastTgTps, overall.avgTgTps);
  const overallTtft = positiveRate(overall.lastTtftMs) ?? positiveRate(overall.avgTtftMs);

  const maxAvgPp = modelRows.reduce((max, row) => Math.max(max, positiveRate(row.throughput.avgPpTps) ?? 0), 0);
  const maxAvgTg = modelRows.reduce((max, row) => Math.max(max, positiveRate(row.throughput.avgTgTps) ?? 0), 0);
  const tableVars = {
    "--col-reqs": JSON.stringify(copy.requestsColumn),
    "--col-pp": JSON.stringify(copy.prefillAvgColumn),
    "--col-tg": JSON.stringify(copy.decodeAvgColumn),
  } as CSSProperties;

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
        <div className="dashboard-zone-actions">
          <div className="dashboard-tp-totals app-mono">
            <span>{copy.requestsCount.replace("{count}", String(overall.completedRequests))}</span>
            <span className={totalActiveRequests > 0 ? "is-active" : undefined}>
              {copy.activeRequests.replace("{count}", String(totalActiveRequests))}
            </span>
            <span>{copy.promptTokensTotal.replace("{value}", formatTokenCount(overall.totalPromptTokens))}</span>
            <span>{copy.decodeTokensTotal.replace("{value}", formatTokenCount(overall.totalDecodeTokens))}</span>
          </div>
          {onReset ? (
            <button
              type="button"
              className="app-button app-button--secondary app-button--sm"
              title={copy.resetHint}
              disabled={!hasRecordedSpeeds || resetting}
              onClick={onReset}
            >
              {copy.reset}
            </button>
          ) : null}
        </div>
      </div>

      <div className="dashboard-tp-overall-grid">
        <div className="dashboard-tp-overall-card">
          <div className="dashboard-tp-overall-head">
            <div className="dashboard-tp-left">
              <span className="dashboard-hw-dot dashboard-hw-dot--pp" aria-hidden="true" />
              <h3 className="dashboard-tp-title">{copy.prefillTitle}</h3>
              <span className="dashboard-tp-scope-tag">{copy.overallTag}</span>
            </div>
            {livePp !== null ? (
              <span className="dashboard-tp-live-badge">{copy.liveBadge}</span>
            ) : ppDelta ? (
              <span className={`dashboard-kpi-delta dashboard-kpi-delta--${ppDelta.tone} app-mono`}>
                {ppDelta.text}
              </span>
            ) : null}
          </div>
          <div className="dashboard-tp-overall-value">
            <strong className="dashboard-tp-value app-mono">{formatTps(currentPp)}</strong>
            <span className="dashboard-tp-unit app-mono">tok/s</span>
          </div>
          <div className="dashboard-tp-overall-sub app-mono">
            <span>
              {copy.avgLabel} {formatTps(overall.avgPpTps)} tok/s
            </span>
            {overallTtft !== null ? (
              <span>
                · {copy.ttftLabel} {formatDurationMs(overallTtft)}
              </span>
            ) : null}
          </div>
        </div>

        <div className="dashboard-tp-overall-card">
          <div className="dashboard-tp-overall-head">
            <div className="dashboard-tp-left">
              <span className="dashboard-hw-dot dashboard-hw-dot--tg" aria-hidden="true" />
              <h3 className="dashboard-tp-title">{copy.decodeTitle}</h3>
              <span className="dashboard-tp-scope-tag">{copy.overallTag}</span>
            </div>
            {liveTg !== null ? (
              <span className="dashboard-tp-live-badge">{copy.liveBadge}</span>
            ) : tgDelta ? (
              <span className={`dashboard-kpi-delta dashboard-kpi-delta--${tgDelta.tone} app-mono`}>
                {tgDelta.text}
              </span>
            ) : null}
          </div>
          <div className="dashboard-tp-overall-value">
            <strong className="dashboard-tp-value app-mono">{formatTps(currentTg)}</strong>
            <span className="dashboard-tp-unit app-mono">tok/s</span>
          </div>
          <div className="dashboard-tp-overall-sub app-mono">
            <span>
              {copy.avgLabel} {formatTps(overall.avgTgTps)} tok/s
            </span>
          </div>
        </div>
      </div>

      {modelRows.length === 0 ? (
        <div className="dashboard-tp-empty">{copy.sendRequestEmpty}</div>
      ) : (
        <div
          className="dashboard-model-table-wrap"
          tabIndex={0}
          role="region"
          aria-label={copy.modelTableLabel}
        >
          <table className="dashboard-model-table" style={tableVars}>
            <thead>
              <tr>
                <th scope="col">{copy.modelColumn}</th>
                <th scope="col" className="is-num">
                  {copy.requestsColumn}
                </th>
                <th scope="col" className="is-num">
                  {copy.prefillAvgColumn}
                </th>
                <th scope="col" className="is-num">
                  {copy.decodeAvgColumn}
                </th>
              </tr>
            </thead>
            <tbody>
              {modelRows.map((row) => {
                const avgPp = positiveRate(row.throughput.avgPpTps);
                const avgTg = positiveRate(row.throughput.avgTgTps);
                const ppRatio = avgPp !== null && maxAvgPp > 0 ? (avgPp / maxAvgPp) * 100 : 0;
                const tgRatio = avgTg !== null && maxAvgTg > 0 ? (avgTg / maxAvgTg) * 100 : 0;
                const ppText = avgPp !== null ? `${row.lastPpEstimated ? "~" : ""}${formatTps(avgPp)} tok/s` : "—";
                const tgText = avgTg !== null ? `${formatTps(avgTg)} tok/s` : "—";

                return (
                  <tr key={row.model}>
                    <th scope="row">
                      <div className="dashboard-model-cell" title={row.model}>
                        <span
                          className={`dashboard-model-status-dot${
                            row.inferring ? " is-inferring" : row.loaded ? " is-loaded" : ""
                          }`}
                          aria-hidden="true"
                        />
                        <span className="dashboard-model-row-name">{row.model}</span>
                      </div>
                    </th>
                    <td className="dashboard-model-num app-mono">{row.throughput.completedRequests}</td>
                    <td
                      className="dashboard-model-rate app-mono"
                      title={row.lastPpEstimated && avgPp !== null ? copy.estimatedHint : undefined}
                    >
                      <span className="dashboard-model-rate-value">{ppText}</span>
                      <span className="dashboard-model-bar-track" aria-hidden="true">
                        <span
                          className="dashboard-model-bar-fill dashboard-model-bar-fill--pp"
                          style={{ width: `${ppRatio.toFixed(1)}%` }}
                        />
                      </span>
                    </td>
                    <td className="dashboard-model-rate app-mono">
                      <span className="dashboard-model-rate-value">{tgText}</span>
                      <span className="dashboard-model-bar-track" aria-hidden="true">
                        <span
                          className="dashboard-model-bar-fill dashboard-model-bar-fill--tg"
                          style={{ width: `${tgRatio.toFixed(1)}%` }}
                        />
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
