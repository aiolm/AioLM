import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import * as api from "@/shared/api/index";
import * as sessionLoad from "@/features/models/lib/sessionLoad";
import { I18nProvider } from "@/shared/i18n/i18n";
import { setSessionActivity } from "@/shared/state/sessionActivity";
import type { AppStore } from "@/shared/state/store";
import { createTestStore } from "@/testing/appStore";
import {
  buildHeaderSessions,
  headerStatusTone,
  headerTrayState,
  resolveFocusedSession,
  sessionStopBlocked,
  traySummaryLabel,
  useHeaderSessions,
} from "./useHeaderSessions";

const summary = (id: string, state: api.ServerState, model = `models/${id}.gguf`, extra: Partial<api.SessionSummary> = {}): api.SessionSummary =>
  ({ id, name: id, state, model, url: `http://127.0.0.1:${9000 + id.length}/v1`, ...extra });
const definition = (id: string, model = `models/${id}.gguf`): api.SessionDefinition => ({
  id, name: `Saved ${id}`, enabled: true,
  models: { primary_model: model, mmproj: "", draft_model: "" },
  gpu: { gpu_ids: [], main_gpu: null, split_mode: "none", tensor_split: [], draft_gpu_id: null },
});

describe("header session focus", () => {
  const cfg = createTestStore({ active_model: "models/default.gguf" }).cfg;

  it("focuses default with nothing live and keeps the saved model for the ready list", () => {
    const sessions = buildHeaderSessions({ state: "stopped" }, [], cfg);
    const focused = resolveFocusedSession(sessions, null);
    expect(focused.isDefault).toBe(true);
    expect(focused.model).toBe("models/default.gguf");
    expect(headerStatusTone(focused, sessions)).toBe("neutral");
  });

  it("names the model a crashed default was running, not the saved selection", () => {
    const crashed = buildHeaderSessions({ state: "crashed", model: "models/ran.gguf" }, [], cfg);
    expect(resolveFocusedSession(crashed, null)).toMatchObject({ isDefault: true, state: "crashed", model: "models/ran.gguf" });
    const failed = buildHeaderSessions({ state: "failed" }, [], cfg);
    expect(resolveFocusedSession(failed, null).model).toBe("models/default.gguf");
  });

  it("focuses a named session running alone instead of the stopped default", () => {
    const sessions = buildHeaderSessions({ state: "stopped" }, [summary("default", "stopped"), summary("coder", "running")], cfg);
    expect(sessions.filter(session => session.isDefault)).toHaveLength(1);
    expect(resolveFocusedSession(sessions, null).id).toBe("coder");
  });

  it("prefers a live default, then a live pick, and falls back when the pick stops", () => {
    const live = buildHeaderSessions({ state: "running", model: "models/default.gguf" },
      [summary("coder", "running"), summary("vision", "starting")], cfg);
    expect(resolveFocusedSession(live, null).id).toBe("default");
    expect(resolveFocusedSession(live, "vision").id).toBe("vision");
    const pickStopped = buildHeaderSessions({ state: "running", model: "models/default.gguf" },
      [summary("coder", "running"), summary("vision", "stopped")], cfg);
    expect(resolveFocusedSession(pickStopped, "vision").id).toBe("default");
    const defaultStopped = buildHeaderSessions({ state: "stopped" }, [summary("coder", "running")], cfg);
    expect(resolveFocusedSession(defaultStopped, "vision").id).toBe("coder");
  });

  it("focuses the first failure when nothing is live and raises the tone for other sessions", () => {
    const failed = buildHeaderSessions({ state: "stopped" }, [summary("coder", "crashed")], cfg);
    const focused = resolveFocusedSession(failed, null);
    expect(focused.id).toBe("coder");
    expect(headerStatusTone(focused, failed)).toBe("danger");
    const mixed = buildHeaderSessions({ state: "running" }, [summary("coder", "failed"), summary("vision", "starting")], cfg);
    expect(headerStatusTone(resolveFocusedSession(mixed, null), mixed)).toBe("danger");
    const loading = buildHeaderSessions({ state: "running" }, [summary("vision", "starting")], cfg);
    expect(headerStatusTone(resolveFocusedSession(loading, null), loading)).toBe("warning");
  });

  it("takes a named session's runtime from its saved execution and reported engine, and lists saved sessions as ready", () => {
    const saved = { ...definition("coder"), execution: { ctx_size: 16384 } } as api.SessionDefinition;
    const withSaved = { ...cfg!, sessions: [saved, definition("idle")] };
    const sessions = buildHeaderSessions({ state: "stopped" },
      [summary("coder", "running", "models/coder.gguf", { engine: { provider: "llama.cpp", runtime_id: "vulkan-b1" } as api.SessionSummary["engine"] })], withSaved);
    const coder = sessions.find(session => session.id === "coder")!;
    expect(coder.name).toBe("Saved coder");
    expect(coder.runtimeConfig).toMatchObject({ ctx_size: 16384, active_provider: "llama.cpp", active_runtime: "vulkan-b1" });
    expect(sessions.find(session => session.id === "idle")).toMatchObject({ state: "stopped", model: "models/idle.gguf" });
  });

  it("uses reported runtimes for native and external starting sessions", () => {
    const saved = {
      ...definition("native"),
      execution: { active_provider: "llama.cpp", active_backend: "cpu", active_build: "old" },
    } as api.SessionDefinition;
    const external = {
      ...definition("external"),
      execution: { active_provider: "llama.cpp", active_backend: "cpu", active_build: "old" },
    } as api.SessionDefinition;
    const withSaved = { ...cfg!, sessions: [saved, external] };
    const sessions = buildHeaderSessions({ state: "stopped" }, [
      summary("native", "starting", "models/native.gguf", {
        runtime: { backend: "cuda", build: "b9000" },
      }),
      summary("external", "starting", "models/external.gguf", {
        provider_runtime: { provider: "custom.auto-0123456789abcdef", runtime_id: "connection-0123456789abcdef" },
      }),
    ], withSaved);
    expect(sessions.find(session => session.id === "native")?.runtimeConfig).toMatchObject({
      active_provider: "llama.cpp", active_backend: "cuda", active_build: "b9000",
    });
    expect(sessions.find(session => session.id === "external")?.runtimeConfig).toMatchObject({
      active_provider: "custom.auto-0123456789abcdef", active_runtime: "connection-0123456789abcdef",
    });
  });
});

