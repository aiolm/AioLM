import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { DashboardSnapshot } from "@/shared/api/telemetry";
import { GIB, buildHistoryPoints, buildSyntheticSnapshot } from "@/testing/dashboardTelemetry";
import { I18nProvider } from "@/shared/i18n/i18n";
import { dashboardCopy } from "../copy/dashboardCopy";
import ResourceGraphs from "./ResourceGraphs";

const graphs = (snapshot: DashboardSnapshot | null) => <I18nProvider initialLocale="en"><ResourceGraphs snapshot={snapshot} copy={dashboardCopy.en.hardware} /></I18nProvider>;
const show = (snapshot: DashboardSnapshot | null) => render(graphs(snapshot));

/** One resource's line: its title, note, figure and graph. */
function graph(title: string): HTMLElement {
  return screen.getByRole("heading", { level: 3, name: title }).closest("article")!;
}
const titles = () => screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);
const figure = (title: string) => graph(title).querySelector(".resource-graph__value")!.textContent;
const note = (title: string) => graph(title).querySelector(".resource-graph__note")!.textContent;

function details(): HTMLElement {
  fireEvent.focus(screen.getByRole("button", { name: "Hardware details" }));
  const tooltip = screen.getByRole("tooltip");
  expect(tooltip).toHaveClass("is-open");
  return tooltip;
}

function withGpus(gpus: DashboardSnapshot["system"]["gpus"]): DashboardSnapshot {
  const base = buildSyntheticSnapshot();
  return {
    ...base,
    system: {
      ...base.system,
      gpus,
      history: buildHistoryPoints(4).map((point) => ({
        ...point,
        gpus: gpus.map((gpu) => ({
          deviceKey: gpu.deviceKey,
          localUsedBytes: gpu.localUsedBytes,
          localTotalBytes: gpu.localTotalBytes,
          sharedUsedBytes: gpu.sharedUsedBytes,
          utilizationPercent: gpu.utilizationPercent,
        })),
      })),
    },
  };
}

const syntheticIgpu = {
  deviceKey: "luid:00000000_0000b001",
  index: 0,
  name: "Synthetic iGPU",
  vendor: "intel",
  localMemoryKind: "none" as const,
  sharedUsedBytes: 1 * GIB,
  sharedLimitBytes: 8 * GIB,
  utilizationPercent: 5,
};
const syntheticDgpu = {
  deviceKey: "pci:00000000:01:00.0",
  index: 1,
  name: "Synthetic dGPU",
  vendor: "nvidia",
  localMemoryKind: "dedicated" as const,
  localUsedBytes: 18 * GIB,
  localTotalBytes: 24 * GIB,
  sharedUsedBytes: null,
  utilizationPercent: 90,
};

