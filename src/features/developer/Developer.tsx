import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import * as api from '@/shared/api/index';
import type { AppStore } from '@/shared/state/store';
import type { ViewId } from '@/shared/types/navigation';
import { useSessionPolling } from '@/shared/hooks/useSessionPolling';
import { useI18n } from '@/shared/i18n/i18n';
import { normalizeDisplayPath } from '@/shared/lib/displayPaths';
import PanelFeedback, { ActivePanelContext } from '@/shared/components/feedback/PanelFeedback';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import { CustomSelect } from '@/shared/components/controls/CustomSelect';
import ModelIcon from '@/shared/components/model/ModelIcon';
import StableLabel from '@/shared/components/display/StableLabel';
import StatusBadge from '@/shared/components/display/StatusBadge';
import Badge from '@/shared/components/display/Badge';
import ConfirmDialog from '@/shared/components/feedback/ConfirmDialog';
import ApiPortControl from './components/ApiPortControl';
import ApiExamples, { type ApiFormat } from './components/ApiExamples';
import ApiListedModels from './components/ApiListedModels';
import { apiServerCopy } from './copy/apiServerCopy';
import { useApiServer } from './hooks/useApiServer';
import './developer.css';

type Props = { store: AppStore; onNavigate?: (view: ViewId) => void };

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export default function DeveloperPanel({ store, onNavigate }: Props) {
  const { t, locale } = useI18n();
  const copy = apiServerCopy[locale];
  const [models, setModels] = useState<api.LocalModelInfo[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelsFetched, setModelsFetched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [keyDraft, setKeyDraft] = useState<string | null>(null);
  const [format, setFormat] = useState<ApiFormat>('openai');
  const configuredPort = store.cfg?.port ?? 8080;
  const panelActive = useContext(ActivePanelContext);
  const apiServer = useApiServer(configuredPort, panelActive);
  const apiRunning = apiServer.status.running;
  const apiPending = apiServer.pending;
  const baseUrl = apiRunning ? apiServer.status.url ?? '' : '';
  const apiKey = apiServer.status.api_key ?? '';
  const trimmedKeyDraft = keyDraft?.trim() ?? '';
  const keyChanged = trimmedKeyDraft.length > 0 && trimmedKeyDraft !== apiKey;
  // A saved key is optional: without one the API accepts every request.
  const canQueryModels = apiRunning && !!baseUrl;
  const displayUrl = baseUrl || `http://127.0.0.1:${configuredPort}/v1`;
  const connectionUrl = format === 'anthropic' ? displayUrl.replace(/\/v1\/?$/, '') : displayUrl;
  const modelsRequest = useRef(0);
  const copyTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => { window.clearTimeout(copyTimer.current); }, []);

  const refreshModels = useCallback(async (background = false) => {
    if (!canQueryModels) return;
    const request = ++modelsRequest.current;
    if (!background) { setLoadingModels(true); setError(null); }
    try {
      const loaded = await api.localModels(baseUrl, apiKey);
      if (request === modelsRequest.current) { setModels(loaded); setModelsFetched(true); }
    } catch (caught) {
      if (request === modelsRequest.current && !background) setError(errorMessage(caught));
    } finally {
      if (request === modelsRequest.current) setLoadingModels(false);
    }
  }, [canQueryModels, baseUrl, apiKey]);

  const modelsFetchedRef = useRef(false);
  modelsFetchedRef.current = modelsFetched;

  useEffect(() => {
    if (canQueryModels && panelActive) void refreshModels(modelsFetchedRef.current);
    else if (!canQueryModels) { modelsRequest.current += 1; setModels([]); setModelsFetched(false); setLoadingModels(false); }
    // Default model changes and returning to the page refresh its public model IDs.
  }, [canQueryModels, baseUrl, apiKey, panelActive, store.status.state, store.status.model, refreshModels]);

  const sessionSignature = useRef<string | null>(null);
  useSessionPolling({
    active: panelActive && canQueryModels,
    details: false,
    onData: sessions => {
      const signature = sessions.map(session => `${session.id}:${session.state}:${session.model ?? ''}`).sort().join('|');
      const changed = sessionSignature.current !== null && sessionSignature.current !== signature;
      sessionSignature.current = signature;
      if (changed) void refreshModels(true);
    },
  });

  const applyPort = async (port: number): Promise<boolean> => {
    setError(null);
    const actionRevision = apiServer.getActionRevision();
    try { await store.updateConfig({ port }); }
    catch (caught) { setError(errorMessage(caught)); return false; }
    // A later listener action, such as Stop, supersedes this save's restart.
    if (apiRunning && apiServer.getActionRevision() === actionRevision) await apiServer.restart();
    return true;
  };

  const copyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      window.clearTimeout(copyTimer.current);
      setAnnouncement('');
      setCopied(id);
      copyTimer.current = window.setTimeout(() => setCopied(null), 1800);
    } catch (caught) { setError(errorMessage(caught)); }
  };
  const copyButton = (id: string, value: string, label: string, disabled = false) =>
    <button type="button" className="app-button app-button--secondary app-button--sm" disabled={disabled} data-icon="copy" onClick={() => void copyText(id, value)}>
      <StableLabel value={copied === id ? t('panel.copied') : label} labels={[t('panel.copied'), label]} />
    </button>;

  const handleGenerateKey = () => {
    setError(null);
    setAnnouncement('');
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    setKeyDraft(`sk-aiolm-${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`);
  };

  const handleResetKey = () => {
    setError(null);
    setAnnouncement('');
    setKeyDraft(null);
  };

  const handleSaveKey = async () => {
    if (!keyChanged || apiPending !== null) return;
    setError(null);
    if (copied === 'api-key') setCopied(null);
    setAnnouncement('');
    const ok = await apiServer.saveKey(trimmedKeyDraft);
    if (ok) { setKeyDraft(null); setAnnouncement(copy.saveKeyDone); }
  };

  const handleDeleteKey = async () => {
    setError(null);
    if (copied === 'api-key') setCopied(null);
    setAnnouncement('');
    const ok = await apiServer.saveKey('');
    setDeleteConfirmOpen(false);
    if (ok) { setKeyDraft(null); setAnnouncement(copy.deleteKeyDone); }
  };

  const pendingLabels = { starting: t('ui.apiStarting'), stopping: t('ui.apiStopping'), restarting: t('ui.apiRestarting') };
  const lifecyclePending = apiPending === 'starting' || apiPending === 'stopping' || apiPending === 'restarting' ? apiPending : null;
  const apiStatusLabel = lifecyclePending ? pendingLabels[lifecyclePending] : apiRunning ? t('ui.apiRunning') : t('ui.apiStopped');
  const modelsMessage = !apiRunning ? copy.modelsOff : loadingModels && !modelsFetched ? copy.modelsChecking
    : !modelsFetched ? copy.modelsUnavailable : models.length ? ''
      : store.status.state === 'starting' ? copy.modelsLoading : copy.modelsEmpty;

  return <div className="app-page-scroll developer-panel api-server-page">
    <div className="api-server-content">
      <header className="app-page-header api-page-heading">
        <div><h1 className="app-page-title">{t('section.api')}</h1><p className="app-page-description">{copy.intro}</p></div>
        <section className="api-server-control">
          <div className="developer-api-status" role="status" aria-live="polite">
            <StatusBadge tone={lifecyclePending ? 'warning' : apiRunning ? 'success' : 'neutral'} label={apiStatusLabel} labels={[t('ui.apiStopped'), t('ui.apiRunning'), ...Object.values(pendingLabels)]} />
            <p title={apiRunning ? copy.running : copy.stopped}>{apiRunning ? copy.running : copy.stopped}</p>
          </div>
          <button type="button" onClick={() => void (apiRunning ? apiServer.stop() : apiServer.start())} disabled={!apiServer.checked || apiPending !== null}
            aria-busy={lifecyclePending !== null} data-icon={apiRunning ? 'stop' : 'play'} className={`app-button app-button--sm ${apiRunning ? 'app-button--secondary' : 'app-button--primary'}`}>
            <StableLabel value={lifecyclePending ? apiStatusLabel : apiRunning ? t('ui.stopApi') : t('ui.startApi')} labels={[t('ui.startApi'), t('ui.stopApi'), ...Object.values(pendingLabels)]} />
          </button>
        </section>
      </header>
      <PanelFeedback>
        {apiServer.error && <FeedbackBanner tone="error" title={t('ui.apiFailedTitle')} onDismiss={apiServer.clearError}>{apiServer.error}</FeedbackBanner>}
        {error && <FeedbackBanner tone="error" title={t('error.wrong')} onDismiss={() => setError(null)}>{error}</FeedbackBanner>}
      </PanelFeedback>
      <span className="sr-only" role="status" aria-live="polite">{copied ? t('panel.copied') : announcement}</span>

      <section className="api-section api-models" aria-labelledby="api-models-title">
        <div className="api-section-heading">
          <h2 id="api-models-title">{copy.models}{apiRunning && modelsFetched && <Badge className="api-model-count">{models.length}</Badge>}</h2>
          <div className="api-inline-actions">
            {canQueryModels && <button type="button" className="app-button app-button--ghost app-button--sm" disabled={loadingModels} data-icon="refresh" onClick={() => void refreshModels()}><StableLabel value={loadingModels ? t('ui.checking') : copy.refresh} labels={[t('ui.checking'), copy.refresh]} /></button>}
            {onNavigate && <button type="button" className="app-button app-button--secondary app-button--sm" data-icon="open" onClick={() => onNavigate('models')}>{copy.openModels}</button>}
          </div>
        </div>
        {modelsMessage && <p className="api-hint">{modelsMessage}</p>}
        {models.length > 0 && <>
          <p className="api-hint">{copy.modelHint}</p>
          <ul className="api-model-list">{models.map(model => <li key={model.id}>
            <span className="api-listed-name">
              <code title={normalizeDisplayPath(model.id)}><ModelIcon model={model.id} />{normalizeDisplayPath(model.id)}</code>
              {model.loaded === false && <Badge tone="neutral">{copy.notLoaded}</Badge>}
            </span>
            {copyButton(`model:${model.id}`, model.id, copy.copyModel)}
          </li>)}</ul>
        </>}
      </section>

      <section className="api-section api-connection" aria-labelledby="api-connection-title">
        <div className="api-section-heading">
          <div>
            <h2 id="api-connection-title">{copy.connection}</h2>
            <p id="api-format-hint" className="api-hint">{copy.formatHint}</p>
          </div>
          <div className="api-format-inline">
            <label htmlFor="api-connection-format">{copy.format}</label>
            <CustomSelect<ApiFormat> id="api-connection-format" ariaDescribedBy="api-format-hint" value={format} onChange={value => { setFormat(value); setCopied(null); }}
              options={[{ value: 'openai', label: 'OpenAI' }, { value: 'anthropic', label: 'Anthropic' }]} />
          </div>
        </div>
        <dl className="api-connection-values">
          <div className="api-connection-field">
            <dt>{t('ui.baseUrl')}</dt>
            <dd className="api-url-cell">
              <ApiPortControl
                connectionUrl={connectionUrl}
                canEditPort={Boolean(store.cfg)}
                savedPort={configuredPort}
                running={apiRunning}
                runningPort={apiServer.status.port}
                disabled={!apiServer.checked || apiPending !== null}
                copyControl={copyButton('base-url', connectionUrl, t('ui.copyUrl'), !connectionUrl)}
                onApply={applyPort}
                onRestart={() => void apiServer.restart()}
              />
            </dd>
          </div>
          <div className="api-connection-field">
            <dt><label id="api-key-label" htmlFor="api-key-input">{copy.key}</label></dt>
            <dd className="api-key-edit">
              {/* The stored key is never written into the field; dots only show that one exists. */}
              <div className="api-key-primary">
                <input id="api-key-input" name="apiKey" className="app-input api-key-input" type="password" autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false}
                  aria-labelledby="api-key-label" aria-describedby="api-key-hint"
                  placeholder={apiKey ? '••••••••••••••••' : copy.keyEmptyPlaceholder}
                  value={keyDraft ?? ''} disabled={!apiServer.checked || apiPending !== null}
                  onChange={event => { setKeyDraft(event.target.value ? event.target.value : null); setCopied(null); }} />
                {copyButton('api-key', apiKey, t('ui.copyApiKey'), !apiKey)}
              </div>
              <div className="api-key-toolbar">
                <span className="api-key-draft-actions">
                  <button type="button" className="app-button app-button--ghost app-button--sm" data-icon="refresh" disabled={!apiServer.checked || apiPending !== null} onClick={handleGenerateKey}>{copy.generateKey}</button>
                  <button type="button" className="app-button app-button--ghost app-button--sm" data-icon="reset" disabled={!apiServer.checked || apiPending !== null || keyDraft === null} onClick={handleResetKey}>{copy.resetKey}</button>
                </span>
                <span className="api-key-persist-actions">
                  <button type="button" className="app-button app-button--ghost app-button--danger app-button--sm" data-icon="delete" disabled={!apiServer.checked || apiPending !== null || !apiKey} onClick={() => setDeleteConfirmOpen(true)}>{copy.deleteKey}</button>
                  <button type="button" className={`app-button app-button--sm ${keyChanged ? 'app-button--primary' : 'app-button--secondary'}`} data-icon="save" disabled={!apiServer.checked || apiPending !== null || !keyChanged} aria-busy={apiPending === 'saving'} onClick={() => void handleSaveKey()}>{copy.saveKey}</button>
                </span>
              </div>
              <p id="api-key-hint" className="api-hint api-key-hint">{apiKey ? copy.keyHint : copy.keyOff}</p>
            </dd>
          </div>
        </dl>
      </section>

      <ApiListedModels store={store} active={panelActive} onError={setError}
        onSaved={() => { if (canQueryModels) void refreshModels(true); }} />

      <ConfirmDialog open={deleteConfirmOpen} title={copy.deleteKeyTitle} description={copy.deleteKeyConfirm}
        confirmLabel={copy.deleteKey} tone="danger" confirmIcon="delete" busy={apiPending === 'saving'}
        onCancel={() => { if (apiPending !== 'saving') setDeleteConfirmOpen(false); }}
        onConfirm={() => void handleDeleteKey()} />

      <ApiExamples baseUrl={displayUrl} format={format} onCopy={text => void copyText('example', text)} copied={copied === 'example'} />
    </div>
  </div>;
}
