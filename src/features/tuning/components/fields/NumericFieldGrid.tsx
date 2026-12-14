import type { AppConfig } from "@/shared/api/types";
import { useI18n } from "@/shared/i18n/i18n";
import TuningSliderField from "./TuningSliderField";
import TuningDefaultField from "./TuningDefaultField";
import { tuningFieldDescription, tuningFieldLabel, tuningFieldSearchText, type NumericField, type NumericKey } from "../../lib/tuningFields";
import { useTuningId } from '../TuningIdScope';

import type { FieldRelevance } from "../../lib/tuningRelevance";

interface NumericFieldGridProps {
  fields: readonly NumericField[];
  cfg: AppConfig;
  drafts: Partial<Record<NumericKey, string>>;
  disabled: boolean;
  onChange: (key: NumericKey, value: string) => void;
  onCommit: (field: NumericField, value: string) => void;
  fieldRelevance?: (key: NumericKey) => Partial<FieldRelevance> | undefined;
}

export default function NumericFieldGrid({ fields, cfg, drafts, disabled, onChange, onCommit, fieldRelevance }: NumericFieldGridProps) {
  const { t } = useI18n();
  const id = useTuningId();
  return (
    <>
      {fields.map((field) => {
        const current = typeof cfg[field.key] === "number" ? cfg[field.key] : field.min;
        const draft = drafts[field.key] ?? String(current);
        const inputId = `${id}-${field.key}`;
        const label = tuningFieldLabel(t, field);
        const description = tuningFieldDescription(t, field);
        const relevance = fieldRelevance?.(field.key);
        return (
          <TuningDefaultField
            key={field.key}
            fieldKey={field.key}
            label={label}
            searchText={tuningFieldSearchText(t, field)}
            inactiveReason={relevance?.inactiveReason}
            hideWhenInactive={relevance?.hideWhenInactive}
            keepVisible={relevance?.keepVisible}
          >{(resetAction) => <TuningSliderField
            id={inputId}
            optionKey={field.key}
            label={label}
            min={field.min}
            max={field.max}
            sliderMax={field.sliderMax}
            step={field.step}
            excludedValues={field.excludedValues}
            allowZero={field.allowZero}
            hint={description}
            value={draft}
            onChange={(value) => onChange(field.key, value)}
            onCommit={(value) => onCommit(field, value)}
            disabled={disabled}
            valueMeta={<span className="tuning-option-apply-time">
              {field.server ? t("extra.serverSide") : t("extra.perRequest")}
            </span>}
            headerAction={resetAction}
          />}</TuningDefaultField>
        );
      })}
    </>
  );
}
