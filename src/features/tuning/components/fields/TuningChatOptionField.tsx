import type { Dispatch, SetStateAction } from "react";
import type { AppConfig } from "@/shared/api/types";
import { parseNumericInput } from "@/shared/config/tuning/tuningValidation";
import { executionText } from "@/shared/i18n/copy/executionCopy";
import { useI18n } from "@/shared/i18n/i18n";
import { CustomSelect } from "@/shared/components/controls/CustomSelect";
import type { UnifiedKey, TranslationVars } from "@/shared/i18n/i18nUnified";
import { chatOptionValue, tuningFieldDescription, tuningFieldLabel, tuningFieldSearchText, type ChatOptionField } from "../../lib/tuningFields";
import TuningSliderField from "./TuningSliderField";
import TuningDefaultField from "./TuningDefaultField";
import { useTuningId } from '../TuningIdScope';
import { TuningOptionLabel } from './TuningOptionMetadata';

interface Props {
  cfg: AppConfig;
  field: ChatOptionField;
  t: (key: UnifiedKey, vars?: TranslationVars) => string;
  disabled: boolean;
  chatOptionDrafts: Record<string, string>;
  setChatOptionDrafts: Dispatch<SetStateAction<Record<string, string>>>;
  chatOptionSelectModes: Record<string, "select" | "custom">;
  setChatOptionSelectModes: Dispatch<SetStateAction<Record<string, "select" | "custom">>>;
  onCommit: (field: ChatOptionField, value: string) => void;
  inactiveReason?: string;
  hideWhenInactive?: boolean;
  keepVisible?: boolean;
}

export default function TuningChatOptionField({
  cfg, field, t, disabled, chatOptionDrafts, setChatOptionDrafts,
  chatOptionSelectModes, setChatOptionSelectModes, onCommit,
  inactiveReason, hideWhenInactive, keepVisible,
}: Props) {
  const { locale } = useI18n();
  const id = useTuningId();
  const current = chatOptionValue(cfg, field);
  const draft = chatOptionDrafts[field.key] ?? String(current);
  const inputId = `${id}-${field.key}`;
  const label = tuningFieldLabel(t, field);
  const description = tuningFieldDescription(t, field);
  const selectValue = field.options
    ? (chatOptionSelectModes[field.key] === "custom" || !field.options.some((option) => String(option.value) === draft) ? "custom" : draft)
    : null;
  const parsedCustom = selectValue === "custom" ? parseNumericInput(draft, field.step) : null;
  const customInvalid = selectValue === "custom" && (
    parsedCustom === null ||
    (field.minExclusive ? parsedCustom <= field.min : parsedCustom < field.min) ||
    parsedCustom > field.max
  );
  return (
    <TuningDefaultField
      fieldKey={field.key}
      label={label}
      request
      searchText={tuningFieldSearchText(t, field)}
      inactiveReason={inactiveReason}
      hideWhenInactive={hideWhenInactive}
      keepVisible={keepVisible}
    >{(resetAction) => (
      field.options ? (
        <div className="tuning-option-row">
          <div className="tuning-option-row__meta">
            <div className="tuning-option-row__header">
              <label htmlFor={inputId} className="tuning-option-row__label"><TuningOptionLabel fieldKey={field.key} label={label} /></label>
              <span className="tuning-option-apply-time">{t("extra.perRequest")}</span>
            </div>
            <span id={`${inputId}-hint`} className="tuning-option-row__hint">{description}</span>
          </div>
          <div className="tuning-option-row__control">
            <CustomSelect
              id={inputId}
              ariaDescribedBy={`${inputId}-hint`}
              value={selectValue ?? "custom"}
              options={[
                ...field.options.map((opt) => ({ value: String(opt.value), label: field.key === 'mirostat' && opt.value === 0 ? t('ui.disabled') : opt.label })),
                { value: "custom", label: t("ui.customNumeric") },
              ]}
              onChange={(value) => {
                if (value === "custom") {
                  setChatOptionSelectModes((modes) => ({ ...modes, [field.key]: "custom" }));
                } else {
                  setChatOptionSelectModes((modes) => {
                    const next = { ...modes };
                    delete next[field.key];
                    return next;
                  });
                  setChatOptionDrafts((drafts) => ({ ...drafts, [field.key]: value }));
                  onCommit(field, value);
                }
              }}
              disabled={disabled}
              className="w-full"
            />
            {selectValue === "custom" && (
              <div className="tuning-custom-input-slot">
                <input
                  aria-label={t("ui.customValueFor", { label })}
                  aria-invalid={customInvalid || undefined}
                  aria-describedby={[`${inputId}-hint`, customInvalid ? `${inputId}-error` : undefined].filter(Boolean).join(" ") || undefined}
                  type="text"
                  inputMode="numeric"
                  value={draft}
                  step={field.step}
                  min={field.min}
                  max={field.max}
                  onChange={(event) => setChatOptionDrafts((drafts) => ({ ...drafts, [field.key]: event.target.value }))}
                  onBlur={(event) => { if (chatOptionDrafts[field.key] !== undefined) onCommit(field, event.currentTarget.value); }}
                  onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
                  disabled={disabled}
                  className="app-input"
                />
              </div>
            )}
          </div>
          {resetAction && <div className="tuning-option-row__action">{resetAction}</div>}
          {customInvalid && <span id={`${inputId}-error`} className="text-error" role="alert">{executionText[locale].invalidNumber}</span>}
        </div>
      ) : (
        <TuningSliderField
          id={inputId}
          optionKey={field.key}
          label={label}
          min={field.min}
          minExclusive={field.minExclusive}
          max={field.max}
          sliderMax={field.sliderMax}
          step={field.step}
          hint={description}
          value={draft}
          onChange={(value) => setChatOptionDrafts((drafts) => ({ ...drafts, [field.key]: value }))}
          onCommit={(value) => onCommit(field, value)}
          disabled={disabled}
          valueMeta={<span className="tuning-option-apply-time">{t("extra.perRequest")}</span>}
          headerAction={resetAction}
        />
      )
    )}</TuningDefaultField>
  );
}
