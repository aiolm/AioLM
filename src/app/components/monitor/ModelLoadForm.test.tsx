import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/shared/api/index";
import { I18nProvider } from "@/shared/i18n/i18n";
import { modelSettingsContext, type ModelSettingsContext, type ModelSettingsRequest } from "@/shared/state/modelSettingsContext";
import { createTestStore } from "@/testing/appStore";
import ModelLoadForm from "./ModelLoadForm";

vi.mock("@/shared/api/index", async importOriginal => ({
  ...await importOriginal<typeof import("@/shared/api/index")>(),
  isNativeRuntimeAvailable: () => true,
  listModels: vi.fn(), providerRuntimes: vi.fn(), rtProbe: vi.fn(), estimateModelResources: vi.fn(), cancelModelScan: vi.fn(async () => undefined),
}));

const longName = `Synthetic-${"Very-Long-Name-".repeat(8)}Q4_K_M.gguf`;
const models = [
  { name: "a.gguf", path: "models/a.gguf", size_mb: 3, is_vision: false },
  { name: longName, path: `models/${longName}`, size_mb: 2, is_vision: false },
  { name: "mmproj.gguf", path: "models/mmproj.gguf", size_mb: 1, is_vision: true },
];
const runtime = { id: "b123-cpu", provider: "llama.cpp" as const, backend: "cpu", build: "b123", engine: "llama.cpp", server: "llama-server", accelerator: "cpu", installation: "managed", location: "runtime", available: true, problems: [] };
const gib = 1024 ** 3;

function mount(store = createTestStore({ active_model: "models/a.gguf" })) {
  const settings = { open: vi.fn<(request: ModelSettingsRequest) => void>(), start: vi.fn<(request: ModelSettingsRequest) => Promise<boolean>>(async () => true) };
  const Settings = modelSettingsContext.Provider;
  const handlers = { onOpenModels: vi.fn(), onDiscoverModels: vi.fn(), onOpenEngines: vi.fn() };
  render(
    <I18nProvider initialLocale="en">
      <Settings value={settings as unknown as ModelSettingsContext}>
        <ModelLoadForm store={store} active {...handlers} empty={{ title: "No model loaded yet", description: "Load one.", findModel: "Find models", openModels: "Load model" }} />
      </Settings>
    </I18nProvider>,
  );
  return { settings, ...handlers };
}

describe("monitor load form", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.mocked(api.listModels).mockResolvedValue({ models, truncated: false });
    vi.mocked(api.providerRuntimes).mockResolvedValue([runtime]);
    vi.mocked(api.rtProbe).mockResolvedValue({ backend: "cpu", build: "b123", devices: [], diagnostics: [], flags: [], state: "available", server_help: "" } as unknown as Awaited<ReturnType<typeof api.rtProbe>>);
    vi.mocked(api.estimateModelResources).mockResolvedValue({ vram_bytes: 6 * gib, vram_capacity_bytes: 24 * gib, accuracy: "standard", notes: [] } as unknown as Awaited<ReturnType<typeof api.estimateModelResources>>);
  });
  afterEach(() => { vi.clearAllMocks(); });

  it("starts from the startup model and loads it with its runtime and profile", async () => {
    const { settings } = mount();
    const load = screen.getByRole("button", { name: "Load" });
    await waitFor(() => expect(load).toBeEnabled());
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent("a.gguf");
    expect(screen.getByRole("combobox", { name: "Runtime" })).toHaveTextContent("llama.cpp");
    fireEvent.click(load);
    await waitFor(() => expect(settings.start).toHaveBeenCalledOnce());
    const request = settings.start.mock.calls[0]![0];
    expect(request.target).toEqual({ kind: "default" });
    expect(request.config).toMatchObject({ active_model: "models/a.gguf", active_backend: "cpu", active_build: "b123" });
    expect(request.application).toMatchObject({ model: "models/a.gguf" });
  });

  it("offers whole model names, without projection files, and opens the options on the choice", async () => {
    const { settings } = mount();
    await waitFor(() => expect(screen.getByRole("button", { name: "Load" })).toBeEnabled());
    fireEvent.click(screen.getByRole("combobox", { name: "Model" }));
    const list = screen.getByRole("listbox");
    expect(within(list).queryByRole("option", { name: "mmproj.gguf" })).not.toBeInTheDocument();
    fireEvent.click(within(list).getByRole("option", { name: longName }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent(longName));
    fireEvent.click(screen.getByRole("button", { name: "Adjust options" }));
    const request = settings.open.mock.calls[0]![0];
    expect(request.section).toBe("tuning");
    expect(request.config?.active_model).toBe(`models/${longName}`);
    expect(settings.start).not.toHaveBeenCalled();
  });

  it("shows the VRAM the model would take of what the device has", async () => {
    mount();
    expect(await screen.findByText(/of 24/)).toHaveTextContent(/^Estimated VRAM 6(\.0+)? GiB of 24(\.0+)? GiB$/);
  });

  it("explains a model no installed engine can run and leads to the engines", async () => {
    vi.mocked(api.providerRuntimes).mockResolvedValue([]);
    const { onOpenEngines } = mount();
    expect(await screen.findByText(/No installed engine runs this model\./)).toBeVisible();
    expect(screen.getByRole("button", { name: "Load" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Open engines" }));
    expect(onOpenEngines).toHaveBeenCalledOnce();
  });

  it("keeps the choices and says why a load could not start", async () => {
    const { settings } = mount();
    settings.start.mockRejectedValueOnce(new Error("Synthetic load failure"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Load" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Synthetic load failure");
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent("a.gguf");
  });

  it("points to finding a model when the device has none", async () => {
    vi.mocked(api.listModels).mockResolvedValue({ models: [], truncated: false });
    const { onDiscoverModels } = mount(createTestStore({ active_model: "" }));
    expect(await screen.findByText("No model loaded yet")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Find models" }));
    expect(onDiscoverModels).toHaveBeenCalledOnce();
  });
});
