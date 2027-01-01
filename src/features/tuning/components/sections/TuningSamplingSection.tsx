import { useContext, useRef, useState, type Dispatch, type FocusEvent, type SetStateAction } from "react";
import type { AppConfig } from "@/shared/api/types";
import type { UnifiedKey, TranslationVars } from "@/shared/i18n/i18nUnified";
import { useI18n } from "@/shared/i18n/i18n";
import { tuningHelp } from "../../copy/tuningHelp";
import { hasChatOverride } from "@/shared/config/tuning/tuningDefaults";
import NumericFieldGrid from "../fields/NumericFieldGrid";
import { ADVANCED_SAMPLING_FIELDS, chatOptionValue, SAMPLING_FIELDS, tuningFieldSearchText, type ChatOptionField, type NumericField, type NumericKey } from "../../lib/tuningFields";
import TuningChatOptionField from "../fields/TuningChatOptionField";
import TuningSamplerChain from "../TuningSamplerChain";
import TuningDefaultField, { TuningDefaultsContext } from "../fields/TuningDefaultField";
import { TuningOptionsContext } from "../fields/TuningOptionMetadata";
import { matchesOptionFilter, OptionFilterContext } from "../OptionFilterContext";
import { samplerOptionRelevance } from "../../lib/tuningRelevance";

interface Props {
  t: (key: UnifiedKey, vars?: TranslationVars) => string;
  cfg: AppConfig;
  disabled: boolean;
  numericDrafts: Partial<Record<NumericKey, string>>;
  onNumericChange: (key: NumericKey, value: string) => void;
  onNumericCommit: (field: NumericField, value: string) => void;
  chatOptionDrafts: Record<string, string>;
  setChatOptionDrafts: Dispatch<SetStateAction<Record<string, string>>>;
  chatOptionSelectModes: Record<string, "select" | "custom">;
  setChatOptionSelectModes: Dispatch<SetStateAction<Record<string, "select" | "custom">>>;
  onChatOptionCommit: (field: ChatOptionField, value: string) => void;
  samplerChain: readonly string[];
  onSamplerChainChange: (samplers: string[]) => void;
  /** Quick view keeps the three common sampling controls visible only. */
  showAdvanced?: boolean;
  draftMode?: boolean;
  advancedOpen?: boolean;
  onAdvancedOpenChange?: (open: boolean) => void;
}

const FOCUSED_ZERO_PARENTS = new Set(["dry_multiplier", "dynatemp_range", "xtc_probability"]);

