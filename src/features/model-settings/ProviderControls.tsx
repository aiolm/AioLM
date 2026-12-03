import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import * as api from '../../shared/api';
import { useI18n } from '../../shared/i18n/i18n';
import { providerCopy } from '../../shared/i18n/providerCopy';
import { commandImportCopy } from '../../shared/i18n/commandImportCopy';
import { runtimeOptionsCopy } from '../../shared/i18n/runtimeOptionsCopy';
import { assertJsonOptionNumbers, JsonOptionNumberError, parseJsonOption } from '../../shared/runtime/jsonOptionNumbers';
import { CustomSelect } from '../../shared/ui/CustomSelect';
import FeedbackBanner from '../../shared/ui/FeedbackBanner';
import { useRuntimeInventoryRevision } from '../../shared/runtime/runtimeInventoryEvents';
import { automaticProviderTelemetry, providerTelemetryCopy } from './providerTelemetry';
import { inNumericRange, type ConfirmedSyntax, type EffectiveSchema, type OptionSchemaDefinition } from '../../shared/api/runtimeHelp';
import RuntimeOptionSchemaForm from '../runtimes/RuntimeOptionSchemaForm';
import { OccurrenceOrder } from '../runtimes/OccurrenceOrder';
import { SchemaOptionField } from '../runtimes/SchemaOptionField';
import { isSecretPlaceholder, maskPreview, maskImportReview, withoutSecretPlaceholders } from '../runtimes/optionPresentation';
import { sensitiveEntryTokenStrings } from '../runtimes/sensitiveEntryTokens';
import RuntimeHelpReview from '../runtimes/RuntimeHelpReview';
import RuntimeFactDifferences from '../runtimes/RuntimeFactDifferences';
import ConfirmedSyntaxReview from '../runtimes/ConfirmedSyntaxReview';
import PositionalLayout from '../runtimes/PositionalLayout';
import { applyPlan, ImportedIntegerPrecisionError, ORDER_KEY } from '../runtimes/optionOrder';
import { modelSettingsCopy } from '../../shared/i18n/modelSettingsCopy';
import { settingsFlowCopy } from '../../shared/i18n/settingsFlowCopy';
import { normalizeDisplayText } from '../../shared/lib/displayPaths';
import { clearRuntimeOptionOverrides } from '../runtimes/runtimeOptionDefaults';
import { runtimeDefaultsCopy } from './runtimeDefaultsCopy';
import { useProfileRuntimeSchema } from './useProfileRuntimeSchema';
import { profileSchemaCopy } from './profileSchemaCopy';
import { runtimeInstanceLabel } from '../../shared/i18n/runtimeInstanceText';
import RuntimeArgumentList from '../runtimes/RuntimeArgumentList';
import { rawArgumentsCopy } from './rawArgumentsCopy';
import { commandToolsCopy } from '../../shared/i18n/commandToolsCopy';
import { errorMessage } from '../../shared/api/errors';
import { detectCommandSyntax, hostCommandLineSyntax } from '../../shared/lib/commandLine';
import CommandLineViewer from '../../shared/ui/CommandLineViewer';


