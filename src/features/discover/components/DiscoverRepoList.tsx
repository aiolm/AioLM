import Badge from '@/shared/components/display/Badge';
import Icon from '@/shared/components/display/Icon';
import ModelTile from '@/shared/components/model/ModelTile';
import type { useDiscoverController } from '../hooks/useDiscoverController';

type DiscoverController = ReturnType<typeof useDiscoverController>;

function formatCount(locale: string, value: number): string {
  return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

export function DiscoverRepoList({ controller }: { controller: DiscoverController }) {
  const { t, locale, results, listed, selected, searching, inspect } = controller;

  return (
    <div
      className="discover-results relative min-h-0 overflow-auto"
      role="region"
      tabIndex={0}
      aria-label={t("extra.searchResults")}
    >
      {searching && results.length === 0 && (
        <div className="p-6 text-center text-sm ui-color-muted" role="status">
          {t("extra.searching")}
        </div>
      )}
      {searching && results.length > 0 && (
        <span className="sr-only" role="status">
          {t("extra.searching")}
        </span>
      )}
      {!searching && results.length === 0 && (
        <div className="p-6 text-center text-xs leading-relaxed ui-color-faint">
          {listed ? t("ui.discoverNoResults") : t("ui.searchHint")}
        </div>
      )}
      {results.length > 0 && (
        <div role="list" className="discover-repo-list">
          {results.map((model) => (
            <div key={model.id} role="listitem">
              <button
                type="button"
                onClick={() => void inspect(model)}
                aria-current={selected?.id === model.id ? "true" : undefined}
                className={`discover-repo${selected?.id === model.id ? " is-selected" : ""}`}
              >
                <ModelTile model={model.id} size={34} />
                <span className="min-w-0">
                  <span className="discover-repo__name app-text-wrap">{model.id}</span>
                  <span className="discover-repo__facts">
                    <span>{formatCount(locale, model.downloads)} {t("panel.downloads")}</span>
                    <span>{t("panel.likes")} {formatCount(locale, model.likes)}</span>
                    {model.gated && <Badge tone="warning">{t("panel.gated")}</Badge>}
                  </span>
                </span>
                <Icon name="right" size={16} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
