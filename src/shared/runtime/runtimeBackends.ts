import type { Locale } from "../i18n/i18nCatalog";
import type { UiTextKey } from "../i18n/uiI18n";
import { translate } from "../i18n/i18nUnified";

/**
 * The llama.cpp backend catalog row identities, shared so any surface (the
 * Runtimes panel and the header download center alike) names a backend the
 * same way in the user's language.
 */
export const BACKENDS = [
  { id: "metal", label: "backendMetal", note: "noteMetal" },
  { id: "rocm", label: "backendRocm", note: "noteAmd" },
  { id: "vulkan", label: "backendVulkan", note: "noteVulkan" },
  { id: "cuda", label: "backendCuda", note: "noteNvidia" },
  { id: "sycl", label: "backendSycl", note: "noteIntel" },
  { id: "openvino", label: "backendOpenvino", note: "noteIntel" },
  { id: "cpu", label: "backendCpu", note: "noteCpu" },
] as const satisfies readonly { id: string; label: UiTextKey; note: UiTextKey }[];

export function backendDisplayName(locale: Locale, backend: string): string {
  const entry = BACKENDS.find((item) => item.id === backend);
  return entry
    ? translate(locale, `ui.${entry.label}`)
    : translate(locale, "ui.unknownBackend", { id: backend });
}