describe("header tray summary", () => {
  it("names the focused model alone or with a count that survives the tray's length limit", () => {
    const cfg = createTestStore().cfg;
    const sessions = buildHeaderSessions({ state: "running", model: "models/default.gguf" }, [summary("coder", "running"), summary("vision", "running")], cfg);
    const focused = resolveFocusedSession(sessions, null);
    expect(headerTrayState("running", focused, 1, "default.gguf", "{name} and {count} more")).toEqual({ state: "running", name: "default.gguf" });
    expect(headerTrayState("running", focused, 3, "Qwen3-32B", "{name} and {count} more")).toEqual({ state: "running", name: "Qwen3-32B and 2 more" });
    const long = traySummaryLabel("Synthetic-Instruct-70B-A8B-Preview-2507-UD-Q4_K_XL-Extra", 2, "{name} and {count} more");
    expect([...long].length).toBeLessThanOrEqual(48);
    expect(long.endsWith("… and 2 more")).toBe(true);
    expect(traySummaryLabel("모델", 3, "{name} 외 {count}개")).toBe("모델 외 3개");
  });

  it("reports a running named session while the default slot is stopped, and nothing when none are live", () => {
    const cfg = createTestStore().cfg;
    const named = buildHeaderSessions({ state: "stopped" }, [summary("coder", "running")], cfg);
    expect(headerTrayState("stopped", resolveFocusedSession(named, null), 1, "coder.gguf", "{name} and {count} more")).toEqual({ state: "running", name: "coder.gguf" });
    const idle = buildHeaderSessions({ state: "failed" }, [], cfg);
    expect(headerTrayState("failed", resolveFocusedSession(idle, null), 0, "", "{name} and {count} more")).toEqual({ state: "failed", name: null });
  });
});