describe("resource graphs", () => {
  it("draws GPU, VRAM, CPU and RAM over the same two minutes, each beside its figure", () => {
    show(buildSyntheticSnapshot());
    expect(titles()).toEqual(["GPU", "VRAM", "CPU", "RAM"]);
    expect(titles().map((title) => figure(title))).toEqual(["64%", "12.0GiB", "24%", "24.0GiB"]);
    expect(note("GPU")).toBe("62°C, 210 W");
    expect(note("VRAM")).toBe("24.0 GiB total");
    expect(note("CPU")).toBe("8 cores, 16 threads");
    expect(note("RAM")).toBe("64.0 GiB total");
    for (const title of ["GPU", "VRAM", "CPU", "RAM"]) {
      expect(graph(title).querySelector(".resource-graph__stroke")).not.toBeNull();
      expect(within(graph(title)).getByRole("img", { name: new RegExp(`^${title} `) })).toBeVisible();
    }
    // One time scale serves all four graphs.
    expect(screen.getAllByText("2 min ago")).toHaveLength(1);
    expect(details()).toHaveTextContent("GPU: Synthetic GPU 24G");
    expect(details()).toHaveTextContent("CPU: Synthetic CPU, 4.65 GHz");
    expect(details()).toHaveTextContent(/RAM: DDR5.*5600 MT\/s/);
    expect(details()).toHaveTextContent("GPU share of RAM 1.00 GiB");
  });

  it("collects samples first, then says which GPU sensors are missing", () => {
    const base = buildSyntheticSnapshot();
    const withoutSensors = (points: number): DashboardSnapshot => ({
      ...base,
      system: {
        ...base.system,
        gpus: [{ ...base.system.gpus[0]!, localUsedBytes: null, sharedUsedBytes: null, utilizationPercent: null, temperatureC: null, powerWatts: null }],
        history: buildHistoryPoints(points, true),
      },
    });
    const view = show(withoutSensors(2));
    expect(screen.getAllByText("Collecting samples…")).toHaveLength(2);
    expect(figure("GPU")).toBe("—");
    expect(figure("VRAM")).toBe("—");
    view.rerender(graphs(withoutSensors(4)));
    expect(screen.getAllByText("No sensor reading")).toHaveLength(2);
  });

  it("names unified memory and leaves out memory details the system did not report", () => {
    const base = buildSyntheticSnapshot();
    const view = show({ ...base, system: { ...base.system, cpuFrequencyMhz: 3504, ramType: "LPDDR5", ramSpeedMts: null, ramUnified: true } });
    expect(titles()).toEqual(["GPU", "VRAM", "CPU", "Unified memory"]);
    expect(details()).toHaveTextContent("3.50 GHz");
    expect(details()).toHaveTextContent("Unified memory: LPDDR5");

    view.rerender(graphs({ ...base, system: { ...base.system, cpuFrequencyMhz: null, ramType: null, ramSpeedMts: null, ramUnified: false } }));
    expect(titles()).toContain("RAM");
    expect(details()).not.toHaveTextContent(/LPDDR5|MT\/s|GHz|Unified memory/);
  });

  it("follows the GPU holding the most memory and lets the user switch GPUs", async () => {
    const discreteGpu = { ...syntheticDgpu, sharedUsedBytes: GIB / 2, sharedLimitBytes: 16 * GIB };
    show(withGpus([syntheticIgpu, discreteGpu]));
    const selector = screen.getByRole("combobox", { name: "GPU shown" });
    expect(selector).toHaveTextContent("GPU 1 Synthetic dGPU");
    expect(figure("GPU")).toBe("90%");
    expect(figure("VRAM")).toBe("18.0GiB");
    expect(details()).toHaveTextContent("GPU share of RAM 512 MiB");
    expect(details()).toHaveTextContent("The GPU can use system RAM even when it has free VRAM.");

    fireEvent.click(selector);
    fireEvent.click(await screen.findByRole("option", { name: "GPU 0 Synthetic iGPU" }));
    expect(figure("GPU")).toBe("5%");
    expect(titles()).toEqual(["GPU", "CPU", "RAM"]);
    expect(details()).toHaveTextContent("GPU share of RAM 1.00 GiB");
    expect(details()).toHaveTextContent("Shared limit 8.00 GiB");

    fireEvent.click(selector);
    fireEvent.click(await screen.findByRole("option", { name: "GPU 1 Synthetic dGPU" }));
    expect(titles()).toEqual(["GPU", "VRAM", "CPU", "RAM"]);
    expect(details()).toHaveTextContent("GPU share of RAM 512 MiB");
  });

  it("offers no VRAM graph for a GPU that only shares system memory", () => {
    show(withGpus([syntheticIgpu]));
    expect(titles()).toEqual(["GPU", "CPU", "RAM"]);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(details()).toHaveTextContent("Shared limit 8.00 GiB");
    expect(figure("RAM")).toBe("24.0GiB");
  });

  it.each(["reserved", "reported"] as const)("graphs %s 32 GiB VRAM against its capacity", (kind) => {
    show(withGpus([{
      deviceKey: "luid:00000000_0000c002", index: 0, name: "Synthetic APU", vendor: "amd", localMemoryKind: kind,
      localUsedBytes: 8 * GIB, localTotalBytes: 32 * GIB, sharedUsedBytes: 2 * GIB, sharedLimitBytes: 48 * GIB, utilizationPercent: 12,
    }]));
    expect(figure("VRAM")).toBe("8.00GiB");
    expect(note("VRAM")).toBe(kind === "reserved" ? "32.0 GiB total, reserved RAM" : "32.0 GiB total");
    expect(graph("VRAM")).not.toHaveTextContent(/48\.0 GiB|Synthetic APU/);
  });

  it("keeps a driver-reported size of unknown kind out of the graphs", () => {
    show(withGpus([{
      deviceKey: "luid:00000000_0000c001", index: 0, name: "Synthetic APU", vendor: "amd", localMemoryKind: "unknown",
      localTotalBytes: 32 * GIB, sharedUsedBytes: 2 * GIB, sharedLimitBytes: 64 * GIB, utilizationPercent: 12,
    }]));
    expect(titles()).not.toContain("VRAM");
    expect(details()).toHaveTextContent("GPU share of RAM 2.00 GiB");
    expect(details()).toHaveTextContent("Reported capacity 32.0 GiB");
    expect(details()).toHaveTextContent("Shared limit 64.0 GiB");
  });

  it("lists separately reported local capacities without turning them into a ratio", () => {
    show(withGpus([{ ...syntheticDgpu, localMemoryKind: "unknown", localUsedBytes: null, localTotalBytes: 16 * GIB, additionalDedicatedSystemBytes: 2 * GIB }]));
    expect(details()).toHaveTextContent("Reported capacity 16.0 GiB");
    expect(details()).toHaveTextContent("Reserved from system memory 2.00 GiB");
    expect(details()).not.toHaveTextContent(/100%|GPU share of RAM/);
  });

  it("shows the capacity alone when the usage reading exceeds it", () => {
    show(withGpus([{ ...syntheticDgpu, localUsedBytes: 28 * GIB }]));
    expect(figure("VRAM")).toBe("—");
    expect(note("VRAM")).toBe("24.0 GiB total");
    expect(graph("VRAM")).not.toHaveTextContent("28.0");
  });

  it("describes unified GPU memory with its working-set recommendation instead of a capacity", () => {
    const snapshot = withGpus([{
      deviceKey: "ioreg:0x1000000a1", index: 0, name: "Synthetic Apple GPU", vendor: "apple", localMemoryKind: "none",
      sharedUsedBytes: 2 * GIB, recommendedWorkingSetBytes: 24 * GIB, utilizationPercent: 12,
    }]);
    snapshot.system.ramUnified = true;
    show(snapshot);
    expect(titles()).toEqual(["GPU", "CPU", "Unified memory"]);
    expect(details()).toHaveTextContent("GPU share of RAM 2.00 GiB");
    expect(details()).toHaveTextContent("Metal recommended working set 24.0 GiB");
  });

  it.each([[0, "0.00 GiB"], [null, "not measured"]])(
    "distinguishes a shared GPU memory reading of %s from an unavailable reading",
    (sharedUsedBytes, amount) => {
      show(withGpus([{ ...syntheticIgpu, sharedUsedBytes }]));
      expect(details()).toHaveTextContent(`GPU share of RAM ${amount}`);
    },
  );
});
