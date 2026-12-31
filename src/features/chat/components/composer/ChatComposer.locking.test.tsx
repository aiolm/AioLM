import { useEffect, useState, type ComponentProps } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/shared/i18n/i18n';
import * as api from '@/shared/api/index';
import { useChatMcpTools } from '../../hooks/conversation/useChatMcpTools';
import ChatComposer from './ChatComposer';

vi.mock('@/shared/api/index', () => ({ mcpListServers: vi.fn(), mcpListTools: vi.fn() }));

function props(): ComponentProps<typeof ChatComposer> {
  return {
    contextWarning: null, contextSources: [], mcpCatalog: [{ serverId: 'catalog', serverName: 'Catalog', tool: { name: 'lookup', input_schema: {} } }],
    selectedMcpTools: ['catalog:lookup'], toggleMcpTool: vi.fn(), loadingMcpTools: false, refreshMcpTools: vi.fn(), mcpDefinitions: [],
    pendingToolCall: null, toolCallInProgress: false, onApproveTool: vi.fn(), onRejectTool: vi.fn(), attachments: [], onRemoveAttachment: vi.fn(), attachmentStatus: 'idle',
    documents: [], onRemoveDocument: vi.fn(), input: 'Next question', setInput: vi.fn(), onKeyDown: vi.fn(), disabled: false, phase: 'idle',
    onAddAttachment: vi.fn(), onStop: vi.fn(), aborting: false, onSend: vi.fn(), canSend: true, msgsLength: 2, responseState: 'complete', ct: key => key,
  };
}

