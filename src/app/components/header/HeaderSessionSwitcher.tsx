import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { formatHeaderSessionText, headerSessionsCopy } from "../../copy/headerSessionsCopy";
import { useI18n } from "@/shared/i18n/i18n";
import { modelActions } from "@/shared/i18n/copy/modelActionsCopy";
import { modelStatusKey } from "@/shared/runtime/serverLifecycle";
import { normalizeDisplayPath, normalizeDisplayText } from "@/shared/lib/displayPaths";
import { isRedundantSessionName } from "@/shared/runtime/sessionUtils";
import { headerPopoverStyle, useExclusiveHeaderPopover, useHeaderPopoverPosition } from "../../hooks/useHeaderPopoverPosition";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import ModelIcon from "@/shared/components/model/ModelIcon";
import { useModelNames } from "@/shared/components/model/ModelName";
import RuntimeSelectionLabel from "@/shared/components/model/RuntimeSelectionLabel";
import {
  isErrorSessionState,
  isLiveSessionState,
  sessionStateTone,
  sessionStopBlocked,
  type HeaderSession,
  type HeaderSessionsController,
} from "../../hooks/useHeaderSessions";

const POPOVER_ID = "header-session-switcher";

interface HeaderSessionSwitcherProps {
  controller: HeaderSessionsController;
  /** Path of the model the trigger names, or empty when nothing is loaded. */
  triggerModel: string;
  triggerName: string;
  onOpenSettings: (session: HeaderSession) => void;
  onOpenModels: () => void;
}

function SettingsIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
      <rect x="6.5" y="6.5" width="11" height="11" rx="1.5" />
    </svg>
  );
}

function PlayIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
      <path d="M8 5.5v13l10-6.5z" />
    </svg>
  );
}

/**
 * The header's model slot: names the focused session, counts the other live
 * ones, and opens a popover listing active or failed sessions to configure,
 * retry, unload, or switch header focus when multiple sessions are live.
 */
