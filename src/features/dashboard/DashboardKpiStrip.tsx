import { useId, useState, type ReactNode } from "react";
import type { DashboardSnapshot } from "../../shared/api/telemetry";
import type { DashboardCopy } from "../../shared/i18n/dashboardCopy";
import { CustomSelect } from "../../shared/ui/CustomSelect";
import DashboardLineChart from "./DashboardLineChart";
import {
  CHART_WINDOW_MS,
  chartWindow,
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

type HardwareTone = "cpu" | "ram" | "gpu-load" | "vram";

interface HardwareCardProps {
  tone: HardwareTone;
  title: string;
  percentLabel: string;
  amount: ReactNode;
  /** Second detail line; the line keeps its height when this is empty. */
  sub: ReactNode;
  meterPercent: number | null | undefined;
  values: (number | null)[];
  xFractions: readonly number[];
  emptyText: string;
  copy: DashboardCopy["hardware"];
}

function HardwareCard({
  tone,
  title,
  percentLabel,
  amount,
  sub,
  meterPercent,
  values,
  xFractions,
  emptyText,
  copy,
}: HardwareCardProps) {
  const windowSeconds = Math.round(CHART_WINDOW_MS / 1000);
  return (
    <article className="dashboard-hw-card">
      <div className="dashboard-hw-head">
        <div className="dashboard-hw-title-group">
          <span className={`dashboard-hw-dot dashboard-hw-dot--${tone}`} aria-hidden="true" />
          <h2 className="dashboard-hw-title">{title}</h2>
        </div>
        <strong className="dashboard-hw-pct app-mono">{percentLabel}</strong>
      </div>
      <div className="dashboard-hw-detail">
        <span className="dashboard-hw-amount app-mono">{amount}</span>
        {sub}
      </div>
      <div className="dashboard-meter" aria-hidden="true">
        <div
          className={`dashboard-meter-fill dashboard-meter-fill--${tone}`}
          style={{ width: `${meterPercent ?? 0}%` }}
        />
      </div>
      <DashboardLineChart
        title={title}
        rightMeta={percentLabel}
        series={[{ id: tone, label: title, color: `var(--dash-${tone})`, values, fill: true }]}
        xFractions={xFractions}
        yMax={100}
        yMaxLabel="100%"
        yMidLabel="50%"
        yMinLabel="0%"
        xStartLabel={copy.windowStartSeconds.replace("{seconds}", String(windowSeconds))}
        xMidLabel={copy.windowMidSeconds.replace("{seconds}", String(windowSeconds / 2))}
        xEndLabel={copy.nowLabel}
        emptyText={emptyText}
        compact
        hideHeader
      />
    </article>
  );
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
  const windowed = chartWindow(resourceHistory, snapshot?.timestampMs);
  const windowPoints = windowed.points;

  const vramPair = formatGibPair(primaryGpu?.vramUsedBytes, primaryGpu?.vramTotalBytes);
  const ramPair = formatGibPair(system?.ramUsedBytes, system?.ramTotalBytes);
  const totalRss = snapshot ? sumSessionRss(snapshot.sessions) : null;

  const gpuUtilPct = primaryGpu?.utilizationPercent ?? null;
  const cpuPct = system?.cpuPercent ?? null;
  const ramPct = system?.ramPercent ?? ramPair.percent;

  const gpuSeries = gpuHistorySeries(windowPoints, gpus.length > 1 ? gpuIndex : null);

  const ramPercentSeries = windowPoints.map((point) => {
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
  const cpuSeries = windowPoints.map((point) => point.cpuPercent ?? null);

  // Delta-based rate counters (CPU & GPU usage) need multiple polls to settle.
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

  const logicalCores = system?.logicalCores;
  const physicalCores = system?.physicalCores;
  const cpuCoresLabel = !logicalCores
    ? copy.unavailable
    : physicalCores
      ? copy.coresThreadsCount
          .replace("{cores}", String(physicalCores))
          .replace("{threads}", String(logicalCores))
      : copy.threadsCount.replace("{count}", String(logicalCores));

  return (
    <section
      aria-label={copy.regionLabel}
      className="dashboard-zone dashboard-hardware-grid"
      data-testid="dashboard-hardware-grid"
    >
      <HardwareCard
        tone="cpu"
        title={copy.cpuTitle}
        percentLabel={formatPercent(cpuPct, 0)}
        amount={cpuCoresLabel}
        sub={
          <span className="dashboard-hw-sub" title={system?.cpuName ?? undefined}>
            {system?.cpuName}
          </span>
        }
        meterPercent={cpuPct}
        values={cpuSeries}
        xFractions={windowed.xFractions}
        emptyText={hostEmptyText}
        copy={copy}
      />

      <HardwareCard
        tone="ram"
        title={copy.ramTitle}
        percentLabel={formatPercent(ramPct, 1)}
        amount={`${ramPair.used} / ${ramPair.total} GiB`}
        sub={
          // Filled only while a loaded model process holds memory.
          <span
            className="dashboard-hw-sub app-mono"
            title={totalRss !== null ? copy.modelRamHint : undefined}
          >
            {totalRss !== null ? `${copy.modelRamLabel} ${formatGibWithUnit(totalRss)}` : null}
          </span>
        }
        meterPercent={ramPct}
        values={ramPercentSeries}
        xFractions={windowed.xFractions}
        emptyText={hostEmptyText}
        copy={copy}
      />

      <HardwareCard
        tone="gpu-load"
        title={copy.gpuLoadTitle}
        percentLabel={formatPercent(gpuUtilPct, 0)}
        amount={gpuSensorParts.length > 0 ? gpuSensorParts.join(" · ") : copy.engineUtilHint}
        sub={
          <span className="dashboard-hw-sub">
            {primaryGpu?.vendor
              ? `${gpus.length > 1 ? `GPU ${primaryGpu.index} · ` : ""}${primaryGpu.vendor.toUpperCase()}`
              : null}
          </span>
        }
        meterPercent={gpuUtilPct}
        values={gpuSeries.utilization}
        xFractions={windowed.xFractions}
        emptyText={gpuEmptyText}
        copy={copy}
      />

      <HardwareCard
        tone="vram"
        title={copy.vramTitle}
        percentLabel={formatPercent(vramPair.percent, 1)}
        amount={`${vramPair.used} / ${vramPair.total} GiB`}
        sub={
          gpus.length > 1 && gpuIndex !== null ? (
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
          ) : (
            <span className="dashboard-hw-sub" title={primaryGpu?.name}>
              {primaryGpu?.name}
            </span>
          )
        }
        meterPercent={vramPair.percent}
        values={gpuSeries.vramPercent}
        xFractions={windowed.xFractions}
        emptyText={gpuEmptyText}
        copy={copy}
      />
    </section>
  );
}
