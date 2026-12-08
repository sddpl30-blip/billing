/**
 * The report e-mail the committee gets after each run: what was made, who it
 * went to, who it did not reach and why, and which flats were left out, with
 * the same as a CSV. Sent to the addresses in Settings (email.reportTo; the
 * association's own address until the committee sets others). A report that
 * cannot be sent never undoes or fails the run it reports on.
 */

import type { Queryable } from './pg';
import type { EmailProvider } from './providers/email';
import type { Logger } from './logger';
import { audit } from './audit';
import { reportRecipients } from './settings';

export interface ReportRow {
  readonly flatNo: string;
  readonly owner: string | null;
  readonly documentNo: string;
  readonly amountPaise: number;
  readonly email: string | null;
  /** sent, not sent, no e-mail address, recorded, failed… */
  readonly status: string;
  readonly reason: string | null;
}

export interface ReportDeps {
  readonly pool: Queryable;
  readonly email: EmailProvider;
  readonly log?: Logger;
}

const rupees = (paise: number): string => (paise / 100).toFixed(2);
const cell = (v: string): string => `"${v.replace(/"/g, '""')}"`;

export function reportCsv(rows: readonly ReportRow[]): string {
  const head = ['flat', 'owner', 'document no.', 'amount (Rs)', 'e-mail', 'status', 'reason'];
  return [head, ...rows.map(r => [r.flatNo, r.owner ?? '', r.documentNo, rupees(r.amountPaise), r.email ?? '', r.status, r.reason ?? ''])]
    .map(line => line.map(String).map(cell).join(',')).join('\r\n') + '\r\n';
}

/** Sends one report to every report address. Returns who it went to; never throws. */
export async function sendRunReport(
  deps: ReportDeps,
  societyId: string,
  input: {
    title: string;
    rows: readonly ReportRow[];
    /** Flats that got nothing in this run, with why. */
    leftOut?: ReadonlyArray<{ flatNo: string; why: string }>;
    /** Extra lines for the top of the e-mail (totals and the like). */
    summary?: readonly string[];
    fileName: string;
    actorLabel?: string;
  },
): Promise<{ sentTo: string[]; failed: string[] }> {
  const sentTo: string[] = [];
  const failed: string[] = [];
  try {
    const to = await reportRecipients(deps.pool, societyId);
    if (to.length === 0 || !deps.email.delivers) return { sentTo, failed };
    const notOk = input.rows.filter(r => !/^(sent|recorded|reversed|reissued|in-app|approved)$/i.test(r.status));
    const total = input.rows.reduce((s, r) => s + r.amountPaise, 0);
    const lines = [
      input.title,
      '',
      ...(input.summary ?? []),
      `${input.rows.length} document(s), Rs ${rupees(total)} in all.`,
      `${input.rows.length - notOk.length} done, ${notOk.length} not.`,
      '',
      ...(notOk.length === 0 ? ['Every one went through.'] : [
        'Not done, and why:',
        ...notOk.slice(0, 60).map(r => `  ${r.flatNo}  ${r.documentNo}  ${r.email ?? '(no e-mail)'}  ${r.status}${r.reason ? `: ${r.reason}` : ''}`),
        ...(notOk.length > 60 ? [`  …and ${notOk.length - 60} more in the CSV.`] : []),
      ]),
      ...((input.leftOut ?? []).length === 0 ? [] : [
        '',
        `Flats left out (${(input.leftOut ?? []).length}):`,
        ...(input.leftOut ?? []).slice(0, 60).map(l => `  ${l.flatNo}: ${l.why}`),
      ]),
      '',
      'The full list is attached as a CSV (flat, owner, document no., amount, e-mail, status, reason).',
      'Change who gets these reports in Office > Settings & GST > Report e-mails.',
    ];
    const csv = Buffer.from(reportCsv([
      ...input.rows,
      ...(input.leftOut ?? []).map(l => ({ flatNo: l.flatNo, owner: null, documentNo: '', amountPaise: 0, email: null, status: 'left out', reason: l.why })),
    ]), 'utf8');
    for (const address of to) {
      try {
        await deps.email.send({
          to: address,
          subject: `[Report] ${input.title}`,
          text: lines.join('\n'),
          attachments: [{ filename: input.fileName, contentType: 'text/csv', body: csv }],
        });
        sentTo.push(address);
      } catch (err) {
        failed.push(address);
        deps.log?.warn('report e-mail not sent', { to: address, error: err instanceof Error ? err.message : String(err) });
      }
    }
    await audit(deps.pool, {
      societyId, actorUser: null, actorLabel: input.actorLabel ?? 'system',
      action: 'report.email', subjectTable: 'society_settings', subjectId: input.fileName,
      detail: { title: input.title, rows: input.rows.length, notDone: notOk.length, sentTo, failed },
    });
  } catch (err) {
    deps.log?.warn('report e-mail could not be built', { error: err instanceof Error ? err.message : String(err) });
  }
  return { sentTo, failed };
}

