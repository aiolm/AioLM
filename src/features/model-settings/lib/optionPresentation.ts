import type { OptionSchemaDefinition } from '@/shared/api/runtimeHelp';
import type { KnownSlider } from '@/shared/config/tuning/sliderScale';
import type { modelSettingsCopy } from '@/shared/i18n/copy/modelSettingsCopy';
import { ADVANCED_SAMPLING_FIELDS, SAMPLING_FIELDS, SERVER_FIELDS, tuningFieldLabel } from '@/features/tuning/lib/tuningFields';
import type { OptionSectionOf } from '@/features/runtimes/components/schema/RuntimeOptionSchemaForm';

/** Settings every engine means the same way, by the names engines give them. */
const SHARED_SETTINGS: Readonly<Record<string, string>> = {
  temperature: 'temperature', temp: 'temperature',
  top_p: 'top_p', top_k: 'top_k', min_p: 'min_p', typical_p: 'typical_p',
  presence_penalty: 'presence_penalty', frequency_penalty: 'frequency_penalty',
  repetition_penalty: 'repeat_penalty', repeat_penalty: 'repeat_penalty',
  seed: 'seed', max_tokens: 'max_tokens', max_completion_tokens: 'max_tokens',
  max_model_len: 'ctx_size', ctx_size: 'ctx_size', context_length: 'ctx_size',
  max_context_length: 'ctx_size', max_kv_size: 'ctx_size',
};
const FIELDS = new Map([...SERVER_FIELDS, ...SAMPLING_FIELDS, ...ADVANCED_SAMPLING_FIELDS].map(field => [String(field.key), field]));
const SLIDERS = new Map([...FIELDS.values()].map(field =>
  [String(field.key), { scale: field.slider ?? {}, min: field.min, max: field.max } satisfies KnownSlider]));

function sharedSetting(option: Pick<OptionSchemaDefinition, 'key' | 'spellings'>): string | undefined {
  for (const name of [option.key, ...option.spellings.map(spelling => spelling.flag)]) {
    const shared = SHARED_SETTINGS[name.replace(/^-+/, '').replace(/-/g, '_').toLowerCase()];
    if (shared) return shared;
  }
  return undefined;
}

/** The plain-language name and slider an option shares with the same setting of other engines. */
export function sharedPresentation(option: Pick<OptionSchemaDefinition, 'key' | 'spellings'>, t: Parameters<typeof tuningFieldLabel>[0]) {
  const key = sharedSetting(option);
  const field = key ? FIELDS.get(key) : undefined;
  return field ? { meaning: tuningFieldLabel(t, field), slider: SLIDERS.get(field.key) } : undefined;
}

/** Topics in the order the settings window lists them, and the declared groups each one covers. */
const TOPICS = [
  ['tuning', ['model', 'context', 'memory', 'parallel', 'performance']],
  ['sampling', ['sampling', 'generation']],
  ['reasoning', ['reasoning']],
  ['adapters', ['lora', 'speculative', 'adapters', 'multimodal']],
] as const;
/** Group given to options whose source declares none. */
const UNGROUPED = ['options', 'runtime', ''];

/**
 * Places an option by the group its engine declares. A group this app does not
 * know keeps its own name; what an option does is never guessed from its flag.
 */
export function optionSections(copy: (typeof modelSettingsCopy)['en']): OptionSectionOf {
  return group => {
    const declared = group.trim().toLowerCase();
    const index = TOPICS.findIndex(([, groups]) => (groups as readonly string[]).includes(declared));
    if (index >= 0) { const id = TOPICS[index]![0]; return { id, title: copy[id], order: index }; }
    if (UNGROUPED.includes(declared)) return { id: 'options', title: copy.options, order: TOPICS.length + 1 };
    return { id: `group:${group}`, title: declared === 'tools' ? copy.toolCalling : declared === 'metrics' ? copy.usageReporting : group, order: TOPICS.length };
  };
}
