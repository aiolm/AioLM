import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/shared/api/index';
import { I18nProvider } from '@/shared/i18n/i18n';
import { getTaskSnapshot, removeTask } from '@/shared/state/taskRegistry';
import { createTestStore } from '@/testing/appStore';
import { defined } from '@/testing/assertDefined';
import { saveMcpApprovalPolicy } from './lib/approvalPolicy';
import McpPanel from './Mcp';

vi.mock('@/shared/api/index', () => ({ mcpListServers: vi.fn(), mcpSaveServer: vi.fn(), mcpListTools: vi.fn(), mcpCallTool: vi.fn(), mcpCancelToolCall: vi.fn() }));
const servers = ['alpha', 'beta'].map(id => ({ id, name: `${id} tools`, command: 'synthetic-server', args: ['old'], enabled: true }));
const tool = (name = 'old_echo'): api.McpTool => ({ name, input_schema: { type: 'object' } });
const savedNotice = 'MCP server saved. Tool discovery starts only when you request it.';
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function openPanel() {
  render(<I18nProvider initialLocale="en"><McpPanel store={createTestStore()} /></I18nProvider>);
  fireEvent.click((await screen.findByText('alpha tools')).closest('button')!);
}
function save() { fireEvent.click(screen.getByRole('button', { name: 'Save server' })); }
/** A successful save raises no notice, so wait for the save itself to finish. */
async function saveSettled() {
  await waitFor(() => expect(api.mcpSaveServer).toHaveBeenCalled());
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save server' })).not.toHaveAttribute('aria-busy', 'true'));
}
function editArgs() { fireEvent.change(screen.getByLabelText('Arguments, one per line'), { target: { value: 'new' } }); }
async function discover(name = 'old_echo') {
  fireEvent.click(screen.getByRole('button', { name: 'Discover tools' }));
  await screen.findByRole('button', { name: `Prepare call: ${name}` });
}
function review(name = 'old_echo') {
  fireEvent.click(screen.getByRole('button', { name: `Prepare call: ${name}` }));
  fireEvent.click(screen.getByRole('button', { name: 'Review tool call' }));
}

