import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChatPanel from './Chat';
import { clearChatWorkspace, loadChatWorkspace, saveChatWorkspaceAsync } from './lib/history/chatHistory';
import { createChatThread } from './lib/history/chatWorkspace';
import { useChatScroll } from './hooks/conversation/useChatScroll';
import * as api from '@/shared/api/index';
import * as chatTools from '@/shared/api/chatTools';
import type { ChatProject, ChatWorkspaceInfo } from '@/shared/api/chatTools';
import { getChatPersonalization, type ChatSkill } from '@/shared/api/personalization';
import * as transport from '@/shared/api/transport';
import { defaultPreferences } from '@/shared/config/preferences';
import { I18nProvider } from '@/shared/i18n/i18n';
import type { AppStore } from '@/shared/state/store';
import type { ChatThread } from '@/shared/api/types/conversations';
import { createTestStore } from '@/testing/appStore';
import { chooseThreadMenuItem } from './components/sidebar/sidebarTestUtils';
import { canContinueChatResponse } from './lib/send/chatSendTypes';

vi.mock('@/shared/state/modelSettingsContext', async (importOriginal) => ({ ...await importOriginal<typeof import('@/shared/state/modelSettingsContext')>(), useModelSettings: () => null }));

vi.mock('@/shared/api/transport', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/shared/api/transport')>(),
  isNativeRuntimeAvailable: vi.fn(() => false),
}));

const { nativeThreads } = vi.hoisted(() => ({ nativeThreads: new Map<string, ChatThread>() }));

vi.mock('@/shared/api/chatTools', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/shared/api/chatTools')>(),
  chatProjects: vi.fn(async () => []),
  chatProjectRemove: vi.fn(async () => undefined),
  chatWorkspaceInfo: vi.fn(async () => null),
  chatWorkspaceUse: vi.fn(async () => undefined),
  chatWorkspaceForget: vi.fn(async () => undefined),
  chatWebSettings: vi.fn(async () => ({ enabled: false, provider: null, keys: [] })),
}));

vi.mock('@/shared/api/conversations', () => ({
  conversationsLoad: vi.fn(async () => ({ threads: [...nativeThreads.values()], warnings: [] as string[] })),
  conversationsImport: vi.fn(async (threads: ChatThread[]) => {
    for (const thread of threads) nativeThreads.set(thread.id, thread);
    return threads.length;
  }),
  conversationsClear: vi.fn(async () => { nativeThreads.clear(); }),
  conversationSave: vi.fn(async (thread: ChatThread) => { nativeThreads.set(thread.id, thread); }),
  conversationDelete: vi.fn(async (id: string) => { nativeThreads.delete(id); }),
}));

vi.mock('@/shared/api/personalization', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/shared/api/personalization')>(),
  getChatPersonalization: vi.fn(async () => ({ instructions: [], skills: [], warnings: [], skill_warnings: [] })),
  readSkill: vi.fn(),
}));

vi.mock('@/shared/api/index', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/shared/api/index')>(),
  isNativeRuntimeAvailable: vi.fn(() => false),
  chatStream: vi.fn(),
  serverActivity: vi.fn(async () => undefined),
  sessionList: vi.fn(async () => []),
  normalizeSessionList: vi.fn((value: unknown): unknown[] => (Array.isArray(value) ? value : [])),
  mcpListServers: vi.fn(async () => [
    { id: 'fixture', name: 'Synthetic tools', enabled: true, command: 'synthetic', args: [] },
  ]),
  mcpListTools: vi.fn(async () => []),
  mcpCallTool: vi.fn(),
  mcpCancelToolCall: vi.fn(async () => undefined),
  importPastedImage: vi.fn(),
  onAttachmentDrag: vi.fn(async () => () => undefined),
  onAttachmentDrop: vi.fn(async () => () => undefined),
  discardAttachmentDrop: vi.fn(async () => undefined),
}));

function runningStore(vision = false): AppStore {
  const base = createTestStore({ active_model: 'C:/models/chat.gguf' });
  return {
    ...base,
    status: {
      state: 'running',
      url: 'http://127.0.0.1:8080',
      api_key: 'synthetic-key',
      model: 'chat.gguf',
      engine: {
        provider: 'llama.cpp',
        runtime_id: 'synthetic',
        upstream_model: 'chat.gguf',
        modalities: { text: true, image: vision, audio: false, video: false },
        tasks: ['generate'],
        chat_supported: true,
        tools_auto: true,
        tool_parser: true,
        request_fields: {},
      },
    },
  };
}

function createSavedWorkspace() {
  const thread = { ...createChatThread(), title: 'Synthetic saved title', titleSource: 'user' as const, messages: [
    { role: 'user' as const, content: 'Synthetic saved question' }, { role: 'assistant' as const, content: 'Synthetic saved answer' },
  ] };
  return { threads: [thread], activeThreadId: thread.id };
}

function openInteractiveCommand(command: '/mcp' | '/skills' | '/model') {
  const composer = screen.getByRole('textbox', { name: 'Chat message' });
  composer.focus();
  fireEvent.change(composer, { target: { value: command } });
  fireEvent.keyDown(composer, { key: 'Enter' });
  return screen.getByRole('listbox').closest('.chat-cli-palette') as HTMLElement;
}

