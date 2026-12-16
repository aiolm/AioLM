import { useEffect, useId, useRef, useState } from 'react';
import type { AppConfig } from '@/shared/api/types';
import {
  runtimeHelpAccept,
  runtimeHelpCancelSelected,
  runtimeHelpDiscoverSelected,
  runtimeHelpTarget,
  pickRuntimePath,
  type EffectiveSchema,
  type HelpReport,
  type HelpRequest,
  type HelpTarget,
  type RuntimeDescriptor,
} from '@/shared/api';
import { useI18n } from '@/shared/i18n/i18n';
import { runtimeOptionsCopy } from '@/shared/i18n/copy/runtimeOptionsCopy';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import { LocalTaskCancelButton } from '@/shared/components/tasks/TaskCancellation';
import ProgressBar from '@/shared/components/display/ProgressBar';
import { finishTask, registerTask, updateTask } from '@/shared/state/taskRegistry';
import { helpSummary } from '../../lib/schema/helpSummary';
import RuntimeArgumentList from './RuntimeArgumentList';
import { entrypointCopy } from '../../copy/entrypointCopy';
import RuntimeSchemaChanges from './RuntimeSchemaChanges';
import HelpTextSettings, { type HelpTextChoice } from './HelpTextSettings';
import { errorMessage } from '@/shared/api/errors';
import { isIpcErrorKind } from '@/shared/api/ipcError';
import { sensitiveStaticIndices } from '@/shared/runtime/schema/sensitiveEntryTokens';

/** Discover, review and accept the selected runtime's help. Help runs only on
 * the explicit button; acceptance pins this exact runtime build. */
