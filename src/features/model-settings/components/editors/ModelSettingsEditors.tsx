import { useState } from 'react';
import * as api from '@/shared/api';
import { formatModelLabel, modelDisplayName, normalizeDisplayPath, normalizeDisplayText, restoreDisplayPath } from '@/shared/lib/displayPaths';
import { gpuDeviceLabel } from '@/shared/runtime/sessionUtils';
import { CustomSelect } from '@/shared/components/controls/CustomSelect';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import ModelBadges from '@/shared/components/model/ModelBadges';
import ModelIcon from '@/shared/components/model/ModelIcon';
import Switch from '@/shared/components/controls/Switch';
import { TuningOptionLabel, TuningOptionsContext } from '@/features/tuning/components/fields/TuningOptionMetadata';
import { matchesOptionFilter, OptionFilterContext } from '@/features/tuning/components/OptionFilterContext';
import { serverTextSearchText, tuningSectionMatches } from '@/features/tuning/lib/tuningFields';
import { controlChoiceCopy } from '@/shared/i18n/copy/controlChoiceCopy';
import { optionRelevanceCopy } from '@/shared/i18n/copy/optionRelevanceCopy';
import { draftModelRelevant } from '@/features/tuning/lib/tuningRelevance';
import DraftAdvancedEditor from './DraftAdvancedEditor';
import DraftGpuEditor from './DraftGpuEditor';
import DraftTuningEditor from './DraftTuningEditor';
import '../model-settings.css';
import { ProviderOptions } from '../provider/ProviderControls';
import SettingsPasteBox from '../SettingsPasteBox';
import type { ModelSettingsDialogController } from '../../hooks/useModelSettingsDialogController';