export default function TuningSamplingSection({
  t, cfg, disabled, numericDrafts, onNumericChange, onNumericCommit,
  chatOptionDrafts, setChatOptionDrafts, chatOptionSelectModes, setChatOptionSelectModes, onChatOptionCommit,
  showAdvanced = true,
  samplerChain, onSamplerChainChange,
  draftMode = false,
  advancedOpen, onAdvancedOpenChange,
}: Props) {
  const { locale } = useI18n();
  const runtime = useContext(TuningOptionsContext);
  const rawCfg = useContext(TuningDefaultsContext)?.cfg ?? cfg;
  const query = useContext(OptionFilterContext);
  const hasQuery = Boolean(query.trim());
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const manualOpen = advancedOpen ?? uncontrolledOpen;
  const setManualOpen = (next: boolean | ((current: boolean) => boolean)) => {
    const resolved = typeof next === "function" ? next(manualOpen) : next;
    if (onAdvancedOpenChange) onAdvancedOpenChange(resolved);
    else setUncontrolledOpen(resolved);
  };
  const [focusedParent, setFocusedParent] = useState<string | null>(null);
  const frozenParentsRef = useRef<Record<string, number>>({});
  if (focusedParent && FOCUSED_ZERO_PARENTS.has(focusedParent)) {
    const parentField = ADVANCED_SAMPLING_FIELDS.find(item => item.key === focusedParent);
    if (parentField) {
      const currentValue = chatOptionValue(hasChatOverride(rawCfg, focusedParent) ? rawCfg : cfg, parentField);
      if (currentValue > 0 || frozenParentsRef.current[focusedParent] === undefined) {
        frozenParentsRef.current[focusedParent] = currentValue;
      }
    }
  }
  const activeFrozen = focusedParent && frozenParentsRef.current[focusedParent] !== undefined
    ? { [focusedParent]: frozenParentsRef.current[focusedParent] }
    : undefined;
  const handleSamplingFocusCapture = (event: FocusEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || target.type !== "number") return;
    const parentKey = ADVANCED_SAMPLING_FIELDS.find(field => target.id.endsWith(`-${field.key}`) && FOCUSED_ZERO_PARENTS.has(field.key))?.key;
    if (!parentKey) return;
    const parentField = ADVANCED_SAMPLING_FIELDS.find(item => item.key === parentKey)!;
    frozenParentsRef.current[parentKey] = chatOptionValue(hasChatOverride(rawCfg, parentKey) ? rawCfg : cfg, parentField);
    setFocusedParent(parentKey);
  };
  const handleSamplingBlurCapture = (event: FocusEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || target.type !== "number") return;
    const parentKey = ADVANCED_SAMPLING_FIELDS.find(field => target.id.endsWith(`-${field.key}`) && FOCUSED_ZERO_PARENTS.has(field.key))?.key;
    if (!parentKey) return;
    delete frozenParentsRef.current[parentKey];
    setFocusedParent(current => (current === parentKey ? null : current));
  };
  const relevanceFor = (key: string) =>
    samplerOptionRelevance(rawCfg, key, runtime.options, runtime.verified, locale, cfg, activeFrozen);
  const samplersRelevance = relevanceFor("samplers");
  const samplerSearchText = `samplers --samplers ${t("ui.samplerChain")} ${t("extra.samplerChainTitle")} ${tuningHelp[locale].samplerChain}`;
  const hasBasicMatch = SAMPLING_FIELDS.some(field => matchesOptionFilter(query, tuningFieldSearchText(t, field)))
    || (showAdvanced && matchesOptionFilter(query, samplerSearchText));
  const hasAdvancedMatch = showAdvanced && ADVANCED_SAMPLING_FIELDS.some(field =>
    matchesOptionFilter(query, tuningFieldSearchText(t, field)),
  );
  const disclosureOpen = hasQuery ? hasAdvancedMatch : manualOpen;
  const [advancedVisited, setAdvancedVisited] = useState(() => disclosureOpen);
  if (disclosureOpen && !advancedVisited) setAdvancedVisited(true);
  return (
    <section className="tuning-section tuning-section--sampling">
      <p className="app-section-hint mb-3" hidden={hasQuery || undefined}>{t("ui.samplingHint")}</p>
      <div className="tuning-field-list" hidden={(hasQuery && !hasBasicMatch) || undefined}>
        <NumericFieldGrid
          fields={SAMPLING_FIELDS}
          cfg={cfg}
          drafts={numericDrafts}
          disabled={disabled}
          onChange={onNumericChange}
          onCommit={onNumericCommit}
          fieldRelevance={relevanceFor}
        />
        {showAdvanced && (
          <TuningDefaultField
            fieldKey="samplers"
            label={t("ui.samplerChain")}
            request
            searchText={samplerSearchText}
            inactiveReason={samplersRelevance.inactiveReason}
          >
            {(resetAction) => <TuningSamplerChain samplers={samplerChain} disabled={disabled} onChange={onSamplerChainChange} headerAction={resetAction} />}
          </TuningDefaultField>
        )}
      </div>

      {showAdvanced && (
        <details
          className="tuning-disclosure mt-3"
          open={disclosureOpen}
          hidden={(hasQuery && !hasAdvancedMatch) || undefined}
          onToggle={(event) => {
            if (!hasQuery) setManualOpen(event.currentTarget.open);
          }}
        >
          <summary
            className="text-sm font-medium text-text"
            onClick={(event) => {
              event.preventDefault();
              if (!hasQuery) setManualOpen((current) => !current);
            }}
          >
            {t("extra.moreSampling")}
          </summary>
          {advancedVisited && (
            <div hidden={!disclosureOpen || undefined}>
              <p className="app-section-hint mb-3 mt-2" hidden={hasQuery || undefined}>{t("ui.advancedSamplingHint")}</p>
              <div className="tuning-field-list" onFocusCapture={handleSamplingFocusCapture} onBlurCapture={handleSamplingBlurCapture}>
                {ADVANCED_SAMPLING_FIELDS.map((field) => {
                  const relevance = relevanceFor(field.key);
                  return (
                    <TuningChatOptionField
                      key={field.key}
                      cfg={cfg}
                      field={field}
                      t={t}
                      disabled={disabled}
                      chatOptionDrafts={chatOptionDrafts}
                      setChatOptionDrafts={setChatOptionDrafts}
                      chatOptionSelectModes={chatOptionSelectModes}
                      setChatOptionSelectModes={setChatOptionSelectModes}
                      onCommit={onChatOptionCommit}
                      inactiveReason={relevance.inactiveReason}
                      hideWhenInactive={relevance.hideWhenInactive}
                      keepVisible={relevance.keepVisible}
                    />
                  );
                })}
              </div>
            </div>
          )}
        </details>
      )}
      {!draftMode && <div className="mt-5 text-xs text-text-muted">{t("extra.savedNextMessage")}</div>}
    </section>
  );
}
