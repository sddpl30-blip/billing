/**
 * A month's bills from a sheet: one line per flat and month, with either the
 * maintenance amount (before GST) or the area to bill. Checked first, line by
 * line, against the rate on record, so the committee sees what each flat will
 * be billed and how it differs from the usual figure; nothing is written until
 * every line is clean. Then each month is billed as drafts for the treasurer
 * to approve, through the same run as the monthly billing, so numbering, GST,
 * sinking fund and round off are exactly as for any other bill.
 *
 * Saved from Excel as CSV ("CSV UTF-8").
 */

import type { Queryable } from './pg';
import { readCsvTable, rupeesToPaise } from './csv';
import { periodBounds } from './billing';
import { computeBillTax, computeMaintenance, withRoundOff, type BillLine } from './posting';
import { gstTreatment, rateOnDate, roundOffRule, sinkingFundPercent } from './settings';
import { canonicalPeriod } from '../../src/accounting/clock';
import { percentOf } from '../../src/accounting/money';
import { RateError, type AreaBasis } from '../../src/accounting/rates';

export const CAM_UPLOAD_MAX_BYTES = 512 * 1024;
export const CAM_UPLOAD_MAX_ROWS = 3000;

export interface CamLine {
  readonly line: number;
  readonly flatNo: string;
  readonly flatId: string | null;
  readonly period: string | null;
  /** What the sheet gave: an amount, or an area. */
  readonly source: 'amount' | 'sqft' | null;
  readonly maintenancePaise: number | null;
  readonly areaSqft: number | null;
  readonly gstPaise: number | null;
  readonly roundOffPaise: number | null;
  readonly totalPaise: number | null;
  /** The total from the area and rate on record, for comparison. Null when it cannot be worked out. */
  readonly usualTotalPaise: number | null;
  readonly problems: readonly string[];
}

