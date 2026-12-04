import fs from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';
// Browser-only benchmark imports cannot call native IPC. Keep their flag/key
// projection synchronized with the authoritative launch schema.
/** Each catalog lives in its own module of the runtime option schema. */
const catalogs = {VLLM_OPTIONS: 'vllm.rs', MLX_VLM_OPTIONS: 'mlx_vlm.rs'};
/** @type {Record<string, {key: string | undefined, flag: string | undefined, kind: string}[]>} */
const output = {};
/** @type {Record<string, (string | undefined)[]>} */
const requestOutput = {};
for (const [provider, name] of /** @type {[string, string][]} */ ([['vllm', 'VLLM_OPTIONS'], ['mlx-vlm', 'MLX_VLM_OPTIONS']])) {
  const source = fs.readFileSync(new URL(`../src-tauri/src/providers/options/${catalogs[/** @type {keyof typeof catalogs} */ (name)]}`, import.meta.url), 'utf8');
  const start = source.indexOf(`pub const ${name}`);
  if (start < 0) throw new Error(`Missing option schema ${name}`);
  const section = source.slice(start);
  const end = section.indexOf('\n];');
  if (end < 0) throw new Error(`Missing option schema ${name}`);
  output[provider] = [...section.slice(0, end).matchAll(/launch\(\s*"([^"]+)"\s*,\s*"([^"]+)"\s*,\s*OptionKind::(\w+)/g)]
    .filter((match) => !['Path', 'Json'].includes(/** @type {string} */ (match[3])))
    .map((match) => ({key: match[1], flag: match[2], kind: /** @type {string} */ (match[3]).toLowerCase()}));
  if (!output[provider].length) throw new Error(`Empty option schema ${name}`);
  requestOutput[provider] = [...section.slice(0, end).matchAll(/request\(\s*"([^"]+)"\s*,/g)].map(([, key]) => key);
  if (!requestOutput[provider].length) throw new Error(`Empty request schema ${name}`);
}
const check = process.argv.includes('--check');
for (const [name, projection] of [['providerLaunchOptions', output], ['providerRequestOptions', requestOutput]]) {
  const path = new URL(`../src/shared/config/${name}.json`, import.meta.url);
  const generated = JSON.stringify(projection, null, 2) + '\n';
  if (check) {
    if (fs.readFileSync(path, 'utf8') !== generated) throw new Error(`${name}.json differs from the runtime schema; run node scripts/sync-provider-launch-options.mjs`);
  } else fs.writeFileSync(path, generated);
}
