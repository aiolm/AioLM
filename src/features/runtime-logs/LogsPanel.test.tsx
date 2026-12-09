import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../../shared/api/index";
import { I18nProvider } from "../../shared/i18n/i18n";
import { createTestStore } from "../../testing/appStore";
import { buildSyntheticSnapshot, frameFromSnapshot } from "../../testing/dashboardTelemetry";
import LogsPanel from "./LogsPanel";

describe("Logs view", () => {
  beforeEach(() => {
    vi.spyOn(api, "isNativeRuntimeAvailable").mockReturnValue(true);
    vi.spyOn(api, "dashboardStream").mockImplementation(async (cursor) =>
      frameFromSnapshot(buildSyntheticSnapshot(), cursor),
    );
    vi.spyOn(api, "telemetryClearEvents").mockResolvedValue(undefined);
    vi.spyOn(api, "telemetryClearTerminal").mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function renderLogs(active = true) {
    const store = createTestStore({ active_model: "Synthetic-Main.gguf" });
    const element = (isActive: boolean) => (
      <I18nProvider initialLocale="en">
        <LogsPanel
          store={store}
          active={isActive}
          onOpenModels={vi.fn()}
          onOpenDefaultSettings={vi.fn()}
          onOpenSessionSettings={vi.fn()}
        />
      </I18nProvider>
    );
    const utils = render(element(active));
    return { ...utils, rerenderActive: (isActive: boolean) => utils.rerender(element(isActive)) };
  }

  it("shows the event log and the followed session's terminal side by side", async () => {
    renderLogs();

    const consoleZone = await screen.findByTestId("logs-console");
    expect(await within(consoleZone).findByText("listening on 127.0.0.1:8081")).toBeVisible();
    expect(within(consoleZone).getByText(/API \/v1\/chat\/completions/)).toBeVisible();
    expect(within(consoleZone).getByText("Event log")).toBeVisible();
    expect(within(consoleZone).getByText("Process terminal")).toBeVisible();
    expect(screen.queryAllByRole("tab")).toHaveLength(0);
  });

  it("follows another session's terminal when it is picked", async () => {
    renderLogs();
    await screen.findByText("listening on 127.0.0.1:8081");

    const selector = screen.getByRole("combobox", { name: "Terminal session" });
    expect(selector).toHaveTextContent("Synthetic-Main.gguf");
    expect(selector).not.toHaveTextContent("(default)");

    fireEvent.click(selector);
    const coderOption = await screen.findByRole("option", { name: "Synthetic-Coder.gguf" });
    expect(screen.queryByRole("option", { name: /extra-1/ })).not.toBeInTheDocument();
    fireEvent.click(coderOption);
    await waitFor(() => expect(screen.getByText("coder worker ready on :8082")).toBeVisible());
    expect(screen.getByText("PID 5200")).toBeVisible();
  });

  it("names terminal sessions by file name without session IDs and disambiguates duplicate model names", async () => {
    vi.mocked(api.dashboardStream).mockImplementation(async (cursor) => {
      const snapshot = buildSyntheticSnapshot();
      snapshot.sessions = [
        { ...snapshot.sessions[0]!, model: "C:/AioLM-test/models/library/Shared.gguf" },
        { ...snapshot.sessions[1]!, name: "Coder", model: "C:/AioLM-test/models/library/Shared.gguf" },
      ];
      return frameFromSnapshot(snapshot, cursor);
    });
    renderLogs();

    const selector = await screen.findByRole("combobox", { name: "Terminal session" });
    expect(selector).toHaveTextContent("Shared.gguf (Default)");
    expect(screen.queryByText((text) => text.includes("C:/AioLM-test"))).not.toBeInTheDocument();

    fireEvent.click(selector);
    expect(await screen.findByRole("option", { name: "Shared.gguf (Default)" })).toBeVisible();
    expect(await screen.findByRole("option", { name: "Shared.gguf (Coder)" })).toBeVisible();
  });

  it("omits pause and copy controls and clears the event log and process terminal independently", async () => {
    renderLogs();
    await screen.findByText("listening on 127.0.0.1:8081");

    expect(screen.queryByRole("button", { name: "Pause" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resume" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();

    const clearEventsBtn = screen.getByRole("button", { name: "Clear event log" });
    const clearTerminalBtn = screen.getByRole("button", { name: "Clear process terminal" });

    fireEvent.click(clearEventsBtn);
    await waitFor(() => expect(api.telemetryClearEvents).toHaveBeenCalledOnce());
    expect(api.telemetryClearTerminal).not.toHaveBeenCalled();
    expect(screen.getByText("No events recorded yet.")).toBeVisible();
    expect(screen.getByText("listening on 127.0.0.1:8081")).toBeVisible();
    expect(clearEventsBtn).toBeDisabled();
    expect(clearTerminalBtn).toBeEnabled();

    fireEvent.click(clearTerminalBtn);
    await waitFor(() => expect(api.telemetryClearTerminal).toHaveBeenCalledWith("default"));
    expect(screen.getByText("No process output captured for this session yet.")).toBeVisible();
    expect(clearTerminalBtn).toBeDisabled();
  });

  it("stops polling while the view is hidden", async () => {
    const { rerenderActive } = renderLogs();
    await screen.findByText("listening on 127.0.0.1:8081");

    vi.useFakeTimers();
    try {
      rerenderActive(false);
      const callsWhenHidden = vi.mocked(api.dashboardStream).mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(3500);
      });
      expect(vi.mocked(api.dashboardStream).mock.calls.length).toBe(callsWhenHidden);
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits stale model names and session IDs on stopped sessions in the terminal session selector", async () => {
    vi.mocked(api.dashboardStream).mockImplementation(async (cursor) => {
      const snapshot = buildSyntheticSnapshot();
      snapshot.sessions = snapshot.sessions.map((session) =>
        session.id === "default" ? { ...session, state: "stopped", model: "Stale-Stopped.gguf" } : session,
      );
      return frameFromSnapshot(snapshot, cursor);
    });
    renderLogs();

    const selector = await screen.findByRole("combobox", { name: "Terminal session" });
    fireEvent.click(selector);
    expect(await screen.findByRole("option", { name: "Default" })).toBeVisible();
    expect(screen.queryByRole("option", { name: "Default (default)" })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Stale-Stopped\.gguf/ })).not.toBeInTheDocument();
  });
});
