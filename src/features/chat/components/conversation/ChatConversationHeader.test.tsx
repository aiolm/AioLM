import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ChatConversationHeader from './ChatConversationHeader';
import { createChatThread } from '../../lib/history/chatWorkspace';
import { chatText } from '@/shared/i18n/chatI18n';

afterEach(cleanup);

it('keeps media ordering opt-in and sends the explicit conversation choice', () => {
  const update = renderHeader();
  fireEvent.click(screen.getByLabelText('Conversation settings', { selector: 'summary' }));
  const choice = screen.getByRole('checkbox', { name: 'Attachments before message text' });
  expect(choice).not.toBeChecked();
  expect(choice).toHaveAccessibleDescription(/conversation history/);
  fireEvent.click(choice);
  expect(update).toHaveBeenCalledExactlyOnceWith({ mediaBeforeText: true });
});

function renderHeader() {
  const update = vi.fn();
  render(<ChatConversationHeader threadPanelOpen={false} onToggleThreadPanel={vi.fn()}
    activeThread={createChatThread(1, 'synthetic-thread', 'Synthetic conversation')}
    phase="idle" onUpdateThread={update}
    ct={key => chatText.en[key]} />);
  return update;
}

it('keeps the compact conversation settings control named and exposes the existing title editor', () => {
  const update = renderHeader();
  const summary = screen.getByLabelText('Conversation settings', { selector: 'summary' });
  expect(summary).toHaveAccessibleName('Conversation settings');
  fireEvent.click(summary);
  expect(summary.closest('details')).toHaveAttribute('open');
  const title = screen.getByLabelText('Title');
  expect(title).toHaveValue('Synthetic conversation');
  fireEvent.change(title, { target: { value: 'Edited synthetic conversation' } });
  expect(update).toHaveBeenCalledExactlyOnceWith({ title: 'Edited synthetic conversation' });
});

it('returns keyboard focus to the named summary when Escape closes conversation settings', () => {
  renderHeader();
  const summary = screen.getByLabelText('Conversation settings', { selector: 'summary' });
  fireEvent.click(summary);
  const title = screen.getByLabelText('Title');
  title.focus();
  expect(title).toHaveFocus();
  fireEvent.keyDown(title, { key: 'Escape' });
  expect(summary.closest('details')).not.toHaveAttribute('open');
  expect(summary).toHaveFocus();
  expect(summary).toHaveAccessibleName('Conversation settings');
});

function renderTargetHeader() {
  const embedding = vi.fn();
  const thread = createChatThread(1, 'synthetic-target-thread', 'Synthetic target conversation');
  function TargetHeader() {
    const [selectedEmbedding, setSelectedEmbedding] = useState('automatic');
    return <ChatConversationHeader threadPanelOpen={false} onToggleThreadPanel={vi.fn()}
      activeThread={thread} phase="idle" onUpdateThread={vi.fn()}
      embedding={{ label: 'Embedding model', hint: 'Choose a synthetic embedding target.', value: selectedEmbedding,
        options: [{ value: 'automatic', label: 'Automatic embedding' }, { value: 'local', label: 'Local embedding' }],
        onChange: value => { setSelectedEmbedding(value); embedding(value); } }}
      ct={key => chatText.en[key]} />;
  }
  render(<TargetHeader />);
  return embedding;
}

it('selects Embedding model without losing keyboard focus', () => {
  const embedding = renderTargetHeader();
  const summary = screen.getByLabelText('Conversation settings', { selector: 'summary' });
  fireEvent.click(summary);
  const details = summary.closest('details');
  const combo = screen.getByRole('combobox', { name: 'Embedding model' });
  combo.focus();
  fireEvent.click(combo);
  const menu = screen.getByRole('listbox', { name: 'Embedding model' });
  expect(document.body).toContainElement(menu);
  expect(details).not.toContainElement(menu);
  expect(combo).toHaveAttribute('aria-controls', menu.id);
  const choice = screen.getByRole('option', { name: 'Local embedding' });
  fireEvent.pointerDown(choice);
  fireEvent.mouseDown(choice);
  fireEvent.mouseUp(choice);
  fireEvent.click(choice);
  expect(embedding).toHaveBeenCalledExactlyOnceWith('local');
  expect(details).toHaveAttribute('open');
  expect(combo).toHaveTextContent('Local embedding');
  expect(combo).toHaveAttribute('aria-expanded', 'false');
  expect(combo).toBeVisible();
  expect(combo).toHaveFocus();
});

