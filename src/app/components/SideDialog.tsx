import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { OverlayContainerContext } from "@/shared/components/controls/CustomSelect";

/**
 * A modal sheet at the edge of a narrow window, for the menu and the status
 * panel. Its content mounts only while it is open, and menus opened from it
 * are drawn inside it, since everything outside a modal dialog is inert.
 */
export default function SideDialog({ open, label, className, returnFocusRef, onClose, children }: {
  open: boolean;
  label: string;
  className: string;
  returnFocusRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [overlays, setOverlays] = useState<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return undefined;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) {
      dialog.close();
      returnFocusRef.current?.focus();
    }
    const onClick = (event: MouseEvent) => { if (event.target === dialog) onCloseRef.current(); };
    dialog.addEventListener("click", onClick);
    return () => dialog.removeEventListener("click", onClick);
  }, [open, returnFocusRef]);

  return (
    <dialog ref={ref} className={`app-side-dialog ${className}`} aria-label={label} onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <OverlayContainerContext.Provider value={overlays}>{open ? children : null}</OverlayContainerContext.Provider>
      <div ref={setOverlays} />
    </dialog>
  );
}
