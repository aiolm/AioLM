import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/shared/api/index';
import { IpcError } from '@/shared/api/ipcError';
import type { PendingRuntimeDownload } from '@/shared/api/types';
import { runtimeInventoryRevision } from '@/shared/runtime/runtimeInventoryEvents';
import {
  RUNTIME_DOWNLOAD_TASK_ID,
  discardRuntimeDownload,
  findActiveDownloadForRuntimePending,
  getRuntimePendingSnapshot,
  refreshRuntimePendingDownloads,
  resetRuntimePendingStoreForTests,
  resumeRuntimeDownload,
} from './runtimePendingStore';
import { finishTask, getTaskSnapshot, registerTask, removeTask } from '@/shared/state/taskRegistry';

vi.mock('@/shared/api/index', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/shared/api/index')>(),
  rtPendingDownloads: vi.fn(async () => []),
  rtDiscardPendingDownload: vi.fn(async () => undefined),
  rtInstall: vi.fn(async () => ({
    backend: 'cuda',
    build: 'b10638',
    dir: '/synthetic/cuda',
    size_mb: 1,
  })),
  rtInstallPr: vi.fn(async () => ({
    backend: 'vulkan',
    build: 'pr7',
    dir: '/synthetic/vulkan',
    size_mb: 1,
  })),
  rtCancel: vi.fn(async () => undefined),
  onRuntimeProgress: vi.fn(async () => () => undefined),
}));

const cudaInterrupted = (): PendingRuntimeDownload => ({
  id: 'rt-cuda',
  kind: 'release',
  backend: 'cuda',
  build: 'b10638',
  source: null,
  commit: null,
  file_name: 'llama-b10638-bin-win-cuda-x64.zip',
  total: 1000,
  received: 400,
  updated_at: 10,
  files: [{ name: 'llama-b10638-bin-win-cuda-x64.zip', total: 1000 }],
});

const prInterrupted = (overrides?: Partial<PendingRuntimeDownload>): PendingRuntimeDownload => ({
  id: 'rt-pr',
  kind: 'pr',
  backend: 'vulkan',
  build: 'pr27342',
  source: '#27342',
  commit: 'c'.repeat(40),
  file_name: 'llama-pr27342-bin-win-vulkan-x64.zip',
  total: 0,
  received: 512,
  updated_at: 1,
  files: [{ name: 'llama-pr27342-bin-win-vulkan-x64.zip', total: null }],
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.rtPendingDownloads).mockResolvedValue([]);
  resetRuntimePendingStoreForTests();
  for (const task of getTaskSnapshot()) removeTask(task.id);
});

afterEach(() => {
  resetRuntimePendingStoreForTests();
  for (const task of getTaskSnapshot()) removeTask(task.id);
});

