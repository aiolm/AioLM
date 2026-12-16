import { memo, useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { AppConfig } from '@/shared/api/types';
import { useI18n } from '@/shared/i18n/i18n';
import { parseChatOptions } from '@/shared/config/tuning/tuningValidation';
import { getOptionOccurrences, managedServerOption, replaceServerOption, serverArgsFromText, serverArgsToText, serverOptionChoices, serverOptionMatches, type ServerOption } from '@/shared/config/server-options/serverOptions';
import { modelSettingsCopy } from '@/shared/i18n/copy/modelSettingsCopy';
import type { DraftPatch } from './DraftTuningEditor';
import { advancedOptionDescription, advancedSettingsHelp } from '../../copy/advancedSettingsHelp';
import { serverDefaultInfo, type DefaultValueInfo } from '@/shared/config/server-options/defaultValueDisplay';
import DefaultValue from '../DefaultValue';
import { CustomSelect } from '@/shared/components/controls/CustomSelect';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import Switch from '@/shared/components/controls/Switch';
import { controlChoiceCopy } from '@/shared/i18n/copy/controlChoiceCopy';

const EXCLUDED = new Set(['--help', '--version', '--cache-list', '--completion-bash', '--list-devices']);
/**
 * How many option rows are put on screen at once.
 *
 * A runtime reports around 255 of them. Rendering every one built a subtree of
 * several thousand nodes that stayed mounted for the life of the dialog, and the
 * browser then re-ran style and layout over all of it on each keystroke and each
 * focus change — the work was never in the filtering, it was in the DOM. The
 * search field above the list is how the rest are reached.
 */
const VISIBLE_LIMIT = 40;

type Occurrence = { flag: string; values: string[] };
type Help = (typeof advancedSettingsHelp)['en'];

/**
 * One runtime option.
 *
 * Memoized, and given only values that stay identical while other fields change:
 * the list is the runtime's whole option set, and re-rendering all of it on every
 * keystroke anywhere in the dialog was what made typing here stutter.
 */
const AdvancedOptionRow = memo(function AdvancedOptionRow({
  option, description, choices, value, checked, disabled, idPrefix, help, enabledLabel, defaultInfo, onSet, onDraft, onInvalid,
}: {
  option: ServerOption; description: string; choices: string[]; value: string; checked: boolean;
  disabled: boolean; idPrefix: string; help: Help; enabledLabel: string; defaultInfo: DefaultValueInfo;
  onSet: (option: ServerOption, entries: Occurrence[]) => void;
  onDraft: (id: string, raw: string) => void;
  onInvalid: (key: string, invalid: boolean) => void;
}) {
  const descriptionId = `${idPrefix}-${option.id}-description`;
  const formatId = `${idPrefix}-${option.id}-format`;
  const defaultId = `${idPrefix}-${option.id}-default`;
  const describedBy = `${descriptionId} ${formatId} ${defaultId}`;
  const placeholder = option.arity === 0 ? undefined : `${option.argument} · ${defaultInfo.value}`;
  const edit = (raw: string) => {
    onDraft(option.id, raw);
    const values = option.arity === 1 ? [raw] : raw.trim().split(/\s+/);
    const valid = !raw || values.length === option.arity;
    onInvalid(option.id, !valid);
    if (valid) onSet(option, raw ? [{ flag: option.id, values }] : []);
  };
  const switchId = `${idPrefix}-${option.id}-enabled`;
  // A configured option starts expanded to show its value; editing it later never collapses the row.
  const [initiallyOpen] = useState(checked);
  const wide = option.arity > 1 || /\b(?:PATH|FNAME|FILE|DIR|JSON)\b/.test(option.argument) || value.includes('\n');
  return <div className={`model-settings-option${wide ? ' model-settings-option--wide' : ''}`}><details open={initiallyOpen}><summary><code className="schema-option__name" title={option.signature}>{option.id}</code></summary>
    {option.arity === 0
      ? <div className="model-settings-option-toggle"><Switch id={switchId} aria-describedby={describedBy} checked={checked} disabled={disabled}
          onChange={enabled => onSet(option, enabled ? [{ flag: option.id, values: [] }] : [])} /><label htmlFor={switchId}><span className="sr-only">{option.id}</span> {enabledLabel}</label></div>
      : <label><span className="sr-only">{option.id}</span>{choices.length > 0
          ? <CustomSelect className="w-full" aria-describedby={describedBy} value={value} disabled={disabled} placeholder={placeholder}
              options={choices.map(choice => ({ value: choice, label: choice }))} onChange={edit} onInputChange={edit} />
          : <input className="app-input" aria-describedby={describedBy} value={value} disabled={disabled}
              placeholder={placeholder} onChange={event => edit(event.target.value)} />}</label>}
  </details><p className="app-section-hint whitespace-pre-line break-words"><span id={descriptionId}>{description}</span>
    <span id={formatId} className="model-settings-option-format">{option.arity === 0 ? help.toggle : option.arity === 1 ? help.single : help.multiple}
      {choices.length > 0 && <span className="model-settings-option-choices">{help.choices}: {choices.join(', ')}.</span>}</span>
    <span id={defaultId} className="model-settings-option-default"><DefaultValue info={defaultInfo} /></span>
  </p></div>;
});

export default function DraftAdvancedEditor({ cfg, options, verified = false, disabled, benchmark, onChange, onInvalid }: {
  cfg: AppConfig; options: readonly ServerOption[]; verified?: boolean; disabled: boolean; benchmark: boolean; onChange: DraftPatch; onInvalid: (key: string, invalid: boolean) => void;
}) {
  const { locale, t } = useI18n();
  const id = useId();
  const copy = modelSettingsCopy[locale];
  const help = advancedSettingsHelp[locale];
  const choice = controlChoiceCopy[locale];
  const [direct, setDirect] = useState(false);
  const [invalidFields, setInvalidFields] = useState<ReadonlySet<string>>(new Set());
  const [args, setArgs] = useState<string | null>(null);
  const [chat, setChat] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [query, setQuery] = useState('');
  const [optionDrafts, setOptionDrafts] = useState<Record<string, string>>({});
  // Held in refs so the row callbacks keep one identity: props that change every
  // render defeat the memo above, which is the whole point of it.
  const argsRef = useRef(cfg.server_args); argsRef.current = cfg.server_args;
  const changeRef = useRef(onChange); changeRef.current = onChange;
  const invalidRef = useRef(onInvalid); invalidRef.current = onInvalid;
  const invalidFieldsRef = useRef(invalidFields); invalidFieldsRef.current = invalidFields;
  useEffect(() => () => {
    for (const key of invalidFieldsRef.current) invalidRef.current(key, false);
  }, []);
  const sourceRef = useRef({ args: cfg.server_args, chat: cfg.chat_options });
  const emittedArgs = useRef<string[] | null>(null);
  const emittedChat = useRef<AppConfig['chat_options'] | null>(null);

  // Translating a description and scanning it for documented values is the
  // expensive part, and it depends on the runtime's option set, not on typing.
  const catalogue = useMemo(() => options
    .filter(option => !managedServerOption(option) && !EXCLUDED.has(option.id))
    .map(option => {
      const description = advancedOptionDescription(option, locale, t);
      return { option, description, choices: serverOptionChoices(option), defaultInfo: serverDefaultInfo(option, options, verified, locale), inheritedInfo: serverDefaultInfo(option, options, verified, locale, { selected: true }), haystack: { ...option, description: `${option.description} ${description}` } };
    }), [options, verified, locale, t]);

  // Searching stays off the keystroke's critical path; the field itself never waits.
  const search = useDeferredValue(query);
  const matching = useMemo(() => catalogue.filter(entry => serverOptionMatches(entry.haystack, search)), [catalogue, search]);
  const visible = matching.length > VISIBLE_LIMIT ? matching.slice(0, VISIBLE_LIMIT) : matching;
  const stored = useMemo(() => new Map(visible.map(entry => [entry.option.id, getOptionOccurrences(cfg.server_args, entry.option)])), [visible, cfg.server_args]);

  const setOption = useCallback((option: ServerOption, entries: Occurrence[]) => {
    setArgs(null);
    const server_args = replaceServerOption(argsRef.current, option, entries);
    emittedArgs.current = server_args;
    changeRef.current({ server_args });
  }, []);
  const draftOption = useCallback((optionId: string, raw: string) => {
    setOptionDrafts(previous => ({ ...previous, [optionId]: raw }));
  }, []);
  const markInvalid = useCallback((key: string, invalid: boolean) => {
    setInvalidFields(previous => { const next = new Set(previous); if (invalid) next.add(key); else next.delete(key); return next; });
    invalidRef.current(key, invalid);
  }, []);

  // A parent's echo keeps the user's formatting. Only a different source value
  // replaces a buffer; guided drafts are scoped to their own option occurrences.
  useEffect(() => {
    const previous = sourceRef.current;
    sourceRef.current = { args: cfg.server_args, chat: cfg.chat_options };
    const cleared: string[] = [];
    if (previous.args !== cfg.server_args && JSON.stringify(previous.args) !== JSON.stringify(cfg.server_args)) {
      const own = emittedArgs.current;
      emittedArgs.current = null;
      if (own !== cfg.server_args && JSON.stringify(own) !== JSON.stringify(cfg.server_args)) {
        setArgs(null);
        cleared.push('server_args');
        const replaced = Object.keys(optionDrafts).filter(key => {
          const option = options.find(item => item.id === key);
          if (!option) return true;
          const current = JSON.stringify(getOptionOccurrences(cfg.server_args, option));
          return current !== JSON.stringify(getOptionOccurrences(previous.args, option))
            && (!own || current !== JSON.stringify(getOptionOccurrences(own, option)));
        });
        if (replaced.length) {
          setOptionDrafts(drafts => {
            const next = { ...drafts };
            for (const key of replaced) delete next[key];
            return next;
          });
          cleared.push(...replaced);
        }
      }
    }
    if (previous.chat !== cfg.chat_options && JSON.stringify(previous.chat) !== JSON.stringify(cfg.chat_options)) {
      const own = emittedChat.current;
      emittedChat.current = null;
      if (own !== cfg.chat_options && JSON.stringify(own) !== JSON.stringify(cfg.chat_options)) {
        setChat(null);
        cleared.push('chat_options');
      }
    }
    if (cleared.length) {
      for (const key of cleared) if (invalidFields.has(key)) markInvalid(key, false);
      setErrors(previousErrors => {
        const next = { ...previousErrors };
        for (const key of cleared) delete next[key];
        return next;
      });
    }
  }, [cfg.server_args, cfg.chat_options, options, optionDrafts, invalidFields, markInvalid]);
  const switchMode = (next: boolean) => {
    if (disabled || invalidFields.size > 0) return;
    setDirect(next); setOptionDrafts({}); setArgs(null); setChat(null);
  };

  return <div className="model-settings-fields">
    <div role="group" aria-label={choice.editor} className="model-settings-segmented">
      <button type="button" className="app-button app-button--secondary" aria-pressed={!direct} disabled={disabled || invalidFields.size > 0} onClick={() => switchMode(false)}>{choice.guided}</button>
      <button type="button" className="app-button app-button--secondary" aria-pressed={direct} disabled={disabled || invalidFields.size > 0} onClick={() => switchMode(true)}>{choice.direct}</button>
    </div>
    {invalidFields.size > 0 && <p role="status" className="app-section-hint">{choice.fixBeforeSwitch}</p>}
    {Object.entries(errors).filter(([, message]) => message).map(([key, message]) => <FeedbackBanner key={key} tone="error">{message}</FeedbackBanner>)}
    {direct ? <><div><label htmlFor={`${id}-args`}>{copy.rawArgs}</label>
    <textarea id={`${id}-args`} aria-describedby={`${id}-args-help`} aria-invalid={invalidFields.has('server_args')} className="app-textarea font-mono" rows={6} spellCheck={false} disabled={disabled} value={args ?? serverArgsToText(cfg.server_args, options)} onChange={event => {
      const raw = event.target.value; setArgs(raw);
      try { const server_args = serverArgsFromText(raw, options); emittedArgs.current = server_args; onChange({ server_args }); markInvalid('server_args', false); setErrors(previous => ({ ...previous, server_args: '' })); }
      catch (cause) { markInvalid('server_args', true); setErrors(previous => ({ ...previous, server_args: String(cause) })); }
    }} /><p id={`${id}-args-help`} className="app-section-hint">{help.args}</p></div>
    <div><label htmlFor={`${id}-chat`}>{copy.rawChat}</label>
    <textarea id={`${id}-chat`} aria-describedby={`${id}-chat-help`} aria-invalid={invalidFields.has('chat_options')} className="app-textarea font-mono" rows={7} spellCheck={false} disabled={disabled || benchmark} value={chat ?? JSON.stringify(cfg.chat_options, null, 2)} onChange={event => {
      const raw = event.target.value; setChat(raw);
      try { const chat_options = parseChatOptions(raw); emittedChat.current = chat_options; onChange({ chat_options }); markInvalid('chat_options', false); setErrors(previous => ({ ...previous, chat_options: '' })); }
      catch (cause) { markInvalid('chat_options', true); setErrors(previous => ({ ...previous, chat_options: String(cause) })); }
    }} /><p id={`${id}-chat-help`} className="app-section-hint">{benchmark ? copy.benchmarkRequest : help.chat}</p>
    {benchmark && Object.keys(cfg.chat_options).length > 0 && <button type="button" className="app-button app-button--secondary" disabled={disabled} onClick={() => {
      setChat(null); markInvalid('chat_options', false); setErrors(previous => ({ ...previous, chat_options: '' })); emittedChat.current = {}; onChange({ chat_options: emittedChat.current });
    }}>{copy.reset}</button>}</div></> : <>
    <div><h3>{copy.options}</h3><p className="app-section-hint">{help.options}</p></div>
    <div><input className="app-input" type="search" aria-label={copy.optionSearch} aria-describedby={`${id}-search-help`} placeholder={copy.optionSearch} value={query} onChange={event => setQuery(event.target.value)} />
      <p id={`${id}-search-help`} className="app-section-hint">{help.search}</p></div>
    <div className="model-settings-options">{visible.map(({ option, description, choices, defaultInfo, inheritedInfo }) => {
      const occurrences = stored.get(option.id) ?? [];
      return <AdvancedOptionRow key={option.id} option={option} description={description} choices={choices}
        value={optionDrafts[option.id] ?? occurrences.map(item => item.values.join(' ')).join('\n')}
        checked={occurrences.length > 0} disabled={disabled} idPrefix={id} help={help} enabledLabel={copy.enabled} defaultInfo={occurrences.length || optionDrafts[option.id] ? defaultInfo : inheritedInfo}
        onSet={setOption} onDraft={draftOption} onInvalid={markInvalid} />;
    })}{visible.length === 0 && <p className="app-section-hint" role="status">{help.noResults}</p>}
      {matching.length > visible.length && <p className="app-section-hint" role="status">{copy.optionsTruncated.replace('{shown}', String(visible.length)).replace('{total}', String(matching.length))}</p>}</div></>}
  </div>;
}
