import { createContext, useContext } from 'react';
import type { AppConfig, ServerStatus, SessionDefinition, SessionStatus } from '../api/types';
import type { ProfileApplication } from '../config/profiles/settingsProfiles';
import { newSessionDefinition } from '../runtime/sessionUtils';

/** The request-level settings one chat send runs with, read from the profile
 * applied to its target. */
export type ModelProfile = {
  runtime_defaults?: string[];
  id: string; name: string; temperature: number; top_p: number; top_k: number; reasoning_effort: string;
  chat_options: AppConfig["chat_options"]; system_prompt: string; stop_strings: string[];
};

export const MANAGE_MODEL_RUNTIMES = 'aiolm:manage-model-runtimes';
export type ExecutionTarget = { kind: 'default' } | { kind: 'session'; sessionId: string } | { kind: 'benchmark'; id: string };
export interface ModelSettingsRequest {
  target: ExecutionTarget;
  config?: AppConfig;
  definition?: SessionDefinition;
  section?: string;
  freshSelection?: boolean;
  systemPrompt?: string;
  application?: ProfileApplication;
  temporary?: boolean;
  onApply?: (cfg: AppConfig, application?: ProfileApplication, options?: { temporary?: boolean }) => Promise<void> | void;
}
/**
 * The editor request for picking a model. While the default slot is free the
 * pick fills it. Once it holds a model, the pick becomes a new session that
 * loads alongside it, so the editor offers Run instead of only Stop. `config`
 * is the previewed choice, if any; otherwise the editor starts from `cfg`.
 */
export function modelChoiceRequest(cfg: AppConfig, defaultState: ServerStatus['state'], config?: AppConfig, section?: string, freshSelection = false): ModelSettingsRequest {
  const step = section ? { section } : {};
  const fresh = freshSelection ? { freshSelection: true } : {};
  if (!['running', 'starting', 'stopping'].includes(defaultState)) return { target: { kind: 'default' }, ...step, ...fresh, ...(config ? { config } : {}) };
  const definition = newSessionDefinition(config ?? cfg);
  return { target: { kind: 'session', sessionId: definition.id }, definition, ...step, ...fresh };
}

/**
 * The editor request for attaching a projector to the default slot's model.
 * The editor restarts a loaded model on apply, so the choice never has to wait
 * for an unload.
 */
export function projectorChoiceRequest(cfg: AppConfig, path: string): ModelSettingsRequest {
  return { target: { kind: 'default' }, config: { ...cfg, mmproj: path }, section: 'adapters' };
}

export interface ModelSettingsContext {
  open: (request: ModelSettingsRequest) => void;
  suspended: boolean;
  resume: () => void;
  getRequestConfig: (sessionId: string, fallback: AppConfig, status?: ServerStatus | SessionStatus) => AppConfig;
  getRequestProfile: (sessionId: string, cfg: AppConfig) => ModelProfile | null;
  /**
   * Starts the remembered last launch in the default slot without opening the
   * editor. Resolves false when there is none to start. Hosts that cannot
   * launch models may omit it.
   */
  startLast?: () => Promise<boolean>;
  /**
   * Starts a complete request in the default slot without opening the editor.
   * Resolves false when it lacks a configuration or a profile.
   */
  start?: (request: ModelSettingsRequest) => Promise<boolean>;
}

// Provider implementation updates must retain the context used by mounted consumers.
export const modelSettingsContext = createContext<ModelSettingsContext | null>(null);
export const useModelSettings = () => useContext(modelSettingsContext);
