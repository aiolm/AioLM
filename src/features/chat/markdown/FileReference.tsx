import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { isNativeRuntimeAvailable } from "../../../shared/api/transport";
import { isIpcErrorKind } from "../../../shared/api/ipcError";
import { openPath, revealPath } from "../../../shared/api/openTargets";
import type { Locale } from "../../../shared/i18n/i18nCatalog";
import { normalizeDisplayPath } from "../../../shared/lib/displayPaths";
import { chatInteractionCopy } from "../copy/chatInteractionCopy";
import { isRelativeFilePath } from "./markdown";

/**
 * The folder relative file references resolve against: the conversation's
 * work folder. Without one, a relative path stays plain text.
 */
export const ChatFileBaseContext = createContext<string | undefined>(undefined);

const ERROR_VISIBLE_MS = 4000;

export default function FileReference({ path, line, code, locale, children }: {
  path: string;
  line?: number;
  code: boolean;
  locale: Locale;
  children: ReactNode;
}) {
  const base = useContext(ChatFileBaseContext);
  const [error, setError] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);
  const copy = chatInteractionCopy[locale];
  const relative = isRelativeFilePath(path);
  if (!isNativeRuntimeAvailable() || (relative && !base)) {
    return code ? <code className="chat-markdown-code">{children}</code> : <span>{children}</span>;
  }
  const run = (action: (path: string, base?: string) => Promise<void>) => {
    setError(null);
    void action(path, relative ? base : undefined).catch((caught: unknown) => {
      // Declining the native prompt for a program is the user's answer, not a failure.
      if (isIpcErrorKind(caught, "denied")) return;
      setError(isIpcErrorKind(caught, "not_found") ? copy.fileNotFound : copy.fileOpenFailed);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setError(null), ERROR_VISIBLE_MS);
    });
  };
  const shown = normalizeDisplayPath(path) + (line ? `:${line}` : "");
  return (
    <span className={`chat-file-ref${code ? " chat-file-ref--code" : ""}`}>
      <button type="button" className="chat-file-ref-open" onClick={() => run(openPath)} title={`${copy.openFile}: ${shown}`}>
        {children}
      </button>
      <button type="button" className="chat-file-ref-reveal" onClick={() => run(revealPath)} aria-label={`${copy.revealFile}: ${shown}`} title={copy.revealFile} />
      {error && <span className="chat-file-ref-error" role="status">{error}</span>}
    </span>
  );
}
