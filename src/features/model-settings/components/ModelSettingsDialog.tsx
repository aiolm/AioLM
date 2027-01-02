import { useState } from 'react';
import * as api from '@/shared/api';
import { executionSettings } from '@/shared/config/executionSettings';
import { type ProfileApplication } from '@/shared/config/profiles/settingsProfiles';
import { type Locale } from '@/shared/i18n/i18n';
import { profileDisplayName } from '@/shared/i18n/copy/profileNames';
import { providerCopy } from '@/shared/i18n/copy/providerCopy';
import { modelDisplayName,normalizeDisplayPath,normalizeDisplayText } from '@/shared/lib/displayPaths';
import { runSetupGapMessage } from '@/shared/runtime/runReadiness';
import ConfirmDialog from '@/shared/components/feedback/ConfirmDialog';
import { OverlayContainerContext } from '@/shared/components/controls/CustomSelect';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import ModelBadges from '@/shared/components/model/ModelBadges';
import ModelIcon from '@/shared/components/model/ModelIcon';
import ModelName from '@/shared/components/model/ModelName';
import Icon from '@/shared/components/display/Icon';
import ProgressBar from '@/shared/components/display/ProgressBar';
import RuntimeSelectionLabel from '@/shared/components/model/RuntimeSelectionLabel';
import StableLabel from '@/shared/components/display/StableLabel';
import './model-settings.css';
import { modelSettingsCopy } from '@/shared/i18n/copy/modelSettingsCopy';
import ModelSettingsEditors from './editors/ModelSettingsEditors';
import ModelSettingsModelPicker from './ModelSettingsModelPicker';
import { profileFieldLabel } from '../copy/profileControlCopy';
import { type ProfileCommitResult,type ProfileEditorResult } from '@/shared/config/profiles/profileEditor';
import { resetProfileSettings } from '@/shared/config/profiles/profileResetState';
import { describeLaunchFailure } from '../copy/profileStatusCopy';
import { ProviderRuntimeControl } from './provider/ProviderControls';
import ResourceEstimatePanel from './editors/ResourceEstimatePanel';
import SettingsChangeList,{ changeCount } from './SettingsChangeList';
import SettingsFlowNav from './SettingsFlowNav';
import SettingsProfileControl from './profiles/SettingsProfileControl';
import { useModelSettingsDialogController } from '../hooks/useModelSettingsDialogController';
import { ProfileRuntimeSchemaContext } from '../hooks/useProfileRuntimeSchema';
export interface ModelSettingsDialogProps {
  open: boolean; initialConfig: api.AppConfig; baselineConfig?: api.AppConfig; targetLabel: string;
  mode: 'default' | 'session' | 'benchmark'; initialSection?: string;
  freshSelection?: boolean;
  /** The owner closes this editor once it accepts a launch. */
  onApply: (cfg: api.AppConfig, intent: 'save' | 'start' | 'apply', profiles: ProfileEditorResult) => Promise<void>;
  /** Starts the draft as a new saved session while this target keeps running. */
  onStartNew?: (cfg: api.AppConfig, profiles: ProfileEditorResult) => Promise<void>;
  onProfileCommit: (cfg: api.AppConfig, edit: ProfileEditorResult, applyTarget: boolean, profileId?: string) => Promise<ProfileCommitResult>;
  onReloadProfile: (draft: api.AppConfig, profileId?: string) => Promise<ProfileCommitResult>;
  onClose: () => void; onManageRuntimes?: () => void;
  busy?: boolean; startPending?: boolean; liveState?: string;
  preflightState?: 'preparing' | 'saving' | 'checking' | 'loading' | 'cancelling';
  liveConfig?: api.AppConfig;
  initialApplication?: ProfileApplication; liveApplication?: ProfileApplication; sessionId?: string;
  requireModelSelection?: boolean;
  onCancelStart?: () => void;
  /** Stops this target. Offered in place of a launch while the model is up. */
  onStop?: () => void;
}
/** A target-scoped editor. No configuration or model-profile writes happen on preview. */
export function ModelSettingsDialog(props: ModelSettingsDialogProps) {
  const controller = useModelSettingsDialogController(props);
  const { open, targetLabel, onClose, onManageRuntimes, liveState, onCancelStart, onStop, preflightState, t, locale, copy, flowCopy, profileCopy, id, baseline, settings, cfg, llama, external, runtimeSchema, setProviderReady, profileBannerTarget, setProfileBannerTarget, error, applying, starting, pending, setPending, pendingCancel, cancelPending, confirmIntent, setConfirmIntent, invalid, providerOptionsPending, profileDirty, setProfileDirty, resourceError, resourceRevision, setResourceRevision, overlay, setOverlay, runtime, catalog, selectedMetadata, disabled, closingStart, benchmark, profiles, runtimeSelection, dialog, heading, body, scroller, startButton, cancelFocus, flowHeading, profilePreview, setProfilePreview, canProfile, canModel, canOptions, step, navigateStep, continueStep, manageRuntimes, running, live, serverChanged, startText, executionCopy, stateText, liveMatches, profileItems, defaultProfileId, displayId, profileInUse, saveTarget, working, pathPending, change, guarded, closeEditor, resetProfile, commitProfile, revertProfile, selectProfile, apply, requestStart, requestStartNew, runtimeKnown, runtimeMissing, runtimeSelected, chooseProvider, device, selected, compatibility, supportedInputs, compatibilityBlocked, incomplete, setupGaps, launchStage, freshSelection, onDialogKeyDown, onDialogFocus } = controller;
  const startBlocked = disabled || providerOptionsPending || invalid.size > 0 || profileDirty || pathPending || !cfg.active_model.trim() || !runtimeSelected || incomplete || compatibilityBlocked || (!llama && catalog.loading) || !runtimeKnown || runtimeMissing;
  const [optionsVisited, setOptionsVisited] = useState(() => step === 'options');
  if (step === 'options' && !optionsVisited) setOptionsVisited(true);
  const mountEditors = !llama || step === 'options' || optionsVisited;
  return <ProfileRuntimeSchemaContext.Provider value={llama ? null : runtimeSchema}><dialog ref={dialog} className="app-dialog model-settings-dialog" aria-labelledby={`${id}-title`} aria-busy={disabled || undefined}
    onKeyDown={onDialogKeyDown}
    onCancel={event => {
      if (closingStart) { onClose(); return; }
      event.preventDefault();
      if (!disabled) { if (confirmIntent) setConfirmIntent(null); else if (pending) cancelPending(); else guarded(onClose); }
    }}>
    <OverlayContainerContext.Provider value={overlay}>
      <div className="model-settings-shell">
        <header className="model-settings-header"><div className="model-settings-heading"><div className="app-eyebrow model-settings-eyebrow"><span>{targetLabel}</span>{stateText && <span className="model-settings-eyebrow-state">{stateText}</span>}</div><h2 id={`${id}-title`} ref={heading} tabIndex={-1}>{props.mode === 'session' && !live ? flowCopy.loadOnce : copy.title}</h2></div>
          <button type="button" className="app-icon-button" aria-label={copy.close} disabled={disabled && !closingStart} onClick={closeEditor}><Icon name="close" /></button>
        </header>
      <div className="model-settings-main" ref={scroller} onFocus={onDialogFocus}>
        <div inert={!!pending || !!confirmIntent || disabled}><SettingsFlowNav step={step} runtime={runtimeSelection ? <RuntimeSelectionLabel config={cfg} /> : flowCopy.choose} profile={profileDisplayName(profiles.selected, locale)} model={cfg.active_model ? modelDisplayName(cfg.active_model) : ''} canProfile={canProfile} canModel={canModel} canOptions={canOptions} disabled={disabled || profileDirty} onSelect={navigateStep} /></div>
        <div className="model-settings-layout" inert={!!pending || !!confirmIntent || disabled}>
          <div className="model-settings-content">
            <div className="model-settings-context" data-step={step} hidden={step !== 'model' && step !== 'options'}>
              {step === 'options' && <p className="model-settings-target" title={cfg.active_model ? normalizeDisplayPath(cfg.active_model) : undefined}><ModelIcon model={cfg.active_model} /><span><ModelName model={cfg.active_model} empty={copy.model} /></span></p>}
              {step === 'options' && <ModelBadges mode="detail" model={cfg.active_model} localPath={selected?.artifact && selected.artifact.format !== 'gguf' ? undefined : (cfg.active_model || undefined)} metadata={selectedMetadata} artifact={selected?.artifact} />}
              <div ref={setProfileBannerTarget} />
            </div>
            <div className="model-settings-body" ref={body} id={`${id}-panel`} role="region" aria-labelledby={`${id}-step-title`}>
            <h3 id={`${id}-step-title`} ref={flowHeading} tabIndex={-1} className="sr-only">{flowCopy[step]}</h3>
            <p className="sr-only">{flowCopy[`${step}Hint`]}</p>
              <div className="model-settings-runtime-selection" hidden={step !== 'runtime'}>
              <ProviderRuntimeControl cfg={cfg} disabled={disabled} autoSelect={!freshSelection} allowClear={false} onProvider={chooseProvider} onChange={change} onReady={setProviderReady} revision={resourceRevision} />
              {onManageRuntimes && <button type="button" className="app-button app-button--secondary" data-icon="settings" disabled={disabled} onClick={manageRuntimes}>{copy.manageRuntime}</button>}
              {runtimeSelected && runtimeKnown && runtimeMissing && <FeedbackBanner tone="warning">{copy.missingRuntime}</FeedbackBanner>}
              {(resourceError || llama && runtime.error) && <FeedbackBanner tone="warning" action={{ label: copy.refresh, onClick: () => { setResourceRevision(value => value + 1); if (llama) runtime.refresh(); } }}>{normalizeDisplayText(resourceError || runtime.error || '')}</FeedbackBanner>}
              </div>
            <div hidden={step === 'runtime'}>
            <SettingsProfileControl bannerTarget={profileBannerTarget} items={profileItems} state={working ? 'working' : 'named'} activeId={displayId} basedOnId={working ? displayId : null}
              showBanner={step !== 'runtime'} lockSelection={step === 'model' || step === 'options'} selectionOnly={step === 'profile'} benchmark={benchmark} onPreviewChange={setProfilePreview}
              defaultProfileId={defaultProfileId} onSetDefault={id => commitProfile(() => profiles.prepareSetDefault(id), true)}
              modelPath={cfg.active_model} currentSettings={settings} runtimeConfig={cfg} currentPrompt={profiles.systemPrompt} defaults={executionSettings(resetProfileSettings(cfg, false))} runtimeOptions={runtime.options} runtimeVerified={runtime.verified} gpuDevices={device?.profile.gpus} full={step === 'profile'}
              disabled={disabled} resetDisabled={!llama && (runtimeSchema.pending || !runtimeSchema.view || ['stale', 'unchecked'].includes(runtimeSchema.view.help_state))} blocked={providerOptionsPending || invalid.size > 0 || pathPending} onEditingChange={setProfileDirty}
              onApply={selectProfile}
              onSaveAs={(name, scope) => commitProfile(() => profiles.prepareSaveAs(name, scope))}
              onRename={(id, name) => commitProfile(() => profiles.prepareRename(id, name))} onDelete={id => commitProfile(() => profiles.prepareDelete(id))} onRevert={revertProfile} onReset={resetProfile}
              saveAction={step !== 'runtime' && <><span id={`${id}-save-target`} className="sr-only">{saveTarget}</span><button type="button" className="app-button app-button--secondary app-button--sm" data-icon="save" aria-describedby={`${id}-save-target`} disabled={disabled || providerOptionsPending || invalid.size > 0 || profileDirty || pathPending || profileInUse} onClick={() => setConfirmIntent('save')}><StableLabel value={applying ? copy.pending : copy.save} labels={[copy.pending, copy.save]} /></button></>}>
            <div hidden={step !== 'model' && step !== 'options'}>
              {running && !liveMatches && <p className="model-settings-profile-status">{serverChanged ? profileCopy.next : profileCopy.request}</p>}
              {benchmark && <FeedbackBanner tone="info" className="model-settings-scope">{copy.benchmarkControlled}</FeedbackBanner>}
            </div>
            <div hidden={step !== 'model'}>
              <ModelSettingsModelPicker controller={controller} />
            </div>
            <div hidden={step !== 'options'}>
              {mountEditors && <ModelSettingsEditors controller={controller} />}
            </div>
            </SettingsProfileControl>
            </div>
            </div>
          </div>
        </div>
        </div>
        <footer className="model-settings-footer">
          <div className="model-settings-footer-summary" role="region" aria-label={saveTarget} tabIndex={0}>
            {(preflightState || starting) && <div className="model-settings-launch-progress">
              <p className="app-section-hint">{launchStage}</p>
              <ProgressBar label={`${targetLabel} · ${modelDisplayName(cfg.active_model)}: ${launchStage}`} />
            </div>}
            {providerOptionsPending && <p className="app-section-hint" role="status">{copy.checkingOptions}</p>}
            <div className="model-settings-notices">{profileInUse && <FeedbackBanner tone="info">{copy.profileInUse}</FeedbackBanner>}{profileDirty && <FeedbackBanner tone="warning">{copy.profilePending}</FeedbackBanner>}{pathPending && <FeedbackBanner tone="warning">{copy.pathPending}</FeedbackBanner>}{error && <LaunchFailureNotice text={error} locale={locale} />}{invalid.size > 0 && (
              <FeedbackBanner tone="error" title={copy.invalid}>
                <ul className="model-settings-notice-list">
                  {[...invalid].map(key => {
                    const label = key === 'provider-options' ? profileFieldLabel('provider_options', locale)
                      : key === 'gpu_tensor_split' ? profileFieldLabel('tensor_split', locale)
                        : (key.startsWith('provider:') || key.startsWith('schema:'))
                          ? (runtimeSchema.view?.schema.options.find(option => option.key === key.replace(/^(?:provider|schema):/, ''))?.spellings[0]?.flag ?? key.replace(/^(?:provider|schema):/, ''))
                          : (key.startsWith('-') ? key : profileFieldLabel(key, locale));
                    return <li key={key}>{label}</li>;
                  })}
                </ul>
              </FeedbackBanner>
            )}{incomplete && <FeedbackBanner tone="error">{selected?.shards ? t('ui.modelShardsMissing', { count: selected.shards.missing.length, total: selected.shards.total }) : providerCopy[locale].files}</FeedbackBanner>}
              {compatibilityBlocked && (() => {
                const details = [...(compatibility?.reasons.map(reason => reason.detail) ?? []), ...(compatibility?.readiness.map(reason => reason.detail) ?? [])];
                return (
                  <FeedbackBanner tone="error" title={providerCopy[locale].compatibility}>
                    {details.length > 0 ? (
                      <ul className="model-settings-notice-list">
                        {details.map((detail, index) => <li key={index}>{detail}</li>)}
                      </ul>
                    ) : (compatibility?.status === 'unknown' ? copy.unverifiedModel : copy.unavailable)}
                  </FeedbackBanner>
                );
              })()}
              {(step === 'model' || step === 'options') && !benchmark && !live && setupGaps.length > 0 && <FeedbackBanner tone="warning" title={executionCopy.blockedTitle}><ul className="model-settings-blocked" aria-label={executionCopy.blockedTitle}>
                {setupGaps.map(gap => <li key={gap}><span>{runSetupGapMessage(gap, locale)}</span>
                  {gap === 'runtimeMissing' && onManageRuntimes && <button type="button" className="app-button app-button--secondary app-button--sm" data-icon="settings" onClick={manageRuntimes}>{executionCopy.manageRuntime}</button>}
                </li>)}
              </ul></FeedbackBanner>}</div>
            {(step === 'model' || step === 'options') && (!external || supportedInputs !== '—') && <div className="model-settings-footer-bar">
              {llama ? <ResourceEstimatePanel cfg={cfg} options={runtime.options} verified={runtime.verified} runtimeDevices={runtime.capabilities?.devices} open={open} invalid={invalid.size > 0 || pathPending} benchmark={benchmark} /> : <span>{providerCopy[locale].modalities}: {supportedInputs}</span>}
            </div>}
          </div>
          <div className="model-settings-actions">
            {step !== 'runtime' && <button type="button" className="app-button app-button--secondary" data-icon="back" disabled={disabled || profileDirty} onClick={() => navigateStep(step === 'profile' ? 'runtime' : step === 'model' ? 'profile' : 'model')} aria-label={step === 'profile' ? flowCopy.backRuntime : step === 'model' ? flowCopy.backProfile : flowCopy.backModel}>{flowCopy.back}</button>}
            {step === 'runtime' && !disabled && <button type="button" className="app-button app-button--secondary" onClick={closeEditor}>{copy.cancel}</button>}
            {step !== 'options' && <button type="button" className="app-button app-button--primary" disabled={disabled || profileDirty || !runtimeSelection || step === 'profile' && !!profilePreview && profilePreview !== displayId} onClick={continueStep}>{step === 'runtime' ? flowCopy.nextProfile : step === 'profile' ? flowCopy.nextModel : flowCopy.nextOptions}</button>}
            {step === 'options' && !benchmark && (live
              ? <>
                <button type="button" className="app-button app-button--danger" disabled={disabled || liveState === 'stopping' || !onStop} onClick={() => onStop?.()}><StableLabel value={liveState === 'stopping' ? t('status.working') : t('action.stop')} labels={[t('action.stop'), t('status.working')]} /></button>
                {requestStartNew && <button type="button" className="app-button app-button--primary" disabled={startBlocked} onClick={requestStartNew}>{copy.startNew}</button>}
              </>
              : <button type="button" ref={startButton} className="app-button app-button--primary" disabled={startBlocked} onClick={requestStart}>{startText}</button>)}
            {step === 'options' && benchmark && (
              <button type="button" className="app-button app-button--primary" disabled={disabled || providerOptionsPending || invalid.size > 0 || profileDirty || pathPending || !cfg.active_model.trim() || !runtimeSelected || incomplete || compatibilityBlocked} onClick={() => void apply('apply')}>{copy.applyBenchmark}</button>
            )}
            {disabled && onCancelStart && <button type="button" className="app-button app-button--secondary" data-icon="close" disabled={preflightState === 'cancelling'} onClick={event => { cancelFocus.current = document.activeElement === event.currentTarget; onCancelStart(); }}>{copy.cancel}</button>}
          </div>
        </footer>
      </div>
      <div ref={setOverlay} className="model-settings-overlays" inert={disabled || !!pending || !!confirmIntent} />
      {pending && <ConfirmDialog open={open} title={copy.discardTitle} description={copy.discardBody}
        confirmLabel={copy.discard} cancelLabel={copy.keep} busy={disabled}
        onCancel={cancelPending} onConfirm={() => { const action = pending; pendingCancel.current = null; setPending(null); action(); }} />}
      {confirmIntent && (() => {
        const savedPrompt = benchmark ? '' : profiles.savedApplication.system_prompt;
        const currentPrompt = benchmark ? '' : profiles.systemPrompt;
        return <ConfirmDialog open={open} title={(confirmIntent !== 'save' ? copy.startConfirmTitle : copy.saveConfirmTitle).replace('{name}', profileDisplayName(profiles.selected, locale))}
          description={changeCount(baseline, settings, savedPrompt, currentPrompt) === 0
            ? copy.saveConfirmUnchanged
            : <SettingsChangeList saved={baseline} current={settings} savedPrompt={savedPrompt} currentPrompt={currentPrompt}
              runtimeOptions={runtime.options} runtimeVerified={runtime.verified} runtimeConfig={cfg} />}
          scrollableDescription
          confirmLabel={confirmIntent !== 'save' ? copy.startConfirmAction : copy.saveConfirmAction} confirmIcon={confirmIntent !== 'save' ? 'play' : 'save'} cancelLabel={copy.cancel} tone="primary" busy={disabled}
          onCancel={() => setConfirmIntent(null)} onConfirm={() => { const intent = confirmIntent; setConfirmIntent(null); void apply(intent); }} />;
      })()}
    </OverlayContainerContext.Provider>
  </dialog></ProfileRuntimeSchemaContext.Provider>;
}
/** A launch failure shows a short summary first; the raw server log stays one click away. */
function LaunchFailureNotice({ text, locale }: { text: string; locale: Locale }) {
  const view = describeLaunchFailure(text, locale);
  const copy = modelSettingsCopy[locale];
  if (!view.detail) return <FeedbackBanner tone="error">{normalizeDisplayText(text)}</FeedbackBanner>;
  return <FeedbackBanner tone="error">
    {view.summary.split('\n').map((line, index) => <p key={index}>{normalizeDisplayText(line)}</p>)}
    <details><summary>{copy.failureDetails}</summary><pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words text-left text-xs">{normalizeDisplayText(view.detail)}</pre></details>
  </FeedbackBanner>;
}
export default ModelSettingsDialog;
