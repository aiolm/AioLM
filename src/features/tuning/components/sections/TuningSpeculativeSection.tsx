import type { AppConfig } from "@/shared/api/types";
import { CustomSelect } from "@/shared/components/controls/CustomSelect";
import type { UnifiedKey, TranslationVars } from "@/shared/i18n/i18nUnified";
import NumericFieldGrid from "../fields/NumericFieldGrid";
import TuningDefaultField, { TuningDefaultsContext } from "../fields/TuningDefaultField";
import TuningOptionMetadata, { TuningOptionLabel, TuningOptionsContext } from '../fields/TuningOptionMetadata';
import { MTP_FIELDS, serverTextSearchText, tuningFieldSearchText, type NumericField, type NumericKey, type ServerTextKey } from "../../lib/tuningFields";
import { SPEC_DRAFT_NGL_OPTIONS, SPEC_TYPE_OPTIONS } from "@/shared/config/tuning/tuningValidation";
import { useTuningId } from '../TuningIdScope';
import { useContext, type ReactNode } from 'react';
import { useI18n } from '@/shared/i18n/i18n';
import { tuningHelp } from '../../copy/tuningHelp';
import { optionRelevanceCopy } from '@/shared/i18n/copy/optionRelevanceCopy';
import { settingDefaultLabel } from '@/shared/config/server-options/defaultValueDisplay';
import { matchesOptionFilter, OptionFilterContext } from '../OptionFilterContext';
import { specDraftFieldRelevance } from '../../lib/tuningRelevance';

type SpecSelectKey = Extract<ServerTextKey, "spec_type" | "spec_draft_ngl">;
type SpecTextKey = Extract<ServerTextKey, "spec_type" | "spec_draft_ngl" | "spec_draft_device" | "spec_draft_model">;

interface Props {
  showDraftBindings?: boolean;
  draftModelSlot?: ReactNode;
  cfg: AppConfig;
  t: (key: UnifiedKey, vars?: TranslationVars) => string;
  disabled: boolean;
  numericDrafts: Partial<Record<NumericKey, string>>;
  onNumericChange: (key: NumericKey, value: string) => void;
  onNumericCommit: (field: NumericField, value: string) => void;
  serverTextValue: (key: SpecTextKey) => string;
  serverSelectValue: (key: SpecSelectKey) => string;
  selectServerText: (key: SpecSelectKey, value: string) => void;
  onServerTextChange: (key: SpecTextKey, value: string) => void;
  commitServerText: (key: SpecTextKey, value: string) => void;
}

