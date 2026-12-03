import { useRef, useState } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../../../shared/api/index';
import { createTestStore } from '../../../testing/appStore';
import { defined } from '../../../testing/assertDefined';
import { cancelSessionActivity, sessionHasActivity, waitSessionActivityRelease } from '../../../shared/state/sessionActivity';
import type { ChatHistoryMessage } from '../../../shared/api/conversationTypes'
import type { DocumentAttachment, ImageAttachment } from '../../../shared/api/mediaTypes'
import { useChatSend } from './useChatSend';
import type { ChatMcpTool } from '../useChatMcpTools';
import type { ChatPhase } from './chatSendTypes';

vi.mock('../../../shared/api/index', () => ({
  chatStream: vi.fn(), embedText: vi.fn(), serverActivity: vi.fn(async () => undefined),
}));
vi.mock('../context/documentIndex', () => ({ loadDocumentVectors: vi.fn(async () => null), saveDocumentVectors: vi.fn(async () => undefined) }));
vi.mock('../../../shared/lib/notifications', () => ({ notifyCompletion: vi.fn(async () => undefined) }));

function setup(
  initialDocuments: DocumentAttachment[] = [],
  mcpDefinitions: api.ChatToolDefinition[] = [],
  mcpEntryByFunctionName: Map<string, ChatMcpTool> = new Map(),
) {
  const store = createTestStore();
  return renderHook(() => {
    const [msgs, setMsgs] = useState<ChatHistoryMessage[]>([]);
    const [input, setInput] = useState('Original question');
    const [phase, setPhase] = useState<ChatPhase>('idle');
    const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
    const [documents, setDocuments] = useState(initialDocuments);
    const atBottomRef = useRef(true);
    const send = useChatSend({
      store, effectiveConfig: store.cfg, modelProfile: null, sessionId: 'lifecycle-session',
      baseUrl: 'http://127.0.0.1:8080', apiKey: 'test-key', model: 'model.gguf',
      activeThread: undefined, msgs, setMsgs, input, setInput, phase, setPhase,
      attachments, setAttachments, documents, setDocuments, atBottomRef,
      mcpDefinitions, mcpEntryByFunctionName,
    });
    return { ...send, msgs, setMsgs, phase, documents, input, setInput, attachments, setAttachments };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.chatStream).mockReset();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('chat turn lifecycle', () => {
  it('Stop cancels document embeddings, releases the session, and preserves the unsent input', async () => {
    let requestSignal: AbortSignal | undefined;
    vi.mocked(api.embedText).mockImplementation((_url, _key, _model, _input, signal) => {
      requestSignal = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')), { once: true });
      });
    });
    const document = { name: 'notes.md', path: '/documents/notes.md', text: 'Synthetic context' };
    const { result } = setup([document]);
    let sending!: Promise<void>;
    act(() => { sending = result.current.send(); });
    await waitFor(() => expect(api.embedText).toHaveBeenCalledOnce());
    expect(result.current.phase).toBe('preparing');
    expect(sessionHasActivity('lifecycle-session')).toBe(true);
    await act(async () => { result.current.stop(); await sending; });
    expect(requestSignal?.aborted).toBe(true);
    expect(result.current.phase).toBe('idle');
    expect(result.current.aborting).toBe(false);
    expect(result.current.error).toBeNull();
    expect(result.current.documents).toEqual([document]);
    expect(result.current.input).toBe('Original question');
    expect(result.current.msgs).toEqual([]);
    expect(sessionHasActivity('lifecycle-session')).toBe(false);
    expect(api.chatStream).not.toHaveBeenCalled();
  });

  it('resetting the composer cannot retry a failure from the previous conversation', async () => {
    vi.mocked(api.chatStream).mockRejectedValueOnce(new Error('Connection failed'));
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    expect(result.current.failedRef.current?.text).toBe('Original question');
    // A conversation switch shows the other conversation's messages and resets the composer.
    act(() => { result.current.setMsgs([]); result.current.resetChatState(); });
    expect(result.current.failedRef.current).toBeNull();
    // An unrelated error in the new composer must not recover the old turn.
    act(() => result.current.setError('File attachment failed'));
    await act(async () => { await result.current.send(true); });
    expect(api.chatStream).toHaveBeenCalledOnce();
  });

  it.each(['successful', 'failed'] as const)('preserves a new unsent draft and attachment during a %s retry of the original message', async (retryOutcome) => {
    vi.mocked(api.chatStream)
      .mockRejectedValueOnce(new Error('Original connection failed'))
      .mockImplementationOnce(async (_url, _key, _model, _history, _sampling, onDelta) => {
        if (retryOutcome === 'failed') throw new Error('Retry connection failed');
        onDelta({ content: 'Original answer' });
        return 'Original answer';
      })
      .mockResolvedValueOnce('Next answer');
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    const originalHistory = structuredClone(defined(vi.mocked(api.chatStream).mock.calls[0])[3]);
    expect(result.current.failedRef.current?.text).toBe('Original question');

    const draft = 'A different question for the next turn';
    const attachment: ImageAttachment = { name: 'next-turn.png', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6xkAAAAASUVORK5CYII=' };
    act(() => {
      result.current.setInput(draft);
      result.current.setAttachments([attachment]);
    });
    await act(async () => { await result.current.send(true); });

    expect(api.chatStream).toHaveBeenCalledTimes(2);
    expect(defined(vi.mocked(api.chatStream).mock.calls[1])[3]).toEqual(originalHistory);
    expect(result.current.msgs.filter(message => message.role === 'user')).toEqual([
      expect.objectContaining({ content: 'Original question', images: [] }),
    ]);
    expect(result.current.attachments).toEqual([attachment]);
    expect(result.current.input).toBe(draft);
    expect(result.current.phase).toBe('idle');
    expect(result.current.error).toBe(retryOutcome === 'failed' ? 'Retry connection failed' : null);

    await act(async () => { await result.current.send(); });
    expect(result.current.input).toBe('');
    expect(result.current.attachments).toEqual([]);
    expect(result.current.msgs.filter(message => message.role === 'user')).toHaveLength(2);
    expect(defined(vi.mocked(api.chatStream).mock.calls[2])[3].at(-1)).toMatchObject({
      role: 'user',
      content: [
        { type: 'text', text: draft },
        { type: 'image_url', image_url: { url: attachment.dataUrl } },
      ],
    });
  });

  it('waits for pending serverActivity end before reporting session release complete', async () => {
    let resolveEnd!: () => void;
    vi.mocked(api.serverActivity)
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => new Promise<void>(resolve => { resolveEnd = resolve; }));
    vi.mocked(api.chatStream).mockResolvedValueOnce('Reply');
    const { result } = setup();
    await act(async () => { await result.current.send(); });

    expect(api.serverActivity).toHaveBeenCalledWith('end', 'lifecycle-session');
    let released = false;
    const waiting = waitSessionActivityRelease('lifecycle-session').then(() => { released = true; });
    await Promise.resolve();
    expect(released).toBe(false);

    await act(async () => {
      resolveEnd();
      await waiting;
    });
    expect(released).toBe(true);
  });

  it('releases active server_activity on pagehide during an active turn', async () => {
    let abortSignal: AbortSignal | undefined;
    vi.mocked(api.chatStream).mockImplementationOnce((_url, _key, _model, _history, _sampling, _onDelta, signal) => {
      abortSignal = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    });
    const { result } = setup();
    let sending!: Promise<void>;
    act(() => { sending = result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    expect(sessionHasActivity('lifecycle-session')).toBe(true);

    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
      await sending;
    });

    expect(abortSignal?.aborted).toBe(true);
    expect(sessionHasActivity('lifecycle-session')).toBe(false);
    expect(api.serverActivity).toHaveBeenLastCalledWith('end', 'lifecycle-session');
  });

  it('cancelSessionActivity cleanly interrupts an active stream on manual model unload', async () => {
    let abortSignal: AbortSignal | undefined;
    vi.mocked(api.chatStream).mockImplementationOnce((_url, _key, _model, _history, _sampling, onDelta, signal) => {
      abortSignal = signal;
      onDelta({ content: 'Partial answer' });
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    });
    const { result } = setup();
    let sending!: Promise<void>;
    act(() => { sending = result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    expect(sessionHasActivity('lifecycle-session')).toBe(true);

    await act(async () => {
      expect(cancelSessionActivity('lifecycle-session')).toBe(true);
      await sending;
    });

    expect(abortSignal?.aborted).toBe(true);
    expect(result.current.error).toBeNull();
    expect(result.current.phase).toBe('idle');
    expect(sessionHasActivity('lifecycle-session')).toBe(false);
    expect(api.serverActivity).toHaveBeenLastCalledWith('end', 'lifecycle-session');
    expect(result.current.msgs.at(-1)).toMatchObject({ role: 'assistant', content: 'Partial answer', interrupted: true, failed: false });
  });

  it('cancelSessionActivity clears pending MCP tool approval and releases session activity', async () => {
    const mcpDefinitions: api.ChatToolDefinition[] = [
      { type: 'function', function: { name: 'mcp_demo', description: 'Demo', parameters: { type: 'object', properties: {} } } },
    ];
    const mcpEntryByFunctionName = new Map<string, ChatMcpTool>([[
      'mcp_demo',
      {
        serverId: 'srv-1',
        serverName: 'Demo server',
        tool: { name: 'demo', description: 'Demo', input_schema: { type: 'object', properties: {} } },
      },
    ]]);
    vi.mocked(api.chatStream).mockImplementationOnce(async (_url, _key, _model, _history, _sampling, onDelta) => {
      onDelta({ tool_calls: [{ index: 0, id: 'call-1', name: 'mcp_demo', arguments: '{}' }] });
      return '';
    });

    const { result } = setup([], mcpDefinitions, mcpEntryByFunctionName);
    await act(async () => { await result.current.send(); });
    expect(result.current.pendingToolCall).not.toBeNull();
    expect(sessionHasActivity('lifecycle-session')).toBe(true);

    act(() => {
      expect(cancelSessionActivity('lifecycle-session')).toBe(true);
    });

    expect(result.current.pendingToolCall).toBeNull();
    expect(result.current.phase).toBe('idle');
    expect(sessionHasActivity('lifecycle-session')).toBe(false);
    expect(api.serverActivity).toHaveBeenLastCalledWith('end', 'lifecycle-session');
    expect(result.current.msgs.at(-1)).toMatchObject({ role: 'user', content: 'Original question' });
  });
});
