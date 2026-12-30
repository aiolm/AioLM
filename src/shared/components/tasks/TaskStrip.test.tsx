import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n/i18n";
import { finishTask, getTaskSnapshot, registerTask, removeTask, TASK_CLEAR_DELAY_MS, updateTask } from "../../state/taskRegistry";
import { ActivePanelContext } from "../feedback/PanelFeedback";
import { LocalTaskCancelButton, TaskCancellationProvider } from "./TaskCancellation";
import TaskStrip, { transferLabel, transferParts } from "./TaskStrip";
import { defined } from '@/testing/assertDefined';

function clearTasks() {
  for (const task of getTaskSnapshot()) removeTask(task.id);
}

function task(id: string, cancel = vi.fn()) {
  const kind = id === "runtime-operation" ? "runtime" : id === "performance-benchmark-active" ? "benchmark" : "other";
  registerTask({ id, kind, label: "Preparing model", phase: "Loading weights", received: 25, total: 100, interruptible: true, cancel });
  return cancel;
}

function View({ taskId, active = true, mounted = true, disabled = false, pending = false, locale = "en", onCancel = vi.fn() }: { taskId: string; active?: boolean; mounted?: boolean; disabled?: boolean; pending?: boolean; locale?: "en" | "ko"; onCancel?: () => void }) {
  return <I18nProvider initialLocale={locale}><TaskCancellationProvider>
    <TaskStrip />
    <ActivePanelContext.Provider value={active}>
      <section aria-label="Task workspace" hidden={!active}>
        {mounted ? <LocalTaskCancelButton taskId={taskId} disabled={disabled} pending={pending} onClick={onCancel}>Cancel</LocalTaskCancelButton> : <p>Loading workspace</p>}
      </section>
    </ActivePanelContext.Provider>
  </TaskCancellationProvider></I18nProvider>;
}

