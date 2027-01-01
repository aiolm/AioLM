import ModelName from '@/shared/components/model/ModelName';
import ModelBadges from '@/shared/components/model/ModelBadges';
import ModelTile from '@/shared/components/model/ModelTile';
import PageFrame, { usePageFrame } from '@/shared/components/navigation/PageFrame';
import { useEffect, useState } from 'react';
import { CustomSelect } from '@/shared/components/controls/CustomSelect';
import Badge from '@/shared/components/display/Badge';
import EmptyState from '@/shared/components/display/EmptyState';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import ConfirmDialog from '@/shared/components/feedback/ConfirmDialog';
import ProgressBar from '@/shared/components/display/ProgressBar';
import StableLabel from '@/shared/components/display/StableLabel';
import { providerOf } from '@/shared/api/providers';
import { runSetupGapMessage } from '@/shared/runtime/runReadiness';
import { normalizeDisplayPath, normalizeDisplayText } from '@/shared/lib/displayPaths';
import { lifecycleErrorMessage } from '@/shared/runtime/serverLifecycle';
import { benchmarkHistoryModelLabel, ggufModelName } from '../../lib/performance/benchmarkModelLabels';
import { PublicBenchmarkReview } from '../sharing/PublicBenchmarkReview';
import { BenchmarkOwnedList } from '../sharing/BenchmarkOwnedList';
import { BenchmarkEnvironment } from '../sharing/BenchmarkEnvironment';
import { QualifiedValue, RecordedSettings, ServingHeadline, ServingResultTable } from '../sharing/PublicBenchmarkSummary';
import { LocalTaskCancelButton } from '@/shared/components/tasks/TaskCancellation';
import { formatBytes, formatCpuCores } from '@/shared/lib/units';
import BenchmarkExplorerActions from '../sharing/BenchmarkExplorerActions';
import PanelFeedback, { ActivePanelContext } from '@/shared/components/feedback/PanelFeedback';
import CommandLineViewer from '@/shared/components/display/CommandLineViewer';
import { commandToolsCopy } from '@/shared/i18n/copy/commandToolsCopy';
import type { usePerformanceBench } from '../../hooks/usePerformanceBench';
import { largestPassedConditionGrid, sameConditionGrid } from '../../lib/sharing/benchmarkPassedGrid';
import { CONCURRENCIES, CORPORA, OUTPUT_TOKENS, PROMPT_BYTES, TASK_ID, formatInputSize } from '../../lib/performance/performanceBenchConfig';

/**
 * AioLM's automatic-connection helper (`<app> --internal-runtime-auto serve …`)
 * runs both managed engines and proxies for already-running attached servers.
 * Attached connections have no separate direct engine command (`topology === 'attached'`),
 * whereas a managed helper run whose record has neither `engine_args` nor
 * `engine_args_error` predates engine-command recording and cannot be rebuilt from
 * the helper arguments alone without the connection registration.
 */
const runsThroughAutoHelper = (args: readonly string[]) => args[1] === '--internal-runtime-auto' && args[2] === 'serve';

const STATUS_TONES = { complete: 'success', partial: 'warning', cancelled: 'neutral', failed: 'danger' } as const;


