import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

/** Pixels the pointer must travel before a press becomes a drag, so a click stays a click. */
const DRAG_THRESHOLD = 5;
/** Distance from the list's edge at which a drag scrolls it. */
const EDGE = 28;

export interface ProjectDrag {
  /** The project being dragged, once the press has become a drag. */
  draggingId: string | null;
  /** Where it would land: before the project at this index; `ids.length` means last. */
  dropIndex: number | null;
  onPointerDown: (id: string, event: ReactPointerEvent<HTMLElement>) => void;
}

/** `ids` with `id` moved so it ends up before the item now at `target`. */
export function moveId(ids: string[], id: string, target: number): string[] {
  const from = ids.indexOf(id);
  if (from < 0) return ids;
  const rest = ids.filter((item) => item !== id);
  const at = Math.max(0, Math.min(rest.length, target > from ? target - 1 : target));
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

/**
 * Reorder project rows with the pointer. It uses pointer events rather than
 * HTML drag and drop, which the desktop window hands to the native drop
 * handler that takes attachments. Escape cancels a drag.
 */
export function useProjectDrag(ids: string[], container: () => HTMLElement | null, onReorder: (ids: string[]) => void, enabled: boolean): ProjectDrag {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const press = useRef<{ id: string; x: number; y: number; pointerId: number } | null>(null);
  const dragging = useRef(false);
  const latest = useRef({ ids, onReorder, dropIndex: null as number | null });
  latest.current.ids = ids;
  latest.current.onReorder = onReorder;

  const targetAt = useCallback((y: number) => {
    const rows = Array.from(container()?.querySelectorAll<HTMLElement>("[data-project-id]") ?? []);
    const index = rows.findIndex((row) => {
      const header = row.querySelector<HTMLElement>(".chat-side-project-row") ?? row;
      const rect = header.getBoundingClientRect();
      return y < rect.top + rect.height / 2;
    });
    return index < 0 ? rows.length : index;
  }, [container]);

  const finish = useCallback((commit: boolean) => {
    const pressed = press.current;
    const target = latest.current.dropIndex;
    const wasDragging = dragging.current;
    press.current = null;
    dragging.current = false;
    latest.current.dropIndex = null;
    setDraggingId(null);
    setDropIndex(null);
    if (!wasDragging || !pressed) return;
    // The click that ends a drag must not also fold the project.
    const swallow = (event: MouseEvent) => { event.stopPropagation(); event.preventDefault(); };
    window.addEventListener("click", swallow, { capture: true, once: true });
    window.setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
    if (!commit || target === null) return;
    const next = moveId(latest.current.ids, pressed.id, target);
    if (next.some((id, index) => id !== latest.current.ids[index])) latest.current.onReorder(next);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const onMove = (event: PointerEvent) => {
      const pressed = press.current;
      if (!pressed || event.pointerId !== pressed.pointerId) return;
      if (!dragging.current) {
        if (Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) < DRAG_THRESHOLD) return;
        dragging.current = true;
        setDraggingId(pressed.id);
      }
      event.preventDefault();
      const list = container();
      if (list) {
        const rect = list.getBoundingClientRect();
        if (event.clientY < rect.top + EDGE) list.scrollTop -= 12;
        else if (event.clientY > rect.bottom - EDGE) list.scrollTop += 12;
      }
      const target = targetAt(event.clientY);
      latest.current.dropIndex = target;
      setDropIndex(target);
    };
    const onUp = (event: PointerEvent) => { if (press.current?.pointerId === event.pointerId) finish(true); };
    const onCancel = () => finish(false);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && dragging.current) { event.preventDefault(); event.stopPropagation(); finish(false); }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [enabled, container, targetAt, finish]);

  const onPointerDown = useCallback((id: string, event: ReactPointerEvent<HTMLElement>) => {
    if (!enabled || event.button !== 0 || event.pointerType === "touch") return;
    // The row's own buttons (+ and ⋯) keep their clicks.
    if ((event.target as HTMLElement).closest(".chat-side-actions, input")) return;
    press.current = { id, x: event.clientX, y: event.clientY, pointerId: event.pointerId };
  }, [enabled]);

  return { draggingId, dropIndex, onPointerDown };
}
