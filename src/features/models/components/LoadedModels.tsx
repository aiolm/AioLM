import * as api from "@/shared/api/index";
import { useI18n } from "@/shared/i18n/i18n";
import { normalizeDisplayText } from "@/shared/lib/displayPaths";
import {
  DEFAULT_SESSION_ID,
  isRedundantSessionName,
  sessionPort,
  sessionStatusLabel
} from "@/shared/runtime/sessionUtils";
import ConfirmDialog from "@/shared/components/feedback/ConfirmDialog";
import EmptyState from "@/shared/components/display/EmptyState";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import ModelBadges from '@/shared/components/model/ModelBadges';
import ModelIcon from '@/shared/components/model/ModelIcon';
import { useModelNames } from '@/shared/components/model/ModelName';
import PanelFeedback from "@/shared/components/feedback/PanelFeedback";
import RuntimeSelectionLabel from '@/shared/components/model/RuntimeSelectionLabel';
import StableLabel from "@/shared/components/display/StableLabel";
import StatusBadge from "@/shared/components/display/StatusBadge";
import { LocalTaskCancelButton } from "@/shared/components/tasks/TaskCancellation";
import { modelDeletionCopy } from "../copy/modelDeletionCopy";
import { useMissingSessionModels } from "../hooks/useMissingSessionModels";
import { modelSettingsCopy } from "@/shared/i18n/copy/modelSettingsCopy";
import RuntimeFailureDetails from '@/shared/components/feedback/RuntimeFailureDetails';
import { lifecycleErrorHint } from '@/shared/runtime/serverLifecycle';
import "./loaded-models.css";
import { useLoadedModelsController, type LoadedModelsProps } from "../hooks/useLoadedModelsController";
/** One delivery from the library's shared detailed session subscription. */
export type SessionPoll = { sessions: api.SessionStatus[]; error?: undefined } | { sessions: api.SessionStatus[]; error: unknown };
const SESSION_STATES = ["stopped", "starting", "running", "stopping", "failed", "crashed"] as const;
function statusTone(state: api.SessionStatus["state"]): "neutral" | "success" | "warning" | "danger" {
  const label = sessionStatusLabel(state);
  if (label === "running") return "success";
  if (label === "starting" || label === "stopping") return "warning";
  return label === "failed" || label === "crashed" ? "danger" : "neutral";
}
function statusCopy(state: api.SessionStatus["state"], t: ReturnType<typeof useI18n>["t"]): string {
  const label = sessionStatusLabel(state);
  if (label === "running") return t("ui.sessionRunning");
  if (label === "starting") return t("ui.sessionStarting");
  if (label === "crashed") return t("ui.sessionCrashed");
  if (label === "failed") return t("ui.sessionFailed");
  return label === "stopping" ? t("status.working") : t("ui.sessionStopped");
}
/**
 * Named sessions in the model library: saved ones, the one being edited and
 * any unsaved session that is loading, loaded or failed, each with its own
 * load, stop, cancel, unload and failure details. The default target is
 * controlled from the header and the conversation, so the library does not
 * repeat it as a separate loaded-model list.
 *
 * Status comes from the library's single detailed session subscription, which
 * pauses while the page is hidden; this component adds no polling of its own.
 */
