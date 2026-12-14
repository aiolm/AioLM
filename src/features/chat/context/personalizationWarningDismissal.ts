import { useSyncExternalStore } from "react";

/**
 * Local instruction and skill warnings come back on every catalog refresh and
 * every send while their cause is still on disk, so a banner without a dismiss
 * had no way to go away. Dismissing remembers each warning shown for this app
 * session. The skill picker lists skill warnings that a turn without skills
 * leaves out, so the two lists can differ: a list stays hidden while every
 * warning in it was dismissed in either place, and shows again, whole, as
 * soon as it holds a warning not dismissed yet.
 */
let dismissed: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

export function dismissPersonalizationWarnings(warnings: readonly string[]): void {
  if (warnings.every((warning) => dismissed.has(warning))) return;
  dismissed = new Set([...dismissed, ...warnings]);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getDismissed(): ReadonlySet<string> {
  return dismissed;
}

/** The warnings still to show: empty when there are none or all of them were dismissed. */
export function useVisiblePersonalizationWarnings(warnings: readonly string[]): readonly string[] {
  const hidden = useSyncExternalStore(subscribe, getDismissed, getDismissed);
  return warnings.some((warning) => !hidden.has(warning)) ? warnings : [];
}

export function resetPersonalizationWarningDismissalForTests(): void {
  dismissed = new Set();
  for (const listener of listeners) listener();
}
