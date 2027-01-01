import * as api from '@/shared/api';
import { type Locale } from '@/shared/i18n/i18n';
import { formatModelLabel, modelPathIdentity, normalizeDisplayPath, normalizeDisplayText } from '@/shared/lib/displayPaths';
import { formatMebibytes } from '@/shared/lib/units';
import Icon from '@/shared/components/display/Icon';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import ModelBadges, { unknownFormat } from '@/shared/components/model/ModelBadges';
import ModelTile from '@/shared/components/model/ModelTile';
import './model-settings.css';
import type { ModelSettingsDialogController } from '../hooks/useModelSettingsDialogController';
const modalityLabel: Record<Locale, Record<string, string>> = {
  en: { text: 'text', image: 'image', audio: 'audio', video: 'video' },
  ko: { text: '텍스트', image: '이미지', audio: '오디오', video: '비디오' },
  ja: { text: 'テキスト', image: '画像', audio: '音声', video: '動画' },
  zh: { text: '文本', image: '图像', audio: '音频', video: '视频' },
};
export default function ModelSettingsModelPicker({ controller }: { controller: ModelSettingsDialogController }) {
  const { t, locale, copy, help, id, cfg, provider, query, setQuery, pathDraft, setPathDraft, catalog, selectedMetadata, enteredPath, pathImeHandlers, pathPending, chooseModel, models } = controller;
  const activeModelIdentity = modelPathIdentity(cfg.active_model);
  const isSelectedModel = (path: string) => path === cfg.active_model || (Boolean(activeModelIdentity) && modelPathIdentity(path) === activeModelIdentity);
  return (
            <div className="model-settings-fields">
              <p id={`${id}-model-help`} className="app-section-hint">{help.model}</p>
              {api.isExternalProvider(provider) && <p className="app-section-hint">{catalog.selection?.source === 'runtime-bindings' ? copy.runtimeBindings : copy.unverifiedCatalog}</p>}
              {catalog.selection?.source === 'runtime-bindings' && <button type="button" className="app-button app-button--secondary" onClick={catalog.exploreLibrary}>{copy.exploreModels}</button>}
              <div role="search" className="model-settings-model-toolbar">
                <span className="app-search-field"><Icon name="search" /><input type="search" className="app-input" value={query} onChange={event => setQuery(event.target.value)} placeholder={copy.search} aria-label={copy.search} autoCorrect="off" autoCapitalize="none" spellCheck={false} /></span>
                <button type="button" className="app-icon-button" aria-label={copy.refresh} title={copy.refresh} onClick={catalog.refresh}><Icon name="refresh" /></button>
              </div>
              {catalog.error && <FeedbackBanner tone="error">{normalizeDisplayText(catalog.error)}</FeedbackBanner>}
              {catalog.loading && <p role="status">{t('extra.loading')}</p>}
              {catalog.truncated && <p role="status">{copy.truncated}</p>}
              <ul className="model-settings-models">{models.map(model => {
                const isSelected = isSelectedModel(model.path);
                const formatLabel = model.artifact?.format === 'unknown' ? unknownFormat[locale] : model.artifact?.format;
                const modalitiesLabel = model.artifact
                  ? Object.entries(model.artifact.modalities)
                      .filter(([, enabled]) => enabled)
                      .map(([name]) => Object.prototype.hasOwnProperty.call(modalityLabel[locale], name) ? modalityLabel[locale][name] : name)
                      .join(', ')
                  : '';
                const sizeLabel = model.artifact?.format === 'unknown' ? '—' : formatMebibytes(model.size_mb);
                const missingShards = model.shards?.missing.length
                  ? t('ui.modelShardsMissing', { count: model.shards.missing.length, total: model.shards.total })
                  : '';
                // The file name already ends in the format of a GGUF model.
                const metaParts = [model.artifact?.format === 'gguf' ? '' : formatLabel, modalitiesLabel, sizeLabel].filter(Boolean);
                return <li key={model.path}><button type="button" onKeyDown={event => {
                  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
                  const buttons = Array.from(event.currentTarget.closest('ul')!.querySelectorAll<HTMLButtonElement>('button:not([disabled])'));
                  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
                  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
                  event.preventDefault(); buttons[next]?.focus();
                }} className={`model-settings-model${isSelected ? ' is-selected' : ''}`} disabled={!!model.shards?.missing.length || !!model.artifact?.incomplete || !!model.artifact?.missing.length}
                  onClick={() => chooseModel(model.path)} aria-describedby={`${id}-model-help`} aria-pressed={isSelected} title={normalizeDisplayPath(model.path)}><span className="app-radio-mark" aria-hidden="true" /><ModelTile model={model.name} size={34} /><span className="model-settings-model-text"><strong>{formatModelLabel(model.name)}</strong><ModelBadges mode="compact" model={model.name} localPath={model.artifact && model.artifact.format !== 'gguf' ? undefined : model.path} metadata={isSelected ? selectedMetadata : undefined} artifact={model.artifact} />
                  {metaParts.length > 0 && <span className="model-settings-model-meta">{metaParts.map((part, index) => <span key={index} className="model-settings-model-meta__item">{part}</span>)}</span>}
                  {missingShards && <small className="model-settings-model-alert ui-color-danger">{missingShards}</small>}
                  {api.isExternalProvider(provider) && !api.modelLoadable(model, provider) && <small>{copy.unverifiedModel}</small>}</span>{isSelected && <span className="sr-only">{copy.selected}</span>}</button></li>;
              })}</ul>
              {!catalog.loading && !models.length && <p className="app-section-hint">{copy.empty}</p>}
              <label>{copy.path}<input className="app-input" aria-label={copy.path} aria-describedby={`${id}-path-help`} value={pathDraft} onChange={event => setPathDraft(event.target.value)} {...pathImeHandlers} /><span id={`${id}-path-help`} className="app-section-hint">{api.isExternalProvider(provider) ? copy.externalModelPath : help.path}</span></label>
              {pathPending && <button type="button" className="app-button app-button--secondary" disabled={!pathDraft.trim()} data-icon="open" onClick={() => chooseModel(enteredPath)}>{copy.load}</button>}
            </div>
  );
}
