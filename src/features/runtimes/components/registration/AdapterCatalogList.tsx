import { memo, useDeferredValue, useId, useMemo, useState, type ReactNode } from 'react';
import { orderedProviderIds, type ProviderDescription, type ProviderId, type RuntimeInstance } from '@/shared/api/providers';
import { runtimeInstanceParts } from '@/shared/i18n/copy/runtimeInstanceCopy';
import { useI18n } from '@/shared/i18n/i18n';
import { adapterCatalogCopy, fillAdapterCopy } from '../../copy/adapterCatalogCopy';
import Badge from '@/shared/components/display/Badge';

type Copy = (typeof adapterCatalogCopy)['en'];

function AdapterRow({ item, runtimes, selected, disabled, copy, onOpen }: {
  item: ProviderDescription; runtimes: RuntimeInstance[]; selected: boolean; disabled: boolean; copy: Copy; onOpen: (id: ProviderId) => void;
}) {
  const { locale } = useI18n();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const installsInApp = item.kind !== 'external-process';
  const attention = runtimes.some(runtime => !runtime.available);
  const state = !item.availability.supported
    ? { tone: 'warning' as const, label: copy.unsupported }
    : runtimes.length === 0
      ? { tone: 'neutral' as const, label: copy.notInstalled }
      : { tone: 'info' as const, label: fillAdapterCopy(installsInApp ? copy.installed : copy.registered, { count: runtimes.length }) };
  return (
    <li className={`adapter-row${selected ? ' is-selected' : ''}`}>
      <div className="adapter-row__head">
        <button type="button" className="adapter-row__open" data-adapter={item.id} disabled={disabled}
          aria-current={selected ? 'true' : undefined}
          aria-describedby={`${id}-meta ${id}-state`} onClick={() => onOpen(item.id)}>
          <strong>{item.engine}</strong>
          <span id={`${id}-meta`} className="adapter-row__meta" aria-hidden="true">{item.managed_variant ?? item.server}</span>
        </button>
        <span id={`${id}-state`} className="adapter-row__badges">
          <Badge>{installsInApp ? copy.installsInApp : copy.connected}</Badge>{' '}
          <Badge tone={state.tone}>{state.label}</Badge>
          {attention && <>{' '}<Badge tone="warning">{copy.attention}</Badge></>}
        </span>
        <button type="button" className="app-button app-button--ghost app-button--sm" aria-expanded={expanded} aria-controls={`${id}-details`}
          onClick={() => setExpanded(value => !value)}>
          {copy.details}{' '}<span className="sr-only">{item.engine}</span>
        </button>
      </div>
      <div id={`${id}-details`} className="adapter-row__details" hidden={!expanded}>
        <p>{copy.server}: {item.server}</p>
        {!item.availability.supported && item.availability.detail && <p>{item.availability.detail}</p>}
        {runtimes.length === 0 ? <p>{copy.noRuntimes}</p> : (
          <ul className="adapter-row__runtime-list">
            {runtimes.map(runtime => {
              const parts = runtimeInstanceParts(runtime, locale);
              return (
                <li key={runtime.id} className="adapter-row__runtime-item">
                  <div className="adapter-row__runtime-lines">
                    <strong>{parts.lines[0]}</strong>
                    {parts.lines.slice(1).map((line, index) => (
                      <span key={index} className="adapter-row__runtime-sub">{line}</span>
                    ))}
                    <span className={`adapter-row__runtime-status${runtime.available ? '' : ' is-attention'}`}>
                      {runtime.available ? copy.runtimeFound : copy.attention}
                    </span>
                  </div>
                  {runtime.problems.length > 0 && (
                    <ul className="adapter-row__runtime-problems">
                      {runtime.problems.map((problem, index) => (
                        <li key={index}>{problem}</li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </li>
  );
}

/** One neutral inventory of every adapter the backend describes: engines
 * installed in the app and connected ones are listed, searched and opened the
 * same way. Those this device cannot run are folded until a search finds them.
 * Opening an adapter browses it; it never changes execution selection.
 * `action` sits beside the search as the inventory's one primary action. */
export default memo(function AdapterCatalogList({
  catalog,
  runtimes,
  selectedId = null,
  loading = false,
  disabled = false,
  onOpen,
  action,
}: {
  catalog: ProviderDescription[];
  runtimes: RuntimeInstance[];
  selectedId?: ProviderId | null;
  loading?: boolean;
  disabled?: boolean;
  onOpen: (id: ProviderId) => void;
  action?: ReactNode;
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
    <AdapterRow key={item.id} item={item} runtimes={owned} selected={selectedId === item.id} disabled={disabled} copy={copy} onOpen={onOpen} />
  );

  return (
    <section className="app-card adapter-inventory" aria-labelledby={headingId}>
      <div className="adapter-inventory__header">
        <h2 id={headingId} className="app-section-title">{copy.title}</h2>
        <p role="status" className="app-section-hint adapter-count">
          {loading ? copy.loading : fillAdapterCopy(copy.count, { shown: rows.length, total: catalog.length })}
        </p>
      </div>
      <div className="adapter-toolbar">
        <label htmlFor="adapter-search" className="sr-only">{copy.search}</label>
        <input
          id="adapter-search"
          name="adapter-search"
          className="app-input adapter-toolbar__search"
          type="search"
          value={search}
          placeholder={copy.search}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          onChange={event => setSearch(event.target.value)}
        />
        {action}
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
            <button type="button" className="app-button app-button--ghost app-button--sm" onClick={() => setSearch('')}>{t('ui.modelsClearFilters')}</button>
          )}
        </div>
      )}
      <p className="app-section-hint adapter-ready-note">{copy.readyNote}</p>
    </section>
  );
});
