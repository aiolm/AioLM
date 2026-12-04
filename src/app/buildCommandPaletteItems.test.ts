import { describe, expect, it, vi } from "vitest";
import { buildCommandPaletteItems, type BuildCommandPaletteItemsOptions } from "./buildCommandPaletteItems";
import { defaultPreferences } from "../shared/config/preferences";
import { commandPaletteCopy } from "../shared/i18n/commandPaletteCopy";
import { translate } from "../shared/i18n/i18nUnified";
import type { Locale } from "../shared/i18n/i18nCatalog";
import { navigationGroups, navigationText, type ViewId } from "./navigation";
import { createTestStore, testConfig } from "../testing/appStore";
import { projectFromConfig } from "../features/projects/projectStore";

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

  const sampleProject = projectFromConfig("API Docs Assistant", "Strict OpenAPI reviewer", testConfig, [], [], "Verify OpenAPI schemas.", 1000);
  sampleProject.id = "proj-docs";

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
      projects: [sampleProject],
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
    openSetting: vi.fn(),
    openChatThread: vi.fn(),
    openRuntimeEngine: vi.fn(),
    openInstalledModel: vi.fn(),
    openProject: vi.fn(),
    openMcpServer: vi.fn(),
    startDefaultSession: vi.fn(async () => undefined),
    stopDefaultSession: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("buildCommandPaletteItems", () => {
  it("indexes detailed settings, engines, chats, models, projects, MCP servers, profiles, and sessions while excluding Toggle sidebar", () => {
    const opts = createBaseOptions();
    const items = buildCommandPaletteItems(opts);

    expect(items.some((item) => /toggle sidebar/i.test(item.label))).toBe(false);

    const dashboardView = items.find((item) => item.id === "view:dashboard");
    expect(dashboardView).toMatchObject({
      label: "Dashboard",
      group: "views",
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
      searchOnly: true,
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

    const project = items.find((item) => item.id === "project:proj-docs");
    expect(project?.label).toBe("API Docs Assistant");
    project?.onSelect();
    expect(opts.openProject).toHaveBeenCalledWith("proj-docs");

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
    expect(session?.label).toBe("Embeddings worker");
    session?.onSelect();
    expect(opts.openSessionSettings).toHaveBeenCalledWith("session-embed");
  });

  it("gates native-only settings when running outside native desktop runtime", () => {
    const items = buildCommandPaletteItems(createBaseOptions({ isNative: false }));
    expect(items.find((item) => item.id === "setting:launch-at-login")).toBeUndefined();
    expect(items.find((item) => item.id === "setting:hf-token")).toBeUndefined();
    expect(items.find((item) => item.id === "setting:close-to-tray")).toBeUndefined();
    expect(items.find((item) => item.id === "setting:reduce-motion")).toBeDefined();
  });
});
