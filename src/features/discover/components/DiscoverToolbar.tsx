import { useRef } from 'react';
import PanelFeedback from '@/shared/components/feedback/PanelFeedback';
import StableLabel from '@/shared/components/display/StableLabel';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import { normalizeDisplayText } from '@/shared/lib/displayPaths';
import { CustomSelect } from '@/shared/components/controls/CustomSelect';
import { providerCopy } from '@/shared/i18n/copy/providerCopy';
import Icon from '@/shared/components/display/Icon';
import { useModelDownloads } from '@/shared/state/modelDownloadTask';
import type { HfSearchFormat, HfSortKey } from '@/shared/api/index';
import { isHfAuthError } from '../lib/discoverUtils';
import type { useDiscoverController } from '../hooks/useDiscoverController';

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
  return (
    <>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void runSearch(query, sort);
        }}
        className="app-search-bar discover-toolbar"
        aria-busy={searching || loadingFiles || localActiveCount > 0}
      >
          <div className="app-search-field">
            <Icon name="search" />
            <input
              ref={searchInputRef}
              id="discover-search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={providerCopy[locale].discoverPlaceholder}
              aria-label={t("extra.search")}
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
                <Icon name="close" size={16} />
              </button>
            )}
          </div>
          <CustomSelect
            ariaLabel={t("ui.discoverSort")}
            value={sort}
            options={SORT_KEYS.map((key) => ({ value: key, label: t(SORT_LABELS[key]) }))}
            onChange={changeSort}
          />
          <CustomSelect
            ariaLabel={providerCopy[locale].formats}
            value={format}
            options={[{ value: 'all', label: providerCopy[locale].allFormats }, ...FILTER_OPTIONS]}
            onChange={changeFormat}
          />
        <button
          type="submit"
          disabled={sameSearchInFlight}
          className="app-button app-button--secondary shrink-0" data-icon="search"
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
            {/* The file takes its own line so a long name is not split after the sentence. */}
            <div>{notice.message}</div>
            <div>{normalizeDisplayText(notice.file)}</div>
          </FeedbackBanner>
        )}
      </PanelFeedback>
    </>
  );
}
