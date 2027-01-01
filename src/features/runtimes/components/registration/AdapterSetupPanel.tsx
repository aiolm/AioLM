import { useEffect, useId, useRef, useState } from 'react';
import { adapterSetupCancel, adapterSetupImport, adapterSetupPrepare, pickRuntimePath,
  type AdapterSetupRecipe, type EntrypointDraft } from '@/shared/api/runtimeHelp';
import { useI18n } from '@/shared/i18n/i18n';
import { adapterSetupCopy } from '../../copy/adapterSetupCopy';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import { LocalTaskCancelButton } from '@/shared/components/tasks/TaskCancellation';
import { finishTask, registerTask, updateTask } from '@/shared/state/taskRegistry';
import { errorMessage } from '@/shared/api/errors';
import { isIpcErrorKind } from '@/shared/api/ipcError';

/** Recipe fields and commands are data. All engines return the same draft
 * and proceed through the existing explicit help/bindings/probe journey. */
export default function AdapterSetupPanel({ disabled, onBusyChange, onPrepared }: {
  disabled: boolean; onBusyChange: (busy: boolean) => void; onPrepared: (draft: EntrypointDraft) => void;
}) {
  const { locale } = useI18n();
  const copy = adapterSetupCopy[locale];
  const id = useId();
  const owner = `adapter-setup-${id}`;
  const [recipe, setRecipe] = useState<AdapterSetupRecipe | null>(null);
  const [recipeToken, setRecipeToken] = useState<string | null>(null);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const cancelled = useRef(false);
  const running = useRef(false);
  useEffect(() => () => {
    generation.current += 1;
    if (running.current) {
      running.current = false;
      void adapterSetupCancel(owner).catch(() => undefined);
      finishTask(owner, 'cancelled');
    }
    setBusy(false);
    setPreparing(false);
    onBusyChange(false);
  }, [onBusyChange, owner]);
  const load = async () => {
    if (busy || disabled) return;
    const own = ++generation.current;
    setBusy(true); onBusyChange(true); setError('');
    try {
      const imported = await adapterSetupImport();
      if (generation.current !== own || !imported) return;
      setRecipe(imported.recipe);
      setRecipeToken(imported.token);
      setInputs(Object.fromEntries(imported.recipe.fields.map(field => [field.key, field.default ?? ''])));
    } catch (cause) {
      if (generation.current === own) setError(errorMessage(cause));
    } finally {
      if (generation.current === own) { setBusy(false); onBusyChange(false); }
    }
  };
  const prepare = async () => {
    if (!recipe || !recipeToken || busy || disabled) return;
    const own = ++generation.current;
    cancelled.current = false;
    running.current = true;
    setBusy(true); setPreparing(true); onBusyChange(true); setError('');
    registerTask({ id: owner, kind: 'runtime', label: copy.title, interruptible: true, cancel: async () => {
      cancelled.current = true; updateTask(owner, { state: 'cancelling' }); await adapterSetupCancel(owner);
    } });
    try {
      const draft = await adapterSetupPrepare(owner, recipeToken, inputs);
      if (generation.current !== own) return;
      running.current = false;
      finishTask(owner, cancelled.current ? 'cancelled' : 'completed');
      if (!cancelled.current) onPrepared(draft);
    } catch (cause) {
      if (generation.current !== own) return;
      const message = errorMessage(cause);
      const wasCancelled = cancelled.current || isIpcErrorKind(cause, 'cancelled');
      if (!wasCancelled) setError(message);
      finishTask(owner, wasCancelled ? 'cancelled' : 'failed', message);
    } finally {
      if (generation.current === own) { running.current = false; setBusy(false); setPreparing(false); onBusyChange(false); }
    }
  };
  const pick = async (field: AdapterSetupRecipe['fields'][number]) => {
    if (busy || disabled) return;
    const own = ++generation.current;
    setBusy(true); onBusyChange(true); setError('');
    try {
      const path = await pickRuntimePath(field.kind as 'file' | 'folder');
      if (generation.current === own && path) setInputs(current => ({ ...current, [field.key]: path }));
    } catch (cause) {
      if (generation.current === own) setError(errorMessage(cause));
    } finally {
      if (generation.current === own) { setBusy(false); onBusyChange(false); }
    }
  };
  const locked = disabled || busy;
  return <section aria-labelledby={`${id}-title`} className="adapter-setup">
    <h4 id={`${id}-title`} className="adapter-setup__title">{copy.title}</h4>
    <p className="app-section-hint">{copy.hint}</p>
    <div className="app-page-actions">
      <button type="button" className="app-button app-button--secondary" data-icon="upload" disabled={locked} onClick={() => void load()}>{copy.import}</button>
    </div>
    <p className="app-section-hint">{copy.fileHint}</p>
    {recipe && <form action="#" method="POST" className="adapter-setup__recipe" onSubmit={event => { event.preventDefault(); void prepare(); }}>
      <p className="adapter-setup__recipe-title">{recipe.title}</p>
      <p className="app-section-hint">{recipe.description}</p>
      <fieldset disabled={locked}>
        <legend>{copy.empty}</legend>
        {recipe.fields.map(field => <div className="entrypoint-field" key={field.key}>
          <label htmlFor={`${id}-${field.key}`}>{field.label}{field.required ? ` (${copy.required})` : ''}</label>
          <span className="entrypoint-path">
            <input id={`${id}-${field.key}`} name={field.key} className="app-input" value={inputs[field.key] ?? ''} required={field.required}
              autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} maxLength={32768}
              onChange={event => setInputs(current => ({ ...current, [field.key]: event.target.value }))} />
            {field.kind !== 'text' && <button type="button" className="app-button app-button--secondary" data-icon="folder" onClick={() => void pick(field)}>{copy.choose}</button>}
          </span>
        </div>)}
      </fieldset>
      <p className="app-section-hint">{copy.review}</p>
      <details className="adapter-setup__command"><summary>{copy.command}</summary><pre className="entrypoint-raw">{JSON.stringify(recipe.prepare, null, 2)}</pre></details>
      <div className="app-page-actions">
        <button type="submit" className="app-button app-button--primary" disabled={locked}>{copy.prepare}</button>
        {preparing && <LocalTaskCancelButton taskId={owner} onClick={() => {
          cancelled.current = true; updateTask(owner, { state: 'cancelling' });
          void adapterSetupCancel(owner).catch(cause => setError(errorMessage(cause)));
        }}>{copy.cancel}</LocalTaskCancelButton>}
      </div>
    </form>}
    {error && <FeedbackBanner tone="error">{error}</FeedbackBanner>}
  </section>;
}
