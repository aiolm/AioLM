import type { SettingsNavigationRequest } from "@/features/settings/Settings";
import { displayChatTitle } from "@/features/chat/lib/history/chatThreadTitle";
import { isExternalProvider, orderedProviderIds, providerDisplayName, providerOf, type ProviderId } from "@/shared/api/providers";
import type { AppConfig } from "@/shared/api/types";
import type { AppPreferences } from "@/shared/config/preferences";
import type { CommandPaletteCopy } from "../copy/commandPaletteCopy";
import type { Locale, TranslateFn } from "@/shared/i18n/i18n";
import { modelSettingsCopy } from "@/shared/i18n/copy/modelSettingsCopy";
import { modelDisplayName, modelPathIdentity, normalizeDisplayText } from "@/shared/lib/displayPaths";
import { isRedundantSessionName, sessionConfig } from "@/shared/runtime/sessionUtils";
import { profileTargetKey } from "@/shared/config/profiles/settingsProfiles";
import { sameJsonValue } from "@/shared/lib/equality";
import type { SessionDefinition } from "@/shared/api/types/sessions";
import { formatMebibytes } from "@/shared/lib/units";
import type { CommandPaletteItem } from "../components/palette/CommandPalette";
import { buildSettingsPaletteItems } from "./commandPaletteSettings";
import { navigationGroups, viewIcons, type ViewId } from "./navigation";
import type { CommandPaletteDynamicData } from "../hooks/useCommandPaletteData";

export const EMPTY_PALETTE_ITEMS: CommandPaletteItem[] = [];

const VIEW_SEARCH_KEYWORDS: Partial<Record<ViewId, string>> = {
  dashboard: "dashboard overview monitor telemetry cpu ram gpu vram throughput 대시보드 모니터링 리소스",
  chat: "chat conversation prompt message 채팅 대화 프롬프트",
  models: "models library gguf safetensors mlx weights 모델 라이브러리",
  discover: "discover download huggingface search explore 허깅페이스 다운로드 탐색",
  runtimes: "runtimes engines backend llama vllm mlx cuda vulkan rocm metal 추론 엔진 백엔드",
  benchmark: "benchmark speed throughput tok/s latency performance 벤치마크 성능",
  logs: "logs events terminal stdout stderr process output 로그 이벤트 터미널 출력",
  api: "api developer server openai localhost port key curl python 개발자 서버 포트",
  mcp: "mcp tools servers model context protocol 도구 서버",
  settings: "settings preferences theme font language updates backup 설정 환경설정 테마 언어 업데이트",
};

const RECENT_CHATS = 3;

export interface BuildCommandPaletteItemsOptions {
  view: ViewId;
  locale: Locale;
  t: TranslateFn;
  groupLabels: Record<"workspace" | "execution" | "integrations" | "tools", string>;
  labelFor: (id: ViewId) => string;
  paletteCopy: CommandPaletteCopy;
  isMacPlatform: boolean;
  isNative: boolean;
  canControlServer: boolean;
  isStopAction: boolean;
  serverActionLabel: string;
  preferences: AppPreferences;
  cfg: AppConfig | null | undefined;
  data: CommandPaletteDynamicData;
  navigate: (next: ViewId, afterConfirm?: () => void) => boolean;
  openModels: () => void;
  openModelSettingsSection: (section: "runtime" | "tuning" | "sampling" | "reasoning" | "adapters" | "advanced" | "profiles") => void;
  openSessionSettings: (sessionId: string) => void;
  /** Saved sessions that are already loading or loaded; they are not offered to load again. */
  liveSessionIds: ReadonlySet<string>;
  /** Loads a saved session with the engine, runtime and settings it was saved with. */
  loadSavedSession: (sessionId: string) => Promise<void>;
  openSetting: (request: Omit<SettingsNavigationRequest, "revision">) => void;
  openChatThread: (threadId: string) => void;
  openRuntimeEngine: (provider: ProviderId) => void;
  openInstalledModel: (path: string, isProjector: boolean) => void;
  openMcpServer: (serverId: string) => void;
  startDefaultSession: () => Promise<void>;
  stopDefaultSession: () => Promise<void>;
}

