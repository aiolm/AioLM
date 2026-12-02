import type * as api from "../../shared/api/types";
import type { Locale } from "../../shared/i18n/i18nCatalog";
import { uiText, type UiTextKey } from "../../shared/i18n/uiI18n";
import { translate } from "../../shared/i18n/i18nUnified";
import { FIT_ORDER, type BackendRow } from "./runtimesHelpers";
import { formatMebibytes } from "../../shared/lib/units";
import type { BadgeTone } from "../../shared/ui/Badge";

export function fitOf(device: api.DeviceReport | null, backend: string): api.BackendFit {
  return device?.backends.find((item) => item.backend === backend)?.fit ?? "compatible";
}

export function suitabilityOf(device: api.DeviceReport | null, backend: string): api.BackendSuitability | undefined {
  return device?.backends.find((item) => item.backend === backend);
}

/** Only backends that can actually drive the detected GPU. Installed and busy
 * backends stay visible so users can remove builds or cancel work. If a
 * device report has no matching verdicts (for example an unsupported
 * architecture), keep the catalog visible rather than rendering an empty
 * runtime list. */
export function computeVisibleRows(rows: BackendRow[], device: api.DeviceReport | null, showAll: boolean) {
  // `fitOf` intentionally preserves the first matching backend verdict. Keep
  // that precedence while avoiding a backend-list scan for every row and sort
  // comparison in the render path.
  const fitByBackend = new Map<string, api.BackendFit>();
  for (const verdict of device?.backends ?? []) {
    if (!fitByBackend.has(verdict.backend)) fitByBackend.set(verdict.backend, verdict.fit);
  }
  const fitFor = (backend: string): api.BackendFit => fitByBackend.get(backend) ?? "compatible";
  const matchingRows = rows.filter((row) => showAll || !device || row.busy || row.installed.length > 0 || fitFor(row.backend) === "recommended");
  const visibleRows = (matchingRows.length > 0 ? matchingRows : rows)
    .slice()
    .sort((left, right) => FIT_ORDER[fitFor(left.backend)] - FIT_ORDER[fitFor(right.backend)]);
  const hiddenCount = matchingRows.length > 0 ? rows.length - visibleRows.length : 0;
  return { visibleRows, hiddenCount };
}

export function deviceSummaryOf(locale: Locale, device: api.DeviceReport | null): string {
  if (!device) return translate(locale, "ui.detectionUnavailable");
  const gpu = device.profile.gpus.find((item) => !item.integrated) ?? device.profile.gpus[0];
  if (!gpu) return translate(locale, "ui.detectedNoGpu");
  return gpu.vram_mb
    ? translate(locale, "ui.detectedGpu", { name: gpu.name, vram: formatMebibytes(gpu.vram_mb) })
    : gpu.name;
}

export function fitLabelOf(locale: Locale, fit: api.BackendFit): string {
  return fit === "recommended" ? translate(locale, "ui.fitRecommended") : fit === "compatible" ? translate(locale, "ui.fitCompatible") : translate(locale, "ui.fitUnsupported");
}

// Policy reasons arrive as keys so the backend never ships display strings.
export function reasonText(locale: Locale, suitability?: api.BackendSuitability): string {
  if (!suitability) return "";
  const key = `reason${suitability.reason.charAt(0).toUpperCase()}${suitability.reason.slice(1)}` as UiTextKey;
  return translate(locale, `ui.${Object.prototype.hasOwnProperty.call(uiText.en, key) ? key : "reasonUnavailable"}`, { device: suitability.device ?? "" });
}

export function prerequisiteBadgeOf(locale: Locale, suitability?: api.BackendSuitability): string {
  if (suitability?.prerequisite === "windowsRocmSdk") {
    return translate(locale, "ui.prereqRocmSdkBadge");
  }
  return "";
}

export function prerequisiteNoteOf(locale: Locale, suitability?: api.BackendSuitability): string {
  if (suitability?.prerequisite === "windowsRocmSdk") {
    return translate(locale, "ui.prereqWindowsRocmSdk");
  }
  return "";
}

/**
 * What a backend row is, as installation state alone.
 *
 * Which runtime a model launches with belongs to its profile, so no row is
 * singled out as the one in use: profiles can name several installed builds at
 * once, and calling one of them the active runtime described none of them.
 */
export function stateOf(locale: Locale, row: BackendRow): { label: string; tone: BadgeTone } {
  if (row.busy) return { label: translate(locale, "ui.runtimeInstalling"), tone: "warning" };
  if (row.installed.length === 0) return { label: translate(locale, "ui.none"), tone: "neutral" };
  if (row.latest && row.installed.some((item) => item.build === row.latest?.build)) return { label: translate(locale, "ui.runtimeUpToDate"), tone: "success" };
  return { label: row.latest ? translate(locale, "ui.runtimeUpdateAvailable") : translate(locale, "ui.runtimeInstalled"), tone: "info" };
}
