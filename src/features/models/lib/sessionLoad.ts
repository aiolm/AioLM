import type { Dispatch, RefObject, SetStateAction } from 'react';
import * as api from "@/shared/api/index";
import { IpcError, isIpcErrorKind } from "@/shared/api/ipcError";
import { useI18n } from "@/shared/i18n/i18n";
import { notifySessionStatusChanged } from "@/shared/runtime/sessionUtils";
import { sessionHasActivity } from "@/shared/state/sessionActivity";
import type { AppStore } from "@/shared/state/store";
import { finishTask, getTask, registerTask } from "@/shared/state/taskRegistry";
import { prepareSessionProfile } from "@/shared/config/profiles/prepareSessionProfile";
import { sameData } from '../hooks/useExecutionStore';
type EditSnapshot = { selectedId: string; editing: api.SessionDefinition | null };
interface SessionLoadOptions {
  store: AppStore; cfg: api.AppConfig | null; t: ReturnType<typeof useI18n>['t'];
  editing: api.SessionDefinition | null; hasUnsavedChanges: boolean;
  currentEdit: RefObject<EditSnapshot>; currentSelection: RefObject<string>;
  /** Marks only this session as loading; loads of other sessions keep their own state. */
  setLoading: (id: string, loading: boolean) => void;
  setFailure: Dispatch<SetStateAction<string | null>>;
  setEditing: Dispatch<SetStateAction<api.SessionDefinition | null>>;
  updateStatus: (id: string, update: (current: api.SessionStatus | undefined) => api.SessionStatus | undefined) => void;
  refresh: () => Promise<void>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The latest load of each session, keyed like its `session-load-<id>` task, so a
// late cancellation or failure of a superseded load cannot act on the next load
// of that session, and loads of different sessions never displace each other.
const sessionLoads = new Map<string, object>();

/** The in-flight load of one session, compared by identity to detect a newer load. */
export function currentSessionLoad(id: string): object | undefined {
  return sessionLoads.get(id);
}

export async function loadSession(definition: api.SessionDefinition, { store, cfg, t, editing, hasUnsavedChanges, currentEdit, currentSelection, setLoading, setFailure, updateStatus, setEditing, refresh }: SessionLoadOptions) {
    // Other sessions keep running, so only a reply on this session blocks the load.
    if (sessionHasActivity(definition.id)) {
      setFailure(t("ui.sessionActiveResponseLoad"));
      return;
    }
    const runnableDefinition = definition;
    if (!runnableDefinition.models.primary_model.trim()) {
      setFailure(t("ui.sessionNoModel"));
      return;
    }
    if (!cfg) return;
    const editSnapshot = currentEdit.current;
    const cleanEditor = editing?.id === runnableDefinition.id && !hasUnsavedChanges;
    let launchConfig = store.getConfig?.() ?? cfg;
    const loadOperation = {};
    sessionLoads.set(runnableDefinition.id, loadOperation);
    const current = () => sessionLoads.get(runnableDefinition.id) === loadOperation;
    const taskId = `session-load-${runnableDefinition.id}`;
    let cancelRequested = false;
    setLoading(runnableDefinition.id, true);
    setFailure(null);
    updateStatus(runnableDefinition.id, () => ({
      id: runnableDefinition.id,
      name: runnableDefinition.name || runnableDefinition.id,
      state: "starting",
      model: runnableDefinition.models.primary_model,
      mmproj: runnableDefinition.models.mmproj,
      draft_model: runnableDefinition.models.draft_model,
    }));
    registerTask({
      id: taskId,
      kind: "other",
      label: `${t("ui.sessionStart")}: ${runnableDefinition.name || runnableDefinition.id}`,
      phase: t("ui.sessionStarting"),
      interruptible: true,
      cancel: async () => {
        if (!current()) return;
        cancelRequested = true;
        try { await api.sessionStop(runnableDefinition.id); }
        catch (error) { if (current()) throw error; }
      },
    });
    try {
      launchConfig = await prepareSessionProfile(store, runnableDefinition);
      // Profile preparation persists resolved execution settings. Keep an untouched
      // editor aligned with that save, while retaining user edits and later selections.
      if (cleanEditor) {
        const prepared = (store.getConfig?.() ?? store.cfg)?.sessions?.find(item => item.id === runnableDefinition.id);
        if (prepared) setEditing(current => currentSelection.current === runnableDefinition.id
          && sameData({ selectedId: runnableDefinition.id, editing: current }, editSnapshot) ? structuredClone(prepared) : current);
      }
      if (cancelRequested || getTask(taskId)?.state !== 'running') throw new IpcError('cancelled', 'Session load cancelled.');
      const loaded = await api.sessionStart(runnableDefinition.id, launchConfig);
      notifySessionStatusChanged();
      updateStatus(loaded.id, () => loaded);
      finishTask(taskId, "completed");
    } catch (error) {
      const message = errorText(error);
      // Native failures and the local pre-handoff cancellation share a typed kind.
      const cancelled = isIpcErrorKind(error, 'cancelled');
      if (cancelled) {
        finishTask(taskId, "cancelled");
      } else {
        setFailure(message);
        finishTask(taskId, "failed", message);
      }
    } finally {
      // A newer load of this session owns its loading state until it settles.
      if (current()) {
        sessionLoads.delete(runnableDefinition.id);
        setLoading(runnableDefinition.id, false);
      }
      await refresh();
    }
}
