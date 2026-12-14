import type { PendingDownload, PendingRuntimeDownload } from "@/shared/api/types";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import type { TranslateFn } from "@/shared/i18n/i18n";
import { formatModelLabel, normalizeDisplayText } from "@/shared/lib/displayPaths";
import { backendDisplayName } from "@/shared/runtime/runtimeBackends";
import { formatRuntimeVersion } from "@/shared/runtime/runtimeUtils";
import type { AppTask } from "@/shared/state/taskRegistry";

/** Model downloads name the model once, without split-part suffixes or local paths; other tasks keep their titles. */
export function taskName(task: { kind: string; label: string }): string {
  return task.kind === "model-download"
    ? formatModelLabel(task.label)
    : normalizeDisplayText(task.label);
}

export function downloadTaskPercent(task: AppTask): number | undefined {
  if (!task.total || task.total <= 0 || task.received === undefined) return undefined;
  return Math.min(100, Math.max(0, (task.received / task.total) * 100));
}

export function pendingPercent(entry: PendingDownload): number | undefined {
  if (entry.total <= 0) return undefined;
  return Math.min(100, Math.max(0, (entry.received / entry.total) * 100));
}

export function formatRuntimeEntryName(
  entry: PendingRuntimeDownload,
  locale: Locale,
  t: TranslateFn,
): string {
  const backend = backendDisplayName(locale, entry.backend);
  return entry.kind === "pr"
    ? `llama.cpp · ${t("ui.runtimePrBuild", { pr: entry.build.replace(/^pr/, "") })} · ${backend}`
    : `llama.cpp · ${backend} · ${formatRuntimeVersion(entry.build)}`;
}
