import { afterEach, expect, it, vi } from 'vitest';
import type { AppConfig } from './types';
import { sessionStart, sessionStop, sessionUnload } from './commands';
import { invoke } from './transport.ts';
import { withSessionTransition } from '../state/sessionTransitions';
import { SESSION_STATUS_CHANGED_EVENT } from '../runtime/sessionUtils';

vi.mock('./transport.ts', () => ({ invoke: vi.fn(), isNativeRuntimeAvailable: () => true, NATIVE_RUNTIME_ERROR: 'Unavailable' }));
afterEach(() => { vi.clearAllMocks(); });

function listenStatusChanges() {
  const changed = vi.fn<(event: Event) => void>();
  window.addEventListener(SESSION_STATUS_CHANGED_EVENT, changed);
  return { changed, stop: () => window.removeEventListener(SESSION_STATUS_CHANGED_EVENT, changed) };
}

it.each(['start', 'stop', 'unload'] as const)('asks for fresh status when session %s is issued and when it settles, preserving its arguments and result', async action => {
  const { changed, stop } = listenStatusChanges();
  try {
    let resolve!: (value: unknown) => void;
    vi.mocked(invoke).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const cfg = { active_model: 'synthetic.gguf' } as AppConfig;
    const ready = { id: 'synthetic-session', name: 'Synthetic session', state: 'running' };
    const operation: Promise<unknown> = action === 'start' ? sessionStart('synthetic-session', cfg)
      : action === 'stop' ? sessionStop('synthetic-session') : sessionUnload('synthetic-session');
    expect(changed).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(`session_${action}`, action === 'start'
      ? { sessionId: 'synthetic-session', cfg } : { sessionId: 'synthetic-session' });
    resolve(action === 'start' ? ready : undefined);
    expect(await operation).toEqual(action === 'start' ? ready : undefined);
    expect(changed).toHaveBeenCalledTimes(2);
  } finally {
    stop();
  }
});

it('propagates a failed synchronous command and still requests fresh native status without manufacturing readiness', async () => {
  const { changed, stop } = listenStatusChanges();
  const failure = new Error('Synthetic IPC unavailable.');
  try {
    await expect(withSessionTransition(() => { throw failure; })).rejects.toBe(failure);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(changed.mock.calls.every(([event]) => event.type === SESSION_STATUS_CHANGED_EVENT && !('detail' in event))).toBe(true);
  } finally {
    stop();
  }
});
