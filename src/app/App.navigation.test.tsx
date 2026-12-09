import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { use } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { I18nProvider } from "../shared/i18n/i18n";
import { createTestStore } from "../testing/appStore";
import type { AppStore } from "../shared/state/store";
import App from "./App";
import * as api from "../shared/api/index";
import * as sessionLoad from "../features/models/sessionLoad";
import { finishTask, getTaskSnapshot, registerTask, removeTask, updateTask } from "../shared/state/taskRegistry";
import { LocalTaskCancelButton } from "../shared/ui/TaskCancellation";
import { resetPendingDownloadsStoreForTests } from "../shared/state/pendingDownloadsStore";
import { setSessionActivity } from "../shared/state/sessionActivity";
import type { ModelSettingsDialogProps } from "../features/model-settings/ModelSettingsDialog";
import type { ViewId } from "../shared/types/navigation";
import { CHAT_WORKSPACE_KEY } from "../features/chat/history/chatHistory";
import { saveLastModelLaunch } from "../shared/state/lastModelLaunch";

let store: AppStore;
let showBenchmarkCancel = false;
let benchmarkLoading: Promise<void> | null = null;
const cancelBenchmark = vi.fn();
const onboardingLoad = vi.hoisted(() => ({
  started: vi.fn(),
  wait: null as Promise<void> | null,
}));
vi.mock("../features/onboarding/Onboarding", async importOriginal => {
  onboardingLoad.started();
  if (onboardingLoad.wait) await onboardingLoad.wait;
  return importOriginal<typeof import("../features/onboarding/Onboarding")>();
});
vi.mock("../shared/state/store", () => ({ useAppStore: () => store }));
let dashboardRenders = 0;
vi.mock("../features/dashboard/Dashboard", () => ({ default: () => { dashboardRenders += 1; return <div data-testid="dashboard-panel">Dashboard overview</div>; } }));
vi.mock("../features/chat/Chat", () => ({ default: ({ threadRequest }: { threadRequest?: { id: string; revision: number } | null }) => <input aria-label="Conversation draft" data-thread-id={threadRequest?.id ?? ""} /> }));
vi.mock("../features/models/Models", () => ({ default: () => <p>Model library</p> }));
vi.mock('../features/models/ModelWorkspace', () => ({ default: ({ section }: { section: { id: string } }) => <><p>Model library</p>{section.id === 'tuning' && <p>Parameter form</p>}{section.id === 'profiles' && <p>Saved profiles</p>}</> }));
vi.mock("../features/runtimes/Runtimes", () => ({ default: ({ onOpenProfiles, engineRequest }: { onOpenProfiles: () => void; engineRequest?: { provider?: string; revision: number } }) => <button data-engine-provider={engineRequest?.provider ?? ""} onClick={onOpenProfiles}>Saved runtime settings</button> }));
vi.mock("../features/discover/Discover", () => ({ default: () => <p>Discover content</p> }));
vi.mock("../features/developer/Developer", () => ({ default: ({ onNavigate }: { onNavigate?: (view: ViewId) => void }) => <><p>API server content</p><button onClick={() => onNavigate?.("models")}>Load a model</button></> }));
vi.mock("../features/bench/Bench", () => ({ default: function Bench() {
  if (benchmarkLoading) use(benchmarkLoading);
  return <><input aria-label="Benchmark result" />{showBenchmarkCancel && <LocalTaskCancelButton taskId="performance-benchmark-active" onClick={cancelBenchmark}>Cancel benchmark</LocalTaskCancelButton>}</>;
} }));
vi.mock("../features/model-settings/ModelSettingsDialog", () => ({ default: ({ open, mode, initialConfig, initialSection, freshSelection, requireModelSelection, onClose }: ModelSettingsDialogProps) => open ? <div role="dialog" aria-label="Model settings editor" data-mode={mode} data-fresh={freshSelection ? "true" : undefined}><p>{initialSection ?? "model"}</p><input aria-label="Editor model" value={requireModelSelection ? '' : initialConfig.active_model} readOnly /><button onClick={onClose}>Close editor</button></div> : null }));

function storedPreferenceValues(): unknown {
  const stored: unknown = JSON.parse(localStorage.getItem("aiolm-preferences")!);
  if (!stored || typeof stored !== "object" || !("values" in stored)) throw new Error("Missing saved preference values.");
  return stored.values;
}

