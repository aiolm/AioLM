import { useState } from "react";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { chatToolCopy, fillToolCopy } from "../../copy/chatToolCopy";
import RowMenu, { type RowMenuItem } from "../sidebar/RowMenu";
import ChatWebSettingsDialog, { PROVIDERS, REMOVED_PROVIDERS } from "./ChatWebSettingsDialog";
import { chatWebCanSearch, type ChatWebState } from "../../hooks/tools/useChatWebSettings";

export interface ChatAttachAction {
  label: string;
  disabled: boolean;
  onAttach: () => void;
}

const PlusIcon = () => (
  <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true"><path d="M10 4v12M4 10h12" /></svg>
);
const ClipIcon = () => (
  <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="m15.5 9.5-5.8 5.8a3.6 3.6 0 0 1-5.1-5.1l6.4-6.4a2.4 2.4 0 0 1 3.4 3.4l-6.3 6.3a1.2 1.2 0 0 1-1.7-1.7l5.7-5.7" /></svg>
);
const SparkIcon = () => (
  <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true"><path d="M10 2.8 11.7 8.3 17.2 10l-5.5 1.7L10 17.2l-1.7-5.5L2.8 10l5.5-1.7Z" /></svg>
);
const ChipCloseIcon = () => (
  <svg className="chat-tool-chip-close" width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M3 3 9 9M9 3 3 9" /></svg>
);

/** Whether the model looks through the skill catalog on its own; toggled for the current conversation (default comes from preferences). */
export interface ChatSkillsSwitch {
  on: boolean;
  onToggle: (on: boolean) => void;
}

export const GlobeIcon = () => (
  <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><circle cx="10" cy="10" r="7" /><path d="M3 10h14M10 3c2 2.2 2.8 4.5 2.8 7s-.8 4.8-2.8 7c-2-2.2-2.8-4.5-2.8-7S8 5.2 10 3Z" /></svg>
);

/**
 * The composer's + button: attach a file, turn automatic skills and web
 * access on or off, and reach the web access settings. While automatic skills
 * or web access is on, a chip beside the button says so and turns it off in
 * one click.
 */
export default function ChatAddMenu({ locale, attach, web, skills }: { locale: Locale; attach: ChatAttachAction; web?: ChatWebState; skills?: ChatSkillsSwitch }) {
  const copy = chatToolCopy[locale];
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settings = web?.settings;
  const on = settings?.enabled === true;
  const removed = settings?.removedProvider;
  const closeSettings = () => {
    setSettingsOpen(false);
    // The settings window said so, and there is nothing left to announce.
    if (removed) void web?.acknowledgeRemoved?.();
  };

  const items: RowMenuItem[] = [
    { id: "attach", label: attach.label, icon: <ClipIcon />, disabled: attach.disabled, onSelect: attach.onAttach },
    ...(skills ? [
      { kind: "separator" as const, id: "s0" },
      { kind: "check" as const, id: "skills", label: copy.autoSkills, hint: copy.autoSkillsHint, icon: <SparkIcon />, checked: skills.on,
        onSelect: () => skills.onToggle(!skills.on) },
    ] : []),
    ...(web && settings ? [
      { kind: "separator" as const, id: "s1" },
      { kind: "check" as const, id: "web", label: copy.webAccess, hint: copy.webAccessHint, icon: <GlobeIcon />, checked: on,
        disabled: web.busy, onSelect: () => void web.update({ enabled: !on }) },
      { id: "settings", label: copy.webSettingsTitle, nested: true,
        detail: chatWebCanSearch(settings) ? PROVIDERS.find((item) => item.id === settings.provider)?.label : copy.webPagesOnly, onSelect: () => setSettingsOpen(true) },
    ] : []),
  ];

  return <>
    <RowMenu label={copy.addMenu} align="start" items={items}
      trigger={{ className: "chat-attach-button app-icon-button", ariaLabel: copy.addMenu, title: copy.addMenu, content: <PlusIcon /> }} />
    {skills?.on && (
      <button type="button" className="chat-tool-chip" onClick={() => skills.onToggle(false)}
        aria-label={copy.autoSkillsOff} title={copy.autoSkillsOff}>
        <SparkIcon />
        <span>{copy.autoSkills}</span>
        <ChipCloseIcon />
      </button>
    )}
    {web && on && (
      <button type="button" className="chat-tool-chip" disabled={web.busy} onClick={() => void web.update({ enabled: false })}
        aria-label={copy.webAccessOff} title={copy.webAccessOff}>
        <GlobeIcon />
        <span>{copy.webAccess}</span>
        <ChipCloseIcon />
      </button>
    )}
    {web?.error && !settingsOpen && <span className="chat-tool-chip-error" role="status">{fillToolCopy(copy.webFailed, { error: web.error })}</span>}
    {on && removed && !settingsOpen && <span className="chat-tool-chip-notice" role="status">
      {fillToolCopy(copy.webProviderRemoved, { name: REMOVED_PROVIDERS[removed] })}{" "}
      <button type="button" onClick={() => setSettingsOpen(true)}>{copy.webSettingsTitle}</button>
    </span>}
    {web && settingsOpen && <ChatWebSettingsDialog locale={locale} web={web} onClose={closeSettings} />}
  </>;
}