export function ProviderRuntimeControl({ cfg, disabled, onProvider, onChange, onReady, revision = 0, autoSelect = true }: {
  cfg: api.AppConfig; disabled: boolean; onProvider: (provider: api.ProviderId) => void;
  onChange: (patch: Partial<api.AppConfig>) => void; onReady: (ready: boolean | null) => void; revision?: number; autoSelect?: boolean;
}) {
  const { locale } = useI18n(); const copy = providerCopy[locale];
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
    setInventoryState('loading'); setError('');
    void Promise.all([api.providerCatalog(inventoryRevision > 0 || retryRevision > 0), api.providerRuntimes()]).then(([catalog, runtimes]) => {
      if (active) { setDescriptions(catalog); setRuntimes(runtimes); setInventoryState('ready'); }
    }).catch(cause => { if (active) { setError(errorMessage(cause)); setInventoryState('error'); } });
    return () => { active = false; };
  }, [revision, inventoryRevision, retryRevision]);
  const selected = provider === 'llama.cpp' ? cfg.active_build && cfg.active_backend ? `${cfg.active_build}-${cfg.active_backend}` : '' : cfg.active_runtime ?? '';
  const description = descriptions.find(item => item.id === provider);
  const entries = runtimes.filter(item => item.provider === provider);
  const engines = [...new Set([...api.PROVIDERS, ...descriptions.map(item => item.id), provider])];
  const selectRuntime = useCallback((item?: api.RuntimeInstance) => onChange(provider === 'llama.cpp'
    ? { active_backend: item?.backend ?? '', active_build: item?.build ?? '' } : { active_runtime: item?.id ?? '' }), [provider, onChange]);
  const defaultRuntime = !selected ? entries.find(item => item.available) ?? entries[0] : undefined;
  useEffect(() => {
    if (!autoSelect || disabled || inventoryState !== 'ready' || !defaultRuntime) return;
    selectRuntime(defaultRuntime);
  }, [autoSelect, disabled, inventoryState, defaultRuntime, selectRuntime]);
  // Neither a pending inventory nor an unapplied default can establish readiness.
  const ready = inventoryState === 'ready' && !(autoSelect && defaultRuntime)
    ? description?.availability.supported === true && entries.some(item => item.id === selected && item.available) : null;
  useEffect(() => onReady(ready), [ready, onReady]);
  return <div className="model-settings-fields runtime-selection-cards">
    <fieldset disabled={disabled} className="runtime-choice-group"><legend>{copy.engine}</legend>
      {engines.map(engine => {
        const metadata = descriptions.find(item => item.id === engine);
        const label = api.isExternalProvider(engine) ? metadata?.engine ?? api.providerDisplayName(engine) : api.providerDisplayName(engine);
        return <label key={engine} className={`runtime-choice${engine === provider ? ' is-selected' : ''}`}>
          <input type="radio" name={`${groupId}-engine`} checked={engine === provider} onChange={() => onProvider(engine)} />
          <span><strong>{label}</strong>{metadata?.availability.detail && <small>{normalizeDisplayText(metadata.availability.detail)}</small>}</span>
        </label>;
      })}
    </fieldset>
    <fieldset disabled={disabled || description?.availability.supported === false} className="runtime-choice-group"><legend>{copy.runtime}</legend>
      {entries.map(item => <label key={item.id} className={`runtime-choice${item.id === selected ? ' is-selected' : ''}`}>
        <input type="radio" name={`${groupId}-runtime`} checked={item.id === selected} disabled={!item.available} onChange={() => selectRuntime(item)} />
        <span><strong>{runtimeInstanceLabel(item, locale)}</strong><small>{item.server}</small>{item.problems.length > 0 && <small>{normalizeDisplayText(item.problems.join('; '))}</small>}</span>
      </label>)}
      {inventoryState === 'ready' && !entries.length && <p className="app-section-hint">{flowCopy.noRuntimes}</p>}
      {selected && !entries.some(item => item.id === selected) && <p className="app-section-hint">{selected}</p>}
      {!autoSelect && selected && <button type="button" className="app-button app-button--ghost app-button--sm" onClick={() => selectRuntime()}>{copy.clearSelection}</button>}
    </fieldset>
    {description?.availability.supported === false && <FeedbackBanner tone="warning">{copy.unsupported} {description.availability.detail}</FeedbackBanner>}
    {inventoryState === 'loading' && <p role="status">{copy.loading}</p>}
    {error && <FeedbackBanner tone="error" action={{ label: modelSettingsCopy[locale].refresh, disabled: disabled || inventoryState === 'loading', onClick: () => {
      if (disabled || inventoryState === 'loading') return;
      setRetryRevision(value => value + 1);
    } }}>{error}</FeedbackBanner>}
  </div>;
}

