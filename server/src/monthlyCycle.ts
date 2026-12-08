/**
 * The monthly cycle, run by itself.
 *
 * Switched on in the Office ("This month") by someone with settings.manage,
 * who becomes the maker of the monthly drafts. From then on the daily
 * scheduled run (06:00 India) does, for every month from the one chosen:
 *
 *   1. On the 1st (or the first run after it): the month's proforma drafts.
 *   2. Approval stays a person's step (maker-checker): the treasurer and the
 *      secretary get one reminder e-mail a day listing what waits for them.
 *   3. Approved bills are released and e-mailed to the owners.
 *   4. On the due date, an unpaid bill becomes a tax invoice (a payment does
 *      it earlier, as before).
 *   5. Tax invoices are e-mailed, once the society's tax identity is confirmed.
 *
 * Every step works in small batches against a deadline and says what is
 * left, so the run, or the "Next step" button on the screen, never outlives
 * the platform's time limit. Re-issued invoices are never e-mailed here: they
 * go from the Tax invoices review, with the office's message on top.
 */

import { audit } from './audit';
import { runBilling } from './billing';
import { emailTaxInvoice } from './taxInvoiceMail';
import { HANDLERS, releaseApproved, sendQueuedEmails } from './jobs';
import { issueForPeriod } from './taxInvoiceIssue';
import { SETTING_KEYS, conversionMode, dueDateConversionOn, gstTreatment, taxIdentityConfirmed } from './settings';
import { periodLabel, periodToIso } from '../../src/accounting/clock';
import type { PgPool, Queryable } from './pg';
import type { Logger } from './logger';
import type { EmailProvider } from './providers/email';

export interface AutoCycle {
  readonly on: boolean;
  /** The first month billed automatically, e.g. "Jan 2027". */
  readonly startFrom: string | null;
  /** Who switched it on: the maker of the monthly drafts. */
  readonly maker: string | null;
  readonly makerEmail: string | null;
  /** When it was switched on (India date). Tax invoices issued before this are not e-mailed by the cycle. */
  readonly since: string | null;
}

export async function readAutoCycle(q: Queryable, societyId: string): Promise<AutoCycle> {
  const row = (await q.query<{ value: string; requested_by: string | null; email: string | null; since: string }>(
    `SELECT s.value::text, s.requested_by, u.email, (s.updated_at AT TIME ZONE 'Asia/Kolkata')::date::text AS since
       FROM society_settings s LEFT JOIN users u ON u.id = s.requested_by
      WHERE s.society_id = $1 AND s.key = $2`,
    [societyId, SETTING_KEYS.AUTO_CYCLE],
  )).rows[0];
  if (row === undefined) return { on: false, startFrom: null, maker: null, makerEmail: null, since: null };
  const value = JSON.parse(row.value) as { on?: unknown; startFrom?: unknown };
  const startFrom = typeof value.startFrom === 'string' && periodToIso(value.startFrom) !== null
    ? periodLabel(periodToIso(value.startFrom) as string) : null;
  return { on: value.on === true, startFrom, maker: row.requested_by, makerEmail: row.email, since: row.since };
}

/** "Nov 2026" -> 2026*12+10, for comparing months. */
export function periodIndex(period: string): number {
  const iso = periodToIso(period);
  return iso === null ? Number.NaN : Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;
}

/** The month a date falls in: "2026-12-07" -> "Dec 2026". */
export const periodOfDate = (iso: string): string => periodLabel(`${iso.slice(0, 7)}-01`);

const covered = (auto: AutoCycle, period: string): boolean =>
  auto.startFrom !== null && periodIndex(period) >= periodIndex(auto.startFrom);

/** Bills re-issued after a correction carry a PI number ending -R1, -R2… */
const REISSUED = `d.proforma_no ~ '-R[0-9]+$'`;

export interface CycleResult {
  readonly period: string;
  readonly on: boolean;
  readonly drafted: { readonly created: number; readonly note: string | null };
  readonly released: number;
  readonly proformaEmails: { readonly sent: number; readonly failed: number };
  readonly converted: number;
  readonly notConverted: ReadonlyArray<{ readonly proformaNo: string; readonly why: string }>;
  readonly taxInvoicesIssued: number;
  readonly taxInvoiceEmails: { readonly sent: number; readonly notSent: number; readonly held: boolean };
  /** True when the deadline stopped a step with work left; the next run carries on. */
  readonly moreToDo: boolean;
}

/**
 * Moves the cycle forward as far as the deadline allows. Safe to call any
 * number of times: each step only picks up what is still waiting.
 */
