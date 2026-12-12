import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import * as api from '../../../shared/api/runtimeAuto';
import { pickRuntimePath } from '../../../shared/api/runtimeHelp';
import { I18nProvider } from '../../../shared/i18n/i18n';
import { getTaskSnapshot, removeTask } from '../../../shared/state/taskRegistry';
import { defined } from '../../../testing/assertDefined';
import AutomaticRuntimeConnection from './AutomaticRuntimeConnection';
import { IpcError } from '../../../shared/api/ipcError';

vi.mock('../../../shared/api/runtimeAuto', () => ({
  runtimeAutoDiscover: vi.fn(), runtimeAutoInspect: vi.fn(), runtimeAutoConnect: vi.fn(), runtimeAutoCancel: vi.fn(),
}));
vi.mock('../../../shared/api/runtimeHelp', () => ({ pickRuntimePath: vi.fn() }));

const candidate: api.RuntimeCandidate = {
  id: 'synthetic-observed-entry', source: 'local_process', display_name: 'Example local service', entrypoint_path: '/synthetic/service',
  command: { program: '/synthetic/service', args: [], working_directory: '/synthetic', argv_source: 'observed' },
  endpoints: [{ host: '127.0.0.1', port: 43121 }], entrypoint_kind: 'native', state: 'needs_configuration',
  pid: 12345, process_identity: 'synthetic-identity', reasons: ['Observed loopback listener'],
};
const prepared: api.PreparedRuntimeConnection = {
  kind: 'attached', candidate, base_url: 'http://127.0.0.1:43121/v1', plan: 'opaque-preparation-token', detail: 'Synthetic endpoint metadata',
  models: [{ id: 'sample-model', name: 'Sample model' }],
};
const connected: api.AutomaticRuntimeResult = {
  engine_id: 'custom.synthetic', runtime_id: 'example-connection', display_name: candidate.display_name,
  mode: 'attached', checks: ['model-list'],
};

beforeEach(() => {
  vi.resetAllMocks();
  for (const task of getTaskSnapshot()) removeTask(task.id);
  vi.mocked(api.runtimeAutoDiscover).mockResolvedValue({ candidates: [candidate], warnings: [], truncated: false });
  vi.mocked(api.runtimeAutoInspect).mockResolvedValue(prepared);
  vi.mocked(api.runtimeAutoConnect).mockResolvedValue(connected);
  vi.mocked(api.runtimeAutoCancel).mockResolvedValue(true);
  vi.mocked(pickRuntimePath).mockResolvedValue('/synthetic/installation');
});