/**
 * The month's bills of one kind as report rows: who each went to and whether
 * the last e-mail reached them; and the flats with no bill at all.
 */
export async function periodReportRows(
  q: Queryable, societyId: string, period: string, kind: 'proforma' | 'tax-invoice',
): Promise<{ rows: ReportRow[]; leftOut: Array<{ flatNo: string; why: string }> }> {
  const docs = await q.query<{
    flat_no: string; owner: string | null; email: string | null; doc_no: string; gross: string;
    sent: 'yes' | 'no' | 'none'; failure: string | null; note: string | null;
  }>(
    `SELECT f.flat_no, o.full_name AS owner, o.email,
            CASE WHEN $3 = 'tax-invoice' THEN d.tax_invoice_no ELSE d.proforma_no END AS doc_no, d.gross::text,
            CASE WHEN last.delivered IS TRUE THEN 'yes' WHEN last.delivered IS FALSE THEN 'no' ELSE 'none' END AS sent, last.failure, last.note
       FROM billing_documents d
       JOIN flats f ON f.id = d.flat_id
       LEFT JOIN flat_ownership fo ON fo.flat_id = d.flat_id AND fo.role = 'owner' AND fo.held_until IS NULL
       LEFT JOIN owners o ON o.id = fo.owner_id
       LEFT JOIN LATERAL (SELECT delivered, failure, note FROM dispatch_attempts x
                           WHERE x.document_id = d.id ORDER BY attempted_at DESC LIMIT 1) last ON true
      WHERE d.society_id = $1 AND d.period = $2 AND d.opening_batch_id IS NULL AND f.flat_no <> 'DEMO-1'
        AND (($3 = 'tax-invoice' AND d.state = 'tax-invoice') OR ($3 = 'proforma' AND d.state IN ('released', 'tax-invoice')))
      ORDER BY f.flat_no`,
    [societyId, period, kind],
  );
  const rows: ReportRow[] = docs.rows.map(r => {
    const status = r.email === null || r.email.trim() === '' ? 'no e-mail address'
      : r.sent === 'yes' ? 'sent'
      : r.sent === 'none' ? 'not sent yet'
      : /block/i.test(`${r.failure ?? ''} ${r.note ?? ''}`) ? 'blocked'
      : /bounce/i.test(`${r.failure ?? ''} ${r.note ?? ''}`) ? 'bounced'
      : 'not sent';
    return {
      flatNo: r.flat_no, owner: r.owner, documentNo: r.doc_no ?? '', amountPaise: Number(r.gross), email: r.email,
      status, reason: status === 'sent' ? null : (r.failure ?? r.note ?? null),
    };
  });
  const missing = await q.query<{ flat_no: string; state: string | null }>(
    `SELECT f.flat_no,
            (SELECT d.state FROM billing_documents d WHERE d.flat_id = f.id AND d.period = $2 AND d.state <> 'cancelled'
                AND d.opening_batch_id IS NULL LIMIT 1) AS state
       FROM flats f
      WHERE f.society_id = $1 AND f.flat_no <> 'DEMO-1'
      ORDER BY f.flat_no`,
    [societyId, period],
  );
  const leftOut = missing.rows
    .filter(r => r.state === null || (kind === 'proforma' ? !['released', 'tax-invoice'].includes(r.state) : r.state !== 'tax-invoice'))
    .map(r => ({
      flatNo: r.flat_no,
      why: r.state === null ? `no bill for ${period}` : `bill is still ${r.state === 'draft' ? 'a draft (not approved)' : r.state}`,
    }));
  return { rows, leftOut };
}

/** Sends the month's report for one kind of document. */
export async function sendPeriodReport(
  deps: ReportDeps, societyId: string, period: string, kind: 'proforma' | 'tax-invoice', why: string, actorLabel?: string,
): Promise<{ sentTo: string[]; failed: string[] }> {
  const { rows, leftOut } = await periodReportRows(deps.pool, societyId, period, kind);
  const what = kind === 'proforma' ? 'Proforma invoices (PI)' : 'Tax invoices';
  return sendRunReport(deps, societyId, {
    title: `${what} for ${period}: ${why}`,
    rows, leftOut,
    fileName: `${kind === 'proforma' ? 'pi' : 'tax-invoices'}-${period.replace(/\s+/g, '-')}.csv`,
    ...(actorLabel === undefined ? {} : { actorLabel }),
  });
}

/**
 * The month-end summary: how many bills, how much billed, how much came in
 * during the month, and what is still owed. Once per month.
 */
export async function sendMonthEndSummary(
  deps: ReportDeps, societyId: string, input: { period: string; firstDay: string; lastDay: string },
): Promise<{ sent: boolean }> {
  const already = await deps.pool.query(
    `SELECT 1 FROM audit_log WHERE society_id = $1 AND action = 'report.month-end' AND subject_id = $2 LIMIT 1`,
    [societyId, input.period],
  );
  if (already.rows[0] !== undefined) return { sent: false };
  const { rows } = await periodReportRows(deps.pool, societyId, input.period, 'proforma');
  const result = await sendRunReport(deps, societyId, {
    title: `Month-end summary, ${input.period}`,
    summary: await monthSummaryLines(deps.pool, societyId, input),
    rows,
    fileName: `month-end-${input.period.replace(/\s+/g, '-')}.csv`,
  });
  if (result.sentTo.length > 0) {
    await audit(deps.pool, {
      societyId, actorUser: null, actorLabel: 'system', action: 'report.month-end', subjectTable: 'society_settings',
      subjectId: input.period, detail: { sentTo: result.sentTo },
    });
  }
  return { sent: result.sentTo.length > 0 };
}

