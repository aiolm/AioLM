import { useId, useState } from "react";
import type { DashboardSnapshot, GpuTelemetry } from "@/shared/api/telemetry";
import { CustomSelect } from "@/shared/components/controls/CustomSelect";
import Tooltip from "@/shared/components/controls/Tooltip";
import type { DashboardCopy } from "../copy/dashboardCopy";
import {
  CHART_MAX_GAP_MS,
  CHART_WINDOW_MS,
  chartWindow,
  formatCpuFrequency,
  formatGibPair,
  formatMemorySize,
  formatRamSpec,
  gpuHistorySeries,
  hasVramCardMemory,
  memoryUsageChart,
  resolveGpuKey,
} from "../lib/dashboardFormat";
import ResourceGraph from "./ResourceGraph";

const MAX_GAP_FRACTION = CHART_MAX_GAP_MS / CHART_WINDOW_MS;

function percent(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) || value < 0
    ? "—" : String(Math.round(Math.min(100, value)));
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

/** GPU, VRAM, CPU and RAM use, each with its last two minutes. */
export default function ResourceGraphs({ snapshot, copy, condensed = false }: {
  snapshot: DashboardSnapshot | null;
  copy: DashboardCopy["hardware"];
  /** Only the figures and their lines, for the folded status panel. */
  condensed?: boolean;
}) {
  const gpuSelectId = useId();
  const detailsId = useId();
  // `null` follows the active GPU; a pick sticks while that GPU is listed.
  const [chosenGpuKey, setChosenGpuKey] = useState<string | null>(null);
  const system = snapshot?.system;
  const gpus = system?.gpus ?? [];
  const gpuKey = resolveGpuKey(gpus, chosenGpuKey);
  const gpu = gpus.find((item) => item.deviceKey === gpuKey);
  const history = system?.history ?? [];
  const windowed = chartWindow(history, snapshot?.timestampMs);
  const gpuSeries = gpuHistorySeries(windowed.points, gpuKey);
  // Rate counters need several polls to settle before a missing one means no sensor.
  const emptyText = history.length >= 4 ? copy.sensorUnavailable : copy.collectingSamples;
  const shared = { xFractions: windowed.xFractions, maxGapFraction: MAX_GAP_FRACTION, emptyText, condensed };

  const sensors = [
    gpu?.temperatureC === null || gpu?.temperatureC === undefined ? null : `${Math.round(gpu.temperatureC)}°C`,
    gpu?.powerWatts === null || gpu?.powerWatts === undefined ? null : `${Math.round(gpu.powerWatts)} W`,
  ].filter(Boolean).join(", ");

  const hasVram = gpu !== undefined && hasVramCardMemory(gpu);
  const vram = formatGibPair(gpu?.localUsedBytes, gpu?.localTotalBytes);
  const vramChart = hasVram ? memoryUsageChart(gpuSeries.localBytes, gpu.localTotalBytes) : null;
  const ram = formatGibPair(system?.ramUsedBytes, system?.ramTotalBytes);
  const ramSeries = windowed.points.map((point) => point.ramUsedBytes != null && point.ramTotalBytes != null && point.ramTotalBytes > 0
    ? Math.min(100, Math.max(0, (point.ramUsedBytes / point.ramTotalBytes) * 100)) : null);

  const cores = !system?.logicalCores ? ""
    : system.physicalCores
      ? copy.coresThreadsCount.replace("{cores}", String(system.physicalCores)).replace("{threads}", String(system.logicalCores))
      : copy.threadsCount.replace("{count}", String(system.logicalCores));

  const sharedUsage = formatMemorySize(gpu?.sharedUsedBytes);
  const sharedLimit = formatMemorySize(gpu?.sharedLimitBytes);
  const recommended = formatMemorySize(gpu?.recommendedWorkingSetBytes);
  const additional = formatMemorySize(gpu?.additionalDedicatedSystemBytes);
  const sharedRam = gpu && (gpu.localMemoryKind === "none" || sharedUsage || sharedLimit || recommended)
    ? copy.sharedRamUsage.replace("{value}", sharedUsage ?? copy.notMeasured) : null;
  const ramTitle = system?.ramUnified ? copy.unifiedMemory : "RAM";
  const named = (label: string, parts: (string | null | undefined)[]) => {
    const text = parts.filter(Boolean).join(", ");
    return text ? `${label}: ${text}` : null;
  };
  const details = [
    named("GPU", [gpu?.name]),
    named("CPU", [system?.cpuName, formatCpuFrequency(system?.cpuFrequencyMhz)]),
    named(ramTitle, [formatRamSpec(system)]),
    sharedRam,
    hasVram && sharedRam ? copy.sharedRamWithVramHint : null,
    hasVram ? null : localMemoryNote(gpu, copy),
    additional ? copy.reservedFromSystem.replace("{value}", additional) : null,
    sharedLimit ? copy.sharedMemoryLimit.replace("{value}", sharedLimit) : null,
    recommended ? copy.recommendedWorkingSet.replace("{value}", recommended) : null,
  ].filter(Boolean).join("\n");

  return (
    <section aria-label={copy.regionLabel} className="resource-graphs" data-testid="resource-graphs">
      <ResourceGraph
        {...shared}
        tone="gpu"
        title="GPU"
        titleControl={!condensed && gpus.length > 1 && gpuKey !== null ? (
          <CustomSelect
            id={gpuSelectId}
            size="sm"
            className="resource-graph__select"
            ariaLabel={copy.gpuSelectLabel}
            value={gpuKey}
            options={gpus.map((item) => ({
              value: item.deviceKey,
              label: copy.gpuOptionLabel.replace("{index}", String(item.index)).replace("{name}", item.name),
            }))}
            onChange={setChosenGpuKey}
          />
        ) : undefined}
        note={sensors}
        help={details ? <Tooltip id={detailsId} label={copy.hardwareDetails} content={details} /> : undefined}
        value={percent(gpu?.utilizationPercent)}
        unit={gpu?.utilizationPercent == null ? "" : "%"}
        values={gpuSeries.utilization}
        max={100}
      />
      {hasVram && vramChart ? (
        <ResourceGraph
          {...shared}
          tone="vram"
          title="VRAM"
          note={[copy.total.replace("{value}", `${vram.total} GiB`), gpu.localMemoryKind === "reserved" ? copy.reservedMemory : null].filter(Boolean).join(", ")}
          value={vram.percent === null ? "—" : vram.used}
          unit={vram.percent === null ? "" : "GiB"}
          values={vramChart.values}
          max={vramChart.yMax}
        />
      ) : null}
      <ResourceGraph
        {...shared}
        tone="cpu"
        title="CPU"
        note={cores}
        value={percent(system?.cpuPercent)}
        unit={system?.cpuPercent == null ? "" : "%"}
        values={windowed.points.map((point) => point.cpuPercent ?? null)}
        max={100}
      />
      <ResourceGraph
        {...shared}
        tone="ram"
        title={ramTitle}
        note={system?.ramTotalBytes ? copy.total.replace("{value}", `${ram.total} GiB`) : ""}
        value={ram.used}
        unit={system?.ramUsedBytes == null ? "" : "GiB"}
        values={ramSeries}
        max={100}
      />
      {!condensed && <div className="resource-graphs__axis">
        <span>{copy.windowStart}</span>
        <span>{copy.windowEnd}</span>
      </div>}
    </section>
  );
}
