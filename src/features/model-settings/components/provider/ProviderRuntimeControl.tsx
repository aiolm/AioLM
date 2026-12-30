import { Fragment, useCallback, useEffect, useId, useState } from 'react';
import * as api from '@/shared/api';
import { useI18n } from '@/shared/i18n/i18n';
import { providerCopy } from '@/shared/i18n/copy/providerCopy';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import { useRuntimeInventoryRevision } from '@/shared/runtime/runtimeInventoryEvents';
import { modelSettingsCopy } from '@/shared/i18n/copy/modelSettingsCopy';
import { settingsFlowCopy } from '@/shared/i18n/copy/settingsFlowCopy';
import { normalizeDisplayPath, normalizeDisplayText } from '@/shared/lib/displayPaths';
import { runtimeInstanceParts } from '@/shared/i18n/copy/runtimeInstanceCopy';
import { errorMessage } from '@/shared/api/errors';
import ManagedRuntimeInstall from '@/features/runtimes/components/registration/ManagedRuntimeInstall';

export function ProviderRuntimeControl({
  cfg,
  disabled,
  onProvider,
  onChange,
  onReady,
  revision = 0,
  autoSelect = true,
  allowClear = !autoSelect,
}: {
  cfg: api.AppConfig;
  disabled: boolean;
  onProvider: (provider: api.ProviderId) => void;
  onChange: (patch: Partial<api.AppConfig>) => void;
  onReady: (ready: boolean | null) => void;
  revision?: number;
  autoSelect?: boolean;
  allowClear?: boolean;
}) {
  const { locale } = useI18n();
  const copy = providerCopy[locale];
  const flowCopy = settingsFlowCopy[locale];
  const groupId = useId();
  const inventoryRevision = useRuntimeInventoryRevision();
  const [retryRevision, setRetryRevision] = useState(0);
  const provider = api.providerOf(cfg);
  const [descriptions, setDescriptions] = useState<api.ProviderDescription[]>([]);
  const [runtimes, setRuntimes] = useState<api.RuntimeInstance[]>([]);
  const [error, setError] = useState('');
  const [inventoryState, setInventoryState] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    let active = true;
    setInventoryState('loading');
    setError('');
    void Promise.all([
      api.providerCatalog(inventoryRevision > 0 || retryRevision > 0),
      api.providerRuntimes(),
    ])
      .then(([catalog, nextRuntimes]) => {
        if (active) {
          setDescriptions(catalog);
          setRuntimes(nextRuntimes);
          setInventoryState('ready');
        }
      })
      .catch((cause) => {
        if (active) {
          setError(errorMessage(cause));
          setInventoryState('error');
        }
      });
    return () => {
      active = false;
    };
  }, [revision, inventoryRevision, retryRevision]);

  const selected =
    provider === 'llama.cpp'
      ? cfg.active_build && cfg.active_backend
        ? `${cfg.active_build}-${cfg.active_backend}`
        : ''
      : cfg.active_runtime ?? '';
  const description = descriptions.find((item) => item.id === provider);
  const entries = runtimes.filter((item) => item.provider === provider);
  const hasAvailableRuntime = entries.some((item) => item.available);
  // Engines AioLM installs itself (MLX, vLLM) install right here.
  const installable =
    description?.availability.supported === true && !!description.managed_version && !api.isExternalProvider(provider);
  // Engines this device cannot run stay reachable but folded, except the one
  // already selected: hiding it would leave the choice looking empty.
  const engines = api.orderedProviderIds(descriptions, [provider]);
  const unavailable = new Set(
    engines.filter(
      (engine) =>
        engine !== provider &&
        descriptions.find((item) => item.id === engine)?.availability.supported === false,
    ),
  );
  const selectRuntime = useCallback(
    (item?: api.RuntimeInstance) =>
      onChange(
        provider === 'llama.cpp'
          ? { active_backend: item?.backend ?? '', active_build: item?.build ?? '' }
          : { active_runtime: item?.id ?? '' },
      ),
    [provider, onChange],
  );
  const defaultRuntime = !selected ? entries.find((item) => item.available) ?? entries[0] : undefined;

  useEffect(() => {
    if (!autoSelect || disabled || inventoryState !== 'ready' || !defaultRuntime) return;
    selectRuntime(defaultRuntime);
  }, [autoSelect, disabled, inventoryState, defaultRuntime, selectRuntime]);

  // Neither a pending inventory nor an unapplied default can establish readiness.
  const ready =
    inventoryState === 'ready' && !(autoSelect && defaultRuntime)
      ? description?.availability.supported === true &&
        entries.some((item) => item.id === selected && item.available)
      : null;

  useEffect(() => onReady(ready), [ready, onReady]);

  const engineChoice = (engine: api.ProviderId) => {
    const metadata = descriptions.find((item) => item.id === engine);
    const label = api.providerDisplayName(engine, metadata);
    return (
      <label key={engine} className={`runtime-choice${engine === provider ? ' is-selected' : ''}`}>
        <input
          type="radio"
          name={`${groupId}-engine`}
          checked={engine === provider}
          onChange={() => onProvider(engine)}
        />
        <span>
          <strong>{label}</strong>
          {metadata?.availability.detail && <small>{normalizeDisplayText(metadata.availability.detail)}</small>}
        </span>
      </label>
    );
  };

  return (
    <div className="model-settings-fields runtime-selection-cards">
      <fieldset disabled={disabled} className="runtime-choice-group">
        <legend>{copy.engine}</legend>
        {engines.filter((engine) => !unavailable.has(engine)).map(engineChoice)}
        {unavailable.size > 0 && (
          <details className="runtime-choice-unavailable">
            <summary>
              {copy.unavailableEngines} ({unavailable.size})
            </summary>
            <div className="runtime-choice-group">{engines.filter((engine) => unavailable.has(engine)).map(engineChoice)}</div>
          </details>
        )}
      </fieldset>
      <fieldset disabled={disabled || description?.availability.supported === false} className="runtime-choice-group">
        <legend>{copy.runtime}</legend>
        {entries.map((item) => {
          const parts = runtimeInstanceParts(item, locale);
          return (
            <label key={item.id} className={`runtime-choice${item.id === selected ? ' is-selected' : ''}`}>
              <input
                type="radio"
                name={`${groupId}-runtime`}
                checked={item.id === selected}
                disabled={!item.available}
                onChange={() => selectRuntime(item)}
              />
              <span>
                <strong>{parts.lines[0]}</strong>
                {parts.lines.length > 1 && (
                  <>
                    {' '}
                    <span className="runtime-choice__meta">
                      {parts.lines.slice(1).map((line, index) => (
                        <Fragment key={index}>
                          {index > 0 && ' '}
                          <small>{line}</small>
                        </Fragment>
                      ))}
                    </span>
                  </>
                )}
                {' '}
                <small>{item.server}</small>
                {/* Versions of one external engine share its label; where each is installed tells them apart. */}
                {item.installation === 'external' && item.location && (
                  <>
                    {' '}
                    <small className="runtime-choice__location">{normalizeDisplayPath(item.location)}</small>
                  </>
                )}
                {item.problems.length > 0 && (
                  <ul className="runtime-choice__problems">
                    {item.problems.map((problem, index) => (
                      <li key={index}>{normalizeDisplayText(problem)}</li>
                    ))}
                  </ul>
                )}
              </span>
            </label>
          );
        })}
        {inventoryState === 'ready' && installable && !hasAvailableRuntime && (
          <ManagedRuntimeInstall provider={provider} name={api.providerDisplayName(provider, description)} version={description?.managed_version} disabled={disabled} hasInstallation={entries.length > 0} />
        )}
        {inventoryState === 'ready' && !installable && !entries.length && (
          <p className="app-section-hint">{flowCopy.noRuntimes}</p>
        )}
        {selected && !entries.some((item) => item.id === selected) && (
          <p className="app-section-hint">{selected}</p>
        )}
        {allowClear && selected && (
          <button
            type="button"
            className="app-button app-button--ghost app-button--sm"
            onClick={() => selectRuntime()}
          >
            {copy.clearSelection}
          </button>
        )}
      </fieldset>
      {description?.availability.supported === false && (
        <FeedbackBanner tone="warning" title={copy.unsupported}>
          {description.availability.detail}
        </FeedbackBanner>
      )}
      {inventoryState === 'loading' && <p role="status">{copy.loading}</p>}
      {error && (
        <FeedbackBanner
          tone="error"
          action={{
            label: modelSettingsCopy[locale].refresh,
            disabled: disabled || inventoryState === 'loading',
            onClick: () => {
              if (disabled || inventoryState === 'loading') return;
              setRetryRevision((value) => value + 1);
            },
          }}
        >
          {error}
        </FeedbackBanner>
      )}
    </div>
  );
}