it('still closes conversation settings for an unrelated listbox or the document body', () => {
  const embedding = renderTargetHeader();
  render(<ul id="unrelated-listbox" role="listbox" aria-label="Unrelated choices">
    <li role="option" aria-selected="false">Unrelated option</li>
  </ul>);
  const summary = screen.getByLabelText('Conversation settings', { selector: 'summary' });
  const details = summary.closest('details');
  fireEvent.click(summary);
  const combo = screen.getByRole('combobox', { name: 'Embedding model' });
  fireEvent.click(combo);
  const ownedMenu = screen.getByRole('listbox', { name: 'Embedding model' });
  expect(combo).toHaveAttribute('aria-controls', ownedMenu.id);
  fireEvent.mouseDown(screen.getByRole('option', { name: 'Unrelated option' }));
  expect(details).not.toHaveAttribute('open');
  fireEvent.pointerDown(document.body);
  fireEvent.click(summary);
  expect(details).toHaveAttribute('open');
  fireEvent.mouseDown(document.body);
  expect(details).not.toHaveAttribute('open');
  expect(embedding).not.toHaveBeenCalled();
});

it('lets the select consume Escape before closing settings and returning focus to the summary', () => {
  const embedding = renderTargetHeader();
  const summary = screen.getByLabelText('Conversation settings', { selector: 'summary' });
  const details = summary.closest('details');
  fireEvent.click(summary);
  const combo = screen.getByRole('combobox', { name: 'Embedding model' });
  combo.focus();
  fireEvent.keyDown(combo, { key: 'ArrowDown' });
  expect(screen.getByRole('listbox', { name: 'Embedding model' })).toBeInTheDocument();
  fireEvent.keyDown(combo, { key: 'ArrowDown' });
  fireEvent.keyDown(combo, { key: 'Escape' });
  expect(combo).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('listbox', { name: 'Embedding model' })).not.toBeInTheDocument();
  expect(details).toHaveAttribute('open');
  expect(combo).toHaveTextContent('Automatic embedding');
  expect(combo).toBeVisible();
  expect(combo).toHaveFocus();
  expect(embedding).not.toHaveBeenCalled();
  fireEvent.keyDown(combo, { key: 'Escape' });
  expect(details).not.toHaveAttribute('open');
  expect(summary).toHaveFocus();
});

it('disables title, system prompt, and embedding fields while targetBusy is true', () => {
  render(
    <ChatConversationHeader
      threadPanelOpen={false}
      onToggleThreadPanel={vi.fn()}
      activeThread={createChatThread(1, 'synthetic-thread', 'Synthetic conversation')}
      phase="idle"
      targetBusy
      onUpdateThread={vi.fn()}
      embedding={{ label: 'Embedding model', hint: 'Choose a synthetic embedding target.', value: 'automatic',
        options: [{ value: 'automatic', label: 'Automatic embedding' }], onChange: vi.fn() }}
      ct={key => chatText.en[key]}
    />,
  );
  fireEvent.click(screen.getByLabelText('Conversation settings', { selector: 'summary' }));
  expect(screen.getByLabelText('Title')).toBeDisabled();
  expect(screen.getByLabelText('System prompt')).toBeDisabled();
  expect(screen.getByRole('combobox', { name: 'Embedding model' })).toBeDisabled();
});

it('never renders answer context, runtime label, or session selector inside the header', () => {
  const { container } = render(
    <ChatConversationHeader
      threadPanelOpen={false}
      onToggleThreadPanel={vi.fn()}
      activeThread={createChatThread(1, 'synthetic-thread', 'New conversation')}
      phase="idle"
      onUpdateThread={vi.fn()}
      ct={key => chatText.en[key]}
    />,
  );
  expect(container.querySelector('.chat-answer-context')).not.toBeInTheDocument();
  expect(container.querySelector('.chat-answer-model')).not.toBeInTheDocument();
  expect(container.querySelector('.chat-answer-runtime')).not.toBeInTheDocument();
  expect(container.querySelector('#chat-session-target')).not.toBeInTheDocument();
});

it('shows the naming indicator without altering the heading accessible name', () => {
  render(
    <ChatConversationHeader
      threadPanelOpen={false}
      onToggleThreadPanel={vi.fn()}
      activeThread={createChatThread(1, 'synthetic-thread', 'Fallback title')}
      phase="idle"
      onUpdateThread={vi.fn()}
      namingTitle
      namingTitleLabel="Naming…"
      ct={key => chatText.en[key]}
    />,
  );
  const heading = screen.getByRole('heading', { name: 'Fallback title' });
  expect(heading).toHaveClass('is-naming');
  expect(screen.getByRole('status')).toHaveTextContent('Naming…');
});
