import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import * as api from "@/shared/api/index";
import { I18nProvider } from "@/shared/i18n/i18n";
import { useModelName } from "@/shared/components/model/ModelName";
import type { AppStore } from "@/shared/state/store";
import { createTestStore } from "@/testing/appStore";
import HeaderSessionSwitcher from "./HeaderSessionSwitcher";
import { isLiveSessionState, useHeaderSessions, type HeaderSession } from "../../hooks/useHeaderSessions";

const summary = (id: string, state: api.ServerState, extra: Partial<api.SessionSummary> = {}): api.SessionSummary =>
  ({ id, name: id, state, model: `models/${id}.gguf`, url: `http://127.0.0.1:91${id.length}/v1`, ...extra });

function Harness({ store, onOpenSettings, onOpenModels }: { store: AppStore; onOpenSettings: (session: HeaderSession) => void; onOpenModels: () => void }) {
  const controller = useHeaderSessions({ store, active: true, startDefault: async () => undefined, stopDefault: async () => { await store.stop(); } });
  const model = isLiveSessionState(controller.focused.state) ? controller.focused.model : "";
  const name = useModelName(model);
  return (
    <>
      <HeaderSessionSwitcher controller={controller} triggerModel={model} triggerName={name} onOpenSettings={onOpenSettings} onOpenModels={onOpenModels} />
      <button type="button">Outside</button>
    </>
  );
}

