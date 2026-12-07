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

    fireEvent.click(screen.getByRole("combobox", { name: "Terminal session" }));
    fireEvent.click(await screen.findByRole("option", { name: /extra-1/ }));
    await waitFor(() => expect(screen.getByText("coder worker ready on :8082")).toBeVisible());
    expect(screen.getByText("PID 5200")).toBeVisible();
  });

  it("names terminal sessions by file name, not the reported path", async () => {
    vi.mocked(api.dashboardStream).mockImplementation(async (cursor) => {
      const snapshot = buildSyntheticSnapshot();
      snapshot.sessions = snapshot.sessions.map((session) => ({
        ...session,
        model: `C:/AioLM-test/models/library/${session.model}`,
      }));
      return frameFromSnapshot(snapshot, cursor);
    });
    renderLogs();

    expect(await screen.findByText("Synthetic-Main.gguf (default)")).toBeVisible();
    expect(screen.queryByText((text) => text.includes("C:/AioLM-test"))).not.toBeInTheDocument();
  });

  it("pauses, resumes, and clears both logs", async () => {
    renderLogs();
    await screen.findByText("listening on 127.0.0.1:8081");

    const pauseButton = screen.getByRole("button", { name: "Pause" });
    fireEvent.click(pauseButton);
    expect(pauseButton).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(/Paused ·/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(pauseButton).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(api.telemetryClearEvents).toHaveBeenCalledOnce());
    expect(api.telemetryClearTerminal).toHaveBeenCalledWith("default");
    expect(screen.getByText("No events recorded yet.")).toBeVisible();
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
});
