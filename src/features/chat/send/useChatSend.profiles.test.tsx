import { useRef, useState } from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../../../shared/api/index';
import { buildChatRequestBody } from '../../../shared/api/chat';
import { emptyProfileLibrary, profileTargetKey, type ProfileApplication } from '../../../shared/config/settingsProfiles';
import { createTestStore } from '../../../testing/appStore';
import { defined } from '../../../testing/assertDefined';
import { requestProfileFromApplication } from '../../model-settings/profiles/profileEditor';
import { createChatThread } from '../history/chatWorkspace';
import type { ChatHistoryMessage } from '../../../shared/api/conversationTypes';
import type { DocumentAttachment, ImageAttachment } from '../../../shared/api/mediaTypes';
import { useChatSend } from './useChatSend';
import type { ChatPhase } from './chatSendTypes';

vi.mock('../../../shared/api/index', () => ({ chatStream: vi.fn(async () => 'Response'), serverActivity: vi.fn(async () => undefined) }));

type Options = Parameters<typeof useChatSend>[0];
const model = 'models/example.gguf';
function appliedConfig() {
  const library = emptyProfileLibrary();
  library.legacy_imported = true;
  library.entries = [{ id: 'shared', name: 'Shared instruction', scope: 'global', revision: 2, settings: {}, system_prompt: 'A later edit to the shared profile' }];
  const application: ProfileApplication = { model, profile_id: 'shared', profile_name: 'Shared instruction', profile_revision: 1, settings: { temperature: 0.2 }, system_prompt: 'Copied default instruction' };
  library.applied[profileTargetKey(model)] = application;
  library.applied[profileTargetKey(model, 'writing')] = { ...application, system_prompt: 'Copied writing instruction' };
  return { active_model: model, settings_profiles: library };
}
function setup(overrides: Partial<Options> = {}) {
  const store = createTestStore(appliedConfig());
  return renderHook(() => {
    const [msgs, setMsgs] = useState<ChatHistoryMessage[]>([]);
    const [input, setInput] = useState('Hello');
    const [phase, setPhase] = useState<ChatPhase>('idle');
    const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
    const [documents, setDocuments] = useState<DocumentAttachment[]>([]);
    const atBottomRef = useRef(true);
    return useChatSend({
      store, effectiveConfig: store.cfg, sessionId: 'default', baseUrl: 'http://127.0.0.1:8080', apiKey: '', model,
      activeThread: createChatThread(), msgs, setMsgs, input, setInput, phase, setPhase, attachments, setAttachments,
      documents, setDocuments, atBottomRef, mcpDefinitions: [], mcpEntryByFunctionName: new Map(), ...overrides,
    });
  });
}
function systemPrompt() {
  return defined(vi.mocked(api.chatStream).mock.calls[0])[3].find(message => message.role === 'system')?.content;
}

describe('chat profile application', () => {
  beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); });
  it('uses the conversation media order for both attached history and the new request, including Retry', async () => {
    const image: ImageAttachment = { name: 'synthetic.png', dataUrl: 'data:image/png;base64,AA==', kind: 'image' };
    const messages: ChatHistoryMessage[] = [{ role: 'user', content: 'Earlier', images: [image] }, { role: 'assistant', content: 'Earlier answer' }];
    vi.mocked(api.chatStream).mockRejectedValueOnce(new Error('synthetic interruption'));
    const { result } = setup({ activeThread: { ...createChatThread(), mediaBeforeText: true }, msgs: messages, attachments: [image] });
    await act(async () => { await result.current.send(); });
    const initial = structuredClone(defined(vi.mocked(api.chatStream).mock.calls[0])[3]);
    for (const message of initial.filter(item => item.role === 'user')) {
      expect(message.content).toEqual([{ type: 'image_url', image_url: { url: image.dataUrl } }, { type: 'text', text: expect.any(String) as unknown }]);
    }
    await act(async () => { await result.current.send(true); });
    expect(defined(vi.mocked(api.chatStream).mock.calls[1])[3]).toEqual(initial);
  });
  it('inherits the copied target prompt for a new conversation while later profile edits stay separate', async () => {
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    expect(systemPrompt()).toBe('Copied default instruction');
  });
  it('uses the named session application rather than the default target', async () => {
    const { result } = setup({ sessionId: 'writing' });
    await act(async () => { await result.current.send(); });
    expect(systemPrompt()).toBe('Copied writing instruction');
  });
  it('preserves an existing conversation instruction', async () => {
    const { result } = setup({ activeThread: { ...createChatThread(), systemPrompt: 'Keep this conversation instruction' } });
    await act(async () => { await result.current.send(); });
    expect(systemPrompt()).toBe('Keep this conversation instruction');
  });
  it('uses the running snapshot supplied by the target provider', async () => {
    const modelProfile = requestProfileFromApplication({ model, settings: {}, system_prompt: 'Current running instruction' });
    const { result } = setup({ modelProfile });
    await act(async () => { await result.current.send(); });
    expect(systemPrompt()).toBe('Current running instruction');
  });
  it('does not consult a saved profile when the target has no applied prompt', async () => {
    const { result } = setup({ modelProfile: null });
    await act(async () => { await result.current.send(); });
    expect(systemPrompt()).toBe('You are a helpful assistant.');
  });
  it('omits automatic guidance only when the conversation explicitly disables it', async () => {
    const { result } = setup({ modelProfile: null, activeThread: { ...createChatThread(), useDefaultSystemPrompt: false } });
    await act(async () => { await result.current.send(); });
    expect(systemPrompt()).toBeUndefined();
    expect(defined(vi.mocked(api.chatStream).mock.calls[0])[3]).toEqual([{ role: 'user', content: 'Hello' }]);
  });
  it('keeps explicit profile instructions when automatic guidance is disabled', async () => {
    const { result } = setup({ activeThread: { ...createChatThread(), useDefaultSystemPrompt: false } });
    await act(async () => { await result.current.send(); });
    expect(systemPrompt()).toBe('Copied default instruction');
  });
  it('keeps explicit conversation instructions when automatic guidance is disabled', async () => {
    const { result } = setup({ activeThread: { ...createChatThread(), systemPrompt: 'Keep these instructions.', useDefaultSystemPrompt: false } });
    await act(async () => { await result.current.send(); });
    expect(systemPrompt()).toBe('Keep these instructions.');
  });
  it('bounds vLLM output by its selected context without changing saved options', async () => {
    const cfg = createTestStore().cfg!;
    const options = { max_model_len: 128, max_tokens: 2048, temperature: 0.4 };
    const engine: api.EngineInfo = { provider: 'vllm', runtime_id: 'synthetic-metal', upstream_model: 'served-model',
      modalities: { text: true, image: false, audio: false, video: false }, tasks: ['generate'], request_fields: {} };
    const { result } = setup({ effectiveConfig: { ...cfg, active_provider: 'vllm', provider_options: { vllm: options } }, engine });
    await act(async () => { await result.current.send(); });
    const [, , model, messages, sampling] = defined(vi.mocked(api.chatStream).mock.calls[0]);
    const body = buildChatRequestBody(model, messages, sampling);
    expect(body.max_tokens).toBeGreaterThan(0);
    expect(body.max_tokens).toBeLessThan(128);
    expect(body.temperature).toBe(0.4);
    expect(body).not.toHaveProperty('max_tokens_limit');
    expect(options.max_tokens).toBe(2048);
  });
});
