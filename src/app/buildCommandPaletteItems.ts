import type { CommandPaletteCopy } from "../shared/i18n/commandPaletteCopy";
import type { CommandPaletteItem } from "../shared/ui/CommandPalette";
import { navigationGroups, type ViewId } from "./navigation";

export const EMPTY_PALETTE_ITEMS: CommandPaletteItem[] = [];

interface BuildCommandPaletteItemsOptions {
  view: ViewId;
  groupLabels: Record<"workspace" | "execution" | "integrations" | "tools", string>;
  labelFor: (id: ViewId) => string;
  paletteCopy: CommandPaletteCopy;
  isMacPlatform: boolean;
  canControlServer: boolean;
  isStopAction: boolean;
  serverActionLabel: string;
  navigate: (next: ViewId, afterConfirm?: () => void) => boolean;
  openModels: () => void;
  openRuntimeSettings: () => void;
  openTuning: () => void;
  openProfiles: () => void;
  startDefaultSession: () => Promise<void>;
  stopDefaultSession: () => Promise<void>;
  toggleSidebar: () => void;
}

export function buildCommandPaletteItems({
  view,
  groupLabels,
  labelFor,
  paletteCopy,
  isMacPlatform,
  canControlServer,
  isStopAction,
  serverActionLabel,
  navigate,
  openModels,
  openRuntimeSettings,
  openTuning,
  openProfiles,
  startDefaultSession,
  stopDefaultSession,
  toggleSidebar,
}: BuildCommandPaletteItemsOptions): CommandPaletteItem[] {
  return [
    ...navigationGroups.flatMap((group) =>
      group.items.map((item) => ({
        id: `view:${item.id}`,
        label: labelFor(item.id),
        group: "views" as const,
        keywords: `${item.id} ${groupLabels[group.id]}`,
        shortcut: item.id === "settings" ? (isMacPlatform ? "⌘," : "Ctrl ,") : undefined,
        current: view === item.id,
        onSelect: () => { navigate(item.id); },
      })),
    ),
    {
      id: "action:new-chat",
      label: paletteCopy.actionNewChat,
      group: "actions",
      keywords: "chat thread new conversation",
      shortcut: isMacPlatform ? "⌘N" : "Ctrl N",
      onSelect: () => {
        const startNewChat = () => {
          window.setTimeout(() => window.dispatchEvent(new CustomEvent("aiolm:chat-new-thread")), 0);
        };
        if (navigate("chat", startNewChat)) startNewChat();
      },
    },
    {
      id: "action:select-model",
      label: paletteCopy.actionChooseModel,
      group: "actions",
      keywords: "model switch open",
      onSelect: openModels,
    },
    {
      id: "action:runtime-settings",
      label: paletteCopy.actionManageRuntime,
      group: "actions",
      keywords: "runtime gpu backend settings",
      onSelect: openRuntimeSettings,
    },
    {
      id: "action:open-tuning",
      label: paletteCopy.actionOpenTuning,
      group: "actions",
      keywords: "tuning memory context threads",
      onSelect: openTuning,
    },
    {
      id: "action:open-profiles",
      label: paletteCopy.actionOpenProfiles,
      group: "actions",
      keywords: "profiles presets",
      onSelect: openProfiles,
    },
    {
      id: "action:open-lora",
      label: paletteCopy.actionOpenLora,
      group: "actions",
      keywords: "lora adapter projector mmproj draft",
      onSelect: () => { navigate("lora"); },
    },
    {
      id: "action:toggle-server",
      label: serverActionLabel,
      group: "actions",
      keywords: "server start stop model run",
      disabled: !canControlServer,
      onSelect: () => { void (isStopAction ? stopDefaultSession() : startDefaultSession()); },
    },
    {
      id: "action:toggle-sidebar",
      label: paletteCopy.actionToggleSidebar,
      group: "actions",
      keywords: "sidebar navigation rail collapse expand",
      shortcut: isMacPlatform ? "⌘B" : "Ctrl B",
      onSelect: toggleSidebar,
    },
  ];
}
