import { useEffect, useMemo, useState } from 'react';
import * as api from '../../shared/api/index';
import type { SessionDefinition } from '../../shared/api/types';
import { MODEL_CATALOG_CHANGED } from '../model-settings/useModelCatalog';

const NONE: ReadonlySet<string> = new Set();

/**
 * Primary models of saved sessions that no longer exist, so a session whose
 * model was deleted or moved says so instead of failing when it loads. Checked
 * again whenever the library changes, including after a deletion.
 */
export function useMissingSessionModels(definitions: readonly SessionDefinition[]): ReadonlySet<string> {
  const key = useMemo(() => [...new Set(definitions.map(definition => definition.models.primary_model).filter(path => path.trim()))].sort().join('\n'), [definitions]);
  const [result, setResult] = useState<{ key: string; revision: number; missing: ReadonlySet<string> } | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const changed = () => setRevision(value => value + 1);
    window.addEventListener(MODEL_CATALOG_CHANGED, changed);
    return () => window.removeEventListener(MODEL_CATALOG_CHANGED, changed);
  }, []);
  useEffect(() => {
    if (!key || !api.isNativeRuntimeAvailable()) return;
    let current = true;
    void api.missingModelPaths(key.split('\n'))
      .then(missing => { if (current) setResult({ key, revision, missing: new Set(missing) }); })
      // A failed check marks nothing; loading still reports a missing file.
      .catch(() => undefined);
    return () => { current = false; };
  }, [key, revision]);
  return result && result.key === key ? result.missing : NONE;
}