export default function HeaderSessionSwitcher({ controller, triggerModel, triggerName, onOpenSettings, onOpenModels }: HeaderSessionSwitcherProps) {
  const { locale, t } = useI18n();
  const copy = headerSessionsCopy[locale];
  const modelCopy = modelActions(locale);
  const [open, setOpen] = useState(false);
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLElement>(null);
  const { focused, attentionSessions, liveSessions, extraLiveCount, busyIds, error } = controller;
  const names = useModelNames(attentionSessions.map(session => session.model));
  const nameOf = (session: HeaderSession) => names[attentionSessions.indexOf(session)] || "";
  const canSwitchFocus = liveSessions.length >= 2;

  const close = (returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  };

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

  const position = useHeaderPopoverPosition({ open, triggerRef, panelRef: popoverRef, preferredWidth: 380, align: "start" });
  useExclusiveHeaderPopover(POPOVER_ID, open, () => setOpen(false));

  const extraLabel = extraLiveCount > 0 ? formatHeaderSessionText(copy.extraCountLabel, { count: extraLiveCount }) : "";
  const triggerLabel = triggerModel ? `${modelCopy.choose}: ${triggerName}` : modelCopy.choose;
  const summary = liveSessions.length > 0
    ? formatHeaderSessionText(copy.runningCount, { count: liveSessions.length })
    : copy.noneRunning;

  const rowLabel = (session: HeaderSession) => nameOf(session) || copy.noModel;
  const rowAction = (session: HeaderSession) => {
    const busy = busyIds.has(session.id);
    const name = rowLabel(session);
    const live = isLiveSessionState(session.state);
    const blocked = live && sessionStopBlocked(session);
    const canUnload = live || (!session.isDefault && isErrorSessionState(session.state));
    return (
      <div className="aiolm-session-row__actions">
        <button
          type="button"
          className="app-icon-button app-icon-button--sm"
          aria-label={formatHeaderSessionText(copy.settingsFor, { name })}
          title={formatHeaderSessionText(copy.settingsFor, { name })}
          onClick={() => { close(false); onOpenSettings(session); }}
        >
          <SettingsIcon />
        </button>
        {canUnload ? (
          <button
            type="button"
            className="app-icon-button app-icon-button--sm"
            aria-label={formatHeaderSessionText(copy.stopNamed, { name })}
            title={blocked ? formatHeaderSessionText(copy.stopBlocked, { name, count: session.activeRequests }) : formatHeaderSessionText(copy.stopNamed, { name })}
            disabled={busy || blocked || session.state === "stopping"}
            onClick={() => void controller.stopSession(session.id)}
          >
            <StopIcon />
          </button>
        ) : (
          <button
            type="button"
            className="app-icon-button app-icon-button--sm"
            aria-label={formatHeaderSessionText(copy.loadNamed, { name })}
            title={formatHeaderSessionText(copy.loadNamed, { name })}
            disabled={busy || (!session.isDefault && !session.model.trim())}
            onClick={() => void controller.startSession(session.id)}
          >
            <PlayIcon />
          </button>
        )}
      </div>
    );
  };

  const rowMeta = (session: HeaderSession) => {
    const live = isLiveSessionState(session.state);
    const sessionTag = session.isDefault
      ? copy.defaultTag
      : isRedundantSessionName(session.name, session.model, nameOf(session))
        ? ""
        : normalizeDisplayText(session.name).trim();
    const primaryParts: Array<{ key: string; node: ReactNode }> = [];
    if (sessionTag) primaryParts.push({ key: "tag", node: <span>{sessionTag}</span> });
    if (session.port > 0 && live) {
      primaryParts.push({ key: "port", node: <span>{formatHeaderSessionText(copy.port, { port: session.port })}</span> });
    }
    if (session.activeRequests > 0) {
      primaryParts.push({ key: "requests", node: <span>{formatHeaderSessionText(copy.requests, { count: session.activeRequests })}</span> });
    }
    const showRuntime = live || Boolean(session.model.trim());
    return (
      <span className="aiolm-session-row__meta">
        {primaryParts.length > 0 && (
          <span className="aiolm-session-row__primary">
            {primaryParts.map((part, index) => (
              <Fragment key={part.key}>
                {index > 0 && <span aria-hidden="true">·</span>}
                {part.node}
              </Fragment>
            ))}
          </span>
        )}
        {showRuntime && (
          <>
            {" "}
            <span className="aiolm-session-row__runtime"><RuntimeSelectionLabel config={session.runtimeConfig} separator=" · " /></span>
          </>
        )}
      </span>
    );
  };

  const renderRow = (session: HeaderSession) => {
    const live = isLiveSessionState(session.state);
    const switchable = canSwitchFocus && live;
    const isFocused = switchable && session.id === focused.id;
    const identity = (
      <>
        <span className="aiolm-session-row__dot" data-tone={sessionStateTone(session.state)} aria-hidden="true" />
        <span className="aiolm-session-row__text">
          <span className="aiolm-session-row__name">
            {session.model && <ModelIcon model={session.model} />}
            <span className="aiolm-session-row__label" title={session.model ? normalizeDisplayPath(session.model) : undefined}>{rowLabel(session)}</span>
          </span>
          {rowMeta(session)}
          <span className="sr-only">{t(modelStatusKey(session.state))}</span>
        </span>
      </>
    );
    return (
      <li key={session.id} className={`aiolm-session-row${isFocused ? " is-focused" : ""}`} data-session-id={session.id}>
        {switchable ? (
          <button
            type="button"
            className="aiolm-session-row__select"
            aria-current={isFocused ? "true" : undefined}
            onClick={() => { controller.selectSession(session.id); close(true); }}
          >
            {identity}
          </button>
        ) : (
          <div className="aiolm-session-row__select is-static">{identity}</div>
        )}
        {rowAction(session)}
      </li>
    );
  };

  return (
    <div className="aiolm-session-switcher">
      <button
        ref={triggerRef}
        type="button"
        className="app-button app-button--ghost aiolm-context-model"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-label={extraLabel ? `${triggerLabel}, ${extraLabel}` : triggerLabel}
        title={triggerModel ? normalizeDisplayPath(triggerModel) : modelCopy.choose}
        onClick={() => setOpen(current => !current)}
      >
        {triggerModel && <ModelIcon model={triggerModel} />}
        <span className="aiolm-context-label">{(triggerModel && triggerName) || modelCopy.choose}</span>
        {extraLiveCount > 0 && (
          <span className="aiolm-context-count" aria-hidden="true">{formatHeaderSessionText(copy.extraCount, { count: extraLiveCount })}</span>
        )}
        <svg aria-hidden="true" className="aiolm-context-chevron" viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="m6 8 4 4 4-4" />
        </svg>
      </button>

      {open && (
        <section
          ref={popoverRef}
          id={popoverId}
          role="dialog"
          className="aiolm-header-popover aiolm-session-popover"
          aria-label={copy.title}
          data-testid="header-session-popover"
          style={headerPopoverStyle(position)}
        >
          <div className="aiolm-header-popover__head">
            <h2 className="aiolm-header-popover__title">
              {copy.title} <span className="aiolm-session-popover__summary">{summary}</span>
            </h2>
            <button type="button" className="app-icon-button app-icon-button--sm" aria-label={copy.close} onClick={() => close(true)}>
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <path d="M3 3 9 9M9 3 3 9" />
              </svg>
            </button>
          </div>

          <div className="aiolm-header-popover__body">
            {error && <FeedbackBanner tone="error" onDismiss={controller.clearError}>{normalizeDisplayText(error)}</FeedbackBanner>}
            {attentionSessions.length > 0 ? (
              <ul className="aiolm-session-list">{attentionSessions.map(renderRow)}</ul>
            ) : (
              <p className="aiolm-header-popover__empty">{copy.empty}</p>
            )}
          </div>

          <div className="aiolm-session-popover__foot">
            <button type="button" className="app-button app-button--ghost app-button--sm" onClick={() => { close(false); onOpenModels(); }}>
              {copy.manage}
            </button>
            {liveSessions.length >= 2 && (
              <button
                type="button"
                className="app-button app-button--secondary app-button--sm"
                disabled={liveSessions.some(session => busyIds.has(session.id))}
                onClick={() => void controller.stopAllSessions()}
              >
                {copy.stopAll}
              </button>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
