import { memo, useDeferredValue, useId, useMemo, useState } from 'react';
import { orderedProviderIds, type ProviderDescription, type ProviderId, type RuntimeInstance } from '@/shared/api/providers';
import { runtimeInstanceParts } from '@/shared/i18n/copy/runtimeInstanceCopy';
import { useI18n } from '@/shared/i18n/i18n';
import { adapterCatalogCopy, fillAdapterCopy } from '../../copy/adapterCatalogCopy';
import { normalizeDisplayPath } from '@/shared/lib/displayPaths';
import Icon from '@/shared/components/display/Icon';

type Copy = (typeof adapterCatalogCopy)['en'];

function AdapterRow({ item, runtimes, selected, disabled, beside, copy, onOpen }: {
  item: ProviderDescription; runtimes: RuntimeInstance[]; selected: boolean; disabled: boolean; beside: boolean; copy: Copy; onOpen: (id: ProviderId) => void;
}) {
  const { locale } = useI18n();
  const id = useId();
  const installsInApp = item.kind !== 'external-process';
  const attention = runtimes.some(runtime => !runtime.available);
  const state = !item.availability.supported
    ? { warn: true, label: copy.unsupported }
    : { warn: false, label: runtimes.length === 0 ? copy.notInstalled : fillAdapterCopy(installsInApp ? copy.installed : copy.registered, { count: runtimes.length }) };
  const note = !item.availability.supported && item.availability.detail && <p className="adapter-row__note">{item.availability.detail}</p>;
  // The engine's page names its variant and runtimes, so its line beside that page does not repeat them.
  if (beside) return (
    <li>
      <button type="button" className="app-side-item" data-adapter={item.id} disabled={disabled} aria-label={item.engine} aria-current={selected ? 'true' : undefined} aria-describedby={`${id}-state`} onClick={() => onOpen(item.id)}>
        <span className="adapter-row__tile" aria-hidden="true">{item.engine.trim().slice(0, 1).toUpperCase()}</span>
        <span>
          <strong>{item.engine}</strong>
          <small id={`${id}-state`}><span className={state.warn ? 'is-attention' : undefined}>{state.label}</span>{attention && <>{' '}<span className="is-attention">{copy.attention}</span></>}</small>
        </span>
      </button>
      {note}
    </li>
  );
  return (
    <li className={`adapter-row${selected ? ' is-selected' : ''}`}>
      <button type="button" className="adapter-row__open" data-adapter={item.id} disabled={disabled} aria-label={item.engine}
        aria-current={selected ? 'true' : undefined}
        aria-describedby={`${id}-meta ${id}-state`} onClick={() => onOpen(item.id)}>
        <span className="adapter-row__tile" aria-hidden="true">{item.engine.trim().slice(0, 1).toUpperCase()}</span>
        <span className="adapter-row__identity">
          <strong>{item.engine}</strong>
          <span id={`${id}-meta`} className="adapter-row__meta">{item.managed_variant ?? item.server}{', '}{installsInApp ? copy.installsInApp : copy.connected}</span>
        </span>
        <span id={`${id}-state`} className="adapter-row__state">
          <span className={state.warn ? 'is-attention' : undefined}>{state.label}</span>
          {attention && <>{' '}<span className="is-attention">{copy.attention}</span></>}
        </span>
        <Icon name="right" size={16} />
      </button>
      {note}
      {runtimes.length > 0 && (
        <ul className="adapter-row__runtimes" aria-label={`${item.engine}: ${state.label}`}>
          {runtimes.map(runtime => {
            const [build, ...details] = runtimeInstanceParts(runtime, locale).lines;
            const location = runtime.location ? normalizeDisplayPath(runtime.location) : null;
            return (
              <li key={runtime.id} className="adapter-row__runtime">
                <span className="adapter-row__runtime-name"><strong>{build}</strong>{details.map((line, index) => <span key={index}>{line}</span>)}</span>
                {location && <code title={location}>{location}</code>}
                {!runtime.available && <span className="is-attention">{copy.attention}</span>}
                {runtime.problems.length > 0 && <ul className="adapter-row__problems">{runtime.problems.map((problem, index) => <li key={index}>{problem}</li>)}</ul>}
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}

/** One neutral inventory of every adapter the backend describes: engines
 * installed in the app and connected ones are listed, searched and opened the
 * same way. Those this device cannot run are folded until a search finds them.
 * Opening an adapter browses it; it never changes execution selection. */
export default memo(function AdapterCatalogList({
  catalog,
  runtimes,
  selectedId = null,
  loading = false,
  disabled = false,
  beside = false,
  onOpen,
}: {
  catalog: ProviderDescription[];
  runtimes: RuntimeInstance[];
  selectedId?: ProviderId | null;
  loading?: boolean;
  disabled?: boolean;
  /** Listed beside the chosen engine's page instead of on a page of its own. */
  beside?: boolean;
  onOpen: (id: ProviderId) => void;
}) {
  const { t, locale } = useI18n();
  const copy = adapterCatalogCopy[locale];
  const headingId = useId();
  const [search, setSearch] = useState('');
  const deferred = useDeferredValue(search);
  const rows = useMemo(() => {
    const query = deferred.trim().toLowerCase();
    const runtimeByProvider = new Map<string, RuntimeInstance[]>();
    for (const runtime of runtimes) {
      const owned = runtimeByProvider.get(runtime.provider);
      if (owned) owned.push(runtime);
      else runtimeByProvider.set(runtime.provider, [runtime]);
    }
    const position = new Map(orderedProviderIds(catalog).map((id, index) => [id, index]));
    return catalog
      .filter(item => !query || `${item.id} ${item.engine} ${item.server} ${item.managed_variant ?? ''}`.toLowerCase().includes(query))
      .map(item => ({ item, runtimes: runtimeByProvider.get(item.id) ?? [] }))
      .sort((a, b) => (position.get(a.item.id) ?? 0) - (position.get(b.item.id) ?? 0));
  }, [catalog, runtimes, deferred]);
  const folded = (row: (typeof rows)[number]) => !deferred.trim() && !row.item.availability.supported && row.item.id !== selectedId;
  const unavailable = rows.filter(folded);
  const renderRow = ({ item, runtimes: owned }: (typeof rows)[number]) => (
    <AdapterRow key={item.id} item={item} runtimes={owned} selected={selectedId === item.id} disabled={disabled} beside={beside} copy={copy} onOpen={onOpen} />
  );

  return (
    <section className={`adapter-inventory${beside ? ' is-beside' : ''}`} aria-labelledby={headingId}>
      <h2 id={headingId} className="sr-only">{copy.title}</h2>
      <div className="app-search-bar">
        <label htmlFor="adapter-search" className="sr-only">{copy.search}</label>
        <div className="app-search-field">
          <Icon name="search" />
          <input
            id="adapter-search"
            name="adapter-search"
            className="app-input"
            type="search"
            value={search}
            placeholder={copy.search}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            onChange={event => setSearch(event.target.value)}
          />
        </div>
        <p role="status" className="adapter-count">
          {loading ? copy.loading : fillAdapterCopy(copy.count, { shown: rows.length, total: catalog.length })}
        </p>
      </div>
      <ul className="adapter-list">
        {rows.filter(row => !folded(row)).map(renderRow)}
      </ul>
      {unavailable.length > 0 && (
        <details className="adapter-unavailable">
          <summary>{fillAdapterCopy(copy.unavailable, { count: unavailable.length })}</summary>
          <ul className="adapter-list">{unavailable.map(renderRow)}</ul>
        </details>
      )}
      {!loading && rows.length === 0 && catalog.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="app-section-hint adapter-list__empty">{copy.empty}</p>
          {search.trim() && (
            <button type="button" className="app-button app-button--ghost app-button--sm" data-icon="close" onClick={() => setSearch('')}>{t('ui.modelsClearFilters')}</button>
          )}
        </div>
      )}
      <p className="app-section-hint adapter-ready-note">{copy.readyNote}</p>
    </section>
  );
});