export async function advanceCycle(
  deps: { pool: PgPool; email: EmailProvider; log: Logger },
  societyId: string,
  options: { today: string; deadline: number; requestId: string; actorLabel: string },
): Promise<CycleResult> {
  const { pool, email, log } = deps;
  const auto = await readAutoCycle(pool, societyId);
  const period = periodOfDate(options.today);
  const timeLeft = (): boolean => Date.now() < options.deadline;
  let moreToDo = false;
  const empty: CycleResult = {
    period, on: false, drafted: { created: 0, note: null }, released: 0, proformaEmails: { sent: 0, failed: 0 },
    converted: 0, notConverted: [], taxInvoicesIssued: 0, taxInvoiceEmails: { sent: 0, notSent: 0, held: false }, moreToDo: false,
  };
  if (!auto.on || auto.maker === null || auto.startFrom === null) return empty;

  // 1. This month's drafts, once, if the month is covered and has none yet.
  let drafted: CycleResult['drafted'] = { created: 0, note: null };
  if (covered(auto, period)) {
    const existing = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM billing_documents WHERE society_id = $1 AND period = $2 AND opening_batch_id IS NULL`,
      [societyId, period],
    );
    if (Number(existing.rows[0]?.n ?? '0') === 0) {
      try {
        const run = await pool.transaction(async (tx) => {
          const made = await runBilling(tx, { societyId, period, issuedOn: options.today, requestedBy: auto.maker as string });
          await audit(tx, {
            societyId, actorUser: auto.maker, actorLabel: `${options.actorLabel} (monthly cycle, on behalf of ${auto.makerEmail ?? 'the maker'})`,
            action: 'billing.run', subjectTable: 'billing_documents', subjectId: period,
            detail: { issued: made.issued.length, skipped: made.skipped.length, automatic: true }, requestId: options.requestId,
          });
          return made;
        });
        drafted = {
          created: run.issued.length,
          note: run.skipped.length === 0 ? null : `${run.skipped.length} flat(s) not billed: ${run.skipped.slice(0, 3).map(s => `${s.flatNo} (${s.why})`).join('; ')}`,
        };
      } catch (err) {
        drafted = { created: 0, note: `The ${period} bills could not be drafted: ${err instanceof Error ? err.message : 'failed'}` };
        log.warn('monthly cycle: drafting failed', { societyId, period, error: drafted.note });
      }
    }
  }

  // 3. Approved bills, released and e-mailed, a few per transaction.
  const approvedPeriods = (await pool.query<{ period: string }>(
    `SELECT DISTINCT period FROM billing_documents WHERE society_id = $1 AND state = 'approved' AND opening_batch_id IS NULL`,
    [societyId],
  )).rows.map(r => r.period).filter(p => covered(auto, p));
  let released = 0;
  const onRelease = (await conversionMode(pool, societyId)) === 'on-release';
  let taxInvoicesIssued = 0;
  for (const p of approvedPeriods) {
    for (;;) {
      if (!timeLeft()) { moreToDo = true; break; }
      const batch = await pool.transaction(tx => releaseApproved(tx, {
        societyId, period: p, requestedBy: null, now: options.today, limit: 10, label: `${options.actorLabel} (monthly cycle)`,
      }));
      released += batch.released;
      if (batch.released < 10) break;
    }
    if (onRelease && timeLeft()) {
      const issued = await issueForPeriod(pool, {
        societyId, period: p, on: options.today, postedBy: null, postedByLabel: `${options.actorLabel} (monthly cycle)`,
        requestId: options.requestId, deadline: options.deadline,
      });
      taxInvoicesIssued += issued.issued;
      if (issued.remaining > 0) moreToDo = true;
    }
  }
  const proformaEmails = { sent: 0, failed: 0 };
  if (email.delivers) {
    for (;;) {
      if (!timeLeft()) { moreToDo = true; break; }
      const sent = await sendQueuedEmails({ pool, log, email, now: () => options.today }, societyId, 10);
      proformaEmails.sent += sent.sent; proformaEmails.failed += sent.failed;
      if (sent.sent + sent.failed === 0 || sent.remaining === 0) break;
    }
  }

  // 4. Due date reached and still unpaid: the tax invoice is issued.
  let converted = 0;
  const notConverted: Array<{ proformaNo: string; why: string }> = [];
  const gst = await gstTreatment(pool, societyId);
  const duePeriods = (await pool.query<{ period: string }>(
    `SELECT DISTINCT period FROM billing_documents
      WHERE society_id = $1 AND state IN ('approved', 'released') AND due_on <= $2::date AND opening_batch_id IS NULL`,
    [societyId, options.today],
  )).rows.map(r => r.period).filter(p => covered(auto, p));
  const dueDateOn = await dueDateConversionOn(pool, societyId);
  if (!dueDateOn) {
    // Switched off in Settings: a tax invoice is issued only when the payment comes.
  } else if (duePeriods.length > 0 && gst.chargeGst && !gst.approved) {
    notConverted.push({ proformaNo: '—', why: 'The GST treatment is not signed off, so no tax invoice can be issued.' });
  } else {
    for (const p of duePeriods) {
      for (;;) {
        if (!timeLeft()) { moreToDo = true; break; }
        let outcome: { converted: string[]; refused: Array<{ proformaNo: string; why: string }> };
        try {
          const done = await HANDLERS['due-date-conversion']({
            id: options.requestId, societyId, kind: 'due-date-conversion', runKey: `cycle:${options.requestId}`,
            attempts: 0, maxAttempts: 1, payload: { on: options.today, limit: 10, period: p },
          }, { pool, log, email, now: () => options.today });
          outcome = done.summary as typeof outcome;
        } catch (err) {
          notConverted.push({ proformaNo: p, why: err instanceof Error ? err.message : 'failed' });
          break;
        }
        converted += outcome.converted.length;
        notConverted.push(...outcome.refused);
        if (outcome.converted.length < 10) break;
      }
    }
  }

  // 5. Tax invoices e-mailed: issued since the cycle was switched on, never re-issued ones, once each.
  const held = !(await taxIdentityConfirmed(pool, societyId));
  const unsent = (await pool.query<{ id: string; period: string }>(
    `SELECT d.id, d.period FROM billing_documents d JOIN flats f ON f.id = d.flat_id
      WHERE d.society_id = $1 AND d.state = 'tax-invoice' AND d.opening_batch_id IS NULL
        AND f.flat_no <> 'DEMO-1' AND NOT (${REISSUED})
        AND d.converted_on >= $2::date
        AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.society_id = d.society_id AND a.subject_id = d.id::text
                         AND a.action = 'tax-invoice.email')
      ORDER BY f.flat_no`,
    [societyId, auto.since ?? options.today],
  )).rows.filter(r => covered(auto, r.period));
  const taxInvoiceEmails = { sent: 0, notSent: 0, held };
  if (!held) {
    for (const row of unsent) {
      if (!timeLeft()) { moreToDo = true; break; }
      const mailed = await emailTaxInvoice(pool, email, {
        societyId, documentId: row.id, userId: null, userLabel: `${options.actorLabel} (monthly cycle)`,
        requestId: options.requestId, today: options.today,
      });
      if (mailed.outcome === 'sent') taxInvoiceEmails.sent += 1; else taxInvoiceEmails.notSent += 1;
    }
  } else {
    taxInvoiceEmails.notSent = unsent.length;
  }

  const result: CycleResult = {
    period, on: true, drafted, released, proformaEmails, converted, notConverted: notConverted.slice(0, 20),
    taxInvoicesIssued, taxInvoiceEmails, moreToDo,
  };
  await pool.transaction(tx => audit(tx, {
    societyId, actorUser: null, actorLabel: options.actorLabel, action: 'cycle.run', subjectTable: 'billing_documents',
    subjectId: period, detail: { ...result }, requestId: options.requestId,
  }));
  return result;
}

/** What waits for a person: the lines of the daily reminder and of the "This month" screen. */
export async function pendingForPeople(q: Queryable, societyId: string): Promise<string[]> {
  const lines: string[] = [];
  const drafts = (await q.query<{ period: string; n: string }>(
    `SELECT d.period, count(*)::text AS n FROM billing_documents d JOIN flats f ON f.id = d.flat_id
      WHERE d.society_id = $1 AND d.state = 'draft' AND d.opening_batch_id IS NULL AND f.flat_no <> 'DEMO-1'
      GROUP BY d.period ORDER BY min(d.issued_on)`,
    [societyId],
  )).rows;
  for (const d of drafts) lines.push(`Treasurer: approve ${d.n} bill(s) for ${d.period} (Office → Approvals & admin → This month).`);
  const unsentTi = Number((await q.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM billing_documents d JOIN flats f ON f.id = d.flat_id
      WHERE d.society_id = $1 AND d.state = 'tax-invoice' AND d.opening_batch_id IS NULL AND f.flat_no <> 'DEMO-1'
        AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.society_id = d.society_id AND a.subject_id = d.id::text
                         AND a.action = 'tax-invoice.email' AND a.detail->>'outcome' IN ('sent', 'in-app'))`,
    [societyId],
  )).rows[0]?.n ?? '0');
  if (unsentTi > 0 && !(await taxIdentityConfirmed(q, societyId))) {
    lines.push(`Secretary + Treasurer: ${unsentTi} tax invoice e-mail(s) are held until "Tax identity confirmed" is set and approved (Settings & GST).`);
  }
  const problems = (await emailProblems(q, societyId)).length;
  if (problems > 0) lines.push(`Secretary: ${problems} bill e-mail(s) did not reach the owner. Fix the address and resend (This month → E-mail problems).`);
  return lines;
}

