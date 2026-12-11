import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { TelemetryEvent, TerminalLine } from "../../shared/api/telemetry";
import { dashboardCopy } from "../../shared/i18n/dashboardCopy";
import LogsPreview from "./LogsPreview";

const copy = dashboardCopy.en.console;

function events(count: number): TelemetryEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    seq: index + 1,
    timestampMs: 1_700_000_000_000 + index * 1000,
    level: "info",
    category: "session",
    sessionId: "default",
    message: `synthetic event ${index + 1}`,
  }));
}

function lines(count: number): TerminalLine[] {
  return Array.from({ length: count }, (_, index) => ({
    seq: index + 1,
    timestampMs: 1_700_000_000_000 + index,
    stream: "stdout",
    text: `line ${index + 1}`,
  }));
}

/** jsdom does no layout, so the pane's content height is supplied here. */
function fakeGeometry(element: HTMLElement, clientHeight = 100) {
  let top = 0;
  let height = clientHeight;
  Object.defineProperty(element, "clientHeight", { configurable: true, get: () => clientHeight });
  Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => height });
  Object.defineProperty(element, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = Math.max(0, Math.min(value, height - clientHeight));
    },
  });
  return {
    get top() {
      return top;
    },
    setContentHeight(next: number) {
      height = next;
    },
  };
}

function renderPreview(props: Partial<Parameters<typeof LogsPreview>[0]> = {}) {
  const all = {
    events: events(3),
    terminalLines: lines(3),
    terminalSessionId: "default",
    sessions: [],
    copy,
    onOpenLogs: vi.fn(),
    onClear: vi.fn(),
    ...props,
  };
  const utils = render(<LogsPreview {...all} />);
  return {
    ...utils,
    props: all,
    rerender: (next: Partial<typeof all>) => utils.rerender(<LogsPreview {...all} {...next} />),
  };
}

const eventLog = () => screen.getByRole("log", { name: copy.eventsHeader });
const terminal = () => screen.getByRole("log", { name: copy.terminalHeader });

describe("Dashboard log preview", () => {
  it("lists events oldest first so the newest sits at the bottom, like the terminal", () => {
    renderPreview();
    const messages = Array.from(eventLog().querySelectorAll(".logs-event-message")).map(
      (node) => node.textContent,
    );
    expect(messages).toEqual(["synthetic event 1", "synthetic event 2", "synthetic event 3"]);
  });

  it("starts a short list at the top and follows new rows until the reader scrolls up", () => {
    const view = renderPreview();
    const eventPane = fakeGeometry(eventLog());
    const terminalPane = fakeGeometry(terminal());

    // Fits the pane: nothing moves, so no gap opens above the rows.
    view.rerender({ terminalLines: lines(4) });
    expect(terminalPane.top).toBe(0);

    terminalPane.setContentHeight(400);
    eventPane.setContentHeight(250);
    view.rerender({ terminalLines: lines(20), events: events(12) });
    expect(terminalPane.top).toBe(300);
    expect(eventPane.top).toBe(150);

    // Readers can move away from the newest row, then resume following at the bottom.
    fireEvent.wheel(terminal(), { deltaY: -40 });
    terminal().scrollTop = 0;
    terminalPane.setContentHeight(420);
    view.rerender({ terminalLines: lines(21) });
    expect(terminalPane.top).toBe(0);
    terminal().scrollTop = 320;
    fireEvent.scroll(terminal());
    terminalPane.setContentHeight(440);
    view.rerender({ terminalLines: lines(22) });
    expect(terminalPane.top).toBe(340);
  });

  it("shows completion rates in place of the full event message", () => {
    const completion: TelemetryEvent = {
      ...events(3)[2]!,
      category: "inference",
      message: "Completed request with model and timing details · pp 800.0 tok/s · tg 64.0 tok/s",
      inferenceRates: "pp 800.0 tok/s · tg 64.0 tok/s",
    };
    renderPreview({ events: [completion] });
    const message = eventLog().querySelector(".logs-event-message");
    expect(message).toHaveTextContent("Completed · pp 800.0 tok/s · tg 64.0 tok/s");
    expect(screen.queryByText(completion.message)).toBeNull();
  });

  it("does not open log details when a row is clicked", () => {
    renderPreview();
    expect(screen.queryByRole("button", { name: "line 3" })).toBeNull();
    fireEvent.click(screen.getByText("line 3"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders only the rows a pane can show, keeping the newest", () => {
    renderPreview({ events: events(60), terminalLines: lines(60) });
    expect(screen.queryByText("line 20")).toBeNull();
    expect(screen.getByText("line 21")).toBeInTheDocument();
    expect(screen.getByText("line 60")).toBeInTheDocument();
    expect(screen.queryByText("synthetic event 20")).toBeNull();
    expect(screen.getByText("synthetic event 60")).toBeInTheDocument();
  });

  it("clears both panes with one action, available while either has rows", () => {
    const view = renderPreview();
    expect(screen.getAllByRole("button", { name: "Clear" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(view.props.onClear).toHaveBeenCalledOnce();

    view.rerender({ events: [] });
    expect(screen.getByRole("button", { name: "Clear" })).toBeEnabled();
    view.rerender({ events: [], terminalLines: [] });
    expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled();
  });
});
