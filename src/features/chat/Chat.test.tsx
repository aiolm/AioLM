import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import ChatPanel from "./Chat";
import { I18nProvider } from "@/shared/i18n/i18n";
import { chatText } from "@/shared/i18n/chatI18n";
import * as api from "@/shared/api/index";
import { IpcError } from "@/shared/api/ipcError";
import type { AppStore } from "@/shared/state/store";
import { SESSION_STATUS_CHANGED_EVENT, sessionConfig } from "@/shared/runtime/sessionUtils";
import { sessionHasActivity } from "@/shared/state/sessionActivity";
import { useModelSettings } from "@/shared/state/modelSettingsContext";
import { createTestStore } from "@/testing/appStore";
import { defined } from "@/testing/assertDefined";
import { useSessionPolling } from "@/shared/hooks/useSessionPolling";
import { captureProfile, defaultSettingsProfile, emptyProfileLibrary, materializeProfileApplication, profileTargetKey } from "@/shared/config/profiles/settingsProfiles";
import { loadChatWorkspace, saveChatWorkspace } from "./lib/history/chatHistory";
import { createChatThread } from "./lib/history/chatWorkspace";
import type { ChatRetrySnapshot } from "@/shared/api/types/conversations";
import { chatQueueCopy } from "./copy/chatQueueCopy";
import { defaultPreferences } from "@/shared/config/preferences";
import { getTaskSnapshot, removeTask } from '@/shared/state/taskRegistry';
import { chooseThreadMenuItem } from './components/sidebar/sidebarTestUtils';

vi.mock("@/shared/state/modelSettingsContext", async (importOriginal) => ({ ...await importOriginal<typeof import("@/shared/state/modelSettingsContext")>(), useModelSettings: vi.fn(() => null) }));

vi.mock("@/shared/api/index", () => ({
  isNativeRuntimeAvailable: vi.fn(() => false),
  pickAttachment: vi.fn(),
  readDocumentText: vi.fn(),
  importMedia: vi.fn<typeof api.importMedia>(),
  embedText: vi.fn(),
  chatStream: vi.fn(),
  serverActivity: vi.fn(async () => undefined),
  mcpListServers: vi.fn(),
  mcpListTools: vi.fn(),
  mcpCallTool: vi.fn(),
  mcpCancelToolCall: vi.fn(async () => undefined),
  sessionList: vi.fn(async () => []),
  sessionStart: vi.fn(async () => ({ id: "work", state: "running" })),
  sessionStop: vi.fn(async () => undefined),
  normalizeSessionList: vi.fn((value: unknown): unknown[] => Array.isArray(value) ? value : []),
  // The public API listener is independent of chat; nothing here may reach it.
  apiServerStatus: vi.fn(async () => ({ running: false, port: 8080 })),
  startApiServer: vi.fn(),
  stopApiServer: vi.fn(),
  setApiKey: vi.fn(),
}));

const mocked = api as unknown as { [K in keyof typeof api]: Mock };

const cfg = {
  config_version: 1,
  models_dir: "",
  port: 8080,
  ngl: 0,
  ctx_size: 4096,
  batch_size: 2048,
  ubatch_size: 512,
  keep: 0,
  cache_type_k: "f16",
  cache_type_v: "f16",
  flash_attn: "auto",
  n_cpu_moe: 0,
  threads: 8,
  temperature: 0.7,
  top_p: 0.9,
  top_k: 40,
  spec_type: "none",
  spec_draft_n_max: 16,
  spec_draft_n_min: 0,
  spec_draft_p_min: 0,
  spec_draft_p_split: 0,
  spec_draft_ngl: "auto",
  spec_draft_device: "",
  spec_draft_model: "",
  reasoning: "on",
  reasoning_format: "deepseek",
  reasoning_effort: "default",
  reasoning_budget: -1,
  reasoning_budget_message: "",
  reasoning_preserve: "",
  server_args: [],
  chat_options: { max_tokens: 512 },
  mmproj: "",
  active_model: "C:/models/example.gguf",
  active_backend: "PATH",
  active_build: "",
  iters: 1,
  parallel: 1,
  request_timeout_seconds: 60,
  sleep_idle_seconds: -1,
  lora_adapters: [],
} satisfies api.AppConfig;

const store = {
  cfg,
  status: { state: "running", url: "http://127.0.0.1:8080", api_key: "test-key", model: cfg.active_model },
  busy: false,
  updateConfig: async () => cfg,
  start: async () => "",
  stop: async () => undefined,
  refreshStatus: async () => undefined,
} as unknown as AppStore;

const manualTitlePreferences = {
  ...defaultPreferences(),
  chat: { ...defaultPreferences().chat, autoTitle: false },
};

function renderPanel(panelStore = store) {
  return render(createElement(I18nProvider, { initialLocale: "en", children: createElement(ChatPanel, { store: panelStore, preferences: manualTitlePreferences }) }));
}

describe('initial model guidance', () => {
  it('offers discovery only for an unconfigured stopped default session without changing execution settings', async () => {
    const base = createTestStore({ active_model: '' });
    const discover = vi.fn();
    const openModels = vi.fn();
    const page = () => <I18nProvider initialLocale="en"><ChatPanel store={base} onDiscoverModels={discover} onOpenModels={openModels} /></I18nProvider>;
    const view = render(page());
    const log = within(screen.getByRole('log', { name: 'Conversation' }));
    fireEvent.click(await log.findByRole('button', { name: 'Find a model' }));
    expect(discover).toHaveBeenCalledOnce();
    fireEvent.click(log.getByRole('button', { name: 'Choose model' }));
    expect(openModels).toHaveBeenCalledOnce();
    expect(base.updateConfig).not.toHaveBeenCalled();
    expect(base.start).not.toHaveBeenCalled();

    base.cfg!.active_model = 'synthetic/selected.gguf';
    view.rerender(page());
    expect(log.queryByRole('button', { name: 'Find a model' })).not.toBeInTheDocument();
    base.cfg!.active_model = '';
    base.status = { state: 'failed', error: 'synthetic load failure' };
    view.rerender(page());
    expect(log.queryByRole('button', { name: 'Find a model' })).not.toBeInTheDocument();
    expect(log.getByText('synthetic load failure')).toBeVisible();
    base.status = { state: 'starting' };
    view.rerender(page());
    expect(log.queryByRole('button', { name: 'Find a model' })).not.toBeInTheDocument();
  });
});

it('retries a failed default session with the store start action', async () => {
  const base = createTestStore({ active_model: cfg.active_model });
  base.status = { state: 'failed', error: 'server start timed out', error_code: 'startup_timeout' };
  const start = vi.spyOn(base, 'start').mockResolvedValue('http://127.0.0.1:8080/v1');
  renderPanel(base);
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
});

function namedSessionStore() {
  const definition: api.SessionDefinition = { id: "work", name: "Work", enabled: false,
    models: { primary_model: "models/work.gguf", mmproj: "", draft_model: "" },
    gpu: { gpu_ids: [], main_gpu: null, split_mode: "none", tensor_split: [], draft_gpu_id: null },
    execution: { ctx_size: 8192, temperature: 0.2 },
  };
  const panelStore = createTestStore({ ...cfg, sessions: [definition] });
  const target = sessionConfig(panelStore.cfg!, definition);
  const selected = { ...captureProfile({ ...target, ctx_size: 16384, temperature: 0.5, ngl: 17 }, "Saved session profile", "model", "Latest instruction"), revision: 2 };
  const fallback = defaultSettingsProfile();
  const original = { ...materializeProfileApplication(target, "Earlier instruction", selected), profile_revision: 1 };
  const defaultApplication = materializeProfileApplication(panelStore.cfg!, "", fallback);
  panelStore.cfg!.settings_profiles = { ...emptyProfileLibrary(), legacy_imported: true, entries: [fallback, selected],
    default_profile_id: fallback.id, applied: { [profileTargetKey(cfg.active_model)]: defaultApplication, "session:work": original } };
  return { panelStore, selected, defaultApplication };
}

/** 200KB of attached text: 112 chunks at the 1800-char chunk size, past the former 64-chunk search limit. */
const OVERSIZED_DOCUMENT = "x".repeat(200_000);
const OVERSIZED_DOCUMENT_CHUNKS = Math.ceil(200_000 / 1800);
/** A few chunks. */
const SMALL_DOCUMENT = "y".repeat(3_000);

async function attachDocument(name: string, text: string) {
  mocked.pickAttachment.mockResolvedValue(`C:/docs/${name}`);
  mocked.readDocumentText.mockResolvedValue(text);
  fireEvent.change(await screen.findByLabelText("Chat message"), { target: { value: "@" } });
  fireEvent.click(await screen.findByRole("option", { name: "@file…" }));
  await screen.findByText(name);
  await screen.findByText("Attachment ready");
}

function respondWithText(text: string) {
  mocked.chatStream.mockImplementationOnce(async (_url: string, _key: string, _model: string, _messages: unknown, _sampling: unknown, onDelta: (delta: { content?: string }) => void) => {
    onDelta({ content: text });
    return text;
  });
}

/** Streams `parts` as separate deltas, mirroring how a real server splits one response across several SSE chunks. */
function respondWithDeltas(parts: string[]) {
  const full = parts.join("");
  mocked.chatStream.mockImplementationOnce(async (_url: string, _key: string, _model: string, _messages: unknown, _sampling: unknown, onDelta: (delta: { content?: string }) => void) => {
    for (const part of parts) onDelta({ content: part });
    return full;
  });
}

