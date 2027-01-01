import { useContext, useEffect, useId, useRef, useState } from 'react';
import type { DeviceReport, GpuPlacement, SplitMode } from '@/shared/api/types';
import { useI18n } from '@/shared/i18n/i18n';
import { cloneGpuPlacement, emptyGpuPlacement, gpuDeviceLabel, gpuDeviceParts, missingGpuIds, resolvedGpuPlacement, toggleGpuSelection } from '@/shared/runtime/sessionUtils';
import { CustomSelect } from '@/shared/components/controls/CustomSelect';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import { normalizeDisplayText } from '@/shared/lib/displayPaths';
import { formatMebibytes } from '@/shared/lib/units';
import { modelSettingsCopy } from '@/shared/i18n/copy/modelSettingsCopy';
import { optionRelevanceCopy } from '@/shared/i18n/copy/optionRelevanceCopy';
import { modelSettingsHelp } from '../../copy/modelSettingsHelp';
import { controlChoiceCopy } from '@/shared/i18n/copy/controlChoiceCopy';
import { executionText } from '@/shared/i18n/copy/executionCopy';
import { TuningOptionLabel } from '@/features/tuning/components/fields/TuningOptionMetadata';
import { matchesOptionFilter, OptionFilterContext } from '@/features/tuning/components/OptionFilterContext';