function show(props: Partial<Parameters<typeof AutomaticRuntimeConnection>[0]> = {}) {
  const onConnected = props.onConnected ?? vi.fn();
  return { onConnected, ...render(<I18nProvider initialLocale="en"><AutomaticRuntimeConnection locked={false} onConnected={onConnected} {...props} /></I18nProvider>) };
}
async function find() {
  fireEvent.click(screen.getByRole('button', { name: 'Find running engines' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled());
}

it('waits for explicit discovery and exposes no IDs, executable or setup-file fields', () => {
  show();
  expect(api.runtimeAutoDiscover).not.toHaveBeenCalled();
  expect(api.runtimeAutoInspect).not.toHaveBeenCalled();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.getByText(/do not need to know which language/)).toBeInTheDocument();
  expect(screen.getByText(/do not need to pick an executable or configuration file/)).toBeInTheDocument();
});

it('inspects a sole discovery automatically, then connects without a model choice and waits for the backend before claiming success', async () => {
  let resolve!: (result: api.AutomaticRuntimeResult) => void;
  vi.mocked(api.runtimeAutoConnect).mockReturnValue(new Promise(done => { resolve = done; }));
  const { onConnected } = show();
  await find();
  expect(api.runtimeAutoInspect).toHaveBeenCalledExactlyOnceWith(candidate);
  expect(screen.queryByText('Connected.')).not.toBeInTheDocument();
  expect(screen.getByText(/Disconnecting in AioLM leaves the original server running/)).toBeInTheDocument();
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  expect(api.runtimeAutoConnect).toHaveBeenCalledExactlyOnceWith(prepared);
  expect(screen.getByText('Saving the connection…')).toBeInTheDocument();
  expect(onConnected).not.toHaveBeenCalled();
  await act(async () => resolve(connected));
  expect(onConnected).toHaveBeenCalledExactlyOnceWith(connected);
  expect(screen.getByText('Connected.')).toBeInTheDocument();
  expect(screen.getByText(/you do not need to create a settings file/)).toBeInTheDocument();
  expect(screen.getAllByText(/does not verify image, audio, video, tool use, or response quality/).length).toBeGreaterThan(0);
});

it('lets users select among discoveries without preferring names or interpreting their languages', async () => {
  const second = { ...candidate, id: 'synthetic-command', display_name: 'Another local service', entrypoint_kind: 'interpreter' as const };
  vi.mocked(api.runtimeAutoDiscover).mockResolvedValue({ candidates: [candidate, second], warnings: [], truncated: false });
  vi.mocked(api.runtimeAutoInspect).mockResolvedValue({ ...prepared, candidate: second, kind: 'managed' });
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Find running engines' }));
  await screen.findByRole('radio', { name: /Another local service/ });
  expect(api.runtimeAutoInspect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('radio', { name: /Another local service/ }));
  expect(api.runtimeAutoInspect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Check selected item' }));
  await waitFor(() => expect(api.runtimeAutoInspect).toHaveBeenCalledExactlyOnceWith(second));
  expect(await screen.findByText(/AioLM starts and stops this engine/)).toBeInTheDocument();
});

it('uses one installation-folder selection as the discovery fallback', async () => {
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Choose installation folder' }));
  await waitFor(() => expect(api.runtimeAutoDiscover).toHaveBeenCalledExactlyOnceWith('/synthetic/installation'));
  expect(pickRuntimePath).toHaveBeenCalledExactlyOnceWith('folder');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled());
});

it('preselects a sole installation-folder entry but runs it only after an explicit check', async () => {
  const installed = { ...candidate, source: 'selected_folder' as const, endpoints: [], pid: null, process_identity: null };
  vi.mocked(api.runtimeAutoDiscover).mockResolvedValue({ candidates: [installed], warnings: [], truncated: false });
  vi.mocked(api.runtimeAutoInspect).mockResolvedValue({ ...prepared, candidate: installed, kind: 'managed' });
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Choose installation folder' }));
  expect(await screen.findByRole('radio', { name: /Example local service/ })).toBeChecked();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Check selected item' })).toBeEnabled());
  expect(api.runtimeAutoInspect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Check selected item' }));
  await waitFor(() => expect(api.runtimeAutoInspect).toHaveBeenCalledExactlyOnceWith(installed));
});

it('offers the serving commands a program documents and checks only the chosen one', async () => {
  const installed = { ...candidate, source: 'selected_folder' as const, endpoints: [], pid: null, process_identity: null };
  vi.mocked(api.runtimeAutoDiscover).mockResolvedValue({ candidates: [installed], warnings: [], truncated: false });
  vi.mocked(api.runtimeAutoInspect)
    .mockResolvedValueOnce({ ...prepared, kind: 'choose_command', candidate: installed, models: [], plan: '', commands: [
      { path: ['serve', 'text'], summary: 'Serve text endpoints' },
      { path: ['serve', 'video'], summary: 'Serve video endpoints' },
    ] })
    .mockResolvedValueOnce({ ...prepared, kind: 'managed', candidate: installed, command: ['serve', 'text'] });
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Choose installation folder' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Check selected item' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Check selected item' }));
  const text = await screen.findByRole('radio', { name: /serve text/ });
  expect(screen.getByRole('radio', { name: /serve video/ })).toBeInTheDocument();
  expect(screen.getByText('Serve text endpoints')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Check selected command' })).toBeDisabled();
  fireEvent.click(text);
  fireEvent.click(screen.getByRole('button', { name: 'Check selected command' }));
  await waitFor(() => expect(api.runtimeAutoInspect).toHaveBeenLastCalledWith(installed, ['serve', 'text']));
  expect(api.runtimeAutoInspect).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled());
  expect(screen.getByText('serve text', { selector: 'code' })).toBeInTheDocument();
});

it('does not start discovery when the folder dialog is dismissed', async () => {
  vi.mocked(pickRuntimePath).mockResolvedValue(null);
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Choose installation folder' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Find running engines' })).toBeEnabled());
  expect(api.runtimeAutoDiscover).not.toHaveBeenCalled();
  expect(screen.queryByText('Connected.')).not.toBeInTheDocument();
});