/**
 * Sends the treasurer and the secretary the day's to-do list, at most once a
 * day, and only when there is something on it.
 */
export async function sendCycleReminder(
  deps: { pool: PgPool; email: EmailProvider },
  societyId: string,
  options: { today: string; origin: string; extra?: readonly string[] },
): Promise<{ sent: boolean; to: string[]; lines: string[] }> {
  const { pool, email } = deps;
  const lines = [...(options.extra ?? []), ...(await pendingForPeople(pool, societyId))];
  if (lines.length === 0 || !email.delivers) return { sent: false, to: [], lines };
  const already = await pool.query(
    `SELECT 1 FROM audit_log WHERE society_id = $1 AND action = 'cycle.reminder' AND subject_id = $2 LIMIT 1`,
    [societyId, options.today],
  );
  if (already.rows.length > 0) return { sent: false, to: [], lines };
  const to = (await pool.query<{ email: string }>(
    `SELECT DISTINCT u.email FROM users u JOIN user_roles r ON r.user_id = u.id
      WHERE u.society_id = $1 AND u.is_active AND r.role IN ('treasurer', 'secretary') ORDER BY u.email`,
    [societyId],
  )).rows.map(r => r.email);
  if (to.length === 0) return { sent: false, to, lines };
  const text =
    'Dear committee member,\n\nThe billing portal needs you for these steps:\n\n' +
    lines.map(l => `• ${l}`).join('\n') +
    `\n\nOpen the portal: ${options.origin.replace(/\/+$/, '')}/\n\n` +
    'Everything else in the monthly cycle runs by itself. This reminder comes at most once a day while something waits.';
  try {
    await email.send({ to: to.join(', '), subject: `Billing: ${lines.length} step(s) waiting for you`, text });
  } catch {
    return { sent: false, to, lines };
  }
  await pool.transaction(tx => audit(tx, {
    societyId, actorUser: null, actorLabel: 'monthly cycle', action: 'cycle.reminder', subjectTable: 'users',
    subjectId: options.today, detail: { to, lines },
  }));
  return { sent: true, to, lines };
}