export default function LoadedModels(props: LoadedModelsProps) {
  const { allDefinitions, t, locale, copy, cfg, definitions, selectedId, setSelectedId, detailsOpen, setDetailsOpen, editing, setEditing, busyIds, loadingIds, failure, pendingNavigation, setPendingNavigation, pendingDelete, setPendingDelete, definitionsById, performSelection, selectDefinition, saveDefinition, addDefinition, requestNewDefinition, load, stop, cancelLoad, remove, requestRemove, updateEditing, closeDetails, openSettings, rowFor, sessionBusy, modelSettings } = useLoadedModelsController(props);
  const missingModels = useMissingSessionModels(definitions);
  const missingCopy = modelDeletionCopy[locale];
  const settingsButton = (definition: api.SessionDefinition) =>
    // Opening settings only reads; the apply itself is what has to wait for a
    // transition, and it says so, so a loading or stopping model stays inspectable.
    <button type="button" className="app-button app-button--secondary app-button--sm" disabled={!modelSettings} data-icon="settings" onClick={() => openSettings(definition)}>{modelSettingsCopy[locale].title}</button>;
  const canRetryDefinition = (definition: api.SessionDefinition, state: api.SessionStatus["state"], rowDefinition: api.SessionDefinition) =>
    (state === "failed" || state === "crashed")
    && !sessionBusy(definition.id)
    && rowDefinition.models.primary_model.trim().length > 0
    && !missingModels.has(rowDefinition.models.primary_model);
  const lifecycleButton = (definition: api.SessionDefinition, state: api.SessionStatus["state"], rowDefinition: api.SessionDefinition) =>
    (loadingIds.has(definition.id) || state === "starting") && state !== "stopping"
      ? <LocalTaskCancelButton taskId={`session-load-${definition.id}`} className="app-button app-button--secondary app-button--sm" onClick={() => void cancelLoad(definition.id)} disabled={busyIds.has(definition.id)}>{t("common.cancel")}</LocalTaskCancelButton>
      : state === "running"
        ? <button type="button" className="app-button app-button--secondary app-button--sm" data-icon="stop" onClick={() => void stop(definition.id)} disabled={sessionBusy(definition.id)}><StableLabel value={t("ui.sessionStop")} labels={[t("ui.sessionStart"), t("status.working")]} /></button>
        : <button type="button" className="app-button app-button--secondary app-button--sm" data-icon="play" onClick={() => void load(rowDefinition)} disabled={sessionBusy(definition.id) || state === "stopping" || !rowDefinition.models.primary_model.trim() || missingModels.has(rowDefinition.models.primary_model)} title={!rowDefinition.models.primary_model.trim() ? t("ui.sessionNoModel") : missingModels.has(rowDefinition.models.primary_model) ? missingCopy.sessionModelMissing : undefined}><StableLabel value={state === "stopping" ? t("status.working") : t("ui.sessionStart")} labels={[t("ui.sessionStop"), t("ui.sessionStart"), t("status.working")]} /></button>;
  const rowSummary = (name: string, model: string, displayedModel: string, redundantName: boolean) =>
    redundantName ? (
      <span className="min-w-0">
        <span className="block app-text-wrap text-sm font-medium">
          <ModelIcon model={model} />
          {displayedModel || name}
          {missingModels.has(model) && <span className="ml-1 ui-color-danger" title={missingCopy.sessionModelMissing}>({missingCopy.sessionModelMissingBadge})</span>}
        </span>
      </span>
    ) : (
      <span className="min-w-0">
        <span className="block app-text-wrap text-sm font-medium">{name}</span>
        <span className="mt-0.5 block app-text-wrap text-xs ui-color-muted">
          <ModelIcon model={model} />
          {displayedModel || t("ui.sessionNoModel")}
          {missingModels.has(model) && <span className="ml-1 ui-color-danger" title={missingCopy.sessionModelMissing}>({missingCopy.sessionModelMissingBadge})</span>}
        </span>
      </span>
    );
  const rowName = (definition: api.SessionDefinition) => normalizeDisplayText(definition.name || (definitionsById.has(definition.id) ? definition.id : t("ui.newSession")));

  // Saved sessions, the one being edited, and a named session that is live
  // without being saved, so every loaded or failed named session keeps its
  // controls here.
  const sessionRows = allDefinitions
    .filter(definition => definition.id !== DEFAULT_SESSION_ID
      && (definitionsById.has(definition.id) || editing?.id === definition.id || rowFor(definition).state !== "stopped"))
    .map(definition => ({ definition, ...rowFor(definition) }));
  const sessionModelNames = useModelNames(sessionRows.map(item => item.model));

  return (
    <section className="loaded-models" aria-label={copy.saved} data-testid="loaded-models">
      {failure && <PanelFeedback><FeedbackBanner tone="error">{normalizeDisplayText(failure)}</FeedbackBanner></PanelFeedback>}
      <details className="loaded-models-saved">
        <summary><span>{copy.saved}</span> <span className="models-list-count">{definitions.length}</span></summary>
        <div className="loaded-models-saved-content">
          <div className="loaded-models-saved-heading">
            <p className="text-xs ui-color-muted">{t("ui.sessionsIntro")}</p>
            <button type="button" className="app-button app-button--secondary app-button--sm" onClick={requestNewDefinition} disabled={!cfg}>{t("ui.newSession")}</button>
          </div>
          {sessionRows.length === 0
            ? <EmptyState title={copy.savedEmpty} description={t("ui.sessionEmpty")} />
            : <div className="app-card app-card--tight sessions-list" role="group" aria-label={copy.saved}>
              {sessionRows.map(({ definition, status, state, rowDefinition, model, runtimeConfig }, index) => {
                const expanded = detailsOpen && selectedId === definition.id;
                const name = rowName(definition);
                const displayedModel = sessionModelNames[index] ?? "";
                const redundantName = Boolean(model.trim()) && isRedundantSessionName(name, model, displayedModel);
                const primaryLabel = redundantName ? (displayedModel || name) : name;
                const failed = state === "failed" || state === "crashed";
                const failureHint = status?.error ? lifecycleErrorHint(status.error, locale, status.error_code) : undefined;
                return (
                  <article key={definition.id} className={`app-list-row session-entry${expanded ? " is-selected" : ""}`} aria-label={primaryLabel}>
                    <div className="session-entry-main">
                      <button type="button" className="app-list-row__action session-entry-name" onClick={() => expanded ? closeDetails() : selectDefinition(definition)} aria-expanded={expanded} aria-controls={expanded ? `session-details-${definition.id}` : undefined} title={copy.sessionDetails}>
                        <svg aria-hidden="true" className="session-entry-chevron" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ transform: expanded ? "rotate(0deg)" : "rotate(-90deg)" }}><path d="m6 8 4 4 4-4" /></svg>
                        {rowSummary(name, model, displayedModel, redundantName)}
                      </button>
                      <StatusBadge tone={statusTone(state)} label={statusCopy(state, t)} labels={SESSION_STATES.map(item => statusCopy(item, t))} />
                      <span className="session-entry-runtime"><RuntimeSelectionLabel config={runtimeConfig} /></span>
                      <div className="session-entry-actions">
                        {settingsButton(definition)}
                        {lifecycleButton(definition, state, rowDefinition)}
                      </div>
                    </div>
                    {(status?.error || failed && status?.log_tail) && <FeedbackBanner tone="error" className="session-entry-error"><RuntimeFailureDetails error={status.error} log={failed ? status.log_tail : undefined} code={status?.error_code} hint={failureHint} recovery={{
                      ...(modelSettings && cfg ? { onOpenModels: () => openSettings(definition) } : {}),
                      ...(canRetryDefinition(definition, state, rowDefinition) ? { onRetry: () => void load(rowDefinition) } : {}),
                    }} /></FeedbackBanner>}
                    {expanded && <div id={`session-details-${definition.id}`} className="session-entry-details">
                      <ModelBadges mode="detail" model={model} localPath={model} />
                      {status && state !== "stopped" && <div className="session-entry-diagnostics text-xs ui-color-muted">
                        <span>{t("ui.sessionPortLabel", { port: sessionPort(status) || "—" })}</span>
                        {status.pid && <span>{t("ui.sessionPidLabel", { pid: status.pid })}</span>}
                        {status.active_requests !== undefined && <span>{t("ui.sessionRequestsLabel", { count: status.active_requests })}</span>}
                      </div>}
                      {!failed && state !== "stopped" && <pre tabIndex={0} role="region" aria-label={t("ui.diagnosticsTitle")} className="session-entry-log">{normalizeDisplayText(status?.log_tail || t("ui.noDiagnostics"))}</pre>}
                      <div className="grid gap-3 app-form-grid">
                        <label className="text-xs ui-color-muted">{t("ui.sessionName")}<input className="app-input mt-1" disabled={sessionBusy(definition.id)} value={normalizeDisplayText(rowDefinition.name)} onChange={(event) => updateEditing({ name: event.target.value })} placeholder={t("ui.sessionNamePlaceholder")} /></label>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button type="button" className="app-button app-button--primary app-button--sm" onClick={() => void saveDefinition()} disabled={sessionBusy(definition.id)}>{t("ui.saveSession")}</button>
                        {state === "running" && <button type="button" className="app-button app-button--ghost app-button--sm" data-icon="stop" onClick={() => void stop(definition.id, true)} disabled={sessionBusy(definition.id)}>{t("ui.sessionUnload")}</button>}
                        <button type="button" className="app-button app-button--ghost app-button--sm ml-auto" data-icon="delete" onClick={() => requestRemove(rowDefinition)} disabled={sessionBusy(definition.id)}>{t("ui.sessionDelete")}</button>
                      </div>
                    </div>}
                  </article>
                );
              })}
            </div>}
        </div>
      </details>
      <ConfirmDialog open={pendingNavigation !== null} title={t("ui.gpuUnsaved")} description={t("ui.sessionUnsavedSwitchHint")} confirmLabel={t("ui.undoProfileChanges")} tone="danger" onConfirm={() => {
        const next = pendingNavigation;
        setPendingNavigation(null);
        if (next?.kind === "select") performSelection(next.definition);
        else if (next?.kind === "new") addDefinition();
        else if (next?.kind === "close") {
          setEditing(null);
          setSelectedId(DEFAULT_SESSION_ID);
          setDetailsOpen(false);
        }
      }} onCancel={() => setPendingNavigation(null)} />
      <ConfirmDialog
        open={pendingDelete !== null}
        title={copy.removeTitle}
        description={copy.removeBody.replace('{name}', normalizeDisplayText(pendingDelete?.name ?? ''))}
        confirmLabel={t("ui.sessionDelete")}
        tone="danger"
        onConfirm={() => {
          const target = pendingDelete;
          setPendingDelete(null);
          if (target) void remove(target);
        }}
        onCancel={() => setPendingDelete(null)}
      />
    </section>
  );
}
