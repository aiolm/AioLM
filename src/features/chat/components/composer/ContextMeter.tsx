import { useId, useState, type CSSProperties } from "react";
import ConfirmDialog from "@/shared/components/feedback/ConfirmDialog";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { chatContextMeterCopy, fillContextCopy } from "../../copy/chatContextCopy";
import {
  canSetContextSize, hasSeenContextSizePrompt, markContextSizePromptSeen, MAX_CONTEXT_SIZE, MIN_CONTEXT_SIZE, SUMMARY_THRESHOLD, type ContextLimit,
} from "../../lib/context/contextLimit";

/** Share of the context past which the meter warns that little room is left. */
const DANGER_SHARE = 0.9;

/** `0.1k`, `~4.1k`, `12.3k`, `~262.1k`: rounded to the nearest `0.1k` (100-token) unit with a `0.1k` minimum for positive counts, prefixed with `~` when estimated or when `markRounded` marks a rounded value. */
export function shortTokens(count: number, approximate = false, markRounded = true): string {
  if (!(count > 0)) return `${approximate ? "~" : ""}0.0k`;
  const tenths = Math.max(1, Math.round(count / 100));
  const rounded = markRounded && tenths * 100 !== count;
  return `${approximate || rounded ? "~" : ""}${Math.floor(tenths / 10)}.${tenths % 10}k`;
}

export interface ContextMeterProps {
  locale: Locale;
  /** How much the conversation fills; nothing shows before the first reply. */
  used: number | null;
  /** The engine reports no counts, so `used` was estimated from the text. */
  estimated?: boolean;
  limit: ContextLimit | null;
  /** The count is from another model than the one now selected. */
  stale: boolean;
  autoCompact: boolean;
  /** Stable key for remembering whether a one-time unknown-size prompt was already engaged with. */
  promptKey?: string;
  onSetSize?: (size: number | null) => void;
}

/**
 * How much of the model's context the conversation fills, by the engine's own
 * count for the newest reply, laid out inline as `[tokens] [ring] [percent]`
 * (e.g. `12.3k / 32.8k` + fill ring + `38%`). Past the summary threshold it
 * turns to a warning, and near the end to danger. Where the engine does not
 * report its size, it opens a dialog to set one.
 */
export default function ContextMeter({ locale, used, estimated = false, limit, stale, autoCompact, promptKey, onSetSize }: ContextMeterProps) {
  const copy = chatContextMeterCopy[locale];
  const [editing, setEditing] = useState(false);
  const [dismissedKeys, setDismissedKeys] = useState<string[]>([]);
  if (used === null) return null;
  const share = limit ? used / limit.size : null;
  const percent = share === null ? null : Math.round(share * 100);
  const fill = share === null ? 0 : Math.min(100, Math.max(0, Math.round(share * 1000) / 10));
  const level = share === null ? "normal" : share >= DANGER_SHARE ? "danger" : share >= SUMMARY_THRESHOLD ? "warning" : "normal";
  const editable = !!limit && !!onSetSize && canSetContextSize(limit);
  const key = promptKey ?? "__default__";
  const promptSeen = dismissedKeys.includes(key) || (promptKey ? hasSeenContextSizePrompt(promptKey) : false);
  const promptForSize = editable && estimated && limit.source === "assumed" && !promptSeen;
  const format = new Intl.NumberFormat(locale);
  const usedTemplate = estimated
    ? (limit ? copy.estimatedUsed : copy.estimatedUsedOnly)
    : (limit ? copy.used : copy.usedOnly);
  const details = [
    limit
      ? fillContextCopy(usedTemplate, { used: format.format(used), size: format.format(limit.size), percent: percent ?? 0 })
      : fillContextCopy(usedTemplate, { used: format.format(used) }),
    estimated ? copy.estimated : null,
    limit ? copy.sources[limit.source] : null,
    limit && autoCompact ? fillContextCopy(copy.summary, { percent: Math.round(SUMMARY_THRESHOLD * 100) }) : null,
    stale ? copy.stale : null,
    editable ? (promptForSize ? copy.setSizePrompt : copy.setHint) : null,
  ].filter((line): line is string => line !== null).join("\n");
  const count = shortTokens(used, estimated);
  const tokensText = limit ? `${count} / ${shortTokens(limit.size, false, false)}${limit.source === "assumed" ? "?" : ""}` : count;
  const ringStyle = { "--context-fill": fill } as CSSProperties;
  const content = (
    <>
      <span className="chat-context-meter-tokens">{tokensText}</span>
      {limit && (
        <>
          <span className="chat-context-meter-ring" style={ringStyle} aria-hidden="true" />
          <span className="chat-context-meter-percent">{percent}%</span>
          {promptForSize && <span className="chat-context-meter-action">· {copy.setSizeAction}</span>}
        </>
      )}
    </>
  );
  const className = `chat-context-meter text-xs tabular-nums is-${level}${stale ? " is-stale" : ""}${promptForSize ? " is-prompt" : ""}`;
  const openSizeEditor = () => {
    if (promptForSize) {
      if (promptKey) markContextSizePromptSeen(promptKey);
      setDismissedKeys((current) => current.includes(key) ? current : [...current, key]);
    }
    setEditing(true);
  };
  return (
    <>
      {editable
        ? <button type="button" className={`${className} is-editable`} title={details} aria-label={`${copy.label}: ${details}`} onClick={openSizeEditor}>{content}</button>
        : limit
          ? <span className={className} title={details} aria-label={`${copy.label}: ${details}`} role="meter"
              aria-valuemin={0} aria-valuemax={limit.size} aria-valuenow={Math.min(limit.size, Math.max(0, used))} aria-valuetext={details}>{content}</span>
          : <span className={className} title={details} aria-label={`${copy.label}: ${details}`} role="img">{content}</span>}
      {editing && limit && onSetSize && (
        <ContextSizeDialog locale={locale} limit={limit} onCancel={() => setEditing(false)}
          onSave={(size) => { onSetSize(size); setEditing(false); }} />
      )}
    </>
  );
}

function ContextSizeDialog({ locale, limit, onSave, onCancel }: { locale: Locale; limit: ContextLimit; onSave: (size: number | null) => void; onCancel: () => void }) {
  const copy = chatContextMeterCopy[locale];
  const id = useId();
  const [value, setValue] = useState(limit.source === "user" ? String(limit.size) : "");
  const trimmed = value.trim();
  const size = trimmed === "" ? null : Number(trimmed);
  const valid = size === null || (Number.isSafeInteger(size) && size >= MIN_CONTEXT_SIZE && size <= MAX_CONTEXT_SIZE);
  return (
    <ConfirmDialog
      open
      title={copy.sizeTitle}
      tone="primary"
      confirmLabel={copy.save}
      cancelLabel={copy.cancel}
      confirmDisabled={!valid}
      onConfirm={() => { if (valid) onSave(size); }}
      onCancel={onCancel}
      description={
        <div className="chat-context-size">
          <p>{copy.sizeIntro}</p>
          <label htmlFor={`${id}-size`}>{copy.sizeLabel}</label>
          <input id={`${id}-size`} className="app-input" type="number" inputMode="numeric" min={MIN_CONTEXT_SIZE} max={MAX_CONTEXT_SIZE} step={1}
            value={value} placeholder={String(limit.size)} aria-invalid={!valid} aria-describedby={`${id}-hint`}
            onChange={(event) => setValue(event.target.value)} />
          <p id={`${id}-hint`} className={valid ? "ui-color-faint" : "ui-color-danger"}>{valid ? copy.sizeHint : copy.sizeInvalid}</p>
        </div>
      }
    />
  );
}
