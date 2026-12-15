import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { chatText } from "@/shared/i18n/chatI18n";
import type { ResponseMetrics as ResponseMetricsData } from "@/shared/lib/metrics";
import MessageBubble from "./MessageBubble";
import ResponseMetrics from "./ResponseMetrics";
import { responseMetricRequestCopy, responseMetricRequestsCopy, responseMetricUnavailableCopy } from "../../copy/responseMetricCopy";

const metrics: ResponseMetricsData = {
  pp: { tokens: 1536, durationMs: 800, tokensPerSecond: 1920 },
  tg: { tokens: 256, durationMs: 4000, tokensPerSecond: 64 },
  firstTokenMs: 825,
  preparationMs: 250,
  requestMs: 4900,
  cachedTokens: 1024,
};

const bubbleProps = {
  index: 0, isLast: true, phase: "idle" as const, copied: false, locale: "en" as const,
  onCopy: () => undefined,
};

describe("response metrics", () => {
  it("keeps both processing stages visible with token totals, stage seconds and throughput", () => {
    render(<ResponseMetrics metrics={metrics} locale="en" />);
    const panel = screen.getByRole("group", { name: "Response metrics" });
    expect(within(panel).getByText("Prefill")).toBeVisible();
    expect(within(panel).getByText("Decode")).toBeVisible();
    for (const value of ["1,536 tok", "0.80 s", "1,920.0 tok/s", "256 tok", "4.00 s", "64.0 tok/s"]) {
      expect(within(panel).getByText(value)).toBeVisible();
    }
    expect(within(panel).getByText(chatText.en.metricsPrefill)).toBeInTheDocument();
    expect(within(panel).getByText(chatText.en.metricsGeneration)).toBeInTheDocument();
    expect(panel.querySelector('[role="status"], [aria-live="polite"], [aria-live="assertive"]')).toBeNull();
  });

  it("shows missing values as unknown and preserves measured zero values", () => {
    render(<ResponseMetrics metrics={{ pp: {}, tg: { tokens: 0, durationMs: 0, tokensPerSecond: 0 } }} locale="en" />);
    for (const value of ["— tok", "— s", "— tok/s", "0 tok", "0.00 s", "0.0 tok/s"]) {
      expect(screen.getAllByText(value).length).toBeGreaterThan(0);
    }
    expect(screen.queryByText(/NaN|Infinity/)).not.toBeInTheDocument();
    expect(screen.getByText(responseMetricUnavailableCopy.en)).toBeVisible();
  });

  it.each(["en", "ko", "ja", "zh"] as const)("explains unavailable phase telemetry in %s without inventing values", locale => {
    const { rerender } = render(<ResponseMetrics metrics={{ pp: { tokens: 80 }, tg: { tokens: 6, durationMs: 100, tokensPerSecond: 50 } }} locale={locale} />);
    expect(screen.getByText(responseMetricUnavailableCopy[locale])).toBeVisible();
    expect(screen.getByText("80 tok")).toBeVisible();
    expect(screen.getByText("50.0 tok/s")).toBeVisible();
    rerender(<ResponseMetrics metrics={metrics} locale={locale} />);
    expect(screen.queryByText(responseMetricUnavailableCopy[locale])).not.toBeInTheDocument();
  });

  it("shows first-token, preparation, request and cache measurements without anything to open", () => {
    render(<ResponseMetrics metrics={metrics} locale="en" />);
    const panel = screen.getByRole("group", { name: "Response metrics" });
    expect(panel.querySelector("details")).toBeNull();
    expect(within(panel).getByText("Time to first token (TTFT)")).toBeVisible();
    for (const value of ["0.83 s", "0.25 s", "4.90 s", "1,024 tok"]) {
      expect(within(panel).getByText(value)).toBeVisible();
    }
  });

  it.each(["ko", "ja", "zh"] as const)("localizes metric explanations and detail labels in %s", (locale) => {
    render(<ResponseMetrics metrics={metrics} locale={locale} />);
    expect(screen.getByRole("group", { name: chatText[locale].metricsLabel })).toBeInTheDocument();
    expect(screen.getByText(chatText[locale].metricsPrefill)).toBeInTheDocument();
    expect(screen.getByText(chatText[locale].metricsGeneration)).toBeInTheDocument();
    for (const key of ["metricsFirstToken", "metricsPreparation", "metricsRequest", "metricsCachedTokens"] as const) {
      expect(screen.getByText(chatText[locale][key])).toBeVisible();
    }
  });

  it("leaves legacy responses and user messages without a metrics panel", () => {
    const { rerender } = render(<MessageBubble {...bubbleProps} message={{ role: "assistant", content: "An earlier answer" }} />);
    expect(screen.queryByRole("group", { name: "Response metrics" })).not.toBeInTheDocument();
    rerender(<MessageBubble {...bubbleProps} message={{ role: "user", content: "A question", metrics }} />);
    expect(screen.queryByRole("group", { name: "Response metrics" })).not.toBeInTheDocument();
  });

  it.each(["", "Considering a tool call"])("keeps metrics attached when an assistant has no answer text and reasoning is %j", (reasoning) => {
    render(<MessageBubble {...bubbleProps} message={{ role: "assistant", content: "", reasoning, metrics }} />);
    expect(screen.getByRole("group", { name: "Response metrics" })).toBeVisible();
    expect(screen.getByText("64.0 tok/s")).toBeVisible();
  });

  it("does not blame the runtime for values that have not arrived or were cut short", () => {
    const waiting: ResponseMetricsData = { pp: {}, tg: {}, preparationMs: 0, requestMs: 300 };
    const { rerender } = render(<ResponseMetrics metrics={waiting} locale="en" pending />);
    expect(screen.getAllByText("— tok/s")).toHaveLength(2);
    expect(screen.queryByText(responseMetricUnavailableCopy.en)).not.toBeInTheDocument();
    // Prefill of a reply still being written, its stage and the stopped or failed reply.
    rerender(<MessageBubble {...bubbleProps} phase="prefill" message={{ role: "assistant", content: "", metrics: waiting }} />);
    expect(screen.queryByText(responseMetricUnavailableCopy.en)).not.toBeInTheDocument();
    rerender(<MessageBubble {...bubbleProps} message={{ role: "assistant", content: "", metrics: waiting, interrupted: true }} />);
    expect(screen.queryByText(responseMetricUnavailableCopy.en)).not.toBeInTheDocument();
    rerender(<MessageBubble {...bubbleProps} message={{ role: "assistant", content: "", metrics: waiting, failed: true }} />);
    expect(screen.queryByText(responseMetricUnavailableCopy.en)).not.toBeInTheDocument();
    rerender(<MessageBubble {...bubbleProps} message={{ role: "assistant", content: "", metrics: waiting, finishReason: "tool_calls" }} />);
    expect(screen.queryByText(responseMetricUnavailableCopy.en)).not.toBeInTheDocument();
    rerender(<MessageBubble {...bubbleProps} inProgress message={{ role: "assistant", content: "", metrics: waiting }} />);
    expect(screen.queryByText(responseMetricUnavailableCopy.en)).not.toBeInTheDocument();
    rerender(<MessageBubble {...bubbleProps} message={{ role: "assistant", content: "Done", metrics: waiting, finishReason: "stop" }} />);
    expect(screen.getByText(responseMetricUnavailableCopy.en)).toBeVisible();
  });

  it.each(["en", "ko", "ja", "zh"] as const)("adds up a reply's requests and lists each one in %s", locale => {
    const first: ResponseMetricsData = { pp: { tokens: 1000, durationMs: 500, tokensPerSecond: 2000 }, tg: { tokens: 40, durationMs: 800, tokensPerSecond: 50 } };
    const second: ResponseMetricsData = { pp: { tokens: 200, durationMs: 400, tokensPerSecond: 500 }, tg: { tokens: 60, durationMs: 1200, tokensPerSecond: 50 } };
    render(<ResponseMetrics metrics={{ ...metrics, requests: [first, second] }} locale={locale} />);
    const breakdown = screen.getByRole("group", { name: chatText[locale].metricsLabel }).querySelector("details");
    expect(breakdown).not.toBeNull();
    expect(within(breakdown!).getByText(responseMetricRequestsCopy[locale].replace("{count}", "2"))).toBeVisible();
    expect(within(breakdown!).getByText(responseMetricRequestCopy[locale].replace("{index}", "1"))).toBeInTheDocument();
    expect(within(breakdown!).getByText(responseMetricRequestCopy[locale].replace("{index}", "2"))).toBeInTheDocument();
    expect(within(breakdown!).getAllByText("Prefill")).toHaveLength(2);
    expect(breakdown!.textContent).toContain("2,000.0 tok/s");
    expect(breakdown!.textContent).toContain("500.0 tok/s");
  });

  it("shows per-request timing and cache details inside the breakdown after combined totals", () => {
    const first: ResponseMetricsData = {
      pp: { tokens: 1000, durationMs: 500, tokensPerSecond: 2000 },
      tg: { tokens: 40, durationMs: 800, tokensPerSecond: 50 },
      firstTokenMs: 120, preparationMs: 50, requestMs: 900, cachedTokens: 256,
    };
    const second: ResponseMetricsData = {
      pp: { tokens: 200, durationMs: 400, tokensPerSecond: 500 },
      tg: { tokens: 60, durationMs: 1200, tokensPerSecond: 50 },
      firstTokenMs: 220, preparationMs: 0, requestMs: 1600, cachedTokens: 768,
    };
    render(<ResponseMetrics metrics={{ ...metrics, requests: [first, second] }} locale="en" />);
    const panel = screen.getByRole("group", { name: "Response metrics" });
    const combinedDetails = panel.querySelector(":scope > .chat-response-metrics-details")!;
    const breakdown = panel.querySelector(":scope > details.chat-response-metrics-requests")!;
    expect(Boolean(combinedDetails.compareDocumentPosition(breakdown) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    const items = breakdown.querySelectorAll("ol > li");
    expect(items).toHaveLength(2);
    for (const value of ["0.12 s", "0.05 s", "0.90 s", "256 tok"]) {
      expect(within(items[0] as HTMLElement).getByText(value)).toBeInTheDocument();
    }
    for (const value of ["0.22 s", "0.00 s", "1.60 s", "768 tok"]) {
      expect(within(items[1] as HTMLElement).getByText(value)).toBeInTheDocument();
    }
  });
});
