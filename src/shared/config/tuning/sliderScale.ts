import { TYPE_BOUND_FROM } from './acceptedRange.ts';

/**
 * How a setting's slider travels. It is separate from what the setting
 * accepts: the slider covers the values people normally choose, in increments
 * that suit the setting, while typing accepts the whole valid range at full
 * precision.
 *
 * - `stops` lists the values the slider lands on, evenly spaced along the
 *   track. It suits sizes and durations, where 512 → 1024 matters as much as
 *   65536 → 131072, and settings whose special values (−1, 0) sit apart from
 *   the ordinary ones.
 * - `min`/`max`/`step` describe a linear slider; anything omitted follows the
 *   setting's own bounds and precision.
 * - `false` leaves the slider out, for identifiers with no meaningful order.
 */
export type SliderScale =
  | { readonly stops: readonly number[] }
  | { readonly min?: number; readonly max?: number; readonly step?: number }
  | false;

export interface SliderBounds {
  min: number;
  max: number;
  step: number;
  allowZero?: boolean;
}

export interface ResolvedSlider {
  min: number;
  max: number;
  step: number;
  /** Where the thumb sits for a value; the nearest position when it is between stops. */
  positionOf: (value: number) => number;
  /** The setting value a thumb position stands for, as the text field would hold it. */
  valueAt: (position: string) => string;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Drop stops the current bounds reject, ending on the bound that cut them. */
function stopsWithin(stops: readonly number[], { min, max, allowZero }: SliderBounds): number[] {
  const zero = allowZero && stops.includes(0) ? [0] : [];
  const rest = zero.length ? stops.filter(stop => stop !== 0) : stops;
  const inside = rest.filter(stop => stop >= min && stop <= max);
  if (rest[0] !== undefined && rest[0] < min && inside[0] !== min) inside.unshift(min);
  const last = rest.at(-1);
  if (last !== undefined && last > max && inside.at(-1) !== max) inside.push(max);
  return [...zero, ...inside];
}

function nearestIndex(stops: readonly number[], value: number): number {
  let nearest = 0;
  stops.forEach((stop, index) => {
    if (Math.abs(stop - value) < Math.abs(stops[nearest]! - value)) nearest = index;
  });
  return nearest;
}

export function resolveSlider(scale: SliderScale | undefined, bounds: SliderBounds): ResolvedSlider | null {
  if (scale === false) return null;
  if (scale && 'stops' in scale) {
    const stops = stopsWithin(scale.stops, bounds);
    return {
      min: 0,
      max: stops.length - 1,
      step: 1,
      positionOf: value => nearestIndex(stops, value),
      valueAt: position => String(stops[clamp(Math.round(Number(position)), 0, stops.length - 1)]),
    };
  }
  const min = Math.max(bounds.min, scale?.min ?? bounds.min);
  const max = Math.min(bounds.max, scale?.max ?? bounds.max);
  return {
    min,
    max,
    step: scale?.step ?? bounds.step,
    positionOf: value => clamp(value, min, max),
    valueAt: position => position,
  };
}

/** Limits an option documents for itself. */
export interface DocumentedRange {
  min?: number | null;
  max?: number | null;
  min_exclusive?: boolean;
  max_exclusive?: boolean;
}

/** A setting whose slider is already known, with the bounds it uses when the option documents none. */
export interface KnownSlider {
  scale: SliderScale;
  min: number;
  max: number;
}

/** The widest whole-number range whose every value a slider can still land on. */
const EVERY_VALUE_UP_TO = 1024;

/**
 * The slider for an option described only by its runtime. A setting this app
 * knows keeps the slider it has everywhere else; any other option gets one only
 * when it documents both ends, because a guessed end would read as a limit.
 */
export function documentedSlider(integer: boolean, range: DocumentedRange | undefined, known?: KnownSlider): ResolvedSlider | null {
  if (known?.scale === false) return null;
  const min = range?.min ?? known?.min;
  const max = range?.max ?? known?.max;
  if (min === undefined || max === undefined || !Number.isFinite(min) || !Number.isFinite(max) || max <= min) return null;
  const span = max - min;
  const step = integer ? 1 : span <= 2 ? 0.01 : span <= 20 ? 0.1 : 1;
  const bounds = { min: range?.min_exclusive ? min + step : min, max: range?.max_exclusive ? max - step : max, step };
  if (known) {
    // Stops below the option's own minimum are dropped instead of being
    // replaced by that minimum, which is rarely a value anyone wants.
    const scale = known.scale && 'stops' in known.scale
      ? { stops: known.scale.stops.filter(stop => stop >= bounds.min) }
      : known.scale;
    return resolveSlider(scale, bounds);
  }
  if (max >= TYPE_BOUND_FROM) return null;
  if (!integer || span <= EVERY_VALUE_UP_TO) return resolveSlider(undefined, bounds);
  if (bounds.min < 0) return null;
  const stops = [bounds.min];
  for (let stop = 1; stop < bounds.max; stop *= 2) if (stop > bounds.min) stops.push(stop);
  return resolveSlider({ stops: [...stops, bounds.max] }, bounds);
}

/**
 * The number field's `step`: the setting's own increment for the arrow keys,
 * or a finer one when the typed value needs it, so the browser neither jumps a
 * probability by 1 nor reports a precise value as a mismatch.
 */
export function typedStep(value: string, min: number, step: number): number | 'any' {
  if (step >= 1) return 1;
  const text = value.trim();
  if (!/^[+-]?\d*\.?\d+$/.test(text)) return 'any';
  const steps = (Number(text) - min) / step;
  if (Math.abs(steps - Math.round(steps)) < 1e-6) return step;
  const decimals = Math.max(...[text, String(min)].map(part => part.split('.')[1]?.length ?? 0));
  return decimals <= 10 ? Number(`1e-${decimals}`) : 'any';
}
