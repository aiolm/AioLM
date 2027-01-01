import { useEffect, useId, useRef, useState } from "react";
import { hfTokenCopy } from "@/shared/i18n/copy/hfTokenCopy";
import { useI18n } from "@/shared/i18n/i18n";
import { checkHfToken, clearHfToken, refreshHfTokenStatus, saveHfToken, useHfTokenStatus } from "@/shared/state/hfTokenStore";
import Badge from "@/shared/components/display/Badge";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import StableLabel from "@/shared/components/display/StableLabel";

/** Lets desktop users manage their Hugging Face access token inside Advanced settings. */
export default function HfTokenSettings({ query = "" }: { query?: string }) {
  const { locale } = useI18n();
  const copy = hfTokenCopy[locale];
  const { configured } = useHfTokenStatus();
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const busyRef = useRef(false);
  const [feedback, setFeedback] = useState<{ tone: "info" | "error"; message: string } | null>(null);

  const id = useId();
  const titleId = `${id}-title`;
  const hintId = `${id}-hint`;
  const inputId = `${id}-input`;

  useEffect(() => {
    void refreshHfTokenStatus();
  }, []);

  if (
    query &&
    ![
      copy.title,
      copy.label,
      copy.hint,
      copy.configured,
      copy.notConfigured,
      copy.save,
      copy.clear,
      copy.check,
      "huggingface",
      "hugging face",
      "token",
      "gated",
      "check",
      "verify",
    ]
      .join(" ")
      .toLocaleLowerCase()
      .includes(query)
  ) {
    return null;
  }

  const handleSave = async () => {
    if (busyRef.current || !input.trim()) return;
    busyRef.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await saveHfToken(input);
      setInput("");
      setFeedback({ tone: "info", message: copy.saved });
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

  return (
    <div
      className="settings-row settings-hf-token"
      id="settings-hf-token"
      data-setting=""
      role="group"
      aria-labelledby={titleId}
    >
      <div className="settings-copy">
        <div className="settings-hf-token__heading">
          <h3 id={titleId}>{copy.title}</h3>
          <Badge tone={configured ? "success" : "neutral"}>
            <StableLabel
              value={configured ? copy.configured : copy.notConfigured}
              labels={[copy.configured, copy.notConfigured]}
            />
          </Badge>
        </div>
        <p id={hintId}>{copy.hint}</p>
      </div>
      <form
        className="settings-hf-token__form"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSave();
        }}
      >
        <div className="settings-hf-token__field">
          <label htmlFor={inputId} className="settings-hf-token__label">
            {copy.label}
          </label>
          <input
            id={inputId}
            type="password"
            autoComplete="off"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder={copy.placeholder}
            aria-describedby={hintId}
            disabled={busy}
            className="app-input"
          />
        </div>
        <div className="settings-actions">
          <button type="submit" disabled={busy || !input.trim()} className="app-button app-button--primary">
            {copy.save}
          </button>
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
              className="app-button app-button--secondary" data-icon="delete"
            >
              {copy.clear}
            </button>
          )}
        </div>
      </form>
      {feedback && (
        <FeedbackBanner
          tone={feedback.tone === "error" ? "error" : "success"}
          className="settings-hf-token__feedback"
          onDismiss={() => setFeedback(null)}
        >
          {feedback.message}
        </FeedbackBanner>
      )}
    </div>
  );
}