describe("Workspace navigation", () => {
  beforeEach(() => { localStorage.clear(); resetPendingDownloadsStoreForTests(); store = createTestStore(); showBenchmarkCancel = false; benchmarkLoading = null; cancelBenchmark.mockReset(); dashboardRenders = 0; });
  afterEach(() => { act(() => { resetPendingDownloadsStoreForTests(); for (const task of getTaskSnapshot()) removeTask(task.id); setSessionActivity("default", false); }); vi.restoreAllMocks(); });
  const mount = () => render(<I18nProvider initialLocale="en"><App /></I18nProvider>);
  const mainTab = (name: string) => within(screen.getByRole("navigation", { name: "Primary navigation" })).getByRole("button", { name });
  /** The header model slot opens the session switcher; its footer opens model selection. */
  const chooseModel = async (trigger: HTMLElement) => {
    fireEvent.click(trigger);
    const switcher = await screen.findByRole("dialog", { name: "Model sessions" });
    fireEvent.click(within(switcher).getByRole("button", { name: "Load model" }));
  };

  it('waits for configuration and completes first-run setup before mounting the workspace', async () => {
    const returning = mount();
    expect(await screen.findByText('Dashboard overview')).toBeVisible();
    expect(onboardingLoad.started).not.toHaveBeenCalled();
    returning.unmount();
    localStorage.clear();

    store = createTestStore({ onboarding_completed: false });
    const pendingConfig = store.cfg;
    store.cfg = null; store.bootState = 'loading';
    let release!: () => void;
    onboardingLoad.wait = new Promise<void>(resolve => { release = resolve; });
    try {
      const view = mount();
      expect(screen.queryByRole('navigation', { name: 'Primary navigation' })).not.toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Choose your language' })).not.toBeInTheDocument();
      expect(onboardingLoad.started).not.toHaveBeenCalled();
      store.cfg = pendingConfig; store.bootState = 'ready';
      view.rerender(<I18nProvider initialLocale="en"><App /></I18nProvider>);
      await waitFor(() => expect(onboardingLoad.started).toHaveBeenCalledTimes(1));
      expect(screen.getByRole('status', { name: 'AioLM' })).toBeVisible();
      expect(screen.queryByRole('heading', { name: 'Choose your language' })).not.toBeInTheDocument();
      expect(store.updateConfig).not.toHaveBeenCalled();
      expect(localStorage.getItem('aiolm-preferences')).toBeNull();
      await act(async () => { release(); });
      expect(await screen.findByRole('heading', { name: 'Choose your language' })).toBeVisible();
      expect(screen.queryByText('Dashboard overview')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Continue/ }));
      fireEvent.click(screen.getByRole('radio', { name: /Dark/ }));
      fireEvent.click(screen.getByRole('button', { name: /Continue/ }));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Start using AioLM/ })); });
      expect(store.updateConfig).toHaveBeenCalledWith({ models_dir: 'models', onboarding_completed: true });
      expect(storedPreferenceValues()).toMatchObject({ locale: 'en', theme: 'dark' });
      expect(await screen.findByText('Dashboard overview')).toBeVisible();
      view.unmount();
      mount();
      expect(await screen.findByText('Dashboard overview')).toBeVisible();
      expect(screen.queryByRole('heading', { name: 'Choose your language' })).not.toBeInTheDocument();
      expect(onboardingLoad.started).toHaveBeenCalledTimes(1);
    } finally {
      release();
      onboardingLoad.wait = null;
    }
  });

  it('preserves the system language of an existing user who never saved a language preference', async () => {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('ko-KR');
    mount();
    expect(await screen.findByRole('navigation', { name: '기본 탐색' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: '언어를 선택하세요' })).not.toBeInTheDocument();
    expect(storedPreferenceValues()).toHaveProperty('locale', 'ko');
  });

  it('keeps setup pending when native persistence fails and enters the workspace only after retry', async () => {
    store = createTestStore({ onboarding_completed: false });
    vi.mocked(store.updateConfig).mockRejectedValueOnce(new Error('disk full'));
    mount();
    await screen.findByRole('heading', { name: 'Choose your language' });
    fireEvent.click(screen.getByRole('button', { name: /Continue/ }));
    fireEvent.click(screen.getByRole('button', { name: /Continue/ }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Start using AioLM/ })); });
    expect(screen.getByRole('alert')).toHaveTextContent('disk full');
    expect(store.cfg?.onboarding_completed).toBe(false);
    expect(screen.queryByText('Dashboard overview')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Start using AioLM/ })); });
    expect(await screen.findByText('Dashboard overview')).toBeVisible();
    expect(store.cfg?.onboarding_completed).toBe(true);
  });

  it('does not persist completion if language and theme could not be saved', async () => {
    store = createTestStore({ onboarding_completed: false });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage unavailable'); });
    mount();
    await screen.findByRole('heading', { name: 'Choose your language' });
    fireEvent.click(screen.getByRole('button', { name: /Continue/ }));
    fireEvent.click(screen.getByRole('button', { name: /Continue/ }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Start using AioLM/ })); });
    expect(screen.getByRole('alert')).toHaveTextContent('storage unavailable');
    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(store.cfg?.onboarding_completed).toBe(false);
  });

  it('keeps the current setup step mounted while an optimistic config save is pending or rejected', async () => {
    store = createTestStore({ onboarding_completed: false });
    let rejectSave!: (cause: Error) => void;
    vi.mocked(store.updateConfig).mockImplementationOnce(() => {
      store.cfg = { ...store.cfg!, onboarding_completed: true };
      return new Promise((_, reject) => { rejectSave = reject; });
    });
    const view = mount();
    await screen.findByRole('heading', { name: 'Choose your language' });
    fireEvent.click(screen.getByRole('button', { name: /Continue/ }));
    fireEvent.click(screen.getByRole('radio', { name: /Dark/ }));
    view.rerender(<I18nProvider initialLocale="en"><App /></I18nProvider>);
    expect(screen.getByRole('radio', { name: /Dark/ })).toBeChecked();
    expect(screen.getByRole('heading', { name: 'Make yourself at home' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /Continue/ }));
    fireEvent.click(screen.getByRole('button', { name: /Start using AioLM/ }));
    view.rerender(<I18nProvider initialLocale="en"><App /></I18nProvider>);
    expect(screen.getByRole('button', { name: /Saving/ })).toBeDisabled();
    expect(screen.queryByText('Dashboard overview')).not.toBeInTheDocument();
    await act(async () => {
      store.cfg = { ...store.cfg!, onboarding_completed: false };
      rejectSave(new Error('disk full'));
    });
    expect(screen.getByRole('heading', { name: 'Give your models a home' })).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent('disk full');
    expect(screen.queryByText('Dashboard overview')).not.toBeInTheDocument();
  });

  it("opens global errors in the header activity popover and preserves dismissal", async () => {
    store.actionError = "The model could not be started.";
    mount();
    expect(document.querySelector("details.app-activity")).toBeNull();
    const popover = screen.getByTestId("activity-center-popover");
    await waitFor(() => expect(popover).not.toHaveAttribute("hidden"));
    const error = screen.getByRole("alert");
    expect(error).toHaveTextContent("The model could not be started.");
    expect(screen.getByTestId("activity-center-trigger")).toBeVisible();
    fireEvent.click(within(error).getByRole("button", { name: "Dismiss" }));
    expect(store.clearErrors).toHaveBeenCalledOnce();
  });

  it('acknowledges a runtime failure across polls and announces later failures', async () => {
    const originalError = 'Synthetic KV cache capacity failure';
    store.status = { state: 'failed', error: originalError, log_tail: 'Synthetic allocation detail' };
    store.actionError = 'Model load failed: synthetic allocation failure';
    vi.mocked(store.clearErrors).mockImplementation(() => {
      store.bootError = null; store.actionError = null; store.statusPollError = null;
    });
    const view = mount();
    const rerender = () => view.rerender(<I18nProvider initialLocale="en"><App /></I18nProvider>);
    const dismiss = () => {
      fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Dismiss' }));
      rerender();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    };
    dismiss();
    for (let poll = 0; poll < 3; poll += 1) {
      store.status = { ...store.status, log_tail: `Synthetic diagnostic update ${poll}` };
      rerender();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(store.status.error).toBe(originalError);
    }
    store.actionError = 'Synthetic configuration save failed';
    rerender();
    expect(screen.getByRole('alert')).toHaveTextContent(store.actionError);
    dismiss();
    store.status = { state: 'failed', error: 'Synthetic new runtime failure' };
    rerender();
    expect(screen.getByRole('alert')).toHaveTextContent('Synthetic new runtime failure');
    dismiss();
    store.status = { state: 'running' };
    rerender();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    store.status = { state: 'failed', error: originalError };
    rerender();
    expect(screen.getByRole('alert')).toHaveTextContent(originalError);
  });

  it("keeps global cancellation through panel loading and restores it after leaving the owner page", async () => {
    showBenchmarkCancel = true;
    let release!: () => void;
    benchmarkLoading = new Promise<void>(resolve => { release = resolve; });
    mount();
    act(() => { registerTask({ id: "performance-benchmark-active", kind: "benchmark", label: "Benchmark task", interruptible: true, cancel: cancelBenchmark }); });
    fireEvent.click(screen.getByTestId("activity-center-trigger"));
    const strip = screen.getByTestId("task-strip");
    expect(within(strip).getByRole("button", { name: "Cancel" })).toBeEnabled();
    fireEvent.click(mainTab("Benchmark"));
    expect(screen.queryByRole("button", { name: "Cancel benchmark" })).not.toBeInTheDocument();
    expect(within(strip).getByRole("button", { name: "Cancel" })).toBeEnabled();
    await act(async () => { benchmarkLoading = null; release(); });
    expect(await screen.findByRole("button", { name: "Cancel benchmark" })).toBeVisible();
    await waitFor(() => expect(within(strip).queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument());
    expect(within(strip).getByText("Benchmark task")).toBeVisible();
    fireEvent.click(mainTab("Chat"));
    const globalCancel = await within(strip).findByRole("button", { name: "Cancel" });
    expect(globalCancel).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Cancel benchmark" })).not.toBeInTheDocument();
    fireEvent.click(globalCancel);
    expect(cancelBenchmark).toHaveBeenCalledOnce();
    fireEvent.click(mainTab("Benchmark"));
    const pendingCancel = await screen.findByRole("button", { name: "Cancelling" });
    expect(pendingCancel).toBeDisabled();
    expect(strip).not.toContainElement(pendingCancel);
    fireEvent.click(pendingCancel);
    expect(cancelBenchmark).toHaveBeenCalledOnce();
  });

  it("shows the grouped model name in the header while retaining the first shard path", async () => {
    const name = "Qwen3.8-Flash-Next-AD-4.27bpw-Q4_K_M-M64";
    const path = `C:/models/${name}-00001-of-00033.gguf`;
    store = createTestStore({ active_model: path });
    store.status = { state: 'running', model: path };
    mount();
    const model = screen.getByRole("button", { name: `Choose model: ${name}.gguf` });
    expect(model).toHaveAttribute("title", `C:\\models\\${name}-00001-of-00033.gguf`);
    await chooseModel(model);
    expect(await screen.findByRole("dialog", { name: "Model settings editor" })).toBeVisible();
    expect(screen.getByLabelText("Editor model")).toHaveValue(path);
    expect(mainTab("Dashboard")).toHaveAttribute("aria-current", "page");
    expect(store.cfg?.active_model).toBe(path);
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it('names the loaded model and opens model choice as a new session beside it', async () => {
    store = createTestStore({ active_model: 'models/next.gguf', ctx_size: 8192 });
    store.status = { state: 'running', model: 'models/loaded.gguf', execution: { active_model: 'models/loaded.gguf', ctx_size: 4096 } };
    mount();
    expect(screen.queryByText('next.gguf')).not.toBeInTheDocument();
    await chooseModel(screen.getByRole('button', { name: 'Choose model: loaded.gguf' }));
    // The loaded default keeps serving, so the choice can be run beside it.
    const editor = await screen.findByRole('dialog', { name: 'Model settings editor' });
    expect(editor).toHaveAttribute('data-mode', 'session');
    expect(editor).toHaveAttribute('data-fresh', 'true');
    expect(editor).toHaveTextContent('runtime');
    expect(screen.getByLabelText('Editor model')).toHaveValue('models/next.gguf');
    expect(store.cfg?.active_model).toBe('models/next.gguf');
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it('names the default execution controls and opens runtime settings within that group', async () => {
    store = createTestStore({ active_model: 'models/next.gguf' });
    store.status = { state: 'running', model: 'models/loaded.gguf' };
    mount();
    const execution = screen.getByRole('group', { name: 'Model sessions' });
    expect(execution.querySelector('.aiolm-context-scope')).toBeNull();
    expect(within(execution).getByTestId('launch-status-trigger')).toHaveTextContent('model loaded');
    expect(within(execution).getByRole('button', { name: 'Unload loaded.gguf' })).toBeEnabled();
    expect(within(execution).getByRole('button', { name: 'Choose model: loaded.gguf' })).toBeEnabled();
    const runtimeButton = within(execution).getByRole('button', { name: 'Model settings' });
    expect(runtimeButton).toHaveTextContent('llama.cpp · cpu · b123');
    fireEvent.click(runtimeButton);
    const settings = await screen.findByRole('dialog', { name: 'Model settings editor' });
    expect(settings).toHaveTextContent('runtime');
    expect(store.start).not.toHaveBeenCalled();
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it('opens the last saved model settings when stopped without starting the model', async () => {
    store.status = { state: 'stopped', model: 'model.gguf' };
    mount();
    expect(screen.queryByText('model.gguf')).not.toBeInTheDocument();
    expect(document.querySelector('.aiolm-context-runtime')).toHaveTextContent('Model settings');
    expect(document.querySelector('.aiolm-context-runtime')).not.toHaveTextContent('llama.cpp');
    expect(screen.getByRole('button', { name: 'Start' })).toBeEnabled();
    await chooseModel(screen.getByRole('button', { name: 'Choose model' }));
    const editor = await screen.findByRole('dialog', { name: 'Model settings editor' });
    expect(editor).toHaveAttribute('data-fresh', 'true');
    expect(editor).toHaveTextContent('runtime');
    expect(screen.getByLabelText('Editor model')).toHaveValue('model.gguf');
    expect(store.start).not.toHaveBeenCalled();
    expect(store.updateConfig).not.toHaveBeenCalled();
  });

  it('reopens the last launch from Load model, starts it from the header Start, and loads another model from the runtime', async () => {
    store = createTestStore({ active_model: 'models/startup.gguf' });
    store.status = { state: 'stopped' };
    saveLastModelLaunch({ ...store.cfg!, active_model: 'models/recent.gguf', ctx_size: 1024 },
      { model: 'models/recent.gguf', settings: {}, system_prompt: 'Synthetic prompt' });
    const view = mount();
    await chooseModel(screen.getByRole('button', { name: 'Choose model' }));
    const editor = await screen.findByRole('dialog', { name: 'Model settings editor' });
    expect(editor).toHaveAttribute('data-mode', 'default');
    expect(editor).toHaveAttribute('data-fresh', 'true');
    expect(editor).toHaveTextContent('tuning');
    expect(screen.getByLabelText('Editor model')).toHaveValue('models/recent.gguf');
    fireEvent.click(screen.getByRole('button', { name: 'Close editor' }));

    vi.spyOn(api, 'sessionList').mockResolvedValue([]);
    vi.spyOn(api, 'serverStatus').mockResolvedValue({ state: 'stopped' });
    vi.spyOn(api, 'preflightLaunch').mockImplementation(async cfg => structuredClone(cfg));
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(store.start).toHaveBeenCalledOnce());
    const [started, restart, options] = vi.mocked(store.start).mock.calls[0] ?? [];
    expect(started).toMatchObject({ active_model: 'models/recent.gguf', ctx_size: 1024 });
    expect(restart).toBe(false);
    expect(options).toMatchObject({ persist: false });
    expect(store.updateConfig).not.toHaveBeenCalled();

    view.unmount();
    store.status = { state: 'running', model: 'models/recent.gguf' };
    mount();
    await chooseModel(screen.getByRole('button', { name: 'Choose model: recent.gguf' }));
    const another = await screen.findByRole('dialog', { name: 'Model settings editor' });
    expect(another).toHaveAttribute('data-mode', 'session');
    expect(another).toHaveTextContent('runtime');
  });

  it("reports download progress in the header center without re-rendering mounted panels", async () => {
    mount();
    await screen.findByText("Dashboard overview");
    act(() => { registerTask({ id: "model-download:dl-1", kind: "model-download", repoId: "owner/model", filePath: "model.gguf", label: "model.gguf", interruptible: true, received: 0, total: 100 }); });
    const activityTrigger = screen.getByTestId("activity-center-trigger");
    expect(activityTrigger).toBeVisible();
    expect(screen.queryByTestId("activity-center-badge")).not.toBeInTheDocument();
    const downloadsTrigger = screen.getByTestId("downloads-center-trigger");
    expect(downloadsTrigger).toHaveAccessibleName("Downloads: 1 active (0%)");
    expect(within(downloadsTrigger).getByTestId("downloads-center-badge")).toHaveTextContent("1");
    const renders = dashboardRenders;
    // A download reports up to ten progress events a second without waking the workspace.
    for (const received of [10, 20, 30, 40, 50]) act(() => { updateTask("model-download:dl-1", { received }); });
    expect(dashboardRenders).toBe(renders);
    expect(downloadsTrigger).toHaveAccessibleName("Downloads: 1 active (50%)");
    act(() => { finishTask("model-download:dl-1", "failed", "Network lost"); });
    const popover = await screen.findByTestId("downloads-center-popover");
    expect(within(popover).getByText("Network lost")).toBeVisible();
    expect(within(popover).getByRole("button", { name: "Dismiss: model.gguf" })).toBeVisible();
    expect(screen.queryByTestId("activity-center-badge")).not.toBeInTheDocument();
  });

  it.each(["failed", "crashed"] as const)("reveals a %s background task and draws attention to later failures after collapse", async state => {
    mount();
    await screen.findByText("Dashboard overview");
    const trigger = screen.getByTestId("activity-center-trigger");
    const popover = screen.getByTestId("activity-center-popover");
    const detail = ["Runtime connection lost", ...Array.from({ length: 8 }, (_, index) => `Diagnostic line ${index}: connection closed unexpectedly`)].join("\n");
    act(() => { registerTask({ id: "background-runtime", kind: "runtime", label: "Background runtime", interruptible: true }); });
    expect(popover).toHaveAttribute("hidden");

    act(() => { finishTask("background-runtime", state, detail); });
    expect(popover).not.toHaveAttribute("hidden");
    expect(screen.getByText("Runtime connection lost")).toBeVisible();
    const full = screen.getByLabelText("Full diagnostic");
    expect(full).not.toBeVisible();
    fireEvent.click(screen.getByText("Show full diagnostic"));
    expect(full).toBeVisible();
    expect(full).toHaveTextContent("Diagnostic line 7: connection closed unexpectedly");
    expect(screen.getByRole("button", { name: "Dismiss: Background runtime" })).toBeVisible();
    expect(screen.getAllByText("Background runtime")).toHaveLength(1);

    fireEvent.click(trigger);
    expect(popover).toHaveAttribute("hidden");
    act(() => { updateTask("background-runtime", { phase: "Diagnostic updated" }); });
    expect(popover).toHaveAttribute("hidden");
    expect(trigger).toHaveClass("is-error");
    act(() => { registerTask({ id: "background-benchmark", kind: "benchmark", label: "Background benchmark", interruptible: true }); });
    expect(popover).toHaveAttribute("hidden");
    act(() => { finishTask("background-benchmark", "failed", "Benchmark worker disconnected"); });
    expect(popover).not.toHaveAttribute("hidden");
    expect(screen.getByText("Benchmark worker disconnected")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss: Background runtime" }));
    expect(screen.queryByText("Background runtime")).not.toBeInTheDocument();

    fireEvent.click(trigger);
    expect(popover).toHaveAttribute("hidden");
    act(() => {
      removeTask("background-benchmark");
      registerTask({ id: "replacement-task", kind: "other", label: "Replacement task", state: "failed", detail: "A different background operation failed", interruptible: true });
    });
    expect(popover).not.toHaveAttribute("hidden");
    expect(screen.getByText("A different background operation failed")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss: Replacement task" }));
    expect(popover).toHaveAttribute("hidden");
    expect(trigger).not.toHaveClass("is-error");
    expect(screen.queryByTestId("activity-center-badge")).not.toBeInTheDocument();
  });

  it.each(["completed", "cancelled"] as const)("does not flag %s background work as a failure", async state => {
    mount();
    await screen.findByText("Dashboard overview");
    const trigger = screen.getByTestId("activity-center-trigger");
    const popover = screen.getByTestId("activity-center-popover");
    act(() => { registerTask({ id: "expected-finish", kind: "other", label: "Expected finish", interruptible: true }); });
    act(() => { finishTask("expected-finish", state); });
    expect(popover).toHaveAttribute("hidden");
    expect(trigger).not.toHaveClass("is-error");
    fireEvent.click(trigger);
    expect(popover).not.toHaveAttribute("hidden");
    expect(screen.getByText(state === "completed" ? "Completed" : "Cancelled")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss: Expected finish" }));
    expect(popover).toHaveAttribute("hidden");
    expect(screen.queryByTestId("activity-center-badge")).not.toBeInTheDocument();
  });

  it("keeps failed model launches in their floating header popover without opening ordinary activity", async () => {
    mount();
    await screen.findByText("Dashboard overview");
    act(() => { registerTask({ id: "separate-launch", kind: "model-launch", label: "Work model", interruptible: true }); });
    act(() => { finishTask("separate-launch", "failed", "Model engine could not start"); });
    const activityPopover = screen.getByTestId("activity-center-popover");
    expect(activityPopover).toHaveAttribute("hidden");
    expect(screen.queryByTestId("activity-center-badge")).not.toBeInTheDocument();
    const launch = await screen.findByTestId("launch-status-popover");
    expect(within(launch).getByRole("alert")).toHaveTextContent("Model engine could not start");
    fireEvent.click(within(launch).getByRole("button", { name: "Dismiss: Work model" }));
    expect(screen.queryByTestId("launch-status-popover")).not.toBeInTheDocument();
    expect(screen.getByTestId("launch-status-trigger")).toBeVisible();
  });

  it("guards navigation while settings can open without leaving the current workspace", async () => {
    mount();
    fireEvent.click(mainTab("Inference engines"));
    await screen.findByText("Saved runtime settings");
    act(() => { registerTask({id:"blocked-navigation",kind:"other",label:"Saving work",interruptible:false}); });
    fireEvent.click(mainTab("Library"));
    const confirmation = await screen.findByRole("dialog", { name: "Confirm" });
    expect(confirmation).toHaveTextContent("Leaving now may interrupt Saving work. Continue?");
    fireEvent.click(within(confirmation).getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Saved runtime settings" })).toBeVisible();
    await chooseModel(screen.getByRole("button",{name:"Choose model"}));
    await screen.findByRole("dialog", { name: "Model settings editor" });
    fireEvent.click(screen.getByRole("button", { name: "Close editor" }));
    fireEvent.click(screen.getByText("Saved runtime settings"));
    expect(await screen.findByText("profiles")).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "Confirm" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Saved runtime settings" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close editor" }));
    fireEvent.click(mainTab("Library"));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Confirm" })).getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText("Model library")).toBeVisible();
  });

  it("applies typography preferences in place without remounting the conversation", async () => {
    mount();
    fireEvent.click(mainTab("Chat"));
    const draft = await screen.findByLabelText("Conversation draft");
    fireEvent.change(draft, { target: { value: "Keep this" } });
    expect(document.documentElement.style.getPropertyValue("--font-sans")).toBe("");
    fireEvent.click(mainTab("Settings"));
    fireEvent.click(await screen.findByRole("tab", { name: "Appearance" }, { timeout: 5000 }));
    fireEvent.click(screen.getByRole("combobox", { name: "App font" }));
    fireEvent.click(screen.getByRole("option", { name: "Serif" }));
    fireEvent.click(screen.getByRole("tab", { name: "Chat" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Chat line spacing" }));
    fireEvent.click(screen.getByRole("option", { name: "Relaxed" }));
    expect(document.documentElement.style.getPropertyValue("--font-sans")).toMatch(/serif$/);
    expect(document.documentElement.style.getPropertyValue("--chat-prose-leading")).toBe("1.9");
    expect(storedPreferenceValues()).toMatchObject({ appearance: { fontFamily: "serif" }, chat: { lineSpacing: "relaxed" } });
    fireEvent.click(mainTab("Chat"));
    expect(screen.getByLabelText("Conversation draft")).toBe(draft);
    expect(draft).toHaveValue("Keep this");
    document.documentElement.removeAttribute("style");
  });

  it("keeps inference engines beside conversations and retains the conversation draft", async () => {
    mount();
    fireEvent.click(mainTab("Chat"));
    fireEvent.change(await screen.findByLabelText("Conversation draft"), { target: { value: "Keep this" } });
    fireEvent.click(mainTab("Inference engines"));
    fireEvent.click(await screen.findByText("Saved runtime settings"));
    expect(await screen.findByText("profiles")).toBeVisible();
    expect(store.start).not.toHaveBeenCalled();
    expect(store.stop).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close editor" }));
    fireEvent.click(mainTab("Chat"));
    expect(screen.getByLabelText("Conversation draft")).toHaveValue("Keep this");
    fireEvent.click(mainTab("Inference engines"));
    expect(screen.getByRole("button", { name: "Saved runtime settings" })).toBeVisible();
  });

  it("offers one API server destination and no separate gateways page", async () => {
    mount();
    const navigation = screen.getByRole("navigation", { name: "Primary navigation" });
    expect(within(navigation).getAllByRole("button", { name: /API server|Gateways|Local API/ })).toHaveLength(1);
    expect(within(navigation).queryByRole("button", { name: /Gateways/ })).not.toBeInTheDocument();
    fireEvent.click(mainTab("API server"));
    expect(await screen.findByText("API server content")).toBeVisible();
  });

  it("has no separate diagnostics, loaded-sessions, or projects destinations", () => {
    mount();
    const navigation = screen.getByRole("navigation", { name: "Primary navigation" });
    for (const name of [/Diagnostics/, /Loaded sessions/, /Projects/]) expect(within(navigation).queryByRole("button", { name })).not.toBeInTheDocument();
  });

  it("keeps a failed launch's runtime log with its error and offers no diagnostics page", async () => {
    store.status = { state: "failed", error: "Synthetic startup failure", log_tail: "synthetic engine log tail" };
    mount();
    const alert = await screen.findByRole("alert");
    await waitFor(() => expect(alert).toBeVisible());
    expect(alert).toHaveTextContent("Synthetic startup failure");
    expect(within(alert).queryByRole("button", { name: /diagnostics/i })).not.toBeInTheDocument();
    const full = within(alert).getByLabelText("Full diagnostic");
    expect(full).not.toBeVisible();
    fireEvent.click(within(alert).getByText("Show full diagnostic"));
    expect(full).toHaveTextContent("synthetic engine log tail");
  });

  it("lets the API server page send people to the model library to load a model", async () => {
    mount();
    fireEvent.click(mainTab("API server"));
    fireEvent.click(await screen.findByRole("button", { name: "Load a model" }));
    expect(await screen.findByText("Model library")).toBeVisible();
    expect(mainTab("Library")).toHaveAttribute("aria-current", "page");
  });

  it("keeps ten destinations and opens model selection over the current screen", async () => {
    mount();
    fireEvent.click(mainTab("Library"));
    await screen.findByText("Model library");
    expect(within(screen.getByRole("navigation", { name: "Primary navigation" })).getAllByRole("button")).toHaveLength(10);
    fireEvent.click(mainTab("Inference engines"));
    await screen.findByText("Saved runtime settings");
    await chooseModel(screen.getByRole("button", { name: "Choose model" }));
    expect(await screen.findByRole("dialog", { name: "Model settings editor" })).toBeVisible();
    expect(mainTab("Inference engines")).toHaveAttribute("aria-current", "page");
  });

  it("starts collapsed as a named icon rail, floats on hover, and pins open when toggled", async () => {
    const { container } = mount();
    const toggle = screen.getByRole("button", { name: "Expand sidebar" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const sidebar = document.getElementById(toggle.getAttribute("aria-controls")!)!;
    expect(sidebar).toContainElement(toggle);
    expect(container.querySelectorAll(`[id="${sidebar.id}"]`)).toHaveLength(1);
    expect(container.querySelector(".app-shell")).toHaveClass("app-shell--rail");

    const rail = within(sidebar).getByRole("navigation", { name: "Primary navigation" });
    expect(within(rail).getAllByRole("button")).toHaveLength(10);
    expect(within(rail).getByRole("heading", { name: "Workspace" })).toBeInTheDocument();
    expect(within(rail).getByRole("button", { name: "Dashboard" })).toHaveAttribute("aria-current", "page");

    fireEvent.click(within(rail).getByRole("button", { name: "Chat" }));
    expect(await screen.findByLabelText("Conversation draft")).toBeVisible();
    expect(within(rail).getByRole("button", { name: "Chat" })).toHaveAttribute("aria-current", "page");
    expect(within(rail).getByRole("button", { name: "Chat" })).toHaveAttribute("title", "Chat");
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    const drawerLinks = container.querySelectorAll(".aiolm-drawer .aiolm-nav-link");
    expect(drawerLinks).toHaveLength(10);
    drawerLinks.forEach(link => expect(link).not.toHaveAttribute("title"));

    fireEvent.pointerEnter(sidebar, { pointerType: "mouse" });
    await waitFor(() => expect(sidebar).toHaveClass("is-floating"));
    expect(container.querySelector(".app-shell")).toHaveClass("app-shell--rail");
    expect(within(rail).getByRole("button", { name: "Chat" })).not.toHaveAttribute("title");
    fireEvent.pointerLeave(sidebar, { pointerType: "mouse" });
    await waitFor(() => expect(sidebar).not.toHaveClass("is-floating"));
    expect(within(rail).getByRole("button", { name: "Chat" })).toHaveAttribute("title", "Chat");

    toggle.focus();
    fireEvent.click(toggle);
    expect(toggle).toHaveAccessibleName("Collapse sidebar");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveFocus();
    expect(container.querySelector(".app-shell")).not.toHaveClass("app-shell--rail");
    expect(within(rail).getByRole("button", { name: "Chat" })).not.toHaveAttribute("title");

    fireEvent.click(toggle);
    expect(toggle).toHaveAccessibleName("Expand sidebar");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(container.querySelector(".app-shell")).toHaveClass("app-shell--rail");
  });

  it("provides a single global unload action even during model load", async () => {
    store.status = { state: "starting" }; store.busy = true;
    mount();
    expect(document.querySelector(".aiolm-status")).toHaveTextContent("loading model");
    const stop = screen.getByRole("button", { name: "Unload" });
    expect(stop).toBeEnabled();
    fireEvent.click(stop);
    expect(store.stop).toHaveBeenCalledOnce();
    fireEvent.click(mainTab("Library"));
    await screen.findByText("Model library");
    expect(screen.getAllByRole("button", { name: "Unload" })).toHaveLength(1);
  });

  it("describes the header in model terms and unloads the model while a response is active", () => {
    store.status = { state: "running" };
    setSessionActivity("default", true);
    mount();
    expect(document.querySelector(".aiolm-status")).toHaveTextContent("model loaded");
    fireEvent.click(screen.getByRole("button", { name: "Unload" }));
    expect(store.stop).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog", { name: "Model settings editor" })).not.toBeInTheDocument();
    expect(store.start).not.toHaveBeenCalled();
  });

  it("keeps the header Start/Unload toggle fixed and starts a saved model or opens settings when none is set", async () => {
    store = createTestStore({ active_model: "models/ready.gguf" });
    store.status = { state: "stopped" };
    const view = mount();
    expect(screen.getByTestId("downloads-center-trigger")).toBeVisible();
    expect(screen.getByTestId("activity-center-trigger")).toBeVisible();
    expect(screen.getByTestId("launch-status-trigger")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(store.start).toHaveBeenCalledOnce());

    view.unmount();
    store = createTestStore({ active_model: "" });
    store.status = { state: "stopped" };
    mount();
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    expect(await screen.findByRole("dialog", { name: "Model settings editor" })).toBeVisible();
    expect(store.start).not.toHaveBeenCalled();
  });

  it('names the loaded snapshot in the header even when the public model ID and next selected model differ', () => {
    const path = '/synthetic/cache/models--community--Qwen-model/snapshots/' + 'a'.repeat(40);
    store = createTestStore({ active_model: '/synthetic/next-model' });
    store.status = { state: 'running', model: 'served-alias', execution: { active_model: path } };
    mount();
    expect(screen.getByRole('button', { name: 'Choose model: Qwen-model' })).toHaveAttribute('title', path);
    expect(document.querySelector('.aiolm-context-model')).toHaveTextContent('Qwen-model');
    expect(store.status.model).toBe('served-alias');
  });

  it("keeps benchmark state when changing tuning sections", async () => {
    mount();
    fireEvent.click(mainTab("Library"));
    fireEvent.click(mainTab("Benchmark"));
    fireEvent.change(await screen.findByLabelText("Benchmark result"), { target: { value: "completed 24 t/s" } });
    fireEvent.click(mainTab("Inference engines"));
    fireEvent.click(await screen.findByText('Saved runtime settings'));
    expect(await screen.findByText("profiles")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close editor" }));
    fireEvent.click(mainTab("Benchmark"));
    expect(screen.getByLabelText("Benchmark result")).toHaveValue("completed 24 t/s");
  });

  it("follows a named session loaded while the default slot is stopped and unloads only that session", async () => {
    vi.spyOn(api, "isNativeRuntimeAvailable").mockReturnValue(true);
    const syncSpy = vi.spyOn(api, "syncTrayState").mockResolvedValue(undefined);
    const summaries = vi.spyOn(api, "sessionSummaryList").mockResolvedValue([
      { id: "default", name: "default", state: "stopped" },
      { id: "coder", name: "coder", state: "running", model: "models/coder.gguf", url: "http://127.0.0.1:8091/v1" },
    ]);
    const unload = vi.spyOn(api, "sessionUnload").mockResolvedValue(undefined);
    store.status = { state: "stopped" };
    mount();
    expect(await screen.findByRole("button", { name: "Choose model: coder.gguf" })).toBeVisible();
    expect(screen.getByTestId("launch-status-trigger")).toHaveTextContent("model loaded");
    await waitFor(() => expect(syncSpy).toHaveBeenLastCalledWith("en", "running", "coder.gguf"));

    fireEvent.click(screen.getByRole("button", { name: "Model settings" }));
    const editor = await screen.findByRole("dialog", { name: "Model settings editor" });
    expect(editor).toHaveTextContent("runtime");
    expect(screen.getByLabelText("Editor model")).toHaveValue("models/coder.gguf");
    fireEvent.click(screen.getByRole("button", { name: "Close editor" }));

    summaries.mockResolvedValue([{ id: "default", name: "default", state: "stopped" }]);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Unload coder.gguf" })); });
    expect(unload).toHaveBeenCalledWith("coder");
    expect(store.stop).not.toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: "Choose model" })).toBeVisible();
    await waitFor(() => expect(syncSpy).toHaveBeenLastCalledWith("en", "stopped", null));
  });

  it("aims the header action at a failed named session it shows instead of the default slot", async () => {
    vi.spyOn(api, "isNativeRuntimeAvailable").mockReturnValue(true);
    vi.spyOn(api, "syncTrayState").mockResolvedValue(undefined);
    const load = vi.spyOn(sessionLoad, "loadSession").mockResolvedValue(undefined);
    const unload = vi.spyOn(api, "sessionUnload").mockResolvedValue(undefined);
    const summaries = vi.spyOn(api, "sessionSummaryList").mockResolvedValue([
      { id: "coder", name: "coder", state: "failed", model: "models/coder.gguf" },
    ]);
    const coder: api.SessionDefinition = {
      id: "coder", name: "coder", enabled: true,
      models: { primary_model: "models/coder.gguf", mmproj: "", draft_model: "" },
      gpu: { gpu_ids: [], main_gpu: null, split_mode: "none", tensor_split: [], draft_gpu_id: null },
    };
    store.cfg = { ...store.cfg!, sessions: [coder] };
    store.status = { state: "stopped" };
    const view = mount();

    // A saved failure is retried as that session, never by starting the default model.
    const retry = await screen.findByRole("button", { name: "Load coder.gguf" });
    await act(async () => { fireEvent.click(retry); });
    expect(load).toHaveBeenCalledWith(coder, expect.anything());
    expect(load.mock.calls[0]?.[1]).not.toHaveProperty("stopExisting");
    expect(store.start).not.toHaveBeenCalled();
    view.unmount();

    // A failure that was never saved cannot be retried from the header, only cleared.
    summaries.mockResolvedValue([{ id: "vision", name: "vision", state: "crashed", model: "models/vision.gguf" }]);
    mount();
    const clear = await screen.findByRole("button", { name: "Unload vision.gguf" });
    await act(async () => { fireEvent.click(clear); });
    expect(unload).toHaveBeenCalledWith("vision");
    expect(store.start).not.toHaveBeenCalled();
    expect(store.stop).not.toHaveBeenCalled();
  });

  it("supports global keyboard shortcuts (Ctrl+,, Ctrl+B, Ctrl+N) and syncs native tray presentation", async () => {
    vi.spyOn(api, "isNativeRuntimeAvailable").mockReturnValue(true);
    const syncSpy = vi.spyOn(api, "syncTrayState").mockResolvedValue(undefined);
    const newThreadListener = vi.fn();
    window.addEventListener("aiolm:chat-new-thread", newThreadListener);
    try {
      const { container } = mount();
      await screen.findByText("Dashboard overview");
      await waitFor(() => expect(syncSpy).toHaveBeenCalledWith("en", "stopped", null));
      fireEvent.click(mainTab("Chat"));
      await screen.findByLabelText("Conversation draft");

      expect(container.querySelector(".app-shell")).toHaveClass("app-shell--rail");
      fireEvent.keyDown(window, { key: "b", ctrlKey: true });
      expect(container.querySelector(".app-shell")).not.toHaveClass("app-shell--rail");

      fireEvent.keyDown(window, { key: "n", ctrlKey: true });
      expect(newThreadListener).toHaveBeenCalledTimes(1);

      const input = screen.getByLabelText("Conversation draft");
      fireEvent.keyDown(input, { key: "b", ctrlKey: true });
      expect(container.querySelector(".app-shell")).not.toHaveClass("app-shell--rail");
      fireEvent.keyDown(input, { key: "n", ctrlKey: true });
      expect(newThreadListener).toHaveBeenCalledTimes(2);

      fireEvent.keyDown(window, { key: "b", ctrlKey: true });
      expect(container.querySelector(".app-shell")).toHaveClass("app-shell--rail");

      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      expect(mainTab("Settings")).toHaveAttribute("aria-current", "page");

      fireEvent.click(mainTab("Library"));
      await screen.findByText("Model library");
      fireEvent.keyDown(window, { key: "n", ctrlKey: true });
      expect(newThreadListener).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener("aiolm:chat-new-thread", newThreadListener);
    }
  });

  it("opens, toggles, and navigates via the Ctrl+K command palette", async () => {
    mount();
    await screen.findByText("Dashboard overview");

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const search = screen.getByRole("searchbox");

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(dialog).not.toHaveAttribute("open");
    expect(screen.queryByRole("searchbox", { name: /Search workspaces/ })).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const reopenedDialog = await screen.findByRole("dialog", { name: "Command palette" });
    const searchReopened = within(reopenedDialog).getByRole("searchbox", { name: /Search workspaces/ });
    expect(searchReopened).not.toBe(search);
    expect(within(reopenedDialog).getByRole("button", { name: /New chat/ })).toBeInTheDocument();
    expect(within(reopenedDialog).getByRole("button", { name: /Select model/ })).toBeInTheDocument();
    expect(within(reopenedDialog).getByRole("button", { name: /^Start$/ })).toBeInTheDocument();
    for (const omitted of ["Toggle sidebar", "Runtime & GPU settings", "Performance & tuning", "Profiles", "Auxiliary models & LoRA", "Reduce motion", "llama.cpp"]) {
      expect(within(reopenedDialog).queryByRole("button", { name: new RegExp(omitted) })).not.toBeInTheDocument();
    }
    fireEvent.change(searchReopened, { target: { value: "settings" } });
    fireEvent.keyDown(searchReopened, { key: "Enter" });

    expect(await screen.findByRole("tab", { name: "Appearance" }, { timeout: 5000 })).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "Command palette" })).not.toBeInTheDocument();
    expect(screen.queryByRole("searchbox", { name: /Search workspaces/ })).not.toBeInTheDocument();
  });

  it("deep-links from Ctrl+K to detailed settings, inference engines, and saved chats", async () => {
    localStorage.setItem(CHAT_WORKSPACE_KEY, JSON.stringify({
      activeThreadId: "thread-other",
      threads: [
        { id: "thread-other", title: "Default topic", systemPrompt: "", createdAt: 1000, updatedAt: 1000, messages: [{ role: "user", content: "Hello" }] },
        { id: "thread-cmd", title: "Synthetic chat thread", systemPrompt: "", createdAt: 1500, updatedAt: 2000, messages: [{ role: "user", content: "Inspect GGUF quantization" }] },
      ],
    }));

    mount();
    await screen.findByText("Dashboard overview");

    // 1. Jump to detailed setting ("Reduce motion") -> Settings / Appearance tab -> focuses switch
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    let dialog = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.change(within(dialog).getByRole("searchbox"), { target: { value: "Reduce motion" } });
    const reduceMotionBtn = within(dialog).getByRole("button", { name: /Reduce motion/ });
    expect(reduceMotionBtn).toBeInTheDocument();
    fireEvent.keyDown(within(dialog).getByRole("searchbox"), { key: "Enter" });

    const reduceMotionSwitch = await screen.findByRole("switch", { name: "Reduce motion" }, { timeout: 5000 });
    expect(reduceMotionSwitch).toBeVisible();
    await waitFor(() => expect(reduceMotionSwitch).toHaveFocus());

    // 2. Jump to inference engine ("llama.cpp")
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    dialog = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.change(within(dialog).getByRole("searchbox"), { target: { value: "llama.cpp" } });
    expect(within(dialog).getByRole("button", { name: /llama\.cpp/ })).toBeInTheDocument();
    fireEvent.keyDown(within(dialog).getByRole("searchbox"), { key: "Enter" });

    const runtimesBtn = await screen.findByRole("button", { name: "Saved runtime settings" }, { timeout: 5000 });
    expect(runtimesBtn).toHaveAttribute("data-engine-provider", "llama.cpp");

    // 3. Jump to saved chat thread ("Synthetic chat thread")
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    dialog = await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.change(within(dialog).getByRole("searchbox"), { target: { value: "Synthetic chat thread" } });
    expect(await within(dialog).findByRole("button", { name: /Synthetic chat thread/ })).toBeInTheDocument();
    fireEvent.keyDown(within(dialog).getByRole("searchbox"), { key: "Enter" });

    await waitFor(() => {
      expect(screen.getByLabelText("Conversation draft")).toHaveAttribute("data-thread-id", "thread-cmd");
    });
  });

  it('keeps first-run settings untouched when the setup module fails and retries by reloading', async () => {
    // Use a fresh registry only after the real-wizard cases, so a rejected
    // import cannot poison their cached module or replace their real behavior.
    vi.resetModules();
    const moduleLoaded = vi.fn();
    const reload = vi.fn();
    vi.doMock("../features/onboarding/Onboarding", () => {
      moduleLoaded();
      throw new Error("Setup module unavailable");
    });
    vi.stubGlobal("location", { ...window.location, reload });
    try {
      const [{ default: FreshApp }, { I18nProvider: FreshI18nProvider }] = await Promise.all([
        import("./App"),
        import("../shared/i18n/i18n"),
      ]);
      store = createTestStore({ onboarding_completed: false });
      const view = render(<FreshI18nProvider initialLocale="en"><FreshApp /></FreshI18nProvider>);
      // Vitest wraps the deliberately rejected factory in this outer Error.
      expect(await screen.findByRole('alert')).toHaveTextContent('There was an error when mocking a module');
      expect(moduleLoaded).toHaveBeenCalledTimes(1);
      expect(reload).not.toHaveBeenCalled();
      expect(store.updateConfig).not.toHaveBeenCalled();
      expect(store.cfg?.onboarding_completed).toBe(false);
      expect(localStorage.getItem('aiolm-preferences')).toBeNull();
      expect(screen.queryByRole('heading', { name: 'Choose your language' })).not.toBeInTheDocument();
      expect(screen.queryByText('Dashboard overview')).not.toBeInTheDocument();

      view.rerender(<FreshI18nProvider initialLocale="en"><FreshApp /></FreshI18nProvider>);
      expect(moduleLoaded).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(reload).toHaveBeenCalledTimes(1);
      expect(moduleLoaded).toHaveBeenCalledTimes(1);
      expect(store.updateConfig).not.toHaveBeenCalled();
      expect(localStorage.getItem('aiolm-preferences')).toBeNull();
    } finally {
      vi.doUnmock("../features/onboarding/Onboarding");
      vi.unstubAllGlobals();
    }
  });
});
