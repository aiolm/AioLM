import { useState } from "react";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { chatToolCopy, fillToolCopy } from "../../copy/chatToolCopy";
import { chatScreenCopy } from "../../copy/chatScreenCopy";
import Icon from "@/shared/components/display/Icon";
import RowMenu, { type RowMenuItem } from "@/shared/components/controls/RowMenu";
import ChatWebSettingsDialog, { PROVIDERS, REMOVED_PROVIDERS } from "./ChatWebSettingsDialog";
import { chatWebCanSearch, type ChatWebState } from "../../hooks/tools/useChatWebSettings";

export interface ChatAttachAction {
  label: string;
  disabled: boolean;
  onAttach: () => void;
}

const SparkIcon = () => (
  <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true"><path d="M10 2.8 11.7 8.3 17.2 10l-5.5 1.7L10 17.2l-1.7-5.5L2.8 10l5.5-1.7Z" /></svg>
);
/** Whether the model looks through the skill catalog on its own; toggled for the current conversation (default comes from preferences). */
export interface ChatSkillsSwitch {
  on: boolean;
  onToggle: (on: boolean) => void;
}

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
    { id: "attach", label: attach.label, icon: <Icon name="clip" size={16} />, disabled: attach.disabled, onSelect: attach.onAttach },
    ...(skills ? [
      { kind: "separator" as const, id: "s0" },
      { kind: "check" as const, id: "skills", label: copy.autoSkills, hint: copy.autoSkillsHint, icon: <SparkIcon />, checked: skills.on,
        onSelect: () => skills.onToggle(!skills.on) },
    ] : []),
    ...(web && settings ? [
      { kind: "separator" as const, id: "s1" },
      { kind: "check" as const, id: "web", label: copy.webAccess, hint: copy.webAccessHint, icon: <Icon name="globe" size={16} />, checked: on,
        disabled: web.busy, onSelect: () => void web.update({ enabled: !on }) },
      { id: "settings", label: copy.webSettingsTitle, nested: true,
        detail: chatWebCanSearch(settings) ? PROVIDERS.find((item) => item.id === settings.provider)?.label : copy.webPagesOnly, onSelect: () => setSettingsOpen(true) },
    ] : []),
  ];

  return <>
    <RowMenu label={copy.addMenu} align="start" items={items}
      trigger={{ className: "chat-attach-button", ariaLabel: copy.addMenu, title: copy.addMenu, content: <>{chatScreenCopy[locale].add}<Icon name="down" size={16} /></> }} />
    {skills?.on && (
      <button type="button" className="chat-tool-chip" onClick={() => skills.onToggle(false)}
        aria-label={copy.autoSkillsOff} title={copy.autoSkillsOff}>
        <SparkIcon />
        <span>{copy.autoSkills}</span>
        <Icon name="close" size={13} />
      </button>
    )}
    {web && on && (
      <button type="button" className="chat-tool-chip" disabled={web.busy} onClick={() => void web.update({ enabled: false })}
        aria-label={copy.webAccessOff} title={copy.webAccessOff}>
        <Icon name="globe" size={15} />
        <span>{copy.webAccess}</span>
        <Icon name="close" size={13} />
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
