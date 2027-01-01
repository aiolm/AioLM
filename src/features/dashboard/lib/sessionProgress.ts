import type { ActiveRequestProgress, SessionTelemetry, SlotProgress } from "@/shared/api/telemetry";
import type { DashboardCopy } from "../copy/dashboardCopy";
import { formatTps } from "./dashboardFormat";

const MAX_VISIBLE_ACTIVITY_ITEMS = 4;
const TOKEN_FORMAT = new Intl.NumberFormat("en-US");

export interface SessionActivityItem {
  key: string;
  indexLabel: string | null;
  percent: number | null;
  /** What the request is doing now. */
  label: string;
  /** Progress figures, in reading order. */
  note: string;
  tone: "prompt" | "generating" | "processing" | "tool";
}

export interface SessionActivitySummary {
  items: SessionActivityItem[];
  overflow: number;
}

interface MergedItem {
  key: string;
  phase: string;
  promptProcessed: number | null;
  promptTotal: number | null;
  decodedTokens: number | null;
  maxTokens: number | null;
  liveTps: number | null;
  elapsedMs: number | null;
}

/** Seconds while a request is young, then minutes and seconds. */
function formatElapsed(ms: number, copy: DashboardCopy["activity"]): string {
  const seconds = ms / 1000;
  if (seconds < 60) return copy.seconds.replace("{value}", seconds.toFixed(1));
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

function clampPercent(numerator: number, denominator: number): number {
  return Math.min(100, Math.max(0, Math.round((numerator / denominator) * 100)));
}

function positive(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function nonNegative(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function mergeSessionItems(
  slots: readonly SlotProgress[],
  sessionReqs: readonly ActiveRequestProgress[],
): MergedItem[] {
  if (slots.length === 0) {
    return sessionReqs.map((req) => ({
      key: req.id,
      phase: req.phase,
      promptProcessed: nonNegative(req.promptTokensProcessed),
      promptTotal: positive(req.promptTokensTotal),
      decodedTokens: nonNegative(req.decodedTokens),
      maxTokens: positive(req.maxTokens),
      liveTps: positive(req.liveTps),
      elapsedMs: nonNegative(req.elapsedMs),
    }));
  }

  const usedReqIndices = new Set<number>();
  const items: MergedItem[] = [];
  for (const slot of slots) {
    const exactCandidates = sessionReqs
      .map((req, idx) => ({ req, idx }))
      .filter(({ req, idx }) => !usedReqIndices.has(idx) && req.phase === slot.phase);
    const fallbackCandidates = exactCandidates.length > 0
      ? exactCandidates
      : sessionReqs
          .map((req, idx) => ({ req, idx }))
          .filter(({ req, idx }) => !usedReqIndices.has(idx) && req.phase !== "preparing" && req.phase !== "tool");
    // Only merge telemetry fields onto a slot when the pairing is unambiguous.
    const unambiguous = slots.length === 1 || fallbackCandidates.length === 1;
    const matched = unambiguous ? fallbackCandidates[0]?.req : undefined;
    if (matched && fallbackCandidates[0]) usedReqIndices.add(fallbackCandidates[0].idx);
    items.push({
      key: `slot-${slot.slotId}-${slot.taskId ?? "t"}`,
      phase: slot.phase,
      promptProcessed: nonNegative(slot.promptTokensProcessed) ?? nonNegative(matched?.promptTokensProcessed),
      promptTotal: positive(slot.promptTokensTotal) ?? positive(matched?.promptTokensTotal),
      decodedTokens: nonNegative(slot.decodedTokens) ?? nonNegative(matched?.decodedTokens),
      // Never graft a bounded request's maxTokens onto an unbounded slot.
      maxTokens: positive(slot.maxTokens),
      liveTps: positive(matched?.liveTps),
      elapsedMs: nonNegative(matched?.elapsedMs),
    });
  }

  sessionReqs.forEach((req, idx) => {
    if (usedReqIndices.has(idx)) return;
    items.push({
      key: req.id,
      phase: req.phase,
      promptProcessed: nonNegative(req.promptTokensProcessed),
      promptTotal: positive(req.promptTokensTotal),
      decodedTokens: nonNegative(req.decodedTokens),
      maxTokens: positive(req.maxTokens),
      liveTps: positive(req.liveTps),
      elapsedMs: nonNegative(req.elapsedMs),
    });
  });

  return items;
}

/**
 * Build factual per-request status lines for one session in the status panel.
 * Only prompt processing uses a determinate progress bar; decoding uses factual
 * token/rate text because `max_tokens` is a safety ceiling, not a target length.
 */
export function buildSessionActivity(
  session: SessionTelemetry,
  activeRequests: readonly ActiveRequestProgress[],
  copy: DashboardCopy["activity"],
): SessionActivitySummary | null {
  if (session.state !== "running") {
    return null;
  }
  const running = session.queue?.running ?? session.activeRequests;
  const queued = session.queue?.queued ?? null;
  if (running <= 0 && (queued ?? 0) <= 0) {
    return null;
  }

  const sessionReqs = activeRequests.filter(
    (req) => req.sessionId === session.id && req.phase !== "queued",
  );
  const merged = mergeSessionItems(session.queue?.slots ?? [], sessionReqs);

  const rawItems: Omit<SessionActivityItem, "indexLabel">[] = [];
  for (const item of merged) {
    if (item.phase === "prefill" && item.promptTotal !== null) {
      const processed = item.promptProcessed ?? 0;
      const percent = clampPercent(processed, item.promptTotal);
      rawItems.push({
        key: item.key,
        percent,
        label: copy.promptLabel,
        note: copy.promptNote
          .replace("{percent}", String(percent))
          .replace("{processed}", TOKEN_FORMAT.format(processed))
          .replace("{total}", TOKEN_FORMAT.format(item.promptTotal)),
        tone: "prompt",
      });
      continue;
    }

    if (item.phase === "decoding" && item.decodedTokens !== null && item.decodedTokens > 0) {
      const base = item.maxTokens !== null
        ? copy.tokensOfMax
            .replace("{decoded}", TOKEN_FORMAT.format(item.decodedTokens))
            .replace("{max}", TOKEN_FORMAT.format(item.maxTokens))
        : copy.tokensCount.replace("{decoded}", TOKEN_FORMAT.format(item.decodedTokens));
      const note = item.liveTps !== null ? `${base}, ${formatTps(item.liveTps)} tok/s` : base;
      rawItems.push({
        key: item.key,
        percent: null,
        label: copy.generatingLabel,
        note,
        tone: "generating",
      });
      continue;
    }

    if (item.elapsedMs !== null) {
      const label = item.phase === "preparing"
        ? copy.preparingLabel
        : item.phase === "tool"
          ? copy.toolLabel
          : item.phase === "decoding"
            ? copy.generatingLabel
            : copy.processingLabel;
      rawItems.push({
        key: item.key,
        percent: null,
        label,
        note: item.elapsedMs > 0 ? formatElapsed(item.elapsedMs, copy) : "",
        tone: item.phase === "decoding" ? "generating" : item.phase === "tool" ? "tool" : "processing",
      });
    }
  }

  if (rawItems.length === 0) {
    return null;
  }

  const showIndices = rawItems.length > 1;
  const visible = rawItems.slice(0, MAX_VISIBLE_ACTIVITY_ITEMS).map((item, idx) => ({
    ...item,
    indexLabel: showIndices ? `#${idx + 1}` : null,
  }));
  return {
    items: visible,
    overflow: Math.max(0, rawItems.length - MAX_VISIBLE_ACTIVITY_ITEMS),
  };
}
