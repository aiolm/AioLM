import { useEffect, useSyncExternalStore } from 'react';
import * as api from '../../api';
import { isExternalProvider, providerDisplayName, runtimeCatalogSnapshot, subscribeRuntimeCatalog, type ProviderId } from '../../api/providers';
import { useI18n } from '../../i18n/i18n';
import { providerCopy } from '../../i18n/copy/providerCopy';

const unnamed = (provider: string) => isExternalProvider(provider as ProviderId) && providerDisplayName(provider as ProviderId) === provider;

/**
 * External engine IDs are allocated per connection (`custom.auto-` plus random
 * hex), so they name nothing a reader recognizes. Show the registered engine
 * name, or a generic engine label until the catalog has it, never the ID.
 */
export function providerLabel(provider: string, unknown: string): string {
  return unnamed(provider) ? unknown : providerDisplayName(provider as ProviderId);
}

/** Labels for display only; routing and recorded identity keep the engine ID. */
export function useProviderLabels(providers: readonly (string | null | undefined)[]): string[] {
  const { locale } = useI18n();
  useSyncExternalStore(subscribeRuntimeCatalog, runtimeCatalogSnapshot, runtimeCatalogSnapshot);
  const missing = [...new Set(providers.filter((provider): provider is string => typeof provider === 'string' && unnamed(provider)))].sort().join('\n');
  useEffect(() => {
    if (missing && api.isNativeRuntimeAvailable()) void api.providerCatalog().catch(() => undefined);
  }, [missing]);
  return providers.map(provider => provider ? providerLabel(provider, providerCopy[locale].engine) : '');
}

export function useProviderLabel(provider: string | null | undefined): string {
  return useProviderLabels([provider])[0] ?? '';
}