describe("task cancellation ownership", () => {
  beforeEach(clearTasks);
  afterEach(() => act(clearTasks));

  it("keeps global cancellation available when its workspace has no mounted local control", () => {
    const cancel = task("runtime-operation");
    render(<View taskId="runtime-operation" mounted={false} />);
    const button = within(screen.getByRole("complementary", { name: "Background tasks" })).getByRole("button", { name: "Cancel" });
    fireEvent.click(button);
    expect(cancel).toHaveBeenCalledOnce();
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(["runtime-operation", "performance-benchmark-active", "session-load-work", "provider-environment-operation", "entrypoint-help-synthetic", "runtime-adapter-registration", "adapter-setup-synthetic", "runtime-help-review-synthetic", "future-adapter-task"])("keeps progress visible with only the mounted workspace cancellation for %s", (id) => {
    const globalCancel = task(id);
    const localCancel = vi.fn();
    render(<View taskId={id} onCancel={localCancel} />);
    const strip = within(screen.getByRole("complementary", { name: "Background tasks" }));
    expect(strip.getByText("Preparing model")).toBeVisible();
    expect(strip.getByText("Loading weights")).toBeVisible();
    expect(strip.getByRole("progressbar", { name: "Preparing model" })).toHaveAttribute("value", "25");
    expect(strip.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(localCancel).toHaveBeenCalledOnce();
    expect(globalCancel).not.toHaveBeenCalled();
  });

  it.each(['performance-benchmark-active', 'provider-environment-operation', 'entrypoint-help-synthetic', 'runtime-adapter-registration', 'adapter-setup-synthetic', 'runtime-help-review-synthetic'])("restores working global cancellation when the %s workspace becomes inactive", id => {
    const cancel = task(id);
    const localCancel = vi.fn();
    const view = render(<View taskId={id} onCancel={localCancel} />);
    view.rerender(<View taskId={id} active={false} onCancel={localCancel} />);
    const button = screen.getByRole("button", { name: "Cancel" });
    expect(screen.getByRole("complementary", { name: "Background tasks" })).toContainElement(button);
    fireEvent.click(button);
    expect(cancel).toHaveBeenCalledOnce();
    expect(localCancel).not.toHaveBeenCalled();
    expect(button).toBeDisabled();
  });

  it('restores global cancellation when a still-mounted local editor is hidden or its disclosure is closed', async () => {
    const cancel = task('runtime-help-review-synthetic');
    const view = (hidden: boolean, open: boolean, inert = false) => <I18nProvider initialLocale="en"><TaskCancellationProvider><TaskStrip />
      <div hidden={hidden} inert={inert}><details open={open}><summary>Command tools</summary>
        <LocalTaskCancelButton taskId="runtime-help-review-synthetic" onClick={cancel}>Cancel</LocalTaskCancelButton>
      </details></div>
    </TaskCancellationProvider></I18nProvider>;
    const rendered = render(view(false, true));
    const global = () => within(screen.getByRole('complementary', { name: 'Background tasks' }));
    expect(global().queryByRole('button')).not.toBeInTheDocument();
    rendered.rerender(view(true, true));
    await waitFor(() => expect(global().getByRole('button', { name: 'Cancel' })).toBeEnabled());
    rendered.rerender(view(false, true));
    await waitFor(() => expect(global().queryByRole('button')).not.toBeInTheDocument());
    rendered.rerender(view(false, false));
    await waitFor(() => expect(global().getByRole('button', { name: 'Cancel' })).toBeEnabled());
    rendered.rerender(view(false, true, true));
    await waitFor(() => expect(global().getByRole('button', { name: 'Cancel' })).toBeEnabled());
    expect(cancel).not.toHaveBeenCalled();
    fireEvent.click(global().getByRole('button', { name: 'Cancel' }));
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("restores global cancellation while the active workspace's local control is unmounted", () => {
    const cancel = task("session-load-work");
    const view = render(<View taskId="session-load-work" />);
    expect(within(screen.getByRole("complementary", { name: "Background tasks" })).queryByRole("button")).not.toBeInTheDocument();
    view.rerender(<View taskId="session-load-work" mounted={false} />);
    expect(screen.getByText("Loading workspace")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([
    { locale: "en" as const, cancelLabel: "Cancel", pendingLabel: "Cancelling", stripLabel: "Background tasks" },
    { locale: "ko" as const, cancelLabel: "취소", pendingLabel: "취소 중", stripLabel: "백그라운드 작업" },
  ])("keeps cancellation pending after returning to the workspace in $locale", ({ locale, cancelLabel, pendingLabel, stripLabel }) => {
    const cancel = task("runtime-operation");
    const localCancel = vi.fn();
    const view = render(<View taskId="runtime-operation" active={false} locale={locale} onCancel={localCancel} />);
    fireEvent.click(screen.getByRole("button", { name: cancelLabel }));
    expect(cancel).toHaveBeenCalledOnce();

    view.rerender(<View taskId="runtime-operation" locale={locale} onCancel={localCancel} />);
    const pendingButton = screen.getByRole("button", { name: pendingLabel });
    expect(screen.getByRole("region", { name: "Task workspace" })).toContainElement(pendingButton);
    expect(pendingButton).toBeDisabled();
    expect(within(screen.getByRole("complementary", { name: stripLabel })).queryByRole("button")).not.toBeInTheDocument();
    fireEvent.click(pendingButton);
    expect(localCancel).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("uses active local ownership for new task kinds without an ID allowlist", () => {
    const cancel = task("document-index");
    const localCancel = vi.fn();
    render(<View taskId="document-index" onCancel={localCancel} />);
    const strip = within(screen.getByRole("complementary", { name: "Background tasks" }));
    expect(strip.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(localCancel).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("keeps a usable global action while the local control is disabled until cancellation is pending", () => {
    task("runtime-operation");
    const view = render(<View taskId="runtime-operation" disabled />);
    const strip = within(screen.getByRole("complementary", { name: "Background tasks" }));
    expect(strip.getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(within(screen.getByRole("region", { name: "Task workspace" })).getByRole("button", { name: "Cancel" })).toBeDisabled();

    act(() => updateTask("runtime-operation", { state: "cancelling" }));
    view.rerender(<View taskId="runtime-operation" disabled pending />);
    expect(strip.getByText("Cancelling")).toBeVisible();
    expect(strip.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  });

  it("keeps the local cancellation usable without an ownership provider", () => {
    const cancel = vi.fn();
    render(<I18nProvider initialLocale="en"><LocalTaskCancelButton taskId="runtime-operation" onClick={cancel}>Cancel</LocalTaskCancelButton></I18nProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("clears a finished install by itself but keeps a failure until it is dismissed", () => {
    vi.useFakeTimers();
    try {
      task("runtime-operation");
      render(<View taskId="runtime-operation" />);
      const strip = within(screen.getByRole("complementary", { name: "Background tasks" }));

      // An install that succeeded has nothing left to say, so its row goes.
      act(() => finishTask("runtime-operation", "completed"));
      expect(strip.getByText("Completed")).toBeVisible();
      act(() => void vi.advanceTimersByTime(TASK_CLEAR_DELAY_MS + 1));
      expect(getTaskSnapshot()).toHaveLength(0);

      // A failure is the only record of what went wrong, so it waits.
      task("runtime-operation");
      act(() => finishTask("runtime-operation", "failed", "disk full"));
      act(() => void vi.advanceTimersByTime(TASK_CLEAR_DELAY_MS * 4));
      expect(getTaskSnapshot()).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: /Dismiss/ }));
      expect(getTaskSnapshot()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let a previous run's clear timer delete the next one", () => {
    vi.useFakeTimers();
    try {
      task("runtime-operation");
      act(() => finishTask("runtime-operation", "completed"));
      act(() => void vi.advanceTimersByTime(TASK_CLEAR_DELAY_MS / 2));
      // Starting again reuses the id while the old row is still counting down.
      task("runtime-operation");
      act(() => void vi.advanceTimersByTime(TASK_CLEAR_DELAY_MS));
      expect(getTaskSnapshot().map((item) => item.state)).toEqual(["running"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("collapses a long failed-task diagnostic while keeping status and stored detail intact", () => {
    const firstLine = "server exited before ready (1). error while handling argument --chat-template-file: failed to open file [synthetic D15 missing path]";
    const full = [
      firstLine,
      "usage: synthetic-engine [options] --chat-template-file PATH",
      ...Array.from({ length: 16 }, (_, index) => `  synthetic-template-${index} (synthetic variant)`),
      "한글 합성 진단 · 日本語の合成診断 · 中文合成诊断",
    ].join("\n");
    registerTask({ id: "benchmark-synthetic", kind: "benchmark", label: "Synthetic benchmark", interruptible: true });
    act(() => finishTask("benchmark-synthetic", "failed", full));
    render(<View taskId="benchmark-synthetic" />);
    const strip = within(screen.getByRole("complementary", { name: "Background tasks" }));
    // Truthful Failed status stays separately exposed, not merged into the detail.
    expect(strip.getByText("Failed")).toBeVisible();
    expect(strip.getByText(firstLine)).toBeVisible();
    expect(document.querySelector("details.app-diagnostic-disclosure")).toBeInTheDocument();
    expect(document.querySelector("pre.app-diagnostic-full")?.textContent).toBe(full);
    // Stored registry detail is untouched by the collapsed presentation.
    expect(getTaskSnapshot().find((item) => item.id === "benchmark-synthetic")?.detail).toBe(full);
    fireEvent.click(screen.getByRole("button", { name: /Dismiss/ }));
    expect(getTaskSnapshot()).toHaveLength(0);
  });

  it("keeps a short failed-task detail inline without collapsing", () => {
    registerTask({ id: "benchmark-short", kind: "benchmark", label: "Synthetic benchmark", interruptible: true });
    act(() => finishTask("benchmark-short", "failed", "disk full"));
    render(<View taskId="benchmark-short" />);
    const strip = within(screen.getByRole("complementary", { name: "Background tasks" }));
    expect(strip.getByText("Failed")).toBeVisible();
    expect(strip.getByText("disk full")).toBeVisible();
    expect(document.querySelector("details.app-diagnostic-disclosure")).not.toBeInTheDocument();
  });

  it("shows transferred bytes, speed and time left while a download is running", () => {
    registerTask({
      id: "model-download",
      kind: "model-download",
      label: "model-Q4_K_M.gguf",
      phase: "downloading",
      received: 500_000_000,
      total: 2_000_000_000,
      speedBps: 88_000_000,
      interruptible: true,
    });
    render(<View taskId="model-download" />);
    const transfer = screen.getByTestId("task-transfer-model-download").textContent ?? "";
    expect(transfer).toContain("/");
    expect(transfer).toContain("/s");
    // 1.5 GB left at 88 MB/s is 17.05 s, rounded up so it never reads as done early.
    expect(transfer).toMatch(/· 18s left$/);
    const left = (time: string) => `${time} left`;
    // Before a rate is known there is no countdown to show.
    expect(transferLabel({ ...defined(getTaskSnapshot()[0], 'download task'), speedBps: undefined }, left)).not.toContain("left");
    // A momentary stall preserves a 0 B/s readout without claiming an ETA.
    expect(transferLabel({ ...defined(getTaskSnapshot()[0], 'download task'), speedBps: 0 }, left)).toContain("0 B/s");
    expect(transferLabel({ ...defined(getTaskSnapshot()[0], 'download task'), speedBps: 0 }, left)).not.toContain("left");
    // Unknown total size still shows transferred bytes and speed without an ETA.
    expect(transferLabel({ ...defined(getTaskSnapshot()[0], 'download task'), received: 1024, total: 0, speedBps: 512 }, left)).toBe("1.0 KiB · 512 B/s");
    // A task with no byte counts shows no transfer line at all.
    expect(transferLabel({ ...defined(getTaskSnapshot()[0], 'download task'), received: 0, total: 0 }, left)).toBeNull();
    expect(transferLabel({ ...defined(getTaskSnapshot()[0], 'download task'), received: undefined }, left)).toBeNull();
    // Structured parts preserve separate slots for bytes, speed, and countdown.
    const activeDownload = defined(getTaskSnapshot()[0], 'download task');
    expect(transferParts(activeDownload, left)).toEqual({
      moved: "476.8 MiB / 1.86 GiB",
      speed: "83.9 MiB/s",
      remaining: "18s left",
    });
    expect(transferParts({ ...activeDownload, speedBps: undefined }, left)).toEqual({
      moved: "476.8 MiB / 1.86 GiB",
      speed: null,
      remaining: null,
    });
    expect(transferParts({ ...activeDownload, speedBps: 0 }, left)).toEqual({
      moved: "476.8 MiB / 1.86 GiB",
      speed: "0 B/s",
      remaining: null,
    });
    expect(transferParts({ ...activeDownload, received: 1024, total: 0, speedBps: 512 }, left)).toEqual({
      moved: "1.0 KiB",
      speed: "512 B/s",
      remaining: null,
    });
    expect(transferParts({ ...activeDownload, received: 0, total: 0 }, left)).toBeNull();
    expect(transferParts({ ...activeDownload, received: undefined }, left)).toBeNull();
  });
  it("shows step counts as plain numbers instead of byte sizes", () => {
    registerTask({ id: "performance-benchmark-active", kind: "benchmark", label: "Benchmark", phase: "Measuring", received: 0, total: 18, progressUnit: "count", interruptible: true });
    render(<View taskId="performance-benchmark-active" />);
    const transfer = screen.getByTestId("task-transfer-performance-benchmark-active");
    expect(transfer).toHaveTextContent(/^0 \/ 18$/);
    act(() => updateTask("performance-benchmark-active", { received: 3 }));
    expect(transfer).toHaveTextContent(/^3 \/ 18$/);
  });
  it("keeps model launch progress and saved-settings recovery outside ordinary activity details", () => {
    const cancel = vi.fn();
    const recover = vi.fn();
    registerTask({ id: "launch", kind: "model-launch", targetId: "work", label: "Work · model.gguf", phase: "Checking engine and model", interruptible: true, cancel, action: { label: "Review saved model settings", onClick: recover } });
    render(<I18nProvider initialLocale="en"><TaskStrip launchesOnly /><details><summary>Activity details</summary><TaskStrip /></details></I18nProvider>);
    const strip = screen.getByTestId("launch-task-strip");
    expect(screen.queryByTestId("task-strip")).not.toBeInTheDocument();
    expect(within(strip).getByRole("progressbar", { name: /Work · model.gguf: Checking engine and model/ })).not.toHaveAttribute("value");
    expect(within(strip).queryByText(/%/)).not.toBeInTheDocument();
    fireEvent.click(within(strip).getByRole("button", { name: "Cancel" }));
    expect(cancel).toHaveBeenCalledOnce();
    act(() => finishTask("launch", "failed", "Engine could not load the saved model"));
    expect(within(strip).queryByRole("progressbar")).not.toBeInTheDocument();
    expect(within(strip).getByRole("alert")).toHaveTextContent("Engine could not load the saved model");
    fireEvent.click(within(strip).getByRole("button", { name: "Review saved model settings" }));
    expect(recover).toHaveBeenCalledOnce();
  });

  it("keeps the task running and allows dismissing cancel errors cleanly", async () => {
    registerTask({
      id: "reject-cancel",
      kind: "other",
      label: "Background job",
      phase: "running",
      interruptible: true,
      cancel: () => Promise.reject(new Error("Cancel RPC failed")),
    });
    render(<I18nProvider initialLocale="en"><TaskStrip /></I18nProvider>);
    const strip = screen.getByTestId("task-strip");
    fireEvent.click(within(strip).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Cancel RPC failed")).toBeVisible();
    expect(getTaskSnapshot()[0]?.state).toBe("running");

    fireEvent.click(within(strip).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Cancel RPC failed")).not.toBeInTheDocument();

    fireEvent.click(within(strip).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Cancel RPC failed")).toBeVisible();
    act(() => finishTask("reject-cancel", "completed"));
    fireEvent.click(within(strip).getByRole("button", { name: "Dismiss: Background job" }));
    expect(strip).not.toBeInTheDocument();

    act(() => { registerTask({ id: "next-job", kind: "other", label: "Next job", phase: "running", interruptible: false }); });
    expect(screen.getByText("Next job")).toBeVisible();
    expect(screen.queryByText("Cancel RPC failed")).not.toBeInTheDocument();
  });
});
