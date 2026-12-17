import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { fireEvent, render, screen, waitFor, act, within } from "@testing-library/react";
import { createElement } from "react";
import RuntimesPanel from "./Runtimes";
import { I18nProvider } from "@/shared/i18n/i18n";
import * as api from "@/shared/api/index";
import type { AppStore } from "@/shared/state/store";
import { notifySessionStatusChanged } from "@/shared/runtime/sessionUtils";
import { withSessionTransition } from "@/shared/state/sessionTransitions";
import * as runtimeHelp from "@/shared/api/runtimeHelp";
import * as runtimeAuto from "@/shared/api/runtimeAuto";
import { notifyRuntimeInventoryChanged } from "@/shared/runtime/runtimeInventoryEvents";
import { effectiveSchema } from "@/testing/effectiveSchema";
import { testConfig } from "@/testing/appStore";
import { defined } from "@/testing/assertDefined";
import { getTaskSnapshot, registerTask, removeTask } from "@/shared/state/taskRegistry";
import ActivityCenter from "@/app/components/centers/ActivityCenter";
import DownloadsCenter from "@/app/components/downloads/DownloadsCenter";
import { PanelFeedbackOutlet, PanelFeedbackProvider } from "@/shared/components/feedback/PanelFeedback";
import { IpcError } from "@/shared/api/ipcError";

afterEach(() => { act(() => { for (const task of getTaskSnapshot()) removeTask(task.id); }); });

vi.mock("@/shared/api/index", () => ({
  isNativeRuntimeAvailable: () => false,
  providerCatalog: vi.fn(async () => []),
  providerRuntimes: vi.fn(async () => []),
  sessionSummaryList: vi.fn(async () => []),
  normalizeSessionList: (value: unknown) => value,
  rtList: vi.fn(),
  rtLatest: vi.fn(),
  rtInstall: vi.fn(),
  rtInstallPr: vi.fn(),
  rtPrPreview: vi.fn(),
  rtExport: vi.fn(),
  rtImport: vi.fn(),
  rtCancel: vi.fn(),
  rtUninstall: vi.fn(),
  deviceProfile: vi.fn(),
  onRuntimeProgress: vi.fn(),
  providerInstall: vi.fn(),
  providerPortableImport: vi.fn(),
  hfPendingDownloads: vi.fn(async () => []),
  hfDiscardDownload: vi.fn(async () => undefined),
  hfDownloadModel: vi.fn(),
  hfDownloadSnapshot: vi.fn(),
  hfCancelDownload: vi.fn(async () => undefined),
  pickRuntimeAdapter: vi.fn(),
  runtimeAdapterRegister: vi.fn(),
  runtimeLabel: (runtime: { id: string; version?: string; accelerator: string; installation: string }) => `${runtime.version ?? runtime.id} · ${runtime.accelerator} · ${runtime.installation}`,
}));
vi.mock("@/shared/api/runtimeHelp", async origin => ({
  ...await origin<typeof import("@/shared/api/runtimeHelp")>(),
  entrypointHelpDiscover: vi.fn(), entrypointHelpCancel: vi.fn(async () => true),
  entrypointManifestPreview: vi.fn(), runtimeEntrypointRegister: vi.fn(), pickRuntimePath: vi.fn(),
}));

vi.mock("@/shared/api/runtimeAuto", () => ({
  runtimeAutoDiscover: vi.fn(), runtimeAutoInspect: vi.fn(), runtimeAutoConnect: vi.fn(), runtimeAutoCancel: vi.fn(async () => true),
}));

/** Manual entry-point configuration is an explicit advanced action. */
function openManualRegistration() {
  const summary = screen.getByText('Advanced: configure the launch method manually');
  const details = summary.closest('details')!;
  if (!details.open) fireEvent.click(summary);
  return details;
}

const mocked = api as unknown as Record<
  | "providerCatalog" | "providerRuntimes" | "sessionSummaryList"
  | "rtList" | "rtLatest" | "rtInstall" | "rtInstallPr" | "rtPrPreview"
  | "rtExport" | "rtImport" | "rtCancel" | "rtUninstall" | "deviceProfile"
  | "onRuntimeProgress" | "providerInstall" | "providerPortableImport"
  | "pickRuntimeAdapter" | "runtimeAdapterRegister",
  Mock
>;

const store = {
  cfg: null,
  status: { state: "stopped" },
  loadConfig: async () => undefined,
} as unknown as AppStore;

const NVIDIA_REPORT = {
  profile: {
    schema_version: 1,
    os: "windows",
    arch: "x86_64",
    cpu: { name: "Test CPU", logical_cores: 8 },
    gpus: [{ vendor: "nvidia", name: "Test GPU", vram_mb: 8192, integrated: false }],
    detection: "test",
    fingerprint: "test-nvidia",
  },
  backends: [
    { backend: "cuda", fit: "recommended", reason: "nvidia" },
    { backend: "vulkan", fit: "compatible", reason: "vulkan" },
    { backend: "cpu", fit: "compatible", reason: "cpu" },
  ],
} satisfies api.DeviceReport;

const BUILTINS = [
  { id: "llama.cpp", engine: "llama.cpp", server: "llama-server", availability: { supported: true, detail: "" }, options: [] },
  { id: "mlx-vlm", engine: "MLX", server: "mlx_vlm.server", availability: { supported: false, detail: "Apple Silicon only" }, options: [] },
  { id: "vllm", engine: "vLLM", server: "vllm serve", availability: { supported: true, detail: "" }, options: [] },
] satisfies api.ProviderDescription[];
const LLAMA_REQUEST = { provider: "llama.cpp", revision: 1 } as const;
const HELP_OUTPUT = { text: "synthetic help", clean_text: "synthetic help", encoding: "utf-8", decoding_loss: false, truncated: false };
const HELP_REPORT: runtimeHelp.HelpReport = { identity: { fingerprint: "a".repeat(64), executable_sha256: "b".repeat(64), artifacts_sha256: {}, parser_version: 1 },
  scope: [], stdout: HELP_OUTPUT, stderr: { ...HELP_OUTPUT, text: "", clean_text: "" }, success: true, cancelled: false, timed_out: false, exit_code: 0, elapsed_ms: 1 };
const HELP_RESULT: [runtimeHelp.HelpReport, runtimeHelp.RuntimeDescriptor] = [HELP_REPORT, { engine: "custom.synthetic", runtime: "build-1", fingerprint: HELP_REPORT.identity.fingerprint, help_complete: true,
  schema: effectiveSchema(["model", "port"].map(key => ({ key, flag: `--${key}`, target: "launch" as const, group: "runtime", kind: { type: "text" as const } }))).schema, retained: [] }];
const REGISTERED: runtimeHelp.RegisteredManifest = { engine_id: "custom.synthetic", runtime_id: "build-1", display_name: "Synthetic",
  launch: { program: "/synthetic/python", args: [], env: {} }, probe: { program: "/synthetic/probe", args: [], env: {} } };

/** llama.cpp management is opened explicitly, as a model's runtime action does. */
function renderPanel(active = true) {
  return render(createElement(I18nProvider, { initialLocale: "en", children: createElement(RuntimesPanel, { store, active, engineRequest: LLAMA_REQUEST }) }));
}

/** The cuda row already has the newest release build installed. */
function installedNewestCuda() {
  mocked.rtList.mockResolvedValue([{ backend: "cuda", build: "b10638", dir: "C:/runtimes/cuda-b10638", size_mb: 512 }]);
  mocked.rtLatest.mockImplementation(async (backend: string) => ({
    build: "b10638",
    file_name: `llama-b10638-bin-win-${backend}-x64.zip`,
    url: "https://example.invalid/runtime.zip",
  }));
}

/** The provenance the backend resolves for PR #27342. */
const PREVIEW = {
  pull_request: 27342,
  title: "server: add a thing",
  state: "open",
  draft: false,
  author: "contributor",
  repository: "contributor/llama.cpp",
  head_ref: "feature-branch",
  commit: "0123456789abcdef0123456789abcdef01234567",
  fork: true,
  url: "https://github.com/ggml-org/llama.cpp/pull/27342",
  archive_url: "https://codeload.github.com/contributor/llama.cpp/zip/0123456789abcdef0123456789abcdef01234567",
  updated_at: "2026-08-20T10:00:00Z",
  advisories: ["fork"],
} satisfies api.PullRequestPreview;

/**
 * ConfirmDialog always renders its markup and only calls showModal(), so
 * presence in the DOM proves nothing - the dialog's own open state does.
 */
function confirmDialogOpen() {
  return screen.getByText("Build this pull request?").closest("dialog")?.open === true;
}

/** Step one: type a PR and open the confirmation dialog. */
async function reviewPullRequest(expectedBackend = "cuda") {
  const picker = await screen.findByLabelText("Backend to build");
  await waitFor(() => expect(picker).toHaveTextContent(expectedBackend === "cpu" ? "CPU-only" : "CUDA (NVIDIA)"));
  const input = await screen.findByLabelText("PR number or URL");
  fireEvent.change(input, { target: { value: "27342" } });
  fireEvent.click(screen.getByRole("button", { name: "Review PR" }));
  await waitFor(() => expect(confirmDialogOpen()).toBe(true));
}

/** Both steps: review, then confirm, so the build actually starts. */
async function startPullRequestBuild() {
  const picker = await screen.findByLabelText("Backend to build");
  await waitFor(() => expect(picker).toHaveTextContent("CUDA (NVIDIA)"));
  await reviewPullRequest();
  fireEvent.click(screen.getByRole("button", { name: "Build this commit" }));
  await waitFor(() => expect(mocked.rtInstallPr).toHaveBeenCalledWith("cuda", "27342", PREVIEW.commit));
}

