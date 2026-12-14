import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import * as api from '@/shared/api/index';
import { hfTokenCopy } from '@/shared/i18n/copy/hfTokenCopy';
import { useI18n } from '@/shared/i18n/i18n';
import { modelActions } from '@/shared/i18n/copy/modelActionsCopy';
import { useDraftGuard } from '@/shared/components/feedback/draftGuard';
import { refreshHfTokenStatus, useHfTokenStatus } from '@/shared/state/hfTokenStore';
import { useModelSettings } from '@/shared/state/modelSettingsContext';
import { modelChoiceRequest } from '@/shared/state/modelSettingsContext';
import { previewExecution } from '@/shared/state/modelExecutionState';
import type { DiscoverProps, DownloadedChoice, DownloadNotice } from '../lib/discoverControllerTypes';
import { discoverTokenCopy } from '../copy/discoverTokenCopy';
import { isHfAuthError } from '../lib/discoverUtils';
import { useDiscoverCatalog } from './useDiscoverCatalog';
import { useDiscoverTransfers } from './useDiscoverTransfers';
import { usePendingDownloads } from './usePendingDownloads';

/** Composes catalog, concurrent transfers and dialog handoff without assigning an artifact an engine. */
export function useDiscoverController({ store, active = true, onSelectModel, onOpenModels }: DiscoverProps) {
  const { t, locale } = useI18n();
  const [includeCompanions, setIncludeCompanions] = useState(false);
  const [fileFilter, setFileFilter] = useState('');
  const { configured: hfTokenConfigured } = useHfTokenStatus();
  const [hfTokenDialogOpen, setHfTokenDialogOpen] = useState(false);
  const [hfTokenNotice, setHfTokenNotice] = useState<string | null>(null);
  const modelSettings = useModelSettings();
  const modelCopy = modelActions(locale);
  const tokenCopy = discoverTokenCopy[locale];
  const [downloadedChoices, setDownloadedChoices] = useState<DownloadedChoice[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<DownloadNotice | null>(null);
  const guard = useDraftGuard();
  const latestStore = useRef(store);
  latestStore.current = store;
  const modelsDir = store.cfg?.models_dir ?? '';

  const recordDownloadedChoice = useCallback((choice: DownloadedChoice) => {
    setDownloadedChoices((current) => [
      choice,
      ...current.filter(
        (item) =>
          !(
            item.repo === choice.repo &&
            item.destination === choice.destination &&
            (item.filePath ?? '') === (choice.filePath ?? '')
          ),
      ),
    ]);
  }, []);

  const clearDownloadedChoice = useCallback(
    (target: { repo: string; destination: string; filePath?: string }) => {
      setDownloadedChoices((current) =>
        current.filter(
          (item) =>
            !(
              item.repo === target.repo &&
              item.destination === target.destination &&
              (item.filePath ?? '') === (target.filePath ?? '')
            ),
        ),
      );
    },
    [],
  );

  const resetFeedback = useCallback(() => {
    setError(null);
    setNotice(null);
    setDownloadedChoices([]);
  }, []);

  const catalog = useDiscoverCatalog({ active, modelsDir, resetFeedback, setIncludeCompanions, setError });
  const transfers = useDiscoverTransfers({
    store,
    latestStore,
    catalog,
    includeCompanions,
    modelSettings,
    guard,
    t,
    setError,
    setNotice,
    recordDownloadedChoice,
    clearDownloadedChoice,
    onSelectModel,
    onOpenModels,
  });
  const pendingDownloads = usePendingDownloads({
    active,
    setError,
    setNotice,
    recordDownloadedChoice,
    setInstalledRevision: catalog.setInstalledRevision,
  });
  const { selected } = catalog;
  const currentDownloadedChoices = downloadedChoices.filter(
    (choice) => choice.repo === selected?.id && choice.destination === modelsDir,
  );

  useEffect(() => {
    setFileFilter('');
  }, [selected?.id]);

  useEffect(() => {
    if (!active) return;
    void refreshHfTokenStatus();
  }, [active]);

  const openHfTokenDialog = useCallback(() => {
    setHfTokenNotice(null);
    setHfTokenDialogOpen(true);
  }, []);

  const closeHfTokenDialog = useCallback(() => {
    setHfTokenDialogOpen(false);
  }, []);

  const handleHfTokenSaved = useCallback(() => {
    setHfTokenDialogOpen(false);
    setHfTokenNotice(hfTokenCopy[locale].saved);
    setError((current) => (isHfAuthError(current) ? null : current));
    if (catalog.selected && catalog.currentInspectionError) {
      void catalog.inspect(catalog.selected);
    }
  }, [catalog, locale]);

  const configureDownloaded = (choice: { path: string; projector: boolean }) => {
    const cfg = latestStore.current.getConfig();
    if (!cfg) return;
    try {
      const config = choice.projector
        ? { ...cfg, mmproj: choice.path }
        : { ...cfg, ...previewExecution(cfg, choice.path), active_model: choice.path };
      if (modelSettings) {
        // A projector attaches to the default slot's model; a new model may load beside it.
        modelSettings.open(choice.projector
          ? { target: { kind: 'default' }, config, section: 'adapters' }
          : modelChoiceRequest(cfg, latestStore.current.status.state, config, 'model'));
      } else {
        void guard
          .run(async () => {
            if (!['stopped', 'failed', 'crashed'].includes(latestStore.current.status.state)) {
              throw new Error(t('ui.stopBeforeDownload'));
            }
            await latestStore.current.updateConfig((current) =>
              choice.projector
                ? { mmproj: choice.path }
                : { ...previewExecution(current, choice.path), active_model: choice.path },
            );
            if (onSelectModel && !choice.projector) await onSelectModel(choice.path);
            onOpenModels?.();
          })
          .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const openModelCard = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!selected || !api.isNativeRuntimeAvailable()) return;
    event.preventDefault();
    void api.hfOpenModelCard(selected.id).catch((caught: unknown) => {
      setError(caught instanceof Error ? caught.message : String(caught));
    });
  };

  return {
    store,
    t,
    locale,
    tokenCopy,
    includeCompanions,
    setIncludeCompanions,
    modelCopy,
    error,
    setError,
    notice,
    setNotice,
    fileFilter,
    setFileFilter,
    hfTokenConfigured,
    hfTokenDialogOpen,
    hfTokenNotice,
    setHfTokenNotice,
    openHfTokenDialog,
    closeHfTokenDialog,
    handleHfTokenSaved,
    modelsDir,
    currentDownloadedChoices,
    configureDownloaded,
    ...catalog,
    ...transfers,
    ...pendingDownloads,
    openModelCard,
  };
}
