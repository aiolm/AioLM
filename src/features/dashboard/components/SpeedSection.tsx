import type { DashboardSnapshot } from "@/shared/api/telemetry";
import type { ReactNode } from "react";
import ModelTile from "@/shared/components/model/ModelTile";
import type { DashboardCopy } from "../copy/dashboardCopy";
import { buildModelThroughputRows, formatSeconds, formatTokenCount, formatTps, type ModelThroughputRow } from "../lib/dashboardFormat";

/** What the page offers in place of speeds while no model is loaded. */
export interface SpeedLoad { title: string; note: string; actions: ReactNode; form: ReactNode }

interface SpeedSectionProps {
  hidden?: boolean;
  snapshot: DashboardSnapshot | null;
  copy: DashboardCopy["throughput"];
  resetting: boolean;
  onReset: () => void;
  load: SpeedLoad;
}

interface Reading { label: string; value: string; average: string; hint?: string }

function readings({ throughput, lastPpEstimated }: ModelThroughputRow, copy: DashboardCopy["throughput"]): Reading[] {
  const average = (value: string) => value === "—" ? "" : copy.average.replace("{value}", value);
  const seconds = (ms: number | null | undefined) => {
    const value = formatSeconds(ms);
    return value === null ? "—" : copy.seconds.replace("{value}", value);
  };
  const prefill = formatTps(throughput.lastPpTps);
  const estimated = lastPpEstimated === true && prefill !== "—";
  return [
    { label: copy.decodeTitle, value: formatTps(throughput.lastTgTps), average: average(formatTps(throughput.avgTgTps)) },
    {
      label: copy.prefillTitle,
      value: estimated ? `~${prefill}` : prefill,
      average: average(formatTps(throughput.avgPpTps)),
      ...(estimated ? { hint: copy.estimatedHint } : {}),
    },
    { label: copy.ttftTitle, value: seconds(throughput.lastTtftMs), average: average(seconds(throughput.avgTtftMs)) },
  ];
}

/** Each model's latest speeds beside its averages; figures change only when a request ends. */
export default function SpeedSection({ hidden = false, snapshot, copy, resetting, onReset, load }: SpeedSectionProps) {
  const overall = snapshot?.throughput;
  const rows = buildModelThroughputRows(snapshot);
  const recorded = (overall?.completedRequests ?? 0) > 0
    || rows.some((row) => row.throughput.completedRequests > 0)
    || (snapshot?.throughputHistory.length ?? 0) > 0;
  const totals = recorded && overall ? [
    copy.requestsCount.replace("{count}", String(overall.completedRequests)),
    copy.promptTokensTotal.replace("{value}", formatTokenCount(overall.totalPromptTokens)),
    copy.decodeTokensTotal.replace("{value}", formatTokenCount(overall.totalDecodeTokens)),
  ].join(", ") : "";

  return (
    <section hidden={hidden} className="speed-section" aria-labelledby="monitor-speed-title" data-testid="speed-section">
      <header className="app-page-header">
        <h1 id="monitor-speed-title" className="app-page-title">{rows.length > 0 ? copy.sectionTitle : load.title}</h1>
        <span className="app-page-note">{rows.length > 0 ? copy.basis : load.note}</span>
        {(recorded || rows.length === 0) && (
          <div className="app-page-actions">
            {recorded && <>
              <span className="speed-section__totals">{totals}</span>
              <button type="button" className="app-button app-button--ghost app-button--sm" data-icon="reset" title={copy.resetHint} disabled={resetting} onClick={onReset}>
                {copy.reset}
              </button>
            </>}
            {rows.length === 0 && load.actions}
          </div>
        )}
      </header>
      {rows.length === 0 ? load.form : (
        <ul className="speed-list">
          {rows.map((row) => (
            <li key={row.model} className="speed-row">
              <div className="speed-row__model" title={row.model}>
                <ModelTile model={row.model} />
                <span className="speed-row__identity">
                  <strong>{row.model}</strong>
                  {/* With one model the total above already says this. */}
                  {rows.length > 1 && row.throughput.completedRequests > 0 && <span className="speed-row__requests">{copy.requestsCount.replace("{count}", String(row.throughput.completedRequests))}</span>}
                </span>
              </div>
              <dl className="speed-row__readings">
                {readings(row, copy).map((item) => (
                  <div key={item.label} title={item.hint}>
                    <dt>{item.label}</dt>
                    <dd><span className="speed-row__value">{item.value}</span>{" "}<span className="speed-row__average">{item.average}</span></dd>
                  </div>
                ))}
              </dl>
            </li>
          ))}
        </ul>
      )}
      {rows.length > 0 && !recorded && !rows.some((row) => row.inferring) && <p className="speed-section__waiting">{copy.waitingDescription}</p>}
    </section>
  );
}
