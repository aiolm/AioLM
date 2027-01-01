import { useId } from 'react';
import ChoiceTabs from '@/shared/components/controls/ChoiceTabs';
import Icon, { type IconName } from '@/shared/components/display/Icon';
import { runtimeOptionsCopy } from '@/shared/i18n/copy/runtimeOptionsCopy';
import { useI18n } from '@/shared/i18n/i18n';

/** Search and group choice above a list of options, the same for every engine. */
export function OptionFilterBar({ search, group, groups, onSearch, onGroup }: {
  search: string; group: string; groups: readonly { id: string; title: string; icon?: IconName }[];
  onSearch: (search: string) => void; onGroup: (group: string) => void;
}) {
  const { locale } = useI18n();
  const copy = runtimeOptionsCopy[locale];
  const id = useId();
  return (
    <fieldset className="schema-option-filter">
      <legend className="sr-only">{copy.legend}</legend>
      <span className="app-search-field">
        <Icon name="search" />
        <input id={`${id}-search`} name="schema-search" className="app-input" type="search" value={search} placeholder={copy.search} aria-label={copy.search}
          autoCorrect="off" autoCapitalize="off" spellCheck={false} onChange={event => onSearch(event.target.value)} />
      </span>
      <ChoiceTabs layout="list" aria-label={copy.group} value={group} onChange={onGroup}
        options={[{ value: '', label: copy.allGroups, ...(groups[0]?.icon ? { icon: 'menu' as const } : {}) }, ...groups.map(({ id: value, title, icon }) => ({ value, label: title, ...(icon ? { icon } : {}) }))]} />
    </fieldset>
  );
}
