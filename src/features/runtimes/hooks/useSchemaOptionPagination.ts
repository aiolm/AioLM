import { useDeferredValue, useMemo, useState } from 'react';
import type { RuntimeOptionSchemaFormProps } from '../components/schema/RuntimeOptionSchemaForm';

export function useSchemaOptionPagination({ schema, filter, inactive, sectionOf, presentation }: Pick<RuntimeOptionSchemaFormProps, 'schema' | 'filter' | 'inactive' | 'sectionOf' | 'presentation'>) {
  const [search, setSearch] = useState('');
  const [group, setGroup] = useState('');
  const [limit, setLimit] = useState(64);
  const [showInactive, setShowInactive] = useState(false);
  const deferredSearch = useDeferredValue(search);

  // Rebuilt on each render like the field list: hosts may update the same
  // schema object in place, and the category chooser must follow it.
  const hostOptions = filter ? schema.options.filter(filter) : schema.options;
  // Without topics a group is its own section, titled by its declared name.
  const sectionFor = useMemo(() => sectionOf ?? ((name: string) => ({ id: name, title: name, order: 0 })), [sectionOf]);
  const sections = new Map(hostOptions.map(option => sectionFor(option.group || 'runtime')).map(section => [section.id, section]));
  // A selected group still constrains the search when another category hides it.
  if (group && !sections.has(group)) sections.set(group, schema.options.map(option => sectionFor(option.group || 'runtime')).find(section => section.id === group) ?? { id: group, title: group, order: 0 });
  const groups = [...sections.values()].sort((a, b) => a.order - b.order || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
  const inactiveCount = useMemo(() => {
    if (!inactive) return 0;
    return hostOptions.filter(option => {
      if (group && sectionFor(option.group || 'runtime').id !== group) return false;
      return Boolean(inactive(option));
    }).length;
  }, [hostOptions, group, inactive, sectionFor]);
  const visible = useMemo(() => {
    const query = deferredSearch.trim().toLowerCase();
    const matching = schema.options.filter(option => {
      if (filter && !filter(option)) return false;
      const section = sectionFor(option.group || 'runtime');
      if (group && section.id !== group) return false;
      if (!query) {
        if (!showInactive && inactive?.(option)) return false;
        return true;
      }
      const haystack = `${option.key} ${option.spellings.map(s => s.flag).join(' ')} ${option.help} ${option.group} ${section.title} ${presentation?.(option)?.meaning ?? ''}`.toLowerCase();
      return haystack.includes(query);
    });
    if (!sectionOf) return matching;
    // Topic order first, so a page limit cuts whole trailing topics.
    const order = (option: (typeof matching)[number]) => sectionFor(option.group || 'runtime');
    return matching.sort((a, b) => {
      const left = order(a), right = order(b);
      return left.order - right.order || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    });
  }, [schema, deferredSearch, group, filter, inactive, showInactive, sectionFor, sectionOf, presentation]);

  const changeSearch = (next: string) => { setSearch(next); setLimit(64); };
  const changeGroup = (next: string) => { setGroup(next); setLimit(64); };
  const toggleShowInactive = () => { setShowInactive(current => !current); setLimit(64); };
  const showMore = () => setLimit(current => current + 64);
  return { search, group, groups, sectionFor, limit, visible, showInactive, inactiveCount, changeSearch, changeGroup, toggleShowInactive, showMore };
}
