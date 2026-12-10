import { useId, useState, type ReactNode } from "react";
import type { DashboardSnapshot, GpuTelemetry } from "../../shared/api/telemetry";
import type { DashboardCopy } from "../../shared/i18n/dashboardCopy";
import { CustomSelect } from "../../shared/ui/CustomSelect";
import Tooltip from "../../shared/ui/Tooltip";
import DashboardLineChart from "./DashboardLineChart";
import {
  CHART_WINDOW_MS,
  chartWindow,
  formatCpuFrequency,
  formatGibNumber,
  formatGibPair,
  formatMemorySize,
  formatPercent,
  formatRamSpec,
  gpuHistorySeries,
  hasVramCardMemory,
  memoryUsageChart,
  resolveGpuKey,
  type MemoryChart,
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
  help?: ReactNode;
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
  help,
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
        {help ? (
          <div className="dashboard-hw-help">{help}</div>
        ) : (
          <strong className="dashboard-hw-pct app-mono">{percentLabel}</strong>
        )}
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

/** Local memory the memory card notes when it does not chart it as VRAM. */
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

  // The memory card charts the selected GPU's VRAM when it has some, and its
  // shared memory only when it has none. Shared memory is part of RAM, so a
  // GPU with VRAM never lists it beside its VRAM.
  const selectedHasVram = selectedGpu !== undefined && hasVramCardMemory(selectedGpu);
  const localPair = formatGibPair(selectedGpu?.localUsedBytes, selectedGpu?.localTotalBytes);
  const memoryChart = selectedHasVram
    ? memoryUsageChart(gpuSeries.localBytes, selectedGpu.localTotalBytes)
    : memoryUsageChart(gpuSeries.sharedBytes);
  const sharedLimit = formatMemorySize(selectedGpu?.sharedLimitBytes);
  const sharedLimitNote = sharedLimit ? copy.sharedMemoryLimit.replace("{value}", sharedLimit) : null;
  const additionalDedicatedSystem = formatMemorySize(selectedGpu?.additionalDedicatedSystemBytes);
  const additionalDedicatedSystemNote = additionalDedicatedSystem
    ? copy.reservedFromSystem.replace("{value}", additionalDedicatedSystem)
    : null;
  let memoryAmount: string = copy.unavailable;
  if (selectedHasVram) {
    memoryAmount = localPair.percent === null
      ? `${localPair.total} GiB`
      : `${localPair.used} / ${localPair.total} GiB`;
  } else if (selectedGpu) {
    memoryAmount =
      selectedGpu.sharedUsedBytes !== null && selectedGpu.sharedUsedBytes !== undefined
        ? `${formatGibNumber(selectedGpu.sharedUsedBytes)} GiB`
        : copy.notMeasured;
  }
  const memoryKindLabel = selectedHasVram
    ? selectedGpu.localMemoryKind === "reserved"
      ? copy.reservedMemory
      : copy.dedicatedMemory
    : copy.sharedMemory;
  const memoryPercent = selectedHasVram ? localPair.percent : null;
  const recommendedText = selectedGpu?.recommendedWorkingSetBytes
    ? copy.recommendedWorkingSet.replace(
        "{value}",
        formatMemorySize(selectedGpu.recommendedWorkingSetBytes) ?? "",
      )
    : null;
  const memoryDetails = selectedHasVram
    ? ""
    : [localMemoryNote(selectedGpu, copy), additionalDedicatedSystemNote, sharedLimitNote, recommendedText]
        .filter(Boolean).join(" · ");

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
  const cpuAmount = [cpuCoresLabel, cpuFreqLabel].filter(Boolean).join(" · ") || copy.unavailable;
  const ramSpecLabel = formatRamSpec(system);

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
          <span className="dashboard-hw-sub" title={ramSpecLabel ?? undefined}>
            {ramSpecLabel}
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
        amount={gpuSensorParts.length > 0 ? gpuSensorParts.join(" · ") : copy.unavailable}
        sub={
          gpus.length > 1 && gpuKey !== null ? (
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
          )
        }
        meterPercent={gpuUtilPct}
        values={gpuSeries.utilization}
        xFractions={windowed.xFractions}
        emptyText={gpuEmptyText}
        copy={copy}
      />

      <HardwareCard
        tone="vram"
        title={selectedHasVram ? copy.vramTitle : copy.gpuMemoryTitle}
        percentLabel={selectedHasVram ? formatPercent(memoryPercent, 1) : ""}
        amount={memoryAmount}
        sub={<span className="dashboard-hw-memory-label">{selectedGpu ? memoryKindLabel : null}</span>}
        help={memoryDetails ? <Tooltip id={gpuMemoryHelpId} label={copy.memoryDetails} content={memoryDetails} /> : null}
        meterPercent={memoryPercent}
        scale={memoryChart}
        values={memoryChart.values}
        xFractions={windowed.xFractions}
        emptyText={gpuEmptyText}
        copy={copy}
      />
    </section>
  );
}
