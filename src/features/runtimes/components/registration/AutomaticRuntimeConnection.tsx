import { useEffect, useId, useRef, useState, type Ref } from 'react';
import {
  runtimeAutoCancel, runtimeAutoConnect, runtimeAutoDiscover, runtimeAutoInspect,
  type AutomaticRuntimeResult, type LaunchCommand, type PreparedRuntimeConnection, type RuntimeCandidate,
} from '@/shared/api/runtimeAuto';
import { pickRuntimePath } from '@/shared/api/runtimeHelp';
import { useI18n } from '@/shared/i18n/i18n';
import { runtimeAutoCopy } from '../../copy/runtimeAutoCopy';
import { formatModelLabel, normalizeDisplayText } from '@/shared/lib/displayPaths';
import { finishTask, registerTask, updateTask } from '@/shared/state/taskRegistry';
import DiagnosticDetails, { summarizeDiagnostic } from '@/shared/components/feedback/DiagnosticDetails';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import { LocalTaskCancelButton } from '@/shared/components/tasks/TaskCancellation';
import { isIpcErrorKind } from '@/shared/api/ipcError';

type Phase = 'finding' | 'inspecting' | 'connecting';

function DoneIcon() {
  return <svg aria-hidden="true" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m3.5 8.5 3 3 6-7" /></svg>;
}

/** A discovery result is only a candidate. The backend owns launch decisions,
 * per-model checks and publication; the UI never manufactures a ready adapter
 * and never asks for a model: sessions choose one when they start. */
