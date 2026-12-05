import { useEffect, useState } from 'react';
import type { AppStore } from '../../shared/state/store';
import { useI18n } from '../../shared/i18n/i18n';
import { formatModelLabel, modelDisplayName, normalizeDisplayPath } from '../../shared/lib/displayPaths';
import { useModelCatalog } from '../model-settings/useModelCatalog';
import Badge from '../../shared/ui/Badge';
import ModelIcon from '../../shared/ui/ModelIcon';
import Switch from '../../shared/ui/Switch';
import { apiServerCopy } from './apiServerCopy';

type Props = {
  store: AppStore;
  /** Scan the library only while the page is on screen. */
  active: boolean;
  /** A change was saved; the API lists it from its next request. */
  onSaved: () => void;
  onError: (message: string) => void;
};

type Row = { path: string; label: string; missing: boolean };

/**
 * The library models the API lists in `GET /v1/models` even while they are
 * not loaded. Listing a model never loads it: the API refuses a request for it
 * as not loaded until the user loads it in the app.
 */
export default function ApiListedModels({ store, active, onSaved, onError }: Props) {
  const { locale } = useI18n();
  const copy = apiServerCopy[locale];
  const catalog = useModelCatalog(store.cfg?.models_dir ?? '', active && !!store.cfg);
  const listed = store.cfg?.api_listed_models ?? [];
  const [saving, setSaving] = useState<string | null>(null);
  // The catalog reports nothing loading before its first scan starts, so only
  // a scan seen running and then finished says what the library holds.
  const [scanStarted, setScanStarted] = useState(false);
  useEffect(() => { if (catalog.loading) setScanStarted(true); }, [catalog.loading]);
  const scanned = scanStarted && !catalog.loading && !catalog.error;

  // A projector only accompanies a model; it never answers a request itself.
  const library = catalog.models.filter(model => !model.is_vision && model.artifact?.role !== 'projector');
  const known = new Set(library.map(model => model.path));
  // A listed model that left the library stays listed until it is turned off
  // here, so it is shown first rather than hidden. Without a finished scan
  // nothing is known to be missing, but a failed scan still shows the listed
  // models so they can be turned off.
  const rows: Row[] = scanned || catalog.error ? [
    ...listed.filter(path => !known.has(path)).map(path => ({ path, label: modelDisplayName(path), missing: scanned })),
    ...library.map(model => ({ path: model.path, label: formatModelLabel(model.name), missing: false })),
  ] : [];

  const toggle = async (path: string, on: boolean) => {
    if (saving !== null) return;
    const next = on ? [...listed.filter(item => item !== path), path] : listed.filter(item => item !== path);
    setSaving(path);
    try {
      await store.updateConfig({ api_listed_models: next });
      onSaved();
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(null);
    }
  };

  const status = catalog.error ? catalog.error
    : !scanned ? copy.listedLoading
      : rows.length === 0 ? copy.listedNoModels : '';

  return <section className="api-section api-listed" aria-labelledby="api-listed-title">
    <div className="api-section-heading">
      <div>
        <h2 id="api-listed-title">{copy.listed}</h2>
        <p id="api-listed-hint" className="api-hint">{copy.listedHint}</p>
      </div>
    </div>
    {status && <p className="api-hint" role="status">{status}</p>}
    {rows.length > 0 && <ul className="api-model-list api-listed-list">{rows.map((row, index) => {
      const labelId = `api-listed-model-${index}`;
      return <li key={row.path}>
        <span className="api-listed-name">
          <code id={labelId} title={normalizeDisplayPath(row.path)}><ModelIcon model={row.path} />{row.label}</code>
          {row.missing && <Badge tone="warning">{copy.listedMissing}</Badge>}
        </span>
        <Switch id={`api-listed-switch-${index}`} checked={listed.includes(row.path)} aria-labelledby={labelId} aria-describedby="api-listed-hint"
          disabled={!store.cfg || saving !== null} onChange={on => { void toggle(row.path, on); }} />
      </li>;
    })}</ul>}
  </section>;
}