describe("useHeaderSessions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setSessionActivity("coder", false);
  });
  const wrapper = ({ children }: { children: ReactNode }) => createElement(I18nProvider, { initialLocale: "en", children });
  const mount = (store: AppStore, summaries: api.SessionSummary[]) => {
    const list = vi.spyOn(api, "sessionSummaryList").mockResolvedValue(summaries);
    const unload = vi.spyOn(api, "sessionUnload").mockResolvedValue(undefined);
    const stopDefault = vi.fn(async () => undefined);
    const startDefault = vi.fn(async () => undefined);
    const view = renderHook(() => useHeaderSessions({ store, active: true, startDefault, stopDefault }), { wrapper });
    return { ...view, list, unload, stopDefault, startDefault };
  };

  it("counts other live sessions and falls back after the focused named session is unloaded", async () => {
    const store = createTestStore();
    store.status = { state: "running", model: "models/default.gguf" };
    const view = mount(store, [summary("coder", "running"), summary("vision", "running")]);
    await waitFor(() => expect(view.result.current.liveSessions).toHaveLength(3));
    expect(view.result.current.extraLiveCount).toBe(2);
    act(() => view.result.current.selectSession("coder"));
    expect(view.result.current.focused.id).toBe("coder");

    view.list.mockResolvedValue([summary("vision", "running")]);
    await act(async () => { await view.result.current.stopSession("coder"); });
    expect(view.unload).toHaveBeenCalledWith("coder");
    await waitFor(() => expect(view.result.current.focused.id).toBe("default"));
    expect(view.result.current.extraLiveCount).toBe(1);
    view.unmount();
  });

  it("refuses to unload a session answering requests it does not own, alone or with the rest", async () => {
    const store = createTestStore();
    store.status = { state: "running", model: "models/default.gguf" };
    const view = mount(store, [summary("coder", "running", "models/coder.gguf", { active_requests: 2 })]);
    await waitFor(() => expect(view.result.current.liveSessions).toHaveLength(2));
    const coder = view.result.current.sessions.find(session => session.id === "coder")!;
    expect(sessionStopBlocked(coder)).toBe(true);

    await act(async () => { await view.result.current.stopSession("coder"); });
    expect(view.unload).not.toHaveBeenCalled();
    expect(view.result.current.error).toBe("coder is answering 2 requests. Unload it after they finish.");

    await act(async () => { await view.result.current.stopAllSessions(); });
    expect(view.result.current.error).toBe("Some sessions are still answering requests, so they cannot all be unloaded.");
    expect(view.stopDefault).not.toHaveBeenCalled();

    // The app's own turn is cancelled by unloading, as the default header action always did.
    setSessionActivity("coder", true);
    expect(sessionStopBlocked(coder)).toBe(false);
    view.unmount();
  });

  it("unloads every live session, named ones before the default slot", async () => {
    const store = createTestStore();
    store.status = { state: "running", model: "models/default.gguf" };
    const view = mount(store, [summary("coder", "running"), summary("vision", "starting")]);
    await waitFor(() => expect(view.result.current.liveSessions).toHaveLength(3));
    const order: string[] = [];
    view.unload.mockImplementation(async id => { order.push(id); });
    view.stopDefault.mockImplementation(async () => { order.push("default"); });
    await act(async () => { await view.result.current.stopAllSessions(); });
    expect(order).toEqual(["coder", "vision", "default"]);
    expect(view.result.current.error).toBeNull();
    view.unmount();
  });

  it("loads a standby session alongside the live default without stopping it or saving a policy", async () => {
    const store = createTestStore();
    store.status = { state: "running", model: "models/default.gguf" };
    store.cfg = { ...store.cfg!, sessions: [definition("coder")] };
    const load = vi.spyOn(sessionLoad, "loadSession").mockResolvedValue(undefined);
    const view = mount(store, []);
    await act(async () => { await view.result.current.startSession("coder"); });
    expect(load).toHaveBeenCalledWith(expect.objectContaining({ id: "coder" }), expect.anything());
    expect(load.mock.calls[0]?.[1]).not.toHaveProperty("stopExisting");
    expect(view.stopDefault).not.toHaveBeenCalled();
    expect(store.updateConfig).not.toHaveBeenCalled();
    view.unmount();
  });
});
