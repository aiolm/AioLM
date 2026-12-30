import type { SessionStatus } from '@/shared/api/types';
import { formatModelLabel, isModelFilePath, normalizeDisplayPath } from '@/shared/lib/displayPaths';
import { loadedModelPath } from '@/shared/runtime/loadedModel';
import { isServerRunning } from '@/shared/runtime/serverLifecycle';

export function embeddingSessions(sessions: SessionStatus[]): SessionStatus[] {
  return sessions.filter(session => isServerRunning(session.state) && session.engine?.embedding_model && session.url);
}

/** The embedding model to show: a separately configured one, otherwise the file the session loaded
 * rather than the id its engine reports for it. */
export function embeddingSessionModel(session: SessionStatus): string {
  const embedding = session.engine?.embedding_model;
  return embedding && embedding !== session.model ? embedding : loadedModelPath(session);
}

export function embeddingSessionLabel(session: SessionStatus): string {
  const name = session.name || session.id;
  const label = `${name} · ${formatModelLabel(embeddingSessionModel(session))}`;
  return name === session.id ? label : `${label} · ${session.id}`;
}

/** The model file the label shortens to its name, so models sharing a name stay distinct. */
export function embeddingSessionPath(session: SessionStatus): string | undefined {
  const model = embeddingSessionModel(session);
  return isModelFilePath(model) ? normalizeDisplayPath(model) : undefined;
}

/** Prefer the answering engine; ambiguous other sessions require an explicit selection. */
export function selectEmbeddingSession(sessions: SessionStatus[], answeringSessionId: string, selection: string): SessionStatus | undefined {
  const candidates = embeddingSessions(sessions);
  if (selection !== 'auto') return candidates.find(session => session.id === selection);
  return candidates.find(session => session.id === answeringSessionId) ?? (candidates.length === 1 ? candidates[0] : undefined);
}