export default function ModelSettingsEditors({ controller }: { controller: ModelSettingsDialogController }) {
  const { t, locale, onManageRuntimes, copy, help, profileCopy, id, cfg, provider, llama, external, latest, initialFocusSection, setError, setProviderOptionsPending, editorRevision, resourceError, setResourceRevision, runtime, catalog, disabled, benchmark, profiles, manageRuntimes, setFieldInvalid, change, device, editorKey } = controller;
  const [optionQuery, setOptionQuery] = useState('');
  const [moreSamplingOpen, setMoreSamplingOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(() => initialFocusSection === 'advanced');
  const [advancedVisited, setAdvancedVisited] = useState(() => initialFocusSection === 'advanced');
  if (advancedOpen && !advancedVisited) setAdvancedVisited(true);
  const normalizedQuery = optionQuery.trim();
  const hasQuery = Boolean(normalizedQuery);
  const choice = controlChoiceCopy[locale];

  const draftRelevant = draftModelRelevant(cfg);
  const draftModelInactiveReason = draftRelevant ? undefined : optionRelevanceCopy[locale].specDraftModelInactive;

  const sidecar = (key: 'mmproj' | 'spec_draft_model', label: string, vision: boolean, inactiveReason?: string) => {
    const search = serverTextSearchText(t, key, [label, vision ? help.projector : help.draftModel]);
    return (
      <TuningOptionsContext.Provider value={runtime}>
        <div className="tuning-default-field" data-default-field={key} hidden={!matchesOptionFilter(normalizedQuery, search) || undefined}>
          <div className="tuning-default-field__content">
            <div className="tuning-option-row">
              <div className="tuning-option-row__meta">
                <div className="tuning-option-row__header">
                  <span id={`${id}-${key}-label`} className="tuning-option-row__label">
                    <TuningOptionLabel fieldKey={key} label={label} />
                  </span>
                </div>
                <span id={`${id}-${key}-help`} className="tuning-option-row__hint">{vision ? help.projector : help.draftModel}</span>
              </div>
              <div className="tuning-option-row__control">
                <CustomSelect
                  ariaLabelledBy={`${id}-${key}-label`}
                  ariaDescribedBy={`${id}-${key}-help`}
                  value={cfg[key]}
                  disabled={disabled}
                  onInputChange={value => change({ [key]: restoreDisplayPath(cfg[key], value) })}
                  options={[
                    { value: '', label: copy.none },
                    ...catalog.models
                      .filter(model => model.is_vision === vision && (model.artifact ? model.artifact.format === 'gguf' : /\.(gguf|mmproj)$/i.test(model.path)))
                      .map(model => ({ value: model.path, label: formatModelLabel(model.name), description: normalizeDisplayPath(model.path), icon: <ModelIcon model={model.name} />, disabled: !!model.shards?.missing.length })),
                    ...(cfg[key] && !catalog.models.some(model => model.path === cfg[key])
                      ? [{ value: cfg[key], label: modelDisplayName(cfg[key]), description: normalizeDisplayPath(cfg[key]), icon: <ModelIcon model={cfg[key]} /> }]
                      : []),
                  ]}
                  onChange={value => change({ [key]: value })}
                  placeholder={copy.path}
                  className="w-full"
                />
              </div>
            </div>
          </div>
          {inactiveReason && <p className="tuning-option-inactive-note" data-inactive-note={key}>{inactiveReason}</p>}
        </div>
      </TuningOptionsContext.Provider>
    );
  };

  if (external) {
    return (
      <div className="model-settings-fields">
        {!benchmark && (
          <section className="model-settings-section" data-settings-section="prompt">
            <h4>{copy.promptSection}</h4>
            <div className="model-settings-prompt">
              <label htmlFor={`${id}-system-prompt`}>{profileCopy.prompt}</label>
              <textarea id={`${id}-system-prompt`} className="app-textarea" value={profiles.systemPrompt} disabled={disabled} rows={3} onChange={event => profiles.setSystemPrompt(event.target.value)} />
              <small className="app-section-hint">{copy.promptScope}</small>
            </div>
          </section>
        )}
        <section className="model-settings-section" data-settings-section="options">
          <h4>{copy.options}</h4>
          <p className="app-section-hint">{copy.externalOptions}</p>
          <ProviderOptions benchmark={benchmark} collapseTools hideDefaultsReset key={`${provider}:${editorRevision}`} cfg={cfg} disabled={disabled} onChange={change} onInvalid={setFieldInvalid} onChecking={setProviderOptionsPending} />
        </section>
      </div>
    );
  }

  if (!llama) {
    return (
      <div className="model-settings-fields">
        {!benchmark && (
          <section className="model-settings-section" data-settings-section="prompt">
            <h4>{copy.sampling}</h4>
            <div className="model-settings-prompt">
              <label htmlFor={`${id}-system-prompt`}>{profileCopy.prompt}</label>
              <textarea id={`${id}-system-prompt`} className="app-textarea" value={profiles.systemPrompt} disabled={disabled} rows={3} onChange={event => profiles.setSystemPrompt(event.target.value)} />
              <small className="app-section-hint">{profileCopy.promptHint}</small>
            </div>
          </section>
        )}
        <ProviderOptions benchmark={benchmark} key={`${provider}:${editorRevision}`} cfg={cfg} disabled={disabled} onChange={change} onInvalid={setFieldInvalid} onChecking={setProviderOptionsPending} />
      </div>
    );
  }

  const promptMatch = !benchmark && matchesOptionFilter(normalizedQuery, profileCopy.prompt, profileCopy.promptHint, 'system_prompt');
  const projectorMatch = matchesOptionFilter(normalizedQuery, serverTextSearchText(t, 'mmproj', [copy.projector, help.projector]));
  const loraMatch = matchesOptionFilter(normalizedQuery, 'lora', help.loraPath, help.loraEnabled, help.loraScale, copy.addLora);
  const adaptersExtraMatch = projectorMatch || loraMatch;

  const gpuDevices = (device?.profile.gpus ?? []).filter((item): item is typeof item & { stable_id: string } => !!item.stable_id);
  const runtimeMatch = matchesOptionFilter(
    normalizedQuery,
    copy.gpu,
    'device --device',
    help.gpuDevices,
    ...gpuDevices.map((item, index) => gpuDeviceLabel(item, index)),
    'main_gpu --main-gpu',
    t('ui.gpuMain'),
    help.gpuMain,
    choice.draftMode,
    choice.deviceList,
    choice.deviceManual,
    'spec_draft_device --spec-draft-device',
    t('ui.gpuDraft'),
    choice.draftDevice,
    choice.draftDeviceHint,
    help.gpuDraft,
    'split_mode --split-mode',
    t('ui.gpuSplitMode'),
    help.gpuSplitMode,
    'tensor_split --tensor-split',
    copy.tensorSplit,
    help.gpuTensorSplit,
  );
  const tuningMatches = tuningSectionMatches(normalizedQuery, t, locale, benchmark);
  const advancedMatch = advancedOpen || !hasQuery || matchesOptionFilter(
    normalizedQuery,
    copy.advanced,
    copy.advancedSummary,
    copy.pasteLabel,
    copy.rawArgs,
    copy.rawChat,
    copy.options,
  );
  const hasAnyMatch = runtimeMatch
    || tuningMatches.tuning
    || tuningMatches.sampling
    || promptMatch
    || tuningMatches.reasoning
    || tuningMatches.speculative
    || adaptersExtraMatch
    || advancedMatch;

  const systemPromptSlot = !benchmark ? (
    <div className="model-settings-prompt" hidden={!promptMatch || undefined}>
      <label htmlFor={`${id}-system-prompt`}>{profileCopy.prompt}</label>
      <textarea id={`${id}-system-prompt`} className="app-textarea" value={profiles.systemPrompt} disabled={disabled} rows={2} onChange={event => profiles.setSystemPrompt(event.target.value)} />
      <small className="app-section-hint" hidden={hasQuery || undefined}>{profileCopy.promptHint}</small>
    </div>
  ) : null;

  const draftModelSlot = sidecar('spec_draft_model', copy.draftModel, false, draftModelInactiveReason);

  const adaptersSlot = (
    <div className="model-settings-fields">
      <div className="model-settings-option-list" hidden={!projectorMatch || undefined}>
        {sidecar('mmproj', copy.projector, true)}
      </div>
      <div className="model-settings-lora-block" hidden={!loraMatch || undefined}>
        <div className="model-settings-section-heading">
          <h5>LoRA</h5>
          <button type="button" className="app-button app-button--secondary app-button--sm" aria-describedby={`${id}-lora-help`} data-icon="add" disabled={disabled} onClick={() => void api.pickLoraAdapter().then(path => { if (path) change({ lora_adapters: [...latest.current.lora_adapters.filter(item => item.path !== path), { path, enabled: true, scale: 1 }] }); }).catch(cause => setError(String(cause)))}>{copy.addLora}</button>
        </div>
        <p id={`${id}-lora-help`} className="app-section-hint" hidden={hasQuery || undefined}>{help.loraPath}</p>
        {cfg.lora_adapters.map((adapter, index) => <div key={adapter.path} className="model-settings-lora app-card app-card--tight"><div className="model-settings-lora-info"><strong title={normalizeDisplayPath(adapter.path)}><ModelIcon model={adapter.path} /><span>{modelDisplayName(adapter.path)}</span></strong><ModelBadges mode="compact" model={adapter.path} localPath={adapter.path} /></div><span className="model-settings-lora-toggle"><label htmlFor={`${id}-lora-${index}-enabled`}>{copy.enabled}</label><Switch id={`${id}-lora-${index}-enabled`} aria-describedby={`${id}-lora-enabled-help`} checked={adapter.enabled} disabled={disabled} onChange={enabled => change({ lora_adapters: cfg.lora_adapters.map((item, i) => i === index ? { ...item, enabled } : item) })} /></span>
          <label>{copy.scale}<input className="app-input" aria-describedby={`${id}-lora-scale-help`} type="number" min="0" max="4" step="0.05" value={adapter.scale} disabled={disabled} onChange={event => { const scale = Number(event.target.value); if (Number.isFinite(scale) && scale >= 0 && scale <= 4) change({ lora_adapters: cfg.lora_adapters.map((item, i) => i === index ? { ...item, scale } : item) }); }} /></label>
          <button type="button" className="app-button app-button--ghost app-button--danger app-button--sm" data-icon="delete" disabled={disabled} onClick={() => change({ lora_adapters: cfg.lora_adapters.filter((_, i) => i !== index) })}>{copy.remove}</button></div>)}
        {cfg.lora_adapters.length > 0 && <div className="app-section-hint"><p id={`${id}-lora-enabled-help`}>{help.loraEnabled}</p><p id={`${id}-lora-scale-help`}>{help.loraScale}</p></div>}
      </div>
    </div>
  );

  return (
    <div className="model-settings-options-stack">
      <div role="search" className="model-settings-options-search">
        <input
          type="search"
          className="app-input"
          aria-label={copy.optionFilter}
          placeholder={copy.optionFilterPlaceholder}
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          value={optionQuery}
          onChange={event => setOptionQuery(event.target.value)}
        />
        {optionQuery && (
          <button type="button" className="app-button app-button--ghost app-button--sm" onClick={() => setOptionQuery('')}>
            {copy.cancel}
          </button>
        )}
      </div>
      <OptionFilterContext.Provider value={normalizedQuery}>
        <section className="model-settings-section" data-settings-section="runtime" hidden={!runtimeMatch || undefined}>
          <div className="model-settings-section-heading">
            <h4>{copy.runtime}</h4>
            {onManageRuntimes && <button type="button" className="app-button app-button--ghost app-button--sm" data-icon="settings" onClick={manageRuntimes}>{copy.manageRuntime}</button>}
          </div>
          {(resourceError || llama && runtime.error) && <FeedbackBanner tone="warning" action={{ label: copy.refresh, onClick: () => { setResourceRevision(value => value + 1); if (llama) runtime.refresh(); } }}>{normalizeDisplayText(resourceError || runtime.error || '')}</FeedbackBanner>}
          <TuningOptionsContext.Provider value={runtime}>
            <DraftGpuEditor key={editorKey} placement={cfg.gpu} device={device} disabled={disabled || runtime.loading} onChange={gpu => change({ gpu })} draftDevice={cfg.spec_draft_device} onDraftDeviceChange={spec_draft_device => change({ spec_draft_device })} draftModelRelevant={draftRelevant} onInvalid={setFieldInvalid} />
          </TuningOptionsContext.Provider>
        </section>

        <DraftTuningEditor
          key={editorKey}
          cfg={cfg}
          section="all"
          disabled={disabled}
          benchmark={benchmark}
          runtime={runtime}
          onChange={change}
          onInvalid={setFieldInvalid}
          sectionLabels={{ tuning: copy.tuning, sampling: copy.sampling, reasoning: copy.reasoning, adapters: copy.adapters }}
          systemPromptSlot={systemPromptSlot}
          adaptersSlot={adaptersSlot}
          draftModelSlot={draftModelSlot}
          extraSamplingMatch={promptMatch}
          extraAdaptersMatch={adaptersExtraMatch}
          moreSamplingOpen={moreSamplingOpen}
          onMoreSamplingOpenChange={setMoreSamplingOpen}
        />

        <details
          className="model-settings-advanced-disclosure"
          open={advancedOpen}
          hidden={!advancedMatch || undefined}
          onToggle={event => setAdvancedOpen(event.currentTarget.open)}
        >
          <summary
            onClick={event => {
              event.preventDefault();
              setAdvancedOpen(current => !current);
            }}
          >
            {copy.advancedSummary}
          </summary>
          {advancedVisited && (
            <div className="model-settings-advanced-body model-settings-fields" hidden={!advancedOpen || undefined}>
              <SettingsPasteBox cfg={cfg} options={runtime.options} disabled={disabled} benchmark={benchmark} onChange={change} />
              <DraftAdvancedEditor key={editorKey} cfg={cfg} options={runtime.options} verified={runtime.verified} disabled={disabled} benchmark={benchmark} onChange={change} onInvalid={setFieldInvalid} />
              {/* llama.cpp has its own typed settings; probing advanced options
                  must not gate saves before the advanced editor is opened. */}
              {advancedOpen && <ProviderOptions benchmark={benchmark} editor="custom" key={`${provider}:${editorRevision}`} cfg={cfg} disabled={disabled} onChange={change} onInvalid={setFieldInvalid} onChecking={setProviderOptionsPending} />}
            </div>
          )}
        </details>

        {hasQuery && !hasAnyMatch && <p className="app-section-hint" role="status">{copy.optionFilterEmpty}</p>}
      </OptionFilterContext.Provider>
    </div>
  );
}
