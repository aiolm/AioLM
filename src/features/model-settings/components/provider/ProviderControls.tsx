import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import * as api from '@/shared/api';
import { useI18n } from '@/shared/i18n/i18n';
import { providerCopy } from '@/shared/i18n/copy/providerCopy';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import { automaticProviderTelemetry, providerTelemetryCopy } from '../../lib/providerTelemetry';
import { optionSections, sharedPresentation } from '../../lib/optionPresentation';
import { optionRelevance, type ProviderOptionEntry } from '../../lib/optionRelevance';
import { supported } from '@/shared/runtime/schema/optionPresentation';
import type { ConfirmedSyntax, EffectiveSchema, OptionSchemaDefinition } from '@/shared/api/runtimeHelp';
import { optionRelevanceCopy } from '@/shared/i18n/copy/optionRelevanceCopy';
import RuntimeOptionSchemaForm from '@/features/runtimes/components/schema/RuntimeOptionSchemaForm';
import { OccurrenceOrder } from '@/features/runtimes/components/schema/OccurrenceOrder';
import { managedNote } from '@/features/runtimes/components/schema/SchemaOptionField';
import { optionLabel } from '@/features/runtimes/components/schema/SchemaOptionValueInput';
import { runtimeOptionsCopy } from '@/shared/i18n/copy/runtimeOptionsCopy';
import RuntimeHelpReview from '@/features/runtimes/components/schema/RuntimeHelpReview';
import RuntimeFactDifferences from '@/features/runtimes/components/schema/RuntimeFactDifferences';
import ConfirmedSyntaxReview from '@/features/runtimes/components/schema/ConfirmedSyntaxReview';
import PositionalLayout from '@/features/runtimes/components/schema/PositionalLayout';
import { ORDER_KEY } from '@/shared/runtime/schema/optionOrder';
import { modelSettingsCopy } from '@/shared/i18n/copy/modelSettingsCopy';
import { clearRuntimeOptionOverrides } from '@/shared/runtime/schema/runtimeOptionDefaults';
import { runtimeDefaultsCopy } from '../../copy/runtimeDefaultsCopy';
import { useProfileRuntimeSchema } from '../../hooks/useProfileRuntimeSchema';
import { profileSchemaCopy } from '../../copy/profileSchemaCopy';
import RuntimeArgumentList from '@/features/runtimes/components/schema/RuntimeArgumentList';
import { rawArgumentsCopy } from '../../copy/rawArgumentsCopy';
import { errorMessage } from '@/shared/api/errors';
import { OptionField, OptionTools } from './ProviderOptionField';
import { ProviderCommandTools } from './ProviderCommandTools';
import { useProviderCommandTools } from '../../hooks/useProviderCommandTools';

export { ProviderRuntimeControl } from './ProviderRuntimeControl';

/** A titled panel like the option topics, or plain content inside a host's own panel. */
function Topic({ titled, title, children }: { titled: boolean; title: string; children: ReactNode }) {
  return titled ? (
    <section className="model-settings-section" aria-label={title}>
      <h4>{title}</h4>
      {children}
    </section>
  ) : (
    <>
      {title && <h3>{title}</h3>}
      {children}
    </>
  );
}

