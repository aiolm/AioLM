// Several conversations can take turns on the same session at once, so each
// session counts its turns and stays busy until the last one ends.
const active = new Map<string, number>();
const pendingReleases = new Map<string, Set<Promise<void>>>();
const cancelHandlers = new Map<string, Set<() => void>>();

/** Counts one turn in (`true`) or out (`false`); every `true` is paired with one `false`. */
export function setSessionActivity(id: string, busy: boolean): void {
  const count = active.get(id) ?? 0;
  if (busy) active.set(id, count + 1);
  else if (count <= 1) active.delete(id);
  else active.set(id, count - 1);
}
export function sessionHasActivity(id: string): boolean { return active.has(id); }
export function anySessionActivity(): boolean { return active.size > 0; }

/** Register a callback that cancels the active turn for `id` on manual model unload. */
export function registerSessionActivityCancel(id: string, cancel: () => void): () => void {
  let handlers = cancelHandlers.get(id);
  if (!handlers) {
    handlers = new Set();
    cancelHandlers.set(id, handlers);
  }
  handlers.add(cancel);
  return () => {
    const current = cancelHandlers.get(id);
    current?.delete(cancel);
    if (current && current.size === 0) cancelHandlers.delete(id);
  };
}

/** Cancel any active frontend turn registered for `id` before unloading the model. */
export function cancelSessionActivity(id: string): boolean {
  const handlers = cancelHandlers.get(id);
  if (!handlers || handlers.size === 0) return false;
  for (const cancel of [...handlers]) cancel();
  return true;
}

/** Track an in-flight native `serverActivity("end")` call so model unload waits for it before checking `active_requests`. */
export function trackSessionActivityRelease(id: string, release: Promise<unknown>): void {
  let releases = pendingReleases.get(id);
  if (!releases) {
    releases = new Set();
    pendingReleases.set(id, releases);
  }
  const settled = Promise.resolve(release)
    .catch(() => undefined)
    .then(() => undefined)
    .finally(() => {
      const current = pendingReleases.get(id);
      current?.delete(settled);
      if (current && current.size === 0) pendingReleases.delete(id);
    });
  releases.add(settled);
}

export function hasPendingSessionActivityRelease(id: string): boolean {
  return (pendingReleases.get(id)?.size ?? 0) > 0;
}

export async function waitSessionActivityRelease(id: string): Promise<void> {
  while (true) {
    const releases = pendingReleases.get(id);
    if (!releases || releases.size === 0) return;
    await Promise.all([...releases]);
  }
}