export function buildCommandPaletteItems({
  view,
  locale,
  t,
  groupLabels,
  labelFor,
  paletteCopy,
  isMacPlatform,
  isNative,
  canControlServer,
  isStopAction,
  serverActionLabel,
  preferences,
  cfg,
  data,
  navigate,
  openModels,
  openModelSettingsSection,
  openSessionSettings,
  liveSessionIds,
  loadSavedSession,
  openSetting,
  openChatThread,
  openRuntimeEngine,
  openInstalledModel,
  openMcpServer,
  startDefaultSession,
  stopDefaultSession,
}: BuildCommandPaletteItemsOptions): CommandPaletteItem[] {
  const msCopy = modelSettingsCopy[locale];
  const defaultChatTitle = t("chat.newConversation");
  const activeModelId = cfg?.active_model ? modelPathIdentity(cfg.active_model) : "";

  const viewItems: CommandPaletteItem[] = navigationGroups.flatMap((group) =>
    group.items.map((item) => ({
      id: `view:${item.id}`,
      label: labelFor(item.id),
      group: "views" as const,
      icon: viewIcons[item.id],
      keywords: `${item.id} ${groupLabels[group.id]} ${VIEW_SEARCH_KEYWORDS[item.id] ?? ""}`,
      shortcut: item.id === "settings" ? (isMacPlatform ? "⌘," : "Ctrl ,") : undefined,
      current: view === item.id,
      onSelect: () => { navigate(item.id); },
    })),
  );

  const actionItems: CommandPaletteItem[] = [
    {
      id: "action:new-chat",
      icon: "plus",
      label: paletteCopy.actionNewChat,
      group: "actions",
      keywords: "chat thread new conversation 새 대화",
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
      icon: "model",
      label: paletteCopy.actionChooseModel,
      group: "actions",
      keywords: "model switch open settings 모델 선택 변경",
      onSelect: openModels,
    },
    {
      id: "action:toggle-server",
      icon: isStopAction ? "eject" : "play",
      label: serverActionLabel,
      group: "actions",
      keywords: "server start stop model run load unload last launch 서버 시작 중지 로드 언로드 마지막 실행",
      disabled: !canControlServer,
      onSelect: () => { void (isStopAction ? stopDefaultSession() : startDefaultSession()); },
    },
    {
      id: "action:model-runtime",
      label: `${msCopy.title} · ${msCopy.runtime}`,
      group: "actions",
      keywords: "runtime gpu offload ngl backend engine layers 설정 GPU 런타임",
      searchOnly: true,
      disabled: !cfg,
      onSelect: () => openModelSettingsSection("runtime"),
    },
    {
      id: "action:model-tuning",
      label: `${msCopy.title} · ${msCopy.tuning}`,
      group: "actions",
      keywords: "tuning context size threads batch memory kv cache 튜닝 컨텍스트 메모리",
      searchOnly: true,
      disabled: !cfg,
      onSelect: () => openModelSettingsSection("tuning"),
    },
    {
      id: "action:model-sampling",
      label: `${msCopy.title} · ${msCopy.sampling}`,
      group: "actions",
      keywords: "sampling generation temperature top_p top_k prompt stop 생성 온도 샘플링",
      searchOnly: true,
      disabled: !cfg,
      onSelect: () => openModelSettingsSection("sampling"),
    },
    {
      id: "action:model-reasoning",
      label: `${msCopy.title} · ${msCopy.reasoning}`,
      group: "actions",
      keywords: "reasoning thinking effort budget format 추론 생각",
      searchOnly: true,
      disabled: !cfg,
      onSelect: () => openModelSettingsSection("reasoning"),
    },
    {
      id: "action:model-adapters",
      label: `${msCopy.title} · ${msCopy.adapters}`,
      group: "actions",
      keywords: "lora adapter vision projector mmproj draft speculative 보조 모델 어댑터",
      searchOnly: true,
      disabled: !cfg,
      onSelect: () => openModelSettingsSection("adapters"),
    },
    {
      id: "action:model-advanced",
      label: `${msCopy.title} · ${msCopy.advanced}`,
      group: "actions",
      keywords: "advanced extra args json server_args 고급 인자",
      searchOnly: true,
      disabled: !cfg,
      onSelect: () => openModelSettingsSection("advanced"),
    },
    {
      id: "action:model-profiles",
      label: `${msCopy.title} · ${msCopy.profiles}`,
      group: "actions",
      keywords: "profiles presets saved config 공유 프로필",
      searchOnly: true,
      disabled: !cfg,
      onSelect: () => openModelSettingsSection("profiles"),
    },
  ];

  // The latest conversations are offered before anything is typed.
  const recentChats = new Set([...data.threads].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, RECENT_CHATS).map((thread) => thread.id));
  const chatItems: CommandPaletteItem[] = data.threads.map((thread) => {
    const title = displayChatTitle(thread.title, defaultChatTitle);
    const firstUserText = thread.messages.find((message) => message.role === "user")?.content.slice(0, 120) ?? "";
    const countLabel = paletteCopy.messagesCount.replace("{count}", String(thread.messages.length));
    return {
      id: `chat:${thread.id}`,
      label: title,
      group: "chats",
      subtitle: countLabel,
      keywords: `chat thread conversation ${firstUserText} ${thread.systemPrompt.slice(0, 80)}`,
      searchOnly: !recentChats.has(thread.id),
      onSelect: () => openChatThread(thread.id),
    };
  });

  const engineItems: CommandPaletteItem[] = orderedProviderIds(data.engines).map((engineId) => {
    const described = data.engines.find((entry) => entry.id === engineId);
    const matchingRuntimes = data.runtimes.filter((rt) => rt.provider === engineId && rt.available);
    const displayName = providerDisplayName(engineId, described);
    const activeBadge = cfg && (cfg.active_provider ?? "llama.cpp") === engineId ? paletteCopy.activeLabel : "";
    const accelerators = [...new Set(matchingRuntimes.map((rt) => rt.accelerator).filter(Boolean))];
    const subtitleParts = [
      described?.server || engineId,
      accelerators.join(", "),
      activeBadge,
    ].filter(Boolean);
    const runtimeKeywords = matchingRuntimes
      .map((rt) => `${rt.id} ${rt.accelerator} ${rt.backend ?? ""} ${rt.version ?? ""} ${rt.variant ?? ""}`)
      .join(" ");
    return {
      id: `engine:${engineId}`,
      label: displayName,
      group: "engines",
      subtitle: subtitleParts.join(" · "),
      keywords: `runtime engine inference ${engineId} ${described?.engine ?? ""} ${described?.server ?? ""} ${runtimeKeywords} 추론 엔진`,
      searchOnly: true,
      onSelect: () => openRuntimeEngine(engineId),
    };
  });

  const modelItems: CommandPaletteItem[] = data.models.map((model) => {
    const artifact = model.artifact;
    const isCurrent = Boolean(activeModelId) && modelPathIdentity(model.path) === activeModelId;
    const subtitleParts = [
      artifact?.format?.toUpperCase(),
      artifact?.quantization,
      model.size_mb > 0 ? formatMebibytes(model.size_mb) : "",
      isCurrent ? paletteCopy.activeLabel : "",
    ].filter(Boolean);
    return {
      id: `model:${model.path}`,
      label: model.name,
      group: "models",
      subtitle: subtitleParts.join(" · "),
      keywords: [
        "model gguf safetensors mlx",
        model.path,
        artifact?.repository ?? "",
        artifact?.model_type ?? "",
        ...(artifact?.architectures ?? []),
        model.is_vision ? "vision projector mmproj" : "",
      ].filter(Boolean).join(" "),
      searchOnly: true,
      onSelect: () => openInstalledModel(model.path, model.is_vision),
    };
  });

  const mcpItems: CommandPaletteItem[] = data.mcpServers.map((server) => ({
    id: `mcp:${server.id}`,
    label: server.name,
    group: "mcp",
    subtitle: [
      server.enabled ? paletteCopy.stateEnabled : paletteCopy.stateDisabled,
      server.command,
    ].filter(Boolean).join(" · "),
    keywords: `mcp server tool ${server.command} ${server.args.join(" ")} 서버 도구`,
    searchOnly: true,
    onSelect: () => openMcpServer(server.id),
  }));

  /**
   * How a saved session reads in the palette, as the library's saved sessions
   * list shows it: its own name unless that only repeats the model, then the
   * engine and the model it loads. Two sessions on the same model stay apart
   * by name, and a name left from an earlier model still shows the real one.
   */
  const describeSession = (session: SessionDefinition) => {
    const model = session.models.primary_model.trim();
    const modelName = model ? modelDisplayName(model) : "";
    const rawName = normalizeDisplayText(session.name);
    const name = isRedundantSessionName(session.name, model, modelName) ? (modelName || rawName || session.id) : rawName;
    const provider = session.execution?.active_provider ?? cfg?.active_provider ?? "llama.cpp";
    const described = data.engines.find((entry) => entry.id === provider);
    // A connected engine is named by its own registration; until that is read, no id stands in for it.
    const engine = described || !isExternalProvider(provider) ? providerDisplayName(provider, described) : "";
    const subtitle = [engine, model ? (modelName === name ? "" : modelName) : t("ui.sessionNoModel")].filter(Boolean).join(" · ");
    const keywords = `session ${session.name} ${modelName} ${model} ${engine} 세션`;
    return { name, subtitle, keywords };
  };

  // Keep one command for sessions with the same saved definition and profile
  // assignment. A live member suppresses the load action for the whole group.
  const sessionGroups: Array<{ session: SessionDefinition; identity: unknown; live: boolean }> = [];
  if (cfg && (cfg.sessions?.length ?? 0) > 0) {
    for (const session of cfg.sessions ?? []) {
      if (session.id === "default") continue;
      const target = sessionConfig(cfg, session);
      const application = cfg.settings_profiles?.applied[profileTargetKey(target.active_model, session.id, providerOf(target))];
      const identity = {
        definition: {
          ...session,
          id: "",
          execution: session.execution ?? {},
          model_profile_id: session.model_profile_id ?? null,
        },
        application: application ? {
          provider: application.provider ?? null,
          model: application.model,
          profile_id: application.profile_id ?? null,
          system_prompt: application.system_prompt,
          settings: application.settings ?? {},
        } : null,
      };
      const group = sessionGroups.find(item => sameJsonValue(item.identity, identity));
      const isLive = liveSessionIds.has(session.id);
      if (group) {
        if (isLive && !group.live) group.session = session;
        group.live = group.live || isLive;
      } else {
        sessionGroups.push({ session, identity, live: isLive });
      }
    }
  }

  const profileItems: CommandPaletteItem[] = [
    ...(cfg?.settings_profiles?.entries ?? []).map((entry) => ({
      id: `profile:${entry.id}`,
      label: entry.name,
      group: "profiles" as const,
      subtitle: [
        entry.provider ? providerDisplayName(entry.provider) : providerDisplayName("llama.cpp"),
        msCopy.profiles,
      ].join(" · "),
      keywords: `profile preset ${entry.provider ?? ""} ${entry.system_prompt?.slice(0, 80) ?? ""} 프로필`,
      searchOnly: true,
      disabled: !cfg,
      onSelect: () => openModelSettingsSection("profiles"),
    })),
    ...sessionGroups.map(({ session }) => {
      const described = describeSession(session);
      return {
        id: `session:${session.id}`,
        label: paletteCopy.actionSessionSettings.replace("{name}", described.name),
        group: "profiles" as const,
        subtitle: described.subtitle,
        keywords: `${described.keywords} settings multi-session 설정`,
        searchOnly: true,
        onSelect: () => openSessionSettings(session.id),
      };
    }),
  ];

  // A saved session already names its engine, runtime and settings, so it
  // loads as saved, whichever engine that is. One without a model cannot load.
  const sessionLoadItems: CommandPaletteItem[] = sessionGroups
    .filter(({ live }) => !live)
    .map(({ session }) => {
      const described = describeSession(session);
      return {
        id: `session-load:${session.id}`,
        label: paletteCopy.actionLoadSession.replace("{name}", described.name),
        group: "actions" as const,
        subtitle: described.subtitle,
        keywords: `${described.keywords} load start run 로드 시작 실행`,
        searchOnly: true,
        disabled: !isNative || !session.models.primary_model.trim(),
        onSelect: () => { void loadSavedSession(session.id); },
      };
    });

  const settingItems = buildSettingsPaletteItems({
    locale,
    t,
    paletteCopy,
    preferences,
    isNative,
    cfg,
    openSetting,
  });

  return [
    ...viewItems,
    ...actionItems,
    ...sessionLoadItems,
    ...chatItems,
    ...engineItems,
    ...modelItems,
    ...mcpItems,
    ...profileItems,
    ...settingItems,
  ];
}
