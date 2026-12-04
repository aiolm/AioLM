import { useEffect, useId, useRef, useState } from "react";
import { formatHeaderSessionText, headerSessionsCopy } from "../shared/i18n/headerSessionsCopy";
import { useI18n } from "../shared/i18n/i18n";
import { modelActions } from "../shared/i18n/modelActions";
import { modelStatusKey } from "../shared/lib/serverLifecycle";
import { normalizeDisplayPath, normalizeDisplayText } from "../shared/lib/displayPaths";
import { headerPopoverStyle, useExclusiveHeaderPopover, useHeaderPopoverPosition } from "../shared/ui/centers/useHeaderPopoverPosition";
import FeedbackBanner from "../shared/ui/FeedbackBanner";
import ModelIcon from "../shared/ui/ModelIcon";
import { useModelNames } from "../shared/ui/ModelName";
import RuntimeSelectionLabel from "../shared/ui/RuntimeSelectionLabel";
import Switch from "../shared/ui/Switch";
import {
  isErrorSessionState,
  isLiveSessionState,
  sessionStateTone,
  sessionStopBlocked,
  type HeaderSession,
  type HeaderSessionsController,
} from "./useHeaderSessions";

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
 * ones, and opens a switcher to focus, configure, load or unload each session.
 */
export default function HeaderSessionSwitcher({ controller, triggerModel, triggerName, onOpenSettings, onOpenModels }: HeaderSessionSwitcherProps) {
  const { locale, t } = useI18n();
  const copy = headerSessionsCopy[locale];
  const modelCopy = modelActions(locale);
  const [open, setOpen] = useState(false);
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLElement>(null);
  const { focused, attentionSessions, standbySessions, liveSessions, extraLiveCount, busyIds, error } = controller;
  const rows = [...attentionSessions, ...standbySessions];
  const names = useModelNames(rows.map(session => session.model));
  const nameOf = (session: HeaderSession) => names[rows.indexOf(session)] || "";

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
            disabled={busy || controller.concurrentPending || (!session.isDefault && !session.model.trim())}
            onClick={() => void controller.startSession(session.id)}
          >
            <PlayIcon />
          </button>
        )}
      </div>
    );
  };

  const rowMeta = (session: HeaderSession) => (
    <span className="aiolm-session-row__meta">
      <span>{session.isDefault ? copy.defaultTag : normalizeDisplayText(session.name)}</span>
      <span aria-hidden="true">·</span>
      <span className="aiolm-session-row__runtime"><RuntimeSelectionLabel config={session.runtimeConfig} separator=" · " /></span>
      {session.port > 0 && isLiveSessionState(session.state) && <><span aria-hidden="true">·</span><span>{formatHeaderSessionText(copy.port, { port: session.port })}</span></>}
      {session.activeRequests > 0 && <><span aria-hidden="true">·</span><span>{formatHeaderSessionText(copy.requests, { count: session.activeRequests })}</span></>}
    </span>
  );

  const renderRow = (session: HeaderSession) => {
    const live = isLiveSessionState(session.state);
    const isFocused = session.id === focused.id;
    const identity = (
      <>
        <span className="aiolm-session-row__dot" data-tone={sessionStateTone(session.state)} aria-hidden="true" />
        <span className="aiolm-session-row__text">
          <span className="aiolm-session-row__name">
            {session.model && <ModelIcon model={session.model} />}
            <span className="aiolm-session-row__label" title={session.model ? normalizeDisplayPath(session.model) : undefined}>{rowLabel(session)}</span>
            {isFocused && live && (
              <svg className="aiolm-session-row__check" aria-label={copy.focused} role="img" viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m5 10 3.5 3.5L15 7" />
              </svg>
            )}
          </span>
          {rowMeta(session)}
          <span className="sr-only">{t(modelStatusKey(session.state))}</span>
        </span>
      </>
    );
    return (
      <li key={session.id} className={`aiolm-session-row${isFocused && live ? " is-focused" : ""}`} data-session-id={session.id}>
        {live ? (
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
            <div className="aiolm-session-popover__option">
              <label htmlFor={`${popoverId}-concurrent`}>{copy.allowConcurrent}</label>
              <Switch
                id={`${popoverId}-concurrent`}
                checked={controller.allowConcurrent}
                disabled={controller.concurrentPending}
                onChange={controller.setAllowConcurrent}
              />
            </div>
            {attentionSessions.length > 0 && (
              <div className="aiolm-session-popover__section">
                <h3 className="aiolm-session-popover__heading">{copy.activeSection}</h3>
                <ul className="aiolm-session-list">{attentionSessions.map(renderRow)}</ul>
              </div>
            )}
            {standbySessions.length > 0 && (
              <div className="aiolm-session-popover__section">
                <h3 className="aiolm-session-popover__heading">{copy.standbySection}</h3>
                <ul className="aiolm-session-list">{standbySessions.map(renderRow)}</ul>
              </div>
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