async function sendMessage(text: string) {
  fireEvent.change(screen.getByLabelText("Chat message"), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
}

/** Vector search embeds every chunk of the large document with the question, and nothing is reported as left out. */
async function expectWholeDocumentSearched() {
  await waitFor(() => expect(mocked.embedText.mock.calls.some((call) => (call[3] as string[]).length === OVERSIZED_DOCUMENT_CHUNKS + 1)).toBe(true));
  expect(screen.queryByRole("status", { name: "Context warning" })).not.toBeInTheDocument();
}

describe("ChatPanel unified attachments", () => {
  const visionStore = { ...store, status: { ...store.status, mmproj: "C:/models/mmproj.gguf" } };

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    vi.mocked(useModelSettings).mockReturnValue(null);
    mocked.sessionList.mockResolvedValue([]);
  });

  it('restores saved tool requests as incomplete without silently executing a tool', async () => {
    const thread = { ...createChatThread(1, 'tool-request-history'), title: 'Synthetic incomplete tool turn', messages: [
      { role: 'user' as const, content: 'Synthetic tool question' },
      { role: 'assistant' as const, content: '', finishReason: 'tool_calls', model: 'synthetic-model', metrics: { pp: { tokens: 20 }, tg: { tokens: 6 } } },
    ] };
    saveChatWorkspace({ activeThreadId: thread.id, threads: [thread] });
    renderPanel();
    await screen.findByRole('heading', { name: thread.title });
    expect(document.querySelector('.chat-composer-status')).toHaveTextContent('MCP response incomplete');
    expect(document.querySelector('.chat-composer-status')).not.toHaveTextContent('Response complete');
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBeEnabled();
    expect(mocked.mcpCallTool).not.toHaveBeenCalled();
    expect(mocked.chatStream).not.toHaveBeenCalled();
    expect(defined(loadChatWorkspace().threads[0]).messages).toEqual(thread.messages);
  });

  it.each([
    ['ko', '새 대화'], ['ja', '新しい会話'], ['zh', '新对话'],
  ] as const)("localizes the generated conversation title in %s without changing saved titles", async (locale, title) => {
    const thread = { ...createChatThread(1, 'localized-draft'), systemPrompt: 'Synthetic conversation instructions.' };
    saveChatWorkspace({ activeThreadId: thread.id, threads: [thread] });
    const copy = chatText[locale];
    render(createElement(I18nProvider, { initialLocale: locale, children: createElement(ChatPanel, { store }) }));
    const heading = await screen.findByRole('heading', { name: title });
    expect(heading).toHaveAttribute('title', title);
    expect(defined(loadChatWorkspace().threads[0]).title).toBe('New conversation');

    fireEvent.click(screen.getByText(copy.conversationSettings));
    const titleInput = screen.getByLabelText(copy.title);
    expect(titleInput).toHaveValue('');
    expect(titleInput).toHaveAttribute('placeholder', title);
    fireEvent.click(screen.getByRole('button', { name: copy.conversations }));
    const search = screen.getByLabelText(copy.search);
    fireEvent.change(search, { target: { value: ` ${title} ` } });
    expect(screen.getByRole('button', { name: title })).toBeInTheDocument();
    chooseThreadMenuItem(title, 'delete', locale);
    const dialog = await screen.findByRole('dialog', { name: copy.deleteTitle });
    expect(dialog).toHaveTextContent(title);
    expect(dialog).not.toHaveTextContent('New conversation');
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(defined(loadChatWorkspace().threads[0]).title).toBe('New conversation');

    fireEvent.change(search, { target: { value: '' } });
    fireEvent.change(titleInput, { target: { value: 'Synthetic custom title' } });
    await screen.findByRole('heading', { name: 'Synthetic custom title' });
    respondWithText('Synthetic reply');
    fireEvent.change(screen.getByLabelText(copy.chatMessage), { target: { value: 'Synthetic first question' } });
    fireEvent.click(screen.getByRole('button', { name: copy.send }));
    await screen.findByText('Synthetic reply', { exact: true });
    expect(screen.getByRole('heading', { name: 'Synthetic custom title' })).toBeInTheDocument();
    await waitFor(() => expect(defined(loadChatWorkspace().threads[0]).title).toBe('Synthetic custom title'));
  });

  it("preserves an unsent message and document when reselecting the current conversation", async () => {
    const first = { ...createChatThread(1, "draft-first"), title: "First stored conversation",
      messages: [{ role: "user" as const, content: "Earlier first question" }] };
    const second = { ...createChatThread(2, "draft-second"), title: "Second stored conversation",
      messages: [{ role: "user" as const, content: "Earlier second question" }] };
    saveChatWorkspace({ activeThreadId: first.id, threads: [first, second] });
    renderPanel();
    await screen.findByRole("heading", { name: first.title });
    await attachDocument("draft-notes.txt", "Synthetic draft document.");
    fireEvent.change(screen.getByLabelText("Chat message"), { target: { value: "Unsent follow-up" } });

    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: first.title }));
    expect(screen.getByLabelText("Chat message")).toHaveValue("Unsent follow-up");
    expect(screen.getByRole("button", { name: "Remove attachment: draft-notes.txt" })).toBeInTheDocument();
    expect(mocked.chatStream).not.toHaveBeenCalled();

    // A different conversation still starts with its own clean composer.
    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: second.title }));
    expect(screen.getByRole("heading", { name: second.title })).toBeInTheDocument();
    expect(screen.getByLabelText("Chat message")).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Remove attachment: draft-notes.txt" })).not.toBeInTheDocument();
    expect(mocked.chatStream).not.toHaveBeenCalled();
  });

  it("sends the original model identifier for a sharded model", async () => {
    // The app header identifies the selected model, while the request must name the
    // first shard exactly as the server knows it, not a grouped display name.
    const model = "Qwen3.8-Flash-Next-AD-4.27bpw-Q4_K_M-M64-00001-of-00033";
    renderPanel({ ...store, cfg: { ...cfg, active_model: model }, status: { ...store.status, model } });
    // Let the stored workspace finish hydrating first: it replaces the message
    // buffer, and a send racing it would be overwritten before it renders.
    await screen.findByRole("log", { name: "Conversation" });
    respondWithText("Ready");
    await sendMessage("Hello");
    await screen.findByText("Ready", { exact: true });
    expect(defined(mocked.chatStream.mock.calls[0])[2]).toBe(model);
  });

  it("chats through the model's own session URL and key while the API server is stopped", async () => {
    const sessionStore = { ...store, status: { ...store.status, url: "http://127.0.0.1:49152/v1", api_key: "session-key" } } as AppStore;
    renderPanel(sessionStore);
    await screen.findByRole("log", { name: "Conversation" });
    respondWithText("Ready");
    await sendMessage("Hello");
    await screen.findByText("Ready", { exact: true });

    expect(defined(mocked.chatStream.mock.calls[0]).slice(0, 2)).toEqual(["http://127.0.0.1:49152/v1", "session-key"]);
    expect(mocked.apiServerStatus).not.toHaveBeenCalled();
    expect(mocked.startApiServer).not.toHaveBeenCalled();
    expect(mocked.stopApiServer).not.toHaveBeenCalled();
  });

  it("attaches documents and images via @ palette and blocks another selection while reading", async () => {
    renderPanel(visionStore);
    await attachDocument("notes.txt", SMALL_DOCUMENT);
    expect(screen.getByRole("button", { name: "Attach file" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Attach document" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Attach image" })).not.toBeInTheDocument();

    let finishReading!: (attachment: Awaited<ReturnType<typeof api.importMedia>>) => void;
    mocked.pickAttachment.mockResolvedValue("C:/images/photo.JPEG");
    mocked.importMedia.mockImplementationOnce(() => new Promise(resolve => { finishReading = resolve; }));
    const composer = screen.getByLabelText("Chat message");
    fireEvent.change(composer, { target: { value: "@" } });
    fireEvent.click(await screen.findByRole("option", { name: "@file…" }));
    await waitFor(() => expect(mocked.importMedia).toHaveBeenCalledWith("C:/images/photo.JPEG"));
    fireEvent.change(composer, { target: { value: "@" } });
    const readingAttachOption = await screen.findByRole("option", { name: "@file…" });
    expect(readingAttachOption).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Attach file" })).toBeDisabled();
    fireEvent.click(readingAttachOption);
    fireEvent.change(composer, { target: { value: "" } });
    expect(mocked.pickAttachment).toHaveBeenCalledTimes(2);

    await act(async () => finishReading({ name: "photo.JPEG", kind: "image", dataUrl: "data:image/jpeg;base64,cGhvdG8=" }));
    expect(screen.getByRole("img", { name: "photo.JPEG" })).toBeInTheDocument();
    expect(screen.getByText("notes.txt")).toBeInTheDocument();
    expect(mocked.readDocumentText).toHaveBeenCalledTimes(1);
    fireEvent.change(composer, { target: { value: "@" } });
    expect(await screen.findByRole("option", { name: "@file…" })).not.toHaveAttribute("aria-disabled", "true");
  });

  it("explains the vision requirement for a selected image and still lets the user attach a document", async () => {
    renderPanel();
    mocked.pickAttachment.mockResolvedValue("C:/images/photo.png");
    const composer = await screen.findByLabelText("Chat message");
    fireEvent.change(composer, { target: { value: "@" } });
    fireEvent.click(await screen.findByRole("option", { name: "@file…" }));
    const error = await screen.findByText(/does not support image input/);
    expect(mocked.importMedia).not.toHaveBeenCalled();
    expect(mocked.readDocumentText).not.toHaveBeenCalled();

    await attachDocument("notes.txt", SMALL_DOCUMENT);
    expect(error).not.toBeInTheDocument();
    fireEvent.change(composer, { target: { value: "@" } });
    expect(await screen.findByRole("option", { name: "@file…" })).not.toHaveAttribute("aria-disabled", "true");
  });

  it("keeps existing attachments when file selection is cancelled", async () => {
    renderPanel();
    await attachDocument("notes.txt", SMALL_DOCUMENT);
    mocked.pickAttachment.mockResolvedValue(null);
    const composer = screen.getByLabelText("Chat message");
    fireEvent.change(composer, { target: { value: "@" } });
    fireEvent.click(await screen.findByRole("option", { name: "@file…" }));
    await waitFor(() => expect(mocked.pickAttachment).toHaveBeenCalledTimes(2));

    expect(mocked.readDocumentText).toHaveBeenCalledTimes(1);
    expect(mocked.importMedia).not.toHaveBeenCalled();
    expect(screen.getByText("notes.txt")).toBeInTheDocument();
  });

  it("keeps attaching documents and images past the former four-per-kind limit", async () => {
    renderPanel(visionStore);
    for (let index = 0; index < 5; index++) await attachDocument(`notes-${index}.txt`, SMALL_DOCUMENT);
    expect(mocked.readDocumentText).toHaveBeenCalledTimes(5);
    const composer = screen.getByLabelText("Chat message");

    for (let index = 0; index < 5; index++) {
      mocked.pickAttachment.mockResolvedValue(`C:/images/photo-${index}.png`);
      mocked.importMedia.mockResolvedValue({ name: `photo-${index}.png`, kind: "image", dataUrl: `data:image/png;base64,${btoa(`photo-${index}`)}` });
      fireEvent.change(composer, { target: { value: "@" } });
      fireEvent.click(await screen.findByRole("option", { name: "@file…" }));
      await screen.findByRole("img", { name: `photo-${index}.png` });
      await screen.findByText("Attachment ready");
    }
    fireEvent.change(composer, { target: { value: "@" } });
    expect(await screen.findByRole("option", { name: "@file…" })).not.toHaveAttribute("aria-disabled", "true");
  });
});

