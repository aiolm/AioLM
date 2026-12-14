import type { Locale } from "../i18n/i18nCatalog";
import { executionText } from "../i18n/copy/executionCopy";

/**
 * What a launch target is still missing. A run action that is disabled for one
 * of these is disabled for a reason the user can act on, so every panel that
 * hides its start button behind one of them says which, and offers the move
 * that fixes it.
 */
export type RunSetupGap = "model" | "modelShards" | "runtime" | "runtimeMissing";

export interface RunSetup {
  activeProvider?: string;
  activeRuntime?: string;
  activeModel: string;
  activeBackend: string;
  activeBuild: string;
  /** Required model files are missing or the download has not completed. */
  modelIncomplete?: boolean;
  /**
   * Whether the selected backend and build are actually installed. Leave it
   * out where the installed list is not loaded: an unchecked runtime is
   * reported as fine rather than as missing.
   */
  runtimeInstalled?: boolean;
}

/**
 * One gap per subject, worst first: a model that is not chosen is reported
 * instead of, not alongside, an incomplete one, and the same for a runtime
 * that is not chosen versus one that is chosen but absent.
 */
export function runSetupGaps(setup: RunSetup): RunSetupGap[] {
  const gaps: RunSetupGap[] = [];
  if (!setup.activeModel.trim()) gaps.push("model");
  else if (setup.modelIncomplete) gaps.push("modelShards");
  const selected = setup.activeProvider && setup.activeProvider !== 'llama.cpp'
    ? !!setup.activeRuntime?.trim() : !!setup.activeBackend.trim() && !!setup.activeBuild.trim();
  if (!selected) gaps.push("runtime");
  else if (setup.runtimeInstalled === false) gaps.push("runtimeMissing");
  return gaps;
}

export function runSetupGapMessage(gap: RunSetupGap, locale: Locale): string {
  const copy = executionText[locale];
  switch (gap) {
    case "model": return copy.needModel;
    case "modelShards": return copy.needModelParts;
    case "runtime": return copy.needRuntime;
    default: return copy.runtimeMissing;
  }
}
