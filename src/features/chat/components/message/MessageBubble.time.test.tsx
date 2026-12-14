import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import MessageBubble from './MessageBubble';
import { formatMessageTime } from '../../lib/message/messageTime';
import { loadChatWorkspace, saveChatWorkspace } from '../../lib/history/chatHistory';
import { defaultChatWorkspace } from '../../lib/history/chatWorkspace';
import { defined } from '@/testing/assertDefined';
import type { ChatHistoryMessage } from '@/shared/api/types/conversations';

// Local wall-clock times, so the expectations hold in any time zone.
const NOW = new Date(2026, 11, 6, 18, 0).getTime();
const TODAY = new Date(2026, 11, 6, 14, 5).getTime();
const EARLIER_THIS_YEAR = new Date(2026, 2, 9, 9, 30).getTime();
const LAST_YEAR = new Date(2025, 11, 31, 23, 59).getTime();

function bubble(message: ChatHistoryMessage) {
  return <MessageBubble message={message} index={0} isLast phase="idle" copied={false} compact={false} locale="en" onCopy={vi.fn()} />;
}

afterEach(() => vi.useRealTimers());

describe('formatMessageTime', () => {
  it('shows only the time for a message sent today', () => {
    expect(formatMessageTime(TODAY, 'en', NOW)?.short).toBe('2:05 PM');
    // Korean day-period wording depends on the runtime's ICU data, so compare with the runtime's own format.
    expect(formatMessageTime(TODAY, 'ko', NOW)?.short).toBe(new Intl.DateTimeFormat('ko-KR', { hour: 'numeric', minute: '2-digit' }).format(TODAY));
  });

  it('adds the date for an earlier day and the year for an earlier year', () => {
    expect(formatMessageTime(EARLIER_THIS_YEAR, 'en', NOW)?.short).toBe('Mar 9, 9:30 AM');
    expect(formatMessageTime(LAST_YEAR, 'en', NOW)?.short).toBe('Dec 31, 2025, 11:59 PM');
  });

  it('gives the full date and time for the tooltip and an ISO value for the element', () => {
    const label = defined(formatMessageTime(TODAY, 'en', NOW));
    expect(label.full).toContain('December 6, 2026');
    expect(label.iso).toBe(new Date(TODAY).toISOString());
  });

  it('shows nothing for conversations saved before times were recorded or for unreadable values', () => {
    for (const value of [undefined, null, '2026-12-06', Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 9e15]) {
      expect(formatMessageTime(value, 'en', NOW)).toBeNull();
    }
  });
});

describe('message bubble time', () => {
  it('shows when the question was sent and when the reply finished', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const { container, rerender } = render(bubble({ role: 'user', content: 'Question', createdAt: TODAY }));
    const sent = defined(container.querySelector('time'));
    expect(sent).toHaveTextContent('2:05 PM');
    expect(sent).toHaveAttribute('datetime', new Date(TODAY).toISOString());
    expect(sent.getAttribute('title')).toContain('December 6, 2026');

    rerender(bubble({ role: 'assistant', content: 'Answer', model: 'Qwen-example.gguf', createdAt: TODAY }));
    const modelMeta = screen.getByText('2:05 PM').closest('.chat-message-model');
    expect(modelMeta).not.toBeNull();
    const bubbleEl = container.querySelector('.chat-bubble-assistant')!;
    const footerEl = container.querySelector('.chat-message-footer')!;
    expect(Boolean(bubbleEl.compareDocumentPosition(modelMeta!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(modelMeta!.compareDocumentPosition(footerEl) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });

  it('leaves older messages without a time unchanged', () => {
    const { container } = render(bubble({ role: 'user', content: 'Old question' }));
    expect(container.querySelector('time')).toBeNull();
  });
});

it('keeps message times through saving and loading and drops unreadable ones', () => {
  const workspace = defaultChatWorkspace(100);
  defined(workspace.threads[0]).messages = [
    { role: 'user', content: 'Question', createdAt: TODAY },
    { role: 'assistant', content: 'Answer', createdAt: TODAY + 1 },
    { role: 'assistant', content: 'Damaged', createdAt: 'yesterday' as unknown as number },
    { role: 'user', content: 'Legacy' },
  ];
  let saved = '';
  const storage = { getItem: () => saved, setItem: (_key: string, value: string) => { saved = value; } };
  saveChatWorkspace(workspace, storage);
  expect(defined(loadChatWorkspace(storage).threads[0]).messages).toEqual([
    { role: 'user', content: 'Question', createdAt: TODAY },
    { role: 'assistant', content: 'Answer', createdAt: TODAY + 1 },
    { role: 'assistant', content: 'Damaged' },
    { role: 'user', content: 'Legacy' },
  ]);
});