describe("ChatPanel document context warning", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    vi.mocked(useModelSettings).mockReturnValue(null);
    mocked.serverActivity.mockResolvedValue(undefined);
    // Every request embeds one vector per input string; the content does not matter for ranking here.
    mocked.embedText.mockImplementation(async (_url: string, _key: string, _model: string, input: string[]) => input.map(() => [1]));
  });

  it.each([undefined, 8091])("lets the user target a running independent session with reported port %s", async (port) => {
    mocked.sessionList.mockResolvedValue([{
      id: "vision-session",
      name: "Vision",
      state: "running",
      url: "http://127.0.0.1:8091",
      api_key: "session-key",
      model: "C:/models/vision.gguf",
      port,
    }]);
    mocked.normalizeSessionList.mockImplementation((value: unknown) => value);

    renderPanel();

    const selector = await screen.findByLabelText("Loaded sessions");
    fireEvent.click(selector);
    const option = await screen.findByRole("option", { name: "vision.gguf" });
    expect(option).toHaveAccessibleDescription("Vision · 8091 · Running");
    fireEvent.click(option);
    expect(selector).toHaveTextContent("vision.gguf");
  });

  it('translates session states while keeping transition locks and session routing unchanged', async () => {
    mocked.sessionList.mockResolvedValue([
      { id: 'work', name: 'Synthetic work', state: 'running', port: 8091, model: 'work.gguf' },
      { id: 'closing', name: 'Synthetic closing', state: 'stopping', port: 8092, model: 'closing.gguf' },
    ]);
    render(<I18nProvider initialLocale="ko"><ChatPanel store={store} /></I18nProvider>);
    const picker = await screen.findByLabelText('로드된 세션');
    fireEvent.click(picker);
    const closingOption = await screen.findByRole('option', { name: 'closing.gguf' });
    expect(closingOption).toHaveAccessibleDescription('Synthetic closing · 8092 · 중지 중');
    expect(closingOption).toHaveAttribute('aria-disabled', 'true');
    const workOption = screen.getByRole('option', { name: 'work.gguf' });
    expect(workOption).toHaveAccessibleDescription('Synthetic work · 8091 · 실행 중');
    fireEvent.click(workOption);
    expect(picker).toHaveTextContent('work.gguf');
    expect(mocked.sessionStart).not.toHaveBeenCalled();
    expect(mocked.chatStream).not.toHaveBeenCalled();
  });

  it("uses the selected session's live request settings and activity identity", async () => {
    mocked.sessionList.mockResolvedValue([{ id: "work", name: "Work", state: "running", port: 8091,
      url: "http://127.0.0.1:8091", api_key: "work-key", model: "models/work.gguf",
      execution: { ctx_size: 8192, temperature: 0.25, top_k: 12, chat_options: { max_tokens: 96 } },
    }]);
    renderPanel();
    fireEvent.click(await screen.findByLabelText("Loaded sessions"));
    const option = await screen.findByRole("option", { name: "work.gguf" });
    expect(option).toHaveAccessibleDescription("Work · 8091 · Running");
    fireEvent.click(option);
    const picker = screen.getByLabelText("Loaded sessions");
    expect(document.querySelector(".chat-composer")).toContainElement(picker);
    expect(picker).toHaveTextContent("work.gguf");
    expect(document.querySelector(".chat-answer-context")).not.toBeInTheDocument();
    respondWithText("Session answer");
    await sendMessage("Hello");
    await screen.findByText("Session answer");
    expect(mocked.chatStream).toHaveBeenCalledWith("http://127.0.0.1:8091", "work-key", "models/work.gguf", expect.any(Array),
      expect.objectContaining({ temperature: 0.25, top_k: 12, options: { max_tokens: 96 } }), expect.any(Function), expect.any(AbortSignal));
    expect(mocked.serverActivity).toHaveBeenCalledWith("start", "work");
    expect(mocked.serverActivity).toHaveBeenLastCalledWith("end", "work");
    expect(sessionHasActivity("work")).toBe(false);
  });

  it("keeps model and session metadata out of the conversation header while honoring preferredSessionId in the composer", async () => {
    const savedCfg = { ...cfg, active_model: "C:/models/saved-stale.gguf", active_backend: "vulkan", active_build: "b12987" };
    mocked.sessionList.mockResolvedValue([
      {
        id: "work",
        name: "Work",
        state: "running",
        port: 8091,
        url: "http://127.0.0.1:8091",
        api_key: "work-key",
        model: "models/work.gguf",
        execution: { active_backend: "vulkan", active_model: "models/work.gguf" },
        engine: {
          provider: "llama.cpp",
          runtime_id: "vulkan",
          upstream_model: "work.gguf",
          modalities: { text: true, image: false, audio: false, video: false },
          tasks: ["generate"],
          request_fields: {},
        },
      },
    ]);

    const stoppedView = renderPanel({ ...store, cfg: savedCfg, status: { state: "stopped" } });
    const heading = document.querySelector(".chat-conversation-heading")!;
    expect(within(heading as HTMLElement).getByRole("heading", { name: "New conversation" })).toBeVisible();
    expect(heading.querySelector(".chat-answer-context")).not.toBeInTheDocument();
    expect(heading.querySelector(".chat-answer-model")).not.toBeInTheDocument();
    expect(heading.querySelector(".chat-answer-runtime")).not.toBeInTheDocument();
    expect(heading.querySelector("#chat-session-target")).not.toBeInTheDocument();
    expect(heading).not.toHaveTextContent("saved-stale.gguf");
    expect(heading).not.toHaveTextContent("vulkan");
    expect(document.querySelector(".chat-composer")).toContainElement(screen.getByLabelText("Loaded sessions"));
    stoppedView.unmount();

    render(createElement(I18nProvider, {
      initialLocale: "en",
      children: createElement(ChatPanel, { store: { ...store, cfg: savedCfg }, preferredSessionId: "work" }),
    }));
    const liveHeading = document.querySelector(".chat-conversation-heading")!;
    const composerPicker = await screen.findByLabelText("Loaded sessions");
    await waitFor(() => expect(composerPicker).toHaveTextContent("work.gguf"));
    expect(document.querySelector(".chat-composer")).toContainElement(composerPicker);
    expect(liveHeading.querySelector(".chat-answer-context")).not.toBeInTheDocument();
    expect(liveHeading.querySelector("#chat-session-target")).not.toBeInTheDocument();
  });

  it.each(['llama.cpp', 'vllm', 'mlx-vlm'] as const)('opens common model settings for a stopped %s session despite a saved model', async provider => {
    const open = vi.fn();
    const start = vi.fn();
    vi.mocked(useModelSettings).mockReturnValue({ open, suspended: false, resume: vi.fn(), getRequestConfig: (_id, value) => value, getRequestProfile: () => null });
    const selected = { ...cfg, active_provider: provider, active_model: provider === 'llama.cpp' ? 'models/synthetic.gguf' : 'models/snapshots/synthetic-instruct' };
    renderPanel({ ...store, cfg: selected, status: { state: 'stopped', model: selected.active_model }, start });
    expect(document.querySelector('.chat-answer-context')).not.toBeInTheDocument();
    expect(document.querySelector('.chat-answer-model')).not.toBeInTheDocument();
    expect(document.querySelector('.chat-answer-runtime')).not.toBeInTheDocument();
    expect(screen.getByText('Open Model & settings to load a model before sending a message.')).toBeInTheDocument();
    expect(screen.queryByText('Model ready')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load model' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Model & settings' }));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ target: { kind: 'default' } }));
    expect(start).not.toHaveBeenCalled();
  });

  it.each([
    { state: 'starting' as const, busy: false },
    { state: 'stopped' as const, busy: true },
  ])('waits for the selected runtime during $state with busy=$busy without claiming a model is missing', ({ state, busy }) => {
    vi.mocked(useModelSettings).mockReturnValue({ open: vi.fn(), suspended: false, resume: vi.fn(), getRequestConfig: (_id, value) => value, getRequestProfile: () => null });
    const selected = { ...cfg, active_provider: 'vllm' as const, active_model: 'models/snapshots/synthetic-instruct' };
    renderPanel({ ...store, cfg: selected, status: { state, model: selected.active_model }, busy });
    expect(screen.getByRole('heading', { name: 'Loading model' })).toBeInTheDocument();
    expect(screen.getByText('Wait for the model to finish loading, then try again.')).toBeInTheDocument();
    expect(screen.queryByText('Open Model & settings to load a model before sending a message.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load model' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Model & settings' })).toBeDisabled();
    // The next message can be written, and queued, while the model loads.
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBeEnabled();
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toHaveAttribute('placeholder', chatQueueCopy.en.placeholderLoading);
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
  });

  it.each(['failed', 'crashed'] as const)('keeps the %s error and runtime log ahead of a pending model command', state => {
    render(createElement(I18nProvider, { initialLocale: 'en', children: createElement(ChatPanel, {
      store: { ...store, status: { state, model: cfg.active_model, error: 'Synthetic startup failure', log_tail: 'synthetic engine log tail' }, busy: true },
    }) }));
    expect(screen.getByRole('heading', { name: 'Request failed' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Loading model' })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toBeEnabled();
    expect(screen.getByRole('textbox', { name: 'Chat message' })).toHaveAttribute('placeholder', 'No model loaded — select a model and load it');
    // The failure is read where it is shown; there is no separate diagnostics page.
    expect(screen.getByText('Synthetic startup failure')).toBeVisible();
    const full = screen.getByLabelText('Full diagnostic');
    expect(full).not.toBeVisible();
    fireEvent.click(screen.getByText('Show full diagnostic'));
    expect(full).toHaveTextContent('synthetic engine log tail');
    expect(screen.queryByRole('button', { name: /diagnostics/i })).not.toBeInTheDocument();
  });

  it("keeps a conversation and offers no settings action of its own once its server stops", async () => {
    // The heading no longer carries a model-settings button — the app header
    // opens the same editor — so the only one the panel raises is the blocked
    // view's, and that view is for an empty conversation with nowhere to type.
    const open = vi.fn();
    vi.mocked(useModelSettings).mockReturnValue({ open, suspended: false, resume: vi.fn(), getRequestConfig: (_id, value) => value, getRequestProfile: () => null });
    mocked.sessionList.mockResolvedValue([]);
    const view = renderPanel();
    await waitFor(() => expect(localStorage.getItem("aiolm.chat-workspace.v2")).not.toBeNull());
    expect(screen.queryByRole("button", { name: "Model & settings" })).not.toBeInTheDocument();

    respondWithText("Conversation retained");
    await sendMessage("Hello");
    await screen.findByText("Conversation retained", { exact: true });
    view.rerender(createElement(I18nProvider, {
      initialLocale: "en",
      children: createElement(ChatPanel, { store: { ...store, status: { state: "stopped", model: cfg.active_model } } }),
    }));
    expect(screen.getByText("Conversation retained", { exact: true })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Model & settings" })).not.toBeInTheDocument();
    expect(open).not.toHaveBeenCalled();
  });

  it("shows a model failure once after a retained conversation, with its runtime log", async () => {
    mocked.sessionList.mockResolvedValue([]);
    const view = renderPanel();
    await waitFor(() => expect(localStorage.getItem("aiolm.chat-workspace.v2")).not.toBeNull());
    respondWithText("Conversation retained");
    await sendMessage("Hello");
    await screen.findByText("Conversation retained", { exact: true });
    view.rerender(createElement(I18nProvider, {
      initialLocale: "en",
      children: createElement(ChatPanel, { store: { ...store, status: { state: "crashed", model: cfg.active_model, error: "Synthetic engine crash", log_tail: "synthetic engine log tail" } } }),
    }));
    expect(screen.getByText("Conversation retained", { exact: true })).toBeInTheDocument();
    expect(screen.getAllByText("Show full diagnostic")).toHaveLength(1);
    const full = screen.getByLabelText("Full diagnostic");
    expect(full).not.toBeVisible();
    fireEvent.click(screen.getByText("Show full diagnostic"));
    expect(full).toHaveTextContent("synthetic engine log tail");
    expect(screen.getByText("Synthetic engine crash")).toBeVisible();
  });

  it("starts a stopped session with its saved settings regardless of its legacy enabled value", async () => {
    mocked.sessionList.mockResolvedValue([]);
    const definition: api.SessionDefinition = { id: "work", name: "Work", enabled: false,
      models: { primary_model: "models/work.gguf", mmproj: "", draft_model: "" },
      gpu: { gpu_ids: [], main_gpu: null, split_mode: "none", tensor_split: [], draft_gpu_id: null },
      execution: { ctx_size: 8192, temperature: 0.2 },
    };
    const panelStore = createTestStore({ ...cfg, sessions: [definition] });
    renderPanel(panelStore);
    fireEvent.click(await screen.findByLabelText("Loaded sessions"));
    const option = await screen.findByRole("option", { name: "work.gguf" });
    expect(option).toHaveAccessibleDescription("Work · — · Stopped");
    fireEvent.click(option);
    fireEvent.click(await screen.findByRole("button", { name: "Load model" }));
    await waitFor(() => expect(mocked.sessionStart).toHaveBeenCalledWith("work", expect.objectContaining({ active_model: "models/work.gguf", ctx_size: 8192, temperature: 0.2 })));
    expect(panelStore.start).not.toHaveBeenCalled();
  });

  it("starts a named session with its latest selected profile while preserving profile identities and other targets", async () => {
    mocked.sessionList.mockResolvedValue([]);
    const { panelStore, selected, defaultApplication } = namedSessionStore();
    const entries = structuredClone(panelStore.cfg!.settings_profiles!.entries);
    renderPanel(panelStore);
    fireEvent.click(await screen.findByLabelText("Loaded sessions"));
    const option = await screen.findByRole("option", { name: "work.gguf" });
    expect(option).toHaveAccessibleDescription("Work · — · Stopped");
    fireEvent.click(option);
    fireEvent.click(await screen.findByRole("button", { name: "Load model" }));
    await waitFor(() => expect(mocked.sessionStart).toHaveBeenCalledWith("work", expect.objectContaining({
      active_model: "models/work.gguf", ctx_size: 16384, temperature: 0.5, ngl: 17,
    })));
    const library = panelStore.getConfig()!.settings_profiles!;
    expect(library.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')).toEqual(entries);
    expect(library.applied["session:work"]).toMatchObject({ profile_id: selected.id, profile_revision: 2, system_prompt: "Latest instruction" });
    expect(library.applied[profileTargetKey(cfg.active_model)]).toEqual(defaultApplication);
    expect(panelStore.cfg!.sessions![0]).toMatchObject({ id: "work", name: "Work", enabled: false, execution: { ctx_size: 16384, temperature: 0.5 } });
    expect(panelStore.cfg!.temperature).toBe(cfg.temperature);
    expect(panelStore.start).not.toHaveBeenCalled();
  });

  it("does not launch a named session when saving its selected profile application fails", async () => {
    mocked.sessionList.mockResolvedValue([]);
    const { panelStore } = namedSessionStore();
    const before = structuredClone(panelStore.cfg);
    vi.mocked(panelStore.updateConfig).mockRejectedValueOnce(new Error("Profile save failed"));
    renderPanel(panelStore);
    fireEvent.click(await screen.findByLabelText("Loaded sessions"));
    const option = await screen.findByRole("option", { name: "work.gguf" });
    expect(option).toHaveAccessibleDescription("Work · — · Stopped");
    fireEvent.click(option);
    fireEvent.click(await screen.findByRole("button", { name: "Load model" }));
    expect(await screen.findByText(/Profile save failed/)).toBeInTheDocument();
    expect(mocked.sessionStart).not.toHaveBeenCalled();
    expect(panelStore.start).not.toHaveBeenCalled();
    expect(panelStore.cfg).toEqual(before);
    expect(screen.getByRole("button", { name: "Load model" })).toBeEnabled();
  });

  it("answers on a running named session while the default slot is still loading", async () => {
    // The default slot's own start does not hold back a session that answers
    // on its own process.
    mocked.sessionList.mockResolvedValue([{ id: "work", name: "Work", state: "running", port: 8091, model: "models/work.gguf", url: "http://127.0.0.1:8091", api_key: "work-key" }]);
    respondWithText("Answer from work");
    const loadingDefault = { ...store, status: { state: "starting", model: cfg.active_model }, busy: true } as unknown as AppStore;
    renderPanel(loadingDefault);
    const picker = screen.getByLabelText("Loaded sessions");
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("option", { name: "work.gguf" }));
    expect(picker).toHaveTextContent("work.gguf");
    await sendMessage("Question for work");
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledOnce());
    expect(mocked.chatStream.mock.calls[0]![0]).toBe("http://127.0.0.1:8091");
    expect(await screen.findByText("Answer from work")).toBeInTheDocument();
  });

  it("changes the answering session without clearing the composer or attachments", async () => {
    mocked.sessionList.mockResolvedValue([{ id: "work", name: "Work", state: "running", port: 8091, model: "models/work.gguf", url: "http://127.0.0.1:8091", api_key: "work-key" }]);
    renderPanel();
    await attachDocument("notes.txt", SMALL_DOCUMENT);
    fireEvent.change(screen.getByLabelText("Chat message"), { target: { value: "Keep this draft" } });
    const picker = screen.getByLabelText("Loaded sessions");
    fireEvent.click(picker);
    const option = await screen.findByRole("option", { name: "work.gguf" });
    expect(option).toHaveAccessibleDescription("Work · 8091 · Running");
    fireEvent.click(option);

    expect(picker).toHaveTextContent("work.gguf");
    expect(screen.getByLabelText("Chat message")).toHaveValue("Keep this draft");
    expect(screen.getByText("notes.txt")).toBeInTheDocument();
  });

  it.each([
    { useDefaultSystemPrompt: false },
    { mediaBeforeText: true },
    { autoSkills: true },
    { autoSkills: false },
  ])("does not reuse a configured empty conversation as a new draft: %j", async configuration => {
    const configured = { ...createChatThread(1, 'configured-draft'), ...configuration };
    saveChatWorkspace({ activeThreadId: configured.id, threads: [configured] });
    renderPanel();
    await waitFor(() => expect(loadChatWorkspace().threads).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "New chat without a folder" }));
    await waitFor(() => expect(loadChatWorkspace().threads).toHaveLength(2));
    const saved = loadChatWorkspace();
    expect(saved.activeThreadId).not.toBe(configured.id);
    expect(saved.threads.find(thread => thread.id === configured.id)).toEqual(configured);
    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "New chat without a folder" }));
    expect(loadChatWorkspace().threads.find(thread => thread.id === configured.id)).toEqual(configured);
  });

  it("keeps one untouched conversation however often a new one is asked for", async () => {
    // Every press used to append another identical "New conversation" row, and
    // leaving one behind kept it in the list for good.
    renderPanel();
    await waitFor(() => expect(localStorage.getItem("aiolm.chat-workspace.v2")).not.toBeNull());
    const list = () => within(screen.getByRole("list"));
    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    for (let press = 0; press < 3; press += 1) {
      fireEvent.click(screen.getByRole("button", { name: "New chat without a folder" }));
      fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    }
    expect(list().getAllByRole("listitem")).toHaveLength(1);

    // A conversation that holds something is a record worth keeping, and asking
    // for a new one beside it is not the same as asking twice for an empty one.
    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    respondWithText("Kept");
    await sendMessage("Remember this");
    await screen.findByText("Kept", { exact: true });
    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "New chat without a folder" }));
    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    expect(list().getAllByRole("listitem")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "New chat without a folder" }));
    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    expect(list().getAllByRole("listitem")).toHaveLength(2);
  });

  it("answers in one conversation while another one is used, and lands each reply in the conversation that asked", async () => {
    // Each conversation takes its own turns: a reply still arriving in one
    // leaves another free to send, stream and finish on its own.
    const answer = "Answer for the first conversation";
    const secondAnswer = "Answer for the second conversation";
    let finish!: () => void;
    mocked.chatStream.mockImplementationOnce(async (_url: string, _key: string, _model: string, _messages: unknown, _sampling: unknown, onDelta: (delta: { content?: string }) => void) => {
      onDelta({ content: answer });
      await new Promise<void>((resolve) => { finish = resolve; });
      return answer;
    });
    renderPanel();
    await waitFor(() => expect(localStorage.getItem("aiolm.chat-workspace.v2")).not.toBeNull());
    await attachDocument("owner-context.txt", OVERSIZED_DOCUMENT);
    const log = () => within(screen.getByRole("log", { name: "Conversation" }));
    await sendMessage("Question");
    await waitFor(() => expect(log().getByText(answer)).toBeInTheDocument());
    await expectWholeDocumentSearched();

    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "New chat without a folder" }));
    expect(log().queryByText("Question")).not.toBeInTheDocument();
    expect(log().queryByText(answer)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("owner-context.txt", { exact: false })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop generation" })).not.toBeInTheDocument();
    // The first conversation is still answering, and says so in the sidebar.
    expect(within(screen.getByRole("button", { name: "Question" })).getByText("Generating")).toBeInTheDocument();

    // The new conversation sends and finishes while the first one streams.
    respondWithText(secondAnswer);
    await sendMessage("Second question");
    await waitFor(() => expect(log().getByText(secondAnswer)).toBeInTheDocument());
    expect(log().queryByText(answer)).not.toBeInTheDocument();
    expect(mocked.chatStream).toHaveBeenCalledTimes(2);

    // Back in the first conversation its reply is still arriving and can be stopped.
    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "Question" }));
    expect(log().getByText(answer)).toBeInTheDocument();
    expect(log().queryByText(secondAnswer)).not.toBeInTheDocument();
    await expectWholeDocumentSearched();
    expect(screen.getByRole("button", { name: "Stop generation" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "Second question" }));
    await act(async () => { finish(); });
    // The conversation being read keeps its own reply; the answer belongs to the older one.
    expect(log().getByText(secondAnswer)).toBeInTheDocument();
    expect(log().queryByText(answer)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(await screen.findByRole("button", { name: "Question" }));
    await waitFor(() => expect(log().getByText(answer)).toBeInTheDocument());
    await waitFor(() => {
      const stored = loadChatWorkspace().threads;
      expect(stored.find(thread => thread.title === "Question")?.messages.at(-1)?.content).toBe(answer);
      expect(stored.find(thread => thread.title === "Second question")?.messages.at(-1)?.content).toBe(secondAnswer);
    });
  });

  it("captures request settings before asynchronous preparation", async () => {
    mocked.sessionList.mockResolvedValue([]);
    let release!: () => void;
    mocked.serverActivity.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const mutableConfig = structuredClone(cfg);
    renderPanel({ ...store, cfg: mutableConfig });
    // Wait for the stored workspace to hydrate; it replaces the message buffer.
    await screen.findByRole("log", { name: "Conversation" });
    respondWithText("Original settings");
    await sendMessage("Hello");
    expect(sessionHasActivity("default")).toBe(true);
    mutableConfig.temperature = 0.1;
    mutableConfig.chat_options.max_tokens = 8;
    await act(async () => release());
    await screen.findByText("Original settings");
    expect(defined(mocked.chatStream.mock.calls[0])[4]).toMatchObject({ temperature: 0.7, options: { max_tokens: 512 } });
    expect(sessionHasActivity("default")).toBe(false);
  });

  it("sets the full conversation title before asynchronous request preparation finishes", async () => {
    let release!: () => void;
    mocked.serverActivity.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    renderPanel();
    await waitFor(() => expect(localStorage.getItem("aiolm.chat-workspace.v2")).not.toBeNull());
    const title = "A complete conversation title that must not resize the heading after generation. ".repeat(5).trim();
    respondWithText("Done.");
    await sendMessage(title);
    expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
    expect(mocked.chatStream).not.toHaveBeenCalled();
    release();
    await screen.findByText("Done.");
    expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
  });

  it('bounds only the rendered preview of a very long title while preserving editing, tail search and reload', async () => {
    const title = `Synthetic long conversation prefix. ${'long title '.repeat(4100)}ONLYINTITLETAIL`;
    const thread = { ...createChatThread(1, 'long-title'), title,
      messages: [{ role: 'user' as const, content: 'Synthetic stored message.' }] };
    saveChatWorkspace({ activeThreadId: thread.id, threads: [thread] });
    const first = renderPanel();
    let heading = await screen.findByRole('heading', { name: title });
    expect(heading).toHaveAttribute('title', title);
    expect(heading.textContent).toMatch(/^Synthetic long conversation prefix\./);
    expect(heading.textContent!.length).toBeLessThanOrEqual(1025);
    expect(heading.textContent).toMatch(/…$/);
    expect(defined(loadChatWorkspace().threads[0]).title).toBe(title);

    fireEvent.click(screen.getByText(chatText.en.conversationSettings));
    expect(screen.getByLabelText(chatText.en.title)).toHaveValue(title);
    fireEvent.click(screen.getByRole('button', { name: chatText.en.conversations }));
    fireEvent.change(screen.getByLabelText(chatText.en.search), { target: { value: 'ONLYINTITLETAIL' } });
    const entry = screen.getByRole('button', { name: title });
    const preview = entry.querySelector('.chat-side-title')!;
    expect(entry).toHaveAttribute('title', title);
    expect(preview.textContent).toMatch(/^Synthetic long conversation prefix\./);
    expect(preview.textContent!.length).toBeLessThanOrEqual(1025);
    expect(preview.textContent).toMatch(/…$/);
    expect(defined(loadChatWorkspace().threads[0]).title).toBe(title);
    first.unmount();

    renderPanel();
    heading = await screen.findByRole('heading', { name: title });
    expect(heading.textContent!.length).toBeLessThanOrEqual(1025);
    expect(heading).toHaveAttribute('title', title);
    expect(defined(loadChatWorkspace().threads[0]).title).toBe(title);
    expect(defined(loadChatWorkspace().threads[0]).messages).toEqual(thread.messages);
  });

  it("frees the composer while preparing a request and lets Stop cancel before generation", async () => {
    let release!: () => void;
    mocked.serverActivity.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    renderPanel();
    await sendMessage("Keep this draft when preparation is cancelled.");

    // The sent draft leaves the composer at once, so Enter cannot send it twice.
    const composer = screen.getByLabelText("Chat message");
    expect(composer).toBeEnabled();
    expect(composer).toHaveValue("");
    expect(screen.getByLabelText("Loaded sessions")).toBeDisabled();
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(mocked.serverActivity).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Stop generation" }));
    await act(async () => release());

    await waitFor(() => expect(composer).toBeEnabled());
    expect(composer).toHaveValue("Keep this draft when preparation is cancelled.");
    expect(mocked.chatStream).not.toHaveBeenCalled();
    expect(mocked.serverActivity).toHaveBeenLastCalledWith("end", "default");
  });

  it("cancels document preparation without sending or losing the attachment", async () => {
    let release!: (vectors: number[][]) => void;
    mocked.embedText.mockImplementationOnce(() => new Promise<number[][]>(resolve => { release = resolve; }));
    renderPanel();
    await attachDocument("cancel.txt", SMALL_DOCUMENT);
    await sendMessage("Summarize this document.");
    await waitFor(() => expect(mocked.embedText).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "Stop generation" }));
    await act(async () => release([]));

    await waitFor(() => expect(screen.getByLabelText("Chat message")).toBeEnabled());
    expect(screen.getByLabelText("Chat message")).toHaveValue("Summarize this document.");
    expect(screen.getByText("cancel.txt")).toBeInTheDocument();
    expect(mocked.chatStream).not.toHaveBeenCalled();
  });

  it("refreshes independent session state while chat remains open", async () => {
    mocked.sessionList.mockResolvedValue([{ id: "worker", name: "Worker", state: "running", port: 8092, url: "http://127.0.0.1:8092", api_key: "key", model: "worker.gguf" }]);
    mocked.normalizeSessionList.mockImplementation((value: unknown) => value);
    renderPanel();

    const selector = await screen.findByLabelText("Loaded sessions");
    fireEvent.click(selector);
    expect(await screen.findByRole("option", { name: "worker.gguf" })).toHaveAccessibleDescription("Worker · 8092 · Running");

    mocked.sessionList.mockResolvedValue([{ id: "worker", name: "Worker", state: "crashed", port: 8092, model: "worker.gguf" }]);
    window.dispatchEvent(new Event(SESSION_STATUS_CHANGED_EVENT));

    const crashed = await screen.findByRole("option", { name: "worker.gguf" });
    await waitFor(() => expect(crashed).toHaveAccessibleDescription("Worker · 8092 · Crashed"));
    expect(crashed).not.toHaveAttribute("aria-disabled", "true");
  });

  it("shares one session list request with other open session views", async () => {
    // A dialog that also watches sessions must not double the native session_list calls.
    function OtherSessionView() {
      useSessionPolling({ active: true, details: true, onData: () => undefined });
      return null;
    }
    render(createElement(I18nProvider, { initialLocale: "en", children: [createElement(ChatPanel, { key: "chat", store }), createElement(OtherSessionView, { key: "other" })] }));

    await screen.findByLabelText("Loaded sessions");
    await waitFor(() => expect(mocked.sessionList).toHaveBeenCalled());
    expect(mocked.sessionList).toHaveBeenCalledTimes(1);
  });

  it("refreshes detailed session state as soon as a hidden window returns", async () => {
    mocked.sessionList.mockResolvedValue([{ id: "worker", name: "Worker", state: "running", port: 8092, url: "http://127.0.0.1:8092", api_key: "key", model: "worker.gguf" }]);
    mocked.normalizeSessionList.mockImplementation((value: unknown) => value);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    try {
      renderPanel();
      fireEvent.click(await screen.findByLabelText("Loaded sessions"));
      expect(await screen.findByRole("option", { name: "worker.gguf" })).toHaveAccessibleDescription("Worker · 8092 · Running");
      const calls = mocked.sessionList.mock.calls.length;

      visibility.mockReturnValue("hidden");
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      mocked.sessionList.mockResolvedValue([{ id: "worker", name: "Worker", state: "crashed", port: 8092, model: "worker.gguf" }]);
      visibility.mockReturnValue("visible");
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });

      await waitFor(() => expect(screen.getByRole("option", { name: "worker.gguf" })).toHaveAccessibleDescription("Worker · 8092 · Crashed"));
      expect(mocked.sessionList).toHaveBeenCalledTimes(calls + 1);
    } finally {
      visibility.mockRestore();
    }
  });

  it("searches every chunk of a document past the former 64-chunk search limit", async () => {
    renderPanel();
    await attachDocument("big.txt", OVERSIZED_DOCUMENT);
    respondWithText("Here is what I found.");
    await sendMessage("Summarize the attached document.");

    await screen.findByText("Here is what I found.");
    await expectWholeDocumentSearched();
  });

  it("assembles a response streamed across multiple deltas while searching the whole document", async () => {
    renderPanel();
    await attachDocument("big.txt", OVERSIZED_DOCUMENT);
    respondWithDeltas(["Here ", "is what ", "I found, ", "in full."]);
    await sendMessage("Summarize the attached document.");

    await screen.findByText("Here is what I found, in full.");
    await expectWholeDocumentSearched();
    expect(mocked.chatStream).toHaveBeenCalledTimes(1);
  });

  it("shows no context warning for a small attached document", async () => {
    renderPanel();
    await attachDocument("small.txt", SMALL_DOCUMENT);
    respondWithText("Sure, here is a summary.");
    await sendMessage("Summarize the attached document.");

    await screen.findByText("Sure, here is a summary.");
    expect(screen.queryByRole("status", { name: "Context warning" })).not.toBeInTheDocument();
  });

  it("keeps earlier answers in a multi-turn conversation and its saved history", async () => {
    renderPanel();
    await waitFor(() => expect(localStorage.getItem("aiolm.chat-workspace.v2")).not.toBeNull());
    respondWithText("The first answer.");
    await sendMessage("First question.");
    await screen.findByText("The first answer.");
    respondWithText("The second answer.");
    await sendMessage("Second question.");
    await screen.findByText("The second answer.");
    expect(screen.getByText("The first answer.")).toBeInTheDocument();
    await waitFor(() => {
      const saved: unknown = JSON.parse(localStorage.getItem("aiolm.chat-workspace.v2") ?? "null");
      expect(saved).toMatchObject({ threads: [{ messages: [
        { content: "First question." }, { content: "The first answer." },
        { content: "Second question." }, { content: "The second answer." },
      ] }] });
    });
  });

  it("does not load MCP servers while typing commands until /mcp is run", async () => {
    mocked.mcpListServers.mockResolvedValue([{ id: "srv1", name: "Test Server", command: "node", args: [], enabled: true }]);
    mocked.mcpListTools.mockResolvedValue([{ name: "test_tool", description: "A test tool.", input_schema: { type: "object", properties: {} } }]);
    renderPanel();
    const composer = await screen.findByLabelText("Chat message");
    fireEvent.change(composer, { target: { value: "/mc" } });
    expect(mocked.mcpListServers).not.toHaveBeenCalled();
    fireEvent.keyDown(composer, { key: "Enter" });
    const mcpList = screen.getByRole("listbox", { name: "MCP tools" });
    expect(within(mcpList.closest(".chat-cli-palette") as HTMLElement).queryByRole("button")).not.toBeInTheDocument();
    await screen.findByRole('option', { name: 'Test Server · test_tool' });
    expect(mocked.mcpListServers).toHaveBeenCalledOnce();
    expect(mocked.mcpListTools).toHaveBeenCalledWith("srv1");
  });

  it("searches the whole document through an approved MCP tool follow-up", async () => {
    mocked.mcpListServers.mockResolvedValue([{ id: "srv1", name: "Test Server", command: "node", args: [], enabled: true }]);
    mocked.mcpListTools.mockResolvedValue([{ name: "test_tool", description: "A test tool.", input_schema: { type: "object", properties: {} } }]);
    mocked.mcpCallTool.mockResolvedValue({ ok: true });

    const mutableConfig = structuredClone(cfg);
    renderPanel({ ...store, cfg: mutableConfig });
    const composer = await screen.findByLabelText("Chat message");
    fireEvent.change(composer, { target: { value: "/mcp" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await screen.findByRole('option', { name: 'Test Server · test_tool' });
    fireEvent.keyDown(composer, { key: "Escape" });

    await attachDocument("big.txt", OVERSIZED_DOCUMENT);

    mocked.chatStream.mockImplementationOnce(async (_url: string, _key: string, _model: string, _messages: unknown, _sampling: unknown, onDelta: (delta: { tool_calls?: Array<{ index: number; id?: string; name?: string; arguments?: string }> }) => void) => {
      onDelta({ tool_calls: [{ index: 0, id: "call-1", name: "srv1__test_tool", arguments: "{}" }] });
      return "";
    });
    await sendMessage("Use the tool on the attached document.");
    await expectWholeDocumentSearched();
    expect(sessionHasActivity("default")).toBe(true);
    expect(screen.getByLabelText("Loaded sessions")).toBeDisabled();
    expect(mocked.serverActivity).toHaveBeenCalledTimes(1);
    mutableConfig.temperature = 0.05;
    mutableConfig.chat_options.max_tokens = 12;

    respondWithText("Final answer after the tool call.");
    fireEvent.click(await screen.findByRole("button", { name: "Approve once" }));

    await screen.findByText("Final answer after the tool call.");
    await waitFor(() => expect(mocked.mcpCallTool).toHaveBeenCalledTimes(1));
    await expectWholeDocumentSearched();
    expect(defined(mocked.chatStream.mock.calls[1])[4]).toMatchObject({ temperature: 0.7, options: { max_tokens: 512 } });
    expect(sessionHasActivity("default")).toBe(false);
    expect(mocked.serverActivity).toHaveBeenLastCalledWith("end", "default");
  });
});

describe('ChatPanel completion-only models', () => {
  it('explains missing templates, preserves the input and enables sending after choosing a chat model', async () => {
    localStorage.clear();
    vi.clearAllMocks();
    vi.mocked(useModelSettings).mockReturnValue(null);
    mocked.mcpListServers.mockResolvedValue([]);
    mocked.mcpListTools.mockResolvedValue([]);
    const panelStore = createTestStore({ ...cfg, active_provider: 'vllm' });
    panelStore.status = { ...store.status, engine: { provider: 'vllm', runtime_id: 'synthetic', upstream_model: 'base-model',
      modalities: { text: true, image: false, audio: false, video: false }, tasks: ['generate'], request_fields: {}, chat_supported: false } };
    const view = renderPanel(panelStore);
    const input = screen.getByRole('textbox', { name: 'Chat message' });
    fireEvent.change(input, { target: { value: 'hello' } });
    expect(screen.getByText(/This model has no chat template/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(mocked.chatStream).not.toHaveBeenCalled();
    expect(input).toHaveValue('hello');
    panelStore.status = { ...panelStore.status, engine: { ...panelStore.status.engine!, chat_supported: true } };
    view.rerender(createElement(I18nProvider, { initialLocale: 'en', children: createElement(ChatPanel, { store: panelStore, preferences: manualTitlePreferences }) }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled());
    respondWithText('Ready');
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await screen.findByText('Ready');
    expect(mocked.chatStream).toHaveBeenCalledTimes(1);
  });
});

describe('ChatPanel retry recovery', () => {
  const savedRequest: api.ChatMessage[] = [
    { role: 'system', content: 'Synthetic saved system prompt' },
    { role: 'user', content: 'Saved synthetic question' },
  ];
  const interruptedThread = (id: string, createdAt: number, retry?: ChatRetrySnapshot) => ({
    ...createChatThread(createdAt, id), title: `Interrupted ${id}`,
    messages: [
      { role: 'user' as const, content: 'Saved synthetic question' },
      { role: 'assistant' as const, content: '', reasoning: 'Saved reasoning', interrupted: true, model: cfg.active_model,
        ...(retry === undefined ? {} : { retry }) },
    ],
  });
  const snapshot: ChatRetrySnapshot = { version: 1, text: 'Saved synthetic question', images: [], documents: [], history: savedRequest };

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocked.chatStream.mockReset();
    vi.mocked(useModelSettings).mockReturnValue(null);
    mocked.sessionList.mockResolvedValue([]);
  });

  it('offers Retry for an interrupted reply restored after a restart and resends its saved request once', async () => {
    const thread = interruptedThread('restored', 1, snapshot);
    saveChatWorkspace({ activeThreadId: thread.id, threads: [thread] });
    renderPanel();
    await screen.findByRole('heading', { name: thread.title });
    respondWithText('Recovered synthetic answer');
    fireEvent.click(await screen.findByRole('button', { name: 'Retry last message' }));
    await screen.findByText('Recovered synthetic answer');
    expect(mocked.chatStream).toHaveBeenCalledOnce();
    expect(defined(mocked.chatStream.mock.calls[0])[3]).toEqual(savedRequest);
    expect(defined(mocked.chatStream.mock.calls[0])[1]).toBe('test-key');
    await waitFor(() => expect(defined(loadChatWorkspace().threads[0]).messages.map(message => [message.role, message.content]))
      .toEqual([['user', 'Saved synthetic question'], ['assistant', 'Recovered synthetic answer']]));
    expect(defined(defined(loadChatWorkspace().threads[0]).messages[1]).retry).toBeUndefined();
    expect(screen.queryByRole('button', { name: 'Retry last message' })).not.toBeInTheDocument();
  });

  it('explains instead of promising an exact retry for an interrupted reply saved without a snapshot', async () => {
    const thread = interruptedThread('legacy', 1);
    saveChatWorkspace({ activeThreadId: thread.id, threads: [thread] });
    renderPanel();
    await screen.findByRole('heading', { name: thread.title });
    expect(await screen.findByText(/saved without the exact original request/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry last message' })).not.toBeInTheDocument();
    expect(defined(loadChatWorkspace().threads[0]).messages).toEqual(thread.messages);
    expect(mocked.chatStream).not.toHaveBeenCalled();
  });

  it('keeps the retry of each conversation with that conversation across switches', async () => {
    const interrupted = interruptedThread('switch-a', 1, snapshot);
    const complete = { ...createChatThread(2, 'switch-b'), title: 'Complete conversation', messages: [
      { role: 'user' as const, content: 'Other question' }, { role: 'assistant' as const, content: 'Other answer', finishReason: 'stop' },
    ] };
    saveChatWorkspace({ activeThreadId: complete.id, threads: [complete, interrupted] });
    renderPanel();
    await screen.findByRole('heading', { name: complete.title });
    expect(screen.queryByRole('button', { name: 'Retry last message' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
    fireEvent.click(screen.getByRole('button', { name: interrupted.title }));
    await screen.findByRole('heading', { name: interrupted.title });
    respondWithText('Answer for the interrupted conversation');
    fireEvent.click(await screen.findByRole('button', { name: 'Retry last message' }));
    await screen.findByText('Answer for the interrupted conversation');
    expect(defined(mocked.chatStream.mock.calls[0])[3]).toEqual(savedRequest);

    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
    fireEvent.click(screen.getByRole('button', { name: complete.title }));
    await screen.findByRole('heading', { name: complete.title });
    await waitFor(() => expect(loadChatWorkspace().threads.find(thread => thread.id === complete.id)?.messages).toEqual(complete.messages));
    expect(screen.queryByRole('button', { name: 'Retry last message' })).not.toBeInTheDocument();
  });

  it('offers Retry after Stop cancels an approved MCP tool call', async () => {
    mocked.mcpListServers.mockResolvedValue([{ id: 'srv1', name: 'Test Server', command: 'node', args: [], enabled: true }]);
    mocked.mcpListTools.mockResolvedValue([{ name: 'test_tool', description: 'A test tool.', input_schema: { type: 'object', properties: {} } }]);
    let cancelCall!: (error: Error) => void;
    mocked.mcpCallTool.mockImplementation(() => new Promise((_resolve, reject) => { cancelCall = reject; }));
    mocked.mcpCancelToolCall.mockImplementation(async () => cancelCall(new IpcError('cancelled', 'MCP tool call cancelled')));
    renderPanel();
    const composer = await screen.findByLabelText('Chat message');
    fireEvent.change(composer, { target: { value: '/mcp' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await screen.findByRole('option', { name: 'Test Server · test_tool' });
    fireEvent.keyDown(composer, { key: 'Escape' });
    mocked.chatStream.mockImplementationOnce(async (_url: string, _key: string, _model: string, _messages: unknown, _sampling: unknown, onDelta: (delta: { tool_calls?: Array<{ index: number; id?: string; name?: string; arguments?: string }>; finish_reason?: string }) => void) => {
      onDelta({ tool_calls: [{ index: 0, id: 'call-1', name: 'srv1__test_tool', arguments: '{}' }], finish_reason: 'tool_calls' });
      return '';
    });
    await sendMessage('Use the synthetic tool.');
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledOnce());
    fireEvent.click(await screen.findByRole('button', { name: 'Approve once' }));
    await waitFor(() => expect(mocked.mcpCallTool).toHaveBeenCalledOnce());
    // Waiting for the native approval is not a recoverable turn yet.
    expect(screen.queryByRole('button', { name: 'Retry last message' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Stop generation' }));
    const retry = await screen.findByRole('button', { name: 'Retry last message' });
    await waitFor(() => expect(retry).toBeEnabled());
    expect(mocked.mcpCancelToolCall).toHaveBeenCalledOnce();

    respondWithText('Answer after retrying');
    fireEvent.click(retry);
    await screen.findByText('Answer after retrying');
    expect(defined(mocked.chatStream.mock.calls[1])[3]).toEqual(defined(mocked.chatStream.mock.calls[0])[3]);
    expect(mocked.mcpCallTool).toHaveBeenCalledOnce();
  });
});

describe('ChatPanel recovery of replies without output and non-chat sessions', () => {
  const savedRequest: api.ChatMessage[] = [{ role: 'user', content: 'Saved synthetic question' }];
  const snapshot: ChatRetrySnapshot = { version: 1, text: 'Saved synthetic question', images: [], documents: [], history: savedRequest };
  const savedThread = (reply: Record<string, unknown>) => ({
    ...createChatThread(1, 'without-output'), title: 'Reply without output',
    messages: [{ role: 'user' as const, content: 'Saved synthetic question' }, { role: 'assistant' as const, content: '', ...reply }],
  });
  const sessionStore = (tasks: string[]) => {
    const panelStore = createTestStore({ ...cfg, active_provider: 'llama.cpp' });
    panelStore.status = { ...store.status, engine: { provider: 'llama.cpp', runtime_id: 'synthetic', upstream_model: 'synthetic-model',
      modalities: { text: true, image: false, audio: tasks.includes('transcription'), video: false }, tasks, request_fields: {}, chat_supported: false } };
    return panelStore;
  };

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocked.chatStream.mockReset();
    vi.mocked(useModelSettings).mockReturnValue(null);
    mocked.sessionList.mockResolvedValue([]);
  });

  it('says a reply stopped before any output instead of claiming a preserved partial response, and offers Retry', async () => {
    const thread = savedThread({ reasoning: '', interrupted: true, model: cfg.active_model, retry: snapshot });
    saveChatWorkspace({ activeThreadId: thread.id, threads: [thread] });
    renderPanel();
    await screen.findByRole('heading', { name: thread.title });
    const log = within(screen.getByRole('log', { name: 'Conversation' }));
    expect(log.getByText('Generation stopped before any output.')).toBeInTheDocument();
    expect(screen.queryByText(/partial response preserved/)).not.toBeInTheDocument();
    expect(document.querySelector('.chat-composer-status')).toHaveTextContent('Generation stopped before any output.');
    respondWithText('Answer after the empty stop');
    fireEvent.click(await screen.findByRole('button', { name: 'Retry last message' }));
    await screen.findByText('Answer after the empty stop');
    expect(defined(mocked.chatStream.mock.calls[0])[3]).toEqual(savedRequest);
  });

  it('restores a stopped MCP round reported without a tool_calls finish reason as incomplete, and never retries it without the tools an earlier version did not save', async () => {
    const thread = savedThread({ model: cfg.active_model, toolRound: 'cancelled', retry: snapshot });
    saveChatWorkspace({ activeThreadId: thread.id, threads: [thread] });
    renderPanel();
    await screen.findByRole('heading', { name: thread.title });
    expect(screen.getByText('The MCP tool call was stopped; its result was not used.')).toBeInTheDocument();
    expect(document.querySelector('.chat-composer-status')).toHaveTextContent('MCP response incomplete');
    expect(await screen.findByText(/this reply depends on MCP tools, but an earlier version saved it without recording which ones/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry last message' })).not.toBeInTheDocument();
    expect(mocked.chatStream).not.toHaveBeenCalled();
    expect(mocked.mcpCallTool).not.toHaveBeenCalled();
    expect(defined(defined(loadChatWorkspace().threads[0]).messages[1])).toMatchObject({ toolRound: 'cancelled' });
    expect(defined(defined(loadChatWorkspace().threads[0]).messages[1]).finishReason).toBeUndefined();
  });

  it.each([
    [['embed'], 'This session provides embeddings only, not chat or text generation.'],
    [['transcription'], 'This session provides speech transcription only, not chat or text generation.'],
  ] as const)('explains a %j session by its tasks instead of a missing chat template', async (tasks, explanation) => {
    const thread = savedThread({ reasoning: '', interrupted: true, model: cfg.active_model, retry: snapshot });
    saveChatWorkspace({ activeThreadId: thread.id, threads: [thread] });
    renderPanel(sessionStore([...tasks]));
    await screen.findByRole('heading', { name: thread.title });
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), { target: { value: 'hello' } });
    expect(screen.getByText(new RegExp(explanation.replace(/[.]/g, '\\.')))).toBeInTheDocument();
    expect(screen.queryByText(/no chat template/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Text completions remain available/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    // Retry cannot reach a session that does not generate.
    expect(screen.getByRole('button', { name: 'Retry last message' })).toBeDisabled();
    expect(mocked.chatStream).not.toHaveBeenCalled();
  });

  it('keeps the missing-template advice for a generation session without a chat template', async () => {
    renderPanel(sessionStore(['generate', 'embed']));
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), { target: { value: 'hello' } });
    expect(screen.getByText(/This model has no chat template/)).toBeInTheDocument();
    expect(screen.queryByText(/not chat or text generation/)).not.toBeInTheDocument();
  });
});

describe('saved names for running chat targets', () => {
  const definition = (id: string, name: string): api.SessionDefinition => ({
    id, name, enabled: true, models: { primary_model: `models/${id}.gguf`, mmproj: '', draft_model: '' },
    gpu: { gpu_ids: [], main_gpu: null, split_mode: 'none', tensor_split: [], draft_gpu_id: null },
  });
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    vi.mocked(useModelSettings).mockReturnValue(null);
    mocked.sessionList.mockResolvedValue([]);
    mocked.chatStream.mockReset();
    mocked.mcpListServers.mockResolvedValue([]);
    mocked.mcpListTools.mockResolvedValue([]);
    mocked.serverActivity.mockResolvedValue(undefined);
    mocked.embedText.mockImplementation(async (_url: string, _key: string, _model: string, input: string[]) => input.map(() => [1, 0]));
    for (const task of getTaskSnapshot()) removeTask(task.id);
  });

  it.each(['preparation', 'readiness'] as const)('cancels a named session during %s without reporting a request failure', async stage => {
    const saved = definition('work', 'My answer engine');
    const target = createTestStore({ ...cfg, sessions: [saved] });
    let completePreparation!: () => void;
    let rejectStart!: (cause: Error) => void;
    if (stage === 'preparation') {
      const update = target.updateConfig;
      target.updateConfig = vi.fn<typeof update>(async patch => {
        const result = await update(patch);
        await new Promise<void>(resolve => { completePreparation = resolve; });
        return result;
      });
    } else {
      mocked.sessionStart.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectStart = reject; }));
    }
    renderPanel(target);
    fireEvent.click(await screen.findByLabelText('Loaded sessions'));
    const workOption = await screen.findByRole('option', { name: 'work.gguf' });
    expect(workOption).toHaveAccessibleDescription('My answer engine · — · Stopped');
    fireEvent.click(workOption);
    fireEvent.click(screen.getByRole('button', { name: 'Load model' }));
    await waitFor(() => expect(stage === 'preparation' ? completePreparation : rejectStart).toBeTypeOf('function'));
    expect(getTaskSnapshot().find(task => task.id === 'session-load-work')?.state).toBe('running');
    expect(screen.getByLabelText('Loaded sessions')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(mocked.sessionStop).toHaveBeenCalledWith('work'));
    await act(async () => {
      if (stage === 'preparation') completePreparation();
      else rejectStart(new IpcError('cancelled', 'Synthetic operation superseded'));
    });
    await waitFor(() => expect(getTaskSnapshot().find(task => task.id === 'session-load-work')?.state).toBe('cancelled'));
    expect(screen.getByText('Cancelled')).toBeInTheDocument();
    expect(screen.queryByText('Request failed')).not.toBeInTheDocument();
    expect(screen.queryByText('Synthetic operation superseded')).not.toBeInTheDocument();
    expect(target.start).not.toHaveBeenCalled();
    if (stage === 'preparation') expect(mocked.sessionStart).not.toHaveBeenCalled();
  });

  it('stops a late successful named-session launch after Cancel instead of leaving it running', async () => {
    const saved = definition('work', 'My answer engine');
    const target = createTestStore({ ...cfg, sessions: [saved] });
    let complete!: (status: api.SessionStatus) => void;
    mocked.sessionStart.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    renderPanel(target);
    fireEvent.click(await screen.findByLabelText('Loaded sessions'));
    const workOption = await screen.findByRole('option', { name: 'work.gguf' });
    expect(workOption).toHaveAccessibleDescription('My answer engine · — · Stopped');
    fireEvent.click(workOption);
    fireEvent.click(screen.getByRole('button', { name: 'Load model' }));
    await waitFor(() => expect(complete).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(mocked.sessionStop).toHaveBeenCalledTimes(1));
    await act(async () => { complete({ id: 'work', name: saved.name, state: 'running' }); });
    await waitFor(() => expect(getTaskSnapshot().find(task => task.id === 'session-load-work')?.state).toBe('cancelled'));
    expect(mocked.sessionStop).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Request failed')).not.toBeInTheDocument();
  });

  it('routes an answer through the running session chosen by its saved name', async () => {
    const saved = definition('work', 'My answer engine');
    mocked.sessionList.mockResolvedValue([{ id: 'work', name: 'runtime-generated-name', state: 'running', port: 8091,
      model: saved.models.primary_model, url: 'http://127.0.0.1:8091', api_key: 'synthetic-answer-key' }]);
    renderPanel(createTestStore({ ...cfg, sessions: [saved] }));
    fireEvent.click(screen.getByText('Conversation settings'));
    const picker = await screen.findByLabelText('Loaded sessions');
    fireEvent.click(picker);
    const workOption = await screen.findByRole('option', { name: 'work.gguf' });
    expect(workOption).toHaveAccessibleDescription('My answer engine · 8091 · Running');
    fireEvent.click(workOption);
    respondWithText('Named engine answer');
    await sendMessage('Use my selected engine');
    await screen.findByText('Named engine answer', { exact: true });
    expect(mocked.chatStream.mock.calls.at(-1)?.slice(0, 3)).toEqual(['http://127.0.0.1:8091', 'synthetic-answer-key', saved.models.primary_model]);
  });

  it('uses the embedding endpoint selected by its saved session name', async () => {
    const saved = definition('documents', 'My document index');
    mocked.sessionList.mockResolvedValue([{ id: saved.id, name: 'runtime-embedding-file', state: 'running', port: 8092,
      model: saved.models.primary_model, url: 'http://127.0.0.1:8092', api_key: 'synthetic-embedding-key',
      engine: { provider: 'custom.documents', runtime_id: 'synthetic-build', upstream_model: 'native-embedding-model',
        modalities: { text: true, image: false, audio: false, video: false }, tasks: ['embed'], request_fields: {},
        embedding_model: 'native-embedding-model', embedding_namespace: 'synthetic/d80' } }]);
    renderPanel({ ...createTestStore({ ...cfg, sessions: [saved] }), status: { ...store.status } });
    fireEvent.click(screen.getByText('Conversation settings'));
    const picker = await screen.findByLabelText('Document search embedding model');
    fireEvent.click(picker);
    const docOption = await screen.findByRole('option', { name: 'My document index' });
    expect(docOption).toHaveAccessibleDescription('native-embedding-model · documents');
    fireEvent.click(docOption);
    await attachDocument('routing-notes.txt', SMALL_DOCUMENT);
    respondWithText('Document answer');
    await sendMessage('Search my notes');
    await screen.findByText('Document answer', { exact: true });
    expect(mocked.embedText.mock.calls.at(-1)?.slice(0, 3)).toEqual(['http://127.0.0.1:8092', 'synthetic-embedding-key', 'native-embedding-model']);
  });

  it('distinguishes an unavailable selected embedding session from keyword search after a session refresh', async () => {
    const saved = [definition('documents-α', 'My document index'), definition('documents-β', 'Other index')];
    const candidates: api.SessionStatus[] = saved.map(item => ({ id: item.id, name: item.name, state: 'running',
      model: item.models.primary_model, url: 'http://127.0.0.1:8092',
      engine: { provider: 'custom.documents', runtime_id: 'synthetic-build', upstream_model: 'encoder',
        modalities: { text: true, image: false, audio: false, video: false }, tasks: ['embed'], request_fields: {}, embedding_model: 'encoder' } }));
    mocked.sessionList.mockResolvedValue(candidates);
    renderPanel({ ...createTestStore({ ...cfg, sessions: saved }), status: { ...store.status } });
    fireEvent.click(screen.getByText('Conversation settings'));
    const picker = await screen.findByLabelText('Document search embedding model');
    fireEvent.click(picker);
    const alphaOption = await screen.findByRole('option', { name: 'My document index' });
    expect(alphaOption).toHaveAccessibleDescription('encoder · documents-α');
    fireEvent.click(alphaOption);

    mocked.sessionList.mockResolvedValue([candidates[1]]);
    await act(async () => { window.dispatchEvent(new Event(SESSION_STATUS_CHANGED_EVENT)); });
    await waitFor(() => expect(picker).toHaveTextContent('Unavailable session'));
    fireEvent.click(picker);
    const unavailableOption = screen.getByRole('option', { name: 'Unavailable session' });
    expect(unavailableOption).toHaveAttribute('aria-selected', 'true');
    expect(unavailableOption).toHaveAccessibleDescription('documents-α');
    expect(screen.getAllByRole('option', { name: 'Keyword search' })).toHaveLength(1);
    expect(mocked.embedText).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('option', { name: 'Keyword search' }));
    expect(picker).toHaveTextContent('Keyword search');
  });

  it('identifies a transcription target by the saved name while retaining its native model label', async () => {
    const saved = definition('speech', 'My local speech engine');
    mocked.sessionList.mockResolvedValue([{ id: saved.id, name: 'runtime-speech-file', state: 'running', port: 8093,
      model: 'native-speech-model', url: 'http://127.0.0.1:8093', api_key: 'synthetic-speech-key',
      engine: { provider: 'custom.speech', runtime_id: 'synthetic-build', upstream_model: 'native-speech-model',
        modalities: { text: false, image: false, audio: false, video: false }, tasks: ['transcription'], request_fields: {} } }]);
    renderPanel(createTestStore({ ...cfg, sessions: [saved] }));
    fireEvent.click(screen.getByText("How to send audio and video"));
    const picker = await screen.findByLabelText("Session for converting audio to text");
    fireEvent.click(picker);
    const speechOption = await screen.findByRole('option', { name: 'My local speech engine' });
    expect(speechOption).toHaveAccessibleDescription('native-speech-model');
    fireEvent.click(speechOption);
    expect(picker).toHaveTextContent('My local speech engine');
    expect(mocked.chatStream).not.toHaveBeenCalled();
    expect(mocked.sessionStart).not.toHaveBeenCalled();
  });

  it.each([
    ['openai/whisper-large-v3', 'openai/whisper-large-v3'],
    ['acme/voice.gguf', 'acme/voice.gguf'],
    ['acme/voice.bin', 'acme/voice.bin'],
    ['https://example.invalid/models/voice.bin', 'https://example.invalid/models/voice.bin'],
    ['voice-00001-of-00004.gguf', 'voice.gguf'],
    ['acme/voice-00001-of-00004.gguf', 'acme/voice.gguf'],
    ['acme/voice-00005-of-00004.gguf', 'acme/voice-00005-of-00004.gguf'],
    ['acme/voice-00001-of-00004.bin', 'acme/voice-00001-of-00004.bin'],
  ])(
    'groups transcription shards and shortens only explicit paths for %s', async (modelId, modelLabel) => {
    const localSaved = definition('speech-local', 'My local speech engine');
    const orgSaved = definition('speech-org', 'Cloud speech engine');
    mocked.sessionList.mockResolvedValue([
      {
        id: localSaved.id,
        name: 'runtime-speech-file',
        state: 'running',
        port: 8093,
        model: 'C:/models/whisper-large-v3-00001-of-00004.gguf',
        url: 'http://127.0.0.1:8093',
        api_key: 'synthetic-speech-key',
        engine: {
          provider: 'custom.speech',
          runtime_id: 'synthetic-build',
          upstream_model: 'C:/models/whisper-large-v3-00001-of-00004.gguf',
          modalities: { text: false, image: false, audio: false, video: false },
          tasks: ['transcription'],
          request_fields: {},
        },
      },
      {
        id: orgSaved.id,
        name: 'runtime-speech-org',
        state: 'running',
        port: 8094,
        model: modelId,
        url: 'http://127.0.0.1:8094',
        api_key: 'synthetic-speech-key-2',
        engine: {
          provider: 'custom.speech',
          runtime_id: 'synthetic-build',
          upstream_model: modelId,
          modalities: { text: false, image: false, audio: false, video: false },
          tasks: ['transcription'],
          request_fields: {},
        },
      },
    ]);
    renderPanel(createTestStore({ ...cfg, sessions: [localSaved, orgSaved] }));
    fireEvent.click(screen.getByText("How to send audio and video"));
    const picker = await screen.findByLabelText("Session for converting audio to text");
    fireEvent.click(picker);
    const fileOption = await screen.findByRole('option', { name: 'My local speech engine' });
    expect(fileOption).toHaveAccessibleDescription(/whisper-large-v3\.gguf/);
    expect(fileOption).toHaveAttribute('title', String.raw`C:\models\whisper-large-v3-00001-of-00004.gguf`);
    const orgOption = await screen.findByRole('option', { name: 'Cloud speech engine' });
    expect(orgOption).toBeInTheDocument();
    expect(orgOption).toHaveTextContent(modelLabel);
    fireEvent.click(fileOption);
    expect(picker).toHaveTextContent('My local speech engine');
    expect(picker).toHaveAttribute('title', String.raw`C:\models\whisper-large-v3-00001-of-00004.gguf`);
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole('option', { name: 'Cloud speech engine' }));
    expect(picker).toHaveTextContent('Cloud speech engine');
    expect(picker).not.toHaveAttribute('title');
    expect(mocked.sessionStart).not.toHaveBeenCalled();
    expect(mocked.chatStream).not.toHaveBeenCalled();
  });

  it('localizes the loaded MCP tool count badge in Korean', async () => {
    mocked.mcpListServers.mockResolvedValue([{ id: 'srv1', name: 'Test Server', command: 'node', args: [], enabled: true }]);
    mocked.mcpListTools.mockResolvedValue([{ name: 'test_tool', description: 'A test tool.', input_schema: { type: 'object', properties: {} } }]);
    render(createElement(I18nProvider, { initialLocale: 'ko', children: createElement(ChatPanel, { store }) }));
    const composer = await screen.findByLabelText('채팅 메시지');
    fireEvent.change(composer, { target: { value: '/mcp' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    const option = await screen.findByRole('option', { name: 'Test Server · test_tool' });
    expect(option).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText("도구 1개")).toBeInTheDocument();
    expect(screen.queryByText(/1 tools/)).not.toBeInTheDocument();
  });

  it.each(['missing', 'blank'] as const)('retains the runtime name when the saved name is %s', async kind => {
    mocked.sessionList.mockResolvedValue([{ id: 'work', name: 'Runtime fallback', state: 'running', port: 8091,
      model: 'models/work.gguf', url: 'http://127.0.0.1:8091', api_key: 'synthetic-answer-key' }]);
    renderPanel(createTestStore({ ...cfg, sessions: kind === 'missing' ? [] : [definition('work', '   ')] }));
    fireEvent.click(screen.getByText('Conversation settings'));
    fireEvent.click(await screen.findByLabelText('Loaded sessions'));
    const option = await screen.findByRole('option', { name: 'work.gguf' });
    expect(option).toHaveAccessibleDescription('Runtime fallback · 8091 · Running');
  });

  it('lists only currently loaded models with model names, disambiguates duplicates, and hides stopped saved sessions', async () => {
    const idleSaved = definition('idle', 'Idle saved session');
    const workSaved = definition('work', 'Second model');
    mocked.sessionList.mockResolvedValue([
      { id: 'work', name: 'Second model', state: 'running', port: 8091, model: 'models/qwen-work.gguf', url: 'http://127.0.0.1:8091', api_key: 'work-key' },
    ]);
    const panelStore = {
      ...createTestStore({ ...cfg, active_model: 'C:/models/qwen-main.gguf', sessions: [workSaved, idleSaved] }),
      status: { state: 'running' as const, url: 'http://127.0.0.1:8080', api_key: 'default-key', model: 'C:/models/qwen-main.gguf', port: 8080 },
    };
    renderPanel(panelStore);
    const picker = await screen.findByLabelText('Loaded sessions');
    await waitFor(() => expect(picker).toHaveTextContent('qwen-main.gguf'));
    fireEvent.click(picker);

    expect(screen.getByRole('option', { name: 'qwen-main.gguf' })).toHaveAccessibleDescription('Default server · 8080 · Running');
    const workOption = await screen.findByRole('option', { name: 'qwen-work.gguf' });
    expect(workOption).toHaveAccessibleDescription('Second model · 8091 · Running');
    expect(screen.queryByRole('option', { name: 'idle.gguf' })).not.toBeInTheDocument();

    fireEvent.click(workOption);
    expect(picker).toHaveTextContent('qwen-work.gguf');
    respondWithText('Answer from work model');
    await sendMessage('Hi work model');
    await screen.findByText('Answer from work model', { exact: true });
    expect(mocked.chatStream.mock.calls.at(-1)?.slice(0, 3)).toEqual(['http://127.0.0.1:8091', 'work-key', 'models/qwen-work.gguf']);
  });

  it('disambiguates loaded sessions running identically named models', async () => {
    const workSaved = definition('work', 'Secondary slot');
    mocked.sessionList.mockResolvedValue([
      { id: 'work', name: 'Secondary slot', state: 'running', port: 8091, model: 'D:/alt/shared.gguf', url: 'http://127.0.0.1:8091', api_key: 'work-key' },
    ]);
    const panelStore = {
      ...createTestStore({ ...cfg, active_model: 'C:/models/shared.gguf', sessions: [workSaved] }),
      status: { state: 'running' as const, url: 'http://127.0.0.1:8080', api_key: 'default-key', model: 'C:/models/shared.gguf', port: 8080 },
    };
    renderPanel(panelStore);
    const picker = await screen.findByLabelText('Loaded sessions');
    fireEvent.click(picker);
    expect(await screen.findByRole('option', { name: 'shared.gguf (Default server)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'shared.gguf (Secondary slot)' })).toBeInTheDocument();
  });

  it('auto-selects a running loaded model when default is stopped and switches to remaining loaded model on unload', async () => {
    const secondSaved = definition('second', 'Second model');
    mocked.sessionList.mockResolvedValue([
      { id: 'work', name: 'First loaded', state: 'running', port: 8091, model: 'models/first.gguf', url: 'http://127.0.0.1:8091', api_key: 'first-key' },
      { id: 'second', name: 'Second model', state: 'running', port: 8092, model: 'models/second.gguf', url: 'http://127.0.0.1:8092', api_key: 'second-key' },
    ]);
    const panelStore = createTestStore({ ...cfg, active_model: 'C:/models/example.gguf', sessions: [secondSaved] });
    renderPanel(panelStore);

    const picker = await screen.findByLabelText('Loaded sessions');
    await waitFor(() => expect(picker).toHaveTextContent('first.gguf'));
    expect(screen.queryByRole('button', { name: 'Model & settings' })).not.toBeInTheDocument();

    fireEvent.click(picker);
    expect(screen.queryByRole('option', { name: 'Default server' })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'first.gguf' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'second.gguf' })).toBeInTheDocument();
    fireEvent.click(picker);

    respondWithText('Direct answer');
    await sendMessage('Hello loaded');
    await screen.findByText('Direct answer', { exact: true });
    expect(mocked.chatStream.mock.calls.at(-1)?.slice(0, 3)).toEqual(['http://127.0.0.1:8091', 'first-key', 'models/first.gguf']);

    // Unload `work` while `second` remains loaded: Chat should automatically fall back to `second`.
    mocked.sessionList.mockResolvedValue([
      { id: 'second', name: 'Second model', state: 'running', port: 8092, model: 'models/second.gguf', url: 'http://127.0.0.1:8092', api_key: 'second-key' },
    ]);
    act(() => { window.dispatchEvent(new Event(SESSION_STATUS_CHANGED_EVENT)); });
    await waitFor(() => expect(picker).toHaveTextContent('second.gguf'));
  });
});
describe("ChatPanel conversation log sizing", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    vi.mocked(useModelSettings).mockReturnValue(null);
    mocked.sessionList.mockResolvedValue([]);
  });

  it("keeps an empty conversation's guidance at the top when the window shrinks, and the latest reply in view once there is one", async () => {
    // A native 360x520 window left the empty conversation log about 98px tall
    // and pinned to the bottom of its guidance. jsdom has no layout, so the
    // log reports that geometry and the resize is delivered by hand.
    const resized: Array<{ target: Element; callback: ResizeObserverCallback }> = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) { resized.push({ target, callback: this.callback }); }
      unobserve() {}
      disconnect() {}
    });
    try {
      renderPanel();
      const log = screen.getByRole("log", { name: "Conversation" });
      Object.defineProperty(log, "scrollHeight", { configurable: true, value: 281 });
      Object.defineProperty(log, "clientHeight", { configurable: true, value: 98 });
      log.scrollTo = ((options: ScrollToOptions) => { log.scrollTop = options.top ?? log.scrollTop; }) as typeof log.scrollTo;
      const resize = () => act(() => { for (const entry of resized.filter(item => item.target === log)) entry.callback([], {} as ResizeObserver); });
      expect(screen.getByText("Start a new conversation")).toBeVisible();
      resize();
      expect(log.scrollTop).toBe(0);

      respondWithText("Latest synthetic reply");
      await sendMessage("Hello");
      await screen.findByText("Latest synthetic reply", { exact: true });
      Object.defineProperty(log, "scrollHeight", { configurable: true, value: 640 });
      resize();
      expect(log.scrollTop).toBe(640);
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps following when a jump lands short of content that grows later, and stops on a small move up", async () => {
    // Completed messages use content-visibility, so a jump to the bottom can
    // land before the messages it brings into view reach their real height.
    const resized: Array<{ target: Element; callback: ResizeObserverCallback }> = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) { resized.push({ target, callback: this.callback }); }
      unobserve() {}
      disconnect() {}
    });
    try {
      renderPanel();
      const log = screen.getByRole("log", { name: "Conversation" });
      const content = log.firstElementChild!;
      let height = 900;
      Object.defineProperty(log, "scrollHeight", { configurable: true, get: () => height });
      Object.defineProperty(log, "clientHeight", { configurable: true, value: 300 });
      log.scrollTo = ((options: ScrollToOptions) => { log.scrollTop = Math.min(options.top ?? log.scrollTop, height - 300); }) as typeof log.scrollTo;
      const resize = (target: Element) => act(() => { for (const entry of resized.filter(item => item.target === target)) entry.callback([], {} as ResizeObserver); });
      const contentResized = () => resize(content);
      resize(log);
      respondWithText("Synthetic reply");
      await sendMessage("Hello");
      await screen.findByText("Synthetic reply", { exact: true });
      await waitFor(() => expect(log.scrollTop).toBe(600));

      log.scrollTop = 0;
      fireEvent.scroll(log);
      fireEvent.click(await screen.findByRole("button", { name: "Jump to latest" }));
      expect(log.scrollTop).toBe(600);
      height = 1500;
      fireEvent.scroll(log);
      expect(screen.queryByRole("button", { name: "Jump to latest" })).not.toBeInTheDocument();
      contentResized();
      expect(log.scrollTop).toBe(1200);

      log.scrollTop = 1150;
      fireEvent.scroll(log);
      expect(await screen.findByRole("button", { name: "Jump to latest" })).toBeVisible();
      height = 1800;
      contentResized();
      expect(log.scrollTop).toBe(1150);

      // A wheel step up wins over a pin that lands before its scroll event.
      fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }));
      expect(log.scrollTop).toBe(1500);
      fireEvent.wheel(log, { deltaY: -40 });
      height = 2000;
      contentResized();
      expect(log.scrollTop).toBe(1500);
      expect(await screen.findByRole("button", { name: "Jump to latest" })).toBeVisible();
    } finally { vi.unstubAllGlobals(); }
  });

  it("returns a reader who scrolled into history to the latest message when they send a prompt", async () => {
    renderPanel();
    const log = screen.getByRole("log", { name: "Conversation" });
    Object.defineProperty(log, "scrollHeight", { configurable: true, value: 900 });
    Object.defineProperty(log, "clientHeight", { configurable: true, value: 300 });
    log.scrollTo = ((options: ScrollToOptions) => { log.scrollTop = options.top ?? log.scrollTop; }) as typeof log.scrollTo;
    respondWithText("First synthetic reply");
    await sendMessage("Hello");
    await screen.findByText("First synthetic reply", { exact: true });

    log.scrollTop = 0;
    fireEvent.scroll(log);
    expect(log.scrollTop).toBe(0);

    respondWithText("Second synthetic reply");
    await sendMessage("Next question");
    expect(log.scrollTop).toBe(900);
    await screen.findByText("Second synthetic reply", { exact: true });
    expect(log.scrollTop).toBe(900);
  });
});

