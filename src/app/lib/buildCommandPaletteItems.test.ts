import { describe, expect, it, vi } from "vitest";
import { buildCommandPaletteItems, type BuildCommandPaletteItemsOptions } from "./buildCommandPaletteItems";
import { defaultPreferences } from "@/shared/config/preferences";
import { commandPaletteCopy } from "../copy/commandPaletteCopy";
import { translate } from "@/shared/i18n/i18nUnified";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { navigationGroups, navigationText, type ViewId } from "./navigation";
import { createTestStore } from "@/testing/appStore";

function createBaseOptions(overrides?: Partial<BuildCommandPaletteItemsOptions>): BuildCommandPaletteItemsOptions {
  const locale: Locale = "en";
  const navigationLabels = new Map(
    navigationGroups.flatMap((group) => group.items.map((item) => [item.id, item.label] as const)),
  );
  const cfg = createTestStore({
    active_provider: "llama.cpp",
    active_model: "/models/qwen-coder-7b-q4_k_m.gguf",
    settings_profiles: {
      version: 1,
      revision: 1,
      legacy_imported: false,
      applied: {},
      entries: [
        {
          id: "profile-fast",
          name: "Fast coding",
          provider: "llama.cpp",
          scope: "global",
          revision: 1,
          settings: {},
          system_prompt: "Respond concisely with TypeScript.",
        },
      ],
    },
    sessions: [
      {
        id: "session-embed",
        name: "Embeddings worker",
        models: { primary_model: "bge-m3.gguf", mmproj: "", draft_model: "" },
        gpu: { gpu_ids: [], split_mode: "none", tensor_split: [] },
        enabled: true,
      },
    ],
  }).cfg!;

  return {
    view: "chat",
    locale,
    t: (key: Parameters<typeof translate>[1], vars?: Parameters<typeof translate>[2]) => translate(locale, key, vars),
    groupLabels: navigationText[locale],
    labelFor: (id: ViewId) => (id === "runtimes" ? "Manage runtimes" : translate(locale, navigationLabels.get(id)!)),
    paletteCopy: commandPaletteCopy[locale],
    isMacPlatform: false,
    isNative: true,
    canControlServer: true,
    isStopAction: false,
    serverActionLabel: "Start",
    preferences: defaultPreferences(),
    cfg,
    data: {
      threads: [
        {
          id: "thread-rust",
          title: "Rust async runtime review",
          systemPrompt: "",
          createdAt: 1000,
          updatedAt: 2000,
          messages: [{ role: "user", content: "Inspect tokio channel backpressure." }],
        },
      ],
      engines: [
        {
          id: "llama.cpp",
          engine: "llama.cpp",
          server: "llama-server",
          availability: { supported: true, detail: "Ready" },
          options: [],
        },
        {
          id: "vllm",
          engine: "vLLM",
          server: "vllm serve",
          availability: { supported: true, detail: "Ready" },
          options: [],
        },
      ],
      runtimes: [
        {
          provider: "llama.cpp",
          id: "cuda-b5000",
          engine: "llama.cpp",
          server: "llama-server",
          version: "b5000",
          accelerator: "CUDA",
          installation: "Managed",
          location: "/runtimes/llama",
          available: true,
          problems: [],
        },
      ],
      models: [
        {
          name: "Qwen Coder 7B Q4_K_M",
          path: "/models/qwen-coder-7b-q4_k_m.gguf",
          size_mb: 4096,
          is_vision: false,
          artifact: {
            path: "/models/qwen-coder-7b-q4_k_m.gguf",
            name: "qwen-coder-7b-q4_k_m.gguf",
            format: "gguf",
            role: "model",
            size_bytes: 4096 * 1024 * 1024,
            file_count: 1,
            architectures: ["qwen2"],
            quantization: "Q4_K_M",
            modalities: { text: true, image: false, audio: false, video: false },
            missing: [],
            incomplete: false,
            ownership: "app",
            notes: [],
          },
        },
      ],
      mcpServers: [
        {
          id: "mcp-fs",
          name: "Filesystem Tools",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem"],
          enabled: true,
        },
      ],
    },
    navigate: vi.fn(() => true),
    openModels: vi.fn(),
    openModelSettingsSection: vi.fn(),
    openSessionSettings: vi.fn(),
    liveSessionIds: new Set<string>(),
    loadSavedSession: vi.fn(async () => undefined),
    openSetting: vi.fn(),
    openChatThread: vi.fn(),
    openNewChat: vi.fn(),
    openRuntimeEngine: vi.fn(),
    openInstalledModel: vi.fn(),
    openMcpServer: vi.fn(),
    startDefaultSession: vi.fn(async () => undefined),
    stopDefaultSession: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("buildCommandPaletteItems", () => {
  it("indexes detailed settings, engines, chats, models, MCP servers, profiles, and sessions while excluding Toggle sidebar", () => {
    const opts = createBaseOptions();
    const items = buildCommandPaletteItems(opts);

    expect(items.some((item) => /toggle sidebar/i.test(item.label))).toBe(false);

    const dashboardView = items.find((item) => item.id === "view:dashboard");
    expect(dashboardView).toMatchObject({
      label: "Monitor",
      group: "views",
      icon: "monitor",
    });
    expect(dashboardView?.keywords).toContain("telemetry");
    dashboardView?.onSelect();
    expect(opts.navigate).toHaveBeenCalledWith("dashboard");

    const reduceMotion = items.find((item) => item.id === "setting:reduce-motion");
    expect(reduceMotion).toMatchObject({
      label: "Reduce motion",
      group: "settings",
      subtitle: "Appearance · Off",
      searchOnly: true,
    });
    reduceMotion?.onSelect();
    expect(opts.openSetting).toHaveBeenCalledWith({ section: "appearance", focusId: "settings-reduce-motion" });

    const autoTitle = items.find((item) => item.id === "setting:auto-title");
    expect(autoTitle).toMatchObject({
      label: "Generate chat titles automatically",
      group: "settings",
      subtitle: "Chat · On",
      searchOnly: true,
    });
    autoTitle?.onSelect();
    expect(opts.openSetting).toHaveBeenCalledWith({ section: "chat", focusId: "settings-chat-auto-title" });

    const engine = items.find((item) => item.id === "engine:llama.cpp");
    expect(engine).toMatchObject({
      label: "llama.cpp",
      group: "engines",
      searchOnly: true,
    });
    expect(engine?.subtitle).toContain("CUDA");
    expect(engine?.subtitle).toContain("Active");
    engine?.onSelect();
    expect(opts.openRuntimeEngine).toHaveBeenCalledWith("llama.cpp");

    const chat = items.find((item) => item.id === "chat:thread-rust");
    expect(chat).toMatchObject({
      label: "Rust async runtime review",
      group: "chats",
      subtitle: "1 messages",
      searchOnly: false,
    });
    chat?.onSelect();
    expect(opts.openChatThread).toHaveBeenCalledWith("thread-rust");

    const model = items.find((item) => item.id === "model:/models/qwen-coder-7b-q4_k_m.gguf");
    expect(model).toMatchObject({
      label: "Qwen Coder 7B Q4_K_M",
      group: "models",
      searchOnly: true,
    });
    expect(model?.subtitle).toContain("GGUF · Q4_K_M · 4.00 GiB · Active");
    model?.onSelect();
    expect(opts.openInstalledModel).toHaveBeenCalledWith("/models/qwen-coder-7b-q4_k_m.gguf", false);

    const mcp = items.find((item) => item.id === "mcp:mcp-fs");
    expect(mcp).toMatchObject({
      label: "Filesystem Tools",
      group: "mcp",
      subtitle: "Enabled · npx",
    });
    mcp?.onSelect();
    expect(opts.openMcpServer).toHaveBeenCalledWith("mcp-fs");

    const profile = items.find((item) => item.id === "profile:profile-fast");
    expect(profile?.label).toBe("Fast coding");
    profile?.onSelect();
    expect(opts.openModelSettingsSection).toHaveBeenCalledWith("profiles");

    const session = items.find((item) => item.id === "session:session-embed");
    expect(session).toMatchObject({ label: "Session settings: Embeddings worker", subtitle: "llama.cpp · bge-m3.gguf" });
    session?.onSelect();
    expect(opts.openSessionSettings).toHaveBeenCalledWith("session-embed");
  });

  it("loads a saved session as saved, unless it is already loaded or has no model", () => {
    const opts = createBaseOptions();
    const cfg = { ...opts.cfg!, sessions: [
      ...opts.cfg!.sessions ?? [],
      { id: "session-empty", name: "Unset worker", models: { primary_model: "", mmproj: "", draft_model: "" }, gpu: { gpu_ids: [], split_mode: "none" as const, tensor_split: [] }, enabled: true },
    ] };
    const items = buildCommandPaletteItems({ ...opts, cfg });

    const load = items.find((item) => item.id === "session-load:session-embed");
    expect(load).toMatchObject({ label: "Load session: Embeddings worker", subtitle: "llama.cpp · bge-m3.gguf", group: "actions", searchOnly: true, disabled: false });
    load?.onSelect();
    expect(opts.loadSavedSession).toHaveBeenCalledWith("session-embed");
    expect(opts.openSessionSettings).not.toHaveBeenCalled();
    expect(items.find((item) => item.id === "session-load:session-empty")?.disabled).toBe(true);

    const loaded = buildCommandPaletteItems({ ...opts, cfg, liveSessionIds: new Set(["session-embed"]) });
    expect(loaded.find((item) => item.id === "session-load:session-embed")).toBeUndefined();
    expect(buildCommandPaletteItems({ ...opts, cfg, isNative: false }).find((item) => item.id === "session-load:session-embed")?.disabled).toBe(true);
  });

  it("targets the live session when duplicate saved sessions are collapsed", () => {
    const opts = createBaseOptions();
    const gpu = { gpu_ids: [], split_mode: "none" as const, tensor_split: [] };
    const base = { name: "Same", models: { primary_model: "same.gguf", mmproj: "", draft_model: "" }, gpu, enabled: true, execution: { active_provider: "llama.cpp" as const } };
    const cfg = { ...opts.cfg!, sessions: [{ ...base, id: "same-a" }, { ...base, id: "same-b" }] };
    const items = buildCommandPaletteItems({ ...opts, cfg, liveSessionIds: new Set(["same-b"]) });
    expect(items.find((item) => item.id === "session-load:same-a")).toBeUndefined();
    expect(items.find((item) => item.id === "session-load:same-b")).toBeUndefined();
    const settings = items.find((item) => item.id.startsWith("session:"));
    expect(settings?.id).toBe("session:same-b");
  });

  it("tells apart saved sessions that load the same model, by name, engine and the model they really load", () => {
    const opts = createBaseOptions();
    const gpu = { gpu_ids: [], split_mode: "none" as const, tensor_split: [] };
    const shared = { primary_model: "C:\\models\\synthetic\\Mini-Chat-Q4_K_M.gguf", mmproj: "", draft_model: "" };
    const execution = { active_provider: "custom.connected" as const };
    const cfg = { ...opts.cfg!, sessions: [
      // Named after the model it loaded when it was saved, then pointed at another.
      { id: "renamed", name: "Large-Coder-Q8_0.gguf", models: shared, gpu, enabled: true, execution },
      { id: "auto", name: "Mini-Chat-Q4_K_M.gguf", models: shared, gpu, enabled: true, execution },
    ] };
    const engines = [{ id: "custom.connected", engine: "Synthetic server", availability: { supported: true, detail: "" } }] as unknown as BuildCommandPaletteItemsOptions["data"]["engines"];
    const items = buildCommandPaletteItems({ ...opts, cfg, data: { ...opts.data, engines } });
    const loads = items.filter((item) => item.id.startsWith("session-load:")).map((item) => [item.label, item.subtitle]);
    expect(loads).toEqual([
      ["Load session: Large-Coder-Q8_0.gguf", "Synthetic server · Mini-Chat-Q4_K_M.gguf"],
      ["Load session: Mini-Chat-Q4_K_M.gguf", "Synthetic server"],
    ]);
    expect(items.find((item) => item.id === "session:auto")?.label).toBe("Session settings: Mini-Chat-Q4_K_M.gguf");

    // Until the connected engine's registration is read, its id is not shown in its place.
    const unread = buildCommandPaletteItems({ ...opts, cfg });
    expect(unread.find((item) => item.id === "session-load:auto")?.subtitle).toBe("");
  });

  it("collapses identical saved sessions without hiding different loads", () => {
    const opts = createBaseOptions();
    const gpu = { gpu_ids: [], split_mode: "none" as const, tensor_split: [] };
    const models = { primary_model: "same.gguf", mmproj: "", draft_model: "" };
    const execution = { active_provider: "llama.cpp" as const, ctx_size: 4096 };
    const base = { name: "Same session", models, gpu, enabled: true, execution };
    const application = {
      provider: "llama.cpp" as const,
      model: models.primary_model,
      profile_id: "profile-fast",
      profile_name: "Fast coding",
      profile_revision: 1,
      settings: { ctx_size: 4096 },
      system_prompt: "Respond concisely with TypeScript.",
    };
    const cfg = { ...opts.cfg!, sessions: [
      { ...base, id: "same-a" },
      { ...base, id: "same-b" },
      { ...base, id: "same-c" },
      { ...base, id: "other-name", name: "Other session" },
      { ...base, id: "other-settings", execution: { ...execution, ctx_size: 8192 } },
      { ...base, id: "other-profile" },
    ] };
    cfg.settings_profiles!.entries = cfg.settings_profiles!.entries.map(entry =>
      entry.id === "profile-fast" ? { ...entry, revision: 3 } : entry);
    cfg.settings_profiles!.applied = {
      ...cfg.settings_profiles!.applied,
      "session:same-a": { ...application, profile_revision: 1 },
      "session:same-b": { ...application, profile_revision: 2 },
      "session:same-c": { ...application, profile_revision: 3 },
      "session:other-name": { ...application, profile_revision: 1 },
      "session:other-profile": { ...application, settings: { ...application.settings, temperature: 0.9 } },
    };
    const items = buildCommandPaletteItems({ ...opts, cfg });
    expect(items.filter(item => item.id.startsWith("session-load:")).map(item => item.id)).toEqual([
      "session-load:same-a", "session-load:other-name", "session-load:other-settings", "session-load:other-profile",
    ]);
    expect(items.filter(item => item.id.startsWith("session:")).map(item => item.id)).toEqual([
      "session:same-a", "session:other-name", "session:other-settings", "session:other-profile",
    ]);
    const live = buildCommandPaletteItems({ ...opts, cfg, liveSessionIds: new Set(["same-b"]) });
    expect(live.find(item => item.id === "session-load:same-a")).toBeUndefined();
  });

  it("gates native-only settings when running outside native desktop runtime", () => {
    const items = buildCommandPaletteItems(createBaseOptions({ isNative: false }));
    expect(items.find((item) => item.id === "setting:launch-at-login")).toBeUndefined();
    expect(items.find((item) => item.id === "setting:hf-token")).toBeUndefined();
    expect(items.find((item) => item.id === "setting:close-to-tray")).toBeUndefined();
    expect(items.find((item) => item.id === "setting:reduce-motion")).toBeDefined();
  });
});