it('keeps empty and truncated discovery honest and offers the folder fallback', async () => {
  vi.mocked(api.runtimeAutoDiscover).mockResolvedValue({ candidates: [], warnings: ['Some process metadata was unavailable.'], truncated: true });
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Find running engines' }));
  expect(await screen.findByText(/No running engine was found/)).toBeInTheDocument();
  expect(screen.getByText(/Discovery reached its limit/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Choose installation folder' })).toBeEnabled();
  expect(api.runtimeAutoInspect).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument();
});

it('shows an inspection failure and does not offer an unverified connection', async () => {
  vi.mocked(api.runtimeAutoInspect).mockRejectedValue(new Error('No supported API was observed.'));
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Find running engines' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('The engine could not be connected.');
  expect(screen.getByRole('alert')).toHaveTextContent('No supported API was observed.');
  expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument();
  expect(api.runtimeAutoConnect).not.toHaveBeenCalled();
});

it('identifies a failed rediscovery without blaming the previously inspected connection', async () => {
  show();
  await find();
  vi.mocked(api.runtimeAutoDiscover).mockRejectedValueOnce(new Error('Discovery is unavailable.'));
  fireEvent.click(screen.getByRole('button', { name: 'Find running engines' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Discovery is unavailable.');
  const progress = screen.getByRole('list', { name: 'Connection progress' });
  expect(within(progress).getByRole('listitem', { current: 'step' })).toHaveTextContent('Find a running engine or choose a folder');
  // Retain the usable inspected candidate instead of discarding it after a search failure.
  expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled();
});

it('identifies inspection failure when a single discovery was inspected automatically', async () => {
  vi.mocked(api.runtimeAutoInspect).mockRejectedValueOnce(new Error('Candidate inspection failed.'));
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Find running engines' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Candidate inspection failed.');
  const progress = screen.getByRole('list', { name: 'Connection progress' });
  expect(within(progress).getByRole('listitem', { current: 'step' })).toHaveTextContent('Inspect a candidate');
  expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument();
});

it('lists every model a running server provides and connects all of them without asking for a choice', async () => {
  const inspected = { ...prepared, models: [...prepared.models, { id: 'other-model', name: 'Other model' }] };
  vi.mocked(api.runtimeAutoInspect).mockResolvedValue(inspected);
  show();
  await find();
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  const served = screen.getByRole('list', { name: 'Models this server provides' });
  expect(within(served).getAllByRole('listitem').map(item => item.textContent)).toEqual(['Sample model', 'Other model']);
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(api.runtimeAutoConnect).toHaveBeenCalledExactlyOnceWith(inspected));
});

it.each([
  ['org/model-00001-of-00004.gguf', 'org/model.gguf'],
  ['model-00001-of-00004', 'model'],
  ['org/model', 'org/model'],
  ['org/model-00005-of-00004.gguf', 'org/model-00005-of-00004.gguf'],
  ['org/model-00001-of-00004.bin', 'org/model-00001-of-00004.bin'],
])('displays the served model label without changing the connection ID %s', async (id, label) => {
  const inspected = { ...prepared, models: [...prepared.models, { id, name: id }] };
  vi.mocked(api.runtimeAutoInspect).mockResolvedValue(inspected);
  show();
  await find();
  const served = screen.getByRole('list', { name: 'Models this server provides' });
  expect(within(served).getByText(label)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(api.runtimeAutoConnect).toHaveBeenCalledExactlyOnceWith(inspected));
});

it('connects a managed launch without any model and explains the first-start check', async () => {
  const installed = { ...candidate, source: 'selected_folder' as const, endpoints: [], pid: null, process_identity: null };
  const managed = { ...prepared, kind: 'managed' as const, candidate: installed, models: [], base_url: null, command: ['serve', 'llm'] };
  vi.mocked(api.runtimeAutoDiscover).mockResolvedValue({ candidates: [installed], warnings: [], truncated: false });
  vi.mocked(api.runtimeAutoInspect).mockResolvedValue(managed);
  vi.mocked(api.runtimeAutoConnect).mockResolvedValue({ ...connected, mode: 'managed', checks: ['launch-command'] });
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Choose installation folder' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Check selected item' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Check selected item' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled());
  expect(screen.getByText(/you can start it with any model in your library/)).toBeInTheDocument();
  expect(screen.getByText(/tested the first time it starts/)).toBeInTheDocument();
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  expect(screen.queryByRole('list', { name: 'Models this server provides' })).not.toBeInTheDocument();
  expect(screen.queryByText(/This server provides no models/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(api.runtimeAutoConnect).toHaveBeenCalledExactlyOnceWith(managed));
  expect(await screen.findByText('Connected.')).toBeInTheDocument();
});

it('blocks connect when a running server provides no model', async () => {
  vi.mocked(api.runtimeAutoInspect).mockResolvedValue({ ...prepared, models: [] });
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Find running engines' }));
  expect(await screen.findByText(/This server provides no models/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Connect' })).toBeDisabled();
});

it('rejects duplicate activation before React renders its busy state', async () => {
  let resolve!: (result: api.AutomaticRuntimeResult) => void;
  vi.mocked(api.runtimeAutoConnect).mockReturnValue(new Promise(done => { resolve = done; }));
  show();
  await find();
  const button = screen.getByRole('button', { name: 'Connect' });
  fireEvent.click(button); fireEvent.click(button);
  expect(api.runtimeAutoConnect).toHaveBeenCalledTimes(1);
  await act(async () => resolve(connected));
});

it('keeps a failed connection out of the connected state and allows a retry', async () => {
  vi.mocked(api.runtimeAutoConnect).mockRejectedValueOnce(new Error('The stream ended without a completion event.'));
  const { onConnected } = show();
  await find();
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('The stream ended without a completion event.');
  expect(screen.queryByText('Connected.')).not.toBeInTheDocument();
  expect(onConnected).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  expect(await screen.findByText('Connected.')).toBeInTheDocument();
  expect(onConnected).toHaveBeenCalledExactlyOnceWith(connected);
});

it('cancels once and ignores a late verification result', async () => {
  let resolve!: (result: api.AutomaticRuntimeResult) => void;
  vi.mocked(api.runtimeAutoConnect).mockReturnValue(new Promise(done => { resolve = done; }));
  const { onConnected } = show();
  await find();
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(api.runtimeAutoCancel).toHaveBeenCalledTimes(1);
  await act(async () => resolve(connected));
  expect(onConnected).not.toHaveBeenCalled();
  expect(screen.queryByText('Connected.')).not.toBeInTheDocument();
  expect(screen.getByText('The operation was cancelled.')).toBeInTheDocument();
});

it.each([
  { cause: new IpcError('cancelled', 'Connection attempt superseded'), state: 'cancelled' },
  { cause: new IpcError('internal', 'automatic connection cancelled'), state: 'failed' },
])('classifies native connection rejection by kind: $state', async ({ cause, state }) => {
  vi.mocked(api.runtimeAutoConnect).mockRejectedValueOnce(cause);
  const { onConnected } = show();
  await find();
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(getTaskSnapshot()).toEqual([expect.objectContaining({ state, detail: cause.message })]));
  expect(onConnected).not.toHaveBeenCalled();
  if (state === 'cancelled') {
    expect(screen.getByText('The operation was cancelled.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  } else expect(screen.getByRole('alert')).toHaveTextContent(cause.message);
  expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled();
});

it('cancels active work on unmount without publishing a late connection', async () => {
  let resolve!: (result: api.AutomaticRuntimeResult) => void;
  vi.mocked(api.runtimeAutoConnect).mockReturnValue(new Promise(done => { resolve = done; }));
  const onBusyChange = vi.fn();
  const { onConnected, unmount } = show({ onBusyChange });
  await find();
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  unmount();
  expect(api.runtimeAutoCancel).toHaveBeenCalledTimes(1);
  expect(onBusyChange).toHaveBeenLastCalledWith(false);
  await act(async () => resolve(connected));
  expect(onConnected).not.toHaveBeenCalled();
});

it('keeps a pending operation alive when the parent replaces a callback', async () => {
  let resolve!: (result: api.AutomaticRuntimeResult) => void;
  vi.mocked(api.runtimeAutoConnect).mockReturnValue(new Promise(done => { resolve = done; }));
  const { rerender } = show();
  await find();
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  const updated = vi.fn();
  rerender(<I18nProvider initialLocale="en"><AutomaticRuntimeConnection locked={false} onConnected={updated} onBusyChange={vi.fn()} /></I18nProvider>);
  expect(api.runtimeAutoCancel).not.toHaveBeenCalled();
  await act(async () => resolve(connected));
  expect(updated).toHaveBeenCalledExactlyOnceWith(connected);
});

it('blocks all launch actions while the parent has locked runtime changes', () => {
  show({ locked: true });
  expect(screen.getByRole('button', { name: 'Find running engines' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Choose installation folder' })).toBeDisabled();
  expect(api.runtimeAutoDiscover).not.toHaveBeenCalled();
});

it('can recheck a sole failed candidate without repeating full discovery', async () => {
  vi.mocked(api.runtimeAutoInspect).mockRejectedValueOnce(new Error('Temporary inspection failure.'));
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Find running engines' }));
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: 'Check selected item' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled());
  expect(api.runtimeAutoDiscover).toHaveBeenCalledTimes(1);
  expect(api.runtimeAutoInspect).toHaveBeenCalledTimes(2);
});

it('keeps candidate selection separate from inspection so the group remains navigable', async () => {
  const second = { ...candidate, id: 'second-entry', entrypoint_path: '/synthetic/other/service' };
  vi.mocked(api.runtimeAutoDiscover).mockResolvedValue({ candidates: [candidate, second], warnings: [], truncated: false });
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Find running engines' }));
  const radios = await screen.findAllByRole('radio');
  fireEvent.click(defined(radios[0]));
  expect(api.runtimeAutoInspect).not.toHaveBeenCalled();
  expect(radios[1]).toBeEnabled();
  fireEvent.click(defined(radios[1]));
  expect(radios[1]).toBeChecked();
  expect(api.runtimeAutoInspect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Check selected item' }));
  await waitFor(() => expect(api.runtimeAutoInspect).toHaveBeenCalledExactlyOnceWith(second));
});

it('distinguishes identical installation names by the observed entry-point path', async () => {
  const installed = { ...candidate, source: 'selected_folder' as const, endpoints: [], pid: null };
  const second = { ...installed, id: 'other-installation', entrypoint_path: '/synthetic/other/service' };
  vi.mocked(api.runtimeAutoDiscover).mockResolvedValue({ candidates: [installed, second], warnings: [], truncated: false });
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Find running engines' }));
  expect(await screen.findByRole('radio', { name: /\/synthetic\/service/ })).toBeEnabled();
  expect(screen.getByRole('radio', { name: /\/synthetic\/other\/service/ })).toBeEnabled();
});

it('discards a cancelled inspection and can recheck the same candidate', async () => {
  let resolve!: (value: api.PreparedRuntimeConnection) => void;
  vi.mocked(api.runtimeAutoInspect).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Find running engines' }));
  await screen.findByText('Checking the launch method…');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await act(async () => resolve(prepared));
  expect(screen.getByText('The operation was cancelled.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Check selected item' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled());
  expect(api.runtimeAutoDiscover).toHaveBeenCalledTimes(1);
  expect(api.runtimeAutoInspect).toHaveBeenCalledTimes(2);
});

it('clears the inspected connection when choosing another candidate and requires checking it', async () => {
  const second = { ...candidate, id: 'other-service', display_name: 'Other service' };
  vi.mocked(api.runtimeAutoDiscover).mockResolvedValue({ candidates: [candidate, second], warnings: [], truncated: false });
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Find running engines' }));
  fireEvent.click(await screen.findByRole('radio', { name: /Example local service/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Check selected item' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled());
  fireEvent.click(screen.getByRole('radio', { name: /Other service/ }));
  expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument();
  expect(api.runtimeAutoInspect).toHaveBeenCalledTimes(1);
  expect(api.runtimeAutoConnect).not.toHaveBeenCalled();
});

it('keeps a successful registration from being rechecked in place', async () => {
  show();
  await find();
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await screen.findByText('Connected.');
  expect(screen.getByRole('button', { name: 'Check selected item' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Connect another item' })).toBeEnabled();
});

const versionTarget: api.EngineChoice = {
  engine_id: 'custom.auto-0123456789abcdef', display_name: 'Example local service',
  locations: ['http://127.0.0.1:43120/v1'], suggested: true,
};

it('adds a suggested installation as another version of the connected engine, sharing its profiles', async () => {
  vi.mocked(api.runtimeAutoInspect).mockResolvedValue({ ...prepared, engines: [versionTarget] });
  vi.mocked(api.runtimeAutoConnect).mockResolvedValue({ ...connected, engine_id: versionTarget.engine_id });
  show();
  await find();
  const group = screen.getByRole('group', { name: 'Add as' });
  expect(within(group).getByText(/shares that engine’s profiles/)).toBeInTheDocument();
  expect(within(group).getByText('http://127.0.0.1:43120/v1')).toBeInTheDocument();
  expect(within(group).getByRole('radio', { name: /Another version · shares profiles · Looks like the same engine/ })).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(screen.getByText('Connected.')).toBeInTheDocument());
  expect(api.runtimeAutoConnect).toHaveBeenCalledExactlyOnceWith({ ...prepared, engines: [versionTarget] }, versionTarget.engine_id);
  expect(screen.getByText(/Saved as another version of the connected engine/)).toBeInTheDocument();
});

it('keeps a new engine when no connected engine is suggested or the user chooses one', async () => {
  const inspected = { ...prepared, engines: [{ ...versionTarget, suggested: false }] };
  vi.mocked(api.runtimeAutoInspect).mockResolvedValue(inspected);
  show();
  await find();
  const group = screen.getByRole('group', { name: 'Add as' });
  expect(within(group).getByRole('radio', { name: /A new engine/ })).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(screen.getByText('Connected.')).toBeInTheDocument());
  expect(api.runtimeAutoConnect).toHaveBeenCalledExactlyOnceWith(inspected);
  expect(screen.queryByText(/Saved as another version/)).not.toBeInTheDocument();
});

it('shows no version choice when no engine of the same kind is connected', async () => {
  show();
  await find();
  expect(screen.queryByRole('group', { name: 'Add as' })).not.toBeInTheDocument();
});

it('shows the engine version and replaces a version reinstalled over at the same location', async () => {
  const installed = { ...candidate, source: 'selected_folder' as const, endpoints: [], pid: null, process_identity: null };
  const reinstalled = { ...versionTarget, locations: ['/synthetic/service'], replaces: ['connection-1111111111111111'] };
  const managed = {
    ...prepared, kind: 'managed' as const, candidate: installed, models: [], base_url: null, command: ['serve', 'llm'],
    version: 'synthetic version 2.0.0', engines: [reinstalled],
  };
  vi.mocked(api.runtimeAutoDiscover).mockResolvedValue({ candidates: [installed], warnings: [], truncated: false });
  vi.mocked(api.runtimeAutoInspect).mockResolvedValue(managed);
  vi.mocked(api.runtimeAutoConnect).mockResolvedValue({
    ...connected, engine_id: reinstalled.engine_id, mode: 'managed', checks: ['launch-command'],
    version: 'synthetic version 2.0.0', replaced: ['connection-1111111111111111'],
  });
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Choose installation folder' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Check selected item' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Check selected item' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Connect' })).toBeEnabled());
  expect(screen.getByText('synthetic version 2.0.0')).toBeInTheDocument();
  const group = screen.getByRole('group', { name: 'Add as' });
  expect(within(group).getByText(/was reinstalled over/)).toBeInTheDocument();
  const replace = within(group).getByRole('checkbox', { name: /Replace the earlier version/ });
  expect(replace).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(api.runtimeAutoConnect).toHaveBeenCalledExactlyOnceWith(managed, reinstalled.engine_id, true));
  expect(await screen.findByText(/The earlier version was replaced with this one/)).toBeInTheDocument();
  expect(screen.getByText(/Engine version: synthetic version 2.0.0/)).toBeInTheDocument();
});

it('keeps a version reinstalled over when the user declines replacing it', async () => {
  const reinstalled = { ...versionTarget, replaces: ['connection-1111111111111111'] };
  const inspected = { ...prepared, engines: [reinstalled] };
  vi.mocked(api.runtimeAutoInspect).mockResolvedValue(inspected);
  show();
  await find();
  fireEvent.click(screen.getByRole('checkbox', { name: /Replace the earlier version/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(api.runtimeAutoConnect).toHaveBeenCalledExactlyOnceWith(inspected, reinstalled.engine_id));
  expect(screen.queryByText(/was replaced with this one/)).not.toBeInTheDocument();
});

it('offers no replacement when the chosen engine has no version reinstalled over', async () => {
  vi.mocked(api.runtimeAutoInspect).mockResolvedValue({ ...prepared, engines: [versionTarget] });
  show();
  await find();
  expect(screen.queryByRole('checkbox', { name: /Replace the earlier version/ })).not.toBeInTheDocument();
});