describe('ChatPanel message times', () => {
  // Local wall-clock times on one day, so the labels hold in any time zone.
  const SENT = new Date(2026, 11, 6, 9, 15).getTime();
  const FINISHED = new Date(2026, 11, 6, 9, 47).getTime();
  let clock = SENT;

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocked.chatStream.mockReset();
    vi.mocked(useModelSettings).mockReturnValue(null);
    mocked.sessionList.mockResolvedValue([]);
    clock = SENT;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
  });

  afterEach(() => vi.mocked(Date.now).mockRestore());

  const log = () => within(screen.getByRole('log', { name: 'Conversation' }));
  const savedMessages = () => defined(loadChatWorkspace().threads[0]).messages;

  it('stamps the question when sent and the reply only once it finishes', async () => {
    let finish!: () => void;
    mocked.chatStream.mockImplementationOnce(async (_url: string, _key: string, _model: string, _messages: unknown, _sampling: unknown, onDelta: (delta: { content?: string }) => void) => {
      onDelta({ content: 'Streaming answer' });
      await new Promise<void>((resolve) => { finish = resolve; });
      return 'Streaming answer';
    });
    renderPanel();
    await sendMessage('Question');
    await waitFor(() => expect(log().getByText('Streaming answer')).toBeInTheDocument());
    // While the reply streams, only the question carries a time.
    expect(log().getAllByText('9:15 AM')).toHaveLength(1);
    expect(log().queryByText('9:47 AM')).not.toBeInTheDocument();

    clock = FINISHED;
    await act(async () => { finish(); });

    await waitFor(() => expect(log().getByText('9:47 AM').closest('.chat-message-model')).not.toBeNull());
    await waitFor(() => expect(savedMessages().map(message => [message.role, message.createdAt]))
      .toEqual([['user', SENT], ['assistant', FINISHED]]));
  });

  it('stamps a stopped reply with the time it was stopped', async () => {
    mocked.chatStream.mockImplementationOnce((_url: string, _key: string, _model: string, _messages: unknown, _sampling: unknown, onDelta: (delta: { content?: string }) => void, signal?: AbortSignal) => {
      onDelta({ content: 'Partial answer' });
      return new Promise<string>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')));
      });
    });
    renderPanel();
    await sendMessage('Question');
    await waitFor(() => expect(log().getByText('Partial answer')).toBeInTheDocument());

    clock = FINISHED;
    fireEvent.click(screen.getByRole('button', { name: 'Stop generation' }));

    await waitFor(() => expect(savedMessages().map(message => [message.role, message.createdAt, message.interrupted]))
      .toEqual([['user', SENT, undefined], ['assistant', FINISHED, true]]));
    expect(log().getByText('9:47 AM').closest('.chat-message-model')).not.toBeNull();
  });
});

