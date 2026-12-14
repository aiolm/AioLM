import { useEffect, useRef, useState } from 'react';
import type { ModelMetadata } from '../api/types';
import { isNativeRuntimeAvailable } from '../api/transport';
import { MODEL_METADATA_CHANGED, peekModelMetadata, readModelMetadata } from '../runtime/modelMetadata';

export function useVisibleModelMetadata(path?: string) {
  const ref = useRef<HTMLSpanElement>(null);
  const [result, setResult] = useState<{ path: string; metadata: ModelMetadata }>();
  const [revision, setRevision] = useState(0);
  const nativeAvailable = isNativeRuntimeAvailable();
  useEffect(() => {
    const refresh = () => { setRevision(value => value + 1); };
    window.addEventListener(MODEL_METADATA_CHANGED, refresh);
    return () => window.removeEventListener(MODEL_METADATA_CHANGED, refresh);
  }, []);
  const cached = path?.trim() && nativeAvailable ? peekModelMetadata(path) : undefined;
  useEffect(() => {
    if (!path?.trim() || !ref.current || !nativeAvailable || cached !== undefined) return;
    let current = true;
    const read = () => {
      void readModelMetadata(path).then(metadata => {
        if (current) setResult({ path, metadata });
      }).catch(() => undefined);
    };
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); read(); }
    });
    if (observer) observer.observe(ref.current); else read();
    return () => { current = false; observer?.disconnect(); };
  }, [path, revision, nativeAvailable, cached]);
  return { ref, metadata: (result && result.path === path ? result.metadata : undefined) ?? cached };
}
