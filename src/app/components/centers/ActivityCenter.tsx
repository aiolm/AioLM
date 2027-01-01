import Icon from "@/shared/components/display/Icon";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/shared/i18n/i18n";
import { dismissTask, isDownloadCenterTask, useTasks } from "@/shared/state/taskRegistry";
import { activityCenterCopy } from "../../copy/activityCenterCopy";
import { usePanelFeedbackSummary } from "@/shared/components/feedback/PanelFeedback";
import { headerPopoverStyle, useExclusiveHeaderPopover, useHeaderPopoverPosition } from "../../hooks/useHeaderPopoverPosition";

const EMPTY_KEYS: readonly string[] = [];

export default function ActivityCenter({
  hasActivity,
  attentionMessage,
  globalError,
  globalAttentionKeys = EMPTY_KEYS,
  children,
}: {
  hasActivity: boolean;
  attentionMessage: string;
  globalError: boolean;
  globalAttentionKeys?: readonly string[];
  children: ReactNode;
}) {
  const { locale } = useI18n();
  const copy = activityCenterCopy(locale);
  const title = copy.activityTitle;
  const allTasks = useTasks();
  const tasks = useMemo(
    () => allTasks.filter((task) => task.kind !== "model-launch" && !isDownloadCenterTask(task)),
    [allTasks],
  );
  const failures = useMemo(
    () => tasks.filter((task) => task.state === "failed" || task.state === "crashed"),
    [tasks],
  );
  const activeCount = useMemo(
    () => tasks.filter((task) => task.state === "running" || task.state === "cancelling").length,
    [tasks],
  );
  // Finished work is the only thing "clear all" may drop; running and
  // cancelling tasks keep their own stop/pause controls.
  const clearableTasks = useMemo(
    () => tasks.filter((task) => task.state !== "running" && task.state !== "cancelling"),
    [tasks],
  );
  const { count: noticeCount, attention: noticeAttention, attentionSignatures, dismissibleNotices, clearNotices } = usePanelFeedbackSummary();
  const hasProblems = globalError || failures.length > 0 || noticeAttention > 0;
  const badgeCount =
    activeCount + failures.length + noticeCount + (globalError && noticeCount === 0 ? 1 : 0);
  const hasItems = tasks.length > 0 || hasActivity || noticeCount > 0;

  const combinedAttentionKeys = useMemo(
    () => [
      ...failures.map((task) => JSON.stringify([task.id, task.startedAt])),
      ...globalAttentionKeys,
      ...attentionSignatures,
    ],
    [failures, globalAttentionKeys, attentionSignatures],
  );

  const [open, setOpen] = useState(false);
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLElement>(null);
  const seen = useRef({ attention: 0 });
  const seenAttentionKeys = useRef(new Set<string>());
  const previousHasItems = useRef(false);

  useEffect(() => {
    const newFailure = combinedAttentionKeys.some((key) => !seenAttentionKeys.current.has(key));
    if (
      newFailure ||
      // Plain news only raises the count; it does not cover the page.
      noticeAttention > seen.current.attention
    ) {
      setOpen(true);
    } else if (previousHasItems.current && !hasItems) {
      setOpen(false);
    }
    seen.current = { attention: noticeAttention };
    seenAttentionKeys.current = new Set(combinedAttentionKeys);
    previousHasItems.current = hasItems;
  }, [combinedAttentionKeys, hasItems, noticeAttention]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const position = useHeaderPopoverPosition({
    open,
    triggerRef,
    panelRef: popoverRef,
    preferredWidth: 440,
  });
  useExclusiveHeaderPopover(popoverId, open, () => setOpen(false));

  const isError = hasProblems && badgeCount > 0;
  const triggerLabel = isError
    ? `${title}: ${attentionMessage} (${badgeCount})`
    : badgeCount > 0
      ? `${title} (${badgeCount})`
      : title;

  return (
    <div className="aiolm-header-center">
      <button
        ref={triggerRef}
        type="button"
        className={`app-icon-button app-header__icon${activeCount > 0 ? " is-active" : ""}${isError ? " is-error" : ""}${hasItems ? " has-items" : ""}`}
        aria-label={triggerLabel}
        title={triggerLabel}
        aria-expanded={open}
        aria-controls={popoverId}
        data-testid="activity-center-trigger"
        onClick={() => setOpen((current) => !current)}
      >
        <Icon name="bell" />
        {badgeCount > 0 && (
          <span
            className={`app-header__count${isError ? " is-error" : activeCount > 0 ? " is-accent" : ""}`}
            data-testid="activity-center-badge"
            aria-hidden="true"
          >
            {badgeCount > 9 ? "9+" : badgeCount}
          </span>
        )}
      </button>

      {/* Always mounted so PanelFeedbackOutlet portals never detach while closed. */}
      <section
        ref={popoverRef}
        id={popoverId}
        className="aiolm-header-popover aiolm-header-popover--activity"
        aria-label={title}
        data-testid="activity-center-popover"
        hidden={!open}
        style={open ? headerPopoverStyle(position) : undefined}
      >
        <div className="aiolm-header-popover__head">
          <h2 className="aiolm-header-popover__title">{title}</h2>
          {(clearableTasks.length > 0 || dismissibleNotices > 0) && (
            <button
              type="button"
              className="app-button app-button--ghost app-button--sm"
              data-testid="activity-center-clear"
              onClick={() => {
                for (const task of clearableTasks) dismissTask(task.id);
                clearNotices();
              }}
            >
              {copy.clearAll}
            </button>
          )}
          <button
            type="button"
            className="app-icon-button app-icon-button--sm"
            aria-label={copy.closePopover}
            onClick={() => setOpen(false)}
          >
            <Icon name="close" size={16} />
          </button>
        </div>
        <div className="aiolm-header-popover__body">
          {children}
          {!hasItems && <p className="aiolm-header-popover__empty">{copy.activityEmpty}</p>}
        </div>
      </section>
    </div>
  );
}
