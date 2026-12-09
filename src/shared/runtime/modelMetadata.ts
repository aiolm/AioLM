import { modelMetadata } from '../api/commands';
import type { ModelMetadata } from '../api/types';

export const MODEL_METADATA_CHANGED = 'aiolm:model-metadata-changed';
const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 128;
const cache = new Map<string, { promise: Promise<ModelMetadata>; value?: ModelMetadata; expires: number }>();
const waiting: Array<() => void> = [];
let active = 0;

function trimCache() {
  for (const [key, value] of cache) {
    if (cache.size <= CACHE_MAX_ENTRIES) break;
    if (Number.isFinite(value.expires)) cache.delete(key);
  }
}

/** Synchronously return still-fresh cached metadata when already resolved. */
export function peekModelMetadata(path: string): ModelMetadata | undefined {
  const found = cache.get(path);
  return found && found.value !== undefined && found.expires > Date.now() ? found.value : undefined;
}

/** Share metadata already read directly (e.g. selected-model lookup) with list badges. */
export function seedModelMetadata(path: string, metadata: ModelMetadata): void {
  if (!path.trim()) return;
  cache.set(path, { promise: Promise.resolve(metadata), value: metadata, expires: Date.now() + CACHE_TTL_MS });
  trimCache();
}

/** Bound header reads across all visible model rows; reuse concurrent requests. */
export function readModelMetadata(path: string): Promise<ModelMetadata> {
  const found = cache.get(path);
  if (found && found.expires > Date.now()) return found.promise;
  const promise = new Promise<ModelMetadata>((resolve, reject) => {
    const run = () => {
      active += 1;
      void Promise.resolve().then(() => modelMetadata(path)).then(resolve, reject).finally(() => {
        active -= 1;
        waiting.shift()?.();
      });
    };
    if (active < 4) run(); else waiting.push(run);
  });
  const entry: { promise: Promise<ModelMetadata>; value?: ModelMetadata; expires: number } = {
    promise,
    expires: Number.POSITIVE_INFINITY,
  };
  cache.set(path, entry);
  void promise.then(metadata => {
    entry.value = metadata;
    entry.expires = Date.now() + CACHE_TTL_MS;
    trimCache();
  }, () => { if (cache.get(path) === entry) cache.delete(path); });
  return promise;
}

export function invalidateModelMetadata() {
  cache.clear();
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(MODEL_METADATA_CHANGED));
}
