import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { translate, type UnifiedKey, type TranslationVars } from "@/shared/i18n/i18nUnified";
import type { InstalledRuntime } from "@/shared/api/types";
import RuntimeBackendRow from "./components/RuntimeBackendRow";
import { initialRows } from "./lib/runtimesHelpers";

const t = (key: UnifiedKey, vars?: TranslationVars) => translate("en", key, vars);
const latest = { build: "b10638", file_name: "llama-b10638-bin-win-cuda-x64.zip", url: "https://example.test/llama.zip" };

function renderRow(installed: InstalledRuntime[]) {
  const row = { ...initialRows().find((item) => item.backend === "cuda")!, latest, installed };
  return render(<RuntimeBackendRow t={t} locale="en" row={row} device={null} modelHold={() => null} runtimeBusy={false} prBusy={false} bundleBusy={false}
    cancelBusy={false} onCancelInstall={vi.fn()} onInstall={vi.fn()} onUninstall={vi.fn()} />);
}

describe("runtime version labels", () => {
  it("names the latest release with the version its installed copy recorded", () => {
    const { container } = renderRow([{ backend: "cuda", build: "b10638", dir: "runtimes/cuda-b10638", size_mb: 512, version: { semver: "0.3.0-dev", build: 10638, commit: "bf9421646" } }]);
    expect(container.querySelector(".runtime-group__latest")).toHaveTextContent("Latest 0.3.0-dev(10638)");
  });

  it("never lends another build's version to the latest release", () => {
    const { container } = renderRow([{ backend: "cuda", build: "b10600", dir: "runtimes/cuda-b10600", size_mb: 512, version: { semver: "0.2.9", build: 10600, commit: "abc" } }]);
    expect(container.querySelector(".runtime-group__latest")).toHaveTextContent("Latest b10638");
    expect(screen.getByRole("button", { name: "Install b10638: CUDA (NVIDIA)" })).toBeInTheDocument();
  });

  it("keeps the initial latest probe neutral without an error class before lookup settles", () => {
    const row = initialRows().find((item) => item.backend === "cuda")!;
    const { container } = render(<RuntimeBackendRow t={t} locale="en" row={row} device={null} modelHold={() => null} runtimeBusy={false} prBusy={false} bundleBusy={false}
      cancelBusy={false} onCancelInstall={vi.fn()} onInstall={vi.fn()} onUninstall={vi.fn()} />);
    const latestNode = container.querySelector(".runtime-group__latest");
    expect(latestNode).not.toBeNull();
    expect(latestNode?.className).not.toContain("is-error");
  });

});
