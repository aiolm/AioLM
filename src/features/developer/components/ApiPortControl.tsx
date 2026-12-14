import { useState, type ReactNode } from "react";
import StableLabel from "@/shared/components/display/StableLabel";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import { useI18n } from "@/shared/i18n/i18n";
import { apiServerCopy } from "../copy/apiServerCopy";

function splitUrlPort(url: string): { prefix: string; suffix: string } | null {
  const match = url.match(/^(https?:\/\/[^/:]+:)(\d+)(\/.*)?$/);
  if (!match) return null;
  return { prefix: match[1] ?? "", suffix: match[3] ?? "" };
}

/**
 * Unified local API address bar and inline port editor. Saving the port while
 * the API is running restarts the API listener only; the parent owns that
 * restart and never touches a loaded model.
 */
export default function ApiPortControl({
  connectionUrl,
  canEditPort,
  savedPort,
  running,
  runningPort,
  disabled,
  copyControl,
  onApply,
  onRestart,
}: {
  connectionUrl: string;
  canEditPort: boolean;
  savedPort: number;
  running: boolean;
  runningPort: number;
  disabled: boolean;
  copyControl: ReactNode;
  /** Resolves true once the port is saved (and, if the API was running, restarted). */
  onApply: (port: number) => Promise<boolean>;
  onRestart: () => void;
}) {
  const { t, locale } = useI18n();
  const copy = apiServerCopy[locale];
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const value = draft ?? String(savedPort);
  const valid = /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535;
  const changed = draft !== null && Number(draft) !== savedPort;
  const stale = running && runningPort !== savedPort;
  const parts = splitUrlPort(connectionUrl);
  const inlinePort = canEditPort && parts !== null;

  const apply = async () => {
    if (!valid || !changed || saving) return;
    setSaving(true);
    try {
      if (await onApply(Number(value))) setDraft(null);
    } finally {
      setSaving(false);
    }
  };

  const portInput = (
    <>
      <label htmlFor="developer-api-port" className={inlinePort ? "sr-only" : "api-port-label"}>
        {t("ui.apiPort")}
      </label>
      <input
        id="developer-api-port"
        name="port"
        className={inlinePort ? "api-address-port-input" : "app-input api-port-input"}
        type="number"
        inputMode="numeric"
        min={1}
        max={65535}
        step={1}
        value={value}
        title={t("ui.apiPortHint")}
        aria-describedby="developer-api-port-hint developer-api-port-feedback"
        aria-invalid={draft !== null && !valid}
        disabled={disabled || saving}
        onChange={(event) => {
          const next = event.target.value;
          setDraft(next === String(savedPort) ? null : next);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && draft !== null && !saving) {
            event.preventDefault();
            setDraft(null);
          }
        }}
      />
    </>
  );

  return (
    <form className="api-url-form" onSubmit={(event) => { event.preventDefault(); void apply(); }}>
      <div className="api-url-row">
        <div className="api-address-bar">
          <code className="sr-only">{connectionUrl}</code>
          {inlinePort ? (
            <>
              <span className="api-address-segment" aria-hidden="true">{parts.prefix}</span>
              {portInput}
              {parts.suffix && <span className="api-address-segment" aria-hidden="true">{parts.suffix}</span>}
            </>
          ) : (
            <span className="api-address-segment" aria-hidden="true">{connectionUrl}</span>
          )}
        </div>
        {canEditPort && !inlinePort && <div className="api-port-fallback">{portInput}</div>}
        {copyControl}
      </div>
      <span id="developer-api-port-hint" className="sr-only">{t("ui.apiPortHint")}</span>
      <div className="api-url-footer">
        <div id="developer-api-port-feedback" className="api-port-status">
          {draft !== null && !valid
            ? <p role="alert" className="api-port-error ui-color-danger">{t("ui.apiPortInvalid")}</p>
            : <p className="api-hint api-port-caption">{copy.portHint}</p>}
        </div>
        {draft !== null && (
          <div className="api-port-actions">
            <button
              type="button"
              className="app-button app-button--ghost app-button--sm"
              disabled={saving}
              data-icon="close"
              onClick={() => setDraft(null)}
            >
              {t("common.cancel")}
            </button>
            <button
              data-icon="save"
              type="submit"
              className={`app-button app-button--sm ${valid && changed ? "app-button--primary" : "app-button--secondary"}`}
              disabled={disabled || saving || !changed || !valid}
              aria-busy={saving}
            >
              <StableLabel
                value={running ? t("ui.savePortRestart") : t("ui.savePort")}
                labels={[t("ui.savePortRestart"), t("ui.savePort")]}
              />
            </button>
          </div>
        )}
      </div>
      {stale && (
        <FeedbackBanner
          tone="warning"
          className="api-port-pending"
          action={{ label: t("ui.restartApi"), disabled, onClick: onRestart }}
        >
          {t("ui.apiPortPending", { port: savedPort, current: runningPort })}
        </FeedbackBanner>
      )}
    </form>
  );
}
