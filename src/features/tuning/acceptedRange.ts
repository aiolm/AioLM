/**
 * A maximum this large is the setting's type bound, not a limit anyone chose:
 * a message about it names only the minimum.
 */
export const TYPE_BOUND_FROM = 2_147_483_647;

export interface AcceptedRange {
  min: number;
  max: number;
  allowZero?: boolean;
  minExclusive?: boolean;
  excludedValues?: readonly number[];
}

/** What a numeric control accepts, as shown beside an invalid entry. */
export function formatAcceptedRange({ min, max, allowZero, minExclusive, excludedValues }: AcceptedRange): string {
  const interval = max >= TYPE_BOUND_FROM
    ? `${minExclusive ? '>' : '≥'} ${min}`
    : minExclusive ? `> ${min}, ≤ ${max}` : `${min}–${max}`;
  return `${allowZero ? '0, ' : ''}${interval}${excludedValues?.map(value => `, ≠ ${value}`).join('') ?? ''}`;
}
