import { createContext, useContext } from 'react';
import type { AppConfig, ServerStatus, SessionDefinition, SessionStatus } from '../api/types';
import type { ProfileApplication } from '../config/settingsProfiles';

/** The request-level settings one chat send runs with, read from the profile
 * applied to its target. */
export type ModelProfile = {
  runtime_defaults?: string[];
  id: string; name: string; temperature: number; top_p: number; top_k: number; reasoning_effort: string;
  chat_options: AppConfig["chat_options"]; system_prompt: string; stop_strings: string[];
};

export const MANAGE_MODEL_RUNTIMES = 'aiolm:manage-model-runtimes';
export type ExecutionTarget = { kind: 'default' } | { kind: 'session'; sessionId: string } | { kind: 'benchmark' | 'project'; id: string };
export interface ModelSettingsRequest {
  target: ExecutionTarget;
  config?: AppConfig;
  definition?: SessionDefinition;
  section?: string;
  systemPrompt?: string;
  application?: ProfileApplication;
  temporary?: boolean;
  onApply?: (cfg: AppConfig, application?: ProfileApplication, options?: { temporary?: boolean }) => Promise<void> | void;
}
export interface ModelSettingsContext {
  open: (request: ModelSettingsRequest) => void;
  suspended: boolean;
  resume: () => void;
  getRequestConfig: (sessionId: string, fallback: AppConfig, status?: ServerStatus | SessionStatus) => AppConfig;
  getRequestProfile: (sessionId: string, cfg: AppConfig) => ModelProfile | null;
}

// Provider implementation updates must retain the context used by mounted consumers.
export const modelSettingsContext = createContext<ModelSettingsContext | null>(null);
export const useModelSettings = () => useContext(modelSettingsContext);
