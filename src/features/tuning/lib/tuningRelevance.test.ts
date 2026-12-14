import { describe, expect, it } from 'vitest';
import { SERVER_OPTIONS, parseRuntimeHelp } from '@/shared/config/server-options/serverOptions';
import { testConfig } from '@/testing/appStore';
import {
  draftModelRelevant,
  isSpecDraftServerValueEmitted,
  reasoningOptionRelevance,
  samplerOptionRelevance,
  specDraftFieldRelevance,
  speculativeEnabled,
} from './tuningRelevance';

const verifiedSamplerOptions = parseRuntimeHelp([
  '--mirostat N          use Mirostat sampling (default: 0)',
  '--mirostat-lr N       Mirostat learning rate (default: 0.1)',
  '--mirostat-ent N      Mirostat target entropy (default: 5.0)',
  '--dry-multiplier N    DRY multiplier (default: 0.0)',
  '--dry-base N          DRY base (default: 1.75)',
  '--dynatemp-range N    dynamic temp range (default: 0.0)',
  '--dynatemp-exp N      dynamic temp exponent (default: 1.0)',
  '--xtc-probability N   XTC probability (default: 0.0)',
  '--xtc-threshold N     XTC threshold (default: 0.1)',
  '--repeat-last-n N     last n tokens (default: 64)',
  '--reasoning [on|off|auto] reasoning mode (default: auto)',
  '--reasoning-budget N  reasoning budget (default: -1)',
].join('\n'));

