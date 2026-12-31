import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import * as api from '@/shared/api/index';
import { I18nProvider } from '@/shared/i18n/i18n';
import { createTestStore } from '@/testing/appStore';
import { defined } from '@/testing/assertDefined';
import { buildMcpFunctionNames } from '@/features/mcp/lib/mcpUtils';
import ChatPanel from './Chat';
import { loadChatWorkspace, saveChatWorkspace } from './lib/history/chatHistory';
import { createChatThread } from './lib/history/chatWorkspace';
import type { ChatHistoryMessage, ChatThread } from '@/shared/api/types/conversations';
import { mcpToolDefinition } from './hooks/conversation/useChatMcpTools';
import { chatText } from '@/shared/i18n/chatI18n';
import { PanelFeedbackOutlet, PanelFeedbackProvider } from '@/shared/components/feedback/PanelFeedback';
import ActivityCenter from '@/app/components/centers/ActivityCenter';
import { chooseThreadMenuItem } from './components/sidebar/sidebarTestUtils';

vi.mock('@/shared/state/modelSettingsContext', async (importOriginal) => ({ ...await importOriginal<typeof import('@/shared/state/modelSettingsContext')>(), useModelSettings: () => null }));
vi.mock('@/shared/api/index', () => ({
  isNativeRuntimeAvailable: () => false,
  sessionList: vi.fn(async () => []),
  normalizeSessionList: (value: unknown): unknown[] => Array.isArray(value) ? value : [],
  serverActivity: vi.fn(async () => undefined),
  mcpListServers: vi.fn(),
  mcpListTools: vi.fn(),
  mcpCallTool: vi.fn(),
  mcpCancelToolCall: vi.fn(async () => undefined),
  chatStream: vi.fn(),
}));
vi.mock('@/shared/lib/notifications', () => ({ notifyCompletion: vi.fn(async () => undefined) }));

const streamMock = vi.mocked(api.chatStream);
const server = { id: 'fixture', name: 'Synthetic tools', enabled: true, command: 'synthetic', args: [] };
const slowLookup: api.McpTool = { name: 'slow_lookup', description: 'Synthetic slow archive lookup', input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } };
const otherLookup: api.McpTool = { name: 'other_lookup', description: 'Unrelated synthetic tool', input_schema: { type: 'object', properties: {} } };
const functionName = defined(buildMcpFunctionNames([{ serverId: 'fixture', toolName: 'slow_lookup' }])[0]);
const definition = mcpToolDefinition({ serverId: 'fixture', serverName: 'Synthetic tools', tool: slowLookup }, functionName);
const question = 'Use the lookup tool for synthetic-key.';
const savedRequest: api.ChatMessage[] = [{ role: 'system', content: 'Synthetic system prompt' }, { role: 'user', content: question }];

function savedToolTurn(): ChatHistoryMessage[] {
  return [
    { role: 'user', content: question },
    { role: 'assistant', content: '', reasoning: 'Synthetic reasoning', model: 'synthetic-chat', finishReason: 'tool_calls', toolRound: 'cancelled',
      retry: { version: 1, text: question, images: [], documents: [], history: savedRequest,
        tools: [{ serverId: 'fixture', serverName: 'Synthetic tools', toolName: 'slow_lookup', definition }] } },
  ];
}

async function renderSaved(thread: ChatThread = { ...createChatThread(1, 'saved-tool-turn'), title: 'Saved tool turn', messages: savedToolTurn() }, heading = thread.title, others: ChatThread[] = [], withActivityDrawer = false) {
  saveChatWorkspace({ activeThreadId: thread.id, threads: [thread, ...others] });
  const store = createTestStore({ active_model: '/synthetic/chat-model' });
  store.status = { state: 'running', model: 'synthetic-chat', url: 'http://127.0.0.1:1/v1', api_key: 'synthetic-key' };
  const panel = <ChatPanel store={store} />;
  render(<I18nProvider initialLocale="en">{withActivityDrawer ? <PanelFeedbackProvider>
    {panel}
    <ActivityCenter hasActivity title='Activity' attentionMessage='Check notices' globalError={false}><PanelFeedbackOutlet /></ActivityCenter>
  </PanelFeedbackProvider> : panel}</I18nProvider>);
  await screen.findByRole('heading', { name: heading });
  return { thread, log: within(screen.getByRole('log', { name: 'Conversation' })) };
}

