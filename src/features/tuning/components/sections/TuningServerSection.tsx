import type { AppConfig } from "@/shared/api/types";
import { CustomSelect } from "@/shared/components/controls/CustomSelect";
import type { UnifiedKey, TranslationVars } from "@/shared/i18n/i18nUnified";
import NumericFieldGrid from "../fields/NumericFieldGrid";
import TuningDefaultField from "../fields/TuningDefaultField";
import TuningOptionMetadata, { TuningOptionLabel } from '../fields/TuningOptionMetadata';
import { SERVER_FIELDS, SERVER_TEXT_FIELDS, tuningFieldDescription, tuningFieldLabel, tuningFieldSearchText, type NumericField, type NumericKey, type ServerTextKey } from "../../lib/tuningFields";
import TuningSpeculativeSection from "./TuningSpeculativeSection";
import { useTuningId } from '../TuningIdScope';
import { useContext, type ReactNode } from 'react';
import { useI18n } from '@/shared/i18n/i18n';
import { tuningHelp } from '../../copy/tuningHelp';
import { TuningOptionsContext } from '../fields/TuningOptionMetadata';
import { settingDefaultLabel } from '@/shared/config/server-options/defaultValueDisplay';

interface Props {
  t: (key: UnifiedKey, vars?: TranslationVars) => string;
  cfg: AppConfig;
  disabled: boolean;
  numericDrafts: Partial<Record<NumericKey, string>>;
  onNumericChange: (key: NumericKey, value: string) => void;
  onNumericCommit: (field: NumericField, value: string) => void;
  updateFlash: (value: string) => void;
  serverTextValue: (key: ServerTextKey) => string;
  onServerTextChange: (key: ServerTextKey, value: string) => void;
  commitServerText: (key: ServerTextKey, value: string) => void;
  projectorEditable: boolean;
  serverSelectValue: (key: "spec_type" | "spec_draft_ngl") => string;
  selectServerText: (key: "spec_type" | "spec_draft_ngl", value: string) => void;
  /** Advanced-only nested controls are omitted from the Quick view. */
  showAdvanced?: boolean;
  /** Field-level category slicing supplied by TuningPanel. */
  fields?: readonly NumericField[];
  showFlashAttention?: boolean;
  showProjector?: boolean;
  showSpeculative?: boolean;
  showCacheTypes?: boolean;
  /** The model settings dialog owns model and device selection separately. */
  showDraftBindings?: boolean;
  draftModelSlot?: ReactNode;
}

function optionsWithCurrentValue(current: string, options: readonly string[]) {
  return [
    ...(options.includes(current) ? [] : [{ value: current, label: current }]),
    ...options.map((option) => ({ value: option, label: option })),
  ];
}