describe('tuningRelevance', () => {
  it('matches the Rust speculative_enabled truth table', () => {
    expect(speculativeEnabled({ ...testConfig, runtime_defaults: ['spec_type'], spec_type: 'draft-mtp' })).toBe(false);
    expect(speculativeEnabled({ ...testConfig, runtime_defaults: [], spec_type: '' })).toBe(false);
    expect(speculativeEnabled({ ...testConfig, runtime_defaults: [], spec_type: 'none' })).toBe(false);
    expect(speculativeEnabled({ ...testConfig, runtime_defaults: [], spec_type: ' none ' })).toBe(false);
    expect(speculativeEnabled({ ...testConfig, runtime_defaults: [], spec_type: 'ngram-mod' })).toBe(true);
    expect(speculativeEnabled({ ...testConfig, runtime_defaults: [], spec_type: 'draft-mtp,ngram-mod' })).toBe(true);
    expect(speculativeEnabled({ ...testConfig, runtime_defaults: [], spec_type: 'future-draft' })).toBe(true);
  });

  it('uses a denylist for draftModelRelevant', () => {
    expect(draftModelRelevant({ ...testConfig, runtime_defaults: [], spec_type: 'none' })).toBe(false);
    expect(draftModelRelevant({ ...testConfig, runtime_defaults: [], spec_type: 'ngram-mod' })).toBe(false);
    expect(draftModelRelevant({ ...testConfig, runtime_defaults: [], spec_type: 'none,ngram-mod' })).toBe(false);
    expect(draftModelRelevant({ ...testConfig, runtime_defaults: [], spec_type: 'draft-mtp,ngram-mod' })).toBe(true);
    expect(draftModelRelevant({ ...testConfig, runtime_defaults: [], spec_type: 'medusa' })).toBe(true);
    expect(draftModelRelevant({ ...testConfig, runtime_defaults: [], spec_type: 'draft-dflash2' })).toBe(true);
  });

  it('keeps non-default backend-emitted spec draft values visible', () => {
    expect(isSpecDraftServerValueEmitted({ ...testConfig, runtime_defaults: [], spec_draft_n_max: 3 }, 'spec_draft_n_max')).toBe(false);
    expect(isSpecDraftServerValueEmitted({ ...testConfig, runtime_defaults: [], spec_draft_n_max: 8 }, 'spec_draft_n_max')).toBe(true);
    expect(isSpecDraftServerValueEmitted({ ...testConfig, runtime_defaults: [], spec_draft_ngl: 'auto' }, 'spec_draft_ngl')).toBe(false);
    expect(isSpecDraftServerValueEmitted({ ...testConfig, runtime_defaults: [], spec_draft_ngl: '37' }, 'spec_draft_ngl')).toBe(true);
    expect(isSpecDraftServerValueEmitted({ ...testConfig, runtime_defaults: ['spec_draft_n_max'], spec_draft_n_max: 8 }, 'spec_draft_n_max')).toBe(false);
    expect(isSpecDraftServerValueEmitted({ ...testConfig, server_args: ['--spec-draft-n-max', '8'], runtime_defaults: ['spec_draft_n_max'], spec_draft_n_max: 3 }, 'spec_draft_n_max')).toBe(true);

    const ngramWithNgl = specDraftFieldRelevance(
      { ...testConfig, runtime_defaults: [], spec_type: 'ngram-mod', spec_draft_ngl: '37' },
      'spec_draft_ngl',
      'en',
    );
    expect(ngramWithNgl.hideWhenInactive).toBe(true);
    expect(ngramWithNgl.keepVisible).toBe(true);
    expect(ngramWithNgl.inactiveReason).toContain('external draft model');
  });

  it('respects raw server_args, request overrides, legacy aliases, and runtime verification for samplers', () => {
    const rawDryParent = { ...testConfig, server_args: ['--dry-multiplier', '0.8'], chat_options: {} };
    expect(samplerOptionRelevance(rawDryParent, 'dry_base', verifiedSamplerOptions, true, 'en').inactiveReason).toBeUndefined();

    const overriddenDryZero = { ...rawDryParent, chat_options: { dry_multiplier: 0 } };
    const dryHidden = samplerOptionRelevance(overriddenDryZero, 'dry_base', verifiedSamplerOptions, true, 'en');
    expect(dryHidden.hideWhenInactive).toBe(true);
    expect(dryHidden.inactiveReason).toBeTruthy();

    const unverifiedInherited = samplerOptionRelevance(testConfig, 'dry_base', SERVER_OPTIONS, false, 'en');
    expect(unverifiedInherited.hideWhenInactive).toBe(false);
    expect(unverifiedInherited.inactiveReason).toBeTruthy();

    const legacyMirostatEta = samplerOptionRelevance(
      { ...testConfig, chat_options: { mirostat_eta: 0.2 } },
      'mirostat_lr',
      verifiedSamplerOptions,
      true,
      'en',
    );
    expect(legacyMirostatEta.keepVisible).toBe(true);
    expect(legacyMirostatEta.hideWhenInactive).toBe(true);

    const repeatZero = samplerOptionRelevance(
      { ...testConfig, chat_options: { repeat_last_n: 0 } },
      'presence_penalty',
      verifiedSamplerOptions,
      true,
      'en',
    );
    expect(repeatZero.hideWhenInactive).toBe(false);
    expect(repeatZero.inactiveReason).toContain('repeat_last_n');

    const mirostatActive = samplerOptionRelevance(
      { ...testConfig, chat_options: { mirostat: 2 } },
      'top_p',
      verifiedSamplerOptions,
      true,
      'en',
    );
    expect(mirostatActive.hideWhenInactive).toBe(false);
    expect(mirostatActive.inactiveReason).toContain('Mirostat');
  });

  it('surfaces soft Tier 2 hints for reasoning budget and off mode when supported', () => {
    const budgetUnlimited = reasoningOptionRelevance(
      { ...testConfig, runtime_defaults: [], reasoning_budget: -1 },
      { ...testConfig, runtime_defaults: [], reasoning_budget: -1 },
      'reasoning_budget_message',
      verifiedSamplerOptions,
      true,
      'en',
    );
    expect(budgetUnlimited.inactiveReason).toContain('-1');

    const budgetZero = reasoningOptionRelevance(
      { ...testConfig, runtime_defaults: [], reasoning_budget: 0 },
      { ...testConfig, runtime_defaults: [], reasoning_budget: 0 },
      'reasoning_budget_message',
      verifiedSamplerOptions,
      true,
      'en',
    );
    expect(budgetZero.inactiveReason).toContain('0');

    const reasoningOff = reasoningOptionRelevance(
      { ...testConfig, runtime_defaults: [], reasoning: 'off' },
      { ...testConfig, runtime_defaults: [], reasoning: 'off' },
      'reasoning_preserve',
      verifiedSamplerOptions,
      true,
      'en',
    );
    expect(reasoningOff.inactiveReason).toContain('--reasoning');

    const withoutReasoningFlag = reasoningOptionRelevance(
      { ...testConfig, runtime_defaults: [], reasoning: 'off' },
      { ...testConfig, runtime_defaults: [], reasoning: 'off' },
      'reasoning_preserve',
      parseRuntimeHelp('--reasoning-format MODE'),
      true,
      'en',
    );
    expect(withoutReasoningFlag.inactiveReason).toBeUndefined();
  });
});
