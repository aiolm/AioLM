import { Children, createContext, isValidElement, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

export const ActivePanelContext = createContext(true);
type NoticeCount = { count: number; attention: number; signature: string };
const FeedbackContext = createContext<{
  target: HTMLDivElement | null;
  setTarget: (target: HTMLDivElement | null) => void;
  register: (id: string, count: number, attention: number, signature?: string) => void;
  count: number;
  attention: number;
  attentionSignatures: readonly string[];
  registerClear: (id: string, clear: () => void) => () => void;
  clearNotices: () => void;
  dismissibleNotices: number;
} | null>(null);

/**
 * Lets a notice that owns a dismiss action (typically a FeedbackBanner with
 * onDismiss) hand that action to the "clear all" button in the activity
 * center. Only notices portaled into the drawer register; inline banners stay
 * under their panel's own control.
 */
export const NoticeClearContext = createContext<((id: string, clear: () => void) => () => void) | null>(null);

function extractNoticeText(node: ReactNode, depth = 0): string {
  if (depth > 4 || node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number" || typeof node === "bigint") return String(node);
  if (isValidElement<{ tone?: unknown; title?: unknown; error?: unknown; children?: ReactNode }>(node)) {
    return [
      node.key ?? "",
      typeof node.props.tone === "string" ? node.props.tone : "",
      typeof node.props.title === "string" ? node.props.title : "",
      typeof node.props.error === "string" ? node.props.error : "",
      extractNoticeText(node.props.children, depth + 1),
    ].join(":");
  }
  if (typeof node === "object" && Symbol.iterator in node) {
    return Array.from(node, item => extractNoticeText(item, depth + 1)).join("|");
  }
  return "";
}

/** Notices share the activity drawer instead of reserving empty space in every page. */
export function PanelFeedbackProvider({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const [counts, setCounts] = useState<Record<string, NoticeCount>>({});
  const clearRegistry = useRef(new Map<string, () => void>());
  const [dismissibleNotices, setDismissibleNotices] = useState(0);
  const registerClear = useCallback((id: string, clear: () => void) => {
    clearRegistry.current.set(id, clear);
    setDismissibleNotices(clearRegistry.current.size);
    return () => {
      // A re-register that swapped this entry's handler must survive our cleanup.
      if (clearRegistry.current.get(id) !== clear) return;
      clearRegistry.current.delete(id);
      setDismissibleNotices(clearRegistry.current.size);
    };
  }, []);
  const clearNotices = useCallback(() => {
    // Each handler hides its own notice; unmounting deregisters it. Snapshot
    // first so a handler that clears the registry cannot skip its siblings.
    for (const clear of [...clearRegistry.current.values()]) clear();
  }, []);
  const register = useCallback((id: string, count: number, attention: number, signature = "") => {
    setCounts(current => {
      if ((current[id]?.count ?? 0) === count && (current[id]?.attention ?? 0) === attention && (current[id]?.signature ?? "") === signature) return current;
      const next = { ...current };
      if (count) next[id] = { count, attention, signature };
      else delete next[id];
      return next;
    });
  }, []);
  const count = Object.values(counts).reduce((sum, value) => sum + value.count, 0);
  const attention = Object.values(counts).reduce((sum, value) => sum + value.attention, 0);
  const attentionSignatures = useMemo(
    () => Object.entries(counts)
      .filter(([, value]) => value.attention > 0 && value.signature)
      .map(([id, value]) => `${id}:${value.signature}`),
    [counts],
  );
  const value = useMemo(
    () => ({ target, setTarget, register, count, attention, attentionSignatures, registerClear, clearNotices, dismissibleNotices }),
    [target, register, count, attention, attentionSignatures, registerClear, clearNotices, dismissibleNotices],
  );
  return <FeedbackContext.Provider value={value}>{children}</FeedbackContext.Provider>;
}

export function usePanelFeedbackSummary() {
  const context = useContext(FeedbackContext);
  return {
    count: context?.count ?? 0,
    attention: context?.attention ?? 0,
    attentionSignatures: context?.attentionSignatures ?? [],
    dismissibleNotices: context?.dismissibleNotices ?? 0,
    clearNotices: context?.clearNotices ?? (() => undefined),
  };
}

export function PanelFeedbackOutlet() {
  const context = useContext(FeedbackContext);
  return <div ref={context?.setTarget} className="app-feedback-layer app-panel-notices" aria-live="polite" />;
}

export default function PanelFeedback({ children }: { children: ReactNode }) {
  const context = useContext(FeedbackContext);
  const active = useContext(ActivePanelContext);
  const id = useId();
  const notices = active ? Children.toArray(children) : [];
  const count = notices.length;
  const attentionNotices = notices.filter(child => isValidElement<{ tone?: string; role?: string }>(child)
    && (child.props.tone === "error" || child.props.tone === "warning" || child.props.role === "alert"));
  const attention = attentionNotices.length;
  const signature = attentionNotices.map(child => extractNoticeText(child)).join("||");
  const register = context?.register;
  useEffect(() => {
    register?.(id, count, attention, signature);
    return () => register?.(id, 0, 0, "");
  }, [register, id, count, attention, signature]);
  if (!active || !count) return null;
  // Isolated panels (including tests) still expose their actionable notices inline.
  if (!context) return <div className="app-feedback-layer" aria-live="polite">{children}</div>;
  return context.target
    ? createPortal(<NoticeClearContext.Provider value={context.registerClear}>{children}</NoticeClearContext.Provider>, context.target)
    : null;
}