export interface EmailProblem {
  readonly documentId: string; readonly flatId: string; readonly flatNo: string; readonly owner: string | null;
  readonly emails: string | null; readonly kind: 'proforma' | 'tax-invoice'; readonly reference: string;
  readonly period: string; readonly failure: string; readonly note: string; readonly at: string;
}

/** Bills whose last e-mail did not reach the owner (refused, blocked, or no address), from the last few months. */
export async function emailProblems(q: Queryable, societyId: string): Promise<EmailProblem[]> {
  const rows = await q.query<{
    id: string; flat_id: string; flat_no: string; owner: string | null; emails: string | null; state: string;
    proforma_no: string; tax_invoice_no: string | null; period: string; failure: string; note: string; at: string;
  }>(
    `SELECT d.id, d.flat_id, f.flat_no, o.full_name AS owner, o.email AS emails, d.state, d.proforma_no, d.tax_invoice_no, d.period,
            last.failure, last.note, last.attempted_at::text AS at
       FROM billing_documents d
       JOIN flats f ON f.id = d.flat_id
       LEFT JOIN flat_ownership fo ON fo.flat_id = d.flat_id AND fo.role = 'owner' AND fo.held_until IS NULL
       LEFT JOIN owners o ON o.id = fo.owner_id
       JOIN LATERAL (SELECT delivered, failure, note, attempted_at FROM dispatch_attempts x
                      WHERE x.document_id = d.id ORDER BY attempted_at DESC LIMIT 1) last ON true
      WHERE d.society_id = $1 AND d.state IN ('released', 'tax-invoice') AND d.opening_batch_id IS NULL
        AND f.flat_no <> 'DEMO-1' AND NOT last.delivered AND last.failure IS NOT NULL
        AND last.attempted_at > now() - interval '120 days'
      ORDER BY f.flat_no`,
    [societyId],
  );
  return rows.rows.map(r => ({
    documentId: r.id, flatId: r.flat_id, flatNo: r.flat_no, owner: r.owner, emails: r.emails,
    kind: r.state === 'tax-invoice' ? 'tax-invoice' : 'proforma',
    reference: r.state === 'tax-invoice' && r.tax_invoice_no !== null ? r.tax_invoice_no : r.proforma_no,
    period: r.period, failure: r.failure, note: r.note, at: r.at,
  }));
}
