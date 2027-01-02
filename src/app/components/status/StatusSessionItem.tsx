import { useEffect, useId, useRef, useState } from "react";
import { dashboardCopy } from "@/features/dashboard/copy/dashboardCopy";
import { formatMemorySize, formatUptime } from "@/features/dashboard/lib/dashboardFormat";
import { buildSessionActivity } from "@/features/dashboard/lib/sessionProgress";
import type { ActiveRequestProgress } from "@/shared/api/telemetry";
import ProgressBar from "@/shared/components/display/ProgressBar";
import DiagnosticDetails, { isLongDiagnostic, summarizeDiagnostic } from "@/shared/components/feedback/DiagnosticDetails";
import VerificationOverride from "@/shared/components/feedback/VerificationOverride";
import { useModelName } from "@/shared/components/model/ModelName";
import ModelTile from "@/shared/components/model/ModelTile";
import RuntimeSelectionLabel from "@/shared/components/model/RuntimeSelectionLabel";
import { useI18n } from "@/shared/i18n/i18n";
import { formatModelLabel, normalizeDisplayPath, normalizeDisplayText } from "@/shared/lib/displayPaths";
import { isRedundantSessionName } from "@/shared/runtime/sessionUtils";
import { dismissTask, type AppTask } from "@/shared/state/taskRegistry";
import { formatHeaderSessionText, type HeaderSessionsCopy } from "../../copy/headerSessionsCopy";
import { isErrorSessionState, isLiveSessionState, sessionStopBlocked } from "../../hooks/useHeaderSessions";
import { isActiveLaunch, isFailedLaunch, type StatusSession } from "../../lib/statusSessions";

interface StatusSessionItemProps {
  row: StatusSession;
  activeRequests: readonly ActiveRequestProgress[];
  copy: HeaderSessionsCopy;
  busy: boolean;
  canCancelLaunch: boolean;
  cancelError?: string;
  /** Present when several models are live, so one of them has to answer new chats. */
  chatChoice?: { chosen: boolean; onChoose: () => void };
  onCancelLaunch: (task: AppTask) => Promise<void>;
  onStop: () => void;
  /** Runs the failed load again; `model` is the one this row names. */
  onRetry: (model: string) => void;
  /** Drops a failed saved session from the list; its definition stays. */
  onUnload: () => void;
  onOpenSettings?: () => void;
}

function timeSince(seconds: number, locale: string): string {
  const format = new Intl.RelativeTimeFormat(locale, { style: "short" });
  if (seconds < 60) return format.format(-Math.max(1, Math.floor(seconds)), "second");
  if (seconds < 3600) return format.format(-Math.floor(seconds / 60), "minute");
  if (seconds < 86400) return format.format(-Math.floor(seconds / 3600), "hour");
  return format.format(-Math.floor(seconds / 86400), "day");
}

function CopyAddress({ address, copy }: { address: string; copy: HeaderSessionsCopy }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className="app-button app-button--secondary app-button--sm" data-icon="copy"
      onClick={() => {
        void navigator.clipboard.writeText(address).then(() => {
          setCopied(true);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), 1600);
        }, () => undefined);
      }}
    >
      <span aria-live="polite">{copied ? copy.copied : copy.copyAddress}</span>
    </button>
  );
}

