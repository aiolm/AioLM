import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../i18n/i18n";
import { normalizeDisplayText } from "../../lib/displayPaths";
import StableLabel from "../display/StableLabel";

type ConfirmDialogProps = {
  open: boolean;
  title: string;
  description: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  busy?: boolean;
  confirmDisabled?: boolean;
  scrollableDescription?: boolean;
  tone?: "primary" | "danger";
  /** Semantic verb glyph for the confirm action (delete, reset, open, …); cancel always takes close. */
  confirmIcon?: string;
  onConfirm: () => void;
  onCancel: () => void;
};

export default function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel: providedConfirmLabel,
  cancelLabel: providedCancelLabel,
  busy = false,
  confirmDisabled = false,
  scrollableDescription = false,
  tone = "danger",
  confirmIcon,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const { t } = useI18n();
  const confirmLabel = providedConfirmLabel ?? t("common.confirm");
  const cancelLabel = providedCancelLabel ?? t("common.cancel");
  const id = useId();
  const titleId = `${id}-title`;
  const descriptionId = `${id}-description`;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const invokerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !open) return;
    invokerRef.current = document.activeElement as HTMLElement | null;
    if (!dialog.open) dialog.showModal();
    const frame = window.requestAnimationFrame(() => cancelRef.current?.focus());
    return () => {
      window.cancelAnimationFrame(frame);
      if (dialog.open) dialog.close();
      const invoker = invokerRef.current;
      if (invoker?.isConnected && !invoker.closest('[inert]')) invoker.focus();
    };
  }, [open]);

  // Confirmations can originate inside an editor that becomes inert while saving.
  return createPortal(
    <dialog
      ref={dialogRef}
      className={`app-confirm-dialog${scrollableDescription ? " app-confirm-dialog--scrollable" : ""}`}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      aria-busy={busy || undefined}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onCancel();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" || event.key === "Tab") event.stopPropagation();
        if (event.key !== "Tab") return;
        const dialog = dialogRef.current;
        if (!dialog) return;
        const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        )).filter((element) => !element.hasAttribute("hidden"));
        const first = focusable[0];
        const last = focusable.at(-1);
        if (!first || !last) return;
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }}
    >
      <div className="app-confirm-dialog__panel">
        <div className="app-confirm-dialog__eyebrow">{t("common.confirm")}</div>
        <h2 id={titleId}>{normalizeDisplayText(title)}</h2>
        {/* A div, not a p: `description` is a ReactNode, and callers that
            pass structured content (a provenance table, a warning block)
            would otherwise nest block elements inside a paragraph. */}
        <div id={descriptionId} className="app-confirm-dialog__description" role={scrollableDescription ? "region" : undefined} aria-labelledby={scrollableDescription ? titleId : undefined} tabIndex={scrollableDescription ? 0 : undefined}>{typeof description === "string" ? normalizeDisplayText(description) : description}</div>
        <div className="app-confirm-dialog__actions">
          <button type="button" ref={cancelRef} className="app-button app-button--secondary" data-icon="close" disabled={busy} onClick={onCancel}><StableLabel value={busy ? t("common.wait") : cancelLabel} labels={[cancelLabel, t("common.wait")]} /></button>
          <button type="button" ref={confirmRef} className={`app-button app-button--${tone}`} data-icon={confirmIcon ?? (tone === "danger" ? "delete" : "check")} disabled={busy || confirmDisabled} onClick={onConfirm}><StableLabel value={busy ? t("common.wait") : confirmLabel} labels={[confirmLabel, t("common.wait")]} /></button>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}