describe('runtime pending downloads', () => {
  it('reads the interrupted engine list', async () => {
    const entry = cudaInterrupted();
    vi.mocked(api.rtPendingDownloads).mockResolvedValue([entry]);
    await refreshRuntimePendingDownloads();
    expect(getRuntimePendingSnapshot().entries).toEqual([entry]);
  });

  it('resumes a release install under the shared runtime task and clears the entry afterwards', async () => {
    vi.mocked(api.rtPendingDownloads)
      .mockResolvedValueOnce([cudaInterrupted()])
      .mockResolvedValue([]);
    await refreshRuntimePendingDownloads();

    const revisionBefore = runtimeInventoryRevision();
    const resuming = resumeRuntimeDownload(cudaInterrupted(), { label: 'llama.cpp · CUDA (NVIDIA) · b10638' });
    // While the install is in flight, the paused entry is already reserved.
    expect(getRuntimePendingSnapshot().resumingIds.has('rt-cuda')).toBe(true);
    const task = getTaskSnapshot().find((item) => item.id === RUNTIME_DOWNLOAD_TASK_ID);
    expect(task).toMatchObject({
      state: 'running',
      kind: 'runtime',
      downloadKind: 'runtime',
      pausable: true,
      runtimeRef: { backend: 'cuda', build: 'b10638' },
    });

    await resuming;
    expect(api.rtInstall).toHaveBeenCalledWith('cuda', 'b10638');
    expect(getTaskSnapshot().find((item) => item.id === RUNTIME_DOWNLOAD_TASK_ID)?.state).toBe('completed');
    expect(runtimeInventoryRevision()).toBeGreaterThan(revisionBefore);
    // The backend cleared the entry when the install finished.
    expect(getRuntimePendingSnapshot().entries).toEqual([]);
    expect(getRuntimePendingSnapshot().resumingIds.size).toBe(0);
  });

  it('resumes a PR artifact install with the recorded source and confirmed commit', async () => {
    const entry = prInterrupted();
    vi.mocked(api.rtPendingDownloads)
      .mockResolvedValueOnce([entry])
      .mockResolvedValue([]);
    await refreshRuntimePendingDownloads();
    await resumeRuntimeDownload(entry, { label: 'llama.cpp · PR · Vulkan' });
    expect(api.rtInstallPr).toHaveBeenCalledWith('vulkan', '#27342', 'c'.repeat(40));
    expect(api.rtInstall).not.toHaveBeenCalled();
  });

  it('refuses a PR entry that lost the confirmation it needs', async () => {
    const entry = prInterrupted({ commit: null });
    await resumeRuntimeDownload(entry, { label: 'llama.cpp · PR · Vulkan' });
    expect(api.rtInstallPr).not.toHaveBeenCalled();
    expect(api.rtInstall).not.toHaveBeenCalled();
    expect(getTaskSnapshot()).toHaveLength(0);
  });

  it('will not start a resume while another engine operation runs', async () => {
    registerTask({ id: RUNTIME_DOWNLOAD_TASK_ID, kind: 'runtime', label: 'Other engine work', interruptible: true });
    await resumeRuntimeDownload(cudaInterrupted(), { label: 'llama.cpp · CUDA (NVIDIA) · b10638' });
    expect(api.rtInstall).not.toHaveBeenCalled();
  });

  it('ends the task as paused (cancelled) when the user cancels a resume again', async () => {
    vi.mocked(api.rtInstall).mockRejectedValueOnce(new IpcError('cancelled', 'runtime install cancelled'));
    await resumeRuntimeDownload(cudaInterrupted(), { label: 'llama.cpp · CUDA (NVIDIA) · b10638' });
    const task = getTaskSnapshot().find((item) => item.id === RUNTIME_DOWNLOAD_TASK_ID);
    // 'cancelled' + pausable is the paused reading; bytes stay resumable.
    expect(task?.state).toBe('cancelled');
    expect(getRuntimePendingSnapshot().error).toBeNull();
  });

  it('surfaces a failed resume as a task failure and a store error', async () => {
    vi.mocked(api.rtInstall).mockRejectedValueOnce(new IpcError('internal', 'synthetic disk full'));
    await resumeRuntimeDownload(cudaInterrupted(), { label: 'llama.cpp · CUDA (NVIDIA) · b10638' });
    const task = getTaskSnapshot().find((item) => item.id === RUNTIME_DOWNLOAD_TASK_ID);
    expect(task?.state).toBe('failed');
    expect(getRuntimePendingSnapshot().error).toBe('synthetic disk full');
  });

  it('discards staged engine bytes unless the same install is running', async () => {
    const entry = cudaInterrupted();
    vi.mocked(api.rtPendingDownloads).mockResolvedValueOnce([entry]);
    await refreshRuntimePendingDownloads();

    // A matching running install guards the discard, so bytes cannot be
    // deleted out from under an in-flight download.
    registerTask({
      id: RUNTIME_DOWNLOAD_TASK_ID,
      kind: 'runtime',
      label: 'llama.cpp · CUDA (NVIDIA) · b10638',
      interruptible: true,
      runtimeRef: { backend: 'cuda', build: 'b10638' },
    });
    await discardRuntimeDownload(entry.id);
    expect(api.rtDiscardPendingDownload).not.toHaveBeenCalled();

    finishTask(RUNTIME_DOWNLOAD_TASK_ID, 'cancelled');
    await discardRuntimeDownload(entry.id);
    expect(api.rtDiscardPendingDownload).toHaveBeenCalledWith(entry.id);
    expect(getRuntimePendingSnapshot().entries).toEqual([]);
  });

  it('matches only the active install for the same backend and build', () => {
    const entry = cudaInterrupted();
    registerTask({
      id: RUNTIME_DOWNLOAD_TASK_ID,
      kind: 'runtime',
      label: 'llama.cpp · CUDA (NVIDIA) · b10638',
      state: 'running',
      interruptible: true,
      runtimeRef: { backend: 'cuda', build: 'b10639' },
    });
    expect(findActiveDownloadForRuntimePending(entry)).toBe(false);
    registerTask({
      id: RUNTIME_DOWNLOAD_TASK_ID,
      kind: 'runtime',
      label: 'llama.cpp · CUDA (NVIDIA) · b10638',
      state: 'running',
      interruptible: true,
      runtimeRef: { backend: 'cuda', build: 'b10638' },
    });
    expect(findActiveDownloadForRuntimePending(entry)).toBe(true);
  });

  it('subscribes to runtime progress during Downloads Center resume even without RuntimesPanel', async () => {
    let listener: ((progress: api.DownloadProgress) => void) | undefined;
    const unlisten = vi.fn();
    let finishInstall!: (value: api.InstalledRuntime) => void;
    let now = 1000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.mocked(api.onRuntimeProgress).mockImplementationOnce(async (cb) => {
      listener = cb;
      return unlisten;
    });
    vi.mocked(api.rtInstall).mockImplementationOnce(
      () => new Promise<api.InstalledRuntime>((resolve) => { finishInstall = resolve; }),
    );
    try {
      const resuming = resumeRuntimeDownload(cudaInterrupted(), {
        label: 'llama.cpp · CUDA (NVIDIA) · b10638',
      });
      await vi.waitFor(() => expect(listener).toBeTypeOf('function'));

      now = 1000;
      listener?.({ backend: 'cuda', build: 'b10638', phase: 'downloading', received: 0, total: 10_000_000 });
      now = 2000;
      listener?.({ backend: 'cuda', build: 'b10638', phase: 'downloading', received: 2_000_000, total: 10_000_000 });

      expect(getTaskSnapshot().find((task) => task.id === RUNTIME_DOWNLOAD_TASK_ID)).toMatchObject({
        phase: 'downloading',
        received: 2_000_000,
        total: 10_000_000,
        speedBps: 2_000_000,
      });

      finishInstall({ backend: 'cuda', build: 'b10638', dir: '/synthetic/cuda', size_mb: 1 });
      await resuming;
      expect(unlisten).toHaveBeenCalledOnce();
    } finally {
      nowSpy.mockRestore();
    }
  });
});