export default function AutomaticRuntimeConnection({ locked, onConnected, onBusyChange, titleRef }: {
  locked: boolean;
  onConnected: (result: AutomaticRuntimeResult) => void;
  onBusyChange?: (busy: boolean) => void;
  titleRef?: Ref<HTMLHeadingElement>;
}) {
  const { locale } = useI18n();
  const copy = runtimeAutoCopy[locale];
  const id = useId();
  const taskId = `runtime-auto-${id}`;
  const [phase, setPhase] = useState<Phase | null>(null);
  const activePhase = useRef<Phase>('finding');
  const [candidates, setCandidates] = useState<RuntimeCandidate[]>([]);
  const [selected, setSelected] = useState('');
  const [searched, setSearched] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [prepared, setPrepared] = useState<PreparedRuntimeConnection | null>(null);
  // Serving commands the selected program documents, when it lists several.
  const [choices, setChoices] = useState<LaunchCommand[]>([]);
  const [choice, setChoice] = useState('');
  const [error, setError] = useState<{ phase: Phase; message: string } | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const [result, setResult] = useState<AutomaticRuntimeResult | null>(null);
  // '' saves a new engine; an engine ID adds this installation as another
  // version of that connected engine, sharing its profiles.
  const [engine, setEngine] = useState('');
  const [joined, setJoined] = useState(false);
  // Replacing versions this installation reinstalled over is the default.
  const [replace, setReplace] = useState(true);
  const operation = useRef(0);
  const running = useRef(false);
  const cancellation = useRef(false);
  const callbacks = useRef({ onBusyChange, onConnected });
  useEffect(() => { callbacks.current = { onBusyChange, onConnected }; }, [onBusyChange, onConnected]);
  useEffect(() => {
    callbacks.current.onBusyChange?.(phase !== null);
  }, [phase]);
  useEffect(() => () => {
    operation.current += 1;
    if (running.current) {
      void runtimeAutoCancel().catch(() => undefined);
      finishTask(taskId, 'cancelled');
    }
    callbacks.current.onBusyChange?.(false);
  }, [taskId]);

  const cancel = () => {
    if (!running.current || cancellation.current) return;
    const own = operation.current;
    cancellation.current = true;
    updateTask(taskId, { state: 'cancelling' });
    void runtimeAutoCancel().catch(cause => {
      if (running.current && operation.current === own) setError({ phase: activePhase.current, message: cause instanceof Error ? cause.message : String(cause) });
    });
  };

  const execute = async (nextPhase: Phase, work: (current: () => boolean) => Promise<void>) => {
    if (locked || running.current) return;
    const own = ++operation.current;
    const current = () => operation.current === own && !cancellation.current;
    running.current = true;
    cancellation.current = false;
    activePhase.current = nextPhase;
    setError(null); setCancelled(false); setResult(null); setPhase(nextPhase);
    registerTask({ id: taskId, kind: 'runtime', label: copy.title, interruptible: true, cancel });
    try {
      await work(current);
      if (operation.current !== own) return;
      setCancelled(cancellation.current);
      finishTask(taskId, cancellation.current ? 'cancelled' : 'completed');
    } catch (cause) {
      if (operation.current !== own) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      const wasCancelled = cancellation.current || isIpcErrorKind(cause, 'cancelled');
      if (wasCancelled) setCancelled(true);
      else setError({ phase: activePhase.current, message });
      finishTask(taskId, wasCancelled ? 'cancelled' : 'failed', message);
    } finally {
      if (operation.current === own) { running.current = false; setPhase(null); }
    }
  };

  const applyInspection = (next: PreparedRuntimeConnection) => {
    if (next.kind === 'choose_command') {
      setChoices(next.commands ?? []); setChoice(''); setPrepared(null);
      return;
    }
    setPrepared(next);
    setEngine(next.engines?.find(item => item.suggested)?.engine_id ?? '');
    setReplace(true);
  };
  const clearChoices = () => { setChoices([]); setChoice(''); };
  const search = (chooseFolder = false) => execute('finding', async current => {
    let folder: string | undefined;
    if (chooseFolder) {
      const path = await pickRuntimePath('folder');
      if (!path || !current()) return;
      folder = path;
    }
    const found = await runtimeAutoDiscover(folder);
    if (!current()) return;
    setCandidates(found.candidates); setWarnings(found.warnings); setTruncated(found.truncated);
    setSearched(true); setSelected(''); setPrepared(null); clearChoices();
    const [candidate] = found.candidates;
    if (found.candidates.length === 1 && candidate) {
      setSelected(candidate.id);
      // Checking a folder entry runs it (`--help`), so it waits for the user's
      // explicit check; a running server is only probed over its local API.
      if (candidate.source !== 'local_process') return;
      activePhase.current = 'inspecting';
      setPhase('inspecting');
      const next = await runtimeAutoInspect(candidate);
      if (current()) applyInspection(next);
    }
  });
  const inspect = (candidate: RuntimeCandidate, command?: string[]) => execute('inspecting', async current => {
    setSelected(candidate.id); setPrepared(null);
    if (!command) clearChoices();
    const next = await (command ? runtimeAutoInspect(candidate, command) : runtimeAutoInspect(candidate));
    if (current()) applyInspection(next);
  });
  const chooseCandidate = (candidate: RuntimeCandidate) => {
    if (locked || running.current) return;
    setSelected(candidate.id); setPrepared(null); clearChoices();
    setError(null); setCancelled(false); setResult(null);
  };
  const chooseCommand = (key: string) => {
    if (locked || running.current) return;
    setChoice(key); setPrepared(null);
    setError(null); setCancelled(false); setResult(null);
  };
  // An attached server with no listed model has nothing to register.
  const connectable = prepared !== null && (prepared.kind !== 'attached' || prepared.models.length > 0);
  const connect = () => {
    if (!prepared || !connectable) return;
    const connection = prepared;
    const chosen = connection.engines?.find(item => item.engine_id === engine);
    const version = chosen?.engine_id;
    const replacing = replace && (chosen?.replaces?.length ?? 0) > 0;
    return execute('connecting', async current => {
      const connected = await (version ? replacing ? runtimeAutoConnect(connection, version, true) : runtimeAutoConnect(connection, version) : runtimeAutoConnect(connection));
      if (!current()) return;
      setJoined(version !== undefined);
      setResult(connected);
      callbacks.current.onConnected(connected);
    });
  };
  const disabled = locked || phase !== null;
  const selectedCandidate = candidates.find(candidate => candidate.id === selected);
  const chosenCommand = choices.find(item => item.path.join(' ') === choice);
  const chosenEngine = prepared?.engines?.find(item => item.engine_id === engine);
  // The visible journey: find → inspect a candidate → save the connection.
  // No model is chosen here; each model is checked when it first starts.
  const displayedPhase = phase ?? error?.phase;
  const stage = result ? 3
    : displayedPhase === 'finding' ? 0
      : displayedPhase === 'inspecting' ? 1
        : displayedPhase === 'connecting' || prepared ? 2
          : candidates.length > 0 ? 1 : 0;
  const steps = [copy.stepFind, copy.stepCheck, copy.stepConnect];

  return <section className="app-card runtime-auto" aria-labelledby={`${id}-title`}>
    <div className="runtime-auto__header">
      <h2 ref={titleRef} id={`${id}-title`} tabIndex={-1} className="app-section-title">{copy.title}</h2>
      <p className="app-section-hint">{copy.intro}</p>
    </div>
    <ol className="runtime-auto-steps" aria-label={copy.progress}>
      {steps.map((label, index) => {
        const state = index < stage ? 'done' : index === stage ? (error ? 'failed' : 'current') : 'pending';
        return <li key={label} data-state={state} aria-current={index === stage ? 'step' : undefined}>
          <span className="runtime-auto-steps__index" aria-hidden="true">{state === 'done' ? <DoneIcon /> : index + 1}</span>
          <span className="runtime-auto-steps__label">{label}</span>
          {state === 'done' && <span className="sr-only"> · {copy.stepDone}</span>}
        </li>;
      })}
    </ol>
    {phase !== null && <p role="status" aria-live="polite" className="runtime-auto-status">{copy[phase]}</p>}

    <div className="runtime-auto-stage">
      <div className="app-page-actions">
        <button type="button" className={`app-button ${stage === 0 ? 'app-button--primary' : 'app-button--secondary'}`} data-icon="search" disabled={disabled} onClick={() => void search()}>{result ? copy.selectAgain : copy.find}</button>
        <button type="button" className="app-button app-button--secondary" data-icon="folder" disabled={disabled} onClick={() => void search(true)}>{copy.folder}</button>
        {phase !== null && <LocalTaskCancelButton taskId={taskId} onClick={cancel}>{copy.cancel}</LocalTaskCancelButton>}
      </div>
      <p className="app-section-hint">{copy.folderHint}</p>
      {searched && candidates.length === 0 && <FeedbackBanner tone="info">{copy.empty}</FeedbackBanner>}
      {truncated && <FeedbackBanner tone="warning">{copy.limited}</FeedbackBanner>}
      {warnings.length > 0 && <DiagnosticDetails summary={summarizeDiagnostic(warnings.join('\n'))} detail={warnings.join('\n')} />}
    </div>

    {candidates.length > 0 && <fieldset disabled={disabled} className="runtime-auto-stage runtime-auto-candidates">
      <legend className="runtime-auto-stage__title">{copy.candidates}</legend>
      <p className="app-section-hint">{copy.candidateHint}</p>
      <div className="runtime-auto-candidate-list">
        {candidates.map(candidate => <label key={candidate.id} className="runtime-auto-candidate">
          <input type="radio" name={`${id}-candidate`} value={candidate.id} checked={selected === candidate.id}
            onChange={() => chooseCandidate(candidate)} />
          <span className="runtime-auto-candidate__text">
            <span className="runtime-auto-candidate__name">{normalizeDisplayText(candidate.display_name)}</span>
            <small>{candidate.source === 'local_process' ? copy.running : copy.installation}</small>
            {candidate.pid != null && <small>{copy.process} {candidate.pid}</small>}
            {candidate.entrypoint_path && <small className="runtime-auto-candidate__path">{normalizeDisplayText(candidate.entrypoint_path)}</small>}
            {candidate.endpoints.map((endpoint, index) => (
              <small key={index} className="runtime-auto-candidate__path">
                {`${endpoint.host.includes(':') ? `[${endpoint.host}]` : endpoint.host}:${endpoint.port}`}
              </small>
            ))}
          </span>
        </label>)}
      </div>
      <div className="app-page-actions">
        <button type="button" className={`app-button ${stage === 1 && choices.length === 0 ? 'app-button--primary' : 'app-button--secondary'}`} data-icon="probe" disabled={!selectedCandidate || result !== null} onClick={() => { if (selectedCandidate) void inspect(selectedCandidate); }}>{copy.check}</button>
      </div>
    </fieldset>}

    {choices.length > 0 && <fieldset disabled={disabled} className="runtime-auto-stage runtime-auto-commands">
      <legend className="runtime-auto-stage__title">{copy.commands}</legend>
      <p className="app-section-hint">{copy.commandHint}</p>
      <div className="runtime-auto-candidate-list">
        {choices.map(item => {
          const key = item.path.join(' ');
          return <label key={key} className="runtime-auto-candidate">
            <input type="radio" name={`${id}-command`} value={key} checked={choice === key} onChange={() => chooseCommand(key)} />
            <span className="runtime-auto-candidate__text">
              <span className="runtime-auto-candidate__name runtime-auto-candidate__path">{key}</span>
              {item.summary && <small>{normalizeDisplayText(item.summary)}</small>}
            </span>
          </label>;
        })}
      </div>
      <div className="app-page-actions">
        <button type="button" className={`app-button ${prepared ? 'app-button--secondary' : 'app-button--primary'}`} data-icon="probe" disabled={!chosenCommand || !selectedCandidate || result !== null} onClick={() => { if (selectedCandidate && chosenCommand) void inspect(selectedCandidate, chosenCommand.path); }}>{copy.checkCommand}</button>
      </div>
    </fieldset>}

    {prepared && <form action="#" method="POST" className="runtime-auto-stage runtime-auto-connect" onSubmit={event => { event.preventDefault(); void connect(); }}>
      <p>{prepared.kind === 'attached' ? copy.attached : copy.managed}</p>
      {prepared.command && prepared.command.length > 0 && <p className="app-section-hint">{copy.launchCommand}: <code>{prepared.command.join(' ')}</code></p>}
      {prepared.version && <p className="app-section-hint">{copy.engineVersion}: <code>{normalizeDisplayText(prepared.version)}</code></p>}
      {prepared.kind === 'attached' && prepared.models.length > 0 && <div className="runtime-auto-field">
        <span id={`${id}-models`}>{copy.servedModels}</span>
        <ul aria-labelledby={`${id}-models`} className="mt-1 list-disc pl-5">
          {prepared.models.map(item => <li key={item.id}>{formatModelLabel(item.name)}</li>)}
        </ul>
      </div>}
      {prepared.kind === 'attached' && prepared.models.length === 0 && <FeedbackBanner tone="warning">{copy.noModels}</FeedbackBanner>}
      {prepared.engines && prepared.engines.length > 0 && <fieldset disabled={disabled || result !== null} className="runtime-auto-field runtime-auto-versions">
        <legend>{copy.addAs}</legend>
        <p className="app-section-hint">{copy.addAsHint}</p>
        <div className="runtime-auto-candidate-list">
          <label className="runtime-auto-candidate">
            <input type="radio" name={`${id}-engine`} value="" checked={engine === ''} onChange={() => setEngine('')} />
            <span className="runtime-auto-candidate__text">
              <span className="runtime-auto-candidate__name">{copy.newEngine}</span>
              <small>{copy.newEngineHint}</small>
            </span>
          </label>
          {prepared.engines.map(item => <label key={item.engine_id} className="runtime-auto-candidate">
            <input type="radio" name={`${id}-engine`} value={item.engine_id} checked={engine === item.engine_id} onChange={() => setEngine(item.engine_id)} />
            <span className="runtime-auto-candidate__text">
              <span className="runtime-auto-candidate__name">{normalizeDisplayText(item.display_name)}</span>{' '}
              <small>{copy.asVersion}</small>
              {item.suggested && <>{' '}<small className="runtime-auto-candidate__suggested">{copy.suggested}</small></>}
              {item.locations.map(location => <small key={location} className="runtime-auto-candidate__path">{normalizeDisplayText(location)}</small>)}
              {(item.replaces?.length ?? 0) > 0 && <small>{copy.reinstalled}</small>}
            </span>
          </label>)}
        </div>
        {(chosenEngine?.replaces?.length ?? 0) > 0 && <label className="runtime-auto-replace">
          <input type="checkbox" checked={replace} onChange={event => setReplace(event.target.checked)} />
          <span className="runtime-auto-candidate__text">
            <span>{copy.replace}</span>
            <small>{copy.replaceHint}</small>
          </span>
        </label>}
      </fieldset>}
      <div className="runtime-auto-hints">
        <p className="app-section-hint">{copy.modelCheck}</p>
        <p className="app-section-hint">{copy.limits}</p>
      </div>
      <div className="app-page-actions">
        <button type="submit" className="app-button app-button--primary" disabled={disabled || !connectable || result !== null}>{copy.connect}</button>
      </div>
    </form>}
    {error && <FeedbackBanner tone="error" title={copy.failure}>
      <div className="runtime-auto-banner">
        <p>{copy.retryHint}</p><DiagnosticDetails summary={summarizeDiagnostic(error.message)} detail={error.message} />
      </div>
    </FeedbackBanner>}
    {cancelled && <FeedbackBanner tone="info">{copy.cancelled}</FeedbackBanner>}
    {result && <FeedbackBanner tone="success" title={copy.ready}>
      <div className="runtime-auto-banner">
        <p>{copy.saved}</p>
        {joined && <p>{copy.savedVersion}</p>}
        {(result.replaced?.length ?? 0) > 0 && <p>{copy.replacedDone}</p>}
        {result.version && <p>{`${copy.engineVersion}: ${normalizeDisplayText(result.version)}`}</p>}
        <p>{result.mode === 'attached' ? copy.attached : copy.managed}</p>
        <p>{copy.limits}</p>
        {result.checks.length > 0 && <details><summary>{copy.details}</summary><ul className="mt-1 list-disc pl-5">{result.checks.map((check, index) => <li key={index}>{normalizeDisplayText(check)}</li>)}</ul></details>}
      </div>
    </FeedbackBanner>}
  </section>;
}