function requestsTool(content = '') {
  streamMock.mockImplementationOnce(async (_url, _key, _model, _messages, _sampling, onDelta) => {
    if (content) onDelta({ content });
    onDelta({ tool_calls: [{ index: 0, id: 'call-retry', name: functionName, arguments: '{"key":"synthetic-key"}' }], finish_reason: 'tool_calls' });
    return content;
  });
}

function answers(text: string) {
  streamMock.mockImplementationOnce(async (_url, _key, _model, _messages, _sampling, onDelta) => {
    onDelta({ content: text });
    return text;
  });
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  streamMock.mockReset();
  vi.mocked(api.mcpListServers).mockResolvedValue([server]);
  vi.mocked(api.mcpListTools).mockResolvedValue([slowLookup, otherLookup]);
});

it('after a restart, offers to reload the tools a saved tool turn used instead of retrying without them, then retries with only those after a fresh approval', async () => {
  const { thread, log } = await renderSaved();
  expect(await log.findByText(/Retry needs the MCP tools offered with this reply, and they are not loaded/)).toBeInTheDocument();
  expect(log.getByText('Synthetic tools')).toBeInTheDocument();
  expect(log.getByText('slow_lookup')).toBeInTheDocument();
  expect(log.queryByRole('button', { name: 'Retry last message' })).not.toBeInTheDocument();
  expect(streamMock).not.toHaveBeenCalled();
  expect(defined(loadChatWorkspace().threads[0]).messages).toEqual(thread.messages);

  fireEvent.click(log.getByRole('button', { name: 'Reload MCP tools for Retry' }));
  const retry = await log.findByRole('button', { name: 'Retry last message' });
  expect(api.mcpListServers).toHaveBeenCalledOnce();
  // Only the reply's own tool is restored; discovery does not choose every listed tool.
  fireEvent.change(screen.getByLabelText('Chat message'), { target: { value: '/mcp' } });
  fireEvent.keyDown(screen.getByLabelText('Chat message'), { key: 'Enter' });
  expect(screen.getByRole('option', { name: 'Synthetic tools · slow_lookup' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('option', { name: 'Synthetic tools · other_lookup' })).toHaveAttribute('aria-selected', 'false');
  fireEvent.keyDown(screen.getByLabelText('Chat message'), { key: 'Escape' });

  requestsTool();
  fireEvent.click(retry);
  const approve = await screen.findByRole('button', { name: 'Approve once' });
  expect(streamMock).toHaveBeenCalledOnce();
  expect(defined(streamMock.mock.calls[0])[3]).toEqual(savedRequest);
  expect(defined(streamMock.mock.calls[0])[4].tools).toEqual([definition]);
  expect(api.mcpCallTool).not.toHaveBeenCalled();

  vi.mocked(api.mcpCallTool).mockResolvedValueOnce({ content: [{ type: 'text', text: 'synthetic-key: amber-0000' }] });
  answers('The archive answered amber-0000.');
  fireEvent.click(approve);
  expect(await log.findByText('The archive answered amber-0000.')).toBeInTheDocument();
  expect(api.mcpCallTool).toHaveBeenCalledExactlyOnceWith('fixture', 'slow_lookup', { key: 'synthetic-key' }, expect.any(String));
  expect(defined(streamMock.mock.calls[1])[3].at(-1)).toEqual({ role: 'tool', tool_call_id: 'call-retry', name: functionName, content: '{"text":"synthetic-key: amber-0000"}' });
});

it('rejects a waiting call with an instruction that reaches the model right after the declined call', async () => {
  const { log } = await renderSaved();
  fireEvent.click(await log.findByRole('button', { name: 'Reload MCP tools for Retry' }));
  requestsTool('I will check the archive.');
  fireEvent.click(await log.findByRole('button', { name: 'Retry last message' }));
  await screen.findByRole('button', { name: 'Approve once' });

  answers('Answered without the lookup.');
  fireEvent.click(screen.getByRole('button', { name: 'Reject and instruct' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'What to do instead' }), { target: { value: 'Answer without the lookup tool' } });
  fireEvent.click(screen.getByRole('button', { name: 'Reject and send' }));

  expect(await log.findByText('Answered without the lookup.')).toBeInTheDocument();
  expect(log.getByText('Answer without the lookup tool')).toBeInTheDocument();
  expect(api.mcpCallTool).not.toHaveBeenCalled();
  const sent = defined(streamMock.mock.calls[1])[3];
  expect(sent.at(-1)).toMatchObject({ role: 'user', content: 'Answer without the lookup tool' });
  const declined = defined(sent.at(-2));
  expect(declined.role).toBe('assistant');
  expect(declined.content).toContain('I will check the archive.');
  expect(declined.content).toContain('declined by the user');
});

it.each(['approve', 'reject'] as const)('keeps a pending tool turn with its conversation while another one is used, then lets the owner %s it', async decision => {
  const other: ChatThread = { ...createChatThread(2, 'other-thread'), title: 'Other conversation',
    messages: [{ role: 'user', content: 'Another question' }, { role: 'assistant', content: 'Finished answer' }] };
  const { thread } = await renderSaved(undefined, undefined, [other], true);
  // Each conversation shows its own log, so it is looked up again after every move.
  const log = () => within(screen.getByRole('log', { name: 'Conversation' }));
  const composer = () => screen.getByRole('textbox', { name: 'Chat message' });
  const openConversation = (title: string) => {
    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
    fireEvent.click(screen.getByRole('button', { name: title }));
    expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
  };
  fireEvent.click(await log().findByRole('button', { name: 'Reload MCP tools for Retry' }));
  fireEvent.change(composer(), { target: { value: 'Unsent owner follow-up' } });
  requestsTool();
  fireEvent.click(await log().findByRole('button', { name: 'Retry last message' }));
  await screen.findByRole('button', { name: 'Approve once' });

  // A blocked action produces a real owner-local error without ending approval.
  fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
  chooseThreadMenuItem(thread.title, 'delete');
  expect(log().getByText(chatText.en.stopCurrentResponseFirst)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: other.title }));
  expect(screen.getByRole('heading', { name: other.title })).toBeInTheDocument();
  expect(log().getByText('Finished answer')).toBeInTheDocument();
  // The other conversation has its own, free composer; the approval stays with its owner.
  expect(screen.queryByRole('button', { name: 'Approve once' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: chatText.en.rejectTool })).not.toBeInTheDocument();
  expect(composer()).toBeEnabled();
  expect(composer()).toHaveValue('');
  expect(screen.queryByText(chatText.en.stopCurrentResponseFirst)).not.toBeInTheDocument();
  expect(within(screen.getByRole('button', { name: thread.title })).getByText('Approval required')).toBeInTheDocument();

  openConversation(thread.title);
  expect(log().getByText(chatText.en.stopCurrentResponseFirst)).toBeInTheDocument();
  expect(composer()).toBeEnabled();
  expect(composer()).toHaveValue('Unsent owner follow-up');
  if (decision === 'approve') {
    // The application's ES2020 library does not expose Promise.withResolvers.
    let finishTool!: (value: unknown) => void;
    vi.mocked(api.mcpCallTool).mockImplementationOnce(() => new Promise(resolve => { finishTool = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Approve once' }));
    await screen.findByText(chatText.en.waitingMcpTool);

    // While the owner's tool runs, the other conversation asks and is answered.
    openConversation(other.title);
    expect(screen.queryByText(chatText.en.waitingMcpTool)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop generation' })).not.toBeInTheDocument();
    answers('Other conversation reply.');
    fireEvent.change(composer(), { target: { value: 'A question meanwhile' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await log().findByText('Other conversation reply.')).toBeInTheDocument();

    openConversation(thread.title);
    expect(screen.getByText(chatText.en.waitingMcpTool)).toBeInTheDocument();
    answers('Owner-only completed answer.');
    await act(async () => { finishTool({ content: [{ type: 'text', text: 'Owner tool result' }] }); });
    expect(await log().findByText('Owner-only completed answer.')).toBeInTheDocument();
    expect(log().queryByText('Other conversation reply.')).not.toBeInTheDocument();
  } else {
    fireEvent.click(screen.getByRole('button', { name: chatText.en.rejectTool }));
    expect(await log().findByText('MCP tool call rejected by the user.')).toBeInTheDocument();
    // Rejecting is the user's choice, so nothing reports a failed request.
    expect(screen.getByText('Tool call rejected')).toBeInTheDocument();
    expect(screen.queryByText(chatText.en.requestFailed)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve once' })).not.toBeInTheDocument();
  }

  openConversation(other.title);
  expect(log().getByText('Finished answer')).toBeInTheDocument();
  expect(log().queryByText('Owner-only completed answer.')).not.toBeInTheDocument();
  expect(log().queryByText('MCP tool call rejected by the user.')).not.toBeInTheDocument();
  expect(composer()).toBeEnabled();
  if (decision === 'approve') {
    expect(log().getByText('Other conversation reply.')).toBeInTheDocument();
    openConversation(thread.title);
    expect(await log().findByText('Owner-only completed answer.')).toBeInTheDocument();
  }
});

it.each([
  ['the server no longer lists the tool', () => vi.mocked(api.mcpListTools).mockResolvedValue([otherLookup])],
  ['the server is disabled', () => vi.mocked(api.mcpListServers).mockResolvedValue([{ ...server, enabled: false }])],
  ['the server was removed', () => vi.mocked(api.mcpListServers).mockResolvedValue([])],
])('explains that Retry is unavailable when %s, and sends nothing', async (_case, arrange) => {
  arrange();
  const { thread, log } = await renderSaved();
  fireEvent.click(await log.findByRole('button', { name: 'Reload MCP tools for Retry' }));
  expect(await log.findByText(/the MCP tools offered with this reply are no longer offered/)).toBeInTheDocument();
  expect(log.getByText('Synthetic tools')).toBeInTheDocument();
  expect(log.getByText('slow_lookup')).toBeInTheDocument();
  expect(log.queryByRole('button', { name: 'Retry last message' })).not.toBeInTheDocument();
  expect(streamMock).not.toHaveBeenCalled();
  expect(defined(loadChatWorkspace().threads[0]).messages).toEqual(thread.messages);
});

it('does not restore a tool whose definition changed since the reply, and explains why', async () => {
  vi.mocked(api.mcpListTools).mockResolvedValue([{ ...slowLookup, description: 'Synthetic slow archive lookup, reworded' }, otherLookup]);
  const { thread, log } = await renderSaved();
  fireEvent.click(await log.findByRole('button', { name: 'Reload MCP tools for Retry' }));
  expect(await log.findByText(/the MCP tools offered with this reply changed since then/)).toBeInTheDocument();
  expect(log.getByText('Synthetic tools')).toBeInTheDocument();
  expect(log.getByText('slow_lookup')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Chat message'), { target: { value: '/mcp' } });
  fireEvent.keyDown(screen.getByLabelText('Chat message'), { key: 'Enter' });
  expect(screen.getByRole('option', { name: 'Synthetic tools · slow_lookup' })).toHaveAttribute('aria-selected', 'false');
  fireEvent.keyDown(screen.getByLabelText('Chat message'), { key: 'Escape' });
  expect(log.queryByRole('button', { name: 'Retry last message' })).not.toBeInTheDocument();
  expect(streamMock).not.toHaveBeenCalled();
  expect(defined(loadChatWorkspace().threads[0]).messages).toEqual(thread.messages);
});

/** Holds the next discovery of the fixture server's tools until the test answers it. */
function deferDiscovery() {
  let answer!: (tools: api.McpTool[]) => void;
  vi.mocked(api.mcpListTools).mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  return async () => {
    await waitFor(() => expect(answer).toBeTypeOf('function'));
    await act(async () => { answer([slowLookup, otherLookup]); });
    await waitFor(() => {
      const load = screen.queryByRole('button', { name: 'Load MCP tools' });
      if (load) expect(load).toBeEnabled();
    });
  };
}

it('does not let a restore started in one conversation select tools after switching to another', async () => {
  const other: ChatThread = { ...createChatThread(2, 'other-thread'), title: 'Other conversation',
    messages: [{ role: 'user', content: 'Another question' }, { role: 'assistant', content: 'Finished answer' }] };
  const saved: ChatThread = { ...createChatThread(1, 'saved-tool-turn'), title: 'Saved tool turn', messages: savedToolTurn() };
  const { log } = await renderSaved(saved, saved.title, [other]);
  const finish = deferDiscovery();
  fireEvent.click(await log.findByRole('button', { name: 'Reload MCP tools for Retry' }));
  fireEvent.click(screen.getByRole('button', { name: 'Other conversation' }));
  await screen.findByRole('heading', { name: 'Other conversation' });
  await finish();
  fireEvent.change(screen.getByLabelText('Chat message'), { target: { value: '/mcp' } });
  fireEvent.keyDown(screen.getByLabelText('Chat message'), { key: 'Enter' });
  expect(screen.getByRole('option', { name: 'Synthetic tools · slow_lookup' })).toHaveAttribute('aria-selected', 'false');
  expect(screen.getByRole('option', { name: 'Synthetic tools · other_lookup' })).toHaveAttribute('aria-selected', 'false');
  fireEvent.keyDown(screen.getByLabelText('Chat message'), { key: 'Escape' });

  // Back in the saved conversation the restore can simply be asked for again.
  fireEvent.click(screen.getByRole('button', { name: 'Saved tool turn' }));
  const savedLog = within(screen.getByRole('log', { name: 'Conversation' }));
  fireEvent.click(await savedLog.findByRole('button', { name: 'Reload MCP tools for Retry' }));
  expect(await savedLog.findByRole('button', { name: 'Retry last message' })).toBeEnabled();
  expect(streamMock).not.toHaveBeenCalled();
});

it('keeps a tool choice the user makes while a restore is pending', async () => {
  const { log } = await renderSaved();
  // A first catalog load selects every tool, so the turn's tool is available at first.
  const composer = screen.getByLabelText('Chat message');
  fireEvent.change(composer, { target: { value: '/mcp' } });
  fireEvent.keyDown(composer, { key: 'Enter' });
  await log.findByRole('button', { name: 'Retry last message' });
  fireEvent.click(screen.getByRole('option', { name: 'Synthetic tools · slow_lookup' }));
  const finish = deferDiscovery();
  fireEvent.click(await log.findByRole('button', { name: 'Reload MCP tools for Retry' }));
  fireEvent.click(screen.getByRole('option', { name: 'Synthetic tools · other_lookup' }));
  await finish();
  expect(screen.getByRole('option', { name: 'Synthetic tools · slow_lookup' })).toHaveAttribute('aria-selected', 'false');
  expect(screen.getByRole('option', { name: 'Synthetic tools · other_lookup' })).toHaveAttribute('aria-selected', 'false');
  expect(log.queryByRole('button', { name: 'Retry last message' })).not.toBeInTheDocument();
  expect(streamMock).not.toHaveBeenCalled();
});

it('shows clipboard copy failures in the visible alert banner and warns when deleting a busy background thread', async () => {
  const other: ChatThread = {
    ...createChatThread(2, 'other-thread'),
    title: 'Other conversation',
    messages: [{ role: 'user', content: 'Question' }, { role: 'assistant', content: 'Copyable reply' }],
  };
  const live: ChatThread = {
    ...createChatThread(1, 'live-thread'),
    title: 'Live streaming thread',
    messages: [],
  };
  let finishStream!: (text: string) => void;
  streamMock.mockImplementationOnce(() => new Promise(resolve => { finishStream = resolve; }));
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockRejectedValueOnce(new Error('Clipboard unavailable')) },
  });
  try {
    saveChatWorkspace({ activeThreadId: live.id, threads: [live, other] });
    const store = createTestStore({ active_model: '/synthetic/chat-model' });
    store.status = { state: 'running', model: 'synthetic-chat', url: 'http://127.0.0.1:1/v1', api_key: 'synthetic-key' };
    render(<I18nProvider initialLocale="en"><ChatPanel store={store} /></I18nProvider>);
    await screen.findByRole('heading', { name: live.title });

    const composer = screen.getByRole('textbox', { name: 'Chat message' });
    fireEvent.change(composer, { target: { value: 'Start background response' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(streamMock).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole('button', { name: 'Conversations' }));
    fireEvent.click(screen.getByRole('button', { name: other.title }));
    await screen.findByRole('heading', { name: other.title });

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Clipboard unavailable/);

    const toggle = screen.getByRole('button', { name: 'Conversations' });
    if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle);
    chooseThreadMenuItem(live.title, 'delete');
    // The busy conversation is off screen, so the one on screen explains the refusal.
    await waitFor(() => expect(screen.getAllByRole('alert').some(alert => alert.textContent?.includes(chatText.en.stopCurrentResponseFirst))).toBe(true));
    expect(screen.getByRole('heading', { name: other.title })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: live.title })).toBeInTheDocument();
  } finally {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
    await act(async () => { finishStream?.(''); });
  }
});

it('ignores Escape in the thread sidebar while an open dialog is active', async () => {
  await renderSaved();
  const toggle = screen.getByRole('button', { name: 'Conversations' });
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const dialog = document.createElement('dialog');
  document.body.appendChild(dialog);
  dialog.showModal();
  try {
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
  } finally {
    dialog.close();
    dialog.remove();
  }
  fireEvent.keyDown(toggle, { key: 'Escape' });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
});
