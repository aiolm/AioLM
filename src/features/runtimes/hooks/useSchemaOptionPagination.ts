import { useDeferredValue, useMemo, useState } from 'react';
import type { RuntimeOptionSchemaFormProps } from '../components/schema/RuntimeOptionSchemaForm';

export function useSchemaOptionPagination({ schema, filter, inactive }: Pick<RuntimeOptionSchemaFormProps, 'schema' | 'filter' | 'inactive'>) {
  const [search, setSearch] = useState('');
  const [group, setGroup] = useState('');
  const [limit, setLimit] = useState(64);
  const [showInactive, setShowInactive] = useState(false);
  const deferredSearch = useDeferredValue(search);

  // Rebuilt on each render like the field list: hosts may update the same
  // schema object in place, and the category chooser must follow it.
  const hostOptions = filter ? schema.options.filter(filter) : schema.options;
  const groups = new Set(hostOptions.map(option => option.group || 'runtime'));
  // A selected group still constrains the search when another category hides it.
  if (group) groups.add(group);
  const inactiveCount = useMemo(() => {
    if (!inactive) return 0;
    return hostOptions.filter(option => {
      if (group && (option.group || 'runtime') !== group) return false;
      return Boolean(inactive(option));
    }).length;
  }, [hostOptions, group, inactive]);
  const visible = useMemo(() => {
    const query = deferredSearch.trim().toLowerCase();
    return schema.options.filter(option => {
      if (filter && !filter(option)) return false;
      if (group && (option.group || 'runtime') !== group) return false;
      if (!query) {
        if (!showInactive && inactive?.(option)) return false;
        return true;
      }
      const haystack = `${option.key} ${option.spellings.map(s => s.flag).join(' ')} ${option.help} ${option.group}`.toLowerCase();
      return haystack.includes(query);
    });
  }, [schema, deferredSearch, group, filter, inactive, showInactive]);

  const changeSearch = (next: string) => { setSearch(next); setLimit(64); };
  const changeGroup = (next: string) => { setGroup(next); setLimit(64); };
  const toggleShowInactive = () => { setShowInactive(current => !current); setLimit(64); };
  const showMore = () => setLimit(current => current + 64);
  return { search, group, groups: [...groups].sort(), limit, visible, showInactive, inactiveCount, changeSearch, changeGroup, toggleShowInactive, showMore };
}