describe('Chat UX improvements', () => {
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    localStorage.clear();
    vi.clearAllMocks();
    nativeThreads.clear();
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(false);
    vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(false);
    vi.mocked(api.sessionList).mockResolvedValue([]);
    vi.mocked(chatTools.chatProjects).mockResolvedValue([]);
    vi.mocked(chatTools.chatProjectRemove).mockReset().mockResolvedValue(undefined);
    vi.mocked(chatTools.chatWorkspaceInfo).mockResolvedValue(null);
    vi.mocked(chatTools.chatWorkspaceUse).mockReset().mockResolvedValue(undefined as never);
    vi.mocked(chatTools.chatWorkspaceForget).mockReset().mockResolvedValue(undefined);
    vi.mocked(chatTools.chatWebSettings).mockResolvedValue({ enabled: false, provider: null, keys: [] });
    vi.mocked(getChatPersonalization).mockResolvedValue({ instructions: [], skills: [], warnings: [], skill_warnings: [] });
    await clearChatWorkspace();
    vi.mocked(api.mcpListServers).mockResolvedValue([
      { id: 'fixture', name: 'Synthetic tools', enabled: true, command: 'synthetic', args: [] },
    ]);
    vi.mocked(api.mcpListTools).mockResolvedValue([]);
    writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('answers a request for a new conversation once the saved ones have loaded', async () => {
    await saveChatWorkspaceAsync({ ...createSavedWorkspace() });
    const chat = (newChatRequest: number) => <I18nProvider initialLocale="en"><ChatPanel store={runningStore()} active newChatRequest={newChatRequest} /></I18nProvider>;
    // The request is already there when the chat page opens for the first time.
    const view = render(chat(1));
    expect(await screen.findByText('Synthetic saved title')).toBeVisible();
    expect(screen.queryByText('Synthetic saved answer')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Synthetic saved title'));
    expect(await screen.findByText('Synthetic saved answer')).toBeVisible();
    // A render without a new request leaves the chosen conversation open.
    view.rerender(chat(1));
    expect(screen.getByText('Synthetic saved answer')).toBeVisible();
    view.rerender(chat(2));
    await waitFor(() => expect(screen.queryByText('Synthetic saved answer')).not.toBeInTheDocument());
  });

  it('resets scroll state across thread switches and exposes Jump to latest when scrolled up', async () => {
    const atBottomRef = { current: false };
    const { result, rerender } = renderHook(
      ({ activeThreadId }: { activeThreadId: string }) => useChatScroll([], 'idle', atBottomRef, activeThreadId),
      { initialProps: { activeThreadId: 't1' } },
    );
    expect(atBottomRef.current).toBe(true);

    const scroller = document.createElement('div');
    const scrollToSpy = vi.fn();
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 1200 },
      clientHeight: { configurable: true, value: 300 },
      scrollTop: { configurable: true, writable: true, value: 0 },
      scrollTo: { configurable: true, value: scrollToSpy },
    });
    result.current.scrollRef.current = scroller;
    const scrollFromBottomToTop = () => {
      scroller.scrollTop = 900;
      act(() => result.current.onScrollAtBottomChange(true));
      scroller.scrollTop = 0;
      act(() => result.current.onScrollAtBottomChange(false));
    };

    scrollFromBottomToTop();
    expect(atBottomRef.current).toBe(false);
    expect(result.current.showScrollToBottom).toBe(true);

    rerender({ activeThreadId: 't2' });
    expect(atBottomRef.current).toBe(true);
    expect(result.current.showScrollToBottom).toBe(false);

    scrollFromBottomToTop();
    expect(result.current.showScrollToBottom).toBe(true);
    act(() => result.current.scrollToBottom());
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 1200, behavior: 'smooth' });
    expect(result.current.showScrollToBottom).toBe(false);

    const thread = createChatThread(100, 'scroll-thread', 'Scroll test');
    thread.messages = [{ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'World' }];
    await saveChatWorkspaceAsync({ activeThreadId: thread.id, threads: [thread] });

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    const log = await screen.findByRole('log', { name: 'Conversation' });
    Object.defineProperties(log, {
      scrollHeight: { configurable: true, value: 1500 },
      clientHeight: { configurable: true, value: 250 },
      scrollTop: { configurable: true, writable: true, value: 1250 },
      scrollTo: { configurable: true, value: vi.fn() },
    });
    fireEvent.scroll(log);
    expect(screen.queryByRole('button', { name: 'Jump to latest' })).not.toBeInTheDocument();
    log.scrollTop = 10;
    fireEvent.scroll(log);
    const jumpButton = await screen.findByRole('button', { name: 'Jump to latest' });
    expect(log).not.toContainElement(jumpButton);
    fireEvent.click(jumpButton);
    expect(screen.queryByRole('button', { name: 'Jump to latest' })).not.toBeInTheDocument();
  });

  it('tracks live badge and message count while streaming, and allows editing/deleting non-live threads', async () => {
    const t1 = createChatThread(300, 'alpha', 'Alpha');
    const t2 = createChatThread(200, 'beta', 'Beta');
    const t3 = createChatThread(100, 'gamma', 'Gamma');
    await saveChatWorkspaceAsync({ activeThreadId: 'alpha', threads: [t1, t2, t3] });

    let finishStream!: (text: string) => void;
    vi.mocked(api.chatStream).mockImplementationOnce((_u, _k, _m, _msgs, _s, onDelta) => {
      onDelta({ content: 'Partial ' });
      return new Promise((resolve) => {
        finishStream = resolve;
      });
    });

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    const composer = await screen.findByRole('textbox', { name: 'Chat message' });
    fireEvent.change(composer, { target: { value: 'Stream question' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    const sidebar = screen.getByRole('complementary', { name: 'Conversations' });
    expect(await within(sidebar).findByText('Generating')).toBeVisible();
    expect(within(sidebar).getByRole('button', { name: 'Alpha' })).toBeVisible();
    chooseThreadMenuItem('Alpha', 'delete');
    expect(screen.queryByRole('dialog', { name: 'Delete this conversation?' })).not.toBeInTheDocument();
    expect(within(sidebar).getByRole('button', { name: 'Alpha' })).toBeInTheDocument();

    fireEvent.click(within(sidebar).getByRole('button', { name: 'Beta' }));
    const settingsBtn = screen.getByLabelText('Conversation settings');
    const settingsDetails = settingsBtn.closest('details')!;
    settingsDetails.open = true;
    fireEvent(settingsDetails, new Event('toggle'));
    const titleInput = screen.getByLabelText('Title');
    expect(titleInput).toBeEnabled();
    fireEvent.change(titleInput, { target: { value: 'Beta renamed' } });
    expect(within(sidebar).getByRole('button', { name: 'Beta renamed' })).toBeInTheDocument();

    chooseThreadMenuItem('Gamma', 'delete');
    const dialog = screen.getByRole('dialog', { name: 'Delete this conversation?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete conversation' }));
    expect(within(sidebar).queryByRole('button', { name: 'Gamma' })).not.toBeInTheDocument();

    await act(async () => {
      finishStream('Partial answer');
    });
    await waitFor(() => expect(within(sidebar).queryByText('Generating')).not.toBeInTheDocument());
  });

  it('auto-names threads whose title was explicitly cleared to empty and clears sidebar search', async () => {
    const t1 = createChatThread(200, 'blank', '');
    const t2 = createChatThread(100, 'other', 'Other topic');
    await saveChatWorkspaceAsync({ activeThreadId: 'blank', threads: [t1, t2] });
    vi.mocked(api.chatStream).mockImplementationOnce(async (_u, _k, _m, _msgs, _s, onDelta) => {
      onDelta({ content: 'Answer' });
      return 'Answer';
    });

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    const sidebar = await screen.findByRole('complementary', { name: 'Conversations' });
    const search = within(sidebar).getByRole('textbox', { name: 'Search conversations' });
    fireEvent.change(search, { target: { value: 'Other' } });
    expect(within(sidebar).queryByRole('button', { name: 'New conversation' })).not.toBeInTheDocument();
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(search).toHaveValue('');
    expect(within(sidebar).getByRole('button', { name: 'Other topic' })).toBeInTheDocument();

    fireEvent.change(search, { target: { value: 'New' } });
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Clear all' }));
    expect(search).toHaveValue('');
    expect(search).toHaveFocus();

    const composer = screen.getByRole('textbox', { name: 'Chat message' });
    fireEvent.change(composer, { target: { value: 'How does KV cache work?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(loadChatWorkspace().threads.find((t) => t.id === 'blank')?.title).toBe('How does KV cache work?'));
  });

  it('allows dismissing MCP and stream errors and clears stale stream errors after recovery', async () => {
    vi.mocked(api.mcpListTools).mockRejectedValueOnce(new Error('MCP discovery boom'));
    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    openInteractiveCommand('/mcp');

    const mcpAlert = await screen.findByText(/MCP discovery boom/);
    fireEvent.click(within(mcpAlert.closest('[role="alert"]')!).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/MCP discovery boom/)).not.toBeInTheDocument();

    vi.mocked(api.chatStream)
      .mockRejectedValueOnce(new Error('First send failed'))
      .mockRejectedValueOnce(new Error('Second send failed'))
      .mockImplementationOnce(async (_u, _k, _m, _msgs, _s, onDelta) => {
        onDelta({ content: 'Recovered output' });
        return 'Recovered output';
      });

    const composer = screen.getByRole('textbox', { name: 'Chat message' });
    fireEvent.change(composer, { target: { value: 'Try one' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    const errOne = await screen.findByText(/First send failed/);
    fireEvent.click(within(errOne.closest('[role="alert"]')!).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/First send failed/)).not.toBeInTheDocument();

    fireEvent.change(composer, { target: { value: 'Try two' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByText(/Second send failed/)).toBeVisible();

    fireEvent.change(composer, { target: { value: 'Try three' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByText('Recovered output')).toBeVisible();
    expect(screen.queryByText(/Second send failed/)).not.toBeInTheDocument();
  });

  it('closes palettes on Escape and outside click, and adds MCP filter, bulk selection, descriptions, and empty state', async () => {
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(true);
    const skills: ChatSkill[] = [
      { id: 's1', name: 'review', description: 'Review diff', source: 'agents', path: 'synthetic/review' },
      { id: 's2', name: 'pdf', description: 'PDF helper', source: 'aiolm', path: 'synthetic/pdf' },
    ];
    vi.mocked(getChatPersonalization).mockResolvedValue({ instructions: [], skills, warnings: [], skill_warnings: [] });

    vi.mocked(api.mcpListTools)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { name: 'echo', description: 'Echo text back', input_schema: { type: 'object', properties: {} } },
        { name: 'search', description: 'Search docs', input_schema: { type: 'object', properties: {} } },
      ]);

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    const composer = screen.getByRole('textbox', { name: 'Chat message' });
    const skillPalette = openInteractiveCommand('/skills');
    await within(skillPalette).findByRole('option', { name: 'review' });
    fireEvent.change(composer, { target: { value: 'rev' } });
    expect(within(skillPalette).queryByRole('option', { name: 'pdf' })).not.toBeInTheDocument();
    expect(within(skillPalette).queryByRole('button')).not.toBeInTheDocument();

    fireEvent.keyDown(composer, { key: 'Escape' });
    expect(screen.queryByRole('listbox', { name: 'Skills' })).not.toBeInTheDocument();

    openInteractiveCommand('/skills');
    await screen.findByRole('option', { name: 'pdf' });
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('listbox', { name: 'Skills' })).not.toBeInTheDocument();

    const mcpPalette = openInteractiveCommand('/mcp');
    expect(within(mcpPalette).queryByRole('button')).not.toBeInTheDocument();
    expect(composer).toHaveFocus();
    expect(await within(mcpPalette).findByText('No MCP tools are available from enabled servers.')).toBeVisible();
    fireEvent.keyDown(composer, { key: 'Escape' });

    const reloadedPalette = openInteractiveCommand('/mcp');
    const mcpList = within(reloadedPalette).getByRole('listbox', { name: 'MCP tools' });
    const echoOption = await within(mcpList).findByRole('option', { name: 'Synthetic tools · echo' });
    expect(within(echoOption).queryByText('Echo text back')).toBeInTheDocument();
    expect(echoOption).toHaveAccessibleName('Synthetic tools · echo');
    expect(echoOption).toHaveAccessibleDescription('Echo text back');
    expect(screen.getByRole('option', { name: 'Synthetic tools · search' })).toHaveAttribute('aria-selected', 'false');

    fireEvent.change(composer, { target: { value: 'search' } });
    expect(within(mcpList).queryByRole('option', { name: 'Synthetic tools · echo' })).not.toBeInTheDocument();
    expect(within(mcpList).getByRole('option', { name: 'Synthetic tools · search' })).toHaveAttribute('aria-selected', 'false');

    fireEvent.keyDown(composer, { key: 'Enter' });
    expect(within(mcpList).getByRole('option', { name: 'Synthetic tools · search' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(composer, { key: 'Enter' });
    expect(within(mcpList).getByRole('option', { name: 'Synthetic tools · search' })).toHaveAttribute('aria-selected', 'false');
    fireEvent.keyDown(composer, { key: 'Escape' });
    expect(composer).toHaveValue('');
    expect(composer).toHaveFocus();
  });

  it('pastes valid images via native importPastedImage and rejects unsupported or empty images', async () => {
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.importPastedImage).mockResolvedValue({
      name: 'clip.png',
      kind: 'image',
      ref: `${'a'.repeat(64)}.png`,
      dataUrl: 'data:image/png;base64,AA==',
      mime: 'image/png',
    });

    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore(true)} /></I18nProvider>);
    const composer = await screen.findByRole('textbox', { name: 'Chat message' });

    const gif = new File([new Uint8Array([71, 73, 70, 56])], 'bad.gif', { type: 'image/gif' });
    fireEvent.paste(composer, { clipboardData: { items: [], files: [gif] } });
    expect(await screen.findByText(/Only PNG, JPEG, and WebP images can be pasted\./)).toBeVisible();

    const empty = new File([], 'empty.png', { type: 'image/png' });
    fireEvent.paste(composer, { clipboardData: { items: [], files: [empty] } });
    expect(await screen.findByText(/The pasted image is empty\./)).toBeVisible();

    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const validPng = new File([pngBytes], 'clip.png', { type: 'image/png' });
    Object.assign(validPng, { arrayBuffer: async () => pngBytes.buffer });
    await act(async () => {
      fireEvent.paste(composer, { clipboardData: { items: [], files: [validPng] } });
    });
    await waitFor(() => expect(api.importPastedImage).toHaveBeenCalledWith(expect.any(String), 'image/png', 'clip.png'));
    expect(await screen.findByRole('img', { name: 'clip.png' })).toBeInTheDocument();

    // A screenshot past the former 20 MiB paste limit is imported, not refused.
    vi.mocked(api.importPastedImage).mockClear();
    const largePng = new File([pngBytes], 'large.png', { type: 'image/png' });
    Object.defineProperty(largePng, 'size', { value: 21 * 1024 * 1024 });
    Object.assign(largePng, { arrayBuffer: async () => pngBytes.buffer });
    await act(async () => {
      fireEvent.paste(composer, { clipboardData: { items: [], files: [largePng] } });
    });
    await waitFor(() => expect(api.importPastedImage).toHaveBeenCalledWith(expect.any(String), 'image/png', 'large.png'));
  });

  it('supports Ctrl+Enter sending when Enter-to-send is off and global Escape to abort active streaming', async () => {
    let capturedSignal!: AbortSignal;
    let rejectAbort!: (err: Error) => void;
    vi.mocked(api.chatStream).mockImplementationOnce((_u, _k, _m, _msgs, _s, _onDelta, signal) => {
      capturedSignal = signal!;
      return new Promise((_resolve, reject) => {
        rejectAbort = reject;
        signal?.addEventListener('abort', () => rejectAbort(new DOMException('Aborted', 'AbortError')));
      });
    });

    const prefs = defaultPreferences();
    prefs.chat.enterToSend = false;
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    const composer = await screen.findByRole('textbox', { name: 'Chat message' });

    fireEvent.change(composer, { target: { value: 'Shortcut prompt' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    expect(api.chatStream).not.toHaveBeenCalled();

    fireEvent.keyDown(composer, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    expect(capturedSignal.aborted).toBe(false);

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(capturedSignal.aborted).toBe(true));
  });

  it('renders persisted citations and preserves original conversations across Continue, Regenerate, and Edit', async () => {
    const thread = createChatThread(100, 'seeded', 'Seeded chat');
    thread.messages = [
      { role: 'user', content: 'Original prompt' },
      {
        role: 'assistant',
        content: 'Truncated reply',
        finishReason: 'length',
        citations: [{ name: 'guide.md', path: '/docs/guide.md', offset: 24, score: 0.92 }],
      },
    ];
    await saveChatWorkspaceAsync({ activeThreadId: 'seeded', threads: [thread] });

    vi.mocked(api.chatStream)
      .mockImplementationOnce(async (_u, _k, _m, _msgs, _s, onDelta) => {
        onDelta({ content: 'Continued part' });
        return 'Continued part';
      })
      .mockImplementationOnce(async (_u, _k, _m, _msgs, _s, onDelta) => {
        onDelta({ content: 'Regenerated answer' });
        return 'Regenerated answer';
      });

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    expect(await screen.findByText('Sources (1)')).toBeInTheDocument();
    expect(screen.getByText(/guide\.md/)).toBeInTheDocument();
    expect(screen.getByText(/#25 · 92%/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Copy message' }));
    expect(writeText).toHaveBeenCalledWith('Original prompt');
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Continued part')).toBeInTheDocument();
    expect(api.chatStream).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
    expect(await screen.findByText('Regenerated answer')).toBeInTheDocument();
    expect(api.chatStream).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Continued part')).not.toBeInTheDocument();
    await waitFor(() => {
      const threads = loadChatWorkspace().threads;
      expect(threads).toHaveLength(1);
      expect(threads[0]?.id).toBe('seeded');
      expect(threads[0]?.messages.at(-1)?.content).toBe('Regenerated answer');
      expect(threads[0]?.branchOf).toBeUndefined();
    });

    const editButtons = screen.getAllByRole('button', { name: 'Edit' });
    fireEvent.click(editButtons[0]!);
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Chat message' })).toHaveValue('Original prompt'));
    // The conversation stays whole until the edited message is sent.
    expect(screen.getByText('Regenerated answer')).toBeInTheDocument();
    expect(loadChatWorkspace().threads[0]?.messages.at(-1)?.content).toBe('Regenerated answer');
    vi.mocked(api.chatStream).mockImplementationOnce(async (_u, _k, _m, _msgs, _s, onDelta) => {
      onDelta({ content: 'Answer to the edit' });
      return 'Answer to the edit';
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Chat message' }), { target: { value: 'Edited prompt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByText('Answer to the edit')).toBeInTheDocument();
    expect(screen.queryByText('Regenerated answer')).not.toBeInTheDocument();
    await waitFor(() => {
      const threads = loadChatWorkspace().threads;
      expect(threads).toHaveLength(1);
      expect(threads[0]?.id).toBe('seeded');
      expect(threads[0]?.messages.map(message => message.content)).toEqual(['Edited prompt', 'Answer to the edit']);
    });
  });

  it.each([
    { label: 'stopped', reply: { role: 'assistant' as const, content: 'Partial reply', interrupted: true } },
    { label: 'failed', reply: { role: 'assistant' as const, content: 'Partial reply', failed: true } },
  ])('offers Continue for a $label reply without replacing the partial response', async ({ label, reply }) => {
    const thread = createChatThread(100, `seeded-${label}`, 'Seeded chat');
    thread.messages = [{ role: 'user', content: 'Original prompt' }, reply];
    await saveChatWorkspaceAsync({ activeThreadId: thread.id, threads: [thread] });
    vi.mocked(api.chatStream).mockImplementationOnce(async () => 'Continued part');

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    const continueButton = await screen.findByRole('button', { name: 'Continue' });
    expect(continueButton).toBeEnabled();
    fireEvent.click(continueButton);
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Continued part')).toBeInTheDocument();
    await waitFor(() => {
      const saved = loadChatWorkspace().threads.find((item) => item.id === thread.id);
      expect(saved?.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
      expect(saved?.messages[1]).toMatchObject(reply);
    });
  });

  it.each([
    { label: 'empty stopped', reply: { role: 'assistant' as const, content: '', interrupted: true } },
    { label: 'whitespace-only failed', reply: { role: 'assistant' as const, content: '   \n\t  ', failed: true } },
    { label: 'reasoning-only stopped', reply: { role: 'assistant' as const, content: '', reasoning: 'Thinking...', interrupted: true } },
    { label: 'reasoning-only failed', reply: { role: 'assistant' as const, content: '  ', reasoning: 'Thinking...', failed: true } },
    { label: 'reasoning-only length', reply: { role: 'assistant' as const, content: '', reasoning: 'Thinking...', finishReason: 'length' } },
  ])('does not offer Continue for a $label reply', async ({ label, reply }) => {
    expect(canContinueChatResponse(reply)).toBe(false);
    const thread = createChatThread(100, `no-continue-${label.replace(/\s+/g, '-')}`, 'Seeded chat');
    thread.messages = [{ role: 'user', content: 'Original prompt' }, reply];
    await saveChatWorkspaceAsync({ activeThreadId: thread.id, threads: [thread] });

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    await screen.findByRole('heading', { name: 'Seeded chat' });
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument();

    const composer = screen.getByRole('textbox', { name: 'Chat message' });
    fireEvent.change(composer, { target: { value: '/continue' } });
    expect(screen.queryByRole('option', { name: /^\/continue/ })).not.toBeInTheDocument();
  });

  it('allows Continue for a stopped reply only when tool work produced sendable context', () => {
    expect(canContinueChatResponse({
      role: 'assistant',
      content: '',
      interrupted: true,
      tools: [{ id: 'c1', name: 'aiolm_read_file', source: 'builtin', summary: 'README.md', status: 'done' }],
    })).toBe(true);
    expect(canContinueChatResponse({
      role: 'assistant',
      content: '',
      interrupted: true,
      tools: [{ id: 'c2', name: 'aiolm_read_file', source: 'builtin', summary: 'README.md', status: 'running' }],
    })).toBe(false);
  });

  it('links a branched project conversation natively and preserves the source thread', async () => {
    const project: ChatProject = {
      id: 'proj-1',
      name: 'repo',
      path: 'C:\\work\\repo',
      exists: true,
      defaultMode: 'ask',
      instructions: true,
    };
    const workspaceInfo: ChatWorkspaceInfo = {
      projectId: 'proj-1',
      path: 'C:\\work\\repo',
      name: 'repo',
      mode: 'ask',
      instructions: true,
      projectFiles: { instructionsFile: 'AGENTS.md', skills: 0 },
    };
    const source: ChatThread = {
      ...createChatThread(100, 'proj-source', 'Project chat'),
      projectId: 'proj-1',
      sessionId: 'work',
      messages: [
        { role: 'user', content: 'Inspect the repo' },
        { role: 'assistant', content: 'Initial answer' },
      ],
    };
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(true);
    nativeThreads.set(source.id, source);
    localStorage.setItem('aiolm.chat-storage.v1', 'native');
    localStorage.setItem('aiolm.chat-active-thread.v1', source.id);
    vi.mocked(chatTools.chatProjects).mockResolvedValue([project]);

    let branchId = '';
    vi.mocked(chatTools.chatWorkspaceUse).mockImplementation(async (id, projectId) => {
      branchId = id;
      return { ...workspaceInfo, projectId };
    });
    vi.mocked(chatTools.chatWorkspaceInfo).mockResolvedValue(workspaceInfo);
    vi.mocked(api.sessionList).mockResolvedValue([
      {
        id: 'work',
        name: 'Work',
        state: 'running',
        url: 'http://127.0.0.1:8091',
        api_key: 'work-key',
        model: 'models/work.gguf',
        engine: {
          provider: 'llama.cpp',
          runtime_id: 'synthetic',
          upstream_model: 'models/work.gguf',
          modalities: { text: true, image: false, audio: false, video: false },
          tasks: ['generate'],
          chat_supported: true,
          tools_auto: true,
          tool_parser: true,
          request_fields: {},
        },
      },
    ]);

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    const branchButtons = await screen.findAllByRole('button', { name: 'Branch from here' });
    fireEvent.click(branchButtons[1]!);

    await waitFor(() => {
      expect(branchId).not.toBe('');
      expect(chatTools.chatWorkspaceUse).toHaveBeenCalledWith(branchId, 'proj-1');
      expect(chatTools.chatWorkspaceInfo).toHaveBeenCalledWith(branchId);
    });
    await screen.findByText('Branched', { selector: '.chat-title-branch' });
    expect(api.chatStream).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Loaded sessions')).toHaveTextContent('work.gguf');
    expect(nativeThreads.get('proj-source')?.messages).toEqual(source.messages);
    expect(nativeThreads.get(branchId)?.branchOf).toBe('proj-source');
    expect(nativeThreads.get(branchId)?.projectId).toBe('proj-1');
    expect(nativeThreads.get(branchId)?.sessionId).toBe('work');
  });

  it('regenerates a project conversation in place without creating a branch', async () => {
    const project: ChatProject = {
      id: 'proj-1',
      name: 'repo',
      path: 'C:\\work\\repo',
      exists: true,
      defaultMode: 'ask',
      instructions: true,
    };
    const workspaceInfo: ChatWorkspaceInfo = {
      projectId: 'proj-1',
      path: 'C:\\work\\repo',
      name: 'repo',
      mode: 'ask',
      instructions: true,
      projectFiles: { instructionsFile: 'AGENTS.md', skills: 0 },
    };
    const source: ChatThread = {
      ...createChatThread(100, 'proj-source-inplace', 'Project chat'),
      projectId: 'proj-1',
      messages: [
        { role: 'user', content: 'Inspect the repo' },
        { role: 'assistant', content: 'Initial answer' },
      ],
    };
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(true);
    nativeThreads.set(source.id, source);
    localStorage.setItem('aiolm.chat-storage.v1', 'native');
    localStorage.setItem('aiolm.chat-active-thread.v1', source.id);
    vi.mocked(chatTools.chatProjects).mockResolvedValue([project]);
    vi.mocked(chatTools.chatWorkspaceInfo).mockResolvedValue(workspaceInfo);
    vi.mocked(api.chatStream).mockImplementationOnce(async (_u, _k, _m, _msgs, _s, onDelta) => {
      onDelta({ content: 'In-place regenerated' });
      return 'In-place regenerated';
    });

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Regenerate' }));

    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(1));
    expect(chatTools.chatWorkspaceUse).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(nativeThreads.size).toBe(1);
      expect(nativeThreads.get(source.id)?.messages.at(-1)?.content).toBe('In-place regenerated');
      expect(nativeThreads.get(source.id)?.branchOf).toBeUndefined();
    });
  });

  it('shows an error without creating a branch when explicit branching fails to link the project', async () => {
    const project: ChatProject = {
      id: 'proj-1',
      name: 'repo',
      path: 'C:\\work\\repo',
      exists: true,
      defaultMode: 'ask',
      instructions: false,
    };
    const workspaceInfo: ChatWorkspaceInfo = {
      projectId: 'proj-1',
      path: 'C:\\work\\repo',
      name: 'repo',
      mode: 'ask',
      instructions: false,
      projectFiles: { instructionsFile: null, skills: 0 },
    };
    const source: ChatThread = {
      ...createChatThread(100, 'proj-branch-fail', 'Branch error chat'),
      projectId: 'proj-1',
      messages: [
        { role: 'user', content: 'Inspect repo' },
        { role: 'assistant', content: 'Initial reply' },
      ],
    };
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(true);
    nativeThreads.set(source.id, source);
    localStorage.setItem('aiolm.chat-storage.v1', 'native');
    localStorage.setItem('aiolm.chat-active-thread.v1', source.id);
    vi.mocked(chatTools.chatProjects).mockResolvedValue([project]);
    vi.mocked(chatTools.chatWorkspaceInfo).mockResolvedValue(workspaceInfo);
    vi.mocked(chatTools.chatWorkspaceUse).mockRejectedValueOnce(new Error('Synthetic workspace link failure'));

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    const branchButtons = await screen.findAllByRole('button', { name: 'Branch from here' });
    fireEvent.click(branchButtons[1]!);

    expect(await screen.findByText('Synthetic workspace link failure')).toBeInTheDocument();
    expect(nativeThreads.size).toBe(1);
    expect(nativeThreads.get(source.id)?.messages).toEqual(source.messages);
  });

  it('keeps long thread titles non-overlapping with a compact row menu and closes mobile sidebar via backdrop', async () => {
    const first = { ...createChatThread(1, 't1'), title: 'VeryLongUnbrokenThreadTitleForOverlapVerification1234567890' };
    const second = { ...createChatThread(2, 't2'), title: 'Second thread' };
    await saveChatWorkspaceAsync({ activeThreadId: 't1', threads: [first, second] });

    const { container } = render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} /></I18nProvider>);
    const titleNode = await screen.findByText(first.title, { selector: '.chat-side-title' });
    const row = titleNode.closest<HTMLElement>('.chat-side-thread');
    expect(row).not.toBeNull();
    expect(titleNode.closest('.chat-side-main')).not.toBeNull();

    const menuButton = within(row!).getByRole('button', { name: `More for ${first.title}` });
    expect(menuButton.className).toContain('app-icon-button--sm');
    expect(menuButton).toHaveAttribute('aria-haspopup', 'menu');

    const toggle = container.querySelector<HTMLButtonElement>('#chat-thread-toggle-button');
    expect(toggle).not.toBeNull();
    fireEvent.click(toggle!);
    const backdrop = container.querySelector<HTMLDivElement>('.chat-thread-backdrop');
    expect(backdrop).not.toBeNull();
    expect(container.querySelector('.chat-thread-sidebar')?.className).toContain('is-open');

    fireEvent.click(backdrop!);
    expect(container.querySelector('.chat-thread-backdrop')).toBeNull();
    expect(container.querySelector('.chat-thread-sidebar')?.className).not.toContain('is-open');
  });

  it('bulk deletes plain chats separately from projects in native mode, including pinned and archived', async () => {
    const repo: ChatProject = {
      id: 'proj-1',
      name: 'repo',
      path: 'C:\\work\\repo',
      exists: true,
      defaultMode: 'ask',
      instructions: false,
    };
    const plainOne: ChatThread = {
      ...createChatThread(100, 'plain-1', 'Plain chat'),
      messages: [{ role: 'user', content: 'Plain question' }],
    };
    const plainPinned: ChatThread = {
      ...createChatThread(200, 'plain-pinned', 'Pinned plain'),
      pinned: true,
      messages: [{ role: 'user', content: 'Pinned question' }],
    };
    const plainArchived: ChatThread = {
      ...createChatThread(300, 'plain-archived', 'Archived plain'),
      archived: true,
      messages: [{ role: 'user', content: 'Archived question' }],
    };
    const projChat: ChatThread = {
      ...createChatThread(400, 'proj-1-chat', 'Repo chat'),
      projectId: repo.id,
      messages: [{ role: 'user', content: 'Repo question' }],
    };

    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(true);
    nativeThreads.set(plainOne.id, plainOne);
    nativeThreads.set(plainPinned.id, plainPinned);
    nativeThreads.set(plainArchived.id, plainArchived);
    nativeThreads.set(projChat.id, projChat);
    localStorage.setItem('aiolm.chat-storage.v1', 'native');
    localStorage.setItem('aiolm.chat-active-thread.v1', plainOne.id);
    vi.mocked(chatTools.chatProjects).mockResolvedValue([repo]);

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);

    const sidebar = await screen.findByRole('complementary', { name: 'Conversations' });
    await within(sidebar).findByRole('button', { name: 'Repo chat' });

    fireEvent.click(within(sidebar).getByRole('button', { name: 'More for Chats' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete all chats' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete all chats?' });
    expect(dialog).toHaveTextContent('3 chats without a folder');
    expect(dialog).toHaveTextContent('Includes 1 pinned and 1 archived conversations.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete all chats' }));

    await waitFor(() => {
      expect(nativeThreads.has(plainOne.id)).toBe(false);
      expect(nativeThreads.has(plainPinned.id)).toBe(false);
      expect(nativeThreads.has(plainArchived.id)).toBe(false);
      expect(nativeThreads.has(projChat.id)).toBe(true);
    });
    expect(chatTools.chatWorkspaceForget).toHaveBeenCalledWith(plainOne.id);
    expect(chatTools.chatWorkspaceForget).toHaveBeenCalledWith(plainPinned.id);
    expect(chatTools.chatWorkspaceForget).toHaveBeenCalledWith(plainArchived.id);
    expect(chatTools.chatWorkspaceForget).not.toHaveBeenCalledWith(projChat.id);
    expect(chatTools.chatProjectRemove).not.toHaveBeenCalled();

    fireEvent.click(within(sidebar).getByRole('button', { name: 'More for Chats' }));
    expect(screen.getByRole('menuitem', { name: 'Delete all chats' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('bulk deletes one project’s chats while keeping the project, plain chats, and other projects', async () => {
    const repoA: ChatProject = { id: 'proj-a', name: 'alpha', path: 'C:\\work\\alpha', exists: true, defaultMode: 'ask', instructions: false };
    const repoB: ChatProject = { id: 'proj-b', name: 'beta', path: 'C:\\work\\beta', exists: true, defaultMode: 'ask', instructions: false };
    const aNormal: ChatThread = { ...createChatThread(100, 'a-1', 'Alpha chat'), projectId: repoA.id, messages: [{ role: 'user', content: 'a1' }] };
    const aPinned: ChatThread = { ...createChatThread(200, 'a-2', 'Alpha pinned'), projectId: repoA.id, pinned: true, messages: [{ role: 'user', content: 'a2' }] };
    const aArchived: ChatThread = { ...createChatThread(300, 'a-3', 'Alpha archived'), projectId: repoA.id, archived: true, messages: [{ role: 'user', content: 'a3' }] };
    const bChat: ChatThread = { ...createChatThread(400, 'b-1', 'Beta chat'), projectId: repoB.id, messages: [{ role: 'user', content: 'b1' }] };
    const plain: ChatThread = { ...createChatThread(500, 'plain-1', 'Plain keep'), messages: [{ role: 'user', content: 'p1' }] };

    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(true);
    for (const item of [aNormal, aPinned, aArchived, bChat, plain]) nativeThreads.set(item.id, item);
    localStorage.setItem('aiolm.chat-storage.v1', 'native');
    localStorage.setItem('aiolm.chat-active-thread.v1', aNormal.id);
    vi.mocked(chatTools.chatProjects).mockResolvedValue([repoA, repoB]);

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);

    const sidebar = await screen.findByRole('complementary', { name: 'Conversations' });
    await within(sidebar).findByRole('button', { name: 'Alpha chat' });

    fireEvent.click(within(sidebar).getByRole('button', { name: 'More for alpha' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete all chats' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete all chats in alpha?' });
    expect(dialog).toHaveTextContent('3 conversations in alpha');
    expect(dialog).toHaveTextContent('Includes 1 pinned and 1 archived conversations.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete all chats' }));

    await waitFor(() => {
      expect(nativeThreads.has(aNormal.id)).toBe(false);
      expect(nativeThreads.has(aPinned.id)).toBe(false);
      expect(nativeThreads.has(aArchived.id)).toBe(false);
      expect(nativeThreads.has(bChat.id)).toBe(true);
      expect(nativeThreads.has(plain.id)).toBe(true);
    });
    expect(chatTools.chatProjectRemove).not.toHaveBeenCalled();
    expect(within(sidebar).getByRole('button', { name: 'alpha' })).toBeInTheDocument();
    expect(chatTools.chatWorkspaceForget).toHaveBeenCalledWith(aNormal.id);
    expect(chatTools.chatWorkspaceForget).toHaveBeenCalledWith(aPinned.id);
    expect(chatTools.chatWorkspaceForget).toHaveBeenCalledWith(aArchived.id);
    expect(chatTools.chatWorkspaceForget).not.toHaveBeenCalledWith(bChat.id);
    expect(chatTools.chatWorkspaceForget).not.toHaveBeenCalledWith(plain.id);
  });

  it('isolates busy threads by scope during bulk delete', async () => {
    const repo: ChatProject = { id: 'proj-1', name: 'repo', path: 'C:\\work\\repo', exists: true, defaultMode: 'ask', instructions: false };
    const plain: ChatThread = { ...createChatThread(100, 'plain-1', 'Plain busy'), messages: [{ role: 'user', content: 'start' }] };
    const projChat: ChatThread = { ...createChatThread(200, 'proj-1-chat', 'Repo idle'), projectId: repo.id, messages: [{ role: 'user', content: 'repo' }] };

    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(true);
    nativeThreads.set(plain.id, plain);
    nativeThreads.set(projChat.id, projChat);
    localStorage.setItem('aiolm.chat-storage.v1', 'native');
    localStorage.setItem('aiolm.chat-active-thread.v1', plain.id);
    vi.mocked(chatTools.chatProjects).mockResolvedValue([repo]);

    let finishStream!: (text: string) => void;
    vi.mocked(api.chatStream).mockImplementationOnce((_u, _k, _m, _msgs, _s, onDelta) => {
      onDelta({ content: 'Streaming ' });
      return new Promise((resolve) => { finishStream = resolve; });
    });

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);

    const sidebar = await screen.findByRole('complementary', { name: 'Conversations' });
    await within(sidebar).findByRole('button', { name: 'Repo idle' });
    const composer = screen.getByRole('textbox', { name: 'Chat message' });
    fireEvent.change(composer, { target: { value: 'Keep running' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await within(sidebar).findByText('Generating')).toBeVisible();

    // Plain bulk delete is blocked by the streaming plain chat.
    fireEvent.click(within(sidebar).getByRole('button', { name: 'More for Chats' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete all chats' }));
    expect(screen.queryByRole('dialog', { name: 'Delete all chats?' })).not.toBeInTheDocument();

    // Project bulk delete still succeeds because the busy thread is plain.
    fireEvent.click(within(sidebar).getByRole('button', { name: 'More for repo' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete all chats' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete all chats in repo?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete all chats' }));
    await waitFor(() => expect(nativeThreads.has(projChat.id)).toBe(false));
    expect(nativeThreads.has(plain.id)).toBe(true);

    await act(async () => { finishStream('Done'); });
    await waitFor(() => expect(within(sidebar).queryByText('Generating')).not.toBeInTheDocument());
  });

  it('uses browser wording when bulk deleting chats outside the native runtime', async () => {
    const first = { ...createChatThread(100, 'b-1', 'Browser chat 1'), messages: [{ role: 'user' as const, content: 'hi' }] };
    const second = { ...createChatThread(200, 'b-2', 'Browser chat 2'), messages: [{ role: 'user' as const, content: 'hello' }] };
    await saveChatWorkspaceAsync({ activeThreadId: first.id, threads: [first, second] });

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);

    const sidebar = await screen.findByRole('complementary', { name: 'Conversations' });
    await within(sidebar).findByRole('button', { name: 'Browser chat 1' });
    fireEvent.click(within(sidebar).getByRole('button', { name: 'More for Chats' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete all chats' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete all chats?' });
    expect(dialog).toHaveTextContent('2 conversations and their messages will be removed from this computer. This cannot be undone.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete all chats' }));

    await waitFor(() => expect(loadChatWorkspace().threads).toHaveLength(1));
    fireEvent.click(within(sidebar).getByRole('button', { name: 'More for Chats' }));
    expect(screen.getByRole('menuitem', { name: 'Delete all chats' })).toHaveAttribute('aria-disabled', 'true');
  });
});
