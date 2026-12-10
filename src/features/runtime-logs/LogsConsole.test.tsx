import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionTelemetry, TelemetryEvent, TerminalLine } from "../../shared/api/telemetry";
import { dashboardCopy } from "../../shared/i18n/dashboardCopy";
import { I18nProvider } from "../../shared/i18n/i18n";
import LogsConsole from "./LogsConsole";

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

/** jsdom does no layout, so the list's content height is supplied here. */
function fakeGeometry(element: HTMLElement, clientHeight = 100) {
  let top = 0;
  let height = clientHeight;
  let shown = clientHeight;
  Object.defineProperty(element, "clientHeight", { configurable: true, get: () => shown });
  Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => height });
  Object.defineProperty(element, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = Math.max(0, Math.min(value, height - shown));
    },
  });
  return {
    get top() {
      return top;
    },
    setContentHeight(next: number) {
      height = next;
    },
    setShownHeight(next: number) {
      shown = next;
    },
    /** A reader scrolling the list, which fires its scroll event. */
    scrollTo(next: number) {
      element.scrollTop = next;
      fireEvent.scroll(element);
    },
  };
}

let notifyResize: () => void = () => {};

beforeEach(() => {
  notifyResize = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        const previous = notifyResize;
        notifyResize = () => {
          previous();
          callback();
        };
      }
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const sessions: SessionTelemetry[] = [];

function renderConsole(props: Partial<Parameters<typeof LogsConsole>[0]> = {}) {
  const all: Parameters<typeof LogsConsole>[0] = {
    sessions,
    events: events(3),
    terminalLines: lines(3),
    terminalSessionId: "default",
    defaultSessionLabel: "Default",
    copy,
    onSelectTerminalSession: vi.fn(),
    onClearEvents: vi.fn(),
    onClearTerminal: vi.fn(),
    ...props,
  };
  const view = (next: Partial<typeof all>) => (
    <I18nProvider initialLocale="en">
      <LogsConsole {...all} {...next} />
    </I18nProvider>
  );
  const utils = render(view({}));
  return { ...utils, rerender: (next: Partial<typeof all>) => utils.rerender(view(next)) };
}

const eventLog = () => screen.getByRole("log", { name: copy.eventsHeader });
const terminal = () => screen.getByRole("log", { name: copy.terminalHeader });

describe("Logs view console", () => {
  it("lists events oldest first so the newest sits at the bottom, like the terminal", () => {
    renderConsole();
    const messages = Array.from(eventLog().querySelectorAll(".logs-event-message")).map(
      (node) => node.textContent,
    );
    expect(messages).toEqual(["synthetic event 1", "synthetic event 2", "synthetic event 3"]);
  });

  it("keeps the newest event and terminal line in view as they arrive", () => {
    const view = renderConsole();
    const eventPane = fakeGeometry(eventLog());
    const terminalPane = fakeGeometry(terminal());

    eventPane.setContentHeight(250);
    terminalPane.setContentHeight(400);
    view.rerender({ events: events(12), terminalLines: lines(20) });
    expect(eventPane.top).toBe(150);
    expect(terminalPane.top).toBe(300);

    eventPane.setContentHeight(270);
    terminalPane.setContentHeight(420);
    view.rerender({ events: events(13), terminalLines: lines(21) });
    expect(eventPane.top).toBe(170);
    expect(terminalPane.top).toBe(320);
  });

  it("keeps following when rows settle taller after the jump to the bottom", () => {
    const view = renderConsole();
    const terminalPane = fakeGeometry(terminal());

    terminalPane.setContentHeight(400);
    view.rerender({ terminalLines: lines(20) });
    expect(terminalPane.top).toBe(300);

    // Rows rendered by the jump wrap to more than their estimated height: the
    // short stop's scroll event must not turn following off, and the content
    // resize brings the newest row back into view.
    terminalPane.setContentHeight(460);
    fireEvent.scroll(terminal());
    act(() => notifyResize());
    expect(terminalPane.top).toBe(360);

    terminalPane.setContentHeight(480);
    view.rerender({ terminalLines: lines(21) });
    expect(terminalPane.top).toBe(380);
  });

  it("holds a reader's place above the newest row and follows again at the bottom", () => {
    const view = renderConsole();
    const terminalPane = fakeGeometry(terminal());

    terminalPane.setContentHeight(400);
    view.rerender({ terminalLines: lines(20) });
    expect(terminalPane.top).toBe(300);

    terminalPane.scrollTo(120);
    terminalPane.setContentHeight(420);
    view.rerender({ terminalLines: lines(21) });
    expect(terminalPane.top).toBe(120);

    terminalPane.scrollTo(320);
    terminalPane.setContentHeight(440);
    view.rerender({ terminalLines: lines(22) });
    expect(terminalPane.top).toBe(340);
  });

  it("stops following on a wheel step up before its scroll event arrives", () => {
    const view = renderConsole();
    const eventPane = fakeGeometry(eventLog());

    eventPane.setContentHeight(300);
    view.rerender({ events: events(14) });
    expect(eventPane.top).toBe(200);

    fireEvent.wheel(eventLog(), { deltaY: -40 });
    eventPane.setContentHeight(320);
    view.rerender({ events: events(15) });
    expect(eventPane.top).toBe(200);
  });

  it("follows the newest line of another session's terminal when it is picked", () => {
    const view = renderConsole();
    const terminalPane = fakeGeometry(terminal());

    terminalPane.setContentHeight(400);
    view.rerender({ terminalLines: lines(20) });
    terminalPane.scrollTo(50);

    terminalPane.setContentHeight(600);
    view.rerender({ terminalSessionId: "worker", terminalLines: lines(30) });
    expect(terminalPane.top).toBe(500);
  });

  it("shows the newest row when the hidden Logs view is shown again", () => {
    const view = renderConsole();
    const terminalPane = fakeGeometry(terminal());

    terminalPane.setContentHeight(400);
    view.rerender({ terminalLines: lines(20) });
    terminalPane.scrollTo(50);

    // Hiding the view drops the list's scroll offset.
    terminalPane.setShownHeight(0);
    act(() => notifyResize());
    terminalPane.scrollTo(0);

    terminalPane.setShownHeight(100);
    act(() => notifyResize());
    expect(terminalPane.top).toBe(300);
  });
});
