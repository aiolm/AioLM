import { createContext, useContext, type ReactNode } from "react";
import type { AppConfig } from "../../shared/api/types";
import { useI18n } from "../../shared/i18n/i18n";
import { hasChatOverride, usesRuntimeDefault } from "../../shared/config/tuningDefaults";
import TuningOptionMetadata, { TuningOptionLabel } from './TuningOptionMetadata';
import { matchesOptionFilter, OptionFilterContext } from './OptionFilterContext';

export const TuningDefaultsContext = createContext<{
  cfg: AppConfig;
  disabled: boolean;
  reset: (key: string) => void;
  activeDraftKeys?: ReadonlySet<string>;
} | null>(null);

/**
 * Keeps controls editable while showing whether their value follows the runtime.
 * A render callback receives the reset button so the field can place it in its
 * own action track; below the metadata it read as the next setting's action.
 */
export default function TuningDefaultField({ fieldKey, label, children, request = false, searchText, inactiveReason, hideWhenInactive = false, keepVisible = false }: {
  fieldKey: string; label: string; children: ReactNode | ((resetAction: ReactNode) => ReactNode);
  request?: boolean; searchText?: string; inactiveReason?: string; hideWhenInactive?: boolean; keepVisible?: boolean;
}) {
  const context = useContext(TuningDefaultsContext);
  const query = useContext(OptionFilterContext);
  const { t } = useI18n();
  const hasQuery = Boolean(query.trim());
  const matched = !searchText || matchesOptionFilter(query, searchText);
  const queryMatched = hasQuery && Boolean(searchText) && matchesOptionFilter(query, searchText);
  const hasActiveDraft = context?.activeDraftKeys?.has(fieldKey) ?? false;
  const isHidden = !matched || Boolean(hideWhenInactive && inactiveReason && !keepVisible && !hasActiveDraft && !queryMatched);
  const resetLabel = t("ui.runtimeDefaultResetField", { label });
  const inherited = !context ? false : request ? !hasChatOverride(context.cfg, fieldKey) : usesRuntimeDefault(context.cfg, fieldKey);
  const resetAction = context && <button type="button" className="app-icon-button app-icon-button--sm" disabled={context.disabled}
    aria-label={resetLabel} title={resetLabel} onClick={() => context.reset(fieldKey)}>
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" />
    </svg>
  </button>;
  const content = typeof children === "function"
    ? children(resetAction)
    : <><div className="tuning-field-title"><TuningOptionLabel fieldKey={fieldKey} label={label} />{resetAction}</div>{children}</>;
  const inactiveNote = !isHidden && inactiveReason
    ? <p className="tuning-option-inactive-note" data-inactive-note={fieldKey}>{inactiveReason}</p>
    : null;
  if (!context) {
    return (
      <div className="tuning-default-field" data-default-field={fieldKey} hidden={isHidden || undefined}>
        <div className="tuning-default-field__content">{content}</div>
        {inactiveNote}
        <TuningOptionMetadata fieldKey={fieldKey} showIdentifier={false} />
      </div>
    );
  }
  const value = request
    ? (context.cfg.chat_options as Record<string, unknown> | undefined)?.[fieldKey]
    : (context.cfg as unknown as Record<string, unknown>)[fieldKey];
  return (
    <div className="tuning-default-field" data-default-field={fieldKey} hidden={isHidden || undefined}>
      <div className="tuning-default-field__content">
      {content}
      </div>
      {inactiveNote}
      <TuningOptionMetadata fieldKey={fieldKey} inherited={inherited} value={value} showIdentifier={false} />
    </div>
  );
}
