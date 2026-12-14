import { useSyncExternalStore } from "react";
import { dismissedPersonalizationWarnings, subscribePersonalizationWarningDismissal } from "../../lib/context/personalizationWarningDismissal";

/** The warnings still to show: empty when there are none or all of them were dismissed. */
export function useVisiblePersonalizationWarnings(warnings: readonly string[]): readonly string[] {
  const hidden = useSyncExternalStore(subscribePersonalizationWarningDismissal, dismissedPersonalizationWarnings, dismissedPersonalizationWarnings);
  return warnings.some((warning) => !hidden.has(warning)) ? warnings : [];
}
