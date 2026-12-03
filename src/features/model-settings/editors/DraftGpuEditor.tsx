import { useEffect, useId, useRef, useState } from 'react';
import type { DeviceReport, GpuPlacement, SplitMode } from '../../../shared/api/types';
import { useI18n } from '../../../shared/i18n/i18n';
import { cloneGpuPlacement, emptyGpuPlacement, gpuDeviceLabel, missingGpuIds, resolvedGpuPlacement, toggleGpuSelection } from '../../../shared/runtime/sessionUtils';
import { CustomSelect } from '../../../shared/ui/CustomSelect';
import FeedbackBanner from '../../../shared/ui/FeedbackBanner';
import { normalizeDisplayText } from '../../../shared/lib/displayPaths';
import { formatMebibytes } from '../../../shared/lib/units';
import { modelSettingsCopy } from '../../../shared/i18n/modelSettingsCopy';
import { modelSettingsHelp } from '../copy/modelSettingsHelp';
import { controlChoiceCopy } from '../../../shared/i18n/controlChoiceCopy';
import { executionText } from '../../../shared/i18n/executionI18n';
import { TuningOptionLabel } from '../../tuning/TuningOptionMetadata';

export default function DraftGpuEditor({ placement, device, disabled, onChange, onInvalid, draftDevice = '', onDraftDeviceChange }: {
  placement?: GpuPlacement; device: DeviceReport | null; disabled: boolean;
  draftDevice?: string; onDraftDeviceChange?: (value: string) => void;
  onChange: (gpu: GpuPlacement) => void; onInvalid: (key: string, invalid: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const copy = modelSettingsCopy[locale];
  const help = modelSettingsHelp[locale];
  const choice = controlChoiceCopy[locale];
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
  return <section className="model-settings-fields" aria-label={copy.gpu}>
    {/* Keep reported GPU selections explicit. A CPU runtime has no device
        checkboxes, so a saved assignment needs an explicit recovery action. */}
    <div className="model-settings-section-heading"><h3><TuningOptionLabel fieldKey="device" label={copy.gpu} /></h3>
      {canClear && <button type="button" className="app-button app-button--secondary" disabled={disabled}
        onClick={() => { setWeights(null); setWeightsInvalid(false); onInvalid('gpu_tensor_split', false); onChange(emptyGpuPlacement()); }}>{copy.clearGpu}</button>}
    </div>
    {/* An empty list means the runtime has not reported its devices yet, not
        that the saved ones are gone. Warning then fired on every backend switch. */}
    {devices.length > 0 && missingGpuIds(gpu, devices).length > 0 && <FeedbackBanner tone="warning">{t('ui.gpuMissingWarning')}</FeedbackBanner>}
    {devices.length === 0 && <p className="app-section-hint">{t('ui.gpuNoDetected')}</p>}
    <p id={`${id}-devices-hint`} className="app-section-hint">{help.gpuDevices}</p>
    <div className="model-settings-gpus">{devices.map((item, index) => <label key={item.stable_id} className={`model-settings-gpu app-list-row${gpu.gpu_ids.includes(item.stable_id) ? ' is-selected' : ''}`}>
      <input type="checkbox" aria-describedby={`${id}-devices-hint`} checked={gpu.gpu_ids.includes(item.stable_id)} disabled={disabled} onChange={() => { setWeights(null); setWeightsInvalid(false); onInvalid('gpu_tensor_split', false); onChange(resolvedGpuPlacement(toggleGpuSelection(gpu, item.stable_id, devices))); }} />
      <span>{normalizeDisplayText(gpuDeviceLabel(item, index))}{item.vram_mb ? <small>{formatMebibytes(item.vram_mb)}</small> : null}</span>
    </label>)}</div>
    <div className="model-settings-grid">
      <div><label><TuningOptionLabel id={`${id}-main-label`} fieldKey="main_gpu" label={t('ui.gpuMain')} /><CustomSelect ariaLabelledBy={`${id}-main-label`} ariaDescribedBy={`${id}-main-hint`} value={gpu.main_gpu ?? ''} options={deviceOptions.filter(option => gpu.gpu_ids.includes(option.value))} onChange={value => patch({ main_gpu: value })} disabled={disabled || gpu.gpu_ids.length === 0} /></label><p id={`${id}-main-hint`} className="app-section-hint">{help.gpuMain}</p></div>
      <div>{onDraftDeviceChange && <label>{choice.draftMode}<CustomSelect ariaLabel={choice.draftMode} value={manual ? 'manual' : 'list'} disabled={disabled}
        options={[{ value: 'list', label: choice.deviceList }, { value: 'manual', label: choice.deviceManual }]}
        onChange={value => { setManualDraft(value === 'manual'); if (value === 'list') onDraftDeviceChange(''); }} /></label>}
        {manual ? <><label htmlFor={`${id}-draft-device`}><TuningOptionLabel fieldKey="spec_draft_device" label={choice.draftDevice} /></label><input id={`${id}-draft-device`} className="app-input" value={draftDevice} disabled={disabled}
          aria-describedby={`${id}-draft-hint`} onChange={event => onDraftDeviceChange?.(event.target.value)} /></>
          : <label><TuningOptionLabel id={`${id}-draft-label`} fieldKey="spec_draft_device" label={t('ui.gpuDraft')} /><CustomSelect ariaLabelledBy={`${id}-draft-label`} ariaDescribedBy={`${id}-draft-hint`} value={gpu.draft_gpu_id ?? ''} options={options} onChange={value => patch({ draft_gpu_id: value || null })} disabled={disabled || devices.length === 0} /></label>}
        <p id={`${id}-draft-hint`} className="app-section-hint">{manual ? choice.draftDeviceHint : help.gpuDraft}</p>
        {manual && !draftDevice.trim() && <p className="app-section-hint">{t('ui.gpuDraft')}: {options.find(option => option.value === gpu.draft_gpu_id)?.label ?? gpu.draft_gpu_id ?? copy.automatic}</p>}</div>
      <div><label><TuningOptionLabel id={`${id}-split-label`} fieldKey="split_mode" label={t('ui.gpuSplitMode')} /><CustomSelect ariaLabelledBy={`${id}-split-label`} ariaDescribedBy={`${id}-split-hint`} value={gpu.split_mode} options={['single', 'layer', 'row', 'tensor'].map(value => ({ value, label: value }))} onChange={value => patch({ split_mode: value as SplitMode })} disabled={disabled} /></label><p id={`${id}-split-hint`} className="app-section-hint">{help.gpuSplitMode}</p></div>
      <div><label><TuningOptionLabel fieldKey="tensor_split" label={copy.tensorSplit} /><input className="app-input" aria-invalid={weightsInvalid || undefined} aria-describedby={`${id}-weights-hint${weightsInvalid ? ` ${id}-weights-error` : ''}`} value={weights ?? gpu.tensor_split.join(', ')} disabled={disabled || gpu.gpu_ids.length < 2} onChange={event => {
        const raw = event.target.value; setWeights(raw);
        const values = raw.trim() ? raw.split(',').map(value => value.trim() ? Number(value.trim()) : NaN) : [];
        const valid = !values.length || (values.length === gpu.gpu_ids.length && values.every(value => Number.isFinite(value) && value >= 0) && values.some(value => value > 0));
        setWeightsInvalid(!valid); onInvalid('gpu_tensor_split', !valid); if (valid) patch({ tensor_split: values });
      }} /></label><p id={`${id}-weights-hint`} className="app-section-hint">{help.gpuTensorSplit}</p>{weightsInvalid && <span id={`${id}-weights-error`} className="text-error" role="alert">{executionText[locale].invalidNumber}</span>}</div>
    </div>
  </section>;
}
