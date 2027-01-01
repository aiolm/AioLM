import { useState, type ReactNode } from 'react';
import type * as api from '@/shared/api/index';
import { useI18n } from '@/shared/i18n/i18n';
import { useVisibleModelMetadata } from '@/shared/hooks/useVisibleModelMetadata';
import { formatModelLabel, normalizeDisplayPath } from '@/shared/lib/displayPaths';
import { formatMebibytes } from '@/shared/lib/units';
import Badge from '@/shared/components/display/Badge';
import Icon from '@/shared/components/display/Icon';
import RowMenu, { type RowMenuItem } from '@/shared/components/controls/RowMenu';
import ModelBadges, { modelBadges } from '@/shared/components/model/ModelBadges';
import { modelPublishers } from '@/shared/components/model/ModelPublisher';
import ModelTile from '@/shared/components/model/ModelTile';
import { modelLibraryCopy } from '../copy/modelLibraryCopy';

/**
 * One line of the model table. The columns answer which file to pick; the path,
 * every other property and the update state open below the line from its menu.
 */
export default function ModelRow({ model, loaded, onPick, pickDisabled, pickLabel, action, menu, updateAvailable, copied, updateLine, notices }: {
  model: api.GgufModel;
  loaded: boolean;
  /** Makes the name itself choose the model, where no separate action opens its settings. */
  onPick?: (() => void) | undefined;
  pickDisabled?: boolean;
  pickLabel?: string;
  action: ReactNode;
  menu: RowMenuItem[];
  updateAvailable: boolean;
  /** Its path was just copied; the menu that did it has closed. */
  copied: boolean;
  updateLine?: ReactNode;
  notices?: ReactNode;
}) {
  const { t, locale } = useI18n();
  const copy = modelLibraryCopy[locale];
  const [open, setOpen] = useState(false);
  const isGguf = !model.artifact || model.artifact.format === 'gguf';
  const { ref, metadata } = useVisibleModelMetadata(isGguf ? model.path : undefined);
  const facts = modelBadges(model.name, metadata);
  const fact = (kind: string) => facts.find(item => item.kind === kind)?.value;
  const name = formatModelLabel(model.name);
  const publisher = modelPublishers(metadata, model.artifact?.repository)[0]?.name;
  const missing = model.shards?.missing.length ?? 0;
  const origin = [publisher, fact('parameters'), isGguf ? undefined : model.artifact?.format].filter(Boolean).join(', ');
  const label = <>
    <span className="models-model-title app-text-wrap">{name}{model.is_vision && <Badge>{t('ui.visionTag')}</Badge>}</span>
    {origin && <span className="models-model-origin app-text-wrap">{origin}</span>}
    {model.shards && <span className={`models-model-origin app-text-wrap${missing ? ' ui-color-danger' : ''}`}>{missing ? t('ui.modelShardsMissing', { count: missing, total: model.shards.total }) : t('ui.modelShards', { count: model.shards.total })}</span>}
  </>;
  const path = normalizeDisplayPath(model.path);
  return (
    <div role="listitem" className={`models-model-row${loaded ? ' is-loaded' : ''}`}>
      <span ref={ref} className="models-model-tile"><ModelTile model={model.name} size={40} /></span>
      {onPick
        ? <button type="button" className="models-model-name" aria-label={pickLabel} title={path} disabled={pickDisabled} onClick={onPick}>{label}</button>
        : <div className="models-model-name" title={path}>{label}</div>}
      <span className="models-model-facts">
        <span className="models-model-fact"><span className="sr-only">{copy.quantization}: </span>{fact('quantization') ?? '—'}</span>
        <span className="models-model-fact models-model-fact--end"><span className="sr-only">{copy.context}: </span>{fact('context') ?? '—'}</span>
        <span className="models-model-fact models-model-fact--end models-model-size"><span className="sr-only">{copy.size}: </span>{model.artifact?.format === 'unknown' ? '—' : formatMebibytes(model.size_mb)}</span>
      </span>
      <span className="models-model-actions">
        {updateAvailable && <Badge tone="info">{copy.updateAvailable}</Badge>}
        {copied ? <span className="models-model-state" aria-hidden="true">{t('panel.copied')}</span> : action}
        <RowMenu label={`${copy.more}: ${name}`} items={[
          ...menu.filter(item => item.kind === 'action' ? !item.danger : true),
          { id: 'details', icon: <Icon name="info" size={16} />, label: open ? copy.hideDetails : copy.showDetails, onSelect: () => setOpen(value => !value) },
          ...menu.filter(item => item.kind === 'action' && item.danger),
        ]} />
      </span>
      {notices}
      {open && <div className="models-model-details">
        <code>{path}</code>
        {updateLine}
        <ModelBadges mode="detail" model={model.name} artifact={model.artifact} {...(isGguf ? { localPath: model.path } : {})} />
      </div>}
    </div>
  );
}
