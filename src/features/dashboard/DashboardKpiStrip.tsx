import { useId, useState } from "react";
import type { DashboardSnapshot } from "../../shared/api/telemetry";
import type { DashboardCopy } from "../../shared/i18n/dashboardCopy";
import { CustomSelect } from "../../shared/ui/CustomSelect";
import DashboardLineChart from "./DashboardLineChart";
import {
  formatGibPair,
  formatGibWithUnit,
  formatPercent,
  gpuHistorySeries,
  resolveGpuIndex,
  sumSessionRss,
} from "./dashboardFormat";

interface DashboardKpiStripProps {
  snapshot: DashboardSnapshot | null;
  copy: DashboardCopy["hardware"];
}

export default function DashboardKpiStrip({
  snapshot,
  copy,
}: DashboardKpiStripProps) {
  const gpuSelectId = useId();
  // `null` follows the active GPU; a pick sticks while that GPU is reported.
  const [chosenGpuIndex, setChosenGpuIndex] = useState<number | null>(null);
  const system = snapshot?.system;
  const gpus = system?.gpus ?? [];
  const gpuIndex = resolveGpuIndex(gpus, chosenGpuIndex);
  const primaryGpu = gpus.find((gpu) => gpu.index === gpuIndex);
  const resourceHistory = system?.history ?? [];

  const vramPair = formatGibPair(primaryGpu?.vramUsedBytes, primaryGpu?.vramTotalBytes);
  const ramPair = formatGibPair(system?.ramUsedBytes, system?.ramTotalBytes);
  const totalRss = snapshot ? sumSessionRss(snapshot.sessions) : null;

  const gpuUtilPct = primaryGpu?.utilizationPercent ?? null;
  const cpuPct = system?.cpuPercent ?? null;

  const gpuSeries = gpuHistorySeries(resourceHistory, gpus.length > 1 ? gpuIndex : null);
  const vramPercentSeries = gpuSeries.vramPercent;
  const gpuUtilSeries = gpuSeries.utilization;

  const ramPercentSeries = resourceHistory.map((point) => {
    if (
      point.ramUsedBytes !== null &&
      point.ramUsedBytes !== undefined &&
      point.ramTotalBytes !== null &&
      point.ramTotalBytes !== undefined &&
      point.ramTotalBytes > 0
    ) {
      return Math.min(100, Math.max(0, (point.ramUsedBytes / point.ramTotalBytes) * 100));
    }
    return null;
  });
  const cpuSeries = resourceHistory.map((point) => point.cpuPercent ?? null);

  const firstTs = resourceHistory[0]?.timestampMs;
  const lastTs = resourceHistory[resourceHistory.length - 1]?.timestampMs;
  const windowSec =
    firstTs && lastTs && lastTs > firstTs
      ? Math.max(5, Math.round((lastTs - firstTs) / 1000))
      : 60;
  const xStartLabel = copy.windowStartSeconds.replace("{seconds}", String(windowSec));
  const xMidLabel = copy.windowMidSeconds.replace("{seconds}", String(Math.round(windowSec / 2)));

  // Delta-based rate counters (CPU & GPU compute) need multiple polls to settle.
  const historySettled = resourceHistory.length >= 4;
  const gpuEmptyText = historySettled ? copy.gpuSensorUnavailable : copy.collectingSamples;
  const hostEmptyText = historySettled ? copy.hostSensorUnavailable : copy.collectingSamples;

  const gpuSensorParts: string[] = [];
  if (primaryGpu?.temperatureC !== null && primaryGpu?.temperatureC !== undefined) {
    gpuSensorParts.push(`${Math.round(primaryGpu.temperatureC)}°C`);
  }
  if (primaryGpu?.powerWatts !== null && primaryGpu?.powerWatts !== undefined) {
    gpuSensorParts.push(`${Math.round(primaryGpu.powerWatts)} W`);
  }

  const vramPercentLabel = formatPercent(vramPair.percent, 1);
  const gpuUtilLabel = formatPercent(gpuUtilPct, 0);
  const ramPercentLabel = formatPercent(system?.ramPercent ?? ramPair.percent, 1);
  const cpuPercentLabel = formatPercent(cpuPct, 0);

  return (
    <section
      aria-label={copy.regionLabel}
      className="dashboard-zone dashboard-hardware-grid"
      data-testid="dashboard-hardware-grid"
    >
      <article className="dashboard-hw-card">
        <div className="dashboard-hw-head">
          <div className="dashboard-hw-title-group">
            <span className="dashboard-hw-dot dashboard-hw-dot--vram" aria-hidden="true" />
            <h2 className="dashboard-hw-title">{copy.vramTitle}</h2>
          </div>
          <strong className="dashboard-hw-pct app-mono">{vramPercentLabel}</strong>
        </div>
        <div className="dashboard-hw-detail">
          <span className="dashboard-hw-amount app-mono">
            {vramPair.used} / {vramPair.total} GiB
          </span>
          {gpus.length > 1 && gpuIndex !== null ? (
            <CustomSelect
              id={gpuSelectId}
              size="sm"
              className="dashboard-gpu-select"
              ariaLabel={copy.gpuSelectLabel}
              value={gpuIndex}
              options={gpus.map((gpu) => ({
                value: gpu.index,
                label: copy.gpuOptionLabel
                  .replace("{index}", String(gpu.index))
                  .replace("{name}", gpu.name),
              }))}
              onChange={setChosenGpuIndex}
            />
          ) : primaryGpu?.name ? (
            <span className="dashboard-hw-sub">{primaryGpu.name}</span>
          ) : null}
        </div>
        <div className="dashboard-meter" aria-hidden="true">
          <div
            className="dashboard-meter-fill dashboard-meter-fill--vram"
            style={{ width: `${vramPair.percent ?? 0}%` }}
          />
        </div>
        <DashboardLineChart
          title={copy.vramTitle}
          rightMeta={vramPercentLabel}
          series={[
            {
              id: "vram",
              label: copy.vramTitle,
              color: "var(--dash-vram)",
              values: vramPercentSeries,
              fill: true,
            },
          ]}
          yMax={100}
          yMaxLabel="100%"
          yMinLabel="0%"
          xStartLabel={xStartLabel}
          xMidLabel={xMidLabel}
          xEndLabel={copy.nowLabel}
          emptyText={gpuEmptyText}
          compact
          hideHeader
        />
      </article>

      <article className="dashboard-hw-card">
        <div className="dashboard-hw-head">
          <div className="dashboard-hw-title-group">
            <span className="dashboard-hw-dot dashboard-hw-dot--gpu-load" aria-hidden="true" />
            <h2 className="dashboard-hw-title">{copy.gpuLoadTitle}</h2>
          </div>
          <strong className="dashboard-hw-pct app-mono">{gpuUtilLabel}</strong>
        </div>
        <div className="dashboard-hw-detail">
          <span className="dashboard-hw-amount app-mono">
            {gpuSensorParts.length > 0 ? gpuSensorParts.join(" · ") : copy.engineUtilHint}
          </span>
          {primaryGpu?.vendor ? (
            <span className="dashboard-hw-sub">
              {gpus.length > 1 ? `GPU ${primaryGpu.index} · ` : ""}
              {primaryGpu.vendor.toUpperCase()}
            </span>
          ) : null}
        </div>
        <div className="dashboard-meter" aria-hidden="true">
          <div
            className="dashboard-meter-fill dashboard-meter-fill--gpu-load"
            style={{ width: `${gpuUtilPct ?? 0}%` }}
          />
        </div>
        <DashboardLineChart
          title={copy.gpuLoadTitle}
          rightMeta={gpuUtilLabel}
          series={[
            {
              id: "gpu-load",
              label: copy.gpuLoadTitle,
              color: "var(--dash-gpu-load)",
              values: gpuUtilSeries,
              fill: true,
            },
          ]}
          yMax={100}
          yMaxLabel="100%"
          yMinLabel="0%"
          xStartLabel={xStartLabel}
          xMidLabel={xMidLabel}
          xEndLabel={copy.nowLabel}
          emptyText={gpuEmptyText}
          compact
          hideHeader
        />
      </article>

      <article className="dashboard-hw-card">
        <div className="dashboard-hw-head">
          <div className="dashboard-hw-title-group">
            <span className="dashboard-hw-dot dashboard-hw-dot--ram" aria-hidden="true" />
            <h2 className="dashboard-hw-title">{copy.ramTitle}</h2>
          </div>
          <strong className="dashboard-hw-pct app-mono">{ramPercentLabel}</strong>
        </div>
        <div className="dashboard-hw-detail">
          <span className="dashboard-hw-amount app-mono">
            {ramPair.used} / {ramPair.total} GiB
          </span>
          {/* Only shown while a loaded model process holds memory. */}
          {totalRss !== null ? (
            <span className="dashboard-hw-sub app-mono" title={copy.modelRamHint}>
              {copy.modelRamLabel} {formatGibWithUnit(totalRss)}
            </span>
          ) : null}
        </div>
        <div className="dashboard-meter" aria-hidden="true">
          <div
            className="dashboard-meter-fill dashboard-meter-fill--ram"
            style={{ width: `${system?.ramPercent ?? ramPair.percent ?? 0}%` }}
          />
        </div>
        <DashboardLineChart
          title={copy.ramTitle}
          rightMeta={ramPercentLabel}
          series={[
            {
              id: "ram",
              label: copy.ramTitle,
              color: "var(--dash-ram)",
              values: ramPercentSeries,
              fill: true,
            },
          ]}
          yMax={100}
          yMaxLabel="100%"
          yMinLabel="0%"
          xStartLabel={xStartLabel}
          xMidLabel={xMidLabel}
          xEndLabel={copy.nowLabel}
          emptyText={hostEmptyText}
          compact
          hideHeader
        />
      </article>

      <article className="dashboard-hw-card">
        <div className="dashboard-hw-head">
          <div className="dashboard-hw-title-group">
            <span className="dashboard-hw-dot dashboard-hw-dot--cpu" aria-hidden="true" />
            <h2 className="dashboard-hw-title">{copy.cpuTitle}</h2>
          </div>
          <strong className="dashboard-hw-pct app-mono">{cpuPercentLabel}</strong>
        </div>
        <div className="dashboard-hw-detail">
          <span className="dashboard-hw-amount app-mono">
            {system?.logicalCores
              ? copy.threadsCount.replace("{count}", String(system.logicalCores))
              : copy.unavailable}
          </span>
          {system?.cpuName ? <span className="dashboard-hw-sub">{system.cpuName}</span> : null}
        </div>
        <div className="dashboard-meter" aria-hidden="true">
          <div
            className="dashboard-meter-fill dashboard-meter-fill--cpu"
            style={{ width: `${cpuPct ?? 0}%` }}
          />
        </div>
        <DashboardLineChart
          title={copy.cpuTitle}
          rightMeta={cpuPercentLabel}
          series={[
            {
              id: "cpu",
              label: copy.cpuTitle,
              color: "var(--dash-cpu)",
              values: cpuSeries,
              fill: true,
            },
          ]}
          yMax={100}
          yMaxLabel="100%"
          yMinLabel="0%"
          xStartLabel={xStartLabel}
          xMidLabel={xMidLabel}
          xEndLabel={copy.nowLabel}
          emptyText={hostEmptyText}
          compact
          hideHeader
        />
      </article>
    </section>
  );
}
