import { useRef } from 'react';
import PanelFeedback from '../../shared/ui/PanelFeedback';
import StableLabel from '../../shared/ui/StableLabel';
import FeedbackBanner from '../../shared/ui/FeedbackBanner';
import { CustomSelect } from '../../shared/ui/CustomSelect';
import { providerCopy } from '../../shared/i18n/providerCopy';
import { normalizeDisplayPath } from '../../shared/lib/displayPaths';
import { useModelDownloads } from '../../shared/state/modelDownloadTask';
import type { HfSearchFormat, HfSortKey } from '../../shared/api/index';
import { isHfAuthError } from './discoverUtils';
import type { useDiscoverController } from './useDiscoverController';

type DiscoverController = ReturnType<typeof useDiscoverController>;
type ArtifactFormat = HfSearchFormat;

const FILTER_OPTIONS: { value: Exclude<ArtifactFormat, 'all'>; label: string }[] = [
  { value: 'gguf', label: 'GGUF' },
  { value: 'safetensors', label: 'HF Safetensors' },
  { value: 'mlx', label: 'MLX Safetensors' },
];

const SORT_LABELS = {
  downloads: "ui.discoverSortDownloads",
  likes: "ui.discoverSortLikes",
  lastModified: "ui.discoverSortUpdated",
  trendingScore: "ui.discoverSortTrending",
} as const;

const SORT_KEYS = Object.keys(SORT_LABELS) as HfSortKey[];

export function DiscoverToolbar({ controller }: { controller: DiscoverController }) {
  const {
    store,
    t,
    locale,
    tokenCopy,
    modelsDir,
    query,
    setQuery,
    sort,
    selected,
    searching,
    sameSearchInFlight,
    loadingFiles,
    localActiveCount,
    format,
    changeFormat,
    changeSort,
    runSearch,
    error,
    setError,
    notice,
    setNotice,
    hfTokenNotice,
    setHfTokenNotice,
    openHfTokenDialog,
  } = controller;

  const searchInputRef = useRef<HTMLInputElement>(null);
  const modelDownloadTasks = useModelDownloads();
  const hasFailedModelDownload = modelDownloadTasks.some(
    (task) => task.state === 'failed' || task.state === 'crashed',
  );
  const destinationLabel = store.cfg?.models_dir
    ? normalizeDisplayPath(store.cfg.models_dir)
    : t("panel.loading");

  return (
    <>
      <header className="app-page-header">
        <div className="min-w-0">
          <h1 className="app-page-title">{providerCopy[locale].discoverTitle}</h1>
          <p className="app-page-description">{providerCopy[locale].discoverDescription}</p>
        </div>
        <div className="discover-destination">
          <span className="discover-destination__label">{t("panel.destination")}</span>
          <span className="discover-destination__path font-mono" title={destinationLabel}>
            {destinationLabel}
          </span>
        </div>
      </header>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          void runSearch(query, sort);
        }}
        className="discover-toolbar"
        aria-busy={searching || loadingFiles || localActiveCount > 0}
      >
        <label className="discover-toolbar-field discover-toolbar-search" htmlFor="discover-search">
          {t("extra.search")}
          <div className="app-search-field">
            <input
              ref={searchInputRef}
              id="discover-search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={providerCopy[locale].discoverPlaceholder}
              className="app-input"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  searchInputRef.current?.focus();
                }}
                className="app-search-clear app-icon-button app-icon-button--sm"
                aria-label={tokenCopy.clearFilter}
                title={tokenCopy.clearFilter}
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 12 12"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <path d="M3 3 9 9M9 3 3 9" />
                </svg>
              </button>
            )}
          </div>
        </label>
        <label className="discover-toolbar-field">
          {t("ui.discoverSort")}
          <CustomSelect
            ariaLabel={t("ui.discoverSort")}
            value={sort}
            options={SORT_KEYS.map((key) => ({ value: key, label: t(SORT_LABELS[key]) }))}
            onChange={changeSort}
          />
        </label>
        <label className="discover-toolbar-field">
          {providerCopy[locale].formats}
          <CustomSelect
            ariaLabel={providerCopy[locale].formats}
            value={format}
            options={[{ value: 'all', label: providerCopy[locale].allFormats }, ...FILTER_OPTIONS]}
            onChange={changeFormat}
          />
        </label>
        <button
          type="submit"
          disabled={sameSearchInFlight}
          className="app-button app-button--primary shrink-0 ui-min-width-120px"
        >
          <StableLabel
            value={sameSearchInFlight ? t("panel.scanning") : t("panel.searchModels")}
            labels={[t("panel.scanning"), t("panel.searchModels")]}
          />
        </button>
      </form>

      {error && hasFailedModelDownload && (
        <FeedbackBanner
          tone="error"
          title={t("error.wrong")}
          onDismiss={() => setError(null)}
          action={
            isHfAuthError(error)
              ? { label: tokenCopy.gatedConfigure, onClick: openHfTokenDialog }
              : undefined
          }
        >
          {error}
        </FeedbackBanner>
      )}
      <PanelFeedback>
        {error && !hasFailedModelDownload && (
          <FeedbackBanner
            tone="error"
            title={t("error.wrong")}
            onDismiss={() => setError(null)}
            action={
              isHfAuthError(error)
                ? { label: tokenCopy.gatedConfigure, onClick: openHfTokenDialog }
                : undefined
            }
          >
            {error}
          </FeedbackBanner>
        )}
        {hfTokenNotice && (
          <FeedbackBanner tone="success" onDismiss={() => setHfTokenNotice(null)}>
            {hfTokenNotice}
          </FeedbackBanner>
        )}
        {notice?.repo === selected?.id && notice?.destination === modelsDir && (
          <FeedbackBanner tone="success" title={t("panel.downloadComplete")} onDismiss={() => setNotice(null)}>
            {notice.message}
          </FeedbackBanner>
        )}
      </PanelFeedback>
    </>
  );
}
