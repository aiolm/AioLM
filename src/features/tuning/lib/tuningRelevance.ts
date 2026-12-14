import type { AppConfig } from '@/shared/api/types';
import type { ServerOption } from '@/shared/config/server-options/serverOptions';
import { hasChatOverride, serverAliasesForRequest, usesRuntimeDefault } from '@/shared/config/tuning/tuningDefaults';
import type { Locale } from '@/shared/i18n/i18n';
import { optionRelevanceCopy } from '@/shared/i18n/copy/optionRelevanceCopy';
import { ADVANCED_SAMPLING_FIELDS, chatOptionValue, type ChatOptionField } from './tuningFields';
import { tuningOptionMetadata } from './tuningOptionInfo';
import { tuningDisplayConfig } from './tuningResetState';

export type SpecDraftServerKey =
  | 'spec_draft_n_max'
  | 'spec_draft_n_min'
  | 'spec_draft_p_min'
  | 'spec_draft_p_split'
  | 'spec_draft_ngl';

export interface FieldRelevance {
  inactiveReason?: string;
  hideWhenInactive: boolean;
  keepVisible: boolean;
}

const MIROSTAT_BYPASSED_KEYS = new Set([
  'top_p',
  'top_k',
  'samplers',
  'min_p',
  'top_n_sigma',
  'typical_p',
  'xtc_probability',
  'xtc_threshold',
  'dynatemp_range',
  'dynatemp_exponent',
  'repeat_last_n',
  'repeat_penalty',
  'presence_penalty',
  'frequency_penalty',
  'dry_multiplier',
  'dry_base',
  'dry_allowed_length',
  'dry_penalty_last_n',
  'min_keep',
]);

const SAMPLER_FIELD_MAP = new Map<string, ChatOptionField>(
  ADVANCED_SAMPLING_FIELDS.map(field => [field.key, field]),
);

function nonDraftSpecToken(token: string): boolean {
  const normalized = token.trim().toLowerCase();
  return normalized === 'none' || normalized.startsWith('ngram-');
}

/** Exact mirror of `src-tauri/src/tuning_defaults.rs::speculative_enabled` (trimmed). */
export function speculativeEnabled(cfg: Pick<AppConfig, 'runtime_defaults' | 'spec_type'>): boolean {
  const trimmed = cfg.spec_type.trim();
  return !usesRuntimeDefault(cfg, 'spec_type') && trimmed !== '' && trimmed !== 'none';
}

/**
 * Denylist check for whether `--spec-type` uses an external draft model.
 * Keeps `draft`, `draft-dflash2`, `medusa`, and future/custom draft strategies enabled
 * while excluding `none` and pure `ngram-*` modes.
 */
export function draftModelRelevant(cfg: Pick<AppConfig, 'runtime_defaults' | 'spec_type'>): boolean {
  if (!speculativeEnabled(cfg)) return false;
  const tokens = cfg.spec_type.split(',').map(token => token.trim()).filter(Boolean);
  return tokens.some(token => !nonDraftSpecToken(token));
}

function rawServerHasArg(cfg: Pick<AppConfig, 'server_args'>, key: string): boolean {
  const aliases = serverAliasesForRequest(key);
  return cfg.server_args.some(token => aliases.includes((token.split('=', 1)[0] ?? token).trim()));
}

/**
 * Matches `src-tauri/src/server/args.rs` + `tuning_defaults::filter_args` so a value
 * that the backend would still emit (or reject) is never hidden silently in the UI.
 */
export function isSpecDraftServerValueEmitted(
  cfg: Pick<
    AppConfig,
    | 'runtime_defaults'
    | 'server_args'
    | 'spec_draft_n_max'
    | 'spec_draft_n_min'
    | 'spec_draft_p_min'
    | 'spec_draft_p_split'
    | 'spec_draft_ngl'
  >,
  key: SpecDraftServerKey,
): boolean {
  if (rawServerHasArg(cfg, key)) return true;
  if (usesRuntimeDefault(cfg, key)) return false;
  switch (key) {
    case 'spec_draft_n_max':
      return cfg.spec_draft_n_max !== 3;
    case 'spec_draft_n_min':
      return cfg.spec_draft_n_min !== 0;
    case 'spec_draft_p_min':
      return cfg.spec_draft_p_min !== 0;
    case 'spec_draft_p_split':
      return cfg.spec_draft_p_split !== 0.1;
    case 'spec_draft_ngl':
      return cfg.spec_draft_ngl !== 'auto' && cfg.spec_draft_ngl.trim() !== '';
  }
}

export function specDraftFieldRelevance(
  rawCfg: AppConfig,
  key: SpecDraftServerKey,
  locale: Locale,
): FieldRelevance {
  const copy = optionRelevanceCopy[locale];
  const keepVisible = isSpecDraftServerValueEmitted(rawCfg, key);
  if (key === 'spec_draft_ngl') {
    if (draftModelRelevant(rawCfg)) {
      return { hideWhenInactive: false, keepVisible };
    }
    const reason = speculativeEnabled(rawCfg) ? copy.specDraftNglNgramInactive : copy.specDraftInactive;
    return { inactiveReason: reason, hideWhenInactive: true, keepVisible };
  }
  if (speculativeEnabled(rawCfg)) {
    return { hideWhenInactive: false, keepVisible };
  }
  return { inactiveReason: copy.specDraftInactive, hideWhenInactive: true, keepVisible };
}