describe("HeaderSessionSwitcher", () => {
  afterEach(() => vi.restoreAllMocks());

  const mount = (summaries: api.SessionSummary[], defaultState: api.ServerState = "running", savedSessions: api.SessionDefinition[] = []) => {
    const store = createTestStore({ active_model: "models/default.gguf", sessions: savedSessions });
    store.status = defaultState === "stopped" ? { state: "stopped" } : { state: defaultState, model: "models/default.gguf" };
    const list = vi.spyOn(api, "sessionSummaryList").mockResolvedValue(summaries);
    const unload = vi.spyOn(api, "sessionUnload").mockResolvedValue(undefined);
    const onOpenSettings = vi.fn();
    const onOpenModels = vi.fn();
    const view = render(<I18nProvider initialLocale="en"><Harness store={store} onOpenSettings={onOpenSettings} onOpenModels={onOpenModels} /></I18nProvider>);
    return { ...view, store, list, unload, onOpenSettings, onOpenModels };
  };
  const openSwitcher = async (name: string | RegExp) => {
    fireEvent.click(screen.getByRole("button", { name }));
    return screen.findByRole("dialog", { name: "Model sessions" });
  };

  it("shows no count for one live session and +N for the others", async () => {
    const single = mount([]);
    expect(screen.getByRole("button", { name: "Choose model: default.gguf" })).toHaveAttribute("aria-haspopup", "dialog");
    expect(document.querySelector(".aiolm-context-count")).toBeNull();
    single.unmount();

    mount([summary("coder", "running"), summary("vision", "running")]);
    const trigger = await screen.findByRole("button", { name: "Choose model: default.gguf, 2 more running" });
    expect(within(trigger).getByText("+2")).toHaveClass("aiolm-context-count");
  });

  it("names a named session running alone instead of prompting for a model", async () => {
    mount([summary("coder", "running")], "stopped");
    expect(await screen.findByRole("button", { name: "Choose model: coder.gguf" })).toBeVisible();
  });

  it("focuses a picked session, then closes and returns focus to the trigger", async () => {
    mount([summary("coder", "running", { active_requests: 1 })]);
    const popover = await openSwitcher(/Choose model: default\.gguf/);
    expect(within(popover).getByText("2 running")).toBeVisible();
    expect(popover.querySelector(".aiolm-session-row__check")).toBeNull();
    const defaultRow = popover.querySelector('[data-session-id="default"]') as HTMLElement;
    const coderRow = popover.querySelector('[data-session-id="coder"]') as HTMLElement;
    expect(defaultRow).toHaveClass("is-focused");
    expect(within(defaultRow).getAllByRole("button")[0]).toHaveAttribute("aria-current", "true");
    expect(coderRow).not.toHaveClass("is-focused");
    expect(within(coderRow).getAllByRole("button")[0]).not.toHaveAttribute("aria-current");
    expect(coderRow).toHaveTextContent("Requests: 1");
    fireEvent.click(within(coderRow).getAllByRole("button")[0]!);
    expect(screen.queryByRole("dialog", { name: "Model sessions" })).not.toBeInTheDocument();
    const trigger = screen.getByRole("button", { name: "Choose model: coder.gguf, 1 more running" });
    expect(trigger).toHaveFocus();

    const reopened = await openSwitcher(/Choose model: coder\.gguf/);
    expect(reopened.querySelector(".aiolm-session-row__check")).toBeNull();
    const reopenedCoderRow = reopened.querySelector('[data-session-id="coder"]') as HTMLElement;
    expect(reopenedCoderRow).toHaveClass("is-focused");
    expect(within(reopenedCoderRow).getAllByRole("button")[0]).toHaveAttribute("aria-current", "true");
  });

  it("keeps a single live session static without focus highlight, checkmarks, or stopped rows", async () => {
    const savedStopped: api.SessionDefinition = {
      id: "standby", name: "Standby coder", enabled: true,
      models: { primary_model: "models/standby.gguf", mmproj: "", draft_model: "" },
      gpu: { gpu_ids: [], main_gpu: null, split_mode: "none", tensor_split: [], draft_gpu_id: null },
    };
    mount([summary("failed-one", "failed")], "running", [savedStopped]);
    const popover = await openSwitcher("Choose model: default.gguf");
    expect(popover.querySelector(".aiolm-session-row__check")).toBeNull();
    expect(popover.querySelector('[data-session-id="standby"]')).toBeNull();
    const defaultRow = popover.querySelector('[data-session-id="default"]') as HTMLElement;
    expect(defaultRow).not.toHaveClass("is-focused");
    expect(defaultRow.querySelector(".aiolm-session-row__select")).toHaveClass("is-static");
    expect(defaultRow.querySelector("[aria-current]")).toBeNull();
    expect(within(defaultRow).getByRole("button", { name: "Settings for default.gguf" })).toBeEnabled();
    expect(within(defaultRow).getByRole("button", { name: "Unload default.gguf" })).toBeEnabled();
    expect(within(defaultRow).getAllByRole("button")).toHaveLength(2);
    expect(popover.querySelector('[data-session-id="failed-one"]')).not.toBeNull();
  });

  it("opens one session's settings and unloads only that session", async () => {
    const view = mount([summary("coder", "running")]);
    let popover = await openSwitcher(/Choose model/);
    fireEvent.click(within(popover).getByRole("button", { name: "Settings for coder.gguf" }));
    expect(view.onOpenSettings).toHaveBeenCalledWith(expect.objectContaining({ id: "coder" }));

    popover = await openSwitcher(/Choose model/);
    view.list.mockResolvedValue([]);
    await act(async () => { fireEvent.click(within(popover).getByRole("button", { name: "Unload coder.gguf" })); });
    expect(view.unload).toHaveBeenCalledWith("coder");
    expect(view.store.stop).not.toHaveBeenCalled();
  });

  it("unloads all live sessions, or explains why it cannot while a session answers requests", async () => {
    const blocked = mount([summary("coder", "running", { active_requests: 3 })]);
    let popover = await openSwitcher(/Choose model/);
    await waitFor(() => expect(within(popover).getByRole("button", { name: "Unload coder.gguf" })).toBeDisabled());
    fireEvent.click(within(popover).getByRole("button", { name: "Unload all" }));
    expect(await within(popover).findByText("Some sessions are still answering requests, so they cannot all be unloaded.")).toBeVisible();
    expect(blocked.unload).not.toHaveBeenCalled();
    blocked.unmount();

    const view = mount([summary("coder", "running")]);
    popover = await openSwitcher(/Choose model/);
    await act(async () => { fireEvent.click(within(popover).getByRole("button", { name: "Unload all" })); });
    expect(view.unload).toHaveBeenCalledWith("coder");
    expect(view.store.stop).toHaveBeenCalledOnce();
  });

  it("shows an empty state when nothing is running or failed and opens model selection", async () => {
    const savedStopped: api.SessionDefinition = {
      id: "standby", name: "Standby coder", enabled: true,
      models: { primary_model: "models/standby.gguf", mmproj: "", draft_model: "" },
      gpu: { gpu_ids: [], main_gpu: null, split_mode: "none", tensor_split: [], draft_gpu_id: null },
    };
    const view = mount([], "stopped", [savedStopped]);
    const popover = await openSwitcher("Choose model");
    expect(within(popover).getByText("None running")).toBeVisible();
    expect(within(popover).getByText("No models running.")).toBeVisible();
    expect(within(popover).queryByRole("heading", { name: "Ready to load" })).not.toBeInTheDocument();
    expect(within(popover).queryByRole("heading", { name: "Loaded" })).not.toBeInTheDocument();
    expect(popover.querySelector('[data-session-id="default"]')).toBeNull();
    expect(popover.querySelector('[data-session-id="standby"]')).toBeNull();
    expect(within(popover).queryByRole("button", { name: "Unload all" })).not.toBeInTheDocument();
    fireEvent.click(within(popover).getByRole("button", { name: "Load model" }));
    expect(view.onOpenModels).toHaveBeenCalledOnce();
  });

  it("offers no load-policy switch because models always load together", async () => {
    mount([], "stopped");
    const popover = await openSwitcher("Choose model");
    expect(within(popover).queryByRole("switch")).not.toBeInTheDocument();
    expect(within(popover).getByRole("button", { name: "Load model" })).toBeEnabled();
  });

  it("hides the runtime label for a failed slot that has no model selected", async () => {
    const store = createTestStore({ active_model: "" });
    store.status = { state: "failed" };
    render(<I18nProvider initialLocale="en"><Harness store={store} onOpenSettings={vi.fn()} onOpenModels={vi.fn()} /></I18nProvider>);
    const popover = await openSwitcher("Choose model");
    const defaultRow = popover.querySelector('[data-session-id="default"]') as HTMLElement;
    expect(within(defaultRow).getByText("No model selected")).toBeVisible();
    const meta = defaultRow.querySelector(".aiolm-session-row__meta") as HTMLElement;
    expect(meta).toHaveTextContent("Default");
    expect(meta.querySelector(".aiolm-session-row__runtime")).not.toBeInTheDocument();
    expect(meta.textContent).not.toContain("·");
  });

  it("closes on Escape, outside clicks and another header popover opening", async () => {
    mount([]);
    const trigger = screen.getByRole("button", { name: /Choose model/ });
    await openSwitcher(/Choose model/);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Model sessions" })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    await openSwitcher(/Choose model/);
    fireEvent.mouseDown(screen.getByRole("button", { name: "Outside" }));
    expect(screen.queryByRole("dialog", { name: "Model sessions" })).not.toBeInTheDocument();

    await openSwitcher(/Choose model/);
    act(() => { window.dispatchEvent(new CustomEvent("aiolm:header-popover-open", { detail: "launch-status" })); });
    expect(screen.queryByRole("dialog", { name: "Model sessions" })).not.toBeInTheDocument();
  });

  it("hides redundant session names across GGUF and non-GGUF formats while keeping Default and custom names", async () => {
    const revision = "a".repeat(40);
    const snapshotDir = `/lib/hf/org/Qwen3-4B-MLX/snapshots/${revision}`;
    const view = mount([
      // Auto-saved .gguf name vs bare runtime alias
      summary("bare-alias", "running", { name: "Inkling-2-Mini-UD-Q4_K_XL.gguf", model: "Inkling-2-Mini-UD-Q4_K_XL" }),
      // Auto-saved .gguf name vs full .gguf path
      summary("gguf-path", "running", { name: "Qwen4.gguf", model: "models/Qwen4.gguf" }),
      // Split .safetensors shard
      summary("safetensors-shard", "running", { name: "model.safetensors", model: "/models/model-00001-of-00002.safetensors" }),
      // HuggingFace snapshot directory
      summary("hf-snapshot", "running", { name: "Qwen3-4B-MLX", model: snapshotDir }),
      // org/model repo ID
      summary("repo-id", "running", { name: "gemma-3-4b", model: "acme/gemma-3-4b" }),
      // Custom-named session
      summary("custom", "running", { name: "Saved coder", model: "models/coder.gguf" }),
    ]);

    const popover = await openSwitcher(/Choose model/);
    const defaultRow = popover.querySelector('[data-session-id="default"]') as HTMLElement;
    expect(defaultRow.querySelector(".aiolm-session-row__primary")).toHaveTextContent("Default");
    expect(defaultRow.querySelector(".aiolm-session-row__runtime")).toBeVisible();

    for (const [id, expectedLabel, hiddenMetaToken] of [
      ["bare-alias", "Inkling-2-Mini-UD-Q4_K_XL", "Inkling-2-Mini-UD-Q4_K_XL"],
      ["gguf-path", "Qwen4.gguf", "Qwen4.gguf"],
      ["safetensors-shard", "model.safetensors", "model.safetensors"],
      ["hf-snapshot", "Qwen3-4B-MLX", "Qwen3-4B-MLX"],
      ["repo-id", "gemma-3-4b", "gemma-3-4b"],
    ] as const) {
      const row = popover.querySelector(`[data-session-id="${id}"]`) as HTMLElement;
      expect(within(row).getAllByText(expectedLabel)).toHaveLength(1);
      expect(row.querySelector(".aiolm-session-row__meta")).not.toHaveTextContent(hiddenMetaToken);
    }

    const customRow = popover.querySelector('[data-session-id="custom"]') as HTMLElement;
    expect(customRow.querySelector(".aiolm-session-row__primary")).toHaveTextContent("Saved coder");
    expect(customRow.querySelector(".aiolm-session-row__runtime")).toBeVisible();
    view.unmount();
  });
});