/** One loaded, loading or failed model. Its name opens the process details. */
export default function StatusSessionItem({
  row, activeRequests, copy, busy, canCancelLaunch, cancelError, chatChoice, onCancelLaunch, onStop, onRetry, onUnload, onOpenSettings,
}: StatusSessionItemProps) {
  const { locale } = useI18n();
  const detailsId = useId();
  const [open, setOpen] = useState(false);
  const { session, telemetry, launch } = row;
  const state = session?.state ?? "stopped";
  const live = isLiveSessionState(state);
  const loading = isActiveLaunch(launch);
  const loadFailed = !loading && isFailedLaunch(launch);
  /** The launch ended without replacing the model that is still up. */
  const launchOutcome = Boolean(launch) && !loading && live;
  // A load may replace the model the session last ran, so the load names it.
  // A failed one leaves the running model in place, so the row keeps naming that.
  const model = (launchOutcome ? "" : launch?.model) || session?.model || "";
  const modelName = useModelName(model);
  const attemptedName = useModelName(launchOutcome ? launch?.model ?? "" : "");
  const failed = !loading && !live && (loadFailed || isErrorSessionState(state));
  const name = modelName || (launch ? formatModelLabel(launch.label) : copy.noModel);

  const activity = telemetry && !loading ? buildSessionActivity(telemetry, activeRequests, dashboardCopy[locale].activity) : null;
  const first = activity?.items[0];
  const queued = telemetry?.queue?.queued ?? 0;
  const running = telemetry?.queue?.running ?? session?.activeRequests ?? 0;

  let status: string;
  let note = "";
  let tone: "active" | "error" | "quiet" = "quiet";
  if (loading) {
    status = launch?.state === "cancelling" ? copy.stateCancelling : launch?.phase ? normalizeDisplayText(launch.phase) : copy.stateLoading;
    tone = "active";
  } else if (failed) {
    status = launch?.state === "crashed" || state === "crashed" ? copy.stateCrashed : copy.stateFailed;
    tone = "error";
  } else if (launch?.state === "cancelled" && !live) {
    status = copy.stateCancelled;
  } else if (state === "starting" || state === "stopping") {
    status = state === "starting" ? copy.stateLoading : copy.stateUnloading;
    tone = "active";
  } else if (first) {
    status = first.label;
    note = first.note;
    // While a tool runs, the model itself is not working.
    tone = first.tone === "tool" ? "quiet" : "active";
  } else if (running > 0) {
    status = dashboardCopy[locale].activity.processingLabel;
    tone = "active";
  } else {
    status = copy.stateIdle;
    if (telemetry && telemetry.throughput.completedRequests > 0) {
      note = formatHeaderSessionText(copy.idleSince, { time: timeSince(telemetry.idleSeconds, locale) });
    }
  }
  if (queued > 0) note = [note, formatHeaderSessionText(copy.queued, { count: queued })].filter(Boolean).join(", ");

  const sessionName = !session ? "" : session.isDefault ? copy.defaultTag
    : isRedundantSessionName(session.name, model, modelName) ? "" : normalizeDisplayText(session.name).trim();
  const address = telemetry?.url || (session && session.port > 0 ? `http://127.0.0.1:${session.port}` : "");
  const memory = formatMemorySize(telemetry?.rssBytes);
  const capacity = telemetry?.queue?.slotCapacity ?? 0;
  // A saved failed session can be loaded again; one that was never saved can only be cleared.
  const canRetry = Boolean(session) && (session!.isDefault || Boolean(session!.definition?.models.primary_model.trim()));
  const attempted = attemptedName || (launch ? formatModelLabel(launch.label) : "");
  const outcome = !launchOutcome ? "" : formatHeaderSessionText(loadFailed ? copy.attemptFailed : copy.attemptCancelled, { name: attempted });
  // A failed saved session keeps its row until it is unloaded, whether or not a load is on record.
  const unloadable = !loading && !live && isErrorSessionState(state) && Boolean(session) && !session!.isDefault && (canRetry || Boolean(launch));
  // A process that stopped on its own has no load on record; the session still reports why.
  const detail = (loadFailed || launch?.state === "cancelled" || loading ? launch?.detail : undefined)
    || (failed ? telemetry?.error ?? undefined : undefined);
  const expandable = Boolean(session) && !loading;

  const named = (template: string) => formatHeaderSessionText(template, { name });
  const blocked = session && live ? sessionStopBlocked(session) : false;

  let action: { text: string; icon?: string; label: string; title?: string; disabled?: boolean; onClick: () => void } | undefined;
  if (loading) {
    if (canCancelLaunch && launch) action = { text: copy.cancel, icon: "close", label: named(copy.cancelNamed), disabled: launch.state === "cancelling", onClick: () => { void onCancelLaunch(launch); } };
  } else if (launch && !live && launch.action) {
    action = { text: launch.action.label, label: `${launch.action.label}: ${name}`, onClick: launch.action.onClick };
  } else if (failed) {
    // With a load on record, dismissing is offered below its reason.
    action = canRetry
      ? { text: copy.retry, icon: "refresh", label: named(copy.retryNamed), disabled: busy, onClick: () => onRetry(model) }
      : launch ? undefined : { text: copy.clear, icon: "close", label: named(copy.clearNamed), disabled: busy, onClick: onStop };
  } else if (live) {
    action = {
      text: state === "starting" ? copy.cancel : copy.stop,
      icon: state === "starting" ? "close" : "eject",
      label: named(state === "starting" ? copy.cancelNamed : copy.stopNamed),
      title: blocked ? formatHeaderSessionText(copy.stopBlocked, { name, count: session?.activeRequests ?? 0 }) : undefined,
      disabled: busy || state === "stopping" || blocked,
      onClick: onStop,
    };
  }

  const identity = (
    <>
      <ModelTile model={model || name} size={32} />
      <span className="status-session__text">
        <span className="status-session__name">{name}</span>
        <span className="status-session__status"><span data-tone={tone}>{status}</span>{note && <span>{note}</span>}</span>
      </span>
    </>
  );

  return (
    <li className="status-session" data-session-id={row.id} data-open={open && expandable ? "" : undefined}>
      <div className="status-session__row">
        {expandable ? (
          <button
            type="button"
            className="status-session__identity"
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            title={model ? normalizeDisplayPath(model) : undefined}
            onClick={() => setOpen((current) => !current)}
          >
            {identity}
          </button>
        ) : <div className="status-session__identity">{identity}</div>}
        {action && (
          <button type="button" className="app-button app-button--ghost app-button--sm status-session__action" data-icon={action.icon} aria-label={action.label} title={action.title} disabled={action.disabled} onClick={action.onClick}>
            {action.text}
          </button>
        )}
      </div>

      {loading && <ProgressBar label={`${name}: ${status}`} />}
      {first?.percent != null && <ProgressBar label={`${name}: ${dashboardCopy[locale].activity.progressLabel}`} value={first.percent} />}
      {activity && activity.items.length > 1 && (
        <ul className="status-session__requests">
          {activity.items.slice(1).map((item) => (
            <li key={item.key}>
              <span>{item.label}</span> <span>{item.note}</span>
              {item.percent !== null && <ProgressBar label={`${name} ${item.indexLabel ?? ""}: ${dashboardCopy[locale].activity.progressLabel}`} value={item.percent} />}
            </li>
          ))}
          {activity.overflow > 0 && <li>{formatHeaderSessionText(copy.moreRequests, { count: activity.overflow })}</li>}
        </ul>
      )}

      {(detail || cancelError || outcome) && (
        <div className="status-session__problem" role={failed || loadFailed || cancelError ? "alert" : "status"}>
          {cancelError && <p>{normalizeDisplayText(cancelError)}</p>}
          {outcome && <p>{outcome}</p>}
          {detail && (isLongDiagnostic(detail)
            ? <DiagnosticDetails summary={summarizeDiagnostic(detail)} detail={detail} id={`launch-${launch?.id ?? row.id}`} />
            : <p>{normalizeDisplayText(detail)}</p>)}
          {loadFailed && detail && <VerificationOverride message={detail} />}
        </div>
      )}
      {((launch && !loading) || unloadable) && (
        <div className="status-session__problem-actions">
          {launchOutcome && launch?.action && <button type="button" className="app-button app-button--secondary app-button--sm" aria-label={`${launch.action.label}: ${attempted}`} onClick={launch.action.onClick}>{launch.action.label}</button>}
          {loadFailed && !live && onOpenSettings && <button type="button" className="app-button app-button--secondary app-button--sm" data-icon="settings" onClick={onOpenSettings}>{copy.settings}</button>}
          <button type="button" className="app-button app-button--ghost app-button--sm" data-icon="close" aria-label={formatHeaderSessionText(copy.clearNamed, { name: launchOutcome ? attempted : name })} disabled={unloadable && busy} onClick={() => {
            if (launch) dismissTask(launch.id);
            if (unloadable) onUnload();
          }}>{copy.clear}</button>
        </div>
      )}

      {open && expandable && session && (
        <div id={detailsId} className="status-session__details">
          <dl>
            {sessionName && <div><dt>{copy.session}</dt><dd>{sessionName}</dd></div>}
            <div><dt>{copy.runtime}</dt><dd><RuntimeSelectionLabel config={session.runtimeConfig} separator=" " /></dd></div>
            {address && live && <div><dt>{copy.address}</dt><dd className="app-mono">{address}</dd></div>}
            {capacity > 0 && <div><dt>{copy.slots}</dt><dd>{formatHeaderSessionText(copy.slotsValue, { running, capacity })}</dd></div>}
            {memory && <div><dt>{copy.processMemory}</dt><dd>{memory}</dd></div>}
            {telemetry?.pid ? <div><dt>{copy.pid}</dt><dd>{telemetry.pid}</dd></div> : null}
            {telemetry?.uptimeSeconds != null && <div><dt>{copy.uptime}</dt><dd>{formatUptime(telemetry.uptimeSeconds)}</dd></div>}
          </dl>
          <div className="status-session__buttons">
            {onOpenSettings && <button type="button" className="app-button app-button--secondary app-button--sm" data-icon="settings" aria-label={named(copy.settingsFor)} onClick={onOpenSettings}>{copy.settings}</button>}
            {address && live && <CopyAddress address={address} copy={copy} />}
            {chatChoice && (
              <button type="button" className="app-button app-button--secondary app-button--sm" aria-pressed={chatChoice.chosen} onClick={chatChoice.onChoose}>
                {chatChoice.chosen ? copy.usedInChat : copy.useInChat}
              </button>
            )}
          </div>
        </div>
      )}
    </li>
  );
}
