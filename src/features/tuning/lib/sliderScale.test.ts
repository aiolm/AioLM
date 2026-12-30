import { describe, expect, it } from 'vitest';
import { ADVANCED_SAMPLING_FIELDS, MTP_FIELDS, REASONING_FIELDS, SAMPLING_FIELDS, SERVER_FIELDS, type ChatOptionField, type NumericField } from './tuningFields';
import { resolveSlider, typedStep } from '@/shared/config/tuning/sliderScale';

const FIELDS: readonly (NumericField | ChatOptionField)[] = [
  ...SERVER_FIELDS, ...MTP_FIELDS, ...REASONING_FIELDS, ...SAMPLING_FIELDS,
  ...ADVANCED_SAMPLING_FIELDS.filter(field => !field.options),
];

function accepts(field: NumericField | ChatOptionField, value: number): boolean {
  if ('allowZero' in field && field.allowZero && value === 0) return true;
  if ('excludedValues' in field && field.excludedValues?.includes(value)) return false;
  return ('minExclusive' in field && field.minExclusive ? value > field.min : value >= field.min) && value <= field.max;
}

describe('slider scales of the tuning fields', () => {
  it.each(FIELDS.map(field => [field.key, field] as const))('%s only offers values the setting accepts, in a usable number of positions', (_key, field) => {
    const slider = resolveSlider(field.slider, field);
    if (!slider) return;
    const positions = Math.round((slider.max - slider.min) / slider.step);
    expect(positions).toBeGreaterThanOrEqual(8);
    expect(positions).toBeLessThanOrEqual(100);
    // A linear slider must land on its own right end.
    expect(slider.min + positions * slider.step).toBeCloseTo(slider.max, 9);
    let previous = -Infinity;
    for (let index = 0; index <= positions; index += 1) {
      const value = Number(slider.valueAt(String(slider.min + index * slider.step)));
      expect(accepts(field, value)).toBe(true);
      expect(value).toBeGreaterThan(previous);
      previous = value;
    }
  });

  it.each([
    ['ngl', 99], ['ctx_size', 0], ['batch_size', 2048], ['ubatch_size', 512], ['keep', 0], ['threads', 0], ['parallel', 0],
    ['request_timeout_seconds', 3600], ['sleep_idle_seconds', -1], ['spec_draft_n_max', 3], ['spec_draft_p_split', 0.1],
    ['reasoning_budget', -1], ['temperature', 0.8], ['top_p', 0.95], ['top_k', 40],
    ...ADVANCED_SAMPLING_FIELDS.filter(field => !field.options && field.slider !== false).map(field => [field.key, field.defaultValue] as const),
  ] as const)('%s can return to its default %s by slider', (key, value) => {
    const field = FIELDS.find(item => item.key === key)!;
    const slider = resolveSlider(field.slider, field)!;
    const position = slider.positionOf(value);
    const steps = (position - slider.min) / slider.step;
    expect(steps).toBeCloseTo(Math.round(steps), 9);
    expect(Number(slider.valueAt(String(position)))).toBe(value);
  });
});

describe('resolveSlider', () => {
  const stops = [32, 64, 128, 256];

  it('ends on a bound that cuts the stops short', () => {
    const slider = resolveSlider({ stops }, { min: 50, max: 200, step: 1 })!;
    expect([0, 1, 2, 3].map(position => slider.valueAt(String(position)))).toEqual(['50', '64', '128', '200']);
    expect(slider.max).toBe(3);
  });

  it('does not stretch to bounds beyond the stops', () => {
    const slider = resolveSlider({ stops }, { min: 1, max: 100_000, step: 1 })!;
    expect([slider.valueAt('0'), slider.valueAt(String(slider.max))]).toEqual(['32', '256']);
  });

  it('keeps an accepted zero below the minimum', () => {
    const slider = resolveSlider({ stops: [0, 512, 1024] }, { min: 512, max: 4096, step: 1, allowZero: true })!;
    expect([0, 1, 2].map(position => slider.valueAt(String(position)))).toEqual(['0', '512', '1024']);
  });

  it('shows a value between or beyond stops at the nearest one', () => {
    const slider = resolveSlider({ stops }, { min: 1, max: 100_000, step: 1 })!;
    expect([slider.positionOf(70), slider.positionOf(250), slider.positionOf(90_000), slider.positionOf(1)]).toEqual([1, 3, 3, 0]);
  });
});

describe('typedStep', () => {
  it('moves by the setting increment and refines it only for a more precise value', () => {
    expect(typedStep('4096', 1, 1)).toBe(1);
    expect(typedStep('0.95', 0.01, 0.01)).toBe(0.01);
    expect(typedStep('0.7', 0, 0.05)).toBe(0.05);
    expect(typedStep('0.72', 0, 0.05)).toBe(0.01);
    expect(typedStep('0.001', 0, 0.01)).toBe(0.001);
    expect(typedStep('0.5', 0.01, 0.05)).toBe(0.01);
    expect(typedStep('1e-7', 0, 0.01)).toBe('any');
    expect(typedStep('', 0, 0.01)).toBe('any');
  });
});
