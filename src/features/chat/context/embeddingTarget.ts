import type { SessionStatus } from '../../../shared/api/types';
import { formatModelLabel, isModelFilePath, normalizeDisplayPath } from '../../../shared/lib/displayPaths';
import { isServerRunning } from '../../../shared/lib/serverLifecycle';

export function embeddingSessions(sessions: SessionStatus[]): SessionStatus[] {
  return sessions.filter(session => isServerRunning(session.state) && session.engine?.embedding_model && session.url);
}

export function embeddingSessionLabel(session: SessionStatus): string {
  const name = session.name || session.id;
  const label = `${name} · ${formatModelLabel(session.engine?.embedding_model ?? session.model ?? '')}`;
  return name === session.id ? label : `${label} · ${session.id}`;
}

/** The model file the label shortens to its name, so models sharing a name stay distinct. */
export function embeddingSessionPath(session: SessionStatus): string | undefined {
  const model = session.engine?.embedding_model ?? session.model ?? '';
  return isModelFilePath(model) ? normalizeDisplayPath(model) : undefined;
}

/** Prefer the answering engine; ambiguous other sessions require an explicit selection. */
export function selectEmbeddingSession(sessions: SessionStatus[], answeringSessionId: string, selection: string): SessionStatus | undefined {
  const candidates = embeddingSessions(sessions);
  if (selection !== 'auto') return candidates.find(session => session.id === selection);
  return candidates.find(session => session.id === answeringSessionId) ?? (candidates.length === 1 ? candidates[0] : undefined);
}
