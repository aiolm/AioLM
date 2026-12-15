import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChatWebProvider } from "@/shared/api/chatTools";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { chatToolCopy, fillToolCopy } from "../../copy/chatToolCopy";
import type { ChatWebState } from "../../hooks/tools/useChatWebSettings";

/** `pricing` marks a paid service whose link leads to its plans rather than an overview. */
export const PROVIDERS: { id: ChatWebProvider; label: string; url: string; pricing: boolean }[] = [
  { id: "duckduckgo", label: "DuckDuckGo", url: "https://duckduckgo.com/privacy", pricing: false },
  { id: "brave", label: "Brave Search", url: "https://brave.com/search/api/", pricing: true },
  { id: "tavily", label: "Tavily", url: "https://www.tavily.com/pricing", pricing: true },
  { id: "searxng", label: "SearXNG", url: "https://docs.searxng.org/", pricing: false },
];
const KEYED = new Set<ChatWebProvider>(["brave", "tavily"]);

/**
 * Where web search goes: the provider and what it needs, a key or an
 * address. Choices stay in this window until Save applies them together;
 * closing it without saving leaves the settings as they were. Removing a
 * saved key is the one action that takes effect at once. Turning search on
 * and off stays in the composer's + menu. A saved key is never shown again,
 * only replaced or removed.
 */
export default function ChatWebSettingsDialog({ locale, web, onClose }: { locale: Locale; web: ChatWebState; onClose: () => void }) {
  const copy = chatToolCopy[locale];
  const id = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const clearErrorRef = useRef(web.clearError);
  clearErrorRef.current = web.clearError;
  const settings = web.settings;
  const [provider, setProvider] = useState<ChatWebProvider>(() => settings?.provider ?? "duckduckgo");
  const [address, setAddress] = useState(() => settings?.searxngUrl ?? "");
  const [key, setKey] = useState("");

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    clearErrorRef.current?.();
    const invoker = document.activeElement as HTMLElement | null;
    if (!dialog.open) dialog.showModal();
    // Start on the provider in use rather than the close button at the top.
    dialog.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.focus();
    return () => {
      if (dialog.open) dialog.close();
      if (invoker?.isConnected) invoker.focus();
      clearErrorRef.current?.();
    };
  }, []);

  if (!settings) return null;
  const hasKey = settings.keys.includes(provider);
  const needsKey = KEYED.has(provider) && !hasKey;
  const searxngUrl = provider === "searxng" ? address.trim() || null : settings.searxngUrl;
  const dirty = provider !== settings.provider || searxngUrl !== settings.searxngUrl || (needsKey && key.trim() !== "");

  const save = async () => {
    if (!dirty || web.busy) return;
    const saved = await web.save({ provider, searxngUrl, key: needsKey ? key : undefined });
    if (saved) onCloseRef.current();
  };

  return createPortal(
    <dialog ref={dialogRef} className="app-dialog chat-web-dialog" aria-labelledby={`${id}-title`} aria-describedby={`${id}-hint`}
      aria-busy={web.busy || undefined}
      onCancel={(event) => { event.preventDefault(); onCloseRef.current(); }}
      // Escape closes this window only, never the reply being written behind it.
      onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}>
      <form className="chat-web-dialog__panel" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <header className="chat-web-dialog__header">
          <h2 id={`${id}-title`}>{copy.webSettingsTitle}</h2>
          <button type="button" className="app-icon-button" aria-label={copy.close} title={copy.close} onClick={() => onCloseRef.current()}>
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M3 3 9 9M9 3 3 9" /></svg>
          </button>
        </header>
        <p id={`${id}-hint`} className="chat-web-dialog__hint">{copy.webSettingsHint}</p>
        <fieldset className="chat-tools-section chat-web-providers">
          <legend className="chat-tools-section-label">{copy.searchProvider}</legend>
          {PROVIDERS.map((item) => {
            const info = copy.providers[item.id];
            const link = item.pricing ? copy.providerLink : copy.providerMore;
            return (
              <div key={item.id} className={`chat-web-provider${provider === item.id ? " is-selected" : ""}`}>
                <label className="chat-web-provider-choice">
                  <input type="radio" name={`${id}-provider`} value={item.id} checked={provider === item.id}
                    aria-describedby={`${id}-${item.id}-detail`}
                    onChange={() => { setKey(""); setProvider(item.id); }} disabled={web.busy} />
                  <span className="chat-web-provider-name">{item.label}</span>
                  <span className="chat-web-provider-tags">
                    {info.tags.map((tag) => <span key={tag} className="chat-web-provider-tag">{tag}</span>)}
                  </span>
                </label>
                <p id={`${id}-${item.id}-detail`} className="chat-web-provider-detail">{info.detail}</p>
                <a className="chat-web-provider-link" href={item.url} target="_blank" rel="noreferrer"
                  aria-label={fillToolCopy(copy.providerLinkLabel, { name: item.label, link })}>{link} ↗</a>
              </div>
            );
          })}
        </fieldset>
        {KEYED.has(provider) && (hasKey
          ? <div className="chat-tools-actions">
              <span className="chat-tools-hint">{copy.keySaved}</span>
              <button type="button" className="app-button app-button--ghost app-button--sm" onClick={() => void web.clearKey(provider)} disabled={web.busy}>{copy.removeKey}</button>
            </div>
          : <div className="chat-tools-field">
              <label className="chat-tools-section-label" htmlFor={`${id}-key`}>{copy.apiKey}</label>
              <input id={`${id}-key`} type="password" autoComplete="off" spellCheck={false} className="app-input chat-tools-input"
                value={key} onChange={(event) => setKey(event.target.value)} disabled={web.busy} />
            </div>)}
        {provider === "searxng" && <div className="chat-tools-field">
          <label className="chat-tools-section-label" htmlFor={`${id}-searxng`}>{copy.searxngAddress}</label>
          <input id={`${id}-searxng`} type="url" inputMode="url" spellCheck={false} placeholder="https://" className="app-input chat-tools-input"
            value={address} onChange={(event) => setAddress(event.target.value)} disabled={web.busy} />
        </div>}
        {web.error && <p className="chat-tools-error" role="alert">{fillToolCopy(copy.webFailed, { error: web.error })}</p>}
        <div className="chat-web-dialog__actions">
          <button type="submit" className="app-button app-button--primary" data-icon="save" disabled={web.busy || !dirty}>{copy.save}</button>
        </div>
      </form>
    </dialog>,
    document.body,
  );
}
