import type { AppConfig } from "@/shared/api/types";
import { CustomSelect } from "@/shared/components/controls/CustomSelect";
import type { UnifiedKey, TranslationVars } from "@/shared/i18n/i18nUnified";
import NumericFieldGrid from "../fields/NumericFieldGrid";
import TuningDefaultField, { TuningDefaultsContext } from "../fields/TuningDefaultField";
import { TuningOptionLabel, TuningOptionsContext } from '../fields/TuningOptionMetadata';
import { settingDefaultLabel } from '@/shared/config/server-options/defaultValueDisplay';
import { REASONING_FIELDS, serverTextSearchText, type NumericField, type NumericKey } from "../../lib/tuningFields";
import { useTuningId } from '../TuningIdScope';
import { useContext } from 'react';
import { useI18n } from '@/shared/i18n/i18n';
import { tuningHelp } from '../../copy/tuningHelp';
import { OptionFilterContext } from '../OptionFilterContext';
import { reasoningOptionRelevance } from '../../lib/tuningRelevance';

interface Props {
  t: (key: UnifiedKey, vars?: TranslationVars) => string;
  cfg: AppConfig;
  disabled: boolean;
  requestReadOnly?: boolean;
  numericDrafts: Partial<Record<NumericKey, string>>;
  onNumericChange: (key: NumericKey, value: string) => void;
  onNumericCommit: (field: NumericField, value: string) => void;
  updateServerText: (key: "reasoning" | "reasoning_format" | "reasoning_preserve", value: string) => void;
  updateReasoningEffort: (value: string) => void;
  reasoningBudgetMessageValue: string;
  onReasoningBudgetMessageChange: (value: string) => void;
  onReasoningBudgetMessageCommit: (value: string) => void;
}

function optionsWithCurrentValue(current: string, options: { value: string; label: string }[]) {
  return options.some((option) => option.value === current)
    ? options
    : [{ value: current, label: current }, ...options];
}