export default function TuningServerSection({
  t, cfg, disabled, numericDrafts, onNumericChange, onNumericCommit, updateFlash,
  serverTextValue, onServerTextChange, commitServerText, projectorEditable,
  serverSelectValue, selectServerText, showAdvanced = true,
  fields = SERVER_FIELDS, showFlashAttention = true, showProjector = true,
  showSpeculative = true, showCacheTypes = true, showDraftBindings = true, draftModelSlot,
}: Props) {
  const id = useTuningId();
  const { locale } = useI18n();
  const runtime = useContext(TuningOptionsContext);
  const mmprojDefault = settingDefaultLabel('mmproj', runtime.options, runtime.verified, locale);
  const cacheKeyField = SERVER_TEXT_FIELDS.find((field) => field.key === "cache_type_k");
  const cacheValueField = SERVER_TEXT_FIELDS.find((field) => field.key === "cache_type_v");
  const cacheFields = [cacheKeyField, cacheValueField].filter((field): field is NonNullable<typeof field> => Boolean(field));
  const hasListFields = fields.length > 0 || showFlashAttention || (showCacheTypes && showAdvanced && cacheFields.length > 0) || (showAdvanced && showProjector);
  return (
    <section className="tuning-section tuning-section--server">
      {hasListFields && <div className="tuning-field-list">
        {fields.length > 0 && <NumericFieldGrid fields={fields} cfg={cfg} drafts={numericDrafts} disabled={disabled} onChange={onNumericChange} onCommit={onNumericCommit} />}
        {showFlashAttention && (
          <TuningDefaultField
            fieldKey="flash_attn"
            label={t("ui.flashAttention")}
            searchText={`flash_attn --flash-attn -fa ${t("ui.flashAttention")} ${tuningHelp[locale].flashAttention}`}
          >{(resetAction) => (
            <div className="tuning-option-row">
              <div className="tuning-option-row__meta">
                <div className="tuning-option-row__header">
                  <label htmlFor={`${id}-flash-attn`} className="tuning-option-row__label"><TuningOptionLabel fieldKey="flash_attn" label={t("ui.flashAttention")} /></label>
                  <span className="tuning-option-apply-time">{t("extra.serverSide")}</span>
                </div>
                <span id={`${id}-flash-attn-hint`} className="tuning-option-row__hint">{tuningHelp[locale].flashAttention}</span>
              </div>
              <div className="tuning-option-row__control">
                <CustomSelect
                  id={`${id}-flash-attn`}
                  ariaDescribedBy={`${id}-flash-attn-hint`}
                  value={cfg.flash_attn}
                  options={optionsWithCurrentValue(cfg.flash_attn, ["auto", "on", "off"])}
                  onChange={updateFlash}
                  disabled={disabled}
                  className="w-full"
                />
              </div>
              {resetAction && <div className="tuning-option-row__action">{resetAction}</div>}
            </div>
          )}</TuningDefaultField>
        )}

        {showCacheTypes && showAdvanced && cacheFields.map((field) => {
          const inputId = `${id}-${field.key}`;
          const value = serverTextValue(field.key);
          const label = tuningFieldLabel(t, field);
          const description = tuningFieldDescription(t, field);
          return (
            <TuningDefaultField key={field.key} fieldKey={field.key} label={label} searchText={tuningFieldSearchText(t, field)}>{(resetAction) => (
              <div className="tuning-option-row">
                <div className="tuning-option-row__meta">
                  <div className="tuning-option-row__header">
                    <label htmlFor={inputId} className="tuning-option-row__label"><TuningOptionLabel fieldKey={field.key} label={label} /></label>
                  </div>
                  <span id={`${inputId}-hint`} className="tuning-option-row__hint">{description}</span>
                </div>
                <div className="tuning-option-row__control">
                  <CustomSelect
                    id={inputId}
                    ariaDescribedBy={`${inputId}-hint`}
                    value={value}
                    options={optionsWithCurrentValue(value, field.options ?? [])}
                    onChange={(next) => {
                      onServerTextChange(field.key, next);
                      commitServerText(field.key, next);
                    }}
                    disabled={disabled}
                    className="w-full"
                  />
                </div>
                {resetAction && <div className="tuning-option-row__action">{resetAction}</div>}
              </div>
            )}</TuningDefaultField>
          );
        })}

        {showAdvanced && showProjector && (
          <div className="tuning-default-field">
            <div className="tuning-default-field__content">
              <div className="tuning-option-row">
                <div className="tuning-option-row__meta">
                  <div className="tuning-option-row__header">
                    <label htmlFor={`${id}-mmproj`} className="tuning-option-row__label"><TuningOptionLabel fieldKey="mmproj" label={t("ui.mmprojLabel")} /></label>
                    <span className="tuning-option-apply-time">{t("extra.serverSide")}</span>
                  </div>
                  <span id={`${id}-mmproj-hint`} className="tuning-option-row__hint">{tuningHelp[locale].projector}</span>
                </div>
                <div className="tuning-option-row__control">
                  <input
                    id={`${id}-mmproj`}
                    aria-describedby={`${id}-mmproj-hint`}
                    value={serverTextValue("mmproj")}
                    onChange={(event) => onServerTextChange("mmproj", event.target.value)}
                    onBlur={(event) => commitServerText("mmproj", event.currentTarget.value)}
                    onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
                    disabled={!projectorEditable || disabled}
                    placeholder={`${t("ui.mmprojPlaceholder")} · ${mmprojDefault}`}
                    className="app-input"
                  />
                </div>
              </div>
            </div>
            <TuningOptionMetadata fieldKey="mmproj" showIdentifier={false} />
          </div>
        )}
      </div>}

      {showAdvanced && showSpeculative && (
        <TuningSpeculativeSection showDraftBindings={showDraftBindings}
          draftModelSlot={draftModelSlot}
          cfg={cfg}
          t={t}
          disabled={disabled}
          numericDrafts={numericDrafts}
          onNumericChange={onNumericChange}
          onNumericCommit={onNumericCommit}
          serverTextValue={serverTextValue}
          serverSelectValue={serverSelectValue}
          selectServerText={selectServerText}
          onServerTextChange={onServerTextChange}
          commitServerText={commitServerText}
        />
      )}
    </section>
  );
}
