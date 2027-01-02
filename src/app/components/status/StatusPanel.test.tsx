import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TelemetryContext, type Telemetry } from "@/features/dashboard/telemetryContext";
import * as commands from "@/shared/api/commands";
import * as api from "@/shared/api/index";
import type { ActiveRequestProgress, SessionTelemetry } from "@/shared/api/telemetry";
import { publishRuntimeCatalog, type ProviderDescription } from "@/shared/api/providers";
import { I18nProvider } from "@/shared/i18n/i18n";
import { finishTask, getTaskSnapshot, registerTask, removeTask } from "@/shared/state/taskRegistry";
import { createTestStore } from "@/testing/appStore";
import { buildSyntheticSnapshot } from "@/testing/dashboardTelemetry";
import { useHeaderSessions, type HeaderSession } from "../../hooks/useHeaderSessions";
import StatusPanel from "./StatusPanel";

const summary = (id: string, state: api.ServerState, extra: Partial<api.SessionSummary> = {}): api.SessionSummary =>
  ({ id, name: id, state, model: `models/${id}.gguf`, url: `http://127.0.0.1:91${id.length}/v1`, ...extra });
const definition = (id: string): api.SessionDefinition => ({
  id, name: `Saved ${id}`, enabled: true,
  models: { primary_model: `models/${id}.gguf`, mmproj: "", draft_model: "" },
  gpu: { gpu_ids: [], main_gpu: null, split_mode: "none", tensor_split: [], draft_gpu_id: null },
});

interface Options {
  summaries?: api.SessionSummary[];
  state?: api.ServerState;
  saved?: api.SessionDefinition[];
  readings?: SessionTelemetry[];
  requests?: ActiveRequestProgress[];
  lastModel?: string;
  activeModel?: string;
  /** The last reading failed. */
  stale?: boolean;
  onClose?: () => void;
}

