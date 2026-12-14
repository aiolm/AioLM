import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as api from '../../api';
import { publishRuntimeCatalog, type ProviderDescription } from '../../api/providers';
import { I18nProvider } from '../../i18n/i18n';
import { providerCopy } from '../../i18n/copy/providerCopy';
import { providerLabel, useProviderLabels } from './ProviderName';

vi.mock(import('../../api'), async original => ({ ...await original(), providerCatalog: vi.fn(), isNativeRuntimeAvailable: vi.fn() }));

const connection = 'custom.auto-0123456789abcdef';
const described = (id: string, engine: string) => ({ id, engine, server: 'openai-v1', availability: { supported: true, detail: '' }, options: [] }) as unknown as ProviderDescription;
const wrapper = ({ children }: { children: ReactNode }) => <I18nProvider initialLocale="en">{children}</I18nProvider>;

beforeEach(() => {
  vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
  vi.mocked(api.providerCatalog).mockReset().mockResolvedValue([]);
});
afterEach(() => publishRuntimeCatalog([]));

it('never shows a random connection ID as the engine name', () => {
  expect(providerLabel(connection, 'Inference engine')).toBe('Inference engine');
  publishRuntimeCatalog([described(connection, 'llama-server.exe')]);
  expect(providerLabel(connection, 'Inference engine')).toBe('llama-server.exe');
  expect(providerLabel('vllm', 'Inference engine')).toBe('vLLM');
  expect(providerLabel('llama.cpp', 'Inference engine')).toBe('llama.cpp');
});

it('shows a generic engine label until the catalog names the engine', async () => {
  let finish!: (catalog: ProviderDescription[]) => void;
  vi.mocked(api.providerCatalog).mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const { result } = renderHook(() => useProviderLabels([connection, 'llama.cpp', null]), { wrapper });
  expect(result.current).toEqual([providerCopy.en.engine, 'llama.cpp', '']);
  const catalog = [described(connection, 'llama-server.exe')];
  publishRuntimeCatalog(catalog);
  finish(catalog);
  await waitFor(() => expect(result.current[0]).toBe('llama-server.exe'));
  expect(api.providerCatalog).toHaveBeenCalledOnce();
});

it('does not request the catalog when every engine is already named', () => {
  renderHook(() => useProviderLabels(['llama.cpp', 'vllm']), { wrapper });
  expect(api.providerCatalog).not.toHaveBeenCalled();
});