/** Receipt requests that were just decided, as report rows (approved ones with their receipt number). */
export async function receiptRequestRows(
  q: Queryable, societyId: string, ids: readonly string[], failed: ReadonlyArray<{ id: string; why: string }> = [],
): Promise<ReportRow[]> {
  if (ids.length === 0 && failed.length === 0) return [];
  const why = new Map(failed.map(f => [f.id, f.why]));
  const res = await q.query<{
    id: string; kind: string; flat_no: string | null; owner: string | null; email: string | null; receipt_no: string | null;
    amount: string | null; decision: string | null; decision_note: string | null;
  }>(
    `SELECT r.id, r.kind, f.flat_no, o.full_name AS owner, o.email,
            COALESCE(np.receipt_no, op.receipt_no) AS receipt_no,
            COALESCE(r.amount_paise, op.amount)::text AS amount, r.decision, r.decision_note
       FROM receipt_requests r
       LEFT JOIN payments op ON op.id = r.payment_id
       LEFT JOIN payments np ON np.id = r.result_payment_id
       LEFT JOIN flats f ON f.id = COALESCE(r.flat_id, op.flat_id)
       LEFT JOIN flat_ownership fo ON fo.flat_id = f.id AND fo.role = 'owner' AND fo.held_until IS NULL
       LEFT JOIN owners o ON o.id = fo.owner_id
      WHERE r.society_id = $1 AND r.id = ANY($2::uuid[])
      ORDER BY f.flat_no`,
    [societyId, `{${[...ids, ...failed.map(f => f.id)].join(',')}}`],
  );
  return res.rows.map(r => {
    const failure = why.get(r.id);
    const status = failure !== undefined ? 'failed'
      : r.decision === 'approved' ? (r.kind === 'reverse' ? 'reversed' : 'recorded')
      : r.decision === 'rejected' ? 'rejected' : 'waiting';
    return {
      flatNo: r.flat_no ?? '', owner: r.owner, documentNo: r.receipt_no ?? '', amountPaise: Number(r.amount ?? '0'),
      email: r.email, status, reason: failure ?? (status === 'rejected' ? r.decision_note : null),
    };
  });
}

/** Bills raised for the month, money received in it, and what is owed at its end. */
export async function monthSummaryLines(
  q: Queryable, societyId: string, input: { period: string; firstDay: string; lastDay: string },
): Promise<string[]> {
  const bills = (await q.query<{ n: string; gross: string }>(
    `SELECT count(*)::text AS n, COALESCE(sum(d.gross), 0)::text AS gross FROM billing_documents d JOIN flats f ON f.id = d.flat_id
      WHERE d.society_id = $1 AND d.period = $2 AND d.state <> 'cancelled' AND d.opening_batch_id IS NULL AND f.flat_no <> 'DEMO-1'`,
    [societyId, input.period],
  )).rows[0];
  const collected = (await q.query<{ n: string; amount: string }>(
    `SELECT count(*)::text AS n, COALESCE(sum(p.amount), 0)::text AS amount FROM payments p
       LEFT JOIN journal_entries je ON je.id = p.posted_entry_id
      WHERE p.society_id = $1 AND p.received_on BETWEEN $2::date AND $3::date AND je.reversed_by IS NULL`,
    [societyId, input.firstDay, input.lastDay],
  )).rows[0];
  const owed = (await q.query<{ due: string; flats: string }>(
    `SELECT COALESCE(sum(b), 0)::text AS due, count(*) FILTER (WHERE b > 0)::text AS flats FROM (
       SELECT p.party, sum(p.debit - p.credit) AS b FROM journal_postings p JOIN journal_entries e ON e.id = p.entry_id
        WHERE e.society_id = $1 AND p.account_code = '1100' AND e.entry_date <= $2::date AND p.party IS NOT NULL AND p.party <> 'DEMO-1'
        GROUP BY p.party) x`,
    [societyId, input.lastDay],
  )).rows[0];
  return [
    `Bills for ${input.period}: ${bills?.n ?? '0'}, Rs ${rupees(Number(bills?.gross ?? '0'))}.`,
    `Received ${input.firstDay} to ${input.lastDay}: ${collected?.n ?? '0'} payment(s), Rs ${rupees(Number(collected?.amount ?? '0'))}.`,
    `Still owed on ${input.lastDay}: Rs ${rupees(Number(owed?.due ?? '0'))} by ${owed?.flats ?? '0'} flat(s).`,
    '',
  ];
}