export async function checkCamUpload(
  tx: Queryable,
  input: { societyId: string; csv: string },
): Promise<CamLine[]> {
  const table = readCsvTable(input.csv, {
    aliases: {
      flat_no: ['flat', 'flat_number', 'flatno', 'unit', 'unit_no'],
      period: ['month', 'billing_month', 'bill_month', 'for_month'],
      amount: ['cam', 'cam_amount', 'maintenance', 'amount_rs', 'charge', 'cam_rs'],
      sqft: ['area', 'sq_ft', 'area_sqft', 'super_built_up', 'sba', 'super_area', 'square_feet'],
    },
    required: ['flat_no', 'period'],
    maxRows: CAM_UPLOAD_MAX_ROWS,
    maxBytes: CAM_UPLOAD_MAX_BYTES,
  });

  const flats = await tx.query<{ id: string; flat_no: string; billing_area_sqft: string | null; area_basis: string | null }>(
    'SELECT id, flat_no, billing_area_sqft::text, area_basis FROM flats WHERE society_id = $1',
    [input.societyId],
  );
  const flatByNo = new Map(flats.rows.map(f => [f.flat_no.trim().toUpperCase(), f]));
  const gst = await gstTreatment(tx, input.societyId);
  const sinkingPercent = await sinkingFundPercent(tx, input.societyId);
  const roundOff = await roundOffRule(tx, input.societyId);
  const rates = new Map<string, Awaited<ReturnType<typeof rateOnDate>>>();

  const billOf = (maintenance: number, period: string): { lines: BillLine[]; tax: number; total: number } => {
    const lines: BillLine[] = [{ head: 'maintenance', amount: maintenance, taxable: true }];
    if (sinkingPercent > 0) {
      const sinking = percentOf(maintenance, sinkingPercent);
      if (sinking > 0) lines.push({ head: 'sinking', amount: sinking, taxable: gst.sinkingFundTaxable });
    }
    const rounded = withRoundOff(lines, gst, roundOff, period);
    const tax = computeBillTax(rounded, gst).total;
    return { lines: rounded, tax, total: rounded.reduce((s, l) => s + l.amount, 0) + tax };
  };

  const seen = new Map<string, number>();
  const out: CamLine[] = [];
  for (const { line, values } of table.rows) {
    const problems: string[] = [];
    const flatNo = (values.flat_no ?? '').trim();
    const flat = flatByNo.get(flatNo.toUpperCase()) ?? null;
    if (flatNo === '') problems.push('no flat number');
    else if (flat === null) problems.push(`no flat "${flatNo}" in the society`);

    const periodText = (values.period ?? '').trim();
    const period = canonicalPeriod(periodText);
    if (period === null) problems.push(`month "${periodText}" is not a month such as "Nov 2026"`);

    const amountText = (values.amount ?? '').trim();
    const sqftText = (values.sqft ?? '').trim();
    let source: CamLine['source'] = null;
    let maintenance: number | null = null;
    let areaSqft: number | null = null;
    if (amountText !== '') {
      source = 'amount';
      maintenance = rupeesToPaise(amountText);
      if (maintenance === null || maintenance <= 0) { problems.push(`amount "${amountText}" is not rupees above zero`); maintenance = null; }
    } else if (sqftText !== '') {
      source = 'sqft';
      const n = Number(sqftText.replace(/,/g, ''));
      if (!Number.isFinite(n) || n <= 0 || n > 100_000) problems.push(`area "${sqftText}" is not square feet`);
      else areaSqft = n;
    } else {
      problems.push('give either the amount (before GST) or the area in sq ft');
    }

    let rate = null as Awaited<ReturnType<typeof rateOnDate>>;
    if (period !== null) {
      if (!rates.has(period)) rates.set(period, await rateOnDate(tx, { societyId: input.societyId, on: periodBounds(period).startsOn }));
      rate = rates.get(period) ?? null;
      if (rate === null || rate.approvedBy === undefined) problems.push(`no approved maintenance rate for ${period} (Rates)`);
    }

    if (flat !== null && period !== null) {
      const key = `${flat.id}|${period}`;
      const earlier = seen.get(key);
      if (earlier !== undefined) problems.push(`flat ${flat.flat_no} and ${period} are already on line ${earlier}`);
      else seen.set(key, line);
      const live = await tx.query<{ proforma_no: string }>(
        `SELECT proforma_no FROM billing_documents WHERE society_id = $1 AND flat_id = $2 AND period = $3
            AND state <> 'cancelled' AND opening_batch_id IS NULL LIMIT 1`,
        [input.societyId, flat.id, period],
      );
      if (live.rows[0] !== undefined) problems.push(`already billed for ${period} as ${live.rows[0].proforma_no}`);
    }

    let usual: number | null = null;
    if (rate !== null && flat !== null && period !== null) {
      try {
        if (source === 'sqft' && areaSqft !== null) {
          maintenance = computeMaintenance({ flatNo: flat.flat_no, billingAreaSqFt: areaSqft, areaBasis: rate.basis }, rate);
        }
        if (flat.billing_area_sqft !== null && flat.area_basis !== null) {
          usual = billOf(computeMaintenance({ flatNo: flat.flat_no, billingAreaSqFt: Number(flat.billing_area_sqft), areaBasis: flat.area_basis as AreaBasis }, rate), period).total;
        }
      } catch (err) {
        if (err instanceof RateError) problems.push(err.message); else throw err;
      }
    }

    const bill = maintenance !== null && period !== null ? billOf(maintenance, period) : null;
    out.push({
      line, flatNo: flat?.flat_no ?? flatNo, flatId: flat?.id ?? null, period, source,
      maintenancePaise: maintenance, areaSqft,
      gstPaise: bill?.tax ?? null,
      roundOffPaise: bill === null ? null : bill.lines.filter(l => l.head === 'roundoff').reduce((s, l) => s + l.amount, 0),
      totalPaise: bill?.total ?? null,
      usualTotalPaise: usual,
      problems,
    });
  }
  return out;
}

