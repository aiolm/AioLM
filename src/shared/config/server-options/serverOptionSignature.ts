/**
 * Parses llama-server option signatures. Kept apart from the bundled help catalog
 * so startup code can describe a few options without loading every option's help.
 */
export interface ServerOption {
  id: string;
  signature: string;
  description: string;
  group: string;
  flags: string[];
  arity: number;
  /** The value form the signature documents, such as `MODE` or `START END`; empty for switches. */
  argument: string;
  choices: string[];
}

const FLAG = /^--?[a-zA-Z][\w.-]*/;

export function describeServerOption(signature: string, description = '', group = ''): ServerOption | null {
  // Only the signature is scanned: flags mentioned in prose are not options.
  const parts = signature.split(/,\s+(?=-)/);
  const flags = parts.map(part => part.match(FLAG)?.[0]).filter((flag): flag is string => !!flag);
  if (!flags.length) return null;
  const argument = parts.at(-1)!.replace(FLAG, '').trim().replace(/^=/, '');
  const enumeration = argument.match(/^[[<{]([\w+.,| -]+)[\]}>]$/)?.[1];
  const choices = enumeration && /[,|]/.test(enumeration) && !enumeration.includes('...')
    ? enumeration.split(/[,|]/).map(value => value.trim()) : [];
  const arity = !argument ? 0 : argument === 'START END' || argument === 'FNAME SCALE' ? 2 : 1;
  return { id: flags.find(flag => flag.startsWith('--')) ?? flags[0]!, signature, description, group, flags, arity, argument, choices }; // Empty flags returned above.
}
