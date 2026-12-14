import ModelBadges from '@/shared/components/model/ModelBadges';
import Badge from '@/shared/components/display/Badge';
import ModelIcon from '@/shared/components/model/ModelIcon';
import type { useDiscoverController } from '../hooks/useDiscoverController';

type DiscoverController = ReturnType<typeof useDiscoverController>;

function formatCount(locale: string, value: number): string {
  return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

export function DiscoverRepoList({ controller }: { controller: DiscoverController }) {
  const { t, locale, results, listed, selected, searching, inspect } = controller;

  return (
    <div
      className="discover-results relative min-h-0 overflow-auto app-card app-card--flush"
      role="region"
      tabIndex={0}
      aria-label={t("extra.searchResults")}
    >
      <div className="sticky top-0 z-10 border-b px-4 py-2.5 text-xs font-semibold ui-border-color-border ui-background-surface-muted ui-color-faint">
        {t("extra.searchResults")} {results.length ? `(${results.length})` : ""}
      </div>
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
        <div role="list" className="space-y-1.5 px-4 py-3">
          {results.map((model) => (
            <div key={model.id} role="listitem">
              <button
                type="button"
                onClick={() => void inspect(model)}
                aria-current={selected?.id === model.id ? "true" : undefined}
                className={`app-list-row block w-full${selected?.id === model.id ? " is-selected" : ""}`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <ModelIcon model={model.id} />
                  <span className="min-w-0 app-text-wrap text-sm font-medium ui-color-ink">{model.id}</span>
                </div>
                <ModelBadges
                  mode="compact"
                  model={model.id}
                  repository={model.id}
                  tags={[...model.tags, ...(model.pipeline_tag ? [model.pipeline_tag] : [])]}
                />
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums ui-color-faint">
                  <span>
                    {formatCount(locale, model.downloads)} {t("panel.downloads")}
                  </span>
                  <span>
                    <span aria-hidden="true">♥ </span>
                    <span className="sr-only">{t("panel.likes")} </span>
                    {formatCount(locale, model.likes)}
                  </span>
                  {model.gated && <Badge tone="warning">{t("panel.gated")}</Badge>}
                </div>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
