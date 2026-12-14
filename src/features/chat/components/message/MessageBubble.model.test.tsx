import { render, screen } from '@testing-library/react';
import { defined } from '@/testing/assertDefined';
import { expect, it, vi } from 'vitest';
import MessageBubble from './MessageBubble';
import { loadChatWorkspace, saveChatWorkspace } from '../../lib/history/chatHistory';
import { defaultChatWorkspace } from '../../lib/history/chatWorkspace';
import type { ChatHistoryMessage } from '@/shared/api/types/conversations';

function bubble(message: ChatHistoryMessage) {
  return <MessageBubble message={message} index={0} isLast phase="idle" copied={false} compact={false} locale="ko" onCopy={vi.fn()} />;
}

it('displays the recorded model and icon with a readable filename', () => {
  const { container } = render(bubble({ role: 'assistant', content: 'Answer', model: '/library/community/Qwen-example.gguf' }));
  expect(screen.getByText('Qwen-example.gguf')).toBeVisible();
  expect(screen.getByText('응답 모델:')).toBeInTheDocument();
  expect(container.querySelector('.model-family-icon')).toHaveAttribute('src', '/model-icons/qwen.svg');
  const bubbleEl = container.querySelector('.chat-bubble-assistant')!;
  const modelMeta = container.querySelector('.chat-message-model')!;
  expect(Boolean(bubbleEl.compareDocumentPosition(modelMeta) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
});

it('displays the recorded snapshot model instead of its immutable revision directory', () => {
  const revision = 'a'.repeat(40);
  const { container } = render(bubble({ role: 'assistant', content: 'Answer', model: '/synthetic/cache/models--community--Qwen-model/snapshots/' + revision }));
  expect(screen.getByText('Qwen-model')).toBeVisible();
  expect(container.textContent).not.toContain(revision);
  expect(container.querySelector('.model-family-icon')).toHaveAttribute('src', '/model-icons/qwen.svg');
});

it('labels legacy answers without attributing them to the currently selected model', () => {
  const { rerender } = render(bubble({ role: 'assistant', content: 'Old answer' }));
  expect(screen.getByText('모델 기록 없음')).toBeVisible();
  rerender(bubble({ role: 'user', content: 'Question' }));
  expect(screen.queryByText('모델 기록 없음')).not.toBeInTheDocument();
});

it('preserves different response models through conversation saving and loading', () => {
  const workspace = defaultChatWorkspace(100);
  defined(workspace.threads[0]).messages = [
    { role: 'assistant', content: 'First', model: 'Qwen-example.gguf' },
    { role: 'assistant', content: 'Second', model: 'gemma-example.gguf', interrupted: true },
    { role: 'assistant', content: 'Legacy' },
  ];
  let saved = '';
  const storage = { getItem: () => saved, setItem: (_key: string, value: string) => { saved = value; } };
  saveChatWorkspace(workspace, storage);
  expect(defined(loadChatWorkspace(storage).threads[0]).messages).toEqual(defined(workspace.threads[0]).messages);
});
