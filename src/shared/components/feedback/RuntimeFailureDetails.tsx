import DiagnosticDetails, { isLongDiagnostic, summarizeDiagnostic } from './DiagnosticDetails';
import { normalizeDisplayText } from '../../lib/displayPaths';
import VerificationOverride from './VerificationOverride';
import { useOptionalLocale } from '../../i18n/i18n';
import { translate, type UnifiedKey } from '../../i18n/i18nUnified';
import { classifyLifecycleError, type LifecycleErrorKind } from '../../runtime/serverLifecycle';

export interface RuntimeFailureRecovery {
  onOpenModels?: () => void;
  onOpenRuntimes?: () => void;
  onOpenApi?: () => void;
  onRetry?: () => void;
}

type RecoveryAction = { label: UnifiedKey; onClick: () => void };

function recoveryAction(kind: LifecycleErrorKind, recovery?: RuntimeFailureRecovery): RecoveryAction | null {
  switch (kind) {
    case 'file':
      return recovery?.onOpenModels ? { label: 'lifecycle.openModels', onClick: recovery.onOpenModels } : null;
    case 'model':
    case 'memory':
    case 'configuration':
      return recovery?.onOpenModels ? { label: 'chat.openModels', onClick: recovery.onOpenModels } : null;
    case 'runtime':
    case 'executable':
      return recovery?.onOpenRuntimes ? { label: 'lifecycle.openRuntimes', onClick: recovery.onOpenRuntimes } : null;
    case 'connection':
      return recovery?.onOpenRuntimes ? { label: 'lifecycle.openConnections', onClick: recovery.onOpenRuntimes } : null;
    case 'port':
      return recovery?.onOpenApi ? { label: 'lifecycle.openApi', onClick: recovery.onOpenApi } : null;
    case 'timeout':
    case 'exit':
      return recovery?.onRetry ? { label: 'error.tryAgain', onClick: recovery.onRetry } : null;
    default:
      return null;
  }
}

/**
 * A model failure shown where it happened. The original error and runtime log
 * remain the diagnostic detail; a localized hint and only the recovery actions
 * available at this call site are rendered beside it.
 */
export default function RuntimeFailureDetails({ error, log, cause, code, hint, recovery }: {
  error?: string | null;
  log?: string | null;
  cause?: unknown;
  code?: string;
  hint?: string | null;
  recovery?: RuntimeFailureRecovery;
}) {
  const locale = useOptionalLocale();
  const message = error?.trim() ? error : '';
  const tail = log?.trim() ? log : '';
  const rawGuidance = hint?.trim() ? hint : '';
  const guidance = rawGuidance && !message.includes(rawGuidance) ? rawGuidance : '';
  const kind = classifyLifecycleError(cause ?? error, code);
  const action = recoveryAction(kind, recovery);
  if (!message && !tail && !guidance && !action) return null;
  const detail = message && tail ? `${message}\n\n${tail}` : message || tail;
  return <>
    {guidance && <p className="app-diagnostic-summary">{normalizeDisplayText(guidance)}</p>}
    {!message && !tail ? null : !tail && !isLongDiagnostic(message)
      ? <p className="app-diagnostic-summary">{normalizeDisplayText(message)}</p>
      : <DiagnosticDetails summary={summarizeDiagnostic(message || tail)} detail={detail} />}
    {action && <div className="app-diagnostic-actions">
      <button type="button" className="app-button app-button--secondary app-button--sm" onClick={action.onClick}>{translate(locale, action.label)}</button>
    </div>}
    {message && <VerificationOverride message={message} />}
  </>;
}
