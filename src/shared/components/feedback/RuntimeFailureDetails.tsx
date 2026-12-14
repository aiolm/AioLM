import DiagnosticDetails, { isLongDiagnostic, summarizeDiagnostic } from './DiagnosticDetails';
import { normalizeDisplayText } from '../../lib/displayPaths';
import VerificationOverride from './VerificationOverride';

/**
 * A model failure shown where it happened: the error stays the readable
 * summary and the runtime log reported with it sits behind the existing
 * diagnostic disclosure, so a startup failure can be read and copied in full
 * without a separate diagnostics page. Short errors without a log stay inline.
 */
export default function RuntimeFailureDetails({ error, log }: { error?: string | null; log?: string | null }) {
  const message = error?.trim() ? error : '';
  const tail = log?.trim() ? log : '';
  if (!message && !tail) return null;
  const detail = message && tail ? `${message}\n\n${tail}` : message || tail;
  return <>
    {!tail && !isLongDiagnostic(message)
      ? <p className="app-diagnostic-summary">{normalizeDisplayText(message)}</p>
      : <DiagnosticDetails summary={summarizeDiagnostic(message || tail)} detail={detail} />}
    {message && <VerificationOverride message={message} />}
  </>;
}
