import { expect, it } from 'vitest';
import { documentedSlider } from './sliderScale';

it('covers both documented ends of an unfamiliar option, one value at a time', () => {
  expect(documentedSlider(true, { min: 1, max: 512 })).toMatchObject({ min: 1, max: 512, step: 1 });
  expect(documentedSlider(false, { min: 0, max: 1, min_exclusive: true })).toMatchObject({ min: 0.01, max: 1, step: 0.01 });
});

it('doubles through a wide whole-number range and still reaches both ends', () => {
  const slider = documentedSlider(true, { min: 3, max: 10_000 })!;
  const values = Array.from({ length: slider.max + 1 }, (_, position) => slider.valueAt(String(position)));
  expect(values).toEqual(['3', '4', '8', '16', '32', '64', '128', '256', '512', '1024', '2048', '4096', '8192', '10000']);
  expect(slider.valueAt(String(slider.positionOf(1000)))).toBe('1024');
});

it('leaves the slider out when an end is missing or is only the type bound', () => {
  expect(documentedSlider(true, undefined)).toBeNull();
  expect(documentedSlider(true, { min: 1 })).toBeNull();
  expect(documentedSlider(true, { min: 1, max: 2_147_483_647 })).toBeNull();
  expect(documentedSlider(false, { min: 0, max: Number.MAX_VALUE })).toBeNull();
});

it('gives a known setting the slider it has elsewhere, within the option\'s own limits', () => {
  const temperature = { scale: { max: 2 }, min: 0, max: Number.MAX_VALUE };
  expect(documentedSlider(false, { min: 0, max: Number.MAX_VALUE }, temperature)).toMatchObject({ min: 0, max: 2 });
  expect(documentedSlider(false, undefined, temperature)).toMatchObject({ min: 0, max: 2 });
  const context = { scale: { stops: [0, 512, 1024, 2048, 4096] }, min: 512, max: 4_294_967_295 };
  const slider = documentedSlider(true, { min: 1, max: 3000 }, context)!;
  expect(slider.valueAt('0')).toBe('512');
  expect(slider.valueAt(String(slider.max))).toBe('3000');
  expect(documentedSlider(true, { min: 0, max: 10 }, { scale: false, min: 0, max: 10 })).toBeNull();
});
