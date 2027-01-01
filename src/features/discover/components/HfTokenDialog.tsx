import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { hfTokenCopy } from "@/shared/i18n/copy/hfTokenCopy";
import { useI18n } from "@/shared/i18n/i18n";
import { checkHfToken, clearHfToken, saveHfToken, useHfTokenStatus } from "@/shared/state/hfTokenStore";
import Badge from "@/shared/components/display/Badge";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import StableLabel from "@/shared/components/display/StableLabel";

export interface HfTokenDialogProps {
  open: boolean;
  onClose: () => void;
  onSaved?: () => void;
}

function HfTokenDialogContent({ onClose, onSaved }: Omit<HfTokenDialogProps, "open">) {
  const { locale } = useI18n();
  const copy = hfTokenCopy[locale];
  const { configured } = useHfTokenStatus();
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "info" | "error"; message: string } | null>(null);

  const id = useId();
  const titleId = `${id}-title`;
  const hintId = `${id}-hint`;
  const inputId = `${id}-input`;

  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const unmountingRef = useRef(false);

  useEffect(() => {
    unmountingRef.current = false;
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      unmountingRef.current = true;
      window.cancelAnimationFrame(frame);
      if (dialog.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.setAttribute("closedby", busy ? "none" : "any");
  }, [busy]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || "closedBy" in HTMLDialogElement.prototype) return;
    const outside = (event: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };
    let pressedOutside = false;
    const onPointerDown = (event: PointerEvent) => {
      pressedOutside = outside(event);
    };
    const onPointerUp = (event: PointerEvent) => {
      if (pressedOutside && outside(event) && !busyRef.current) {
        dialog.close();
      }
      pressedOutside = false;
    };
    dialog.addEventListener("pointerdown", onPointerDown);
    dialog.addEventListener("pointerup", onPointerUp);
    return () => {
      dialog.removeEventListener("pointerdown", onPointerDown);
      dialog.removeEventListener("pointerup", onPointerUp);
    };
  }, []);

  const handleSave = async () => {
    if (busyRef.current || !input.trim()) return;
    busyRef.current = true;
    setBusy(true);
    setFeedback(null);
    let saved = false;
    try {
      await saveHfToken(input);
      saved = true;
      setInput("");
    } catch (cause) {
      setFeedback({
        tone: "error",
        message: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
    if (saved) {
      onSaved?.();
    }
  };

  const handleCheck = async () => {
    if (busyRef.current || input.trim()) return;
    busyRef.current = true;
    setBusy(true);
    setChecking(true);
    setFeedback(null);
    try {
      const result = await checkHfToken();
      if (!result.valid) {
        setFeedback({ tone: "error", message: copy.checkRejected });
      } else {
        setFeedback({
          tone: "info",
          message: result.account
            ? copy.checkAcceptedAccount.replace("{name}", result.account)
            : copy.checkAccepted,
        });
      }
    } catch (cause) {
      setFeedback({
        tone: "error",
        message: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      busyRef.current = false;
      setBusy(false);
      setChecking(false);
    }
  };

  const handleClear = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await clearHfToken();
      setInput("");
      setFeedback({ tone: "info", message: copy.cleared });
    } catch (cause) {
      setFeedback({
        tone: "error",
        message: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return createPortal(
    <dialog
      ref={dialogRef}
      className="app-dialog hf-token-dialog"
      aria-labelledby={titleId}
      aria-describedby={hintId}
      aria-busy={busy || undefined}
      onCancel={(event) => {
        if (busyRef.current) event.preventDefault();
      }}
      onClose={() => {
        if (dialogRef.current) dialogRef.current.returnValue = "";
        if (!unmountingRef.current && !busyRef.current) onCloseRef.current();
      }}
    >
      <div className="hf-token-dialog__panel">
        <div className="hf-token-dialog__header">
          <h2 id={titleId}>{copy.title}</h2>
          <Badge tone={configured ? "success" : "neutral"}>
            <StableLabel
              value={configured ? copy.configured : copy.notConfigured}
              labels={[copy.configured, copy.notConfigured]}
            />
          </Badge>
        </div>
        <p id={hintId} className="hf-token-dialog__hint">
          {copy.hint}
        </p>
        <form
          className="mt-4 space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSave();
          }}
        >
          <div>
            <label htmlFor={inputId} className="block text-xs ui-color-muted">
              {copy.label}
            </label>
            <input
              ref={inputRef}
              id={inputId}
              type="password"
              autoComplete="off"
              value={input}
              onChange={(event) => setInput(event.target.value)}
              placeholder={copy.placeholder}
              disabled={busy}
              className="app-input mt-1"
            />
          </div>
          {feedback && (
            <FeedbackBanner
              tone={feedback.tone === "error" ? "error" : "success"}
              onDismiss={() => setFeedback(null)}
            >
              {feedback.message}
            </FeedbackBanner>
          )}
          <div className="hf-token-dialog__actions">
            {configured && (
              <button
                type="button"
                onClick={() => void handleCheck()}
                disabled={busy || input.trim().length > 0}
                title={input.trim().length > 0 ? copy.saveBeforeCheck : undefined}
                className="app-button app-button--secondary" data-icon="probe"
              >
                <StableLabel value={checking ? copy.checking : copy.check} labels={[copy.check, copy.checking]} />
              </button>
            )}
            {configured && (
              <button
                type="button"
                onClick={() => void handleClear()}
                disabled={busy}
                className="app-button app-button--secondary hf-token-dialog__clear" data-icon="delete"
              >
                {copy.clear}
              </button>
            )}
            <button
              type="button"
              onClick={() => dialogRef.current?.close()}
              disabled={busy}
              className="app-button app-button--secondary"
            >
              {copy.close}
            </button>
            <button
              type="submit"
              disabled={busy || !input.trim()}
              className="app-button app-button--primary"
            >
              {copy.save}
            </button>
          </div>
        </form>
      </div>
    </dialog>,
    document.body,
  );
}

/** Modal dialog for configuring a Hugging Face access token on demand in Discover. */
export default function HfTokenDialog({ open, onClose, onSaved }: HfTokenDialogProps) {
  if (!open) return null;
  return <HfTokenDialogContent onClose={onClose} onSaved={onSaved} />;
}
