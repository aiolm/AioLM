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
  chatWorkspaceInfo: vi.fn(async () => null),
  chatWorkspaceUse: vi.fn(async () => undefined),
  chatWorkspaceForget: vi.fn(async () => undefined),
  chatWebSettings: vi.fn(async () => ({ enabled: false, provider: 'duckduckgo', searxngUrl: null, keys: [] })),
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
    vi.mocked(chatTools.chatWorkspaceInfo).mockResolvedValue(null);
    vi.mocked(chatTools.chatWorkspaceUse).mockReset().mockResolvedValue(undefined as never);
    vi.mocked(chatTools.chatWorkspaceForget).mockReset().mockResolvedValue(undefined);
    vi.mocked(chatTools.chatWebSettings).mockResolvedValue({ enabled: false, provider: 'duckduckgo', searxngUrl: null, keys: [] });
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
      expect(threads.find((item) => item.id === 'seeded')?.messages.at(-1)?.content).toBe('Continued part');
      expect(threads.find((item) => item.messages.at(-1)?.content === 'Regenerated answer')?.branchOf).toBe('seeded');
    });

    const editButtons = screen.getAllByRole('button', { name: 'Edit' });
    fireEvent.click(editButtons[0]!);
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Chat message' })).toHaveValue('Original prompt'));
    expect(screen.queryByText('Regenerated answer')).not.toBeInTheDocument();
    await waitFor(() => {
      const threads = loadChatWorkspace().threads;
      expect(threads.find((item) => item.id === 'seeded')?.messages.length).toBe(4);
      expect(threads.some((item) => item.messages.at(-1)?.content === 'Regenerated answer')).toBe(true);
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

  it('waits for native project workspace info before regenerating a project branch so file tools and instructions stay intact', async () => {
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
    let resolveBranchInfo!: (info: ChatWorkspaceInfo) => void;
    vi.mocked(chatTools.chatWorkspaceUse).mockImplementation(async (id, projectId) => {
      branchId = id;
      return { ...workspaceInfo, projectId };
    });
    vi.mocked(chatTools.chatWorkspaceInfo).mockImplementation((id) => {
      if (id === source.id) return Promise.resolve(workspaceInfo);
      return new Promise<ChatWorkspaceInfo>((resolve) => { resolveBranchInfo = resolve; });
    });
    vi.mocked(getChatPersonalization).mockImplementation(async (threadId) => ({
      instructions: threadId === branchId
        ? [{ source: 'project', path: 'C:\\work\\repo\\AGENTS.md', exists: true, content: 'Follow repository conventions strictly.', revision: 'synthetic-rev' }]
        : [],
      skills: [],
      warnings: [],
      skill_warnings: [],
    }));
    vi.mocked(api.chatStream).mockImplementationOnce(async (_u, _k, _m, _msgs, _s, onDelta) => {
      onDelta({ content: 'Branch regenerated' });
      return 'Branch regenerated';
    });

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Regenerate' }));

    await waitFor(() => {
      expect(branchId).not.toBe('');
      expect(chatTools.chatWorkspaceUse).toHaveBeenCalledWith(branchId, 'proj-1');
      expect(chatTools.chatWorkspaceInfo).toHaveBeenCalledWith(branchId);
    });
    expect(api.chatStream).not.toHaveBeenCalled();

    await act(async () => { resolveBranchInfo(workspaceInfo); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(1));

    const [, , , sentMessages, sentSampling] = vi.mocked(api.chatStream).mock.calls[0]!;
    const toolNames = (sentSampling.tools ?? []).map((tool) => tool.function.name);
    expect(toolNames).toEqual(expect.arrayContaining([
      'aiolm_read_file',
      'aiolm_write_file',
      'aiolm_edit_file',
      'aiolm_run_command',
    ]));
    expect(getChatPersonalization).toHaveBeenCalledWith(branchId);
    expect(sentMessages[0]?.role).toBe('system');
    expect(sentMessages[0]?.content).toContain('Follow repository conventions strictly.');
    await waitFor(() => {
      expect(nativeThreads.get('proj-source')?.messages).toEqual(source.messages);
      expect(nativeThreads.get(branchId)?.branchOf).toBe('proj-source');
      expect(nativeThreads.get(branchId)?.projectId).toBe('proj-1');
    });
  });

  it('restores the source thread sessionId before regenerating a project branch', async () => {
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
      ...createChatThread(100, 'proj-session-source', 'Work session chat'),
      projectId: 'proj-1',
      sessionId: 'work',
      messages: [
        { role: 'user', content: 'Question on work session' },
        { role: 'assistant', content: 'Original work answer' },
      ],
    };
    const defaultStore: AppStore = {
      ...createTestStore({ active_model: 'default.gguf' }),
      status: {
        state: 'running',
        url: 'http://127.0.0.1:8080',
        api_key: 'default-key',
        model: 'default.gguf',
        engine: {
          provider: 'llama.cpp',
          runtime_id: 'synthetic',
          upstream_model: 'default.gguf',
          modalities: { text: true, image: false, audio: false, video: false },
          tasks: ['generate'],
          chat_supported: true,
          tools_auto: true,
          tool_parser: true,
          request_fields: {},
        },
      },
    };
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(true);
    nativeThreads.set(source.id, source);
    localStorage.setItem('aiolm.chat-storage.v1', 'native');
    localStorage.setItem('aiolm.chat-active-thread.v1', source.id);
    vi.mocked(chatTools.chatProjects).mockResolvedValue([project]);
    vi.mocked(chatTools.chatWorkspaceUse).mockImplementation(async (_id, projectId) => ({ ...workspaceInfo, projectId }));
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
    vi.mocked(api.chatStream).mockImplementationOnce(async (_u, _k, _m, _msgs, _s, onDelta) => {
      onDelta({ content: 'Work regenerated' });
      return 'Work regenerated';
    });

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={defaultStore} preferences={prefs} preferredSessionId="default" /></I18nProvider>);
    await waitFor(() => expect(screen.getByLabelText('Loaded sessions')).toHaveTextContent('work.gguf'));
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));

    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.chatStream).mock.calls[0]?.slice(0, 3)).toEqual([
      'http://127.0.0.1:8091',
      'work-key',
      'models/work.gguf',
    ]);
    expect(api.serverActivity).toHaveBeenCalledWith('start', 'work');
    expect(api.serverActivity).not.toHaveBeenCalledWith('start', 'default');
  });

  it('clears pending regenerate when switching away before workspace load finishes', async () => {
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
      ...createChatThread(200, 'proj-src', 'Source chat'),
      projectId: 'proj-1',
      messages: [
        { role: 'user', content: 'Question' },
        { role: 'assistant', content: 'Answer' },
      ],
    };
    const other: ChatThread = {
      ...createChatThread(100, 'other', 'Other chat'),
      messages: [
        { role: 'user', content: 'Other question' },
        { role: 'assistant', content: 'Other answer' },
      ],
    };
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(true);
    nativeThreads.set(source.id, source);
    nativeThreads.set(other.id, other);
    localStorage.setItem('aiolm.chat-storage.v1', 'native');
    localStorage.setItem('aiolm.chat-active-thread.v1', source.id);
    vi.mocked(chatTools.chatProjects).mockResolvedValue([project]);

    let branchId = '';
    let resolveBranchInfo!: (info: ChatWorkspaceInfo) => void;
    vi.mocked(chatTools.chatWorkspaceUse).mockImplementation(async (id, projectId) => {
      branchId = id;
      return { ...workspaceInfo, projectId };
    });
    vi.mocked(chatTools.chatWorkspaceInfo).mockImplementation((id) => {
      if (id === source.id) return Promise.resolve(workspaceInfo);
      return new Promise<ChatWorkspaceInfo>((resolve) => { resolveBranchInfo = resolve; });
    });

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Regenerate' }));
    await waitFor(() => expect(chatTools.chatWorkspaceInfo).toHaveBeenCalledWith(branchId));

    const sidebar = screen.getByRole('complementary', { name: 'Conversations' });
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Other chat' }));
    await screen.findByRole('heading', { name: 'Other chat' });

    await act(async () => { resolveBranchInfo(workspaceInfo); });
    const branchRow = within(sidebar).getAllByRole('button', { name: 'Source chat' })
      .find((button) => within(button).queryByText('Branched') !== null);
    expect(branchRow).toBeDefined();
    fireEvent.click(branchRow!);
    await screen.findByText('Branched', { selector: '.chat-title-branch' });
    await act(async () => { await Promise.resolve(); });
    expect(api.chatStream).not.toHaveBeenCalled();
  });

  it('drops pending regenerate once workspace load finishes while the model is stopped', async () => {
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
      ...createChatThread(100, 'proj-src-stopped', 'Source chat'),
      projectId: 'proj-1',
      messages: [
        { role: 'user', content: 'Question' },
        { role: 'assistant', content: 'Answer' },
      ],
    };
    const stoppedStore: AppStore = {
      ...createTestStore({ active_model: 'C:/models/chat.gguf' }),
      status: { state: 'stopped' },
    };
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(true);
    nativeThreads.set(source.id, source);
    localStorage.setItem('aiolm.chat-storage.v1', 'native');
    localStorage.setItem('aiolm.chat-active-thread.v1', source.id);
    vi.mocked(chatTools.chatProjects).mockResolvedValue([project]);

    let branchId = '';
    let resolveBranchInfo!: (info: ChatWorkspaceInfo) => void;
    vi.mocked(chatTools.chatWorkspaceUse).mockImplementation(async (id, projectId) => {
      branchId = id;
      return { ...workspaceInfo, projectId };
    });
    vi.mocked(chatTools.chatWorkspaceInfo).mockImplementation((id) => {
      if (id === source.id) return Promise.resolve(workspaceInfo);
      return new Promise<ChatWorkspaceInfo>((resolve) => { resolveBranchInfo = resolve; });
    });

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    const view = render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Regenerate' }));
    await waitFor(() => expect(chatTools.chatWorkspaceInfo).toHaveBeenCalledWith(branchId));

    view.rerender(<I18nProvider initialLocale="en"><ChatPanel store={stoppedStore} preferences={prefs} /></I18nProvider>);
    await act(async () => { resolveBranchInfo(workspaceInfo); });
    expect(await screen.findByText('No model loaded — select a model and load it')).toBeInTheDocument();

    view.rerender(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    await act(async () => { await Promise.resolve(); });
    expect(api.chatStream).not.toHaveBeenCalled();
  });

  it('waits for autoSelectSessionId fallback to work when regenerating a project branch without sessionId and default is stopped', async () => {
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
      ...createChatThread(100, 'proj-auto-work', 'Auto session chat'),
      projectId: 'proj-1',
      messages: [
        { role: 'user', content: 'Question without saved session' },
        { role: 'assistant', content: 'Original answer' },
      ],
    };
    const stoppedStore: AppStore = {
      ...createTestStore({ active_model: 'default.gguf' }),
      status: { state: 'stopped' },
    };
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(true);
    nativeThreads.set(source.id, source);
    localStorage.setItem('aiolm.chat-storage.v1', 'native');
    localStorage.setItem('aiolm.chat-active-thread.v1', source.id);
    vi.mocked(chatTools.chatProjects).mockResolvedValue([project]);
    vi.mocked(chatTools.chatWorkspaceUse).mockImplementation(async (_id, projectId) => ({ ...workspaceInfo, projectId }));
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
    vi.mocked(api.chatStream).mockImplementationOnce(async (_u, _k, _m, _msgs, _s, onDelta) => {
      onDelta({ content: 'Auto work regenerated' });
      return 'Auto work regenerated';
    });

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    render(<I18nProvider initialLocale="en"><ChatPanel store={stoppedStore} preferences={prefs} /></I18nProvider>);
    await waitFor(() => expect(screen.getByLabelText('Loaded sessions')).toHaveTextContent('work.gguf'));
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));

    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(1));
    const [, , , , sentSampling] = vi.mocked(api.chatStream).mock.calls[0]!;
    expect(vi.mocked(api.chatStream).mock.calls[0]?.slice(0, 3)).toEqual([
      'http://127.0.0.1:8091',
      'work-key',
      'models/work.gguf',
    ]);
    expect((sentSampling.tools ?? []).map((tool) => tool.function.name)).toEqual(expect.arrayContaining([
      'aiolm_read_file',
      'aiolm_write_file',
      'aiolm_edit_file',
      'aiolm_run_command',
    ]));
    expect(api.serverActivity).toHaveBeenCalledWith('start', 'work');
    expect(api.serverActivity).not.toHaveBeenCalledWith('start', 'default');
  });

  it('waits for sessionList to load when default is stopped before running pending regenerate on work session', async () => {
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
      ...createChatThread(100, 'proj-wait-sessions', 'Waiting sessions chat'),
      projectId: 'proj-1',
      messages: [
        { role: 'user', content: 'Question while sessions load' },
        { role: 'assistant', content: 'Original answer' },
      ],
    };
    const stoppedStore: AppStore = {
      ...createTestStore({ active_model: 'C:/models/chat.gguf' }),
      status: { state: 'stopped' },
    };
    const workSession = {
      id: 'work',
      name: 'Work',
      state: 'running' as const,
      url: 'http://127.0.0.1:8091',
      api_key: 'work-key',
      model: 'models/work.gguf',
      engine: {
        provider: 'llama.cpp' as const,
        runtime_id: 'synthetic',
        upstream_model: 'models/work.gguf',
        modalities: { text: true, image: false, audio: false, video: false },
        tasks: ['generate' as const],
        chat_supported: true,
        tools_auto: true,
        tool_parser: true,
        request_fields: {},
      },
    };
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(true);
    nativeThreads.set(source.id, source);
    localStorage.setItem('aiolm.chat-storage.v1', 'native');
    localStorage.setItem('aiolm.chat-active-thread.v1', source.id);
    vi.mocked(chatTools.chatProjects).mockResolvedValue([project]);

    let branchId = '';
    let resolveBranchInfo!: (info: ChatWorkspaceInfo) => void;
    let resolveSessionList!: (sessions: Array<typeof workSession>) => void;
    vi.mocked(api.sessionList).mockImplementation(() => new Promise((resolve) => {
      resolveSessionList = resolve;
    }));
    vi.mocked(chatTools.chatWorkspaceUse).mockImplementation(async (id, projectId) => {
      branchId = id;
      return { ...workspaceInfo, projectId };
    });
    vi.mocked(chatTools.chatWorkspaceInfo).mockImplementation((id) => {
      if (id === source.id) return Promise.resolve(workspaceInfo);
      return new Promise<ChatWorkspaceInfo>((resolve) => { resolveBranchInfo = resolve; });
    });
    vi.mocked(api.chatStream).mockImplementationOnce(async (_u, _k, _m, _msgs, _s, onDelta) => {
      onDelta({ content: 'Deferred work regenerated' });
      return 'Deferred work regenerated';
    });

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    const view = render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Regenerate' }));
    await waitFor(() => expect(chatTools.chatWorkspaceInfo).toHaveBeenCalledWith(branchId));

    view.rerender(<I18nProvider initialLocale="en"><ChatPanel store={stoppedStore} preferences={prefs} /></I18nProvider>);
    await act(async () => { resolveBranchInfo(workspaceInfo); });
    await act(async () => { await Promise.resolve(); });
    expect(api.chatStream).not.toHaveBeenCalled();
    expect(screen.queryByText('No model loaded — select a model and load it')).not.toBeInTheDocument();

    await act(async () => { resolveSessionList([workSession]); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.chatStream).mock.calls[0]?.slice(0, 3)).toEqual([
      'http://127.0.0.1:8091',
      'work-key',
      'models/work.gguf',
    ]);
    expect(api.serverActivity).toHaveBeenCalledWith('start', 'work');
    expect(api.serverActivity).not.toHaveBeenCalledWith('start', 'default');
  });

  it('cancels pending regenerate and shows an error when branch chatWorkspaceInfo rejects', async () => {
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
      ...createChatThread(100, 'proj-info-fail', 'Workspace error chat'),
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
    vi.mocked(chatTools.chatWorkspaceUse).mockImplementation(async (_id, projectId) => ({ ...workspaceInfo, projectId }));
    vi.mocked(chatTools.chatWorkspaceInfo).mockImplementation((id) => {
      if (id === source.id) return Promise.resolve(workspaceInfo);
      return Promise.reject(new Error('Synthetic workspace info failure'));
    });

    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    const view = render(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Regenerate' }));

    expect(await screen.findByText('Synthetic workspace info failure')).toBeInTheDocument();
    expect(api.chatStream).not.toHaveBeenCalled();

    view.rerender(<I18nProvider initialLocale="en"><ChatPanel store={runningStore()} preferences={prefs} /></I18nProvider>);
    await act(async () => { await Promise.resolve(); });
    expect(api.chatStream).not.toHaveBeenCalled();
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

    const toggle = container.querySelector<HTMLButtonElement>('.chat-thread-toggle');
    expect(toggle).not.toBeNull();
    fireEvent.click(toggle!);
    const backdrop = container.querySelector<HTMLDivElement>('.chat-thread-backdrop');
    expect(backdrop).not.toBeNull();
    expect(container.querySelector('.chat-thread-sidebar')?.className).toContain('is-open');

    fireEvent.click(backdrop!);
    expect(container.querySelector('.chat-thread-backdrop')).toBeNull();
    expect(container.querySelector('.chat-thread-sidebar')?.className).not.toContain('is-open');
  });
});