export default function TuningReasoningSection({
  t, cfg, disabled, requestReadOnly = false, numericDrafts, onNumericChange, onNumericCommit,
  updateServerText, updateReasoningEffort, reasoningBudgetMessageValue,
  onReasoningBudgetMessageChange, onReasoningBudgetMessageCommit,
}: Props) {
  const id = useTuningId();
  const { locale } = useI18n();
  const help = tuningHelp[locale];
  const runtime = useContext(TuningOptionsContext);
  const rawCfg = useContext(TuningDefaultsContext)?.cfg ?? cfg;
  const query = useContext(OptionFilterContext);
  const hasQuery = Boolean(query.trim());
  const preserveDefault = settingDefaultLabel('reasoning_preserve', runtime.options, runtime.verified, locale, { selected: cfg.reasoning_preserve === 'auto', compact: true });
  const effortDefault = settingDefaultLabel('reasoning_effort', runtime.options, runtime.verified, locale, { selected: cfg.reasoning_effort === 'default', compact: true });
  const budgetMessageDefault = settingDefaultLabel('reasoning_budget_message', runtime.options, runtime.verified, locale);
  const preserveRelevance = reasoningOptionRelevance(rawCfg, cfg, 'reasoning_preserve', runtime.options, runtime.verified, locale);
  const effortRelevance = reasoningOptionRelevance(rawCfg, cfg, 'reasoning_effort', runtime.options, runtime.verified, locale);
  const budgetMessageRelevance = reasoningOptionRelevance(rawCfg, cfg, 'reasoning_budget_message', runtime.options, runtime.verified, locale);
  return (
    <section className="tuning-section tuning-section--reasoning min-w-0">
      <p className="mb-3 text-xs text-muted" hidden={hasQuery || undefined}>{t("extra.reasoningDescription")}</p>
      <div className="tuning-field-list">
        <TuningDefaultField fieldKey="reasoning" label={t("ui.reasoningMode")} searchText={serverTextSearchText(t, "reasoning", [t("ui.reasoningMode"), help.reasoning])}>{(resetAction) => (
          <div className="tuning-option-row">
            <div className="tuning-option-row__meta">
              <div className="tuning-option-row__header">
                <label htmlFor={`${id}-reasoning`} className="tuning-option-row__label"><TuningOptionLabel fieldKey="reasoning" label={t("ui.reasoningMode")} /></label>
              </div>
              <span id={`${id}-reasoning-hint`} className="tuning-option-row__hint">{help.reasoning}</span>
            </div>
            <div className="tuning-option-row__control">
              <CustomSelect
                id={`${id}-reasoning`}
                ariaDescribedBy={`${id}-reasoning-hint`}
                value={cfg.reasoning}
                options={optionsWithCurrentValue(cfg.reasoning, [
                  { value: "auto", label: "auto" },
                  { value: "on", label: "on" },
                  { value: "off", label: "off" },
                ])}
                onChange={(val) => updateServerText("reasoning", val)}
                disabled={disabled}
                className="w-full"
              />
            </div>
            {resetAction && <div className="tuning-option-row__action">{resetAction}</div>}
          </div>
        )}</TuningDefaultField>
        <TuningDefaultField fieldKey="reasoning_format" label={t("ui.reasoningFormat")} searchText={serverTextSearchText(t, "reasoning_format", [t("ui.reasoningFormat"), help.reasoningFormat])}>{(resetAction) => (
          <div className="tuning-option-row">
            <div className="tuning-option-row__meta">
              <div className="tuning-option-row__header">
                <label htmlFor={`${id}-reasoning-format`} className="tuning-option-row__label"><TuningOptionLabel fieldKey="reasoning_format" label={t("ui.reasoningFormat")} /></label>
              </div>
              <span id={`${id}-reasoning-format-hint`} className="tuning-option-row__hint">{help.reasoningFormat}</span>
            </div>
            <div className="tuning-option-row__control">
              <CustomSelect
                id={`${id}-reasoning-format`}
                ariaDescribedBy={`${id}-reasoning-format-hint`}
                value={cfg.reasoning_format}
                options={optionsWithCurrentValue(cfg.reasoning_format, [
                  { value: "auto", label: "auto" },
                  { value: "none", label: "none" },
                  { value: "deepseek", label: "deepseek" },
                  { value: "deepseek-legacy", label: "deepseek-legacy" },
                ])}
                onChange={(val) => updateServerText("reasoning_format", val)}
                disabled={disabled}
                className="w-full"
              />
            </div>
            {resetAction && <div className="tuning-option-row__action">{resetAction}</div>}
          </div>
        )}</TuningDefaultField>
        <TuningDefaultField
          fieldKey="reasoning_preserve"
          label={t("ui.reasoningPreserve")}
          searchText={serverTextSearchText(t, "reasoning_preserve", [t("ui.reasoningPreserve"), help.reasoningPreserve])}
          inactiveReason={preserveRelevance.inactiveReason}
        >{(resetAction) => (
          <div className="tuning-option-row">
            <div className="tuning-option-row__meta">
              <div className="tuning-option-row__header">
                <label htmlFor={`${id}-reasoning-preserve`} className="tuning-option-row__label"><TuningOptionLabel fieldKey="reasoning_preserve" label={t("ui.reasoningPreserve")} /></label>
              </div>
              <span id={`${id}-reasoning-preserve-hint`} className="tuning-option-row__hint">{help.reasoningPreserve}</span>
            </div>
            <div className="tuning-option-row__control">
              <CustomSelect
                id={`${id}-reasoning-preserve`}
                ariaDescribedBy={`${id}-reasoning-preserve-hint`}
                value={cfg.reasoning_preserve}
                options={optionsWithCurrentValue(cfg.reasoning_preserve, [
                  { value: "auto", label: cfg.reasoning_preserve === 'auto' ? preserveDefault : `${t("ui.templateDefault")} · ${preserveDefault}` },
                  { value: "on", label: "on" },
                  { value: "off", label: "off" },
                ])}
                onChange={(val) => updateServerText("reasoning_preserve", val)}
                disabled={disabled}
                className="w-full"
              />
            </div>
            {resetAction && <div className="tuning-option-row__action">{resetAction}</div>}
          </div>
        )}</TuningDefaultField>
        {!requestReadOnly && (
          <TuningDefaultField
            fieldKey="reasoning_effort"
            label={t("ui.reasoningEffort")}
            searchText={`reasoning_effort --reasoning-effort ${t("ui.reasoningEffort")} ${help.reasoningEffort}`}
            inactiveReason={effortRelevance.inactiveReason}
          >{(resetAction) => (
            <div className="tuning-option-row">
              <div className="tuning-option-row__meta">
                <div className="tuning-option-row__header">
                  <label htmlFor={`${id}-reasoning-effort`} className="tuning-option-row__label"><TuningOptionLabel fieldKey="reasoning_effort" label={t("ui.reasoningEffort")} /></label>
                  <span className="tuning-option-apply-time">{t("ui.serverAndRequest")}</span>
                </div>
                <span id={`${id}-reasoning-effort-hint`} className="tuning-option-row__hint">{help.reasoningEffort}</span>
              </div>
              <div className="tuning-option-row__control">
                <CustomSelect
                  id={`${id}-reasoning-effort`}
                  ariaDescribedBy={`${id}-reasoning-effort-hint`}
                  value={cfg.reasoning_effort}
                  options={optionsWithCurrentValue(cfg.reasoning_effort, [
                    { value: "default", label: cfg.reasoning_effort === 'default' ? effortDefault : `default · ${effortDefault}` },
                    { value: "none", label: "none" },
                    { value: "minimal", label: "minimal" },
                    { value: "low", label: "low" },
                    { value: "medium", label: "medium" },
                    { value: "high", label: "high" },
                    { value: "xhigh", label: "xhigh" },
                    { value: "max", label: "max" },
                  ])}
                  onChange={(val) => updateReasoningEffort(val)}
                  disabled={disabled || requestReadOnly}
                  className="w-full"
                />
              </div>
              {resetAction && <div className="tuning-option-row__action">{resetAction}</div>}
            </div>
          )}</TuningDefaultField>
        )}
        <NumericFieldGrid fields={REASONING_FIELDS} cfg={cfg} drafts={numericDrafts} disabled={disabled} onChange={onNumericChange} onCommit={onNumericCommit} />
        <TuningDefaultField
          fieldKey="reasoning_budget_message"
          label={t("ui.budgetMessageLabel")}
          searchText={serverTextSearchText(t, "reasoning_budget_message", [t("ui.budgetMessageLabel"), help.reasoningBudgetMessage])}
          inactiveReason={budgetMessageRelevance.inactiveReason}
        >{(resetAction) => (
          <div className="tuning-option-row">
            <div className="tuning-option-row__meta">
              <div className="tuning-option-row__header">
                <label htmlFor={`${id}-reasoning-budget-message`} className="tuning-option-row__label"><TuningOptionLabel fieldKey="reasoning_budget_message" label={t("ui.budgetMessageLabel")} /></label>
              </div>
              <span id={`${id}-reasoning-budget-message-hint`} className="tuning-option-row__hint">{help.reasoningBudgetMessage}</span>
            </div>
            <div className="tuning-option-row__control">
              <input
                id={`${id}-reasoning-budget-message`}
                aria-describedby={`${id}-reasoning-budget-message-hint`}
                value={reasoningBudgetMessageValue}
                onChange={(event) => onReasoningBudgetMessageChange(event.target.value)}
                onBlur={(event) => onReasoningBudgetMessageCommit(event.currentTarget.value)}
                onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
                disabled={disabled}
                placeholder={`${t("ui.optional")} · ${budgetMessageDefault}`}
                className="app-input"
              />
            </div>
            {resetAction && <div className="tuning-option-row__action">{resetAction}</div>}
          </div>
        )}</TuningDefaultField>
      </div>
    </section>
  );
}
