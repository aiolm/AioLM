import { useId } from 'react';
import { CustomSelect } from '@/shared/components/controls/CustomSelect';
import { runtimeOptionsCopy } from '@/shared/i18n/copy/runtimeOptionsCopy';
import { useI18n } from '@/shared/i18n/i18n';

/** Search and group choice above a list of options, the same for every engine. */
export function OptionFilterBar({ search, group, groups, onSearch, onGroup }: {
  search: string; group: string; groups: readonly { id: string; title: string }[];
  onSearch: (search: string) => void; onGroup: (group: string) => void;
}) {
  const { locale } = useI18n();
  const copy = runtimeOptionsCopy[locale];
  const id = useId();
  return (
    <fieldset className="schema-option-filter">
      <legend>{copy.legend}</legend>
      <label htmlFor={`${id}-search`}>{copy.search}
        <input id={`${id}-search`} name="schema-search" className="app-input" type="search" value={search}
          autoCorrect="off" autoCapitalize="off" spellCheck={false} onChange={event => onSearch(event.target.value)} />
      </label>
      <label>{copy.group}
        <CustomSelect ariaLabel={copy.group} value={group}
          options={[{ value: '', label: copy.allGroups }, ...groups.map(({ id: value, title }) => ({ value, label: title }))]} onChange={onGroup} />
      </label>
    </fieldset>
  );
}