export default function RuntimeHelpReview({ cfg, effective, disabled, onAccepted, draftPrefixSecrets, compact = false, actionLabel, notice }: {
  cfg: AppConfig;
  effective: EffectiveSchema;
  disabled: boolean;
  onAccepted: () => void;
  compact?: boolean;
  actionLabel?: string;
  notice?: string;
  /** Unsaved draft secret prefix indices from the positional layout sibling.
   * Display-only, same sourced rule; never persisted or applied to launch. */
  draftPrefixSecrets?: Iterable<number>;
}) {
  const { locale, t } = useI18n();
  const copy = runtimeOptionsCopy[locale];
  const id = useId();
  const taskId = `runtime-help-review-${id}`;
  const [target, setTarget] = useState<HelpTarget | null>(null);
  const [targetAttempt, setTargetAttempt] = useState(0);
  const [targetLoading, setTargetLoading] = useState(true);
  const [extra, setExtra] = useState<string[]>([]);
  const [workingDirectory, setWorkingDirectory] = useState('');
  const [textChoice, setTextChoice] = useState<HelpTextChoice>({});
  const [busy, setBusy] = useState(false);
  const [accepting, setAccepting] = useState(false);
  const [error, setError] = useState('');
  const [found, setFound] = useState<[HelpReport, RuntimeDescriptor] | null>(null);
  const [request, setRequest] = useState<HelpRequest | null>(null);
  const generation = useRef(0);
  const pending = useRef<AppConfig | null>(null);
  const cancelRequested = useRef(false);
  const recheckButton = useRef<HTMLButtonElement>(null);
  const retryFocus = useRef<string | null>(null);
  const targetBinding = `${cfg.active_provider}:${cfg.active_runtime}:${cfg.active_backend}:${cfg.active_build}`;
  const cfgRef = useRef(cfg); cfgRef.current = cfg;
  useEffect(() => {
    let active = true;
    setTarget(null); setFound(null); setError(''); setBusy(false); setAccepting(false); setRequest(null);
    setTargetLoading(true);
    void runtimeHelpTarget(cfgRef.current).then(next => {
      if (!active) return;
      setTarget(next);
      setExtra(next.request.args.slice(next.prefix.length));
      setWorkingDirectory(next.request.working_directory ?? next.accepted?.working_directory ?? '');
      setTextChoice({ ...(next.request.encoding ? { encoding: next.request.encoding } : {}),
        ...(next.request.locale ? { locale: next.request.locale } : {}) });
    }).catch(cause => { if (active) setError(errorMessage(cause)); })
      .finally(() => { if (active) setTargetLoading(false); });
    return () => {
      active = false;
      generation.current += 1;
      if (pending.current) {
        void runtimeHelpCancelSelected(pending.current).catch(() => undefined);
        finishTask(taskId, 'cancelled');
      }
      pending.current = null;
    };
    // The target depends only on the selected runtime identity.
  }, [cfg.active_provider, cfg.active_runtime, cfg.active_backend, cfg.active_build, targetAttempt, taskId]);
  useEffect(() => {
    if (target && !targetLoading && retryFocus.current === targetBinding) {
      retryFocus.current = null;
      recheckButton.current?.focus();
    }
  }, [target, targetLoading, targetBinding]);
  const state = effective.help_state;
  const status = state === 'current' ? copy.helpCurrent : state === 'stale' ? copy.helpStale : state === 'unchecked' ? copy.helpUnchecked : copy.helpNone;
  const discover = async () => {
    if (disabled || !target || busy || accepting) return;
    const next: HelpRequest = target.fixed ? { ...target.request } : {
      ...target.request,
      program: target.request.program ?? null,
      args: [...target.prefix, ...extra],
      scope: target.request.scope,
    };
    delete next.encoding; delete next.locale;
    Object.assign(next, textChoice);
    if (workingDirectory.trim()) next.working_directory = workingDirectory.trim();
    else delete next.working_directory;
    const ownGeneration = ++generation.current;
    cancelRequested.current = false;
    pending.current = cfg;
    const current = () => ownGeneration === generation.current;
    setBusy(true); setError(''); setFound(null); setRequest(next);
    registerTask({
      id: taskId, kind: 'runtime', label: copy.helpTitle, interruptible: true,
      cancel: async () => { cancelRequested.current = true; updateTask(taskId, { state: 'cancelling' }); await runtimeHelpCancelSelected(cfg); },
    });
    try {
      const result = await runtimeHelpDiscoverSelected(cfg, next);
      if (!current()) return;
      if (!cancelRequested.current) setFound(result);
      finishTask(taskId, cancelRequested.current ? 'cancelled' : 'completed');
    } catch (cause) {
      if (!current()) return;
      const message = errorMessage(cause);
      // Captured stderr may itself mention cancellation; only the owned user
      // request or the native cancellation result makes this task cancelled.
      const cancelled = cancelRequested.current || isIpcErrorKind(cause, 'cancelled');
      if (!cancelled) setError(message);
      finishTask(taskId, cancelled ? 'cancelled' : 'failed', message);
    } finally {
      if (current()) { pending.current = null; setBusy(false); }
    }
  };
  const accept = async () => {
    if (!found || !request || busy || accepting) return;
    const ownGeneration = ++generation.current;
    setAccepting(true);
    setError('');
    try {
      const accepted = await runtimeHelpAccept(cfg, found[1].fingerprint, request);
      if (ownGeneration !== generation.current) return;
      setFound(null);
      if (accepted?.working_directory) setWorkingDirectory(accepted.working_directory);
      onAccepted();
      if (compact) recheckButton.current?.focus();
    } catch (cause) {
      if (ownGeneration === generation.current) setError(errorMessage(cause));
    } finally {
      if (ownGeneration === generation.current) setAccepting(false);
    }
  };
  const summary = found ? helpSummary(found[1]) : null;
  // Entry prefix tokens a known-sensitive positional slot holds (explicit
  // static role, current or stale supplement, plus unsaved sibling draft
  // roles) stay hidden here exactly as in the positional layout. The program
  // is not a prefix index and is shown.
  const secretPrefix = sensitiveStaticIndices(effective);
  if (draftPrefixSecrets) {
    for (const index of draftPrefixSecrets) {
      if (Number.isInteger(index) && index >= 0) secretPrefix.add(index);
    }
  }
  const commandTokens = target
    ? [target.program, ...target.prefix.map((token, index) => (secretPrefix.has(index) ? '•••' : token))]
    : [];
  const settings = <>
    <p role="status">{status}</p>
    {state === 'stale' && effective.help_detail && <FeedbackBanner tone="warning">{effective.help_detail}</FeedbackBanner>}
    {target && (
      <p className="app-section-hint runtime-help-command">
        {copy.command}: <code className="runtime-help-command__argv">{commandTokens.map(token => JSON.stringify(token)).join(' ')}</code>
      </p>
    )}
    {target && !target.fixed && (
      <RuntimeArgumentList label={entrypointCopy[locale].helpArgs} tokens={extra} disabled={disabled || busy || accepting}
        onChange={next => { setExtra(next); setFound(null); setRequest(null); }} />
    )}
    {target && <div className="mt-3">
      <label htmlFor={`${id}-cwd`}>{copy.workingDirectory}</label>
      <div className="entrypoint-path mt-2">
        <input id={`${id}-cwd`} name="execution-directory" className="app-input" value={workingDirectory}
          disabled={disabled || busy || accepting} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
          aria-describedby={`${id}-cwd-hint`} onChange={event => {
            if (disabled || busy || accepting) return;
            generation.current += 1;
            setWorkingDirectory(event.target.value); setFound(null); setRequest(null); setError('');
          }} />
        <button type="button" className="app-button app-button--secondary" disabled={disabled || busy || accepting}
          onClick={() => {
            if (disabled || busy || accepting) return;
            const ownGeneration = ++generation.current;
            void pickRuntimePath('folder').then(path => {
              if (generation.current !== ownGeneration) return;
              if (!path) return;
              setWorkingDirectory(path); setFound(null); setRequest(null); setError('');
            }).catch(cause => { if (generation.current === ownGeneration) setError(errorMessage(cause)); });
          }}>{copy.chooseDirectory}</button>
      </div>
      <p id={`${id}-cwd-hint`} className="app-section-hint">{copy.workingDirectoryHint}</p>
    </div>}
    {target && <HelpTextSettings value={textChoice} disabled={disabled || busy || accepting} onChange={next => {
      if (disabled || busy || accepting) return;
      generation.current += 1;
      setTextChoice(next); setFound(null); setRequest(null); setError('');
    }} />}
  </>;
  const Container = compact ? 'div' : 'section';
  return (
    <Container className={compact ? undefined : "app-card app-card--tight mt-3"}
      role={compact ? 'group' : undefined}
      aria-label={compact ? actionLabel ?? copy.discover : undefined}
      aria-labelledby={compact ? undefined : `${id}-title`}>
      {!compact && <><h4 id={`${id}-title`}>{copy.helpTitle}</h4>{settings}</>}
      <div className="app-page-actions runtime-help-actions mt-3">
        {compact && notice && <p id={`${id}-notice`} className="runtime-help-notice" role="status">{notice}</p>}
        <button ref={recheckButton} type="button" className="app-button app-button--secondary"
          disabled={!compact && (disabled || busy || accepting || !target)}
          aria-disabled={compact ? disabled || busy || accepting || !target : undefined}
          aria-describedby={compact && notice ? `${id}-notice` : undefined}
          onClick={() => void discover()}>{actionLabel ?? copy.discover}</button>
        {busy && (
          <LocalTaskCancelButton taskId={taskId} onClick={() => { cancelRequested.current = true; updateTask(taskId, { state: 'cancelling' }); void runtimeHelpCancelSelected(cfg).catch(cause => setError(errorMessage(cause))); }}>
            {copy.cancel}
          </LocalTaskCancelButton>
        )}
        {compact && <details className="runtime-help-advanced"><summary>{t('settings.advanced')}</summary>{settings}</details>}
      </div>
      {(busy || accepting) && <ProgressBar label={copy.helpTitle} className="mt-3" />}
      {error && <FeedbackBanner tone="error" action={!target ? {
        label: t('common.retry'), disabled: disabled || targetLoading,
        onClick: () => {
          if (disabled || targetLoading) return;
          retryFocus.current = targetBinding;
          setTargetLoading(true);
          setTargetAttempt(value => value + 1);
        },
      } : undefined}>{error}</FeedbackBanner>}
      {found && summary && (
        <div className="runtime-help-summary mt-3">
          <p>{copy.discovered}: {summary.total} {copy.options}</p>
          {summary.uncertain.length > 0 && (
            <div className="runtime-help-uncertain">
              <p className="runtime-help-uncertain__title">{copy.uncertain}: {summary.uncertain.length}</p>
              <ul className="runtime-help-uncertain__list">
                {summary.uncertain.slice(0, 20).map((flag, index) => (
                  <li key={`${flag}:${index}`}><code>{flag}</code></li>
                ))}
                {summary.uncertain.length > 20 && <li>…</li>}
              </ul>
            </div>
          )}
          <RuntimeSchemaChanges descriptor={found[1]} />
          <details>
            <summary>{copy.rawHelp}</summary>
            <pre className="overflow-auto whitespace-pre-wrap">{[found[0].stdout.clean_text, found[0].stderr.clean_text].filter(Boolean).join('\n')}</pre>
          </details>
          {found[1].help_complete ? (
            <>
              <p className="app-section-hint">{copy.acceptHint}</p>
              <div><button type="button" className="app-button app-button--primary" disabled={disabled || busy || accepting} onClick={() => void accept()}>{copy.accept}</button></div>
            </>
          ) : <FeedbackBanner tone="error">{copy.incomplete}</FeedbackBanner>}
        </div>
      )}
    </Container>
  );
}