describe("RuntimesPanel pull-request builds", () => {
  it('reports an active runtime operation to its enclosing settings modal', async () => {
    mocked.providerCatalog.mockResolvedValue([{ id: 'vllm', engine: 'vLLM', server: 'vllm', availability: { supported: true, detail: '' }, options: [] }]);
    let finish!: () => void;
    mocked.providerInstall.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    const onBusyChange = vi.fn();
    render(<I18nProvider initialLocale="en"><RuntimesPanel store={store} engineRequest={{ provider: 'vllm', revision: 1 }} onBusyChange={onBusyChange} /></I18nProvider>);
    const install = await screen.findByRole('button', { name: 'Install vLLM' });
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    fireEvent.click(install);
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(true));
    await act(async () => { finish(); });
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false));
  });
  it('locks runtime changes while a session command is pending before the native status poll catches up', async () => {
    mocked.providerCatalog.mockResolvedValue([{ id: 'vllm', engine: 'vLLM', server: 'vllm', availability: { supported: true, detail: '' }, options: [] }]);
    const selectedStore = { ...store, cfg: { active_provider: 'vllm' } } as unknown as AppStore;
    render(<I18nProvider initialLocale="en"><RuntimesPanel store={selectedStore} engineRequest={{ provider: 'vllm', revision: 1 }} /></I18nProvider>);
    const install = await screen.findByRole('button', { name: 'Install vLLM' });
    expect(install).toBeEnabled();
    let release!: () => void;
    let command!: Promise<void>;
    act(() => { command = withSessionTransition(() => new Promise<void>(resolve => { release = resolve; })); });
    try {
      expect(install).toBeDisabled();
      expect(screen.getByText('Unload all model sessions before changing or transferring runtimes.')).toBeVisible();
    } finally {
      await act(async () => { release(); await command; });
    }
    await waitFor(() => expect(install).toBeEnabled());
  });

  it.each(['running', 'starting', 'stopping'])('locks Python runtime operations during the default model %s state', async state => {
    mocked.providerCatalog.mockResolvedValue([{ id: 'vllm', engine: 'vLLM', server: 'vllm', availability: { supported: true, detail: '' }, options: [] }]);
    const selectedStore = { ...store, cfg: { active_provider: 'vllm' }, status: { state } } as unknown as AppStore;
    render(<I18nProvider initialLocale="en"><RuntimesPanel store={selectedStore} engineRequest={{ provider: 'vllm', revision: 1 }} /></I18nProvider>);
    expect(await screen.findByRole('button', { name: 'Install vLLM' })).toBeDisabled();
    expect(screen.getByText('Unload all model sessions before changing or transferring runtimes.')).toBeVisible();
  });

  it('keeps runtime changes locked for a named session when the default model is stopped, then unlocks after it stops', async () => {
    mocked.sessionSummaryList.mockResolvedValue([{ id: 'synthetic-named-session', state: 'stopping' }]);
    mocked.providerCatalog.mockResolvedValue([{ id: 'vllm', engine: 'vLLM', server: 'vllm', availability: { supported: true, detail: '' }, options: [] }]);
    const selectedStore = { ...store, cfg: { active_provider: 'vllm' } } as unknown as AppStore;
    render(<I18nProvider initialLocale="en"><RuntimesPanel store={selectedStore} engineRequest={{ provider: 'vllm', revision: 1 }} /></I18nProvider>);
    const install = await screen.findByRole('button', { name: 'Install vLLM' });
    await waitFor(() => expect(install).toBeDisabled());
    mocked.sessionSummaryList.mockResolvedValue([{ id: 'synthetic-named-session', state: 'stopped' }]);
    notifySessionStatusChanged();
    await waitFor(() => expect(install).toBeEnabled());
    expect(screen.queryByText('Unload all model sessions before changing or transferring runtimes.')).not.toBeInTheDocument();
  });

  it('follows a model editor engine request independently of the saved execution engine', async () => {
    mocked.providerCatalog.mockResolvedValue([{ id: 'vllm', engine: 'vLLM', server: 'vllm', availability: { supported: true, detail: '' }, options: [] }]);
    try {
      render(<I18nProvider initialLocale="en"><RuntimesPanel store={store} engineRequest={{ provider: 'vllm', revision: 1 }} /></I18nProvider>);
      expect(await screen.findByRole('button', { name: 'Install vLLM' })).toBeVisible();
      expect(screen.getByRole('heading', { name: 'vLLM' })).toBeVisible();
      expect(mocked.rtLatest).not.toHaveBeenCalled();
      expect(mocked.rtList).not.toHaveBeenCalled();
    } finally { mocked.providerCatalog.mockResolvedValue([]); }
  });
  it.each(['vllm', 'mlx-vlm'] as const)('keeps a saved %s engine in the neutral inventory until it is opened, without reading native releases or changing execution', async provider => {
    const updateConfig = vi.fn();
    const selectedStore = { ...store, cfg: { active_provider: provider, active_runtime: 'synthetic-runtime' }, updateConfig } as unknown as AppStore;
    mocked.providerCatalog.mockResolvedValue(BUILTINS.map(item => ({ ...item, availability: { supported: true, detail: '' } })));
    render(<I18nProvider initialLocale="en"><RuntimesPanel store={selectedStore} /></I18nProvider>);
    const engine = provider === 'vllm' ? 'vLLM' : 'MLX';
    fireEvent.click(await screen.findByRole('button', { name: engine }));
    expect(await screen.findByRole('button', { name: `Install ${engine}` })).toBeVisible();
    expect(screen.getByRole('heading', { name: engine })).toHaveFocus();
    expect(screen.queryByText('Backend to build')).not.toBeInTheDocument();
    expect(screen.queryByText('Show all backends')).not.toBeInTheDocument();
    expect(mocked.rtLatest).not.toHaveBeenCalled();
    expect(mocked.rtList).not.toHaveBeenCalled();
    expect(updateConfig).not.toHaveBeenCalled();
  });
  it("groups installed runtimes at row-update time after the published inventory can change", async () => {
    localStorage.setItem("aiolm.show-all-backends.v1", "1");
    const installed = [{ backend: "cuda", build: "b10638", dir: "C:/runtimes/cuda-b10638", size_mb: 512 }] satisfies api.InstalledRuntime[];
    let releaseLatest!: () => void;
    const latestReady = new Promise<void>(resolve => { releaseLatest = resolve; });
    mocked.rtList.mockResolvedValue(installed);
    mocked.rtLatest.mockImplementation(async (backend: string) => {
      await latestReady;
      return { build: "b10638", file_name: `llama-b10638-bin-win-${backend}-x64.zip`, url: "https://example.invalid/runtime.zip" };
    });

    renderPanel();
    await waitFor(() => expect(mocked.rtLatest).toHaveBeenCalledTimes(7));
    installed.push({ backend: "cpu", build: "b20638", dir: "C:/runtimes/cpu-b20638", size_mb: 256 });
    await act(async () => { releaseLatest(); await latestReady; });

    const cpuSection = (await screen.findByRole("heading", { name: "CPU-only" })).closest("section");
    expect(cpuSection).not.toBeNull();
    expect(within(cpuSection as HTMLElement).getByText("b20638")).toBeVisible();
  });

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocked.providerCatalog.mockResolvedValue(BUILTINS);
    mocked.providerRuntimes.mockResolvedValue([]);
    mocked.sessionSummaryList.mockResolvedValue([]);
    vi.mocked(runtimeAuto.runtimeAutoDiscover).mockReset().mockResolvedValue({ candidates: [], warnings: [], truncated: false });
    vi.mocked(runtimeAuto.runtimeAutoInspect).mockReset();
    vi.mocked(runtimeAuto.runtimeAutoConnect).mockReset();
    installedNewestCuda();
    mocked.deviceProfile.mockResolvedValue(NVIDIA_REPORT);
    mocked.onRuntimeProgress.mockResolvedValue(() => undefined);
    mocked.rtCancel.mockResolvedValue(undefined);
    mocked.rtExport.mockResolvedValue({
      path: "C:/exports/runtime.zip",
      backend: "cuda",
      build: "b10638",
      archive_sha256: "a".repeat(64),
      bytes: 1024,
    } satisfies api.RuntimeBundleInfo);
    mocked.rtImport.mockResolvedValue({
      build: "pr27342",
      backend: "cpu",
      dir: "C:/runtimes/pr27342-cpu",
      size_mb: 512,
    } satisfies api.InstalledRuntime);
    mocked.rtPrPreview.mockResolvedValue(PREVIEW);
    // A build that never settles keeps the panel in its busy state.
    mocked.rtInstallPr.mockImplementation(() => new Promise(() => undefined));
  });

  it('keeps one CPU install owner when another backend and import are clicked before React commits', async () => {
    let finish!: (value: api.InstalledRuntime) => void;
    mocked.rtInstall.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    renderPanel();
    fireEvent.click(await screen.findByRole('switch', { name: 'Show all backends' }));
    const cpu = await screen.findByRole('button', { name: 'Install b10638: CPU-only' });
    const vulkan = screen.getByRole('button', { name: 'Install b10638: Vulkan' });
    const importBundle = screen.getByRole('button', { name: 'Import runtime ZIP' });
    act(() => { fireEvent.click(cpu); fireEvent.click(vulkan); fireEvent.click(importBundle); });
    expect(mocked.rtInstall).toHaveBeenCalledTimes(1);
    expect(mocked.rtInstall).toHaveBeenCalledWith('cpu', 'b10638');
    expect(mocked.rtImport).not.toHaveBeenCalled();
    const owner = getTaskSnapshot().find(task => task.id === 'runtime-operation')!;
    expect(owner.label).toBe('llama.cpp · CPU-only · b10638');
    expect(owner.downloadKind).toBe('runtime');
    const report = defined(vi.mocked(api.onRuntimeProgress).mock.calls[0])[0];
    act(() => { report({ backend: 'cpu', build: 'b10638', phase: 'downloading', received: 512, total: 1024 }); });
    expect(screen.getByRole('progressbar', { name: 'cpu installed builds' })).toHaveAttribute('value', '50');
    expect(screen.getAllByRole('button', { name: 'Cancel install' })).toHaveLength(1);
    expect(vulkan).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(vulkan);
    expect(screen.getByRole('alert')).toHaveTextContent('Another runtime operation is in progress');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel install' }));
    await waitFor(() => expect(mocked.rtCancel).toHaveBeenCalledOnce());
    expect(getTaskSnapshot().find(task => task.id === owner.id)?.cancel).toBe(owner.cancel);
    await act(async () => finish({ backend: 'cpu', build: 'b10638', dir: '/synthetic/cpu', size_mb: 1 }));
    await waitFor(() => expect(getTaskSnapshot().find(task => task.id === owner.id)?.state).toBe('completed'));
    expect(screen.queryByRole('button', { name: 'Cancel install' })).not.toBeInTheDocument();
  });

  it.each(['completed', 'cancelled', 'failed'] as const)('releases the install row after %s so another backend can start', async outcome => {
    let finish!: (value: api.InstalledRuntime) => void;
    let fail!: (cause: Error) => void;
    mocked.rtInstall.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }))
      .mockImplementationOnce(() => new Promise(() => undefined));
    renderPanel();
    fireEvent.click(await screen.findByRole('switch', { name: 'Show all backends' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Install b10638: CPU-only' }));
    expect(screen.getByRole('button', { name: 'Cancel install' })).toBeEnabled();
    if (outcome === 'cancelled') fireEvent.click(screen.getByRole('button', { name: 'Cancel install' }));
    await act(async () => {
      if (outcome === 'completed') finish({ backend: 'cpu', build: 'b10638', dir: '/synthetic/cpu', size_mb: 1 });
      else fail(new IpcError(outcome === 'cancelled' ? 'cancelled' : 'internal', outcome === 'cancelled' ? 'runtime install cancelled' : 'synthetic install failure'));
    });
    await waitFor(() => expect(getTaskSnapshot().find(task => task.id === 'runtime-operation')?.state).toBe(outcome));
    expect(screen.queryByRole('button', { name: 'Cancel install' })).not.toBeInTheDocument();
    const next = screen.getByRole('button', { name: 'Install b10638: Vulkan' });
    expect(next).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(next);
    expect(mocked.rtInstall).toHaveBeenCalledTimes(2);
    expect(mocked.rtInstall).toHaveBeenLastCalledWith('vulkan', 'b10638');
    expect(getTaskSnapshot().find(task => task.id === 'runtime-operation')).toMatchObject({ state: 'running', label: 'llama.cpp · Vulkan · b10638', downloadKind: 'runtime' });
  });

  it('does not let a late install completion finish a replacement runtime task', async () => {
    let finish!: (value: api.InstalledRuntime) => void;
    mocked.rtInstall.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    renderPanel();
    fireEvent.click(await screen.findByRole('switch', { name: 'Show all backends' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Install b10638: Vulkan' }));
    const cancelReplacement = vi.fn(async () => undefined);
    act(() => { registerTask({ id: 'runtime-operation', kind: 'runtime', label: 'Synthetic replacement runtime', phase: 'downloading', state: 'cancelling', interruptible: true, cancel: cancelReplacement }); });
    await act(async () => finish({ backend: 'vulkan', build: 'b10638', dir: '/synthetic/vulkan', size_mb: 1 }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel install' })).not.toBeInTheDocument());
    expect(getTaskSnapshot().find(task => task.id === 'runtime-operation')).toMatchObject({
      label: 'Synthetic replacement runtime', state: 'cancelling', cancel: cancelReplacement,
    });
  });

  it("keeps one backend cancel action for a PR build when advanced settings are collapsed", async () => {
    renderPanel();
    await screen.findByRole("heading", { name: "Install a llama.cpp PR build" });
    await startPullRequestBuild();

    const advanced = screen.getByText("Advanced").closest("details")!;
    fireEvent.click(advanced.querySelector("summary")!);
    expect(advanced).toHaveAttribute("open");
    fireEvent.click(advanced.querySelector("summary")!);
    expect(advanced).not.toHaveAttribute("open");
    const cancel = await screen.findByRole("button", { name: "Cancel build" });
    expect(cancel.closest("details")).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel install" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove: CUDA (NVIDIA) b10638" })).toBeDisabled();
    fireEvent.click(cancel);
    await waitFor(() => expect(mocked.rtCancel).toHaveBeenCalledTimes(1));
  });

  it("replaces the refresh action with one retry after a runtime lookup failure", async () => {
    mocked.rtList.mockRejectedValueOnce(new Error("catalog unavailable"));
    renderPanel();
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByRole("alert")).toHaveTextContent("catalog unavailable");
    expect(screen.queryByRole("button", { name: "Refresh available versions" })).not.toBeInTheDocument();
    fireEvent.click(retry);
    await waitFor(() => expect(mocked.rtList).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("button", { name: "Refresh available versions" })).toBeEnabled();
    expect(mocked.rtLatest).toHaveBeenCalledWith("cuda", true);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not fire a second cancel while the first is still in flight", async () => {
    let releaseCancel: () => void = () => undefined;
    mocked.rtCancel.mockImplementation(() => new Promise<void>((resolve) => { releaseCancel = () => resolve(); }));
    renderPanel();
    await screen.findByRole("heading", { name: "Install a llama.cpp PR build" });
    await startPullRequestBuild();

    const cancel = await screen.findByRole("button", { name: "Cancel build" });
    fireEvent.click(cancel);
    await waitFor(() => expect(mocked.rtCancel).toHaveBeenCalledTimes(1));
    const cancelling = await screen.findAllByRole("button", { name: "Cancelling" });
    expect(cancelling).toHaveLength(1);
    for (const button of cancelling) expect(button).toBeDisabled();
    fireEvent.click(defined(cancelling[0]));
    releaseCancel();
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel build" })).toBeEnabled());
    expect(mocked.rtCancel).toHaveBeenCalledTimes(1);
  });

  it("offers PR builds for supported source backends and marks unsupported ones", async () => {
    renderPanel();
    const picker = await screen.findByLabelText("Backend to build");
    fireEvent.click(picker);
    for (const backend of ["CPU-only", "Vulkan", "CUDA (NVIDIA)", "ROCm (AMD)"]) {
      expect(screen.getByRole("option", { name: backend })).toHaveAttribute("aria-disabled", "false");
    }
    for (const backend of ["SYCL", "OpenVINO"]) {
      expect(screen.getByRole("option", { name: new RegExp(backend + ".*not buildable here") })).toHaveAttribute("aria-disabled", "true");
    }
    expect(mocked.rtInstallPr).not.toHaveBeenCalled();
  });

  it("imports a portable runtime without invoking a local build", async () => {
    renderPanel();
    await screen.findByRole("heading", { name: "Portable runtime bundles" });
    fireEvent.click(screen.getByRole("button", { name: "Import runtime ZIP" }));
    await waitFor(() => expect(mocked.rtImport).toHaveBeenCalledTimes(1));
    expect(mocked.rtInstallPr).not.toHaveBeenCalled();
  });

  it("keeps bundle cancellation available outside collapsed advanced settings", async () => {
    mocked.rtImport.mockImplementation(() => new Promise(() => undefined));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Import runtime ZIP" }));
    await waitFor(() => expect(mocked.rtImport).toHaveBeenCalledTimes(1));
    const advanced = screen.getByText("Advanced").closest("details")!;
    fireEvent.click(advanced.querySelector("summary")!);
    expect(advanced).toHaveAttribute("open");
    fireEvent.click(advanced.querySelector("summary")!);
    expect(advanced).not.toHaveAttribute("open");
    const cancel = screen.getByRole("button", { name: "Cancel operation" });
    expect(cancel.closest("details")).toBeNull();
    fireEvent.click(cancel);
    await waitFor(() => expect(mocked.rtCancel).toHaveBeenCalledTimes(1));
  });

  it("keeps a filtered backend visible while its PR build can be cancelled", async () => {
    renderPanel();
    const picker = await screen.findByLabelText("Backend to build");
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole("option", { name: "CPU-only" }));
    await reviewPullRequest("cpu");
    expect(screen.queryByRole("heading", { name: "CPU-only" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Build this commit" }));
    await waitFor(() => expect(mocked.rtInstallPr).toHaveBeenCalledWith("cpu", "27342", PREVIEW.commit));
    expect(screen.getByRole("heading", { name: "CPU-only" })).toBeInTheDocument();
    const cancel = screen.getByRole("button", { name: "Cancel build" });
    expect(cancel.closest("details")).toBeNull();
    fireEvent.click(cancel);
    await waitFor(() => expect(mocked.rtCancel).toHaveBeenCalledTimes(1));
  });

  it("offers export for each installed runtime", async () => {
    renderPanel();
    const advanced = (await screen.findByText("Advanced")).closest("details")!;
    fireEvent.click(advanced.querySelector("summary")!);
    const exports = await screen.findByRole('group', { name: 'Export runtime' });
    const exportButton = within(exports).getByRole("button", { name: "Export runtime: cuda b10638" });
    expect(exportButton).toBeEnabled();
    fireEvent.click(exportButton);
    await waitFor(() => expect(mocked.rtExport).toHaveBeenCalledWith("cuda", "b10638"));
  });

  it('keeps installed runtime export controls named and disabled while a model is running', async () => {
    const runningStore = { ...store, status: { state: 'running' } } as AppStore;
    render(<I18nProvider initialLocale="en"><RuntimesPanel store={runningStore} engineRequest={LLAMA_REQUEST} /></I18nProvider>);
    const advanced = (await screen.findByText("Advanced")).closest("details")!;
    fireEvent.click(advanced.querySelector("summary")!);
    const exports = await screen.findByRole('group', { name: 'Export runtime' });
    const exportButton = within(exports).getByRole('button', { name: 'Export runtime: cuda b10638' });
    expect(exportButton).toBeDisabled();
    expect(exportButton).toHaveAttribute('title', 'Unload the model before changing runtimes.');
    fireEvent.click(exportButton);
    expect(mocked.rtExport).not.toHaveBeenCalled();
  });

  it("shows who wrote the code and where it comes from before building it", async () => {
    renderPanel();
    await reviewPullRequest();

    // The PR number the user typed says nothing about any of this, so all of
    // it has to be on screen before they can agree to compile it.
    expect(screen.getByText(PREVIEW.commit)).toBeInTheDocument();
    expect(screen.getByText("contributor")).toBeInTheDocument();
    expect(screen.getByText("contributor/llama.cpp")).toBeInTheDocument();
    expect(screen.getByText("feature-branch")).toBeInTheDocument();
    expect(screen.getByText(/not from ggml-org\/llama\.cpp/)).toBeInTheDocument();
    // Nothing is downloaded or built until the user confirms.
    expect(mocked.rtInstallPr).not.toHaveBeenCalled();
  });

  it("discloses when a matching prebuilt PR artifact removes the toolchain requirement", async () => {
    mocked.rtPrPreview.mockResolvedValue({
      ...PREVIEW,
      artifact: {
        name: "aiolm-pr27342-cuda-win-x64.zip",
        sha256: "b".repeat(64),
        bytes: 128 * 1024 * 1024,
      },
    } satisfies api.PullRequestPreview);
    renderPanel();
    await reviewPullRequest();
    expect(screen.getByText(/matching prebuilt artifact is available/)).toBeInTheDocument();
    expect(screen.getByText(/does not need CMake/)).toBeInTheDocument();
  });

  it("builds nothing when the confirmation is dismissed", async () => {
    renderPanel();
    await reviewPullRequest();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(confirmDialogOpen()).toBe(false));
    expect(mocked.rtInstallPr).not.toHaveBeenCalled();
  });

  it("sends the confirmed head commit, not just the PR number", async () => {
    renderPanel();
    await startPullRequestBuild();
    // The backend re-resolves the PR and refuses anything but this commit, so
    // a force-push between the dialog and the build cannot ride in on it.
    expect(mocked.rtInstallPr).toHaveBeenCalledWith("cuda", "27342", PREVIEW.commit);
  });

  it("reports a pull request that cannot be resolved without starting a build", async () => {
    mocked.rtPrPreview.mockRejectedValue(new Error("GitHub API 404"));
    renderPanel();
    const input = await screen.findByLabelText("PR number or URL");
    fireEvent.change(input, { target: { value: "27342" } });
    fireEvent.click(screen.getByRole("button", { name: "Review PR" }));
    await screen.findByText(/Could not resolve that pull request/);
    expect(confirmDialogOpen()).toBe(false);
    expect(mocked.rtInstallPr).not.toHaveBeenCalled();
  });

  it("names every pull request state that changes what the code is", async () => {
    // The backend decides which advisories apply; the dialog must render each
    // of them rather than silently dropping one it has no branch for.
    mocked.rtPrPreview.mockResolvedValue({
      ...PREVIEW,
      state: "closed",
      draft: true,
      advisories: ["draft", "closed", "fork", "no-head-ref"],
    } satisfies api.PullRequestPreview);
    renderPanel();
    await reviewPullRequest();

    expect(screen.getByText(/still a draft/)).toBeInTheDocument();
    expect(screen.getByText(/closed without being merged/)).toBeInTheDocument();
    expect(screen.getByText(/not from ggml-org\/llama\.cpp/)).toBeInTheDocument();
    expect(screen.getByText(/no longer has a head branch/)).toBeInTheDocument();
  });

  it("says a merged pull request is already upstream instead of calling it closed", async () => {
    mocked.rtPrPreview.mockResolvedValue({ ...PREVIEW, state: "merged", advisories: ["merged"] } satisfies api.PullRequestPreview);
    renderPanel();
    await reviewPullRequest();
    expect(screen.getByText(/already been merged upstream/)).toBeInTheDocument();
    expect(screen.queryByText(/closed without being merged/)).not.toBeInTheDocument();
  });

  it("warns about nothing when an ordinary open upstream PR is reviewed", async () => {
    mocked.rtPrPreview.mockResolvedValue({
      ...PREVIEW,
      repository: "ggml-org/llama.cpp",
      fork: false,
      advisories: [],
    } satisfies api.PullRequestPreview);
    renderPanel();
    await reviewPullRequest();
    expect(screen.queryByText(/still a draft/)).not.toBeInTheDocument();
    expect(screen.queryByText(/not from ggml-org\/llama\.cpp/)).not.toBeInTheDocument();
  });


  it("hides the CUDA architecture note for a backend that has no CUDA kernels", async () => {
    renderPanel();
    const picker = await screen.findByLabelText("Backend to build");
    fireEvent.click(picker); fireEvent.click(screen.getByRole("option", { name: "CPU-only" }));
    const input = await screen.findByLabelText("PR number or URL");
    fireEvent.change(input, { target: { value: "27342" } });
    fireEvent.click(screen.getByRole("button", { name: "Review PR" }));
    await waitFor(() => expect(confirmDialogOpen()).toBe(true));
    expect(screen.queryByText(/AIOLM_CUDA_ARCHITECTURES/)).not.toBeInTheDocument();
    expect(screen.getByText(/Installs as pr27342-cpu/)).toBeInTheDocument();
  });

  it("binds progress to the confirmed backend when the picker changes", async () => {
    let emitProgress: ((progress: api.DownloadProgress) => void) | undefined;
    mocked.onRuntimeProgress.mockImplementation(async (callback: (progress: api.DownloadProgress) => void) => {
      emitProgress = callback;
      return () => undefined;
    });
    const view = renderPanel();
    await startPullRequestBuild();
    await waitFor(() => expect(emitProgress).toBeTypeOf("function"));

    await act(async () => {
      emitProgress?.({ backend: "cuda", build: "pr27342", phase: "building", received: 50, total: 100 });
    });
    expect(screen.getAllByText("Building")).toHaveLength(2);

    // A build locks the picker; progress stays bound to its confirmed backend.
    const lockedPicker = await screen.findByLabelText("Backend to build");
    expect(lockedPicker).toBeDisabled();
    fireEvent.keyDown(lockedPicker, { key: "ArrowDown" });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(screen.getAllByText("Building")).toHaveLength(2);

    // App models tab navigation by keeping the panel mounted and toggling its
    // active/hidden state. The native listener and build state must survive
    // that transition.
    view.rerender(createElement(I18nProvider, { initialLocale: "en", children: createElement(RuntimesPanel, { store, active: false, engineRequest: LLAMA_REQUEST }) }));
    expect(screen.getAllByText("Building")).toHaveLength(2);

    // A progress event for another backend must not replace the pinned
    // section progress either.
    await act(async () => {
      emitProgress?.({ backend: "cpu", build: "pr27342", phase: "configuring", received: 20, total: 100 });
    });
    expect(screen.getAllByText("Building")).toHaveLength(2);
    expect(screen.queryByText("Configuring")).not.toBeInTheDocument();
  });

  it("uses the picker value that was selected before confirmation", async () => {
    renderPanel();
    const picker = await screen.findByLabelText("Backend to build");
    fireEvent.click(picker); fireEvent.click(screen.getByRole("option", { name: "CPU-only" }));
    await reviewPullRequest("cpu");
    fireEvent.click(screen.getByRole("button", { name: "Build this commit" }));
    await waitFor(() => expect(mocked.rtInstallPr).toHaveBeenCalledWith("cpu", "27342", PREVIEW.commit));
  });

  it("keeps the reviewed backend when the picker changes before confirmation", async () => {
    renderPanel();
    await reviewPullRequest();
    fireEvent.click(await screen.findByLabelText("Backend to build")); fireEvent.click(screen.getByRole("option", { name: "CPU-only" }));
    fireEvent.click(screen.getByRole("button", { name: "Build this commit" }));
    await waitFor(() => expect(mocked.rtInstallPr).toHaveBeenCalledWith("cuda", "27342", PREVIEW.commit));
  });

  it("reports which commit a rebuild displaced", async () => {
    mocked.rtInstallPr.mockResolvedValue({
      build: "pr27342",
      backend: "cuda",
      dir: "C:/runtimes/pr27342-cuda",
      size_mb: 512,
      source: { pull_request: 27342, repository: "contributor/llama.cpp", commit: PREVIEW.commit, archive_sha256: "", url: PREVIEW.url },
      replaced: { previous_commit: "fedcba9876543210fedcba9876543210fedcba98", previous_pull_request: 27342 },
    } satisfies api.InstalledRuntime);
    renderPanel();
    await startPullRequestBuild();
    // One directory per PR means the bytes behind an unchanged row name have
    // changed; the short commit that went away has to be named.
    await screen.findByText(/replacing the earlier build of commit fedcba9/);
  });

  it("reports a plain install when nothing was displaced", async () => {
    mocked.rtInstallPr.mockResolvedValue({
      build: "pr27342",
      backend: "cuda",
      dir: "C:/runtimes/pr27342-cuda",
      size_mb: 512,
      source: { pull_request: 27342, repository: "contributor/llama.cpp", commit: PREVIEW.commit, archive_sha256: "", url: PREVIEW.url },
    } satisfies api.InstalledRuntime);
    renderPanel();
    await startPullRequestBuild();
    await screen.findByText(/Installed CUDA \(NVIDIA\) from llama\.cpp PR #27342\./);
    expect(screen.queryByText(/replacing the earlier build/)).not.toBeInTheDocument();
  });

  it("keeps the confirmation closed and the panel idle after a cancelled build", async () => {
    mocked.rtInstallPr.mockRejectedValue(new IpcError("cancelled", "Build ended at the user's request"));
    renderPanel();
    await reviewPullRequest();
    fireEvent.click(screen.getByRole("button", { name: "Build this commit" }));
    await waitFor(() => expect(mocked.rtInstallPr).toHaveBeenCalledOnce());
    // A cancelled build is the user's own action: no failure banner and no
    // confirmation notice, and the panel is ready for another attempt rather than stuck busy.
    await waitFor(() => expect(confirmDialogOpen()).toBe(false));
    expect(await screen.findByRole("button", { name: "Review PR" })).toBeEnabled();
    expect(screen.queryByText(/cancelled/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("removes another build while a download installs the newest one, but not the build being written", async () => {
    mocked.rtList.mockResolvedValue([
      { backend: "cuda", build: "b10000", dir: "C:/runtimes/cuda-b10000", size_mb: 512 },
      { backend: "cuda", build: "b10638", dir: "C:/runtimes/cuda-b10638-partial", size_mb: 1 },
    ]);
    mocked.rtLatest.mockImplementation(async (backend: string) => ({
      build: backend === "cuda" ? "b10638" : "b10000",
      file_name: `llama-bin-win--x64.zip`,
      url: "https://example.invalid/runtime.zip",
    }));
    mocked.rtUninstall.mockResolvedValue(undefined);
    renderPanel();
    // A download in progress, registered as the download center's resume does.
    registerTask({ id: "runtime-operation", kind: "runtime", downloadKind: "runtime", label: "llama.cpp · CUDA · b10638",
      interruptible: true, pausable: true, runtimeRef: { backend: "cuda", build: "b10638" }, cancel: () => undefined });
    const older = await screen.findByRole("button", { name: "Remove: CUDA (NVIDIA) b10000" });
    await waitFor(() => expect(older).not.toHaveAttribute("aria-disabled"));
    expect(older).toBeEnabled();
    const writing = screen.getByRole("button", { name: "Remove: CUDA (NVIDIA) b10638" });
    expect(writing).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(writing);
    expect(screen.getByRole("alert")).toHaveTextContent("Another runtime operation is in progress");
    fireEvent.click(older);
    fireEvent.click(await screen.findByRole("button", { name: "Remove runtime" }));
    await waitFor(() => expect(mocked.rtUninstall).toHaveBeenCalledExactlyOnceWith("cuda", "b10000"));
  });

  it("keeps every build from removal while a runtime bundle is exported", async () => {
    registerTask({ id: "runtime-operation", kind: "runtime", label: "Export", interruptible: true, cancel: () => undefined });
    renderPanel();
    const remove = await screen.findByRole("button", { name: "Remove: CUDA (NVIDIA) b10638" });
    await waitFor(() => expect(remove).toHaveAttribute("aria-disabled", "true"));
    fireEvent.click(remove);
    expect(mocked.rtUninstall).not.toHaveBeenCalled();
  });

  it("installs and removes builds beside a loaded model, holding back only the build it runs from", async () => {
    mocked.rtList.mockResolvedValue([
      { backend: "cuda", build: "b10000", dir: "C:/runtimes/cuda-b10000", size_mb: 512 },
      { backend: "cuda", build: "b9000", dir: "C:/runtimes/cuda-b9000", size_mb: 512 },
    ]);
    mocked.rtLatest.mockImplementation(async (backend: string) => ({
      build: "b10638", file_name: `llama-b10638-bin-win-${backend}-x64.zip`, url: "https://example.invalid/runtime.zip",
    }));
    mocked.sessionSummaryList.mockResolvedValue([{ id: "default", name: "default", state: "running", runtime: { backend: "cuda", build: "b10000" } }]);
    mocked.rtUninstall.mockResolvedValue(undefined);
    mocked.rtInstall.mockImplementation(() => new Promise(() => undefined));
    const loaded = { ...store, status: { state: "running" } } as unknown as AppStore;
    render(createElement(I18nProvider, { initialLocale: "en", children: createElement(RuntimesPanel, { store: loaded, active: true, engineRequest: LLAMA_REQUEST }) }));

    const serving = await screen.findByRole("button", { name: "Remove: CUDA (NVIDIA) b10000" });
    await waitFor(() => expect(serving).toHaveAttribute("aria-disabled", "true"));
    fireEvent.click(serving);
    expect(screen.getByRole("alert")).toHaveTextContent("Unload the model using this runtime first.");

    const older = screen.getByRole("button", { name: "Remove: CUDA (NVIDIA) b9000" });
    expect(older).not.toHaveAttribute("aria-disabled");
    fireEvent.click(older);
    fireEvent.click(await screen.findByRole("button", { name: "Remove runtime" }));
    await waitFor(() => expect(mocked.rtUninstall).toHaveBeenCalledExactlyOnceWith("cuda", "b9000"));

    fireEvent.click(screen.getByRole("button", { name: "Install b10638: CUDA (NVIDIA)" }));
    expect(mocked.rtInstall).toHaveBeenCalledExactlyOnceWith("cuda", "b10638");
  });

  it.each(["starting", "stopping"])("holds installs and removals while the default model is %s", async state => {
    const transitioning = { ...store, status: { state } } as unknown as AppStore;
    render(createElement(I18nProvider, { initialLocale: "en", children: createElement(RuntimesPanel, { store: transitioning, active: true, engineRequest: LLAMA_REQUEST }) }));
    const remove = await screen.findByRole("button", { name: "Remove: CUDA (NVIDIA) b10638" });
    expect(remove).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(remove);
    expect(screen.getByRole("alert")).toHaveTextContent("A model is loading or unloading. Try again once it finishes.");
    fireEvent.click(screen.getByRole("switch", { name: "Show all backends" }));
    const install = await screen.findByRole("button", { name: "Install b10638: Vulkan" });
    expect(install).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(install);
    expect(mocked.rtInstall).not.toHaveBeenCalled();
    expect(mocked.rtUninstall).not.toHaveBeenCalled();
  });

  it("explains a removal the backend refuses because a model it had not reported yet uses the build", async () => {
    mocked.rtUninstall.mockRejectedValue(new IpcError("busy", "unload the model using this runtime before removing it", "runtime_in_use"));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Remove: CUDA (NVIDIA) b10638" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove runtime" }));
    // The coded refusal reads in the UI language, not as the native diagnostic.
    expect(await screen.findByText("Uninstall failed: Unload the model using this runtime first.")).toBeVisible();
  });

  it("removes the build the default execution uses after naming what loses its runtime", async () => {
    // The runtime a model launches with lives in its profile, so a build is no
    // longer withheld for being the one in use. Removing it clears it from
    // everything that named it, which the confirmation states before it runs.
    mocked.rtUninstall.mockResolvedValue(undefined);
    const loadConfig = vi.fn(async () => undefined);
    const configured = { ...store, loadConfig, cfg: {
      active_backend: "cuda", active_build: "b10638",
      settings_profiles: { version: 1, revision: 1, legacy_imported: true, default_profile_id: "profile-default",
        entries: [{ id: "profile-default", name: "Default", scope: "global", revision: 1,
          settings: { active_backend: "cuda", active_build: "b10638" } }],
        applied: {} },
    } } as unknown as AppStore;
    render(createElement(I18nProvider, { initialLocale: "en", children: createElement(RuntimesPanel, { store: configured, active: true, engineRequest: LLAMA_REQUEST }) }));

    fireEvent.click(await screen.findByRole("button", { name: "Remove: CUDA (NVIDIA) b10638" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("These use this runtime and will be left without one:");
    expect(dialog).toHaveTextContent("Default execution");
    expect(dialog).toHaveTextContent("Profile “Default”");
    fireEvent.click(screen.getByRole("button", { name: "Remove runtime" }));

    await waitFor(() => expect(mocked.rtUninstall).toHaveBeenCalledWith("cuda", "b10638"));
    // The backend cleared the runtime from the saved profiles, so the panel
    // reloads rather than keeping a selection that no longer exists.
    await waitFor(() => expect(loadConfig).toHaveBeenCalled());
  });
  it("surfaces a build failure without clearing the typed pull request", async () => {
    mocked.rtInstallPr.mockRejectedValue(new Error("CMake configuring failed with exit code: 1"));
    renderPanel();
    await startPullRequestBuild();
    await screen.findByText(/CMake configuring failed/);
    // The source stays so the user can fix the toolchain and retry.
    expect(await screen.findByLabelText("PR number or URL")).toHaveValue("27342");
  });
});

describe('saved profile shortcut omission', () => {
  it('omits the standalone model-settings profile shortcut card from the engine rail even when onOpenProfiles is provided', async () => {
    render(createElement(I18nProvider, { initialLocale: 'ko', children: createElement(RuntimesPanel, { store, onOpenProfiles: vi.fn() }) }));
    await waitFor(() => expect(mocked.providerCatalog).toHaveBeenCalled());
    expect(document.querySelector('.runtime-profiles-link')).toBeNull();
  });
});

describe('neutral inference engine inventory', () => {
  const SYNTHETIC = { id: 'custom.synthetic', engine: 'Synthetic', server: 'openai-v1', kind: 'external-process', availability: { supported: true, detail: '' }, options: [] } satisfies api.ProviderDescription;
  const SYNTHETIC_RUNTIME = { provider: 'custom.synthetic', id: 'build-1', engine: 'Synthetic', server: 'openai-v1', accelerator: 'external', installation: 'registered', location: '/synthetic/engine', available: true, problems: [] } satisfies api.RuntimeInstance;
  const panel = (props: Partial<Parameters<typeof RuntimesPanel>[0]> = {}) =>
    <I18nProvider initialLocale="en"><RuntimesPanel store={store} {...props} /></I18nProvider>;

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocked.providerCatalog.mockResolvedValue(BUILTINS);
    mocked.providerRuntimes.mockResolvedValue([]);
    mocked.sessionSummaryList.mockResolvedValue([]);
    vi.mocked(runtimeAuto.runtimeAutoDiscover).mockReset().mockResolvedValue({ candidates: [], warnings: [], truncated: false });
    vi.mocked(runtimeAuto.runtimeAutoInspect).mockReset();
    vi.mocked(runtimeAuto.runtimeAutoConnect).mockReset();
    installedNewestCuda();
    mocked.deviceProfile.mockResolvedValue(NVIDIA_REPORT);
    mocked.onRuntimeProgress.mockResolvedValue(() => undefined);
  });

  it('keeps the focused Add action usable when an empty inventory finishes loading', async () => {
    vi.mocked(api.providerRuntimes).mockResolvedValueOnce([]);
    render(panel());
    const add = screen.getByRole('button', { name: 'Add inference engine' });
    add.focus();
    await screen.findByRole('heading', { name: 'Add an inference engine' });
    expect(add).toHaveFocus();
    fireEvent.click(add);
    expect(await screen.findByRole('button', { name: 'Find running engines' })).toBeEnabled();
  });

  it('explains which starting named session blocks Add and offers Library without mutating engines', async () => {
    mocked.sessionSummaryList.mockResolvedValue([{ id: 'translation', name: 'Translation worker', state: 'starting' }]);
    const onOpenLibrary = vi.fn();
    render(panel({ onOpenLibrary }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add inference engine' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Find running engines' })).toBeDisabled());
    expect(screen.getByText(/Model sessions are running, starting, or stopping/)).toBeVisible();
    expect(screen.getByText('Translation worker')).toBeVisible();
    expect(screen.getByText(/Open Library to stop or cancel/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Open Library' }));
    expect(onOpenLibrary).toHaveBeenCalledOnce();
    expect(runtimeAuto.runtimeAutoDiscover).not.toHaveBeenCalled();
    mocked.sessionSummaryList.mockResolvedValue([]);
    notifySessionStatusChanged();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Find running engines' })).toBeEnabled());
    expect(screen.queryByText(/Model sessions are running, starting, or stopping/)).not.toBeInTheDocument();
  });

  it('explains the lifecycle lock before a session appears in polling', async () => {
    let release!: () => void;
    let command!: Promise<void>;
    render(panel());
    act(() => { command = withSessionTransition(() => new Promise<void>(resolve => { release = resolve; })); });
    try {
      fireEvent.click(await screen.findByRole('button', { name: 'Add inference engine' }));
      expect(screen.getByRole('button', { name: 'Find running engines' })).toBeDisabled();
      expect(screen.getByText(/Model sessions are running, starting, or stopping/)).toBeVisible();
      expect(screen.getByText(/Open Library to stop or cancel/)).toBeVisible();
    } finally {
      await act(async () => { release(); await command; });
    }
    await waitFor(() => expect(screen.getByRole('button', { name: 'Find running engines' })).toBeEnabled());
  });

  it('distinguishes an owned runtime operation from a session lock in Add', async () => {
    render(panel());
    act(() => { registerTask({ id: 'runtime-operation', kind: 'runtime', label: 'Synthetic CPU installation', interruptible: true }); });
    fireEvent.click(await screen.findByRole('button', { name: 'Add inference engine' }));
    expect(screen.getByRole('button', { name: 'Find running engines' })).toBeDisabled();
    expect(screen.getByText(/Another engine operation is in progress/)).toBeVisible();
    expect(screen.getByText(/Wait for it to finish or cancel it/)).toBeVisible();
    expect(screen.queryByText(/Model sessions are running, starting, or stopping/)).not.toBeInTheDocument();
    expect(runtimeAuto.runtimeAutoDiscover).not.toHaveBeenCalled();
  });

  it('refreshes a published engine without announcing success and keeps real sibling locks during help-only recovery', async () => {
    vi.mocked(runtimeHelp.entrypointHelpDiscover).mockReset().mockResolvedValue(HELP_RESULT);
    vi.mocked(runtimeHelp.entrypointManifestPreview).mockReset().mockResolvedValue(REGISTERED);
    let finish!: (value: runtimeHelp.RegisteredManifest) => void;
    vi.mocked(runtimeHelp.runtimeEntrypointRegister).mockReset()
      .mockImplementationOnce(async submitted => {
        mocked.providerCatalog.mockResolvedValue([...BUILTINS, SYNTHETIC]);
        mocked.providerRuntimes.mockResolvedValue([{ ...SYNTHETIC_RUNTIME, available: false }]);
        throw new runtimeHelp.EntrypointHelpPendingError({ version: 1, code: 'entrypoint_help_pending',
          engine_id: submitted.engine_id, runtime_id: submitted.runtime_id, fingerprint: submitted.help!.fingerprint, cause: 'Synthetic help storage refused' });
      })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const updateConfig = vi.fn(); const onBusyChange = vi.fn();
    const cfg = structuredClone(testConfig); const before = structuredClone(cfg);
    const view = render(panel({ store: { ...store, cfg, updateConfig }, onBusyChange }));
    try {
      fireEvent.click(await screen.findByRole('button', { name: 'Add inference engine' }));
      openManualRegistration();
      fireEvent.change(screen.getByLabelText('Engine ID (custom.*)'), { target: { value: 'custom.synthetic' } });
      fireEvent.change(screen.getByLabelText('Runtime ID'), { target: { value: 'build-1' } });
      fireEvent.change(screen.getByLabelText('Executable or interpreter'), { target: { value: '/synthetic/python' } });
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      fireEvent.click(screen.getByRole('button', { name: 'Discover help' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      for (const [label, flag] of [['Model binding', '--model'], ['Port binding', '--port']]) {
        fireEvent.click(screen.getByRole('combobox', { name: `${label} Option from help` }));
        fireEvent.click(screen.getByRole('option', { name: flag }));
      }
      fireEvent.change(screen.getByLabelText('Compatibility check program'), { target: { value: '/synthetic/probe' } });
      fireEvent.change(screen.getByLabelText('Health path'), { target: { value: '/health' } });
      fireEvent.click(screen.getByRole('checkbox', { name: 'gguf' }));
      fireEvent.click(screen.getByRole('button', { name: 'Review registration details' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Register' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Retry saving help' })).toHaveAttribute('aria-disabled', 'false'));
      await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false));
      expect(screen.getByRole('button', { name: 'All inference engines' })).toBeEnabled();
      expect(mocked.providerCatalog).toHaveBeenCalledWith(true);
      expect(screen.queryByRole('group', { name: /is registered/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Open Synthetic' })).not.toBeInTheDocument();
      const submitted = defined(vi.mocked(runtimeHelp.runtimeEntrypointRegister).mock.calls[0])[0];
      const saved = structuredClone(submitted);
      expect(submitted.help).toEqual({ fingerprint: HELP_REPORT.identity.fingerprint, request: { program: null, args: ['--help'], scope: [] } });
      expect(runtimeHelp.runtimeEntrypointRegister).toHaveBeenLastCalledWith(submitted, { reportHelpPending: true });
      fireEvent.click(screen.getByRole('button', { name: 'All inference engines' }));
      expect(await screen.findByRole('button', { name: 'Synthetic' })).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Add inference engine' }));
      const retry = screen.getByRole('button', { name: 'Retry saving help' });
      expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
      expect(screen.getByText(/The engine was added, but its reviewed help could not be saved/)).toBeVisible();
      fireEvent.click(screen.getByText('Advanced: import registration file (manifest)'));
      fireEvent.change(screen.getByRole('textbox', { name: 'Registration file path (manifest)' }), { target: { value: '/synthetic/other.json' } });
      expect(screen.getByRole('button', { name: 'Probe & register' })).toBeEnabled();
      fireEvent.click(retry);
      await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(true));
      expect(screen.getByRole('button', { name: 'All inference engines' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Refresh list' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Probe & register' })).toBeDisabled();
      expect(retry).toBeEnabled(); expect(retry).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(retry); expect(runtimeHelp.runtimeEntrypointRegister).toHaveBeenCalledTimes(2);
      expect(vi.mocked(runtimeHelp.runtimeEntrypointRegister).mock.calls[1]).toEqual([saved, { reportHelpPending: true, resumeHelp: true }]);
      expect(defined(vi.mocked(runtimeHelp.runtimeEntrypointRegister).mock.calls[1])[0]).toBe(submitted);
      await act(async () => { finish(REGISTERED); });
      const success = await screen.findByRole('group', { name: 'Synthetic · build-1 is registered' });
      await waitFor(() => expect(success).toHaveFocus());
      expect(onBusyChange).toHaveBeenLastCalledWith(false);
      expect(runtimeHelp.runtimeEntrypointRegister).toHaveBeenCalledTimes(2);
      expect(runtimeHelp.entrypointHelpDiscover).toHaveBeenCalledOnce(); expect(runtimeHelp.entrypointManifestPreview).toHaveBeenCalledOnce();
      expect(mocked.runtimeAdapterRegister).not.toHaveBeenCalled();
      expect(submitted).toEqual(saved); expect(cfg).toEqual(before); expect(updateConfig).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Retry saving help' })).not.toBeInTheDocument();
    } finally { await act(async () => { finish?.(REGISTERED); }); view.unmount(); vi.mocked(runtimeHelp.runtimeEntrypointRegister).mockReset(); }
  });

  it('opens on the neutral inventory for a saved llama.cpp execution engine without reading llama releases or changing settings', async () => {
    const updateConfig = vi.fn();
    const saved = { ...store, cfg: { active_provider: 'llama.cpp', active_backend: 'cuda', active_build: 'b10638' }, updateConfig } as unknown as AppStore;
    render(panel({ store: saved }));
    expect(await screen.findByRole('button', { name: 'llama.cpp' })).toBeVisible();
    for (const name of ['MLX', 'vLLM']) expect(screen.getByRole('button', { name })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Add an inference engine' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Add inference engine' })).toBeVisible();
    expect(screen.getByText(/Start by finding a running engine or choosing an installation folder/)).toBeVisible();
    expect(screen.queryByRole('combobox', { name: 'Inference engine' })).not.toBeInTheDocument();
    expect(screen.queryByText('Backend to build')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Register an executable or entry point' })).not.toBeInTheDocument();
    expect(mocked.rtList).not.toHaveBeenCalled();
    expect(mocked.rtLatest).not.toHaveBeenCalled();
    expect(updateConfig).not.toHaveBeenCalled();
  });

  it('keeps manual registration and navigation locked until cancelled automatic discovery actually settles', async () => {
    let finish!: (result: runtimeAuto.RuntimeDiscovery) => void;
    vi.mocked(runtimeAuto.runtimeAutoDiscover).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const onBusyChange = vi.fn(); const updateConfig = vi.fn();
    const cfg = structuredClone(testConfig); const before = structuredClone(cfg);
    render(panel({ store: { ...store, cfg, updateConfig }, onBusyChange }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add inference engine' }));
    openManualRegistration();
    fireEvent.change(screen.getByLabelText('Engine ID (custom.*)'), { target: { value: 'custom.kept' } });
    fireEvent.change(screen.getByLabelText('Runtime ID'), { target: { value: 'kept-build' } });
    fireEvent.change(screen.getByLabelText('Executable or interpreter'), { target: { value: '/synthetic/kept-executable' } });
    fireEvent.click(screen.getByText('Advanced: import registration file (manifest)'));
    fireEvent.change(screen.getByRole('textbox', { name: 'Registration file path (manifest)' }), { target: { value: '/synthetic/kept-registration.json' } });

    fireEvent.click(screen.getByRole('button', { name: 'Find running engines' }));
    try {
      await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(true));
      expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Probe & register' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'All inference engines' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Refresh list' })).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(runtimeAuto.runtimeAutoCancel).toHaveBeenCalledOnce();
      expect(screen.getByRole('button', { name: 'All inference engines' })).toBeDisabled();
      expect(onBusyChange).toHaveBeenLastCalledWith(true);
    } finally {
      await act(async () => finish({ candidates: [], warnings: [], truncated: false }));
    }
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false));
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Probe & register' })).toBeEnabled();
    expect(screen.getByLabelText('Executable or interpreter')).toHaveValue('/synthetic/kept-executable');
    expect(screen.getByRole('textbox', { name: 'Registration file path (manifest)' })).toHaveValue('/synthetic/kept-registration.json');
    expect(cfg).toEqual(before); expect(updateConfig).not.toHaveBeenCalled();
    expect(screen.queryByRole('group', { name: /is registered/ })).not.toBeInTheDocument();
  });

  it('announces an automatic connection only after backend verification and leaves saved execution unchanged', async () => {
    const candidate: runtimeAuto.RuntimeCandidate = {
      id: 'synthetic-discovery', source: 'local_process', display_name: 'Unfamiliar executable', entrypoint_path: '/synthetic/service',
      command: { program: '/synthetic/service', args: [], argv_source: 'os_arguments' },
      endpoints: [{ host: '127.0.0.1', port: 43121 }], entrypoint_kind: 'native', state: 'needs_configuration', reasons: [],
    };
    const prepared: runtimeAuto.PreparedRuntimeConnection = {
      kind: 'attached', candidate, models: [{ id: 'synthetic-model', name: 'Model A' }], base_url: 'http://127.0.0.1:43121/v1',
      plan: 'synthetic-opaque-token', detail: 'Synthetic discovery evidence',
    };
    const connected: runtimeAuto.AutomaticRuntimeResult = {
      engine_id: 'custom.synthetic', runtime_id: 'build-1', display_name: 'Synthetic',
      mode: 'attached', checks: ['model-list'],
    };
    let finish!: (result: runtimeAuto.AutomaticRuntimeResult) => void;
    vi.mocked(runtimeAuto.runtimeAutoDiscover).mockResolvedValueOnce({ candidates: [candidate], warnings: [], truncated: false });
    vi.mocked(runtimeAuto.runtimeAutoInspect).mockResolvedValueOnce(prepared);
    vi.mocked(runtimeAuto.runtimeAutoConnect).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const updateConfig = vi.fn(); const onBusyChange = vi.fn();
    const cfg = structuredClone(testConfig); const before = structuredClone(cfg);
    render(panel({ store: { ...store, cfg, updateConfig }, onBusyChange }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add inference engine' }));
    expect(screen.getByRole('heading', { name: 'Connect an external inference engine' })).toHaveFocus();
    expect(openManualRegistration()).toHaveAttribute('open');
    // The advanced form remains available, but automatic setup needs none of its fields.
    fireEvent.click(screen.getByRole('button', { name: 'Find running engines' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled());
    expect(runtimeAuto.runtimeAutoInspect).toHaveBeenCalledExactlyOnceWith(candidate);
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    try {
      expect(runtimeAuto.runtimeAutoConnect).toHaveBeenCalledExactlyOnceWith(prepared);
      await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(true));
      expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
      expect(screen.queryByRole('group', { name: /is registered/ })).not.toBeInTheDocument();
    } finally {
      mocked.providerCatalog.mockResolvedValue([...BUILTINS, SYNTHETIC]);
      mocked.providerRuntimes.mockResolvedValue([SYNTHETIC_RUNTIME]);
      await act(async () => finish(connected));
    }
    const announcement = await screen.findByRole('group', { name: 'Synthetic · build-1 is registered' });
    await waitFor(() => expect(announcement).toHaveFocus());
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    expect(mocked.providerCatalog).toHaveBeenCalledWith(true);
    expect(runtimeHelp.runtimeEntrypointRegister).not.toHaveBeenCalled();
    expect(mocked.runtimeAdapterRegister).not.toHaveBeenCalled();
    expect(cfg).toEqual(before); expect(updateConfig).not.toHaveBeenCalled();
  });

  it('reloads config when connecting an automatic runtime replaces an existing runtime', async () => {
    const candidate: runtimeAuto.RuntimeCandidate = {
      id: 'synthetic-discovery', source: 'local_process', display_name: 'Unfamiliar executable', entrypoint_path: '/synthetic/service',
      command: { program: '/synthetic/service', args: [], argv_source: 'os_arguments' },
      endpoints: [{ host: '127.0.0.1', port: 43122 }], entrypoint_kind: 'native', state: 'needs_configuration', reasons: [],
    };
    const prepared: runtimeAuto.PreparedRuntimeConnection = {
      kind: 'attached', candidate, models: [{ id: 'synthetic-model', name: 'Model A' }], base_url: 'http://127.0.0.1:43122/v1',
      plan: 'synthetic-opaque-token', detail: 'Synthetic discovery evidence',
    };
    const loadConfig = vi.fn(async () => undefined);
    const localStore = { ...store, cfg: structuredClone(testConfig), loadConfig } as unknown as AppStore;
    vi.mocked(runtimeAuto.runtimeAutoDiscover).mockResolvedValueOnce({ candidates: [candidate], warnings: [], truncated: false });
    vi.mocked(runtimeAuto.runtimeAutoInspect).mockResolvedValueOnce(prepared);
    vi.mocked(runtimeAuto.runtimeAutoConnect).mockResolvedValueOnce({
      engine_id: 'custom.synthetic', runtime_id: 'build-1', display_name: 'Synthetic',
      mode: 'attached', checks: ['model-list'], replaced: [],
    });

    const first = render(panel({ store: localStore }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add inference engine' }));
    fireEvent.click(screen.getByRole('button', { name: 'Find running engines' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await screen.findByRole('group', { name: 'Synthetic · build-1 is registered' });
    expect(loadConfig).not.toHaveBeenCalled();
    first.unmount();

    vi.mocked(runtimeAuto.runtimeAutoDiscover).mockResolvedValueOnce({ candidates: [candidate], warnings: [], truncated: false });
    vi.mocked(runtimeAuto.runtimeAutoInspect).mockResolvedValueOnce(prepared);
    vi.mocked(runtimeAuto.runtimeAutoConnect).mockResolvedValueOnce({
      engine_id: 'custom.synthetic', runtime_id: 'build-2', display_name: 'Synthetic',
      mode: 'attached', checks: ['model-list'], replaced: ['connection-old'],
    });
    render(panel({ store: localStore }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add inference engine' }));
    fireEvent.click(screen.getByRole('button', { name: 'Find running engines' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await screen.findByRole('group', { name: 'Synthetic · build-2 is registered' });
    await waitFor(() => expect(loadConfig).toHaveBeenCalledOnce());
  });

  it('filters to a registered fourth engine, opens its own runtimes and returns focus to it in the kept search', async () => {
    mocked.providerCatalog.mockResolvedValue([...BUILTINS, SYNTHETIC]);
    mocked.providerRuntimes.mockResolvedValue([SYNTHETIC_RUNTIME]);
    render(panel());
    fireEvent.change(await screen.findByRole('searchbox', { name: "Search engines" }), { target: { value: 'synth' } });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'llama.cpp' })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Synthetic' }));
    expect(screen.getByRole('heading', { name: 'Synthetic' })).toHaveFocus();
    expect(screen.getByText(/Registered engine · openai-v1/)).toBeVisible();
    const runtimes = await screen.findByRole('group', { name: 'custom.synthetic · Runtime' });
    expect(within(runtimes).getByText('Runtime found')).toBeVisible();
    expect(within(runtimes).queryByText('Ready')).not.toBeInTheDocument();
    expect(within(runtimes).getByRole('button', { name: 'Remove' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Install vLLM' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Import Python runtime bundle' })).not.toBeInTheDocument();
    expect(mocked.rtList).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'All inference engines' }));
    expect(screen.getByRole('button', { name: 'Synthetic' })).toHaveFocus();
    expect(screen.getByRole('searchbox', { name: "Search engines" })).toHaveValue('synth');
    fireEvent.click(screen.getByRole('button', { name: 'Synthetic' }));
    mocked.providerCatalog.mockResolvedValue(BUILTINS);
    mocked.providerRuntimes.mockResolvedValue([]);
    act(() => notifyRuntimeInventoryChanged());
    expect(await screen.findByText(/This engine is no longer listed/)).toBeVisible();
    expect(screen.queryByText(/^(?:Built-in adapter|Registered engine · openai-v1)$/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'All inference engines' }));
    expect(screen.getByRole('searchbox', { name: "Search engines" })).toHaveValue('synth');
  });

  it('keeps llama.cpp installs, PR builds, portable bundles and hardware inside its adapter, and Python adapters inside theirs', async () => {
    render(panel());
    fireEvent.click(await screen.findByRole('button', { name: 'llama.cpp' }));
    expect(await screen.findByRole('button', { name: 'Remove: CUDA (NVIDIA) b10638' })).toBeVisible();
    expect(mocked.rtList).toHaveBeenCalled();
    expect(screen.getByLabelText('Backend to build')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import runtime ZIP' })).toBeInTheDocument();
    expect(screen.getAllByText(/Test GPU/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'All inference engines' }));
    fireEvent.click(screen.getByRole('button', { name: 'vLLM' }));
    expect(await screen.findByRole('button', { name: 'Install vLLM' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Import Python runtime bundle' })).toBeVisible();
    expect(screen.queryByLabelText('Backend to build')).not.toBeInTheDocument();
  });

  it('opens automatic connection first and keeps explicit manual values across back, inventory updates and busy help discovery', async () => {
    let finishHelp!: (value: [runtimeHelp.HelpReport, runtimeHelp.RuntimeDescriptor]) => void;
    vi.mocked(runtimeHelp.entrypointHelpDiscover).mockImplementation(() => new Promise(resolve => { finishHelp = resolve; }));
    render(panel());
    fireEvent.click(await screen.findByRole('button', { name: 'Add inference engine' }));
    expect(screen.getByRole('heading', { name: 'Connect an external inference engine' })).toHaveFocus();
    expect(screen.getByText('Advanced: configure the launch method manually').closest('details')).not.toHaveAttribute('open');
    expect(screen.getByText("Advanced: import registration file (manifest)").closest('details')).not.toHaveAttribute('open');
    openManualRegistration();
    fireEvent.change(screen.getByLabelText('Engine ID (custom.*)'), { target: { value: 'custom.synthetic' } });
    fireEvent.change(screen.getByLabelText('Runtime ID'), { target: { value: 'build-1' } });
    fireEvent.change(screen.getByLabelText('Executable or interpreter'), { target: { value: '/synthetic/python' } });
    const reads = mocked.providerCatalog.mock.calls.length;
    act(() => notifyRuntimeInventoryChanged());
    await waitFor(() => expect(mocked.providerCatalog.mock.calls.length).toBeGreaterThan(reads));
    expect(screen.getByLabelText('Engine ID (custom.*)')).toHaveValue('custom.synthetic');

    fireEvent.click(screen.getByRole('button', { name: 'All inference engines' }));
    expect(screen.getByRole('button', { name: 'Add inference engine' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Add inference engine' }));
    expect(screen.getByLabelText('Executable or interpreter')).toHaveValue('/synthetic/python');

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discover help' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'All inference engines' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeVisible();
    await act(async () => finishHelp(HELP_RESULT));
    await waitFor(() => expect(screen.getByRole('button', { name: 'All inference engines' })).toBeEnabled());
    expect(screen.getByText(/Discovered: 2 options/)).toBeVisible();
  });

  it('registers through the wizard, refreshes the inventory and offers explicit next actions without changing execution', async () => {
    const updateConfig = vi.fn();
    const onOpenProfiles = vi.fn();
    vi.mocked(runtimeHelp.entrypointManifestPreview).mockResolvedValue(REGISTERED);
    vi.mocked(runtimeHelp.runtimeEntrypointRegister).mockImplementation(async () => {
      mocked.providerCatalog.mockResolvedValue([...BUILTINS, SYNTHETIC]);
      mocked.providerRuntimes.mockResolvedValue([SYNTHETIC_RUNTIME]);
      return REGISTERED;
    });
    render(panel({ store: { ...store, updateConfig } as unknown as AppStore, onOpenProfiles }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add inference engine' }));
    openManualRegistration();
    fireEvent.change(screen.getByLabelText('Engine ID (custom.*)'), { target: { value: 'custom.synthetic' } });
    fireEvent.change(screen.getByLabelText('Runtime ID'), { target: { value: 'build-1' } });
    fireEvent.change(screen.getByLabelText('Executable or interpreter'), { target: { value: '/synthetic/python' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue without help' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    const [modelFlag, portFlag] = screen.getAllByLabelText('Option name');
    fireEvent.change(defined(modelFlag), { target: { value: '--model' } });
    fireEvent.change(defined(portFlag), { target: { value: '--port' } });
    fireEvent.change(screen.getByLabelText("Compatibility check program"), { target: { value: '/synthetic/probe' } });
    fireEvent.change(screen.getByLabelText('Health path'), { target: { value: '/health' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'gguf' }));
    fireEvent.click(screen.getByRole('button', { name: "Review registration details" }));
    fireEvent.click(await screen.findByRole('button', { name: 'Register' }));

    expect(await screen.findByText('Synthetic · build-1 is registered')).toBeVisible();
    expect(screen.getByText(/Select this engine and a model in an execution profile/)).toBeVisible();
    expect(mocked.providerCatalog).toHaveBeenCalledWith(true);
    fireEvent.click(screen.getByRole('button', { name: 'Set up an execution profile' }));
    expect(onOpenProfiles).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Open Synthetic' }));
    expect(screen.getByRole('heading', { name: 'Synthetic' })).toHaveFocus();
    expect(await screen.findByRole('group', { name: 'custom.synthetic · Runtime' })).toBeVisible();
    expect(updateConfig).not.toHaveBeenCalled();
  });

  describe('a new build of an already registered engine', () => {
    // The catalog keeps naming the engine after its first registered build.
    const OLD_BUILD = { ...SYNTHETIC, engine: 'Synthetic G11' } satisfies api.ProviderDescription;
    const NEW_BUILD = { engine_id: 'custom.synthetic', runtime_id: 'build-2', display_name: 'Synthetic G12 1000 options' };
    const refreshes = { refreshed: () => mocked.providerCatalog.mockResolvedValue([...BUILTINS, OLD_BUILD]), 'refresh fails': () => mocked.providerCatalog.mockRejectedValue(new Error('Synthetic inventory failure')) };
    beforeEach(() => {
      mocked.providerCatalog.mockResolvedValue([...BUILTINS, OLD_BUILD]);
      mocked.providerRuntimes.mockResolvedValue([SYNTHETIC_RUNTIME]);
    });
    const expectNewBuildAnnounced = async (updateConfig: ReturnType<typeof vi.fn>) => {
      expect(await screen.findByText('Synthetic G12 1000 options · build-2 is registered')).toBeVisible();
      expect(screen.queryByText('Synthetic G11 is registered')).not.toBeInTheDocument();
      expect(screen.getByText(/Select this engine and a model in an execution profile/)).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Open Synthetic G12 1000 options' }));
      expect(screen.getByRole('heading', { name: 'Synthetic G11' })).toHaveFocus();
      expect(updateConfig).not.toHaveBeenCalled();
    };

    it.each(Object.keys(refreshes) as (keyof typeof refreshes)[])('announces the build the wizard registered when the inventory is %s', async refresh => {
      const updateConfig = vi.fn();
      vi.mocked(runtimeHelp.entrypointManifestPreview).mockResolvedValue({ ...REGISTERED, ...NEW_BUILD });
      vi.mocked(runtimeHelp.runtimeEntrypointRegister).mockImplementation(async () => { refreshes[refresh](); return { ...REGISTERED, ...NEW_BUILD }; });
      render(panel({ store: { ...store, updateConfig } as unknown as AppStore }));
      fireEvent.click(await screen.findByRole('button', { name: 'Add inference engine' }));
      openManualRegistration();
      fireEvent.change(screen.getByLabelText('Engine ID (custom.*)'), { target: { value: 'custom.synthetic' } });
      fireEvent.change(screen.getByLabelText('Runtime ID'), { target: { value: 'build-2' } });
      fireEvent.change(screen.getByLabelText('Executable or interpreter'), { target: { value: '/synthetic/python' } });
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      fireEvent.click(screen.getByRole('button', { name: 'Continue without help' }));
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      const [modelFlag, portFlag] = screen.getAllByLabelText('Option name');
      fireEvent.change(defined(modelFlag), { target: { value: '--model' } });
      fireEvent.change(defined(portFlag), { target: { value: '--port' } });
      fireEvent.change(screen.getByLabelText("Compatibility check program"), { target: { value: '/synthetic/probe' } });
      fireEvent.change(screen.getByLabelText('Health path'), { target: { value: '/health' } });
      fireEvent.click(screen.getByRole('checkbox', { name: 'gguf' }));
      fireEvent.click(screen.getByRole('button', { name: "Review registration details" }));
      fireEvent.click(await screen.findByRole('button', { name: 'Register' }));
      await expectNewBuildAnnounced(updateConfig);
    });

    it.each(Object.keys(refreshes) as (keyof typeof refreshes)[])('announces the build an advanced manifest registered when the inventory is %s', async refresh => {
      const updateConfig = vi.fn();
      mocked.runtimeAdapterRegister.mockImplementation(async () => { refreshes[refresh](); return NEW_BUILD; });
      render(panel({ store: { ...store, updateConfig } as unknown as AppStore }));
      fireEvent.click(await screen.findByRole('button', { name: 'Add inference engine' }));
      fireEvent.click(screen.getByText("Advanced: import registration file (manifest)"));
      fireEvent.change(screen.getByRole('textbox', { name: "Registration file path (manifest)" }), { target: { value: '/synthetic/runtime.json' } });
      fireEvent.click(screen.getByRole('button', { name: 'Probe & register' }));
      await expectNewBuildAnnounced(updateConfig);
      expect(mocked.runtimeAdapterRegister).toHaveBeenCalledWith('/synthetic/runtime.json');
    });
  });

  describe('a completed registration below a long reviewed manifest', () => {
    // The announcement is inserted above the wizard while Register sits at the
    // end of the reviewed manifest, and Register itself is replaced on success.
    const reviewAndRegister = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Add inference engine' }));
      openManualRegistration();
      fireEvent.change(screen.getByLabelText('Engine ID (custom.*)'), { target: { value: 'custom.synthetic' } });
      fireEvent.change(screen.getByLabelText('Runtime ID'), { target: { value: 'build-1' } });
      fireEvent.change(screen.getByLabelText('Executable or interpreter'), { target: { value: '/synthetic/python' } });
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      fireEvent.click(screen.getByRole('button', { name: 'Continue without help' }));
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      const [modelFlag, portFlag] = screen.getAllByLabelText('Option name');
      fireEvent.change(defined(modelFlag), { target: { value: '--model' } });
      fireEvent.change(defined(portFlag), { target: { value: '--port' } });
      fireEvent.change(screen.getByLabelText("Compatibility check program"), { target: { value: '/synthetic/probe' } });
      fireEvent.change(screen.getByLabelText('Health path'), { target: { value: '/health' } });
      fireEvent.click(screen.getByRole('checkbox', { name: 'gguf' }));
      fireEvent.click(screen.getByRole('button', { name: "Review registration details" }));
      const register = await screen.findByRole('button', { name: 'Register' });
      register.focus();
      fireEvent.click(register);
      return register;
    };
    beforeEach(() => vi.mocked(runtimeHelp.entrypointManifestPreview).mockResolvedValue(REGISTERED));

    it('moves focus to the returned engine and its next actions, keeping the review and later refreshes alone', async () => {
      vi.mocked(runtimeHelp.runtimeEntrypointRegister).mockResolvedValue(REGISTERED);
      render(panel({ onOpenProfiles: vi.fn() }));
      await reviewAndRegister();
      const result = await screen.findByRole('group', { name: 'Synthetic · build-1 is registered' });
      await waitFor(() => expect(result).toHaveFocus());
      expect(within(result).getByRole('button', { name: 'Open Synthetic' })).toBeVisible();
      expect(within(result).getByRole('button', { name: 'Set up an execution profile' })).toBeVisible();
      expect(screen.getByText(/"runtime_id": "build-1"/)).toBeInTheDocument();
      const refresh = screen.getByRole('button', { name: 'Refresh list' });
      const reads = mocked.providerCatalog.mock.calls.length;
      refresh.focus();
      fireEvent.click(refresh);
      await waitFor(() => expect(mocked.providerCatalog.mock.calls.length).toBeGreaterThan(reads));
      expect(refresh).toHaveFocus();
    });

    it('leaves focus on Register when the registration fails', async () => {
      vi.mocked(runtimeHelp.runtimeEntrypointRegister).mockRejectedValue(new Error('Synthetic probe refused'));
      render(panel());
      const register = await reviewAndRegister();
      expect(await screen.findByText('Synthetic probe refused')).toBeVisible();
      expect(register).toHaveFocus();
      expect(screen.queryByRole('group', { name: /is registered/ })).not.toBeInTheDocument();
    });

    it('does not take focus for a registration that finished while the page was hidden', async () => {
      let finish!: (value: runtimeHelp.RegisteredManifest) => void;
      vi.mocked(runtimeHelp.runtimeEntrypointRegister).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
      const view = render(panel());
      const register = await reviewAndRegister();
      view.rerender(panel({ active: false }));
      register.blur();
      await act(async () => finish(REGISTERED));
      view.rerender(panel({ active: true }));
      const result = await screen.findByRole('group', { name: 'Synthetic · build-1 is registered' });
      expect(result).not.toHaveFocus();
      expect(document.body).toHaveFocus();
    });
  });

  it('opens an explicitly requested adapter and returns to the inventory after ordinary navigation', async () => {
    const view = render(panel({ active: false }));
    view.rerender(panel({ active: true, engineRequest: { provider: 'vllm', revision: 1 } }));
    expect(await screen.findByRole('button', { name: 'Install vLLM' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'vLLM' })).toBeVisible();
    view.rerender(panel({ active: false, engineRequest: { provider: 'vllm', revision: 1 } }));
    view.rerender(panel({ active: true, engineRequest: { provider: 'vllm', revision: 1 } }));
    expect(screen.getByRole('button', { name: 'Add inference engine' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Install vLLM' })).not.toBeInTheDocument();
    view.rerender(panel({ active: true, engineRequest: { provider: 'vllm', revision: 2 } }));
    expect(await screen.findByRole('button', { name: 'Install vLLM' })).toBeVisible();
    view.rerender(panel({ active: true, engineRequest: { revision: 3 } }));
    expect(screen.getByRole('button', { name: 'Add inference engine' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Install vLLM' })).not.toBeInTheDocument();
    expect(mocked.rtList).not.toHaveBeenCalled();
  });

  it('remembers ordinary navigation back while an adapter operation is finishing', async () => {
    let finish!: () => void;
    mocked.providerInstall.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const request = { provider: 'vllm', revision: 1 } as const;
    const view = render(panel({ engineRequest: request }));
    fireEvent.click(await screen.findByRole('button', { name: 'Install vLLM' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'All inference engines' })).toBeDisabled());
    view.rerender(panel({ active: false, engineRequest: request }));
    view.rerender(panel({ active: true, engineRequest: request }));
    expect(screen.getByRole('heading', { name: 'vLLM' })).toBeVisible();
    view.rerender(panel({ active: true, engineRequest: { revision: 2 } }));
    expect(screen.getByRole('heading', { name: 'vLLM' })).toBeVisible();
    await act(async () => finish());
    expect(await screen.findByRole('button', { name: 'Add inference engine' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Install vLLM' })).not.toBeInTheDocument();
    expect(mocked.providerInstall).toHaveBeenCalledOnce();
  });

  describe('registration operation ownership', () => {
    beforeEach(() => {
      vi.mocked(runtimeHelp.entrypointHelpDiscover).mockReset().mockResolvedValue(HELP_RESULT);
      vi.mocked(runtimeHelp.entrypointHelpCancel).mockReset().mockResolvedValue(true);
      mocked.runtimeAdapterRegister.mockReset().mockResolvedValue(REGISTERED);
      mocked.rtCancel.mockReset().mockResolvedValue(undefined);
    });

    const protectedStore = () => {
      const cfg: api.AppConfig = { ...structuredClone(testConfig), active_provider: 'custom.kept', active_runtime: 'kept-build',
        provider_options: { 'custom.kept': { retained: ['second', 'first'] } } };
      const updateConfig = vi.fn();
      return { cfg, before: structuredClone(cfg), updateConfig, selectedStore: { ...store, cfg, updateConfig } as AppStore };
    };
    const prepareBothForms = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Add inference engine' }));
      openManualRegistration();
      fireEvent.change(screen.getByLabelText('Engine ID (custom.*)'), { target: { value: 'custom.synthetic' } });
      fireEvent.change(screen.getByLabelText('Runtime ID'), { target: { value: 'build-1' } });
      fireEvent.change(screen.getByLabelText('Executable or interpreter'), { target: { value: '/synthetic/python' } });
      fireEvent.click(screen.getByText('Advanced: import registration file (manifest)'));
      fireEvent.change(screen.getByRole('textbox', { name: 'Registration file path (manifest)' }), { target: { value: '/synthetic/runtime.json' } });
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    };

    it('holds the manifest controls and parent busy state until the wizard help operation actually settles after cancellation', async () => {
      let finishHelp!: (value: typeof HELP_RESULT) => void;
      vi.mocked(runtimeHelp.entrypointHelpDiscover).mockReturnValueOnce(new Promise(resolve => { finishHelp = resolve; }));
      const state = protectedStore(); const onBusyChange = vi.fn();
      render(panel({ store: state.selectedStore, onBusyChange }));
      await prepareBothForms();
      fireEvent.click(screen.getByRole('button', { name: 'Discover help' }));
      try {
        await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(true));
        expect(screen.getByRole('button', { name: 'All inference engines' })).toBeDisabled();
        const manifest = screen.getByRole('textbox', { name: 'Registration file path (manifest)' });
        const register = screen.getByRole('button', { name: 'Probe & register' });
        expect(manifest).toBeDisabled(); expect(register).toBeDisabled();
        fireEvent.click(register);
        expect(mocked.runtimeAdapterRegister).not.toHaveBeenCalled();
        const cancel = screen.getByRole('button', { name: 'Cancel' });
        expect(cancel).toBeEnabled(); fireEvent.click(cancel);
        await waitFor(() => expect(runtimeHelp.entrypointHelpCancel).toHaveBeenCalledWith(defined(vi.mocked(runtimeHelp.entrypointHelpDiscover).mock.calls[0])[0]));
        expect(onBusyChange).toHaveBeenLastCalledWith(true);
        expect(screen.getByRole('button', { name: 'All inference engines' })).toBeDisabled();
        await act(async () => { finishHelp(HELP_RESULT); });
        await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false));
        expect(register).toBeEnabled(); expect(manifest).toHaveValue('/synthetic/runtime.json');
        expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
        expect(screen.queryByText(/Discovered: 2 options/)).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
        expect(screen.getByLabelText('Executable or interpreter')).toBeVisible();
        expect(screen.getByLabelText('Executable or interpreter')).toBeEnabled();
        expect(screen.getByLabelText('Executable or interpreter')).toHaveValue('/synthetic/python');
        expect(screen.getByRole('button', { name: 'All inference engines' })).toBeEnabled();
        expect(state.cfg).toEqual(state.before); expect(state.updateConfig).not.toHaveBeenCalled();
      } finally {
        await act(async () => { finishHelp(HELP_RESULT); });
      }
    });

    it('locks wizard discovery while the manifest probe is pending and keeps its own cancellation available until rejection', async () => {
      let failManifest!: (cause: IpcError) => void;
      mocked.runtimeAdapterRegister.mockReturnValueOnce(new Promise((_resolve, reject) => { failManifest = reject; }));
      const state = protectedStore(); const onBusyChange = vi.fn();
      render(panel({ store: state.selectedStore, onBusyChange }));
      await prepareBothForms();
      fireEvent.click(screen.getByRole('button', { name: 'Probe & register' }));
      try {
        await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(true));
        const discover = screen.getByRole('button', { name: 'Discover help' });
        expect(discover).toBeDisabled();
        const helpArgument = screen.getByRole('textbox', { name: 'Help arguments after the entry point Argument 1' });
        expect(helpArgument).toBeVisible(); expect(helpArgument).toHaveValue('--help');
        expect(helpArgument).toBeDisabled();
        fireEvent.click(discover);
        expect(runtimeHelp.entrypointHelpDiscover).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: 'All inference engines' })).toBeDisabled();
        const cancel = screen.getByRole('button', { name: 'Cancel' });
        expect(cancel).toBeEnabled(); fireEvent.click(cancel);
        await waitFor(() => expect(mocked.rtCancel).toHaveBeenCalledOnce());
        expect(onBusyChange).toHaveBeenLastCalledWith(true);
        expect(discover).toBeDisabled();
        await act(async () => { failManifest(new IpcError('cancelled', 'runtime probe cancelled')); });
        await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false));
        expect(discover).toBeEnabled();
        expect(screen.getByRole('button', { name: 'Probe & register' })).toBeEnabled();
        expect(screen.getByRole('textbox', { name: 'Registration file path (manifest)' })).toHaveValue('/synthetic/runtime.json');
        expect(helpArgument).toBeEnabled(); expect(helpArgument).toHaveValue('--help');
        fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
        expect(screen.getByLabelText('Executable or interpreter')).toBeVisible();
        expect(screen.getByLabelText('Executable or interpreter')).toBeEnabled();
        expect(screen.getByLabelText('Executable or interpreter')).toHaveValue('/synthetic/python');
        expect(screen.queryByRole('group', { name: 'Synthetic · build-1 is registered' })).not.toBeInTheDocument();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'All inference engines' })).toBeEnabled();
        expect(state.cfg).toEqual(state.before); expect(state.updateConfig).not.toHaveBeenCalled();
      } finally {
        await act(async () => { failManifest(new IpcError('cancelled', 'runtime probe cancelled')); });
      }
    });

    it('keeps the manifest refresh busy when Add another engine replaces an idle wizard', async () => {
      let finishCatalog!: (value: api.ProviderDescription[]) => void;
      const catalog = new Promise<api.ProviderDescription[]>(resolve => { finishCatalog = resolve; });
      mocked.runtimeAdapterRegister.mockImplementationOnce(async () => {
        mocked.providerCatalog.mockReturnValue(catalog);
        return REGISTERED;
      });
      const state = protectedStore(); const onBusyChange = vi.fn();
      render(panel({ store: state.selectedStore, onBusyChange }));
      await prepareBothForms();
      fireEvent.click(screen.getByRole('button', { name: 'Probe & register' }));
      try {
        const announcement = await screen.findByRole('group', { name: 'Synthetic · build-1 is registered' });
        expect(onBusyChange).toHaveBeenLastCalledWith(true);
        expect(screen.getByRole('button', { name: 'All inference engines' })).toBeDisabled();
        fireEvent.click(within(announcement).getByRole('button', { name: 'Add another engine' }));
        // Replacing the retained wizard runs its real unmount busy=false cleanup.
        // That must not release the manifest's still-pending catalog refresh.
        expect(onBusyChange).toHaveBeenLastCalledWith(true);
        expect(screen.getByRole('button', { name: 'All inference engines' })).toBeDisabled();
        expect(screen.getByLabelText('Executable or interpreter')).toHaveValue('');
        expect(screen.getByLabelText('Executable or interpreter')).toBeDisabled();
        expect(screen.getByRole('textbox', { name: 'Registration file path (manifest)' })).toHaveValue('/synthetic/runtime.json');
        expect(screen.getByRole('button', { name: 'Probe & register' })).toBeDisabled();
        expect(mocked.runtimeAdapterRegister).toHaveBeenCalledExactlyOnceWith('/synthetic/runtime.json');
        expect(runtimeHelp.entrypointHelpDiscover).not.toHaveBeenCalled();
        await act(async () => { finishCatalog(BUILTINS); });
        await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false));
        expect(screen.getByRole('button', { name: 'All inference engines' })).toBeEnabled();
        expect(screen.getByLabelText('Executable or interpreter')).toBeEnabled();
        expect(screen.getByRole('button', { name: 'Probe & register' })).toBeEnabled();
        expect(state.cfg).toEqual(state.before); expect(state.updateConfig).not.toHaveBeenCalled();
      } finally {
        await act(async () => { finishCatalog(BUILTINS); });
      }
    });
  });

  it("formats runtime downloads with proper Korean labels, retains speed across slow ticks, and clears sentinel bytes on non-download phases", async () => {
    let finishInstall!: (value: api.InstalledRuntime) => void;
    let progressListener!: (progress: api.DownloadProgress) => void;
    let now = 1000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    mocked.providerCatalog.mockResolvedValue(BUILTINS);
    mocked.providerRuntimes.mockResolvedValue([]);
    mocked.sessionSummaryList.mockResolvedValue([]);
    mocked.rtList.mockResolvedValue([]);
    mocked.rtLatest.mockImplementation(async (backend: string) => ({
      build: "b10638",
      file_name: `llama-b10638-bin-win-${backend}-x64.zip`,
      url: "https://example.invalid/runtime.zip",
    }));
    mocked.deviceProfile.mockResolvedValue({
      ...NVIDIA_REPORT,
      backends: [{ backend: "rocm", fit: "recommended", reason: "amd" }],
    });
    mocked.onRuntimeProgress.mockImplementation(async (listener: (progress: api.DownloadProgress) => void) => {
      progressListener = listener;
      return () => undefined;
    });
    mocked.rtInstall.mockImplementation(() => new Promise(resolve => { finishInstall = resolve; }));

    try {
      render(
        <I18nProvider initialLocale="ko">
          <RuntimesPanel store={store} engineRequest={LLAMA_REQUEST} />
        </I18nProvider>,
      );

      fireEvent.click(await screen.findByRole("button", { name: /b10638.*ROCm \(AMD\)/ }));
      await waitFor(() => expect(progressListener).toBeDefined());

      expect(getTaskSnapshot().find(task => task.id === "runtime-operation")).toMatchObject({
        kind: "runtime",
        downloadKind: "runtime",
        label: "llama.cpp · ROCm (AMD) · b10638",
        phase: "preparing",
      });

      act(() => {
        now = 1000;
        progressListener({ backend: "rocm", build: "b10638", phase: "downloading", received: 0, total: 10_000_000 });
        now = 2000;
        progressListener({ backend: "rocm", build: "b10638", phase: "downloading", received: 2_000_000, total: 10_000_000 });
      });
      expect(getTaskSnapshot().find(task => task.id === "runtime-operation")?.speedBps).toBe(2_000_000);
      expect(screen.getByText(/1\.9 MiB \/ 9\.5 MiB · 1\.9 MiB\/s/)).toBeVisible();

      // Even after a >3s gap without chunks, the fallback anchor keeps speed populated instead of flickering off.
      act(() => {
        now = 6500;
        progressListener({ backend: "rocm", build: "b10638", phase: "downloading", received: 3_000_000, total: 10_000_000 });
      });
      const afterPause = getTaskSnapshot().find(task => task.id === "runtime-operation");
      expect(afterPause?.speedBps).toBeGreaterThan(0);

      // Non-byte phases must clear sentinel (1, 1) / (1, 3) counts in both the task and row card.
      for (const nonByte of [
        { phase: "verified", received: 1, total: 1 },
        { phase: "preflight", received: 1, total: 3 },
      ]) {
        act(() => {
          progressListener({ backend: "rocm", build: "b10638", ...nonByte });
        });
        const current = getTaskSnapshot().find(task => task.id === "runtime-operation");
        expect(current?.phase).toBe(nonByte.phase);
        expect(current?.received).toBeUndefined();
        expect(current?.total).toBeUndefined();
        expect(current?.speedBps).toBeUndefined();
        expect(screen.queryByText(/1 B \//)).not.toBeInTheDocument();
        expect(screen.getByRole("progressbar")).not.toHaveAttribute("value");
      }

      await act(async () => finishInstall({ backend: "rocm", build: "b10638", dir: "/synthetic/rocm", size_mb: 1 }));
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("shows determinate bytes and speed inside RuntimePullRequestCard during PR download", async () => {
    let emitProgress: ((progress: api.DownloadProgress) => void) | undefined;
    let now = 1000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    mocked.rtPrPreview.mockResolvedValueOnce(PREVIEW);
    mocked.rtInstallPr.mockImplementationOnce(() => new Promise(() => undefined));
    mocked.onRuntimeProgress.mockImplementation(async (callback: (progress: api.DownloadProgress) => void) => {
      emitProgress = callback;
      return () => undefined;
    });
    try {
      renderPanel();
      fireEvent.click(screen.getByText("Advanced"));
      await startPullRequestBuild();
      await waitFor(() => expect(emitProgress).toBeTypeOf("function"));

      await act(async () => {
        now = 1000;
        emitProgress?.({ backend: "cuda", build: "pr27342", phase: "downloading", received: 0, total: 100 * 1024 * 1024 });
        now = 2000;
        emitProgress?.({ backend: "cuda", build: "pr27342", phase: "downloading", received: 50 * 1024 * 1024, total: 100 * 1024 * 1024 });
      });

      const prCard = screen.getByRole("heading", { name: "Install a llama.cpp PR build" }).closest("section")!;
      expect(within(prCard).getByRole("progressbar", { name: "Building PR" })).toHaveAttribute("value", "50");
      expect(within(prCard).getByText("50.0 MiB / 100.0 MiB · 50.0 MiB/s")).toBeVisible();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("opens only DownloadsCenter and keeps ActivityCenter closed when a runtime download fails", async () => {
    mocked.rtList.mockResolvedValue([]);
    mocked.rtLatest.mockImplementation(async (backend: string) => ({
      build: "b10638",
      file_name: `llama-b10638-bin-win-${backend}-x64.zip`,
      url: "https://example.invalid/runtime.zip",
    }));
    mocked.deviceProfile.mockResolvedValue({
      ...NVIDIA_REPORT,
      backends: [{ backend: "rocm", fit: "recommended", reason: "amd" }],
    });
    mocked.rtInstall.mockRejectedValueOnce(new Error("ROCm SDK missing"));

    render(
      <I18nProvider initialLocale="en">
        <PanelFeedbackProvider>
          <DownloadsCenter />
          <ActivityCenter hasActivity={false} title="Tasks" attentionMessage="Attention needed" globalError={false}>
            <PanelFeedbackOutlet />
          </ActivityCenter>
          <RuntimesPanel store={store} engineRequest={LLAMA_REQUEST} />
        </PanelFeedbackProvider>
      </I18nProvider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Install b10638: ROCm (AMD)" }));
    const downloadsPopover = await screen.findByTestId("downloads-center-popover");
    expect(within(downloadsPopover).getByRole("alert")).toHaveTextContent("ROCm SDK missing");
    expect(screen.getByTestId("activity-center-popover")).toHaveAttribute("hidden");
    expect(screen.queryByTestId("activity-center-badge")).not.toBeInTheDocument();
  });

  it("shows Windows ROCm SDK prerequisite guidance on the backend row and localizes coded install failures", async () => {
    mocked.rtList.mockResolvedValue([]);
    mocked.rtLatest.mockImplementation(async (backend: string) => ({
      build: "b12926",
      file_name: `llama-b12926-bin-win-${backend}-x64.zip`,
      url: "https://example.invalid/runtime.zip",
    }));
    mocked.deviceProfile.mockResolvedValue({
      ...NVIDIA_REPORT,
      backends: [
        { backend: "rocm", fit: "recommended", reason: "vendorMatch", device: "AMD Radeon", prerequisite: "windowsRocmSdk" },
        { backend: "vulkan", fit: "recommended", reason: "portableGpu", device: "AMD Radeon" },
      ],
    });
    mocked.rtInstall.mockRejectedValueOnce(
      new IpcError("unavailable", "raw English SDK error", "windows_rocm_sdk_missing"),
    );

    render(
      <I18nProvider initialLocale="en">
        <PanelFeedbackProvider>
          <DownloadsCenter />
          <RuntimesPanel store={store} engineRequest={LLAMA_REQUEST} />
        </PanelFeedbackProvider>
      </I18nProvider>,
    );

    expect(await screen.findByText("SDK required")).toBeVisible();
    expect(screen.getByText(/Windows ROCm builds require a matching AMD ROCm\/HIP SDK/)).toBeVisible();

    fireEvent.click(await screen.findByRole("button", { name: "Install b12926: ROCm (AMD)" }));
    const downloadsPopover = await screen.findByTestId("downloads-center-popover");
    await waitFor(() => {
      const expected = /Upstream Windows ROCm archives omit redistributable HIP\/BLAS libraries/;
      expect(within(downloadsPopover).getByRole("alert")).toHaveTextContent(expected);
      expect(
        screen.getByText(/Install failed: Upstream Windows ROCm archives omit redistributable HIP\/BLAS libraries/),
      ).toBeVisible();
    });
  });
});
