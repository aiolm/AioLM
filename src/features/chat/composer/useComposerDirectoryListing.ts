import { useEffect, useRef, useState } from "react";
import * as api from "../../../shared/api/index";
import type { AttachmentDirectoryEntry } from "../../../shared/api/commands";

/** Wait this long after the folder part stops changing before reading it. */
const LIST_DELAY_MS = 40;
/** Reuse a folder's listing this long, so stepping in and out does not reread it. */
const CACHE_MS = 10_000;

interface CachedDirectory {
  entries: AttachmentDirectoryEntry[];
  at: number;
}

/**
 * Lists `directory` for `@path` completion. Previously loaded folders are kept
 * in state so stepping in and out renders immediately without a blank frame;
 * stale or unseen folders read once from disk after a brief debounce.
 * Returns `null` while the active folder has not been read yet.
 */
export function useComposerDirectoryListing(directory: string | null): AttachmentDirectoryEntry[] | null {
  const [cache, setCache] = useState<ReadonlyMap<string, CachedDirectory>>(() => new Map());
  const cacheRef = useRef<ReadonlyMap<string, CachedDirectory>>(cache);

  useEffect(() => {
    cacheRef.current = cache;
  }, [cache]);

  useEffect(() => {
    if (directory === null) return;
    const cached = cacheRef.current.get(directory);
    if (cached && Date.now() - cached.at < CACHE_MS) return;
    let live = true;
    const timer = window.setTimeout(() => {
      void api.listAttachmentDirectory(directory)
        .catch((): AttachmentDirectoryEntry[] => [])
        .then((entries) => {
          if (!live) return;
          const now = Date.now();
          setCache((previous) => {
            const next = new Map<string, CachedDirectory>();
            for (const [key, value] of previous) {
              if (now - value.at < CACHE_MS) next.set(key, value);
            }
            next.set(directory, { entries, at: now });
            return next;
          });
        });
    }, LIST_DELAY_MS);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [directory]);

  return directory !== null ? (cache.get(directory)?.entries ?? null) : null;
}
