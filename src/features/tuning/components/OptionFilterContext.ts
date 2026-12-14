import { createContext } from 'react';

export const OptionFilterContext = createContext('');

export function matchesOptionFilter(query: string, ...terms: Array<string | undefined>): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  return terms.filter(Boolean).join(' ').toLocaleLowerCase().includes(needle);
}
