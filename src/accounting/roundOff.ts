/**
 * Rounding a bill's total to the rupee.
 *
 * The committee chooses the method in Settings (billing.roundOff) and from
 * which month it applies. The difference is a bill line of its own, never
 * taxable, so the GST base and CGST/SGST are exactly what they would have
 * been; only the total moves, by less than a rupee.
 */
import { periodToIso } from './clock';
import type { Paise } from './money';

export type RoundOffMethod = 'ceiling' | 'nearest' | 'nearest-half' | 'none';

export const ROUND_OFF_METHODS: readonly RoundOffMethod[] = ['ceiling', 'nearest', 'nearest-half', 'none'];

export interface RoundOffRule {
  readonly method: RoundOffMethod;
  /** First month it applies to, such as "Nov 2026". Earlier bills are never rounded. */
  readonly from: string;
}

/**
 * The paise to add to `total` (negative to take off) so it lands on the
 * method's step. ceiling: up to the next rupee (₹12,574.08 → ₹12,575);
 * nearest: half a rupee and above goes up; nearest-half: to the nearest 50
 * paise, 25 paise and above going up.
 */
export function roundOffPaise(total: Paise, method: RoundOffMethod): Paise {
  if (!Number.isInteger(total) || total < 0) throw new Error(`Cannot round ${total} paise`);
  switch (method) {
    case 'ceiling': return (100 - (total % 100)) % 100;
    case 'nearest': { const r = total % 100; return r >= 50 ? 100 - r : -r; }
    case 'nearest-half': { const r = total % 50; return r >= 25 ? 50 - r : -r; }
    case 'none': return 0;
  }
}

const monthIndex = (period: string): number => {
  const iso = periodToIso(period);
  return iso === null ? Number.NaN : Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;
};

/** Whether the rule covers a bill of this month. No rule, or a month before `from`, is never rounded. */
export function roundOffApplies(rule: RoundOffRule | null, period: string): boolean {
  if (rule === null || rule.method === 'none') return false;
  const p = monthIndex(period);
  const f = monthIndex(rule.from);
  return Number.isFinite(p) && Number.isFinite(f) && p >= f;
}

export function describeRoundOff(method: RoundOffMethod): string {
  switch (method) {
    case 'ceiling': return 'up to the next rupee';
    case 'nearest': return 'to the nearest rupee';
    case 'nearest-half': return 'to the nearest 50 paise';
    case 'none': return 'not rounded';
  }
}