export function PerformanceBenchView({ controller }: { controller: ReturnType<typeof usePerformanceBench> }) {
  const {
    store, active, setupFormId, locale, copy, explorerCopy, profileImport,
    modelCopy, modelSettings, installedRuntimes, sessionsError, stoppingSessions, promptBytes,
    setPromptBytes, concurrencies, setConcurrencies, corpus, setCorpus, phase,
    progress, rows, record, history, historyOffset,
    historyLoading, historyError, historyWarnings, exporting, exportFormat, setExportFormat,
    exportNotice, setExportNotice, sharingRevision, setSharingRevision, sharingBusy, setSharingBusy,
    pendingDelete, setPendingDelete, deleting, deleteError, setDeleteError, historyNotice,
    setHistoryNotice, selectedHistory, setSelectedHistory, error, setError, storageError,
    copied, copying, device, setAdmissionRevision, resetCopied, busy,
    otherBenchmark, valid, serverRunning,
    displayedTarget, displayedModel, blockingSessions, setupGaps, admission, canRun,
    total, selectedRecord, localImportUnavailable, exportAllDiffers,
    visibleResult, provenance, selectedGpuNames, modelHash,
    servingRecord, servingPoints, servingQueued, servingProvenance,
    modelSource, refreshSessions, loadHistory, editModel, selectProfile, stopSessions, cancel,
    run, toggle, statusLabel, progressMessage, copyResults,
    exportResults, deleteSelectedHistory,
  } = controller;
  const failedOrPartial = !busy && !!selectedRecord && (visibleResult?.status === 'failed' || visibleResult?.status === 'partial');
  const passedGrid = failedOrPartial && visibleResult ? largestPassedConditionGrid(visibleResult.rows, PROMPT_BYTES, CONCURRENCIES) : null;
  const canSelectPassed = !!passedGrid && !sameConditionGrid(promptBytes, concurrencies, passedGrid);
  const canEditLaunchSettings = failedOrPartial && !!modelSettings && visibleResult?.provenance?.execution.topology !== 'attached';
  const [hostOs, ...hostOsQualifiers] = [provenance?.environment?.os, provenance?.environment?.arch].filter((part): part is string => Boolean(part));
  const frame = usePageFrame();
  const [chosenSection, setSection] = useState<'run' | 'history' | 'shared'>('run');
  const records = record && !history.some(item => item.id === record.id) ? [record, ...history] : history;
  // Beside the page the saved results are their own list, so there is no section to open without one.
  const section = frame.wide && chosenSection === 'history' && records.length === 0 && !historyLoading ? 'run' : chosenSection;
  const firstSaved = history[0]?.id;
  const chooseRecord = (id: string) => { setSelectedHistory(id); resetCopied(); setError(null); setExportNotice(null); setHistoryNotice(null); };
  const showSection = (next: string) => {
    if (next === 'run' && selectedHistory) chooseRecord('');
    if (next === 'history' && !selectedHistory && !record && !busy && firstSaved) chooseRecord(firstSaved);
    setSection(next as typeof section);
  };
  // Saved results can finish loading after their section opens.
  useEffect(() => {
    if (section === 'history' && !selectedHistory && !record && !busy && firstSaved) setSelectedHistory(firstSaved);
  }, [section, selectedHistory, record, busy, firstSaved, setSelectedHistory]);
  const sections = [{ id: 'run', icon: 'gauge' as const, label: copy.tabRun }, { id: 'history', icon: 'history' as const, label: copy.tabHistory, narrowOnly: true }, { id: 'shared', icon: 'share' as const, label: copy.tabShared }];
  const openRecord = (id: string) => { chooseRecord(id); if (frame.wide) setSection('history'); };
  const recordList = records.length > 0 && <ul className="app-side-items">{records.map(item => {
    const id = item.id === record?.id ? '' : item.id;
    return <li key={item.id}><button type="button" className="app-side-item" aria-current={section === 'history' && selectedRecord?.id === item.id ? 'true' : undefined} disabled={busy || exporting || deleting} onClick={() => openRecord(id)}>
      <ModelTile model={item.model} size={28} />
      <span><strong>{benchmarkHistoryModelLabel(item) || copy.unavailable}</strong><small>{new Date(item.createdAt).toLocaleString()}{item.result.status !== 'complete' && `, ${({ partial: copy.partial, cancelled: copy.cancelled, failed: copy.failed })[item.result.status]}`}</small></span>
    </button></li>;
  })}</ul>;
  const moreRecords = historyOffset !== null && <button type="button" className="app-button app-button--ghost app-button--sm" disabled={busy || historyLoading || deleting} data-icon="refresh" onClick={() => void loadHistory(true)}>{copy.loadMore}</button>;
  const hasOutcome = busy || rows.length > 0 || !!selectedRecord || !!visibleResult;
  return <PageFrame frame={frame} className="performance-page" title={sections.find(item => item.id === section)!.label}
    sections={{ title: copy.title, label: copy.title, items: sections, current: section, onSelect: showSection }}
    actions={<BenchmarkExplorerActions listenerReady={profileImport.listenerReady} />}
    side={frame.wide && (recordList || moreRecords) && <section className="app-side-group" aria-labelledby="performance-past-title">
      <div className="app-side-group__head"><h2 id="performance-past-title">{copy.tabHistory}</h2></div>
      {recordList}
      {moreRecords}
    </section>}>
    {profileImport.importDialog}
    <ActivePanelContext.Provider value={active}><PanelFeedback>
      {profileImport.notice && <FeedbackBanner tone={profileImport.notice.error ? 'error' : 'success'} onDismiss={profileImport.dismissNotice}>{profileImport.notice.text}</FeedbackBanner>}
    </PanelFeedback></ActivePanelContext.Provider>
    <div className="performance-workspace">
      <section className="performance-setup-column" aria-labelledby="performance-setup-title" hidden={section !== 'run'}>
        <h2 id="performance-setup-title" className="sr-only">{copy.setupTitle}</h2>
        <form id={setupFormId} className="performance-setup" aria-labelledby="performance-setup-title" onSubmit={(event) => { event.preventDefault(); void run(); }}>
          <div className="performance-setup-section performance-target">
            <ModelTile model={displayedModel.model} size={40} />
            <div className="performance-target-identity"><span className="sr-only">{copy.model}</span>
              <strong className="performance-target-name" title={displayedModel.model ? normalizeDisplayPath(displayedModel.model) : undefined}><ModelName model={displayedModel.model} empty={copy.noModel} /></strong>
            {displayedModel.model && <ModelBadges mode="compact" model={displayedModel.model} localPath={providerOf(displayedTarget?.config ?? {}) === 'llama.cpp' ? displayedModel.model : undefined} />}
            </div>
            {modelSettings && <div className="performance-target-actions">
              <button type="button" className="app-button app-button--secondary app-button--sm" disabled={busy} data-icon="settings" onClick={() => editModel('model')}>{modelCopy.settings}</button>
            </div>}
          </div>
          {displayedTarget && <div className="performance-setup-section">
            <BenchmarkEnvironment config={displayedTarget.config} application={displayedTarget.application} temporary={displayedTarget.temporary} device={device} runtimes={installedRuntimes} active={active} busy={busy || otherBenchmark} onRuntimeVerified={() => setAdmissionRevision(value => value + 1)} onSelectProfile={selectProfile} />
          </div>}
          <div className="performance-setup-section"><fieldset disabled={busy} className="performance-fields">
            <legend className="sr-only">{copy.conditions}</legend>
            <div className="performance-field"><span><strong>{copy.corpus}</strong><small>{copy.corpusHint}</small></span><CustomSelect ariaLabel={copy.corpus} value={corpus} disabled={busy} onChange={setCorpus} options={CORPORA.map(key => ({ value: key, label: copy[key] }))} /></div>
            <fieldset className="performance-choice">
              <legend>{copy.inputBytes}</legend>
              <div className="performance-chips">{PROMPT_BYTES.map((value) => <label key={value} className="performance-chip"><input type="checkbox" checked={promptBytes.includes(value)} onChange={() => toggle(value, promptBytes, setPromptBytes)} /><span>{formatInputSize(value)}</span></label>)}</div>
            </fieldset>
            <fieldset className="performance-choice" aria-describedby="performance-concurrency-hint">
              <legend>{copy.batchSizes}</legend>
              <div className="performance-chips">{CONCURRENCIES.map((value) => <label key={value} className="performance-chip"><input type="checkbox" checked={concurrencies.includes(value)} onChange={() => toggle(value, concurrencies, setConcurrencies)} /><span>{value}×</span></label>)}</div>
              <p id="performance-concurrency-hint" className="performance-hint">{copy.concurrencyHint}</p>
            </fieldset>
            <div className="performance-fixed-workload">
              <dl><div><dt>{copy.outputCap}</dt><dd>{OUTPUT_TOKENS.toLocaleString()}</dd></div></dl>
              <p className="performance-hint">{copy.coldPromptConditions}</p>
            </div>
          </fieldset></div>
        </form>
        {((!setupGaps.length && !busy && admission && admission.status !== 'supported') || (serverRunning && !busy) || (blockingSessions.length > 0 && !busy) || sessionsError || otherBenchmark) && (
          <div className="performance-preflight-notices">
            {!setupGaps.length && !busy && admission && admission.status !== 'supported' && <FeedbackBanner tone="warning" className="performance-notice"
              action={modelSettings ? { label: copy.admissionConfigure, onClick: () => editModel('runtime') }
                : admission.status === 'unknown' ? { label: modelCopy.retry, onClick: () => setAdmissionRevision(value => value + 1) } : undefined}>
              <span role="status">{admission.status === 'unknown' ? copy.admissionUnknown : copy.admissionRequest}</span>
              {admission.detail && <details><summary>{copy.details}</summary>{normalizeDisplayText(admission.detail)}</details>}
            </FeedbackBanner>}
            {serverRunning && !busy && <FeedbackBanner tone="warning" className="performance-notice" action={{ label: copy.stopServer, disabled: store.busy, onClick: () => void store.stop().catch((caught: unknown) => setError(lifecycleErrorMessage("stop", caught, locale))) }}>{copy.stopHint}</FeedbackBanner>}
            {blockingSessions.length > 0 && !busy && (
              <FeedbackBanner tone="warning" className="performance-notice" action={{ label: modelCopy.stopSessions, disabled: stoppingSessions, onClick: () => void stopSessions() }}>
                <p>{modelCopy.sessionsHint}</p>
                <ul className="performance-session-list list-disc pl-5">
                  {blockingSessions.map(session => <li key={session.id}>{normalizeDisplayText(session.name || session.id)}</li>)}
                </ul>
              </FeedbackBanner>
            )}
            {sessionsError && <FeedbackBanner tone="error" className="performance-notice" action={{ label: modelCopy.retry, onClick: () => void refreshSessions().catch(() => undefined) }}>{modelCopy.sessionsError}</FeedbackBanner>}
            {otherBenchmark && <FeedbackBanner tone="warning" className="performance-notice">{copy.activeElsewhere}</FeedbackBanner>}
          </div>
        )}
        <div className="performance-run-bar">
          <div className="performance-run-status">
            {busy
              ? <section className="performance-progress" aria-label={copy.running}><div role="status" aria-live="polite"><strong>{progressMessage}</strong><span>{progress?.completed ?? 0} / {progress?.total ?? total}</span></div><ProgressBar label={copy.totalTests} value={(progress?.completed ?? 0) / Math.max(1, progress?.total ?? total) * 100} /></section>
              : <p className="performance-run-summary"><span>{copy.totalTests}: <strong>{total}</strong></span>{!!displayedTarget && !setupGaps.length && !admission && <span role="status" className="performance-run-pending">{copy.admissionPending}</span>}</p>}
            <p id="performance-validation" className={valid ? "sr-only" : "performance-validation"}>{copy.servingValidation}</p>
          </div>
          {busy ? <LocalTaskCancelButton taskId={TASK_ID} pending={phase === "cancelling"} className="app-button app-button--danger" disabled={phase === "cancelling"} onClick={() => void cancel()}><StableLabel value={phase === "cancelling" ? copy.cancelling : copy.cancel} labels={[copy.cancelling, copy.cancel]} /></LocalTaskCancelButton> : <button type="submit" form={setupFormId} className="app-button app-button--primary" disabled={!canRun} title={!displayedTarget ? copy.noModel : setupGaps.length > 0 ? setupGaps.map(gap => runSetupGapMessage(gap, locale)).join(' ') : undefined}>{copy.run}</button>}
        </div>
      </section>
      {!frame.wide && <div className="performance-history" hidden={section !== 'history'}>
        {recordList && <nav aria-label={copy.history}>{recordList}</nav>}
        {moreRecords}
      </div>}
      <div className="performance-results-column" hidden={section === 'shared' || (section === 'run' && !hasOutcome && !error && !historyError && !historyWarnings && !historyNotice)}>
        <section className="performance-results-area" aria-labelledby="performance-results-title">
          <div className="performance-results-toolbar">
            <h2 id="performance-results-title" className="performance-section-title">{copy.resultsTitle}</h2>
            {(selectedRecord || (section === 'history' && (exportAllDiffers || historyOffset !== null))) && <div className="performance-history-controls">
              {selectedRecord && <button type="button" className="app-button app-button--secondary app-button--sm" disabled={deleting || copying} aria-busy={copying} data-icon="copy" onClick={() => void copyResults()}><StableLabel value={copied ? copy.copied : copy.copy} labels={[copy.copy, copy.copied]} /></button>}
              {(selectedRecord || exportAllDiffers || historyOffset !== null) && <details className="performance-result-actions">
                <summary className="app-button app-button--secondary app-button--sm">{copy.resultActions}</summary>
                <div className="performance-result-actions-body">
                  <div className="performance-action-row">
                    <CustomSelect className="performance-export-format" size="sm" ariaLabel={copy.exportFormat} value={exportFormat} disabled={busy || exporting || deleting}
                      onChange={value => { setExportFormat(value); setExportNotice(null); }} options={[{ value: 'xlsx', label: 'Excel (.xlsx)' }, { value: 'csv', label: 'CSV (.csv)' }]} />
                    {selectedRecord && <button type="button" className="app-button app-button--secondary app-button--sm" disabled={busy || exporting || deleting} data-icon="download" onClick={() => void exportResults(false)}>{copy.exportFile}</button>}
                    {(exportAllDiffers || historyOffset !== null) && <button type="button" className="app-button app-button--secondary app-button--sm" disabled={busy || exporting || deleting} data-icon="download" onClick={() => void exportResults(true)}>{copy.exportAllCsv}</button>}
                  </div>
                  {selectedRecord && <div className="performance-action-row">
                    <button type="button" className="app-button app-button--secondary app-button--sm" data-icon="upload" disabled={profileImport.importing || deleting || localImportUnavailable} aria-describedby={localImportUnavailable ? 'benchmark-import-unavailable' : undefined} onClick={() => void profileImport.importLocal(selectedRecord)}><StableLabel value={profileImport.importing ? explorerCopy.importing : explorerCopy.import} labels={[explorerCopy.importing, explorerCopy.import]} /></button>
                    <button type="button" className="app-button app-button--danger app-button--sm" disabled={busy || otherBenchmark || exporting || historyLoading || deleting || sharingBusy} data-icon="delete" onClick={() => { setDeleteError(false); setHistoryNotice(null); setPendingDelete(selectedRecord); }}><StableLabel value={deleting ? copy.deleting : copy.deleteHistory} labels={[copy.deleting, copy.deleteHistory]} /></button>
                  </div>}
                  {localImportUnavailable && <p id="benchmark-import-unavailable" className="performance-hint">{explorerCopy.unavailableSettings}</p>}
                  {(history.length > 0 || record) && <p className="performance-hint">{copy.localHistoryHint}</p>}
                </div>
              </details>}
            </div>}
          </div>
          {historyLoading && history.length === 0 && !record && <p role="status" className="performance-hint">{copy.historyLoading}</p>}
          {historyLoading && (history.length > 0 || !!record) && <span role="status" className="sr-only">{copy.historyLoading}</span>}
          {selectedRecord && <div className="performance-result-context">
            <strong className="performance-result-model">{benchmarkHistoryModelLabel(selectedRecord) || copy.unavailable}</strong>
            <div className="performance-result-facts">
              <Badge tone={STATUS_TONES[selectedRecord.result.status]}>{statusLabel}</Badge>
              <span>{`${copy.method}: ${selectedRecord.request.method.id}@${selectedRecord.request.method.version}`}</span>
              <span>{copy[selectedRecord.request.context_profile]}</span>
              <span>{selectedRecord.localState === 'cached' ? copy.localCached : copy.localRecovery}</span>
            </div>
            {visibleResult?.message && <p>{normalizeDisplayText(visibleResult.message)}</p>}
          </div>}
          {error && <FeedbackBanner tone="error" className="performance-notice performance-error">{normalizeDisplayText(error)}</FeedbackBanner>}
          {failedOrPartial && (canEditLaunchSettings || canSelectPassed) && <FeedbackBanner tone="warning" className="performance-notice">
            <p>{visibleResult?.status === 'partial' ? copy.recoveryPartial : copy.recoveryFailed}</p>
            <div className="performance-actions">
              {canEditLaunchSettings && <button type="button" className="app-button app-button--secondary app-button--sm" data-icon="settings" onClick={() => editModel('tuning')}>{copy.recoveryLaunchSettings}</button>}
              {canSelectPassed && passedGrid && <button type="button" className="app-button app-button--secondary app-button--sm" onClick={() => { setPromptBytes(passedGrid.promptBytes); setConcurrencies(passedGrid.concurrencies); }}>{copy.recoverySelectPassed.replace('{count}', String(passedGrid.cellCount))}</button>}
            </div>
          </FeedbackBanner>}
          {storageError && !selectedHistory && <FeedbackBanner tone="warning" className="performance-notice">{copy.storageError}</FeedbackBanner>}
          {historyError && <FeedbackBanner tone="error" className="performance-notice" action={{ label: modelCopy.retry, disabled: busy || historyLoading || deleting, onClick: () => void loadHistory() }}>{copy.historyError}</FeedbackBanner>}
          {historyWarnings && <FeedbackBanner tone="warning" className="performance-notice">{copy.historyWarning}</FeedbackBanner>}
          {exportNotice && <FeedbackBanner tone="success" className="performance-notice">{exportNotice}</FeedbackBanner>}
          {historyNotice && <FeedbackBanner tone="success" className="performance-notice">{historyNotice}</FeedbackBanner>}
          {servingQueued && <FeedbackBanner tone="warning" className="performance-notice">{copy.overlapWarning}</FeedbackBanner>}
          <ServingHeadline points={servingPoints} copy={copy} />
          <ServingResultTable points={servingPoints} copy={copy} />
          {/* Reserve the result space whenever no table shows (idle, running before the first point, or failed), so later sections never jump. */}
          {!servingPoints.length && !busy && <div className="performance-results-empty"><EmptyState title={copy.emptyTitle} description={copy.empty} /></div>}
          <div className="performance-disclosures">
            {selectedRecord && <details className="performance-details"><summary>{copy.details}</summary><div className="performance-details-body"><dl className="performance-run-config">
              <div><dt>{copy.corpus}</dt><dd>{copy[selectedRecord.request.context_profile]}</dd></div>
              <div><dt>{copy.inputBytes}</dt><dd>{selectedRecord.request.prompt_bytes.map(formatInputSize).join(" / ")}</dd></div>
              <div><dt>{copy.outputCap}</dt><dd>{selectedRecord.request.max_output_tokens.toLocaleString()}</dd></div>
              <div><dt>{copy.batchSizes}</dt><dd>{selectedRecord.request.concurrencies.map((value) => `${value}×`).join(" / ")}</dd></div>
              <div><dt>{copy.repetitions}</dt><dd>{selectedRecord.request.repetitions}</dd></div>
              <div><dt>{copy.warmup}</dt><dd>{selectedRecord.request.warmup ? copy.enabled : copy.disabled}</dd></div>
              {servingRecord && <><div><dt>{copy.requestUsage}</dt><dd>{(servingProvenance?.workload.request_usage ?? servingRecord.request.request_usage) ? copy.enabled : copy.disabled}</dd></div><div><dt>{copy.cachePolicy}</dt><dd>{servingProvenance ? copy.coldPrompt : copy.unavailable}</dd></div></>}
              {servingProvenance && <>
                <div><dt>{copy.runtimeName}</dt><dd>{servingProvenance.runtime.name ?? copy.unavailable}</dd></div>
                <div><dt>{copy.runtimeVersion}</dt><dd>{servingProvenance.runtime.version ?? copy.unavailable}</dd></div>
                <div><dt>{copy.shareBackend}</dt><dd>{servingProvenance.runtime.backend ?? copy.unavailable}</dd></div>
                <div><dt>{copy.runtimeBuild}</dt><dd>{servingProvenance.runtime.build ?? copy.unavailable}</dd></div>
                <div><dt>{copy.runtimeVariant}</dt><dd>{servingProvenance.runtime.variant ?? copy.unavailable}</dd></div>
                <div><dt>{copy.runtimePlugin}</dt><dd>{servingProvenance.runtime.plugin_version ?? copy.unavailable}</dd></div>
                <div><dt>{copy.shareAppVersion}</dt><dd>{servingProvenance.app_version}</dd></div>
                <div><dt>{copy.topology}</dt><dd>{servingProvenance.execution.topology}</dd></div>
                <div><dt>{copy.memoryScope}</dt><dd>{servingProvenance.execution.memory_scope}</dd></div>
                <div><dt>{copy.modelFormat}</dt><dd>{servingProvenance.model.format}</dd></div>
                {servingProvenance.model.format === 'gguf' && servingProvenance.model.metadata && (() => {
                  const model = ggufModelName(servingProvenance.model.metadata);
                  return (
                    <div>
                      <dt>{copy.shareModelName}</dt>
                      <dd>{model ? <QualifiedValue value={model.name} qualifiers={model.qualifiers} /> : copy.unavailable}</dd>
                    </div>
                  );
                })()}
                <div><dt>{copy.modelStatus}</dt><dd>{servingProvenance.model.status}</dd></div>
                <div><dt>{copy.shareModelSize}</dt><dd>{servingProvenance.model.size_bytes == null ? copy.unavailable : formatBytes(servingProvenance.model.size_bytes)}</dd></div>
                <div><dt>{copy.modelSource}</dt><dd>{modelSource?.repository ?? copy.unavailable}</dd></div>
                <div><dt>{copy.modelRevision}</dt><dd>{modelSource?.revision ?? copy.unavailable}</dd></div>
                {servingProvenance.workload.inputs.map(input => <div key={input.bytes}><dt className="performance-setting-term"><span>{copy.inputHash}</span><span>{input.bytes}</span></dt><dd>{input.sha256}</dd></div>)}
              </>}
              <div>
                <dt>{copy.executionDevice}</dt>
                <dd>
                  {provenance?.environment?.execution?.mode === 'cpu'
                    ? 'CPU'
                    : selectedGpuNames.length > 0
                      ? <ul className="performance-gpu-list">{selectedGpuNames.map((gpuName, index) => <li key={index}>{gpuName}</li>)}</ul>
                      : copy.unavailable}
                </dd>
              </div>
              <div>
                <dt>{copy.shareOs}</dt>
                <dd>
                  {hostOs ? <QualifiedValue value={hostOs} qualifiers={hostOsQualifiers} /> : copy.unavailable}
                </dd>
              </div>
              <div>
                <dt>{copy.processor}</dt>
                <dd>
                  {provenance?.environment?.cpu
                    ? <QualifiedValue value={normalizeDisplayText(provenance.environment.cpu.name ?? copy.unavailable)} qualifiers={[formatCpuCores(provenance.environment.cpu)]} />
                    : copy.unavailable}
                </dd>
              </div>
              <div><dt>{copy.systemMemory}</dt><dd>{typeof provenance?.environment?.system_memory_bytes === 'number' ? formatBytes(provenance.environment.system_memory_bytes) : copy.unavailable}</dd></div>
              <div><dt>{copy.modelHash}</dt><dd>{typeof modelHash === 'string' ? modelHash : copy.unavailable}</dd></div>
            </dl>{servingProvenance && <><p>{copy.hostScope}</p><p>{copy.sourceHint}</p><h3 className="performance-details-heading">{copy.recordedSettings}</h3><RecordedSettings settings={servingProvenance.execution.settings} copy={copy} /></>}
              {servingRecord && <dl className="performance-run-config">{servingRecord.result.rows.map(row => (
                <div key={row.id}>
                  <dt className="performance-trial-term">
                    <span>{`${formatInputSize(row.input_bytes)} / ${row.concurrency}× / ${row.max_output_tokens}`}</span>
                    <span className="performance-trial-rep">{`#${row.repetition}`}</span>
                  </dt>
                  <dd className="performance-dd-stack">
                    <span>{`${copy.usageStatus}: ${({ complete: copy.usageComplete, partial: copy.usagePartial, missing: copy.usageMissing, invalid: copy.usageInvalid })[row.usage_status]}`}</span>
                    <span>{`${copy.finishReasons}: ${row.finish_reasons.join(' / ')}`}</span>
                  </dd>
                </div>
              ))}</dl>}
            </div></details>}
            {visibleResult && visibleResult.args.length > 0 && <details className="performance-details"><summary>{copy.effectiveArgs}</summary><div className="performance-details-body"><CommandLineViewer argv={visibleResult.args} engineArgv={visibleResult.engine_args} context="recorded" framed={false} labels={commandToolsCopy[locale]} />{!visibleResult.engine_args?.length && (visibleResult.engine_args_error
              ? <p className="app-section-hint">{copy.engineCommandCaptureFailed} {normalizeDisplayText(visibleResult.engine_args_error)}</p>
              : runsThroughAutoHelper(visibleResult.args) && (
                visibleResult.provenance?.execution.topology === 'attached'
                  ? <p className="app-section-hint">{copy.engineCommandAttached}</p>
                  : <p className="app-section-hint">{copy.engineCommandNotRecorded}</p>
              ))}</div></details>}
          </div>
        </section>
        <div className="performance-sharing">
          {selectedRecord && (selectedRecord.result.status === 'complete'
            ? <PublicBenchmarkReview key={selectedRecord.id} record={selectedRecord} busy={busy || otherBenchmark || deleting || !!pendingDelete} copy={copy} onWorkingChange={setSharingBusy} onPublished={() => setSharingRevision(value => value + 1)} />
            : <section className="performance-share-note" aria-labelledby="performance-share-note-title"><h3 id="performance-share-note-title">{copy.publicReview}</h3><p>{copy.servingShareIncomplete}</p></section>)}
        </div>
      </div>
      <div className="performance-disclosures" hidden={section === 'shared'}>
        <details className="performance-details"><summary>{copy.metrics}</summary><div className="performance-details-body"><dl className="performance-metric-guide">
              <div><dt>{copy.firstOutput}</dt><dd>{copy.firstOutputHint}</dd></div>
              <div><dt>{copy.prefillRate}</dt><dd>{copy.prefillRateHint}</dd></div>
              <div><dt>{copy.prefillTotalRate}</dt><dd>{copy.prefillTotalRateHint}</dd></div>
              <div><dt>{copy.decodeRate}</dt><dd>{copy.decodeRateHint}</dd></div>
              <div><dt>{copy.decodeTotalRate}</dt><dd>{copy.decodeTotalRateHint}</dd></div>
              <div><dt>{copy.decodeSpeedup}</dt><dd>{copy.decodeSpeedupHint}</dd></div>
              <div><dt>{copy.tpot}</dt><dd>{copy.tpotHint}</dd></div>
              <div><dt>{copy.reportedRate}</dt><dd>{copy.reportedRateHint}</dd></div>
              <div><dt>{copy.e2e}</dt><dd>{copy.e2eHint}</dd></div>
              <div><dt>{copy.memory}</dt><dd>{copy.servingMemoryHint}</dd></div>
            </dl><p>{copy.medianHint}</p></div></details>
      </div>
      <div hidden={section !== 'shared'}><BenchmarkOwnedList busy={busy || otherBenchmark} copy={copy} revision={sharingRevision} /></div>
    </div>
    <ConfirmDialog open={!!pendingDelete} title={copy.deleteTitle} confirmLabel={copy.deleteHistory} busy={deleting}
      confirmDisabled={busy || otherBenchmark || exporting || sharingBusy || historyLoading}
      description={<>{pendingDelete && <p className="performance-delete-target"><strong>{benchmarkHistoryModelLabel(pendingDelete) || copy.unavailable}</strong><span>{new Date(pendingDelete.createdAt).toLocaleString()}</span></p>}<p>{copy.deleteHint}</p>{deleteError && <FeedbackBanner tone="error">{copy.deleteError}</FeedbackBanner>}</>}
      onConfirm={() => void deleteSelectedHistory()} onCancel={() => { if (!deleting) setPendingDelete(null); }} />
  </PageFrame>;
}