/** Presentational: the "Speculative decoding" sub-section of the server tuning form. */
export default function TuningSpeculativeSection({
  cfg, t, disabled, numericDrafts, onNumericChange, onNumericCommit, showDraftBindings = true, draftModelSlot,
  serverTextValue, serverSelectValue, selectServerText, onServerTextChange, commitServerText,
}: Props) {
  const id = useTuningId();
  const { locale } = useI18n();
  const help = tuningHelp[locale];
  const runtime = useContext(TuningOptionsContext);
  const rawCfg = useContext(TuningDefaultsContext)?.cfg ?? cfg;
  const query = useContext(OptionFilterContext);
  const hasQuery = Boolean(query.trim());
  const draftDeviceDefault = settingDefaultLabel('spec_draft_device', runtime.options, runtime.verified, locale);
  const draftModelDefault = settingDefaultLabel('spec_draft_model', runtime.options, runtime.verified, locale);
  const specTypeSearch = serverTextSearchText(t, "spec_type", [t("ui.specTypeLabel"), help.specType]);
  const specDraftNglSearch = serverTextSearchText(t, "spec_draft_ngl", [t("ui.specDraftNglLabel"), help.specDraftGpuLayers]);
  const specDraftDeviceSearch = serverTextSearchText(t, "spec_draft_device", [t("ui.specDraftDeviceLabel"), help.specDraftDevice]);
  const specDraftModelSearch = serverTextSearchText(t, "spec_draft_model", [t("ui.specDraftModelLabel"), help.specDraftModel]);
  const showDeviceBinding = showDraftBindings && matchesOptionFilter(query, specDraftDeviceSearch);
  const showModelBinding = showDraftBindings && matchesOptionFilter(query, specDraftModelSearch);
  const nglRelevance = specDraftFieldRelevance(rawCfg, "spec_draft_ngl", locale);
  const mtpRelevance = (key: NumericKey) =>
    key === "spec_draft_n_max" || key === "spec_draft_n_min" || key === "spec_draft_p_min" || key === "spec_draft_p_split"
      ? specDraftFieldRelevance(rawCfg, key, locale)
      : undefined;
  const hasAnyMatch = matchesOptionFilter(query, specTypeSearch)
    || (Boolean(draftModelSlot) && matchesOptionFilter(query, specDraftModelSearch))
    || matchesOptionFilter(query, specDraftNglSearch)
    || showDeviceBinding
    || showModelBinding
    || MTP_FIELDS.some(field => matchesOptionFilter(query, tuningFieldSearchText(t, field)));
  return (
    <div className="tuning-subgroup" hidden={(hasQuery && !hasAnyMatch) || undefined}>
      <h5 className="tuning-subgroup-title">{t("ui.specTitle")}</h5>
      <p className="app-section-hint mb-3" hidden={hasQuery || undefined}>{t("ui.specHint")}</p>
      <div className="tuning-field-list">
        <TuningDefaultField fieldKey="spec_type" label={t("ui.specTypeLabel")} searchText={specTypeSearch}>{(resetAction) => (
          <div className="tuning-option-row">
            <div className="tuning-option-row__meta">
              <div className="tuning-option-row__header">
                <label htmlFor={`${id}-spec-type`} className="tuning-option-row__label"><TuningOptionLabel fieldKey="spec_type" label={t("ui.specTypeLabel")} /></label>
                <span className="tuning-option-apply-time">{t("extra.serverSide")}</span>
              </div>
              <span id={`${id}-spec-type-hint`} className="tuning-option-row__hint">{help.specType}</span>
            </div>
            <div className="tuning-option-row__control">
              <CustomSelect
                id={`${id}-spec-type`}
                ariaDescribedBy={`${id}-spec-type-hint`}
                value={serverSelectValue("spec_type")}
                options={[
                  ...SPEC_TYPE_OPTIONS.map((val) => ({ value: val, label: val })),
                  { value: "custom", label: t("ui.customCommaList") },
                ]}
                onChange={(val) => selectServerText("spec_type", val)}
                disabled={disabled}
                className="w-full"
              />
              {serverSelectValue("spec_type") === "custom" && (
                <div className="tuning-custom-input-slot">
                  <input
                    aria-label={t("ui.customValueFor", { label: t("ui.specTypeLabel") })}
                    aria-describedby={`${id}-spec-type-hint`}
                    value={serverTextValue("spec_type")}
                    onChange={(event) => onServerTextChange("spec_type", event.target.value)}
                    onBlur={(event) => commitServerText("spec_type", event.currentTarget.value)}
                    onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
                    disabled={disabled}
                    placeholder="draft-mtp,ngram-mod"
                    className="app-input font-mono"
                  />
                </div>
              )}
            </div>
            {resetAction && <div className="tuning-option-row__action">{resetAction}</div>}
          </div>
        )}</TuningDefaultField>
        {draftModelSlot}
        <TuningDefaultField
          fieldKey="spec_draft_ngl"
          label={t("ui.specDraftNglLabel")}
          searchText={specDraftNglSearch}
          inactiveReason={nglRelevance.inactiveReason}
          hideWhenInactive={nglRelevance.hideWhenInactive}
          keepVisible={nglRelevance.keepVisible}
        >{(resetAction) => (
          <div className="tuning-option-row">
            <div className="tuning-option-row__meta">
              <div className="tuning-option-row__header">
                <label htmlFor={`${id}-spec-draft-ngl`} className="tuning-option-row__label"><TuningOptionLabel fieldKey="spec_draft_ngl" label={t("ui.specDraftNglLabel")} /></label>
                <span className="tuning-option-apply-time">{t("extra.serverSide")}</span>
              </div>
              <span id={`${id}-spec-draft-ngl-hint`} className="tuning-option-row__hint">{help.specDraftGpuLayers}</span>
            </div>
            <div className="tuning-option-row__control">
              <CustomSelect
                id={`${id}-spec-draft-ngl`}
                ariaDescribedBy={`${id}-spec-draft-ngl-hint`}
                value={serverSelectValue("spec_draft_ngl")}
                options={[
                  ...SPEC_DRAFT_NGL_OPTIONS.map((val) => ({ value: val, label: val })),
                  { value: "custom", label: t("ui.customNumeric") },
                ]}
                onChange={(val) => selectServerText("spec_draft_ngl", val)}
                disabled={disabled}
                className="w-full"
              />
              {serverSelectValue("spec_draft_ngl") === "custom" && (
                <div className="tuning-custom-input-slot">
                  <input
                    aria-label={t("ui.customValueFor", { label: t("ui.specDraftNglLabel") })}
                    aria-describedby={`${id}-spec-draft-ngl-hint`}
                    value={serverTextValue("spec_draft_ngl")}
                    onChange={(event) => onServerTextChange("spec_draft_ngl", event.target.value)}
                    onBlur={(event) => commitServerText("spec_draft_ngl", event.currentTarget.value)}
                    onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
                    disabled={disabled}
                    placeholder="32"
                    inputMode="numeric"
                    className="app-input"
                  />
                </div>
              )}
            </div>
            {resetAction && <div className="tuning-option-row__action">{resetAction}</div>}
          </div>
        )}</TuningDefaultField>
        {showDraftBindings && <>
          <div className="tuning-default-field" hidden={!showDeviceBinding || undefined}>
            <div className="tuning-default-field__content">
              <div className="tuning-option-row">
                <div className="tuning-option-row__meta">
                  <div className="tuning-option-row__header">
                    <label htmlFor={`${id}-spec-draft-device`} className="tuning-option-row__label"><TuningOptionLabel fieldKey="spec_draft_device" label={t("ui.specDraftDeviceLabel")} /></label>
                    <span className="tuning-option-apply-time">{t("extra.serverSide")}</span>
                  </div>
                  <span id={`${id}-spec-draft-device-hint`} className="tuning-option-row__hint">{help.specDraftDevice}</span>
                </div>
                <div className="tuning-option-row__control">
                  <input
                    id={`${id}-spec-draft-device`}
                    aria-describedby={`${id}-spec-draft-device-hint`}
                    value={serverTextValue("spec_draft_device")}
                    onChange={(event) => onServerTextChange("spec_draft_device", event.target.value)}
                    onBlur={(event) => commitServerText("spec_draft_device", event.currentTarget.value)}
                    onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
                    disabled={disabled}
                    placeholder={`${t("ui.specDraftDevicePlaceholder")} · ${draftDeviceDefault}`}
                    className="app-input"
                  />
                </div>
              </div>
            </div>
            <TuningOptionMetadata fieldKey="spec_draft_device" showIdentifier={false} />
          </div>
          <div className="tuning-default-field" hidden={!showModelBinding || undefined}>
            <div className="tuning-default-field__content">
              <div className="tuning-option-row">
                <div className="tuning-option-row__meta">
                  <div className="tuning-option-row__header">
                    <label htmlFor={`${id}-spec-draft-model`} className="tuning-option-row__label"><TuningOptionLabel fieldKey="spec_draft_model" label={t("ui.specDraftModelLabel")} /></label>
                    <span className="tuning-option-apply-time">{t("extra.serverSide")}</span>
                  </div>
                  <span id={`${id}-spec-draft-model-hint`} className="tuning-option-row__hint">{help.specDraftModel}</span>
                </div>
                <div className="tuning-option-row__control">
                  <input
                    id={`${id}-spec-draft-model`}
                    aria-describedby={`${id}-spec-draft-model-hint`}
                    value={serverTextValue("spec_draft_model")}
                    onChange={(event) => onServerTextChange("spec_draft_model", event.target.value)}
                    onBlur={(event) => commitServerText("spec_draft_model", event.currentTarget.value)}
                    onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
                    disabled={disabled}
                    placeholder={`${t("ui.specDraftModelPlaceholder")} · ${draftModelDefault}`}
                    className="app-input"
                  />
                </div>
              </div>
            </div>
            <TuningOptionMetadata fieldKey="spec_draft_model" showIdentifier={false} />
          </div>
        </>}
        <NumericFieldGrid fields={MTP_FIELDS} cfg={cfg} drafts={numericDrafts} disabled={disabled} onChange={onNumericChange} onCommit={onNumericCommit} fieldRelevance={mtpRelevance} />
      </div>
      {!showDraftBindings && !hasQuery && (
        <p className="app-section-hint mt-2" data-draft-device-note="">{optionRelevanceCopy[locale].draftDeviceInRuntimeGpu}</p>
      )}
    </div>
  );
}