export function ProviderOptions({
  cfg,
  disabled,
  benchmark = false,
  onChange,
  onInvalid,
  onChecking,
  section,
  collapseTools = false,
  hideDefaultsReset = false,
  editor = 'schema',
}: {
  cfg: api.AppConfig;
  disabled: boolean;
  onChange: (patch: Partial<api.AppConfig>) => void;
  onInvalid: (key: string, invalid: boolean) => void;
  benchmark?: boolean;
  onChecking?: (checking: boolean) => void;
  section?: string;
  collapseTools?: boolean;
  hideDefaultsReset?: boolean;
  /** A custom host owns primary controls and command import; discovered options remain available. */
  editor?: 'schema' | 'custom';
}) {
  const { t, locale } = useI18n();
  const copy = providerCopy[locale];
  const provider = api.providerOf(cfg);
  // The complete editor lists options under the same topics for every engine;
  // a host that asks for one section already supplies its title.
  const topical = editor === 'schema' && !section;
  const sectionOf = useMemo(() => (topical ? optionSections(modelSettingsCopy[locale]) : undefined), [topical, locale]);
  const presentation = useCallback((option: OptionSchemaDefinition) => sharedPresentation(option, t), [t]);
  const external = api.isExternalProvider(provider);
  const selectedRuntime =
    provider === 'llama.cpp'
      ? cfg.active_backend && cfg.active_build
        ? `${cfg.active_build}-${cfg.active_backend}`
        : ''
      : cfg.active_runtime;
  const usesEffective = !!selectedRuntime;
  const checkedSchema = useProfileRuntimeSchema(cfg, usesEffective);
  const effective = checkedSchema.view ?? null;
  // Preserve local form drafts for this runtime without presenting old facts
  // while its checked schema is pending or unavailable.
  const retainedForm = useRef<{ provider: api.ProviderId; runtime: string; view: EffectiveSchema } | null>(null);
  if (retainedForm.current && (retainedForm.current.provider !== provider || retainedForm.current.runtime !== checkedSchema.runtime)) {
    retainedForm.current = null;
  }
  if (effective) retainedForm.current = { provider, runtime: checkedSchema.runtime, view: effective };
  const formEffective = effective ?? retainedForm.current?.view ?? null;
  const defaultsCopy = runtimeDefaultsCopy[locale];
  const [defaultsRevision, setDefaultsRevision] = useState(0);
  const [defaultsRestored, setDefaultsRestored] = useState(false);
  // The selected runtime's effective schema (catalog/manifest + accepted
  // help) drives the common renderer; the catalog list is only the preview
  // before a runtime exists. Typed settings keep their dedicated controls;
  // help adds options the installed build supplies without an app release.
  const [effectiveRevision, setEffectiveRevision] = useState(0);
  const cfgRef = useRef(cfg);
  cfgRef.current = cfg;
  const syntaxRequest = useRef(0);
  const [syntaxBusy, setSyntaxBusy] = useState(false);
  useEffect(
    () => () => {
      syntaxRequest.current += 1;
    },
    [],
  );
  const [schema, setSchema] = useState<api.ProviderOption[]>([]);
  const [showInactiveLegacy, setShowInactiveLegacy] = useState(false);
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [schemaKnown, setSchemaKnown] = useState(false);
  const [catalogError, setCatalogError] = useState('');
  const [runtimeFlags, setRuntimeFlags] = useState<string[] | undefined>();
  const [issues, setIssues] = useState<Array<{ key: string; message: string }>>([]);
  const issueId = useId();
  const rawArgumentsHintId = useId();
  const issueDescriptions = useMemo(() => {
    const descriptions = new Map<string, string>();
    issues.forEach((issue, index) =>
      descriptions.set(issue.key, [descriptions.get(issue.key), `${issueId}-${index}`].filter(Boolean).join(' ')),
    );
    return descriptions;
  }, [issues, issueId]);
  const [validating, setValidating] = useState(true);
  const [error, setError] = useState('');
  const values = useMemo(() => cfg.provider_options?.[provider] ?? {}, [cfg.provider_options, provider]);
  const {
    paste,
    importSyntax,
    detectedSyntax,
    preview,
    previewError,
    importReview,
    draftSecretIndices,
    reportDraftSecrets,
    importCommand,
    handlePasteChange,
    handleImportSyntaxChange,
    handlePreview,
    resetCommandTools,
  } = useProviderCommandTools({
    cfg,
    cfgRef,
    provider,
    locale,
    effective,
    values,
    schema,
    benchmark,
    onChange,
    setError,
  });
  // An external engine's options come from the runtime's manifest, so there is
  // nothing to validate (or preview) until a runtime is chosen above.
  const runtimeNeeded = (api.isExternalProvider(provider) || provider === 'llama.cpp') && !selectedRuntime;
  const schemaError = catalogError || checkedSchema.error || '';
  const loadingSchema = loadingCatalog || checkedSchema.pending;
  useEffect(() => {
    let active = true;
    setValidating(true);
    setError('');
    if (runtimeNeeded) {
      setIssues([]);
      setValidating(false);
      return;
    }
    const timer = setTimeout(() => {
      void api
        .providerOptionIssues(cfg)
        .then((result) => {
          if (active) {
            setIssues(result);
            setValidating(false);
          }
        })
        .catch((cause) => {
          if (active) {
            setError(errorMessage(cause));
            setValidating(false);
          }
        });
    }, 150);
    return () => {
      active = false;
      clearTimeout(timer);
    };
    // Saved confirmations change what the same values mean; revalidate.
  }, [cfg, runtimeNeeded, effectiveRevision, effective]);
  useEffect(() => {
    let active = true;
    setSchema([]);
    setShowInactiveLegacy(false);
    setRuntimeFlags(undefined);
    setLoadingCatalog(true);
    setSchemaKnown(false);
    setCatalogError('');
    setDefaultsRestored(false);
    resetCommandTools();
    syntaxRequest.current += 1;
    setSyntaxBusy(false);
    void Promise.all([
      api.providerCatalog(),
      // External schemas have their own verified runtime identity. Inventory
      // checks for unrelated installations must not delay these option fields.
      external ? Promise.resolve<api.RuntimeInstance[]>([]) : api.providerRuntimes(),
      provider !== 'llama.cpp' && cfgRef.current.active_runtime
        ? api.providerRuntimeOptions(provider, cfgRef.current.active_runtime)
        : Promise.resolve(undefined),
    ])
      .then(([catalog, runtimes, runtimeOptions]) => {
        if (active) {
          setSchema(runtimeOptions ?? catalog.find((item) => item.id === provider)?.options ?? []);
          setRuntimeFlags(runtimes.find((item) => item.provider === provider && item.id === selectedRuntime)?.server_flags);
          setSchemaKnown(true);
          setLoadingCatalog(false);
        }
      })
      .catch((cause) => {
        if (active) {
          setCatalogError(errorMessage(cause));
          setLoadingCatalog(false);
        }
      });
    return () => {
      active = false;
    };
  }, [provider, external, cfg.active_runtime, cfg.active_backend, cfg.active_build, selectedRuntime, usesEffective, effectiveRevision, resetCommandTools]);
  // Until the schema answers, absence from this list is not evidence that a
  // saved option is unsupported. Do not offer destructive resets while probing.
  // Rebuild for each render so in-place schema updates remain visible.
  const knownKeys = new Set((effective ? effective.schema.options : schema).map((option) => option.key));
  const unknown =
    schemaKnown && (!usesEffective || effective)
      ? Object.keys(values).filter(
          (key) =>
            !knownKeys.has(key) &&
            !['extra_args', 'lora_adapters', 'request_lora', 'draft_model', ORDER_KEY].includes(key) &&
            !(key === 'trust_remote_code' && values[key] === false),
        )
      : [];
  const supports = (...flags: string[]) => !runtimeFlags || flags.every((flag) => runtimeFlags.includes(flag));
  const showLora =
    provider !== 'llama.cpp' &&
    !api.isExternalProvider(provider) &&
    (supports(...(provider === 'vllm' ? ['--enable-lora', '--lora-modules'] : ['--adapter-path'])) ||
      values.lora_adapters !== undefined);
  const bindingKey = provider === 'vllm' ? 'request_lora' : 'draft_model';
  const showBinding =
    provider !== 'llama.cpp' &&
    !api.isExternalProvider(provider) &&
    ((provider === 'vllm' ? supports('--enable-lora', '--lora-modules') : supports('--draft-model')) ||
      values[bindingKey] !== undefined);
  const unknownCount = unknown.length;
  const checking = validating || loadingSchema;
  useEffect(() => {
    onChecking?.(checking);
    // Callers without a separate pending state retain their existing save gate.
    onInvalid(
      'provider-options',
      (!onChecking && checking) || issues.length > 0 || unknownCount > 0 || !!error || !!schemaError,
    );
    return () => {
      onChecking?.(false);
      onInvalid('provider-options', false);
    };
  }, [unknownCount, issues, checking, error, schemaError, onInvalid, onChecking]);
  const update = (key: string, value: unknown) => {
    setDefaultsRestored(false);
    const next = { ...values };
    if (value === undefined) delete next[key];
    else next[key] = value;
    onChange({ provider_options: { ...cfg.provider_options, [provider]: next } });
  };
  const groups: Record<string, readonly string[]> = {
    runtime: ['parallel', 'multimodal'],
    tuning: ['model', 'context', 'memory'],
    sampling: ['sampling'],
    reasoning: ['reasoning'],
    adapters: ['lora', 'speculative', 'adapters'],
  };
  const inGroupSection = (group: string) =>
    !section ||
    (section === 'advanced'
      ? !Object.values(groups).flat().includes(group)
      : groups[section]?.includes(group) ?? false);
  const inSection = (option: api.ProviderOption) => inGroupSection(option.group);
  const visible = usesEffective
    ? []
    : schema.filter(
        (option) =>
          inSection(option) &&
          (option.target === 'request' ||
            !option.flag ||
            !runtimeFlags ||
            runtimeFlags.includes(option.flag) ||
            values[option.key] !== undefined),
      );
  // App-managed arguments are listed once below instead of as locked
  // editors; an unmapped positional stays here because it needs a role.
  const appManaged = (option: OptionSchemaDefinition) =>
    !!option.managed && !(option.managed === 'discovery' && option.position != null);
  const schemaFilter = (option: OptionSchemaDefinition) =>
    !appManaged(option) &&
    inGroupSection(option.group) &&
    (option.target === 'request' ||
      !runtimeFlags ||
      !effective?.compat_keys.includes(option.key) ||
      option.spellings.some((spelling) => runtimeFlags.includes(spelling.flag)) ||
      values[option.key] !== undefined);
  const hasSchemaOptions = effective ? effective.schema.options.some(schemaFilter) : visible.length > 0;
  const schemaEntries = useMemo<ProviderOptionEntry[]>(() => {
    if (formEffective) {
      return formEffective.schema.options.map(option => ({
        key: option.key,
        flags: option.spellings.map(spelling => spelling.flag),
        runtimeDefault: supported(option.runtime_default)?.literal,
      }));
    }
    return schema.map(option => ({
      key: option.key,
      flags: option.flag ? [option.flag] : [],
      runtimeDefault: option.runtime_default,
    }));
  }, [formEffective, schema]);
  const relevanceFor = useMemo(
    () => (option: { key: string; target?: 'launch' | 'request'; group?: string }) =>
      optionRelevance(provider, option, values, schemaEntries, runtimeFlags, issues, locale),
    [provider, values, schemaEntries, runtimeFlags, issues, locale],
  );
  const schemaInactive = useMemo(
    () => (option: OptionSchemaDefinition) => {
      const relevance = relevanceFor(option);
      return relevance.hide ? relevance.hint : undefined;
    },
    [relevanceFor],
  );
  const legacyVisible = visible.map(option => ({
    option,
    relevance: relevanceFor({ key: option.key, target: option.target, group: option.group }),
  }));
  const inactiveLegacyCount = legacyVisible.filter(item => item.relevance.hide).length;
  const displayedVisible = showInactiveLegacy
    ? legacyVisible
    : legacyVisible.filter(item => !item.relevance.hide);
  const relevanceCopy = optionRelevanceCopy[locale];

  // Confirmations are runtime metadata pinned to the accepted help, saved
  // immediately and apart from the profile's values.
  const saveSyntax = (save: () => Promise<EffectiveSchema>) => {
    const request = ++syntaxRequest.current;
    setSyntaxBusy(true);
    void save()
      .then(() => {
        if (syntaxRequest.current !== request) return;
        setError('');
        setEffectiveRevision((current) => current + 1);
        checkedSchema.retry();
      })
      .catch((cause) => {
        if (syntaxRequest.current === request) setError(errorMessage(cause));
      })
      .finally(() => {
        if (syntaxRequest.current === request) setSyntaxBusy(false);
      });
  };
  const confirmable = effective?.help_state === 'current' && !!effective.accepted_fingerprint;
  const confirmSyntax = (key: string, syntax: ConfirmedSyntax) => {
    if (!effective?.accepted_fingerprint) return;
    const fingerprint = effective.accepted_fingerprint;
    const existing = effective.supplement?.current ? effective.supplement.options : {};
    saveSyntax(() => api.runtimeHelpConfirmSyntax(cfg, fingerprint, { ...existing, [key]: { ...existing[key], ...syntax } }));
  };
  const adapters = !section || section === 'adapters';
  const advanced = !section || section === 'advanced';
  const managedOptions = effective?.schema.options.filter(appManaged) ?? [];

  const commandTools = (
    <ProviderCommandTools
      editor={editor}
      disabled={disabled}
      runtimeNeeded={runtimeNeeded}
      hasEffectiveSchema={!!effective}
      paste={paste}
      importSyntax={importSyntax}
      detectedSyntax={detectedSyntax}
      preview={preview}
      previewError={previewError}
      onPasteChange={handlePasteChange}
      onImportSyntaxChange={handleImportSyntaxChange}
      onImport={importCommand}
      onPreview={handlePreview}
    />
  );

  return (
    <div className="model-settings-fields">
      {!collapseTools && editor === 'schema' && <h3>{copy.options}</h3>}
      {external && !hideDefaultsReset && (
        <div>
          <button
            type="button"
            className="app-button app-button--secondary"
            disabled={disabled || checking || !effective || ['stale', 'unchecked'].includes(effective.help_state)}
            onClick={() => {
              if (!effective) return;
              try {
                const next = clearRuntimeOptionOverrides(
                  effective.schema,
                  values,
                  effective.scope,
                  benchmark ? (option) => option.target === 'request' : undefined,
                );
                onChange({ provider_options: { ...cfg.provider_options, [provider]: next } });
                setDefaultsRevision((value) => value + 1);
                setDefaultsRestored(true);
                setError('');
              } catch {
                setError(defaultsCopy.order);
              }
            }}
          >
            {defaultsCopy.reset}
          </button>
          <p className="app-section-hint">{defaultsCopy.hint}</p>
          {defaultsRestored && <p role="status">{defaultsCopy.done}</p>}
        </div>
      )}
      {loadingSchema && <p role="status">{copy.loading}</p>}
      {runtimeNeeded && <p className="app-section-hint">{copy.choose}</p>}
      {issues.map((issue, index) => (
        <div key={`${issue.key}:${index}`} id={`${issueId}-${index}`}>
          <FeedbackBanner tone="error">{issue.message}</FeedbackBanner>
        </div>
      ))}
      {unknown.map((key) => (
        <FeedbackBanner
          key={key}
          tone="error"
          action={{ label: copy.reset, disabled, onClick: () => update(key, undefined) }}
        >
          {key}
        </FeedbackBanner>
      ))}
      {formEffective && (editor === 'schema' || formEffective.schema.options.length > 0) && (
        <div hidden={!effective} inert={!effective}>
          <RuntimeOptionSchemaForm
            key={defaultsRevision}
            compact
            showAll={external || topical}
            sectionOf={sectionOf}
            presentation={presentation}
            showNoMatch={hasSchemaOptions}
            schema={formEffective.schema}
            values={values}
            scope={formEffective.scope}
            disabled={disabled || !effective}
            onChange={(next) => {
              setDefaultsRestored(false);
              onChange({ provider_options: { ...cfg.provider_options, [provider]: next } });
            }}
            filter={schemaFilter}
            inactive={schemaInactive}
            readOnlyForOption={benchmark ? (option) => option.target === 'request' : undefined}
            inheritLabel={(option) =>
              automaticProviderTelemetry(provider, option.key, runtimeFlags, values)
                ? providerTelemetryCopy[locale].automatic
                : undefined
            }
            hint={(option) =>
              benchmark && option.target === 'request'
                ? modelSettingsCopy[locale].benchmarkRequest
                : automaticProviderTelemetry(provider, option.key, runtimeFlags, values)
                  ? providerTelemetryCopy[locale].hint
                  : relevanceFor(option).hint
            }
            onInvalid={onInvalid}
            validationDescriptions={issueDescriptions}
            confirmSyntaxFor={(option) => formEffective.help_keys.includes(option.key)}
            onConfirmSyntax={confirmable ? (option, syntax) => confirmSyntax(option.key, syntax) : undefined}
          />
        </div>
      )}
      {visible.length > 0 && (
        <>
          {inactiveLegacyCount > 0 && (
            <button
              type="button"
              className="app-button app-button--ghost app-button--sm"
              onClick={() => setShowInactiveLegacy((current) => !current)}
            >
              {showInactiveLegacy
                ? relevanceCopy.hideInactiveOptions
                : `${relevanceCopy.showInactiveOptions} (${inactiveLegacyCount})`}
            </button>
          )}
          {displayedVisible.length > 0 && (
            <div className="schema-option-grid">
              {displayedVisible.map(({ option, relevance }) => (
                <OptionField
                  key={`${provider}:${option.key}`}
                  option={option}
                  value={values[option.key]}
                  disabled={disabled}
                  readOnly={benchmark && option.target === 'request'}
                  automaticTelemetry={automaticProviderTelemetry(provider, option.key, runtimeFlags, values)}
                  hint={relevance.hint}
                  onChange={(value) => update(option.key, value)}
                  onInvalid={onInvalid}
                />
              ))}
            </div>
          )}
        </>
      )}
      {adapters && (showLora || showBinding) && (
        <Topic titled={topical} title={copy.adapters}>
          {showLora && (
            <OptionField
              option={{ key: 'lora_adapters', target: 'launch', group: 'adapters', kind: { type: 'json' } }}
              value={values.lora_adapters}
              disabled={disabled}
              onChange={(value) => update('lora_adapters', value)}
              onInvalid={onInvalid}
            />
          )}
          {showBinding && (
            <OptionField
              option={{
                key: bindingKey,
                target: provider === 'vllm' ? 'request' : 'launch',
                group: 'adapters',
                kind: { type: 'text' },
              }}
              value={values[bindingKey]}
              disabled={disabled}
              onChange={(value) => update(bindingKey, value)}
              onInvalid={onInvalid}
            />
          )}
        </Topic>
      )}
      {advanced && (
        <Topic titled={collapseTools} title={collapseTools ? modelSettingsCopy[locale].advanced : ''}>
          {/* Collapsed tools hide everything else; pasting and copying a command stay in view. */}
          {collapseTools && commandTools}
          {external && effective && effective.supports_launch_args !== false && (
            <div>
              <p id={rawArgumentsHintId} className="app-section-hint">
                {rawArgumentsCopy[locale].hint}
              </p>
              <RuntimeArgumentList
                label={rawArgumentsCopy[locale].title}
                descriptionId={rawArgumentsHintId}
                tokens={
                  Array.isArray(values.extra_args)
                    ? values.extra_args.filter((value): value is string => typeof value === 'string')
                    : []
                }
                disabled={disabled}
                onChange={(tokens) => update('extra_args', tokens.length ? tokens : undefined)}
              />
            </div>
          )}
          <OptionTools collapsed={collapseTools} label={modelSettingsCopy[locale].optionTools}>
            {managedOptions.length > 0 && (
              <section aria-label={modelSettingsCopy[locale].managedArguments}>
                <h4>{modelSettingsCopy[locale].managedArguments}</h4>
                <dl className="model-settings-managed-arguments">
                  {managedOptions.map((option) => (
                    <div key={option.key}>
                      <dt><code>{optionLabel(option)}</code></dt>
                      <dd>{managedNote(option, runtimeOptionsCopy[locale])}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            )}
            {provider !== 'llama.cpp' && !api.isExternalProvider(provider) && (
              <OptionField
                option={{ key: 'extra_args', target: 'launch', group: 'advanced', kind: { type: 'json' } }}
                value={values.extra_args}
                disabled={disabled}
                onChange={(value) => update('extra_args', value)}
                onInvalid={onInvalid}
              />
            )}
            {!collapseTools && commandTools}
            {effective && (
              <OccurrenceOrder
                values={values}
                disabled={disabled}
                onChange={(next) => onChange({ provider_options: { ...cfg.provider_options, [provider]: next } })}
              />
            )}
            {effective && (
              <ConfirmedSyntaxReview
                effective={effective}
                disabled={disabled || syntaxBusy}
                onSave={(options) => {
                  const fingerprint = effective.accepted_fingerprint;
                  if (fingerprint) saveSyntax(() => api.runtimeHelpConfirmSyntax(cfg, fingerprint, options));
                }}
                onDiscard={() => saveSyntax(() => api.runtimeHelpClearConfirmedSyntax(cfg))}
              />
            )}
            {effective && (
              <PositionalLayout
                effective={effective}
                disabled={disabled || syntaxBusy}
                onSave={(options) => {
                  const fingerprint = effective.accepted_fingerprint;
                  if (fingerprint) saveSyntax(() => api.runtimeHelpConfirmSyntax(cfg, fingerprint, options));
                }}
                onDraftSecrets={reportDraftSecrets}
              />
            )}
            {effective && (
              <RuntimeFactDifferences conflicts={effective.conflicts} metadata={effective.metadata} schema={effective.schema} />
            )}
            {effective && (
              <RuntimeHelpReview
                key={`${provider}:${selectedRuntime}`}
                cfg={cfg}
                effective={effective}
                disabled={disabled}
                draftPrefixSecrets={draftSecretIndices}
                onAccepted={() => {
                  setEffectiveRevision((current) => current + 1);
                  checkedSchema.retry();
                }}
              />
            )}
          </OptionTools>
        </Topic>
      )}
      {!validating && !loadingSchema && !error && !schemaError && !runtimeNeeded && !advanced && !hasSchemaOptions && !(adapters && (showLora || showBinding)) && (
        <p className="app-section-hint">{copy.noOptions}</p>
      )}
      {schemaError && (
        <FeedbackBanner
          tone="error"
          action={{
            label: profileSchemaCopy[locale].retry,
            disabled: disabled || loadingSchema,
            onClick: () => {
              if (disabled || loadingSchema) return;
              setEffectiveRevision((value) => value + 1);
              checkedSchema.retry();
            },
          }}
        >
          {schemaError}
        </FeedbackBanner>
      )}
      {error && <FeedbackBanner tone="error">{error}</FeedbackBanner>}
      {importReview && (() => {
        const lines = importReview.split('\n');
        return (
          <FeedbackBanner tone="warning">
            {lines.length === 1
              ? lines[0]
              : lines.map((line, index) => <p key={index} className="m-0">{line}</p>)}
          </FeedbackBanner>
        );
      })()}
    </div>
  );
}
