import { useId, useState, type ReactNode } from "react";
import type { DashboardSnapshot, GpuTelemetry } from "@/shared/api/telemetry";
import type { DashboardCopy } from "../copy/dashboardCopy";
import { CustomSelect } from "@/shared/components/controls/CustomSelect";
import Tooltip from "@/shared/components/controls/Tooltip";
import DashboardLineChart from "./DashboardLineChart";
import {
  CHART_MAX_GAP_MS,
  CHART_WINDOW_MS,
  chartWindow,
  formatCpuFrequency,
  formatGibPair,
  formatMemorySize,
  formatPercent,
  formatRamSpec,
  gpuHistorySeries,
  hasVramCardMemory,
  memoryUsageChart,
  resolveGpuKey,
  type MemoryChart,
} from "../lib/dashboardFormat";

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
  /** Chart scale; a 0–100% scale when omitted. */
  scale?: Omit<MemoryChart, "values">;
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
  scale,
  values,
  xFractions,
  emptyText,
  copy,
}: HardwareCardProps) {
  const windowSeconds = Math.round(CHART_WINDOW_MS / 1000);
  return (
    <article className={`dashboard-hw-card dashboard-hw-card--${tone}`}>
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
        maxGapFraction={CHART_MAX_GAP_MS / CHART_WINDOW_MS}
        yMax={scale?.yMax ?? 100}
        yMaxLabel={scale?.maxLabel ?? "100%"}
        yMidLabel={scale?.midLabel ?? "50%"}
        yMinLabel={scale?.minLabel ?? "0%"}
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

function gpuLabel(gpu: GpuTelemetry, copy: DashboardCopy["hardware"]): string {
  return copy.gpuOptionLabel.replace("{index}", String(gpu.index)).replace("{name}", gpu.name);
}

/** A local capacity that needs context beyond the shared RAM reading. */
function localMemoryNote(gpu: GpuTelemetry | undefined, copy: DashboardCopy["hardware"]): string | null {
  const size = formatMemorySize(gpu?.localTotalBytes);
  if (!gpu || !size) return null;
  if (gpu.localMemoryKind === "reserved") return copy.reservedFromSystem.replace("{value}", size);
  if (gpu.localMemoryKind === "unknown" || gpu.localMemoryKind === "reported") {
    return copy.driverReportedMemory.replace("{value}", size);
  }
  return null;
}

export default function DashboardKpiStrip({
  snapshot,
  copy,
}: DashboardKpiStripProps) {
  const gpuSelectId = useId();
  const gpuMemoryHelpId = useId();
  // `null` follows the active GPU; a pick sticks while that GPU is listed.
  const [chosenGpuKey, setChosenGpuKey] = useState<string | null>(null);
  const system = snapshot?.system;
  const gpus = system?.gpus ?? [];
  const gpuKey = resolveGpuKey(gpus, chosenGpuKey);
  const selectedGpu = gpus.find((gpu) => gpu.deviceKey === gpuKey);
  const resourceHistory = system?.history ?? [];
  const windowed = chartWindow(resourceHistory, snapshot?.timestampMs);
  const windowPoints = windowed.points;

  const ramPair = formatGibPair(system?.ramUsedBytes, system?.ramTotalBytes);

  const gpuUtilPct = selectedGpu?.utilizationPercent ?? null;
  const cpuPct = system?.cpuPercent ?? null;
  const ramPct = system?.ramPercent ?? ramPair.percent;

  const gpuSeries = gpuHistorySeries(windowPoints, gpuKey);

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
  if (selectedGpu?.temperatureC !== null && selectedGpu?.temperatureC !== undefined) {
    gpuSensorParts.push(`${Math.round(selectedGpu.temperatureC)}°C`);
  }
  if (selectedGpu?.powerWatts !== null && selectedGpu?.powerWatts !== undefined) {
    gpuSensorParts.push(`${Math.round(selectedGpu.powerWatts)} W`);
  }

  // A shared reading describes RAM use by the selected GPU.
  const selectedHasVram = selectedGpu !== undefined && hasVramCardMemory(selectedGpu);
  const localPair = formatGibPair(selectedGpu?.localUsedBytes, selectedGpu?.localTotalBytes);
  const memoryChart = selectedHasVram
    ? memoryUsageChart(gpuSeries.localBytes, selectedGpu.localTotalBytes)
    : null;
  const sharedUsage = formatMemorySize(selectedGpu?.sharedUsedBytes);
  const sharedLimit = formatMemorySize(selectedGpu?.sharedLimitBytes);
  const sharedLimitNote = sharedLimit ? copy.sharedMemoryLimit.replace("{value}", sharedLimit) : null;
  const additionalDedicatedSystem = formatMemorySize(selectedGpu?.additionalDedicatedSystemBytes);
  const additionalDedicatedSystemNote = additionalDedicatedSystem
    ? copy.reservedFromSystem.replace("{value}", additionalDedicatedSystem)
    : null;
  const recommendedSize = formatMemorySize(selectedGpu?.recommendedWorkingSetBytes);
  const recommendedText = recommendedSize
    ? copy.recommendedWorkingSet.replace("{value}", recommendedSize)
    : null;
  const sharedRamLabel = (
    selectedGpu?.localMemoryKind === "none" || sharedUsage || sharedLimit || recommendedSize
  ) ? copy.sharedRamUsage.replace("{value}", sharedUsage ?? copy.notMeasured) : null;
  const memoryDetails = [
    selectedHasVram && sharedRamLabel ? copy.sharedRamWithVramHint : null,
    selectedHasVram ? null : localMemoryNote(selectedGpu, copy),
    additionalDedicatedSystemNote,
    sharedLimitNote,
    recommendedText,
  ].filter(Boolean).join("\n");
  const memoryHelp = memoryDetails
    ? <Tooltip id={gpuMemoryHelpId} label={copy.memoryDetails} content={memoryDetails} />
    : null;

  const logicalCores = system?.logicalCores;
  const physicalCores = system?.physicalCores;
  const cpuCoresLabel = !logicalCores
    ? null
    : physicalCores
      ? copy.coresThreadsCount
          .replace("{cores}", String(physicalCores))
          .replace("{threads}", String(logicalCores))
      : copy.threadsCount.replace("{count}", String(logicalCores));
  const cpuFreqLabel = formatCpuFrequency(system?.cpuFrequencyMhz);
  const cpuAmount = cpuCoresLabel || cpuFreqLabel ? (
    <span className="dashboard-hw-amount-stack">
      {cpuCoresLabel && <span>{cpuCoresLabel}</span>}
      {cpuFreqLabel && <span className="dashboard-hw-amount-sub">{cpuFreqLabel}</span>}
    </span>
  ) : copy.unavailable;
  const ramSpecLabel = formatRamSpec(system);

  return (
    <section
      aria-label={copy.regionLabel}
      className={`dashboard-zone dashboard-hardware-grid${selectedHasVram ? " dashboard-hardware-grid--with-vram" : ""}`}
      data-testid="dashboard-hardware-grid"
    >
      <HardwareCard
        tone="cpu"
        title={copy.cpuTitle}
        percentLabel={formatPercent(cpuPct, 0)}
        amount={cpuAmount}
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
        title={system?.ramUnified ? copy.unifiedMemory : copy.ramTitle}
        percentLabel={formatPercent(ramPct, 1)}
        amount={`${ramPair.used} / ${ramPair.total} GiB`}
        sub={
          <>
            {ramSpecLabel || !sharedRamLabel ? (
              <span className="dashboard-hw-sub" title={ramSpecLabel ?? undefined}>
                {ramSpecLabel}
              </span>
            ) : null}
            {sharedRamLabel ? (
              <div className="dashboard-hw-detail-row dashboard-hw-shared-ram">
                <span className="dashboard-hw-sub">{sharedRamLabel}</span>
                {memoryHelp}
              </div>
            ) : null}
          </>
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
        amount={gpuSensorParts.length > 0 ? gpuSensorParts.join(" · ") : copy.unavailable}
        sub={
          <div className="dashboard-hw-detail-row">
            {gpus.length > 1 && gpuKey !== null ? (
              <CustomSelect
                id={gpuSelectId}
                size="sm"
                className="dashboard-gpu-select"
                ariaLabel={copy.gpuSelectLabel}
                value={gpuKey}
                options={gpus.map((gpu) => ({ value: gpu.deviceKey, label: gpuLabel(gpu, copy) }))}
                onChange={setChosenGpuKey}
              />
            ) : (
              <span className="dashboard-hw-sub" title={selectedGpu?.name}>
                {selectedGpu?.name}
              </span>
            )}
            {sharedRamLabel ? null : memoryHelp}
          </div>
        }
        meterPercent={gpuUtilPct}
        values={gpuSeries.utilization}
        xFractions={windowed.xFractions}
        emptyText={gpuEmptyText}
        copy={copy}
      />

      {selectedHasVram && memoryChart ? (
        <HardwareCard
          tone="vram"
          title={copy.vramTitle}
          percentLabel={formatPercent(localPair.percent, 1)}
          amount={localPair.percent === null ? `${localPair.total} GiB` : `${localPair.used} / ${localPair.total} GiB`}
          sub={
            <span className="dashboard-hw-sub">
              {selectedGpu.localMemoryKind === "reserved" ? copy.reservedMemory : copy.dedicatedMemory}
            </span>
          }
          meterPercent={localPair.percent}
          scale={memoryChart}
          values={memoryChart.values}
          xFractions={windowed.xFractions}
          emptyText={gpuEmptyText}
          copy={copy}
        />
      ) : null}
    </section>
  );
}
