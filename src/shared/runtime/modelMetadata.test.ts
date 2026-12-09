// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import { modelMetadata } from '../api/commands';
import { invalidateModelMetadata, peekModelMetadata, readModelMetadata, seedModelMetadata } from './modelMetadata';
import type { ModelMetadata } from '../api/types';
import { defined } from '../../testing/assertDefined';

vi.mock('../api/commands', () => ({ modelMetadata: vi.fn() }));
beforeEach(() => { invalidateModelMetadata(); vi.resetAllMocks(); });

it('reuses results until a rescan invalidates them, and retries failures', async () => {
  vi.mocked(modelMetadata).mockResolvedValue({ architecture: 'qwen4exp' });
  expect(await readModelMetadata('models/example.gguf')).toEqual({ architecture: 'qwen4exp' });
  await readModelMetadata('models/example.gguf');
  expect(modelMetadata).toHaveBeenCalledTimes(1);
  invalidateModelMetadata();
  vi.mocked(modelMetadata).mockRejectedValueOnce(new Error('unavailable'));
  await expect(readModelMetadata('models/example.gguf')).rejects.toThrow('unavailable');
  await readModelMetadata('models/example.gguf');
  expect(modelMetadata).toHaveBeenCalledTimes(3);
});

it('deduplicates pending reads and limits concurrent header access', async () => {
  const finish: Array<(value: ModelMetadata) => void> = [];
  vi.mocked(modelMetadata).mockImplementation(() => new Promise(resolve => finish.push(resolve)));
  const reads = Array.from({ length: 6 }, (_, i) => readModelMetadata(`models/${i}.gguf`));
  expect(readModelMetadata('models/0.gguf')).toBe(reads[0]);
  await vi.waitFor(() => expect(modelMetadata).toHaveBeenCalledTimes(4));
  defined(finish[0])({ architecture: 'qwen4exp' });
  defined(finish[1])({});
  await vi.waitFor(() => expect(modelMetadata).toHaveBeenCalledTimes(6));
  finish.slice(2).forEach(resolve => resolve({}));
  await Promise.all(reads);
});

it('exposes synchronously resolved or seeded metadata and clears on invalidation', async () => {
  expect(peekModelMetadata('models/a.gguf')).toBeUndefined();
  vi.mocked(modelMetadata).mockResolvedValueOnce({ download_repository: 'synthetic-org/model-a' });
  await readModelMetadata('models/a.gguf');
  expect(peekModelMetadata('models/a.gguf')).toEqual({ download_repository: 'synthetic-org/model-a' });

  seedModelMetadata('models/b.gguf', { author: 'Seeded Author' });
  expect(peekModelMetadata('models/b.gguf')).toEqual({ author: 'Seeded Author' });
  await expect(readModelMetadata('models/b.gguf')).resolves.toEqual({ author: 'Seeded Author' });
  expect(modelMetadata).toHaveBeenCalledTimes(1);

  invalidateModelMetadata();
  expect(peekModelMetadata('models/a.gguf')).toBeUndefined();
  expect(peekModelMetadata('models/b.gguf')).toBeUndefined();
});