describe("ChatPanel per-conversation session memory", () => {
  const twoNamedSessions: api.SessionStatus[] = [
    { id: "work", name: "Work", state: "running", port: 8091, url: "http://127.0.0.1:8091", api_key: "work-key", model: "models/work.gguf" },
    { id: "vision", name: "Vision", state: "running", port: 8092, url: "http://127.0.0.1:8092", api_key: "vision-key", model: "models/vision.gguf" },
  ];

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocked.chatStream.mockReset();
    mocked.serverActivity.mockResolvedValue(undefined);
    vi.mocked(useModelSettings).mockReturnValue(null);
    mocked.sessionList.mockResolvedValue(twoNamedSessions);
  });

  it("remembers and persists each conversation's selected session independently across thread switches and reloads", async () => {
    const view = renderPanel();
    const picker = () => screen.getByLabelText("Loaded sessions");
    fireEvent.click(await screen.findByLabelText("Loaded sessions"));
    fireEvent.click(await screen.findByRole("option", { name: "work.gguf" }));
    expect(picker()).toHaveTextContent("work.gguf");

    respondWithText("Work answer");
    await sendMessage("First thread question");
    await screen.findByText("Work answer", { exact: true });
    expect(mocked.chatStream.mock.calls.at(-1)?.slice(0, 3)).toEqual(["http://127.0.0.1:8091", "work-key", "models/work.gguf"]);

    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "New chat without a folder" }));
    fireEvent.click(picker());
    fireEvent.click(screen.getByRole("option", { name: "vision.gguf" }));
    expect(picker()).toHaveTextContent("vision.gguf");

    respondWithText("Vision answer");
    await sendMessage("Second thread question");
    await screen.findByText("Vision answer", { exact: true });
    expect(mocked.chatStream.mock.calls.at(-1)?.slice(0, 3)).toEqual(["http://127.0.0.1:8092", "vision-key", "models/vision.gguf"]);

    // Switching back to the first thread restores `work.gguf` and leaves the second thread with `vision.gguf`.
    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "First thread question" }));
    await waitFor(() => expect(picker()).toHaveTextContent("work.gguf"));

    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "Second thread question" }));
    await waitFor(() => expect(picker()).toHaveTextContent("vision.gguf"));

    await waitFor(() => {
      const threads = loadChatWorkspace().threads;
      expect(threads.find(thread => thread.title.includes("First thread question"))?.sessionId).toBe("work");
      expect(threads.find(thread => thread.title.includes("Second thread question"))?.sessionId).toBe("vision");
    });

    view.unmount();
    renderPanel();
    await waitFor(() => expect(screen.getByLabelText("Loaded sessions")).toHaveTextContent("vision.gguf"));
  });

  it("falls back to a running chat session when the remembered session is stopped without erasing saved preference", async () => {
    const saved = {
      ...createChatThread(1, "remembered-work", "Saved work thread"),
      sessionId: "work",
      messages: [{ role: "user" as const, content: "Earlier prompt" }, { role: "assistant" as const, content: "Earlier reply" }],
    };
    saveChatWorkspace({ activeThreadId: saved.id, threads: [saved] });
    mocked.sessionList.mockResolvedValue([
      { id: "work", name: "Work", state: "stopped", port: 8091, model: "models/work.gguf" },
    ]);

    renderPanel();
    await waitFor(() => expect(screen.getByLabelText("Loaded sessions")).toHaveTextContent("example.gguf"));
    expect(defined(loadChatWorkspace().threads.find(thread => thread.id === saved.id)).sessionId).toBe("work");
  });

  it("streams each conversation on its own session at the same time", async () => {
    const threadA = { ...createChatThread(1, "thread-a", "Streaming thread"), sessionId: "work", updatedAt: 2 };
    const threadB = { ...createChatThread(2, "thread-b", "Vision thread"), sessionId: "vision", updatedAt: 1 };
    saveChatWorkspace({ activeThreadId: threadA.id, threads: [threadA, threadB] });

    let finishStream!: (text: string) => void;
    mocked.chatStream.mockImplementationOnce(() => new Promise<string>((resolve) => { finishStream = resolve; }));

    renderPanel();
    await waitFor(() => expect(screen.getByLabelText("Loaded sessions")).toHaveTextContent("work.gguf"));

    await sendMessage("Long streaming request");
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledOnce());
    expect(mocked.chatStream.mock.calls[0]?.slice(0, 3)).toEqual(["http://127.0.0.1:8091", "work-key", "models/work.gguf"]);
    expect(sessionHasActivity("work")).toBe(true);

    // The other conversation opens on its own session while the first one streams.
    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "Vision thread" }));
    await waitFor(() => expect(screen.getByLabelText("Loaded sessions")).toHaveTextContent("vision.gguf"));
    respondWithText("Done on vision");
    await sendMessage("Vision request");
    await screen.findByText("Done on vision", { exact: true });
    expect(mocked.chatStream.mock.calls[1]?.slice(0, 3)).toEqual(["http://127.0.0.1:8092", "vision-key", "models/vision.gguf"]);
    expect(sessionHasActivity("vision")).toBe(false);
    expect(sessionHasActivity("work")).toBe(true);

    await act(async () => { finishStream("Done on work"); });
    await waitFor(() => expect(mocked.serverActivity).toHaveBeenLastCalledWith("end", "work"));
    expect(sessionHasActivity("work")).toBe(false);
    expect(screen.getByLabelText("Loaded sessions")).toHaveTextContent("vision.gguf");
    await waitFor(() => expect(loadChatWorkspace().threads.find(thread => thread.id === threadA.id)?.messages.at(-1)?.content).toBe("Done on work"));
  });

  it("keeps unseen background preparation errors and unsent drafts in a paused queue when switching back", async () => {
    mocked.sessionList.mockResolvedValue([]);
    let rejectWakeup!: (error: Error) => void;
    mocked.serverActivity.mockImplementationOnce((action: string) => {
      if (action === "start") {
        return new Promise<void>((_resolve, reject) => { rejectWakeup = reject; });
      }
      return Promise.resolve();
    });

    renderPanel();
    await waitFor(() => expect(localStorage.getItem("aiolm.chat-workspace.v2")).not.toBeNull());
    await sendMessage("Unsent background prompt");
    await waitFor(() => expect(mocked.serverActivity).toHaveBeenCalledWith("start", "default"));

    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "New chat without a folder" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await act(async () => { rejectWakeup(new Error("Wakeup failed")); });

    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "Unsent background prompt" }));
    expect(await screen.findByText(/Wakeup failed/)).toBeVisible();
    expect(screen.getByText(chatQueueCopy.en.paused)).toBeVisible();
    expect(screen.getByRole("region", { name: /Queued messages/ })).toHaveTextContent("Unsent background prompt");
  });

  it("keeps unseen background streaming errors visible until the conversation is opened and unmounts once left again", async () => {
    mocked.sessionList.mockResolvedValue([]);
    let rejectStream!: (error: Error) => void;
    mocked.chatStream.mockImplementationOnce(() => new Promise<string>((_resolve, reject) => { rejectStream = reject; }));

    renderPanel();
    await waitFor(() => expect(localStorage.getItem("aiolm.chat-workspace.v2")).not.toBeNull());
    await sendMessage("Streaming background failure");
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "New chat without a folder" }));

    await act(async () => { rejectStream(new Error("Background stream error")); });

    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "Streaming background failure" }));
    expect(await screen.findByText(/Background stream error/)).toBeVisible();

    // Once the user has seen the error and switched away again, the idle pane unmounts.
    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "New chat without a folder" }));
    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(screen.getByRole("button", { name: "Streaming background failure" }));
    expect(screen.queryByText(/Background stream error/)).not.toBeInTheDocument();
  });
});