export function readSamplerParentEffectiveValue(
  rawCfg: AppConfig,
  parentKey: string,
  options: readonly ServerOption[],
  verified: boolean,
  displayCfg?: AppConfig,
  frozenParents?: Readonly<Record<string, number>>,
): { value: number; override: boolean; canHide: boolean } {
  const field = SAMPLER_FIELD_MAP.get(parentKey);
  const override = hasChatOverride(rawCfg, parentKey);
  let value = 0;
  if (field) {
    if (override) {
      value = chatOptionValue(rawCfg, field);
    } else {
      const effectiveDisplay = displayCfg ?? tuningDisplayConfig(rawCfg, options);
      value = chatOptionValue(effectiveDisplay, field);
    }
  }
  const frozen = frozenParents?.[parentKey];
  if (frozen !== undefined && frozen > 0 && value === 0) {
    value = frozen;
  }
  const canHide = override || tuningOptionMetadata(parentKey, options, verified).verified;
  return { value, override, canHide };
}

export function samplerOptionRelevance(
  rawCfg: AppConfig,
  key: string,
  options: readonly ServerOption[],
  verified: boolean,
  locale: Locale,
  displayCfg?: AppConfig,
  frozenParents?: Readonly<Record<string, number>>,
): FieldRelevance {
  const copy = optionRelevanceCopy[locale];
  const keepVisible = hasChatOverride(rawCfg, key);
  const resolvedDisplay = displayCfg ?? tuningDisplayConfig(rawCfg, options);

  const checkZeroParent = (parentKey: string, reason: string): FieldRelevance => {
    const parent = readSamplerParentEffectiveValue(rawCfg, parentKey, options, verified, resolvedDisplay, frozenParents);
    if (parent.value === 0) {
      return { inactiveReason: reason, hideWhenInactive: parent.canHide, keepVisible };
    }
    return { hideWhenInactive: false, keepVisible };
  };

  if (key === 'mirostat_lr' || key === 'mirostat_ent') {
    return checkZeroParent('mirostat', copy.mirostatChildrenInactive);
  }
  if (key === 'dry_base' || key === 'dry_allowed_length' || key === 'dry_penalty_last_n') {
    const direct = checkZeroParent('dry_multiplier', copy.dryChildrenInactive);
    if (direct.inactiveReason) return direct;
  }
  if (key === 'dynatemp_exponent') {
    const direct = checkZeroParent('dynatemp_range', copy.dynatempChildrenInactive);
    if (direct.inactiveReason) return direct;
  }
  if (key === 'xtc_threshold') {
    const direct = checkZeroParent('xtc_probability', copy.xtcChildrenInactive);
    if (direct.inactiveReason) return direct;
  }

  const mirostat = readSamplerParentEffectiveValue(rawCfg, 'mirostat', options, verified, resolvedDisplay, frozenParents);
  if (mirostat.value !== 0 && MIROSTAT_BYPASSED_KEYS.has(key)) {
    return { inactiveReason: copy.mirostatBypassHint, hideWhenInactive: false, keepVisible };
  }

  if (key === 'repeat_penalty' || key === 'presence_penalty' || key === 'frequency_penalty') {
    const repeatWindow = readSamplerParentEffectiveValue(rawCfg, 'repeat_last_n', options, verified, resolvedDisplay, frozenParents);
    if (repeatWindow.value === 0) {
      return { inactiveReason: copy.repeatLastNZeroHint, hideWhenInactive: false, keepVisible };
    }
  }

  return { hideWhenInactive: false, keepVisible };
}

export function reasoningOptionRelevance(
  rawCfg: AppConfig,
  displayCfg: AppConfig,
  key: 'reasoning_preserve' | 'reasoning_effort' | 'reasoning_budget_message',
  options: readonly ServerOption[],
  verified: boolean,
  locale: Locale,
): { inactiveReason?: string } {
  const copy = optionRelevanceCopy[locale];
  const supportsReasoningFlag = !verified || options.some(option => option.flags.includes('--reasoning'));
  const reasoningMode = (usesRuntimeDefault(rawCfg, 'reasoning') ? displayCfg.reasoning : rawCfg.reasoning).trim();
  if (key === 'reasoning_preserve' || key === 'reasoning_effort') {
    if (supportsReasoningFlag && reasoningMode === 'off') {
      return { inactiveReason: copy.reasoningOffHint };
    }
    return {};
  }
  const budget = usesRuntimeDefault(rawCfg, 'reasoning_budget') ? displayCfg.reasoning_budget : rawCfg.reasoning_budget;
  if (budget < 0) return { inactiveReason: copy.reasoningBudgetUnlimitedHint };
  if (budget === 0) return { inactiveReason: copy.reasoningBudgetZeroHint };
  return {};
}
