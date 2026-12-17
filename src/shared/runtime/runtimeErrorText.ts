import { ipcErrorCode } from "../api/ipcError";
import type { Locale } from "../i18n/i18nCatalog";
import { translate } from "../i18n/i18nUnified";
import type { UiTextKey } from "../i18n/uiI18n";

const CODE_TO_UI_KEY: Record<string, UiTextKey> = {
  windows_rocm_sdk_missing: "errWindowsRocmSdkMissing",
  rocm_sdk_missing: "errRocmSdkMissing",
  rocm_sdk_mismatch: "errRocmSdkMismatch",
  rocm_sdk_data_missing: "errRocmSdkDataMissing",
  runtime_in_use: "runtimeInUse",
};

/** Localize known native runtime error codes while keeping unknown diagnostics intact. */
export function formatRuntimeError(locale: Locale, error: unknown): string {
  const code = ipcErrorCode(error);
  if (code && Object.prototype.hasOwnProperty.call(CODE_TO_UI_KEY, code)) {
    const key = CODE_TO_UI_KEY[code]!;
    return translate(locale, `ui.${key}`);
  }
  return error instanceof Error ? error.message : String(error);
}
