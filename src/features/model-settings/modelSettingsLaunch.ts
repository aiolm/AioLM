import * as api from '../../shared/api/index';
import { executionSettings, mergeExecutionChanges } from '../../shared/config/executionSettings';
import { profileSettingsSnapshot, settingsEqual, type ProfileApplication } from '../../shared/config/settingsProfiles';
import { isLifecycleCancellation } from '../../shared/lib/serverLifecycle';
import { notifySessionStatusChanged, sessionConfig } from '../../shared/runtime/sessionUtils';
import { sessionHasActivity } from '../../shared/state/sessionActivity';
import { finishTask, updateTask } from '../../shared/state/taskRegistry';
import { saveLastModelLaunch } from '../../shared/state/lastModelLaunch';
import { type ModelSettingsRequest } from '../../shared/state/modelSettingsContext';
import { modelSettingsLaunchCopy } from '../../shared/i18n/modelSettingsLaunchCopy';
import type { LaunchCancellation, ProfilePersistenceOptions, SettingsEditor } from './modelSettingsPersistence';
import { appliedProfile, mergeProfileEditor, profileLibrary, profileTargetConfigPatch } from './profiles/profileEditor';
interface LaunchOptions extends ProfilePersistenceOptions {
  owner: LaunchCancellation; capturedEditor: SettingsEditor; saved: api.AppConfig; application: ProfileApplication;
  target: ModelSettingsRequest['target']; id: string; status: api.ServerStatus | api.SessionStatus | undefined;
  launchOnce: boolean;
  stage: (value: LaunchCancellation['stage'], phase: string) => void; assertNotCancelled: () => void;
}

export async function launchModelSettings({ latest, liveProfiles, setLaunching, copy, locale, open, owner, capturedEditor, saved, application, target, id, status, stage, assertNotCancelled, launchOnce }: LaunchOptions) {
          let handoffPending = false;
          try {
            await capturedEditor.request.onApply?.(saved, application);
            assertNotCancelled();
            stage('checking', modelSettingsLaunchCopy[locale].preflightChecking);
            const prepared = await api.preflightLaunch(saved, owner.id, id);
            handoffPending = true;
            assertNotCancelled();
            let launchConfig = saved;
            let launchApplication = application;
            if (launchOnce) {
              launchConfig = prepared;
              launchApplication = { ...application, model: prepared.active_model, settings: profileSettingsSnapshot(prepared) };
            } else if (!settingsEqual(executionSettings(saved), executionSettings(prepared))) {
              stage('saving', modelSettingsLaunchCopy[locale].pending);
              const canonical = await latest.current.updateConfig(latestCfg => {
                const definition = target.kind === 'session' ? latestCfg.sessions?.find(item => item.id === id) : undefined;
                if (target.kind === 'session' && !definition) throw new Error(copy.missing);
                const currentTarget = definition ? sessionConfig(latestCfg, definition) : latestCfg;
                if (!settingsEqual(executionSettings(saved), executionSettings(currentTarget))) throw new Error(copy.conflict + 'execution');
                const resolved = mergeExecutionChanges(saved, prepared, currentTarget);
                // Do not overwrite a profile edited while engine checks ran.
                const currentApplication = appliedProfile(currentTarget, id);
                if (!currentApplication || currentApplication.profile_id !== application.profile_id
                  || currentApplication.profile_revision !== application.profile_revision
                  || currentApplication.system_prompt !== application.system_prompt
                  || !settingsEqual(currentApplication.settings, application.settings)) throw new Error(copy.conflict + 'profile');
                launchApplication = { ...application, model: resolved.active_model, settings: profileSettingsSnapshot(resolved) };
                const library = profileLibrary(latestCfg);
                return profileTargetConfigPatch(latestCfg, resolved, mergeProfileEditor(latestCfg, {
                  library, baseRevision: library.revision, application: launchApplication, saveMode: 'all',
                }, id), definition ?? null);
              });
              const canonicalTarget = target.kind === 'session' ? sessionConfig(canonical, canonical.sessions!.find(item => item.id === id)!) : canonical;
              launchConfig = canonicalTarget;
              launchApplication = appliedProfile(launchConfig, id) ?? launchApplication;
            }
            updateTask(owner.id, { action: { label: launchOnce ? modelSettingsLaunchCopy[locale].reviewLaunch : modelSettingsLaunchCopy[locale].recoverLaunch, onClick: () => open({
              ...capturedEditor.request, config: launchConfig, application: launchApplication, section: 'model',
            }) } });
            assertNotCancelled();
            // Activity can start on this target while a lengthy check is
            // pending. Never interrupt its reply; other sessions keep running.
            if (!launchOnce && launchConfig !== saved) await capturedEditor.request.onApply?.(launchConfig, launchApplication);
            assertNotCancelled();
            const list = api.normalizeSessionList(await api.sessionList());
            assertNotCancelled();
            if (sessionHasActivity(id) || (list.find(item => item.id === id)?.active_requests ?? 0) > 0) throw new Error(copy.activity);
            stage('loading', modelSettingsLaunchCopy[locale].loadingModel);
            let readyStatus: api.ServerStatus | api.SessionStatus | undefined;
            if (target.kind === 'session') {
              readyStatus = await api.sessionStart(id, launchConfig, { persist: false, operationId: owner.id });
              handoffPending = false;
            } else {
              await latest.current.start(launchConfig, status?.state === 'running', { persist: false, operationId: owner.id });
              handoffPending = false;
              if (!owner.cancelled) readyStatus = await api.serverStatus().catch(() => undefined);
            }
            await owner.cancellation;
            if (!owner.cancelled) liveProfiles.current.set(id, { model: launchConfig.active_model, pid: readyStatus?.pid, application: structuredClone(launchApplication), launchOnce });
            if (owner.cancellationError) throw new Error(owner.cancellationError);
            // Only a launch that reached a ready model is offered again by Load
            // model and the header Start; a failed one stays in its task review.
            if (!owner.cancelled) saveLastModelLaunch(launchConfig, launchApplication);
            finishTask(owner.id, owner.cancelled ? 'cancelled' : 'completed');
          } catch (cause) {
            await owner.cancellation;
            const failure = owner.cancellationError && isLifecycleCancellation(cause) ? new Error(owner.cancellationError) : cause;
            const cancelled = isLifecycleCancellation(failure);
            finishTask(owner.id, cancelled ? 'cancelled' : 'failed', cancelled ? undefined : (failure instanceof Error ? failure.message : String(failure)));
          } finally {
            if (handoffPending) {
              handoffPending = false;
              await Promise.resolve(api.cancelLaunchPreflight?.(owner.id)).catch(() => undefined);
            }
            setLaunching(current => current?.id === owner.id ? null : current);
            void latest.current.refreshStatus().catch(() => undefined); notifySessionStatusChanged();
          }
}