describe('MCP saved definition ownership', () => {
  beforeEach(() => {
    localStorage.clear(); vi.resetAllMocks(); Element.prototype.scrollIntoView = vi.fn();
    vi.mocked(api.mcpListServers).mockResolvedValue(servers);
    vi.mocked(api.mcpListTools).mockResolvedValue([tool()]);
    vi.mocked(api.mcpSaveServer).mockImplementation(async server => servers.map(existing => existing.id === server.id ? server : existing));
    vi.mocked(api.mcpCancelToolCall).mockResolvedValue(undefined);
  });
  afterEach(() => { for (const task of getTaskSnapshot()) removeTask(task.id); });

  it.each([
    ['Name', 'Renamed draft'],
    ['Executable / command', 'another-server'],
    ['Arguments, one per line', 'changed arguments'],
    ['Enabled', false],
  ] as const)('keeps the unsaved %s until a requested server switch is explicitly discarded', async (label, value) => {
    await openPanel();
    const field = screen.getByLabelText(label);
    if (value === false) fireEvent.click(field);
    else fireEvent.change(field, { target: { value } });
    field.focus();
    fireEvent.click(screen.getByText('beta tools').closest('button')!);
    const dialog = await screen.findByRole('dialog', { name: 'Discard unsaved server changes?' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Keep editing' })).toHaveFocus());
    expect(screen.getByText('alpha tools').closest('button')).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(field).toHaveFocus();
    if (value === false) expect(field).toHaveAttribute('aria-checked', 'false');
    else expect(field).toHaveValue(value);
    fireEvent.click(screen.getByText('beta tools').closest('button')!);
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Discard unsaved server changes?' })).getByRole('button', { name: 'Discard changes' }));
    expect(screen.getByLabelText('Name')).toHaveValue('beta tools');
    expect(screen.getByLabelText('Executable / command')).toHaveValue('synthetic-server');
    expect(screen.getByLabelText('Arguments, one per line')).toHaveValue('old');
    expect(screen.getByLabelText('Enabled')).toHaveAttribute('aria-checked', 'true');
    expect(api.mcpSaveServer).not.toHaveBeenCalled();
  });

  it('preserves a new unsaved definition and its focus on Escape, then starts a clean draft on Discard', async () => {
    await openPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Add server' }));
    const name = screen.getByLabelText('Name');
    fireEvent.change(name, { target: { value: 'Unsaved new server' } });
    name.focus();
    fireEvent.click(screen.getByRole('button', { name: 'Add server' }));
    const dialog = await screen.findByRole('dialog', { name: 'Discard unsaved server changes?' });
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(name).toHaveValue('Unsaved new server');
    expect(name).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Add server' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Discard unsaved server changes?' })).getByRole('button', { name: 'Discard changes' }));
    expect(name).toHaveValue('');
    expect(screen.getByLabelText('Executable / command')).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Discover tools' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('beta tools').closest('button')!);
    expect(screen.getByLabelText('Name')).toHaveValue('beta tools');
    expect(screen.queryByRole('dialog', { name: 'Discard unsaved server changes?' })).not.toBeInTheDocument();
  });

  it('does not prompt for untouched, reverted or saved selections, and asks before closing an edited one', async () => {
    await openPanel();
    editArgs();
    // Pressing the open server closes it, so edits are kept until that is confirmed.
    fireEvent.click(screen.getByText('alpha tools').closest('button')!);
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Discard unsaved server changes?' })).getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('Arguments, one per line')).toHaveValue('new');
    expect(screen.queryByRole('dialog', { name: 'Discard unsaved server changes?' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Arguments, one per line'), { target: { value: 'old' } });
    fireEvent.click(screen.getByText('beta tools').closest('button')!);
    expect(screen.getByLabelText('Name')).toHaveValue('beta tools');
    fireEvent.click(screen.getByText('alpha tools').closest('button')!);
    editArgs(); save();
    await saveSettled();
    fireEvent.click(screen.getByText('beta tools').closest('button')!);
    expect(screen.getByLabelText('Name')).toHaveValue('beta tools');
    fireEvent.click(screen.getByRole('button', { name: 'Add server' }));
    expect(screen.getByLabelText('Name')).toHaveValue('');
    expect(screen.queryByRole('dialog', { name: 'Discard unsaved server changes?' })).not.toBeInTheDocument();
  });

  it('keeps an active call and its result while a dirty navigation is rejected', async () => {
    const call = deferred<unknown>(); vi.mocked(api.mcpCallTool).mockReturnValue(call.promise);
    await openPanel(); await discover(); review();
    fireEvent.click(screen.getByRole('button', { name: 'Approve and run once' }));
    editArgs();
    fireEvent.click(screen.getByRole('button', { name: 'Add server' }));
    const dialog = await screen.findByRole('dialog', { name: 'Discard unsaved server changes?' });
    expect(api.mcpCancelToolCall).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    await act(async () => call.resolve({ text: 'Retained call result' }));
    expect(await screen.findByLabelText('Tool result')).toHaveTextContent('Retained call result');
    expect(screen.getByLabelText('Arguments, one per line')).toHaveValue('new');
    expect(defined(getTaskSnapshot()[0]).state).toBe('completed');
  });

  it('discards metadata and the reviewed call when saved arguments change, then discovers the new definition', async () => {
    await openPanel(); await discover(); review(); editArgs(); save();
    await saveSettled();
    expect(screen.queryByRole('button', { name: 'Prepare call: old_echo' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve and run once' })).not.toBeInTheDocument();
    vi.mocked(api.mcpListTools).mockResolvedValue([tool('new_echo')]);
    await discover('new_echo');
    expect(api.mcpListTools).toHaveBeenLastCalledWith('alpha');
    expect(api.mcpCallTool).not.toHaveBeenCalled();
  });

  it.each(['command', 'enabled'])('invalidates old metadata when the saved %s changes', async field => {
    await openPanel(); await discover();
    if (field === 'command') fireEvent.change(screen.getByLabelText('Executable / command'), { target: { value: 'new-synthetic-server' } });
    else fireEvent.click(screen.getByRole('switch', { name: 'Enabled' }));
    save(); await saveSettled();
    expect(screen.queryByRole('button', { name: 'Prepare call: old_echo' })).not.toBeInTheDocument();
    if (field === 'enabled') expect(screen.getByRole('button', { name: 'Discover tools' })).toBeDisabled();
  });

  it('keeps metadata for an unchanged executable, arguments and enabled state when only the display name changes', async () => {
    await openPanel(); await discover(); review();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed alpha tools' } }); save();
    await saveSettled();
    expect(screen.getByRole('button', { name: 'Prepare call: old_echo' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Approve and run once' })).toBeEnabled();
  });

  it('discards a pending old discovery when saving a changed definition fails, and allows rediscovery', async () => {
    const old = deferred<api.McpTool[]>();
    vi.mocked(api.mcpListTools).mockReturnValueOnce(old.promise);
    vi.mocked(api.mcpSaveServer).mockRejectedValueOnce(new Error('Synthetic save failure'));
    await openPanel(); fireEvent.click(screen.getByRole('button', { name: 'Discover tools' })); editArgs(); save();
    await screen.findByText('Synthetic save failure');
    await act(async () => old.resolve([tool()]));
    expect(screen.queryByRole('button', { name: 'Prepare call: old_echo' })).not.toBeInTheDocument();
    expect(screen.getByText('Synthetic save failure')).toBeInTheDocument();
    await discover();
    expect(screen.queryByText('Synthetic save failure')).not.toBeInTheDocument();
  });

  it('requires a fresh review after a changed definition even when the tool name matches a previous session approval', async () => {
    saveMcpApprovalPolicy('session'); vi.mocked(api.mcpCallTool).mockResolvedValue({ text: 'Synthetic receipt' });
    await openPanel(); await discover(); review();
    fireEvent.click(screen.getByRole('button', { name: 'Approve and run once' }));
    await screen.findByLabelText('Tool result'); editArgs(); save(); await saveSettled();
    expect(screen.queryByLabelText('Tool result')).not.toBeInTheDocument();
    await discover(); review();
    expect(screen.getByRole('button', { name: 'Approve and run once' })).toBeEnabled();
    expect(api.mcpCallTool).toHaveBeenCalledOnce();
  });

  it('requests cancellation for a call owned by the replaced definition and discards its late result', async () => {
    const call = deferred<unknown>(); vi.mocked(api.mcpCallTool).mockReturnValue(call.promise);
    await openPanel(); await discover(); review();
    fireEvent.click(screen.getByRole('button', { name: 'Approve and run once' }));
    const callId = defined(vi.mocked(api.mcpCallTool).mock.calls[0])[3]; editArgs(); save();
    await waitFor(() => expect(api.mcpCancelToolCall).toHaveBeenCalledWith(callId));
    await act(async () => call.resolve({ text: 'Retired definition receipt' }));
    expect(screen.queryByLabelText('Tool result')).not.toBeInTheDocument();
    expect(defined(getTaskSnapshot()[0]).state).toBe('cancelled');
  });

  it.each(['success', 'failure'])('does not move a new selection back to the server whose save %s arrives late', async outcome => {
    const pending = deferred<api.McpServer[]>(); vi.mocked(api.mcpSaveServer).mockReturnValue(pending.promise);
    await openPanel(); editArgs(); save(); fireEvent.click(screen.getByText('beta tools').closest('button')!);
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Discard unsaved server changes?' })).getByRole('button', { name: 'Discard changes' }));
    await act(async () => outcome === 'success' ? pending.resolve([{ ...defined(servers[0]), args: ['new'] }, defined(servers[1])]) : pending.reject(new Error('Retired save failure')));
    expect(screen.getByLabelText('Name')).toHaveValue('beta tools');
    expect(screen.getByLabelText('Arguments, one per line')).toHaveValue('old');
    expect(screen.getByText('beta tools').closest('button')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByText('Retired save failure')).not.toBeInTheDocument();
    expect(screen.queryByText(savedNotice)).not.toBeInTheDocument();
  });

  it('preserves a fresh draft after an earlier save finishes and prevents duplicate writes during that save', async () => {
    const pending = deferred<api.McpServer[]>(); vi.mocked(api.mcpSaveServer).mockReturnValue(pending.promise);
    await openPanel(); save();
    expect(screen.getByRole('button', { name: 'Save server' })).toBeDisabled();
    save(); expect(api.mcpSaveServer).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Add server' }));
    await act(async () => pending.resolve(servers));
    expect(screen.getByLabelText('Name')).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Discover tools' })).not.toBeInTheDocument();
    expect(screen.queryByText(savedNotice)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save server' })).toBeEnabled();
  });

  it('holds discovery and approval while the unchanged definition is being saved, then restores the reviewed call', async () => {
    const pending = deferred<api.McpServer[]>(); vi.mocked(api.mcpSaveServer).mockReturnValue(pending.promise);
    await openPanel(); await discover(); review(); save();
    expect(screen.getByRole('button', { name: 'Discover tools' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Prepare call: old_echo' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Review tool call' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Approve and run once' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save server' })).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Approve and run once' }));
    expect(api.mcpCallTool).not.toHaveBeenCalled();
    await act(async () => pending.resolve(servers));
    expect(screen.getByRole('button', { name: 'Approve and run once' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Discover tools' })).toBeEnabled();
  });

  it('discards a successful old discovery and its completion notice after a changed definition is saved', async () => {
    const old = deferred<api.McpTool[]>(); vi.mocked(api.mcpListTools).mockReturnValueOnce(old.promise);
    await openPanel(); fireEvent.click(screen.getByRole('button', { name: 'Discover tools' })); editArgs(); save();
    await saveSettled();
    await act(async () => old.resolve([tool()]));
    expect(screen.queryByRole('button', { name: 'Prepare call: old_echo' })).not.toBeInTheDocument();
    expect(screen.queryByText("Tool descriptions loaded. No tools were run.")).not.toBeInTheDocument();
    expect(screen.queryByText(savedNotice)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Discover tools' })).toBeEnabled();
  });

  it('retains another server approval when only the current server definition changes', async () => {
    saveMcpApprovalPolicy('session'); vi.mocked(api.mcpCallTool).mockResolvedValue({ text: 'Synthetic receipt' });
    await openPanel();
    fireEvent.click(screen.getByText('beta tools').closest('button')!); await discover(); review();
    fireEvent.click(screen.getByRole('button', { name: 'Approve and run once' })); await screen.findByLabelText('Tool result');
    fireEvent.click(screen.getByText('alpha tools').closest('button')!); editArgs(); save(); await saveSettled();
    fireEvent.click(screen.getByText('beta tools').closest('button')!); await discover(); review();
    await waitFor(() => expect(api.mcpCallTool).toHaveBeenCalledTimes(2));
    expect(api.mcpCallTool).toHaveBeenLastCalledWith('beta', 'old_echo', {}, expect.any(String));
    expect(screen.queryByRole('button', { name: 'Approve and run once' })).not.toBeInTheDocument();
  });

  it('retains another server approval when resetting to a new server draft', async () => {
    saveMcpApprovalPolicy('session');
    vi.mocked(api.mcpCallTool).mockResolvedValue({ text: 'Synthetic receipt' });
    await openPanel();
    fireEvent.click(screen.getByText('beta tools').closest('button')!);
    await discover();
    review();
    fireEvent.click(screen.getByRole('button', { name: 'Approve and run once' }));
    await screen.findByLabelText('Tool result');
    fireEvent.click(screen.getByText('alpha tools').closest('button')!);
    fireEvent.click(screen.getByRole('button', { name: 'Add server' }));
    fireEvent.click(screen.getByText('beta tools').closest('button')!);
    await discover();
    review();
    await waitFor(() => expect(api.mcpCallTool).toHaveBeenCalledTimes(2));
    expect(api.mcpCallTool).toHaveBeenLastCalledWith('beta', 'old_echo', {}, expect.any(String));
    expect(screen.queryByRole('button', { name: 'Approve and run once' })).not.toBeInTheDocument();
  });
});