export function ProviderOptions({ cfg, disabled, benchmark = false, onChange, onInvalid, onChecking, section, collapseTools = false, hideDefaultsReset = false, editor = 'schema' }: {
  cfg: api.AppConfig; disabled: boolean; onChange: (patch: Partial<api.AppConfig>) => void; onInvalid: (key: string, invalid: boolean) => void;
  benchmark?: boolean;
  onChecking?: (checking: boolean) => void;
  section?: string;
  collapseTools?: boolean;
  hideDefaultsReset?: boolean;
  /** A custom host owns primary controls and command import; discovered options remain available. */
  editor?: 'schema' | 'custom';
}) {
  const { locale } = useI18n(); const copy = providerCopy[locale];
  const provider = api.providerOf(cfg);
  const external = api.isExternalProvider(provider);
  const selectedRuntime = provider === 'llama.cpp'
    ? (cfg.active_backend && cfg.active_build ? `${cfg.active_build}-${cfg.active_backend}` : '') : cfg.active_runtime;
  const usesEffective = !!selectedRuntime;
  const checkedSchema = useProfileRuntimeSchema(cfg, usesEffective);
  const effective = checkedSchema.view ?? null;
  // Preserve local form drafts for this runtime without presenting old facts
  // while its checked schema is pending or unavailable.
  const retainedForm = useRef<{ provider: api.ProviderId; runtime: string; view: EffectiveSchema } | null>(null);
  if (retainedForm.current && (retainedForm.current.provider !== provider || retainedForm.current.runtime !== checkedSchema.runtime)) retainedForm.current = null;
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
  const importRequest = useRef(0);
  const previewRequest = useRef(0);
  const syntaxRequest = useRef(0);
  const [syntaxBusy, setSyntaxBusy] = useState(false);
  useEffect(() => () => { importRequest.current += 1; previewRequest.current += 1; syntaxRequest.current += 1; }, []);
  const [schema, setSchema] = useState<api.ProviderOption[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [schemaKnown, setSchemaKnown] = useState(false);
  const [catalogError, setCatalogError] = useState('');
  const [runtimeFlags, setRuntimeFlags] = useState<string[] | undefined>();
  const [issues, setIssues] = useState<Array<{ key: string; message: string }>>([]);
  const issueId = useId();
  const rawArgumentsHintId = useId();
  const importHintId = useId();
  const issueDescriptions = useMemo(() => {
    const descriptions = new Map<string, string>();
    issues.forEach((issue, index) => descriptions.set(issue.key, [descriptions.get(issue.key), `${issueId}-${index}`].filter(Boolean).join(' ')));
    return descriptions;
  }, [issues, issueId]);
  const [validating, setValidating] = useState(true);
  const [error, setError] = useState(''); const [paste, setPaste] = useState(''); const [preview, setPreview] = useState<{ argv: string[]; engineArgv?: string[]; blocked?: string } | null>(null);
  // Words a registered import ignored. Kept apart from `error`: revalidating
  // the applied configuration must not erase why they were not applied.
  const [importReview, setImportReview] = useState('');
  const [importSyntax, setImportSyntax] = useState<api.CommandSyntax | ''>(hostCommandLineSyntax);
  // The syntax a paste's line continuations chose, shown until the user picks one.
  const [detectedSyntax, setDetectedSyntax] = useState<api.CommandSyntax | null>(null);
  const syntaxChosen = useRef(false);
  const [copySyntax, setCopySyntax] = useState<api.CommandSyntax>(hostCommandLineSyntax);
  // Which command the preview shows when AioLM starts the engine through a helper.
  const [commandKind, setCommandKind] = useState<'engine' | 'aiolm'>('engine');
  const [multiline, setMultiline] = useState(true);
  // A preview can fail for launch-time reasons (a model awaiting its fresh
  // probe) while the options are valid; it informs but does not gate saving.
  const [previewError, setPreviewError] = useState('');
  useEffect(() => { setPreview(null); setPreviewError(''); }, [cfg]);
  // Unsaved draft secret prefix indices reported by the positional layout
  // sibling (display-only, never persisted). Projections generated before the
  // linkage are cleared so no rendered copy keeps the raw secret.
  const [draftSecretIndices, setDraftSecretIndices] = useState<number[]>([]);
  const draftSecretsKey = JSON.stringify([...draftSecretIndices].sort((a, b) => a - b));
  useEffect(() => { setPreview(null); setPreviewError(''); setImportReview(''); }, [draftSecretsKey]);
  // Saved (current/stale supplement) plus unsaved draft entry secrets for
  // display projections only. Draft indices resolve against this effective's
  // own prefix; out-of-range indices contribute nothing.
  const entrySecretsFor = (view: EffectiveSchema, indices: number[]) => {
    const saved = sensitiveEntryTokenStrings(view);
    const prefix = view.entry?.prefix ?? [];
    const drafted = indices.map(index => prefix[index]).filter((token): token is string => !!token);
    return [...saved, ...drafted];
  };
  // Late display responses mask with the newest secrets, not the ones known
  // when the request started: a mapping made while the request was pending
  // must not leak through its resolution. Application still uses the
  // request-time snapshot; only the review projection refreshes.
  const effectiveRef = useRef<EffectiveSchema | null>(null);
  effectiveRef.current = effective;
  const draftSecretsRef = useRef<number[]>([]);
  draftSecretsRef.current = draftSecretIndices;
  const liveEntrySecrets = () => {
    const view = effectiveRef.current;
    return view ? entrySecretsFor(view, draftSecretsRef.current) : [];
  };
  // The layout reports draft indices from a passive effect; a display
  // response resolving between that commit and this parent's re-render must
  // already see them, so the ref updates synchronously here as well.
  // Stable across renders so the layout only reports changed drafts.
  const reportDraftSecrets = useCallback((indices: number[]) => {
    draftSecretsRef.current = indices;
    setDraftSecretIndices(indices);
  }, []);
  const values = cfg.provider_options?.[provider] ?? {};
  // An external engine's options come from the runtime's manifest, so there is
  // nothing to validate (or preview) until a runtime is chosen above.
  const runtimeNeeded = (api.isExternalProvider(provider) || provider === 'llama.cpp') && !selectedRuntime;
  const schemaError = catalogError || checkedSchema.error || '';
  const loadingSchema = loadingCatalog || checkedSchema.pending;
  useEffect(() => {
    let active = true; setValidating(true); setError('');
    if (runtimeNeeded) { setIssues([]); setValidating(false); return; }
    const timer = setTimeout(() => {
      void api.providerOptionIssues(cfg).then(result => { if (active) { setIssues(result); setValidating(false); } })
        .catch(cause => { if (active) { setError(errorMessage(cause)); setValidating(false); } });
    }, 150);
    return () => { active = false; clearTimeout(timer); };
    // Saved confirmations change what the same values mean; revalidate.
  }, [cfg, runtimeNeeded, effectiveRevision, effective]);
  useEffect(() => {
    let active = true; setSchema([]); setRuntimeFlags(undefined); setLoadingCatalog(true); setSchemaKnown(false); setCatalogError(''); setImportReview('');
    setDefaultsRestored(false);
    importRequest.current += 1; previewRequest.current += 1; syntaxRequest.current += 1; setSyntaxBusy(false);
    void Promise.all([
      api.providerCatalog(),
      // External schemas have their own verified runtime identity. Inventory
      // checks for unrelated installations must not delay these option fields.
      external ? Promise.resolve<api.RuntimeInstance[]>([]) : api.providerRuntimes(),
      provider !== 'llama.cpp' && cfgRef.current.active_runtime ? api.providerRuntimeOptions(provider, cfgRef.current.active_runtime) : Promise.resolve(undefined),
    ]).then(([catalog, runtimes, runtimeOptions]) => {
      if (active) {
        setSchema(runtimeOptions ?? catalog.find(item => item.id === provider)?.options ?? []);
        setRuntimeFlags(runtimes.find(item => item.provider === provider && item.id === selectedRuntime)?.server_flags);
        setSchemaKnown(true);
        setLoadingCatalog(false);
      }
    }).catch(cause => { if (active) { setCatalogError(errorMessage(cause)); setLoadingCatalog(false); } });
    return () => { active = false; };
  }, [provider, external, cfg.active_runtime, cfg.active_backend, cfg.active_build, selectedRuntime, usesEffective, effectiveRevision]);
  // Until the schema answers, absence from this list is not evidence that a
  // saved option is unsupported. Do not offer destructive resets while probing.
  // Rebuild for each render so in-place schema updates remain visible.
  const knownKeys = new Set((effective ? effective.schema.options : schema).map(option => option.key));
  const unknown = schemaKnown && (!usesEffective || effective) ? Object.keys(values).filter(key => !knownKeys.has(key) && !['extra_args', 'lora_adapters', 'request_lora', 'draft_model', ORDER_KEY].includes(key)
    && !(key === 'trust_remote_code' && values[key] === false)) : [];
  const supports = (...flags: string[]) => !runtimeFlags || flags.every(flag => runtimeFlags.includes(flag));
  const showLora = provider !== 'llama.cpp' && !api.isExternalProvider(provider) && (supports(...(provider === 'vllm' ? ['--enable-lora', '--lora-modules'] : ['--adapter-path'])) || values.lora_adapters !== undefined);
  const bindingKey = provider === 'vllm' ? 'request_lora' : 'draft_model';
  const showBinding = provider !== 'llama.cpp' && !api.isExternalProvider(provider) && ((provider === 'vllm' ? supports('--enable-lora', '--lora-modules') : supports('--draft-model')) || values[bindingKey] !== undefined);
  const unknownCount = unknown.length;
  const checking = validating || loadingSchema;
  useEffect(() => {
    onChecking?.(checking);
    // Callers without a separate pending state retain their existing save gate.
    onInvalid('provider-options', (!onChecking && checking) || issues.length > 0 || unknownCount > 0 || !!error || !!schemaError);
    return () => { onChecking?.(false); onInvalid('provider-options', false); };
  }, [unknownCount, issues, checking, error, schemaError, onInvalid, onChecking]);
  const update = (key: string, value: unknown) => {
    setDefaultsRestored(false);
    const next = { ...values }; if (value === undefined) delete next[key]; else next[key] = value;
    onChange({ provider_options: { ...cfg.provider_options, [provider]: next } });
  };
  const groups: Record<string, readonly string[]> = { runtime: ['parallel', 'multimodal'], tuning: ['model', 'context', 'memory'], sampling: ['sampling'], reasoning: ['reasoning'], adapters: ['lora', 'speculative', 'adapters'] };
  const inGroupSection = (group: string) => !section || (section === 'advanced'
    ? !Object.values(groups).flat().includes(group) : groups[section]?.includes(group) ?? false);
  const inSection = (option: api.ProviderOption) => inGroupSection(option.group);
  const visible = usesEffective ? [] : schema.filter(option => inSection(option) && (option.target === 'request' || !option.flag || !runtimeFlags || runtimeFlags.includes(option.flag) || values[option.key] !== undefined));
  const schemaFilter = (option: OptionSchemaDefinition) => (!collapseTools || !option.managed || option.managed === 'discovery') && inGroupSection(option.group)
    && (option.target === 'request' || !runtimeFlags || !effective?.compat_keys.includes(option.key)
      || option.spellings.some(spelling => runtimeFlags.includes(spelling.flag)) || values[option.key] !== undefined);
  const hasSchemaOptions = effective ? effective.schema.options.some(schemaFilter) : visible.length > 0;
  const keptSecretsNotice = (keys: string[]) => keys.length ? `${commandToolsCopy[locale].secretsKept} ${keys.join(', ')}` : '';
  const importCommand = () => {
    if (!importSyntax) return;
    const source = cfg;
    const request = ++importRequest.current;
    const current = () => cfgRef.current === source && importRequest.current === request;
    setImportReview('');
    if (effective) {
      // Registered engines import through their effective schema; managed and
      // unrecognized words are reported, never applied.
      void api.runtimeHelpImport(effective.schema, effective.scope, paste, importSyntax, effective.entry).then(result => {
        if (!current()) return;
        let next: Record<string, unknown>;
        // A pasted copy of a masked preview must not overwrite saved secrets.
        const { plan: unmasked, kept } = withoutSecretPlaceholders(result.plan);
        try {
          const plan = benchmark ? unmasked.filter(item => effective.schema.options.find(option => option.key === item.key)?.target !== 'request') : unmasked;
          next = applyPlan(effective.schema, values, { plan });
        } catch (cause) { setError(cause instanceof ImportedIntegerPrecisionError ? runtimeOptionsCopy[locale].importIntegerPrecision : cause instanceof JsonOptionNumberError ? runtimeOptionsCopy[locale].jsonNumberRange : errorMessage(cause)); return; }
        const review = maskImportReview(result, effective.schema, values, liveEntrySecrets(), effective.entry);
        setError(''); setImportReview([[...review.managed, ...review.unrecognized].join(' '), keptSecretsNotice(kept)].filter(Boolean).join(' · '));
        onChange({ provider_options: { ...cfg.provider_options, [provider]: next } });
      }).catch(cause => { if (current()) setError(errorMessage(cause)); });
      return;
    }
    void api.providerImportCommand(provider, paste, importSyntax).then(result => {
      if (!current()) return;
      if (result.issues.length) { setError(result.issues.map(issue => issue.message).join('\n')); return; }
      for (const option of schema) {
        if (option.kind.type === 'json') assertJsonOptionNumbers(result.options[option.key]);
      }
      const imported = { ...result.options };
      // A pasted copy of a masked preview keeps the saved secret instead.
      const kept = Object.keys(imported).filter(key => {
        const value = imported[key];
        return isSecretPlaceholder(value) || (Array.isArray(value) && value.some(isSecretPlaceholder));
      });
      for (const key of kept) {
        if (values[key] === undefined) delete imported[key];
        else imported[key] = values[key];
      }
      setImportReview(keptSecretsNotice(kept));
      if (benchmark) {
        for (const option of schema) {
          if (option.target !== 'request') continue;
          if (values[option.key] === undefined) delete imported[option.key];
          else imported[option.key] = values[option.key];
        }
      }
      setError(''); onChange({ ...(result.model ? { active_model: result.model } : {}), provider_options: { ...cfg.provider_options, [provider]: imported } });
    }).catch(cause => { if (current()) setError(cause instanceof JsonOptionNumberError ? runtimeOptionsCopy[locale].jsonNumberRange : errorMessage(cause)); });
  };
  // Confirmations are runtime metadata pinned to the accepted help, saved
  // immediately and apart from the profile's values.
  const saveSyntax = (save: () => Promise<EffectiveSchema>) => {
    const request = ++syntaxRequest.current;
    setSyntaxBusy(true);
    void save().then(() => {
      if (syntaxRequest.current !== request) return;
      setError(''); setEffectiveRevision(current => current + 1); checkedSchema.retry();
    }).catch(cause => { if (syntaxRequest.current === request) setError(errorMessage(cause)); })
      .finally(() => { if (syntaxRequest.current === request) setSyntaxBusy(false); });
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
  const managedOptions = collapseTools ? effective?.schema.options.filter(option => option.managed && option.managed !== 'discovery') ?? [] : [];
  const toolsCopy = commandToolsCopy[locale];
  const syntaxOptions = [{ value: 'powershell' as const, label: commandImportCopy[locale].powershell },
    { value: 'windows' as const, label: commandImportCopy[locale].windows }, { value: 'posix' as const, label: commandImportCopy[locale].posix }];
  const commandTools = <div className="model-settings-command-tools">
    {editor === 'schema' && <div className="model-settings-command-import">
      <label className="model-settings-command-field">
        <span className="model-settings-command-title">{copy.import}</span>
        <textarea className="app-textarea font-mono" rows={3} disabled={disabled} value={paste}
          placeholder={toolsCopy.placeholder} aria-describedby={importHintId} autoCorrect="off" autoCapitalize="off" spellCheck={false}
          onChange={event => {
            importRequest.current += 1;
            const text = event.target.value;
            setPaste(text);
            if (!text.trim()) {
              syntaxChosen.current = false;
              setDetectedSyntax(null);
            }
            // Line continuations prove the syntax unless the user picked one.
            const detected = syntaxChosen.current ? null : detectCommandSyntax(text);
            if (detected && detected !== importSyntax) { setImportSyntax(detected); setDetectedSyntax(detected); }
          }} />
      </label>
      <p id={importHintId} className="app-section-hint">{effective ? toolsCopy.importHint : toolsCopy.importHintBuiltin}</p>
      <div className="model-settings-command-bar">
        <label className="model-settings-command-select">
          <span>{commandImportCopy[locale].syntax}</span>
          <CustomSelect<api.CommandSyntax | ''> size="sm" ariaLabel={commandImportCopy[locale].syntax}
            value={importSyntax} disabled={disabled}
            options={[{ value: '', label: commandImportCopy[locale].choose }, ...syntaxOptions]}
            onChange={value => { importRequest.current += 1; syntaxChosen.current = true; setImportSyntax(value); setDetectedSyntax(null); }} />
        </label>
        <button type="button" className="app-button app-button--secondary app-button--sm" disabled={disabled || !paste.trim() || !importSyntax} onClick={importCommand}>{copy.import}</button>
      </div>
      {detectedSyntax && detectedSyntax === importSyntax && <p role="status" className="app-section-hint">{toolsCopy.syntaxDetected} {commandImportCopy[locale][detectedSyntax]}</p>}
    </div>}
    <div className="model-settings-command-preview-section">
      <div className="app-page-actions model-settings-command-preview-trigger">
        <button type="button" className="app-button app-button--secondary app-button--sm" disabled={disabled || runtimeNeeded} onClick={() => {
          const source = cfg;
          const request = ++previewRequest.current;
          const current = () => cfgRef.current === source && previewRequest.current === request;
          void api.providerCommandPreview(source).then(result => {
            if (!current()) return;
            setPreviewError('');
            const mask = (argv: string[]) => effective ? maskPreview(argv, effective.schema, values, liveEntrySecrets()) : argv;
            setPreview({
              argv: mask(result.argv),
              engineArgv: result.engine_argv && mask(result.engine_argv),
              blocked: result.launch_blocked,
            });
          }).catch(cause => { if (current()) { setPreview(null); setPreviewError(errorMessage(cause)); } });
        }}>{copy.preview}</button>
      </div>
      {preview && (
        <CommandLineViewer
          argv={preview.argv}
          engineArgv={preview.engineArgv}
          blocked={preview.blocked}
          labels={toolsCopy}
          commandKind={commandKind}
          onCommandKindChange={setCommandKind}
          syntax={copySyntax}
          onSyntaxChange={setCopySyntax}
          multiline={multiline}
          onMultilineChange={setMultiline}
        />
      )}
      {previewError && <FeedbackBanner tone="error">{previewError}</FeedbackBanner>}
    </div>
  </div>;
  return <div className="model-settings-fields">
    {!collapseTools && editor === 'schema' && <h3>{copy.options}</h3>}
    {external && !hideDefaultsReset && <div>
      <button type="button" className="app-button app-button--secondary" disabled={disabled || checking || !effective || ['stale', 'unchecked'].includes(effective.help_state)} onClick={() => {
        if (!effective) return;
        try {
          const next = clearRuntimeOptionOverrides(effective.schema, values, effective.scope, benchmark ? option => option.target === 'request' : undefined);
          onChange({ provider_options: { ...cfg.provider_options, [provider]: next } });
          setDefaultsRevision(value => value + 1); setDefaultsRestored(true); setError('');
        } catch { setError(defaultsCopy.order); }
      }}>{defaultsCopy.reset}</button>
      <p className="app-section-hint">{defaultsCopy.hint}</p>
      {defaultsRestored && <p role="status">{defaultsCopy.done}</p>}
    </div>}
    {loadingSchema && <p role="status">{copy.loading}</p>}
    {runtimeNeeded && <p className="app-section-hint">{copy.choose}</p>}
    {/* Collapsed tools hide everything else; pasting and copying a command stay in view. */}
    {collapseTools && advanced && commandTools}
    {issues.map((issue, index) => <div key={`${issue.key}:${index}`} id={`${issueId}-${index}`}><FeedbackBanner tone="error">{issue.message}</FeedbackBanner></div>)}
    {unknown.map(key => <FeedbackBanner key={key} tone="error">{key} <button type="button" disabled={disabled} className="app-button app-button--secondary" onClick={() => update(key, undefined)}>{copy.reset}</button></FeedbackBanner>)}
    {formEffective && (editor === 'schema' || formEffective.schema.options.length > 0) && <div hidden={!effective} inert={!effective}>
      <RuntimeOptionSchemaForm key={defaultsRevision} compact showAll={external} showNoMatch={hasSchemaOptions} schema={formEffective.schema} values={values} scope={formEffective.scope} disabled={disabled || !effective}
        onChange={next => { setDefaultsRestored(false); onChange({ provider_options: { ...cfg.provider_options, [provider]: next } }); }}
        filter={schemaFilter}
        readOnlyForOption={benchmark ? option => option.target === 'request' : undefined}
        inheritLabel={option => automaticProviderTelemetry(provider, option.key, runtimeFlags, values) ? providerTelemetryCopy[locale].automatic : undefined}
        hint={option => benchmark && option.target === 'request' ? modelSettingsCopy[locale].benchmarkRequest
          : automaticProviderTelemetry(provider, option.key, runtimeFlags, values) ? providerTelemetryCopy[locale].hint : undefined}
        onInvalid={onInvalid} validationDescriptions={issueDescriptions}
        confirmSyntaxFor={option => formEffective.help_keys.includes(option.key)}
        onConfirmSyntax={confirmable ? (option, syntax) => confirmSyntax(option.key, syntax) : undefined} />
    </div>}
    {visible.length > 0 && <div className="schema-option-grid">{visible.map(option => <OptionField key={`${provider}:${option.key}`} option={option} value={values[option.key]} disabled={disabled} readOnly={benchmark && option.target === 'request'} automaticTelemetry={automaticProviderTelemetry(provider, option.key, runtimeFlags, values)} onChange={value => update(option.key, value)} onInvalid={onInvalid} />)}</div>}
    {adapters && (showLora || showBinding) && <h3>{copy.adapters}</h3>}
    {adapters && showLora && <OptionField option={{ key: 'lora_adapters', target: 'launch', group: 'adapters', kind: { type: 'json' } }} value={values.lora_adapters} disabled={disabled} onChange={value => update('lora_adapters', value)} onInvalid={onInvalid} />}
    {adapters && showBinding && <OptionField option={{ key: bindingKey, target: provider === 'vllm' ? 'request' : 'launch', group: 'adapters', kind: { type: 'text' } }} value={values[bindingKey]} disabled={disabled} onChange={value => update(bindingKey, value)} onInvalid={onInvalid} />}
    {advanced && external && effective && effective.supports_launch_args !== false && <div>
      <p id={rawArgumentsHintId} className="app-section-hint">{rawArgumentsCopy[locale].hint}</p>
      <RuntimeArgumentList label={rawArgumentsCopy[locale].title} descriptionId={rawArgumentsHintId}
        tokens={Array.isArray(values.extra_args) ? values.extra_args.filter((value): value is string => typeof value === 'string') : []}
        disabled={disabled} onChange={tokens => update('extra_args', tokens.length ? tokens : undefined)} />
    </div>}
    {advanced && <OptionTools collapsed={collapseTools} label={modelSettingsCopy[locale].optionTools}>
    {managedOptions.length > 0 && <section aria-label={modelSettingsCopy[locale].managedArguments}>
      <h4>{modelSettingsCopy[locale].managedArguments}</h4>
      {managedOptions.map(option => <SchemaOptionField key={option.key} option={option} stored={values[option.key]} disabled onStore={value => update(option.key, value)} />)}
    </section>}
    {provider !== 'llama.cpp' && !api.isExternalProvider(provider) && <OptionField option={{ key: 'extra_args', target: 'launch', group: 'advanced', kind: { type: 'json' } }} value={values.extra_args} disabled={disabled} onChange={value => update('extra_args', value)} onInvalid={onInvalid} />}
    {!collapseTools && commandTools}
    {effective && <OccurrenceOrder values={values} disabled={disabled}
      onChange={next => onChange({ provider_options: { ...cfg.provider_options, [provider]: next } })} />}
    {effective && <ConfirmedSyntaxReview effective={effective} disabled={disabled || syntaxBusy}
      onSave={options => { const fingerprint = effective.accepted_fingerprint; if (fingerprint) saveSyntax(() => api.runtimeHelpConfirmSyntax(cfg, fingerprint, options)); }}
      onDiscard={() => saveSyntax(() => api.runtimeHelpClearConfirmedSyntax(cfg))} />}
    {effective && <PositionalLayout effective={effective} disabled={disabled || syntaxBusy}
      onSave={options => { const fingerprint = effective.accepted_fingerprint; if (fingerprint) saveSyntax(() => api.runtimeHelpConfirmSyntax(cfg, fingerprint, options)); }}
      onDraftSecrets={reportDraftSecrets} />}
    {effective && <RuntimeFactDifferences conflicts={effective.conflicts} metadata={effective.metadata} schema={effective.schema} />}
    {effective && <RuntimeHelpReview key={`${provider}:${selectedRuntime}`} cfg={cfg} effective={effective} disabled={disabled} draftPrefixSecrets={draftSecretIndices} onAccepted={() => { setEffectiveRevision(current => current + 1); checkedSchema.retry(); }} />}
    </OptionTools>}
    {!validating && !loadingSchema && !error && !schemaError && !runtimeNeeded && !advanced && !hasSchemaOptions && !(adapters && (showLora || showBinding)) && <p className="app-section-hint">{copy.noOptions}</p>}
    {schemaError && <FeedbackBanner tone="error" action={{ label: profileSchemaCopy[locale].retry, disabled: disabled || loadingSchema, onClick: () => {
      if (disabled || loadingSchema) return;
      setEffectiveRevision(value => value + 1); checkedSchema.retry();
    } }}>{schemaError}</FeedbackBanner>}
    {error && <FeedbackBanner tone="error">{error}</FeedbackBanner>}
    {importReview && <FeedbackBanner tone="warning">{importReview}</FeedbackBanner>}
  </div>;
}

function OptionTools({ collapsed, label, children }: { collapsed: boolean; label: string; children: ReactNode }) {
  return collapsed
    ? <details className="model-settings-tools"><summary>{label}</summary><div className="model-settings-fields">{children}</div></details>
    : <>{children}</>;
}

function OptionField({ option, value, disabled, readOnly = false, automaticTelemetry = false, onChange, onInvalid }: { option: api.ProviderOption; value: unknown; disabled: boolean; readOnly?: boolean; automaticTelemetry?: boolean; onChange: (value: unknown) => void; onInvalid: (key: string, invalid: boolean) => void }) {
  const { locale } = useI18n(); const copy = providerCopy[locale];
  let text: string | undefined = '';
  if (value !== undefined) {
    if (option.kind.type === 'json' || typeof value === 'object') text = JSON.stringify(value, null, 2);
    else switch (typeof value) {
      case 'string':
      case 'number':
      case 'bigint':
      case 'boolean':
      case 'symbol':
      case 'function': text = String(value);
    }
  }
  const [draft, setDraft] = useState(text);
  const [invalid, setInvalid] = useState(false);
  const [jsonNumberError, setJsonNumberError] = useState(false);
  const saved = useRef({ text, key: option.key });
  const invalidRef = useRef(false);
  const errorId = useId();
  const controlId = useId();
  const selection = ['flag', 'toggle', 'choice'].includes(option.kind.type);
  useEffect(() => {
    // The initial state already contains the saved value. A late first effect
    // or a new validation listener must not replace an edit made meanwhile.
    if (saved.current.text !== text || saved.current.key !== option.key) {
      saved.current = { text, key: option.key };
      setDraft(text); setInvalid(false); setJsonNumberError(false); invalidRef.current = false;
    }
    onInvalid(`provider:${option.key}`, invalidRef.current);
    return () => onInvalid(`provider:${option.key}`, false);
  }, [text, option.key, onInvalid]);
  const edit = (text: string) => {
    setDraft(text);
    setJsonNumberError(false);
    if (!text.trim()) { invalidRef.current = false; setInvalid(false); onInvalid(`provider:${option.key}`, false); onChange(undefined); return; }
    try {
      let parsed: unknown = text;
      if (option.kind.type === 'json') parsed = parseJsonOption(text);
      if (['integer', 'number'].includes(option.kind.type)) {
        parsed = Number(text);
        if (typeof parsed !== 'number' || !inNumericRange(parsed, option.kind) || option.kind.type === 'integer' && !Number.isSafeInteger(parsed) || option.kind.choices?.length && !option.kind.choices.includes(parsed)) throw new Error('range');
      }
      invalidRef.current = false; setInvalid(false); onInvalid(`provider:${option.key}`, false); onChange(parsed);
    } catch (cause) { invalidRef.current = true; setInvalid(true); setJsonNumberError(cause instanceof JsonOptionNumberError); onInvalid(`provider:${option.key}`, true); }
  };
  const label = <code className="schema-option__name">{option.flag ?? option.key}</code>;
  return <div className={`model-settings-provider-option schema-option${option.kind.type === 'json' || option.kind.type === 'path' ? ' schema-option-grid__wide' : ''}`}>
    {selection ? <span>{label}</span> : <label htmlFor={controlId}>{label}</label>}
    <p className="schema-option__facts">{option.target === 'request' ? `${copy.request} · ` : ''}{copy.inherit}: {option.runtime_default ?? copy.modelDefault}</p>
    {option.help && <p className="app-section-hint">{option.help}</p>}
    {automaticTelemetry && <small>{providerTelemetryCopy[locale].hint}</small>}
    {readOnly && <small>{modelSettingsCopy[locale].benchmarkRequest}</small>}
    {readOnly && value !== undefined && <button type="button" className="app-button app-button--secondary" disabled={disabled} onClick={() => onChange(undefined)}>{runtimeOptionsCopy[locale].useDefault}</button>}
    {selection ? <CustomSelect ariaLabel={option.flag ?? option.key} disabled={disabled || readOnly} value={text} onChange={value => onChange(value === '' ? undefined : ['flag', 'toggle'].includes(option.kind.type) ? value === 'true' : value)}
      options={[{ value: '', label: automaticTelemetry ? providerTelemetryCopy[locale].automatic : copy.inherit }, ...(option.kind.choices ?? ['true', 'false']).map(value => ({ value: String(value), label: String(value) }))]} /> : option.kind.type === 'json' ? <textarea id={controlId} className="app-textarea" disabled={disabled || readOnly} value={draft} aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined} onChange={event => edit(event.target.value)} />
      : <input id={controlId} className="app-input" disabled={disabled || readOnly} value={draft} aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined} inputMode={['integer', 'number'].includes(option.kind.type) ? 'decimal' : 'text'} onChange={event => edit(event.target.value)} />}
    {invalid && <span id={errorId} role="alert" className="text-error">{jsonNumberError ? runtimeOptionsCopy[locale].jsonNumberRange : copy.invalid}</span>}
  </div>;
}