describe("status panel", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    act(() => { for (const task of getTaskSnapshot()) removeTask(task.id); });
  });

  const mount = ({ summaries = [], state = "running", saved = [], readings = [], requests = [], lastModel = "", activeModel = "models/default.gguf", stale = false, onClose }: Options = {}) => {
    const store = createTestStore({ active_model: activeModel, sessions: saved });
    store.status = state === "stopped" ? { state } : { state, model: activeModel };
    const list = vi.spyOn(api, "sessionSummaryList").mockResolvedValue(summaries);
    const unload = vi.spyOn(api, "sessionUnload").mockResolvedValue(undefined);
    const actions = { startDefault: vi.fn(async () => undefined), onStartLast: vi.fn(), onOpenModels: vi.fn(), onOpenSettings: vi.fn<(session: HeaderSession) => void>(), onOpenSavedSessions: vi.fn(), onRetryDefault: vi.fn<(model: string) => void>() };
    const telemetry = { snapshot: { ...buildSyntheticSnapshot(), sessions: readings, activeRequests: requests }, sessions: readings, stale, refreshNow: vi.fn() } as unknown as Telemetry;
    function Panel() {
      const controller = useHeaderSessions({ store, active: true, startDefault: actions.startDefault, stopDefault: async () => { await store.stop(); } });
      return (
        <>
          <StatusPanel controller={controller} lastModel={lastModel} canStart onStartLast={actions.onStartLast} onOpenModels={actions.onOpenModels} onOpenSettings={actions.onOpenSettings} onOpenSavedSessions={actions.onOpenSavedSessions} onRetryDefault={actions.onRetryDefault} sheet={onClose !== undefined} onClose={onClose ?? (() => undefined)} />
          <output>{controller.focused.id}</output>
        </>
      );
    }
    const view = render(<I18nProvider initialLocale="en"><TelemetryContext value={telemetry}><Panel /></TelemetryContext></I18nProvider>);
    return { ...view, ...actions, store, list, unload, refreshNow: telemetry.refreshNow };
  };
  const row = async (id: string) => {
    await waitFor(() => expect(document.querySelector(`[data-session-id="${id}"]`)).toBeInTheDocument());
    return within(document.querySelector<HTMLElement>(`[data-session-id="${id}"]`)!);
  };
  const line = (id: string) => document.querySelector(`[data-session-id="${id}"] .status-session__status`)!.textContent;
  const openDetails = async (id: string, name: string | RegExp) => {
    const item = await row(id);
    fireEvent.click(item.getByRole("button", { name, expanded: false }));
    return item;
  };
  const count = (label: string) => screen.getByText(label).nextElementSibling!.textContent;
  const reading = (id: string, extra: Partial<SessionTelemetry> = {}): SessionTelemetry => ({ ...buildSyntheticSnapshot().sessions[1]!, id, idleSeconds: 130, ...extra });

  it("lists every live and failed model once, and no stopped ones", async () => {
    mount({ summaries: [summary("coder", "running"), summary("vision", "failed")], saved: [definition("standby")] });
    await row("coder");
    await row("vision");
    expect(within(screen.getByRole("region", { name: "Requests" })).getAllByRole("listitem").map((item) => item.dataset.sessionId)).toEqual(["default", "coder", "vision"]);
    expect(line("default")).toBe("Ready");
    expect(line("vision")).toBe("Load failed");
    expect(screen.queryByText("standby.gguf")).not.toBeInTheDocument();
  });

  it("opens a model's details with its address, process and runtime", async () => {
    const view = mount({
      summaries: [summary("coder", "running", { name: "Saved coder", url: "http://127.0.0.1:8082/v1" })],
      readings: [reading("coder", { url: "http://127.0.0.1:8082/v1", queue: { running: 0, queued: 0, slotCapacity: 2, source: "engine", requestPhases: {}, slots: [] } })],
    });
    await row("coder");
    expect(line("coder")).toBe("ReadyLast used 2 min. ago");
    expect(screen.queryByText("5200")).not.toBeInTheDocument();
    const item = await openDetails("coder", /coder\.gguf/);
    const facts = Object.fromEntries([...document.querySelectorAll('[data-session-id="coder"] dl > div')].map((fact) => [fact.children[0]!.textContent, fact.children[1]!.textContent]));
    expect(facts).toMatchObject({ "Session": "Saved coder", "Address": "http://127.0.0.1:8082/v1", "PID": "5200", "Process RAM": "2.00 GiB", "Slots": "0 of 2 in use" });
    expect(facts["Uptime"]).toBeTruthy();

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    fireEvent.click(item.getByRole("button", { name: "Copy address" }));
    expect(writeText).toHaveBeenCalledWith("http://127.0.0.1:8082/v1");
    expect(await item.findByRole("button", { name: "Copied" })).toBeVisible();

    fireEvent.click(item.getByRole("button", { name: "Settings for coder.gguf" }));
    expect(view.onOpenSettings).toHaveBeenCalledWith(expect.objectContaining({ id: "coder" }));
  });

  it("names a session only when its name adds to the model's", async () => {
    const revision = "a".repeat(40);
    mount({ summaries: [
      summary("bare-alias", "running", { name: "Inkling-2-Mini-UD-Q4_K_XL.gguf", model: "Inkling-2-Mini-UD-Q4_K_XL" }),
      summary("shard", "running", { name: "model.safetensors", model: "/models/model-00001-of-00002.safetensors" }),
      summary("snapshot", "running", { name: "Qwen3-4B-MLX", model: `/lib/hf/org/Qwen3-4B-MLX/snapshots/${revision}` }),
      summary("repo-id", "running", { name: "gemma-3-4b", model: "acme/gemma-3-4b" }),
      summary("custom", "running", { name: "Saved coder", model: "models/coder.gguf" }),
    ] });
    for (const [id, name] of [["bare-alias", /Inkling/], ["shard", /model\.safetensors/], ["snapshot", /Qwen3-4B-MLX/], ["repo-id", /gemma-3-4b/]] as const) {
      expect((await openDetails(id, name)).queryByText("Session")).not.toBeInTheDocument();
    }
    expect((await openDetails("custom", /coder\.gguf/)).getByText("Saved coder")).toBeVisible();
    expect((await openDetails("default", /default\.gguf/)).getByText("Default")).toBeVisible();
  });

  it("names an automatically connected engine instead of its connection ID", async () => {
    const engineId = "custom.auto-0123456789abcdef";
    mount({ summaries: [summary("auto", "running", { provider_runtime: { provider: engineId, runtime_id: "connection-0123456789abcdef" } })] });
    await openDetails("auto", /auto\.gguf/);
    const runtime = screen.getByText("Engine").nextElementSibling!;
    expect(runtime).not.toHaveTextContent("0123456789abcdef");
    act(() => publishRuntimeCatalog([{ id: engineId, engine: "synthetic-server", server: "openai-v1", availability: { supported: true, detail: "" }, options: [] } as unknown as ProviderDescription]));
    await waitFor(() => expect(runtime).toHaveTextContent("synthetic-server"));
    act(() => publishRuntimeCatalog([]));
  });

  it("counts active and queued requests and describes each one's progress", async () => {
    const request = (id: string, sessionId: string, extra: Partial<ActiveRequestProgress>): ActiveRequestProgress =>
      ({ id, sessionId, model: "", source: "api", endpoint: "/v1/chat/completions", phase: "decoding", startedAtMs: 1_699_999_998_000, elapsedMs: 1500, ...extra });
    mount({
      summaries: [summary("coder", "running"), summary("open", "running")],
      readings: [
        reading("default", { activeRequests: 4, queue: {
          running: 2, queued: 2, slotCapacity: 2, source: "engine", requestPhases: { prefill: 1, decoding: 1 },
          slots: [
            { slotId: 0, taskId: 10, phase: "prefill", promptTokensProcessed: 2048, promptTokensTotal: 4096, promptTokensCached: 512, decodedTokens: 0, maxTokens: 256 },
            { slotId: 1, taskId: 11, phase: "decoding", decodedTokens: 64, maxTokens: 128 },
          ],
        } }),
        reading("coder", { activeRequests: 2, queue: { running: 2, queued: 3, slotCapacity: 4, source: "engine", requestPhases: {}, slots: [] } }),
        reading("open", { activeRequests: 1, queue: { running: 1, queued: 0, slotCapacity: 1, source: "engine", requestPhases: { decoding: 1 }, slots: [{ slotId: 0, phase: "decoding", decodedTokens: 64, maxTokens: null }] } }),
      ],
      requests: [
        request("req-a", "default", { phase: "prefill", elapsedMs: 800 }),
        request("req-b", "default", { decodedTokens: 64, maxTokens: 128, liveTps: 42.5 }),
        request("req-q", "default", { phase: "queued", elapsedMs: 500 }),
        request("req-open", "open", { decodedTokens: 64, maxTokens: null }),
      ],
    });
    await row("open");
    expect(count("Active")).toBe("5");
    expect(count("Queued")).toBe("5");

    const main = await row("default");
    expect(line("default")).toBe("Processing prompt50%, 2,048 / 4,096 tokens, 2 queued");
    expect(main.getByText("64 / 128 tokens, 42.5 tok/s")).toBeVisible();
    // Only prompt processing has a known end, so only it gets a bar.
    expect(main.getAllByRole("progressbar")).toHaveLength(1);
    expect(main.getByRole("progressbar")).toHaveAttribute("value", "50");

    expect(line("coder")).toBe("Processing3 queued");
    expect(line("open")).toBe("Generating64 tokens");
    expect((await row("open")).queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("unloads only the chosen model, and not while it answers requests the app cannot cancel", async () => {
    const view = mount({ summaries: [summary("coder", "running"), summary("busy", "running", { active_requests: 3 })] });
    const busy = (await row("busy")).getByRole("button", { name: "Unload busy.gguf" });
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute("title", "busy.gguf is answering 3 requests. Unload it after they finish.");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Unload coder.gguf" })); });
    expect(view.unload).toHaveBeenCalledExactlyOnceWith("coder");
    expect(view.store.stop).not.toHaveBeenCalled();
  });

  it("unloads all models, or says why it cannot", async () => {
    const unloadAll = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Session actions" }));
      await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: "Unload all" })); });
    };
    const blocked = mount({ summaries: [summary("coder", "running", { active_requests: 3 })] });
    await row("coder");
    await unloadAll();
    expect(screen.getByRole("alert")).toHaveTextContent("Some sessions are still answering requests, so they cannot all be unloaded.");
    expect(blocked.unload).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    blocked.unmount();

    const view = mount({ summaries: [summary("coder", "running")] });
    await row("coder");
    await unloadAll();
    expect(view.unload).toHaveBeenCalledWith("coder");
    expect(view.store.stop).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Session actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Saved sessions" }));
    expect(view.onOpenSavedSessions).toHaveBeenCalledOnce();
  });

  it("says why a session stopped on its own, which no load has recorded", async () => {
    mount({ summaries: [summary("coder", "failed")], readings: [reading("coder", { state: "failed", error: "Synthetic engine exit" })] });
    expect((await row("coder")).getByText("Synthetic engine exit")).toBeVisible();
  });

  it("lets the user choose which of several live models answers chats", async () => {
    const view = mount({ summaries: [summary("coder", "running")] });
    const coder = await openDetails("coder", /coder\.gguf/);
    expect(view.container.querySelector("output")).toHaveTextContent("default");
    fireEvent.click(coder.getByRole("button", { name: "Use in new chats", pressed: false }));
    expect(view.container.querySelector("output")).toHaveTextContent("coder");
    expect(coder.getByRole("button", { name: "Used in new chats", pressed: true })).toBeVisible();
    view.unmount();

    mount();
    expect((await openDetails("default", /default\.gguf/)).queryByRole("button", { name: /in new chats/ })).not.toBeInTheDocument();
  });

  it("offers the choice only between models that can answer a chat", async () => {
    mount({ summaries: [summary("embedder", "running", { engine: { chat_supported: false } } as Partial<api.SessionSummary>)] });
    await row("embedder");
    const item = await openDetails("default", /default\.gguf/);
    expect(item.queryByRole("button", { name: /in new chats/ })).not.toBeInTheDocument();
  });

  it("offers the last model again, or only model selection when there is none", () => {
    const first = mount({ state: "stopped", lastModel: "models/recent.gguf", saved: [definition("standby")] });
    expect(screen.getByText("No models loaded.")).toBeVisible();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Load recent.gguf" }));
    expect(first.onStartLast).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Load model" }));
    expect(first.onOpenModels).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Session actions" }));
    expect(screen.getByRole("menuitem", { name: "Unload all" })).toHaveAttribute("aria-disabled", "true");
    first.unmount();

    mount({ state: "stopped" });
    expect(screen.queryByRole("button", { name: /^Load .*gguf/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Load model" })).toBeVisible();
  });

  it("retries a failed saved session and only clears one that was never saved", async () => {
    const view = mount({ state: "stopped", summaries: [summary("vision", "crashed")] });
    expect((await row("vision")).getByText("Stopped unexpectedly")).toBeVisible();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Dismiss vision.gguf" })); });
    expect(view.unload).toHaveBeenCalledWith("vision");
    view.unmount();

    mount({ state: "stopped", summaries: [summary("coder", "failed")], saved: [definition("coder")] });
    expect((await row("coder")).getByRole("button", { name: "Retry coder.gguf" })).toBeEnabled();
  });

  it("retries a failed default load with the model its row names", async () => {
    const view = mount({ state: "failed", activeModel: "models/broken.gguf", lastModel: "models/other.gguf" });
    fireEvent.click((await row("default")).getByRole("button", { name: "Retry broken.gguf" }));
    expect(view.onRetryDefault).toHaveBeenCalledExactlyOnceWith("models/broken.gguf");
  });

  it("keeps a running model in charge of its row when replacing it failed", async () => {
    registerTask({ id: "replace", kind: "model-launch", targetId: "default", label: "next.gguf", interruptible: true });
    finishTask("replace", "failed", "Insufficient VRAM");
    const view = mount();
    const item = await row("default");
    expect(line("default")).toBe("Ready");
    expect(item.getByText("default.gguf")).toBeVisible();
    expect(item.getByRole("alert")).toHaveTextContent("next.gguf could not be loaded.");
    expect(item.getByRole("alert")).toHaveTextContent("Insufficient VRAM");
    expect(item.getByRole("button", { name: "Unload default.gguf" })).toBeEnabled();
    fireEvent.click(item.getByRole("button", { name: "Dismiss next.gguf" }));
    expect(item.queryByRole("alert")).not.toBeInTheDocument();
    expect(view.store.stop).not.toHaveBeenCalled();
  });

  it("clears a failed saved session together with its failed load", async () => {
    registerTask({ id: "load-coder", kind: "model-launch", targetId: "coder", label: "coder.gguf", interruptible: true });
    finishTask("load-coder", "failed", "Insufficient VRAM");
    const view = mount({ state: "stopped", summaries: [summary("coder", "failed")], saved: [definition("coder")] });
    const item = await row("coder");
    await act(async () => { fireEvent.click(item.getByRole("button", { name: "Dismiss coder.gguf" })); });
    expect(view.unload).toHaveBeenCalledWith("coder");
    expect(getTaskSnapshot()).toHaveLength(0);
  });

  it("says that readings stopped arriving instead of counting requests", async () => {
    const view = mount({ stale: true, readings: [reading("default", { activeRequests: 2 })] });
    expect(screen.getByText(/New readings are not arriving/)).toBeVisible();
    expect(count("Active")).toBe("—");
    expect(count("Queued")).toBe("—");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(view.refreshNow).toHaveBeenCalledOnce();
  });

  it("carries its own title and close button as a sheet", () => {
    const onClose = vi.fn();
    mount({ state: "stopped", onClose });
    expect(screen.getByRole("heading", { name: "Status" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close status panel" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("describes a failed slot without a model as having none selected", async () => {
    mount({ state: "failed", activeModel: "" });
    expect((await row("default")).getByText("No model selected")).toBeVisible();
    expect(line("default")).toBe("Load failed");
  });

  it("shows a load where its session is, with its step and a way to cancel it", async () => {
    const cancel = vi.fn(async () => undefined);
    registerTask({ id: "launch-1", kind: "model-launch", targetId: "default", label: "default.gguf", phase: "Loading weights", interruptible: true, cancel });
    mount({ state: "starting" });
    const item = await row("default");
    expect(screen.getAllByText("default.gguf")).toHaveLength(1);
    expect(line("default")).toBe("Loading weights");
    expect(item.getByRole("progressbar")).toBeVisible();
    await act(async () => { fireEvent.click(item.getByRole("button", { name: "Cancel loading default.gguf" })); });
    expect(cancel).toHaveBeenCalledOnce();
    expect(line("default")).toBe("Cancelling");
    expect(item.getByRole("button", { name: "Cancel loading default.gguf" })).toBeDisabled();
  });

  it("restores a load whose cancellation failed and says why", async () => {
    registerTask({ id: "launch-1", kind: "model-launch", label: "Qwen3-8B", interruptible: true, cancel: async () => { throw new Error("Synthetic cancel failure"); } });
    mount({ state: "stopped" });
    const item = await row("launch-1");
    await act(async () => { fireEvent.click(item.getByRole("button", { name: /^Cancel loading/ })); });
    expect(item.getByRole("alert")).toHaveTextContent("Synthetic cancel failure");
    expect(item.getByRole("button", { name: /^Cancel loading/ })).toBeEnabled();
  });

  it("keeps a failed load with its reason and a way back until it is dismissed", async () => {
    const reopen = vi.fn();
    registerTask({ id: "launch-fail", kind: "model-launch", label: "Llama-70B", interruptible: true, action: { label: "Return to model settings", onClick: reopen } });
    finishTask("launch-fail", "failed", "Insufficient VRAM");
    mount({ state: "stopped" });
    const item = await row("launch-fail");
    expect(item.getByRole("alert")).toHaveTextContent("Insufficient VRAM");
    fireEvent.click(item.getByRole("button", { name: "Return to model settings: Llama-70B" }));
    expect(reopen).toHaveBeenCalledOnce();
    fireEvent.click(item.getByRole("button", { name: "Dismiss Llama-70B" }));
    expect(screen.queryByText("Llama-70B")).not.toBeInTheDocument();
  });

  it("lets the user approve the exact recorded failure and confirms the saved approval", async () => {
    const allow = vi.spyOn(commands, "allowVerificationOverride")
      .mockRejectedValueOnce(new Error("Synthetic write failure"))
      .mockResolvedValueOnce(undefined);
    const key = "a".repeat(64);
    registerTask({ id: "recorded-failure", kind: "model-launch", label: "Synthetic model", interruptible: true });
    finishTask("recorded-failure", "failed", `Previous verification found wrong results. Approve verification override key ${key}.`);
    mount({ state: "stopped" });
    const override = await screen.findByRole("button", { name: "Run this runtime and GPU selection anyway" });
    expect(allow).not.toHaveBeenCalled();
    fireEvent.click(override);
    expect(await screen.findByText("Synthetic write failure")).toBeVisible();
    fireEvent.click(override);
    expect(await screen.findByText("Accepted. Start the model again to use this selection.")).toBeVisible();
    expect(override).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(override);
    expect(allow.mock.calls).toEqual([[key], [key]]);
  });
});