describe('composer turn locks', () => {
  it('replaces bottom action buttons with the model target on the left and keeps Tab completion-only before Enter opens /mcp', () => {
    function Harness() {
      const [input, setInput] = useState('/mc');
      const options = props();
      return (
        <ChatComposer
          {...options}
          mcpCatalogLoaded
          input={input}
          setInput={setInput}
          toggleMcpTool={options.toggleMcpTool}
          refreshMcpTools={options.refreshMcpTools}
          onSend={options.onSend}
          skills={{
            native: true,
            catalog: [],
            warnings: [],
            loadError: null,
            loading: false,
            loaded: true,
            selectedSkillIds: [],
            onToggleSkill: vi.fn(),
            onRefresh: vi.fn(),
            pt: key => key,
          }}
        />
      );
    }
    const toggleMcpTool = vi.fn();
    const onSend = vi.fn();
    function InteractiveHarness() {
      const [input, setInput] = useState('/mc');
      const base = props();
      return (
        <ChatComposer
          {...base}
          mcpCatalogLoaded
          input={input}
          setInput={setInput}
          toggleMcpTool={toggleMcpTool}
          onSend={onSend}
          skills={{
            native: true,
            catalog: [],
            warnings: [],
            loadError: null,
            loading: false,
            loaded: true,
            selectedSkillIds: [],
            onToggleSkill: vi.fn(),
            onRefresh: vi.fn(),
            pt: key => key,
          }}
        />
      );
    }
    void Harness;
    render(<I18nProvider initialLocale="en"><InteractiveHarness /></I18nProvider>);
    expect(screen.getByRole('button', { name: 'attachFile' })).toBeEnabled();
    expect(screen.queryByText('mcpTools')).not.toBeInTheDocument();
    expect(screen.queryByText('skills')).not.toBeInTheDocument();

    const composer = screen.getByRole('textbox', { name: 'chatMessage' });
    composer.focus();
    fireEvent.keyDown(composer, { key: 'Tab' });
    expect(composer).toHaveValue('/mcp');
    expect(screen.queryByRole('listbox', { name: 'MCP tools' })).not.toBeInTheDocument();

    fireEvent.keyDown(composer, { key: 'Enter' });
    const listbox = screen.getByRole('listbox', { name: 'MCP tools' });
    expect(listbox).toBeInTheDocument();
    expect(composer).toHaveFocus();
    expect(within(listbox.closest('.chat-cli-palette') as HTMLElement).queryByRole('button')).not.toBeInTheDocument();
    fireEvent.change(composer, { target: { value: 'look' } });
    fireEvent.click(within(listbox).getByRole('option', { name: 'Catalog · lookup' }));
    expect(toggleMcpTool).toHaveBeenCalledWith('catalog:lookup');
    fireEvent.keyDown(composer, { key: 'Escape' });
    expect(screen.queryByRole('listbox', { name: 'MCP tools' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    expect(onSend).toHaveBeenCalledOnce();
  });

  it('closes an open trigger palette when the turn locks and reopens it once idle', () => {
    const options = props();
    const view = render(<I18nProvider initialLocale="en"><ChatComposer {...options} input="/mcp" /></I18nProvider>);
    expect(screen.getByRole('listbox', { name: 'Chat commands' })).toBeInTheDocument();
    view.rerender(<I18nProvider initialLocale="en"><ChatComposer {...options} input="/mcp" phase="preparing" /></I18nProvider>);
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'chatMessage' })).toHaveValue('/mcp');
    view.rerender(<I18nProvider initialLocale="en"><ChatComposer {...options} input="/mcp" phase="idle" /></I18nProvider>);
    expect(screen.getByRole('listbox', { name: 'Chat commands' })).toBeInTheDocument();
  });

  it('names the approval by who runs the tool', () => {
    const options = props();
    options.pendingToolCall = { kind: 'builtin', toolName: 'aiolm_read_file', argumentsValue: { path: 'a.txt' },
      request: { access: 'read', path: '/work/a.txt', outside: false, exists: true, mode: 'ask' },
      call: { id: 'call-1', type: 'function', function: { name: 'aiolm_read_file', arguments: '{"path":"a.txt"}' } } };
    render(<I18nProvider initialLocale="en"><ChatComposer {...options} /></I18nProvider>);
    expect(screen.getByRole('status')).toHaveTextContent('toolApprovalRequired');
  });

  it('keeps the draft editable but locks tool and attachment changes during approval while preserving the approval actions', () => {
    const options = props();
    options.selectedMcpTools = ['catalog:lookup', 'offline:remember'];
    options.pendingToolCall = { serverId: 'catalog', serverName: 'Catalog', toolName: 'lookup', argumentsValue: {},
      call: { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{}' } } };
    const view = render(<I18nProvider initialLocale="en"><ChatComposer {...options} input="/mcp" /></I18nProvider>);
    expect(screen.getByRole('textbox', { name: 'chatMessage' })).toBeEnabled();
    expect(screen.getByRole('textbox', { name: 'chatMessage' })).toHaveValue('/mcp');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    for (const name of ['send', 'loadMcpTools']) expect(screen.getByRole('button', { name })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'approveTool' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'rejectTool' })).toBeEnabled();
    expect(screen.getByRole('status')).toHaveTextContent('mcpApprovalRequired');
    expect(screen.getByRole('status')).not.toHaveTextContent('responseReady');
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    fireEvent.click(screen.getByRole('button', { name: 'loadMcpTools' }));
    expect(screen.getByRole('button', { name: 'attachFile' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'attachFile' }));
    expect(options.onSend).not.toHaveBeenCalled();
    expect(options.onAddAttachment).not.toHaveBeenCalled();
    expect(options.refreshMcpTools).not.toHaveBeenCalled();
    const removeTool = screen.getByRole('button', { name: 'Remove MCP tool: remember' });
    expect(removeTool).toBeDisabled();
    fireEvent.click(removeTool);
    expect(options.toggleMcpTool).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'approveTool' }));
    expect(options.onApproveTool).toHaveBeenCalledOnce();

    view.rerender(<I18nProvider initialLocale="en"><ChatComposer {...options} pendingToolCall={null} /></I18nProvider>);
    expect(screen.getByRole('textbox', { name: 'chatMessage' })).toBeEnabled();
    expect(screen.getByRole('textbox', { name: 'chatMessage' })).toHaveValue('Next question');
    expect(screen.getByRole('button', { name: 'send' })).toBeEnabled();
  });

  it('opens the file picker from the + button placed before the model picker instead of a /attach command', () => {
    const options = props();
    const sessionTarget = { label: 'Model session', value: 'a', onChange: vi.fn(), options: [{ id: 'a', label: 'Model A' }] };
    render(<I18nProvider initialLocale="en"><ChatComposer {...options} input="/att" sessionTarget={sessionTarget} /></I18nProvider>);
    const commands = screen.getByRole('listbox', { name: 'Chat commands' });
    expect(within(commands).queryByRole('option', { name: /\/attach/ })).not.toBeInTheDocument();

    const attachButton = screen.getByRole('button', { name: 'attachFile' });
    const tools = attachButton.closest('.chat-composer-tools') as HTMLElement;
    expect(tools.firstElementChild).toBe(attachButton);
    expect(attachButton.nextElementSibling).toHaveClass('chat-session-target');
    fireEvent.click(attachButton);
    expect(options.onAddAttachment).toHaveBeenCalledOnce();
  });

  it('disables pending media and document removal buttons while preparing or awaiting approval', () => {
    const options = props();
    options.attachments = [{ name: 'photo.png', dataUrl: 'data:image/png;base64,AA==' }];
    options.documents = [{ name: 'notes.md', path: 'notes.md', text: 'Notes' }];
    const view = render(<I18nProvider initialLocale="en"><ChatComposer {...options} phase="preparing" /></I18nProvider>);
    expect(screen.getByRole('button', { name: 'removeAttachment: photo.png' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'removeAttachment: notes.md' })).toBeDisabled();
    view.rerender(<I18nProvider initialLocale="en"><ChatComposer {...options} phase="idle" /></I18nProvider>);
    expect(screen.getByRole('button', { name: 'removeAttachment: photo.png' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'removeAttachment: notes.md' })).toBeEnabled();
  });

  it('keeps input editable and @ attach option blocked while an attachment is still reading', () => {
    const options = props();
    render(<I18nProvider initialLocale="en"><ChatComposer {...options} input="@" attachmentStatus="reading" /></I18nProvider>);
    expect(screen.getByRole('textbox', { name: 'chatMessage' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'send' })).toBeDisabled();
    const attachOption = screen.getByRole('option', { name: '@file…' });
    expect(attachOption).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(attachOption);
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    expect(options.onAddAttachment).not.toHaveBeenCalled();
    expect(options.onSend).not.toHaveBeenCalled();
  });

  it('distinguishes the native tool wait from its follow-up model request while keeping Stop available', () => {
    const options = props();
    const view = render(<I18nProvider initialLocale="en"><ChatComposer {...options} phase="preparing" toolCallInProgress /></I18nProvider>);
    expect(screen.getByRole('status')).toHaveTextContent('waitingMcpTool');
    expect(screen.getByRole('textbox', { name: 'chatMessage' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'stop' }));
    expect(options.onStop).toHaveBeenCalledOnce();
    view.rerender(<I18nProvider initialLocale="en"><ChatComposer {...options} phase="prefill" toolCallInProgress={false} /></I18nProvider>);
    expect(screen.getByRole('textbox', { name: 'chatMessage' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'stop' })).toBeEnabled();
    view.rerender(<I18nProvider initialLocale="en"><ChatComposer {...options} phase="decoding" toolCallInProgress={false} /></I18nProvider>);
    expect(screen.getByRole('textbox', { name: 'chatMessage' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'stop' })).toBeEnabled();
  });

  it('places the compact session target on the left in composer tools before Send actions and locks it with the turn', () => {
    const onChange = vi.fn();
    const sessionTarget = {
      label: 'Model session',
      value: 'default',
      options: [
        { id: 'default', label: 'default.gguf', model: 'models/default.gguf' },
        { id: 'work', label: 'work.gguf', model: 'models/work.gguf' },
      ],
      onChange,
    };
    const options = { ...props(), sessionTarget };
    const view = render(<I18nProvider initialLocale="en"><ChatComposer {...options} /></I18nProvider>);
    const send = screen.getByRole('button', { name: 'send' });
    const toolbar = send.closest('.chat-composer-toolbar') as HTMLElement;
    const tools = toolbar.querySelector('.chat-composer-tools') as HTMLElement;
    const actions = toolbar.querySelector('.chat-send-actions') as HTMLElement;
    const combo = within(tools).getByRole('combobox', { name: 'Model session' });
    expect(combo).toHaveClass('app-custom-select-trigger--sm', 'chat-session-trigger');
    expect(actions).not.toContainElement(combo);
    expect(combo.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    combo.focus();
    fireEvent.click(combo);
    const option = screen.getByRole('option', { name: 'work.gguf' });
    fireEvent.pointerDown(option);
    fireEvent.mouseDown(option);
    fireEvent.mouseUp(option);
    fireEvent.click(option);
    expect(onChange).toHaveBeenCalledExactlyOnceWith('work');
    expect(combo).toHaveFocus();

    view.rerender(<I18nProvider initialLocale="en"><ChatComposer {...options} phase="preparing" /></I18nProvider>);
    expect(screen.getByRole('combobox', { name: 'Model session' })).toBeDisabled();

    view.rerender(<I18nProvider initialLocale="en"><ChatComposer {...options} pendingToolCall={{ serverId: 'catalog', serverName: 'Catalog', toolName: 'lookup', argumentsValue: {}, call: { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{}' } } }} /></I18nProvider>);
    expect(screen.getByRole('combobox', { name: 'Model session' })).toBeDisabled();

    view.rerender(<I18nProvider initialLocale="en"><ChatComposer {...options} sessionTarget={{ ...sessionTarget, disabled: true }} /></I18nProvider>);
    expect(screen.getByRole('combobox', { name: 'Model session' })).toBeDisabled();
  });
});

function ProjectToolComposer({ onSend }: { onSend: (definitions: api.ChatToolDefinition[]) => void }) {
  const mcp = useChatMcpTools();
  const [input, setInput] = useState('');
  const { setSelectedMcpTools } = mcp;
  useEffect(() => {
    setSelectedMcpTools(['catalog:lookup', 'offline:remember', 'removed:archive']);
  }, [setSelectedMcpTools]);
  return <ChatComposer {...props()} {...mcp} input={input} setInput={setInput} refreshMcpTools={() => void mcp.refreshMcpTools()}
    onSend={() => onSend(mcp.mcpDefinitions)} />;
}

it('lets a user resolve stored tool choices, remove one unavailable choice, and recover another on rediscovery', async () => {
  vi.mocked(api.mcpListServers).mockResolvedValue([
    { id: 'catalog', name: 'Catalog', enabled: true, command: 'synthetic', args: [] },
  ]);
  vi.mocked(api.mcpListTools).mockResolvedValue([{ name: 'lookup', input_schema: {} }]);
  const send = vi.fn();
  render(<I18nProvider initialLocale="en"><ProjectToolComposer onSend={send} /></I18nProvider>);
  const selected = within(screen.getByRole('group', { name: 'mcpTools' }));
  expect(within(selected.getByText('lookup').closest('.app-badge') as HTMLElement).getByText('Not loaded')).toBeInTheDocument();
  expect(within(selected.getByText('remember').closest('.app-badge') as HTMLElement).getByText('Not loaded')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  expect(send).toHaveBeenLastCalledWith([]);
  fireEvent.click(screen.getByRole('button', { name: 'loadMcpTools' }));
  await selected.findByText('lookup');
  expect(within(selected.getByText('lookup').closest('.app-badge') as HTMLElement).getByText('Catalog')).toBeInTheDocument();
  expect(within(selected.getByText('remember').closest('.app-badge') as HTMLElement).getByText('Unavailable')).toBeInTheDocument();
  expect(within(selected.getByText('archive').closest('.app-badge') as HTMLElement).getByText('Unavailable')).toBeInTheDocument();
  fireEvent.click(selected.getByRole('button', { name: 'Remove MCP tool: archive' }));
  expect(selected.queryByText('archive')).not.toBeInTheDocument();
  expect(within(selected.getByText('remember').closest('.app-badge') as HTMLElement).getByText('Unavailable')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  expect(send).toHaveBeenLastCalledWith([
    { type: 'function', function: { name: 'catalog__lookup', parameters: {} } },
  ]);
  vi.mocked(api.mcpListServers).mockResolvedValue([
    { id: 'catalog', name: 'Catalog', enabled: true, command: 'synthetic', args: [] },
    { id: 'offline', name: 'Memory', enabled: true, command: 'synthetic', args: [] },
    { id: 'removed', name: 'Archive', enabled: true, command: 'synthetic', args: [] },
  ]);
  vi.mocked(api.mcpListTools).mockImplementation(async serverId => [
    { name: serverId === 'catalog' ? 'lookup' : serverId === 'offline' ? 'remember' : 'archive', input_schema: {} },
  ]);
  await waitFor(() => expect(screen.getByRole('button', { name: 'loadMcpTools' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'loadMcpTools' }));
  await selected.findByText('remember');
  expect(within(selected.getByText('remember').closest('.app-badge') as HTMLElement).getByText('Memory')).toBeInTheDocument();
  expect(selected.queryByText('Archive')).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole('textbox', { name: 'chatMessage' }), { target: { value: '/mcp' } });
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'chatMessage' }), { key: 'Enter' });
  expect(screen.getByRole('option', { name: 'Archive · archive' })).toHaveAttribute('aria-selected', 'false');
  expect(screen.getByRole('option', { name: 'Memory · remember' })).toHaveAttribute('aria-selected', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  expect(send).toHaveBeenLastCalledWith([
    { type: 'function', function: { name: 'catalog__lookup', parameters: {} } },
    { type: 'function', function: { name: 'offline__remember', parameters: {} } },
  ]);
});

it.each([
  ['en', 'Not loaded', 'Unavailable', 'Remove MCP tool'],
  ['ko', '불러오지 않음', '사용할 수 없음', 'MCP 도구 제거'],
  ['ja', '未読み込み', '利用不可', 'MCPツールを削除'],
  ['zh', '尚未加载', '不可用', '移除 MCP 工具'],
] as const)('explains and removes unresolved selections in %s', (locale, notLoaded, unavailable, remove) => {
  const options = { ...props(), locale, mcpCatalog: [], selectedMcpTools: ['missing:lookup', 'other:remember'] };
  const view = render(<I18nProvider initialLocale={locale}><ChatComposer {...options} /></I18nProvider>);
  expect(within(screen.getByText('lookup').closest('.app-badge') as HTMLElement).getByText(notLoaded)).toBeInTheDocument();
  view.rerender(<I18nProvider initialLocale={locale}><ChatComposer {...options} mcpCatalogLoaded /></I18nProvider>);
  expect(within(screen.getByText('lookup').closest('.app-badge') as HTMLElement).getByText(unavailable)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: `${remove}: lookup` }));
  expect(options.toggleMcpTool).toHaveBeenCalledWith('missing:lookup');
  fireEvent.click(screen.getByRole('button', { name: 'loadMcpTools' }));
  expect(options.refreshMcpTools).toHaveBeenCalledOnce();
});
