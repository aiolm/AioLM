/* global console, URL */
// Derive the startup subset of the server option catalog: the help rows for the
// flags in tuningDefaultsCatalog.json, in catalog order. Reset defaults read only
// these rows, so the app's first screen does not have to load every option's help.
// Usage: node scripts/sync-tuning-server-options.mjs (also run by sync-server-options.mjs)
import { readFile, writeFile } from 'node:fs/promises';
const dir = new URL('../src/shared/config/', import.meta.url);
/** @type {{ source: string, commit: string, options: { signature: string, description: string, group: string }[] }} */
const catalog = JSON.parse(await readFile(new URL('serverOptionsCatalog.json', dir), 'utf8'));
/** @type {{ key: string, args: string[] }[]} */
const fields = JSON.parse(await readFile(new URL('tuningDefaultsCatalog.json', dir), 'utf8'));
const tuningFlags = new Set(fields.flatMap(field => field.args));
// Same flag rule as describeServerOption in serverOptionSignature.ts.
const FLAG = /^--?[a-zA-Z][\w.-]*/;
const options = catalog.options.filter(row => row.signature.split(/,\s+(?=-)/).some(part => tuningFlags.has(part.match(FLAG)?.[0] ?? '')));
await writeFile(new URL('tuningServerOptionsCatalog.json', dir), JSON.stringify({ source: catalog.source, commit: catalog.commit, options }, null, 2) + '\n');
console.log(`Saved ${options.length} tuning server options`);