export interface ArrearsLine {
  readonly line: number;
  readonly flatNo: string;
  /** What the sheet says the flat owed. */
  readonly sheetPaise: number | null;
  /** What the books say, as at the date: receivable less advance held. */
  readonly booksPaise: number | null;
  readonly differencePaise: number | null;
  readonly problems: readonly string[];
}

/**
 * Compares a sheet of dues (flat, amount owed, such as the committee's "Upto
 * Sept 2026" column) with the books as at a date: what each flat owes on the
 * maintenance receivable, less any advance held. Reads only.
 * Flats in the books with dues but missing from the sheet are listed too.
 */
export async function checkArrears(
  tx: Queryable,
  input: { societyId: string; csv: string; asAt: string },
): Promise<{ lines: ArrearsLine[]; missing: Array<{ flatNo: string; booksPaise: number }> }> {
  const table = readCsvTable(input.csv, {
    aliases: {
      flat_no: ['flat', 'flat_number', 'flatno', 'unit', 'unit_no'],
      amount: ['due', 'dues', 'outstanding', 'arrears', 'balance', 'amount_rs', 'upto_sept_2026', 'upto_sep_2026', 'previous_outstanding'],
    },
    required: ['flat_no', 'amount'],
    maxRows: CAM_UPLOAD_MAX_ROWS,
    maxBytes: CAM_UPLOAD_MAX_BYTES,
  });
  const books = await tx.query<{ flat_no: string; due: string }>(
    `SELECT f.flat_no,
            COALESCE((SELECT sum(p.debit - p.credit) FROM journal_postings p JOIN journal_entries e ON e.id = p.entry_id
                       WHERE e.society_id = f.society_id AND p.account_code = '1100' AND p.party = f.flat_no AND e.entry_date <= $2::date), 0)
          - COALESCE((SELECT sum(p.credit - p.debit) FROM journal_postings p JOIN journal_entries e ON e.id = p.entry_id
                       WHERE e.society_id = f.society_id AND p.account_code = '2300' AND p.party = f.flat_no AND e.entry_date <= $2::date), 0) AS due
       FROM flats f WHERE f.society_id = $1 AND f.flat_no <> 'DEMO-1'`,
    [input.societyId, input.asAt],
  );
  const byNo = new Map(books.rows.map(r => [r.flat_no.trim().toUpperCase(), r]));
  const seen = new Set<string>();
  const lines: ArrearsLine[] = [];
  for (const { line, values } of table.rows) {
    const problems: string[] = [];
    const flatNo = (values.flat_no ?? '').trim();
    const row = byNo.get(flatNo.toUpperCase()) ?? null;
    if (row === null) problems.push(`no flat "${flatNo}" in the society`);
    else if (seen.has(row.flat_no)) problems.push('this flat is on the sheet twice');
    else seen.add(row.flat_no);
    const raw = (values.amount ?? '').trim().replace(/^\((.*)\)$/, '-$1');
    const sheet = raw === '' || raw === '-' ? 0 : rupeesToPaise(raw.replace(/^-/, ''));
    const signed = sheet === null ? null : raw.startsWith('-') ? -sheet : sheet;
    if (signed === null) problems.push(`amount "${values.amount}" is not rupees`);
    const booksPaise = row === null ? null : Number(row.due);
    lines.push({
      line, flatNo: row?.flat_no ?? flatNo, sheetPaise: signed, booksPaise,
      differencePaise: signed === null || booksPaise === null ? null : booksPaise - signed,
      problems,
    });
  }
  const missing = books.rows
    .filter(r => !seen.has(r.flat_no) && Number(r.due) !== 0)
    .map(r => ({ flatNo: r.flat_no, booksPaise: Number(r.due) }))
    .sort((a, b) => a.flatNo.localeCompare(b.flatNo));
  return { lines, missing };
}
