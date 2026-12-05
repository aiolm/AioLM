import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../../shared/api/index';
import type { AppConfig, ModelDeletionPlan } from '../../shared/api/types';
import { createConfigSaveQueue } from '../../shared/state/configSaveQueue';
import { testConfig } from '../../testing/appStore';
import { usePendingDeletionCleanup } from './usePendingDeletionCleanup';

vi.mock('../../shared/api/index', async importOriginal => ({
  ...await importOriginal<typeof import('../../shared/api/index')>(),
  isNativeRuntimeAvailable: vi.fn(() => true),
  pendingModelDeletionCleanups: vi.fn(),
  finishModelDeletion: vi.fn(async () => undefined),
}));

const gone = '/models/gone.gguf';
const kept = '/models/kept.gguf';

function plan(overrides: Partial<ModelDeletionPlan> = {}): ModelDeletionPlan {
  return {
    active_model: null, mmproj: null, spec_draft_model: null,
    api_listed_models: [], sessions: [], profile_applications: [], profile_settings: [], profile_entries: [],
    ...overrides,
  };
}

function settings(failures: Error[] = []) {
  let current: AppConfig = { ...structuredClone(testConfig), active_model: kept, api_listed_models: [gone, kept] };
  const writes: AppConfig[] = [];
  const updateConfig = createConfigSaveQueue<AppConfig>(
    () => current,
    next => { current = next; },
    async next => {
      const failure = failures.shift();
      if (failure) throw failure;
      writes.push(structuredClone(next));
      return next;
    },
    () => undefined,
  );
  return { store: { cfg: current, getConfig: () => current, updateConfig }, writes, current: () => current };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
});

describe('finishing a deletion an earlier run left uncleaned', () => {
  it('cleans the recorded references through the save queue, then drops each record', async () => {
    vi.mocked(api.pendingModelDeletionCleanups).mockResolvedValue([
      { id: 'listed', paths: [gone], plan: plan({ api_listed_models: [gone] }) },
      { id: 'nothing-left', paths: ['/models/other.gguf'], plan: plan() },
    ]);
    const s = settings();
    renderHook(() => usePendingDeletionCleanup(s.store));
    await waitFor(() => expect(api.finishModelDeletion).toHaveBeenCalledTimes(2));
    expect(api.finishModelDeletion).toHaveBeenNthCalledWith(1, 'listed');
    expect(api.finishModelDeletion).toHaveBeenNthCalledWith(2, 'nothing-left');
    expect(s.writes).toHaveLength(1);
    expect(s.current().api_listed_models).toEqual([kept]);
    expect(s.current().active_model).toBe(kept);
  });

  it('keeps a record whose cleanup could not be saved and goes on with the next', async () => {
    vi.mocked(api.pendingModelDeletionCleanups).mockResolvedValue([
      { id: 'failed', paths: [gone], plan: plan({ api_listed_models: [gone] }) },
      { id: 'cleaned', paths: [gone], plan: plan({ api_listed_models: [gone] }) },
    ]);
    const s = settings([new Error('Synthetic save failure')]);
    renderHook(() => usePendingDeletionCleanup(s.store));
    await waitFor(() => expect(api.finishModelDeletion).toHaveBeenCalledOnce());
    expect(api.finishModelDeletion).toHaveBeenCalledWith('cleaned');
  });

  it('waits for the settings and asks only once', async () => {
    vi.mocked(api.pendingModelDeletionCleanups).mockResolvedValue([]);
    const s = settings();
    const { rerender } = renderHook(({ loaded }) => usePendingDeletionCleanup({ ...s.store, cfg: loaded ? s.current() : null }), { initialProps: { loaded: false } });
    expect(api.pendingModelDeletionCleanups).not.toHaveBeenCalled();
    rerender({ loaded: true });
    rerender({ loaded: true });
    await waitFor(() => expect(api.pendingModelDeletionCleanups).toHaveBeenCalledOnce());
  });
});