export default function DraftGpuEditor({ placement, device, disabled, onChange, onInvalid, draftDevice = '', onDraftDeviceChange, draftModelRelevant = true }: {
  placement?: GpuPlacement; device: DeviceReport | null; disabled: boolean;
  draftDevice?: string; onDraftDeviceChange?: (value: string) => void;
  draftModelRelevant?: boolean;
  onChange: (gpu: GpuPlacement) => void; onInvalid: (key: string, invalid: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const copy = modelSettingsCopy[locale];
  const help = modelSettingsHelp[locale];
  const choice = controlChoiceCopy[locale];
  const relevanceCopy = optionRelevanceCopy[locale];
  const query = useContext(OptionFilterContext);
  const hasQuery = Boolean(query.trim());
  const id = useId();
  const savedGpu = cloneGpuPlacement(placement);
  const gpu = resolvedGpuPlacement(savedGpu);
  const devices = (device?.profile.gpus ?? []).filter((item): item is typeof item & { stable_id: string } => !!item.stable_id);
  const [weights, setWeights] = useState<string | null>(null);
  const [weightsInvalid, setWeightsInvalid] = useState(false);
  const onInvalidRef = useRef(onInvalid);
  onInvalidRef.current = onInvalid;
  useEffect(() => () => { onInvalidRef.current('gpu_tensor_split', false); }, []);
  // Keep an empty manual draft editable; merely opening the editor never rewrites saved placement.
  const [manualDraft, setManualDraft] = useState(!!draftDevice.trim());
  const manual = !!onDraftDeviceChange && (manualDraft || !!draftDevice.trim());
  const deviceOptions = devices.map((item, index) => ({ value: item.stable_id, label: gpuDeviceLabel(item, index) }));
  // Only the draft device keeps an empty choice: a draft model is optional, so
  // "none pinned" is a real state there, unlike the main GPU and the split mode.
  const options = [{ value: '', label: copy.automatic }, ...deviceOptions];
  const canClear = devices.length === 0 && (savedGpu.gpu_ids.length > 0 || savedGpu.main_gpu !== null
    || savedGpu.draft_gpu_id !== null || savedGpu.split_mode !== 'none' || savedGpu.tensor_split.length > 0);
  const patch = (value: Partial<GpuPlacement>) => onChange({ ...gpu, ...value });
  const devicesMatch = matchesOptionFilter(query, copy.gpu, 'device --device', help.gpuDevices, ...devices.map((item, index) => gpuDeviceLabel(item, index)));
  const mainMatch = matchesOptionFilter(query, 'main_gpu --main-gpu', t('ui.gpuMain'), help.gpuMain);
  const draftModeMatch = !!onDraftDeviceChange && matchesOptionFilter(query, choice.draftMode, choice.deviceList, choice.deviceManual, 'spec_draft_device --spec-draft-device');
  const draftDeviceMatch = matchesOptionFilter(query, 'spec_draft_device --spec-draft-device', t('ui.gpuDraft'), choice.draftDevice, choice.draftDeviceHint, help.gpuDraft);
  const splitModeMatch = matchesOptionFilter(query, 'split_mode --split-mode', t('ui.gpuSplitMode'), help.gpuSplitMode);
  const tensorSplitMatch = matchesOptionFilter(query, 'tensor_split --tensor-split', copy.tensorSplit, help.gpuTensorSplit);
  const anyMatch = devicesMatch || mainMatch || draftModeMatch || draftDeviceMatch || splitModeMatch || tensorSplitMatch;
  const tensorSplitInactive = gpu.gpu_ids.length < 2 || gpu.split_mode === 'single';
  const hasSavedTensorSplit = gpu.tensor_split.length > 0 || weightsInvalid || (weights !== null && weights.trim() !== '');

  return <section className="model-settings-fields" aria-label={copy.gpu} hidden={(hasQuery && !anyMatch) || undefined}>
    {/* Keep reported GPU selections explicit. A CPU runtime has no device
        checkboxes, so a saved assignment needs an explicit recovery action. */}
    <div className="model-settings-gpu-block" hidden={!devicesMatch || undefined}>
      <div className="model-settings-section-heading"><h4 className="model-settings-subsection-title"><TuningOptionLabel fieldKey="device" label={copy.gpu} /></h4>
        {canClear && <button type="button" className="app-button app-button--secondary app-button--sm" disabled={disabled}
          onClick={() => { setWeights(null); setWeightsInvalid(false); onInvalid('gpu_tensor_split', false); onChange(emptyGpuPlacement()); }}>{copy.clearGpu}</button>}
      </div>
      {/* An empty list means the runtime has not reported its devices yet, not
          that the saved ones are gone. Warning then fired on every backend switch. */}
      {devices.length > 0 && missingGpuIds(gpu, devices).length > 0 && <FeedbackBanner tone="warning">{t('ui.gpuMissingWarning')}</FeedbackBanner>}
      {devices.length === 0 && <p className="app-section-hint">{t('ui.gpuNoDetected')}</p>}
      <p id={`${id}-devices-hint`} className="app-section-hint" hidden={hasQuery || undefined}>{help.gpuDevices}</p>
      <div className="model-settings-gpus">{devices.map((item, index) => { const parts = gpuDeviceParts(item, index); return <label key={item.stable_id} className={`model-settings-gpu app-list-row${gpu.gpu_ids.includes(item.stable_id) ? ' is-selected' : ''}`}>
        <input type="checkbox" aria-describedby={`${id}-devices-hint`} checked={gpu.gpu_ids.includes(item.stable_id)} disabled={disabled} onChange={() => { setWeights(null); setWeightsInvalid(false); onInvalid('gpu_tensor_split', false); onChange(resolvedGpuPlacement(toggleGpuSelection(gpu, item.stable_id, devices))); }} />
        <span className="model-settings-gpu__text">
          <span className="model-settings-gpu__name">{normalizeDisplayText(parts.name)}</span>
          {parts.identity && <>{' '}<small className="model-settings-gpu__id font-mono">{normalizeDisplayText(parts.identity)}</small></>}
        </span>
        {item.vram_mb ? <>{' '}<small className="model-settings-gpu__vram">{formatMebibytes(item.vram_mb)}</small></> : null}
      </label>; })}</div>
    </div>
    <div className="model-settings-option-list">
      <div className="tuning-option-row" hidden={!mainMatch || undefined}>
        <div className="tuning-option-row__meta">
          <div className="tuning-option-row__header">
            <span id={`${id}-main-label`} className="tuning-option-row__label"><TuningOptionLabel fieldKey="main_gpu" label={t('ui.gpuMain')} /></span>
          </div>
          <span id={`${id}-main-hint`} className="tuning-option-row__hint">{help.gpuMain}</span>
        </div>
        <div className="tuning-option-row__control">
          <CustomSelect ariaLabelledBy={`${id}-main-label`} ariaDescribedBy={`${id}-main-hint`} value={gpu.main_gpu ?? ''} options={deviceOptions.filter(option => gpu.gpu_ids.includes(option.value))} onChange={value => patch({ main_gpu: value })} disabled={disabled || gpu.gpu_ids.length === 0} className="w-full" />
        </div>
      </div>

      {onDraftDeviceChange && (
        <div className="tuning-option-row" hidden={!draftModeMatch || undefined}>
          <div className="tuning-option-row__meta">
            <div className="tuning-option-row__header">
              <span className="tuning-option-row__label">{choice.draftMode}</span>
            </div>
          </div>
          <div className="tuning-option-row__control">
            <CustomSelect ariaLabel={choice.draftMode} value={manual ? 'manual' : 'list'} disabled={disabled}
              options={[{ value: 'list', label: choice.deviceList }, { value: 'manual', label: choice.deviceManual }]}
              onChange={value => { setManualDraft(value === 'manual'); if (value === 'list') onDraftDeviceChange(''); }} className="w-full" />
          </div>
        </div>
      )}

      <div className="tuning-option-row" hidden={!draftDeviceMatch || undefined}>
        <div className="tuning-option-row__meta">
          <div className="tuning-option-row__header">
            {manual
              ? <label htmlFor={`${id}-draft-device`} className="tuning-option-row__label"><TuningOptionLabel fieldKey="spec_draft_device" label={choice.draftDevice} /></label>
              : <span id={`${id}-draft-label`} className="tuning-option-row__label"><TuningOptionLabel fieldKey="spec_draft_device" label={t('ui.gpuDraft')} /></span>}
          </div>
          <span id={`${id}-draft-hint`} className="tuning-option-row__hint">{manual ? choice.draftDeviceHint : help.gpuDraft}</span>
          {manual && !draftDevice.trim() && <span className="tuning-option-row__hint">{t('ui.gpuDraft')}: {options.find(option => option.value === gpu.draft_gpu_id)?.label ?? gpu.draft_gpu_id ?? copy.automatic}</span>}
          {!draftModelRelevant && <span className="tuning-option-inactive-note" data-inactive-note="spec_draft_device">{relevanceCopy.specDraftDeviceInactive}</span>}
        </div>
        <div className="tuning-option-row__control">
          {manual
            ? <input id={`${id}-draft-device`} className="app-input" value={draftDevice} disabled={disabled}
                aria-describedby={`${id}-draft-hint`} onChange={event => onDraftDeviceChange?.(event.target.value)} />
            : <CustomSelect ariaLabelledBy={`${id}-draft-label`} ariaDescribedBy={`${id}-draft-hint`} value={gpu.draft_gpu_id ?? ''} options={options} onChange={value => patch({ draft_gpu_id: value || null })} disabled={disabled || devices.length === 0} className="w-full" />}
        </div>
      </div>

      <div className="tuning-option-row" hidden={!splitModeMatch || undefined}>
        <div className="tuning-option-row__meta">
          <div className="tuning-option-row__header">
            <span id={`${id}-split-label`} className="tuning-option-row__label"><TuningOptionLabel fieldKey="split_mode" label={t('ui.gpuSplitMode')} /></span>
          </div>
          <span id={`${id}-split-hint`} className="tuning-option-row__hint">{help.gpuSplitMode}</span>
        </div>
        <div className="tuning-option-row__control">
          <CustomSelect ariaLabelledBy={`${id}-split-label`} ariaDescribedBy={`${id}-split-hint`} value={gpu.split_mode} options={['single', 'layer', 'row', 'tensor'].map(value => ({ value, label: value }))} onChange={value => patch({ split_mode: value as SplitMode })} disabled={disabled} className="w-full" />
        </div>
      </div>

      <div className="tuning-option-row" hidden={!tensorSplitMatch || undefined}>
        <div className="tuning-option-row__meta">
          <div className="tuning-option-row__header">
            <label htmlFor={`${id}-tensor-split`} className="tuning-option-row__label"><TuningOptionLabel fieldKey="tensor_split" label={copy.tensorSplit} /></label>
          </div>
          <span id={`${id}-weights-hint`} className="tuning-option-row__hint">{help.gpuTensorSplit}</span>
          {tensorSplitInactive && <span className="tuning-option-inactive-note" data-inactive-note="tensor_split">{relevanceCopy.tensorSplitSingleModeHint}</span>}
        </div>
        <div className="tuning-option-row__control">
          <input id={`${id}-tensor-split`} className="app-input" aria-invalid={weightsInvalid || undefined} aria-describedby={`${id}-weights-hint${weightsInvalid ? ` ${id}-weights-error` : ''}`} value={weights ?? gpu.tensor_split.join(', ')} disabled={disabled || (tensorSplitInactive && !hasSavedTensorSplit)} onChange={event => {
            const raw = event.target.value; setWeights(raw);
            const values = raw.trim() ? raw.split(',').map(value => value.trim() ? Number(value.trim()) : NaN) : [];
            const valid = !values.length || (values.length === gpu.gpu_ids.length && values.every(value => Number.isFinite(value) && value >= 0) && values.some(value => value > 0));
            setWeightsInvalid(!valid); onInvalid('gpu_tensor_split', !valid); if (valid) patch({ tensor_split: values });
          }} />
        </div>
        {weightsInvalid && <span id={`${id}-weights-error`} className="text-danger" role="alert">{executionText[locale].invalidNumber}</span>}
      </div>
    </div>
  </section>;
}
