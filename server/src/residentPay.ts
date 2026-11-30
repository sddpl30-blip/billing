/**
 * What a resident sees when they pay: what they owe, how to pay it, and where
 * their payment has got to.
 *
 * Until the bank's gateway is connected, paying is by UPI straight to the
 * association's account (the same UPI ID and QR printed on every bill): the
 * resident's UPI app opens with the payee and the amount already filled in.
 * Money cannot be confirmed by the portal on its own, so the resident then
 * reports the payment ("I have paid", with the UPI reference); that becomes a
 * Billing query in the office's helpdesk, the office checks the bank and
 * records the receipt as it does today. Until then the resident sees
 * "being confirmed, please do not pay again".
 *
 * Nothing here posts to the books. A receipt is still only ever recorded by
 * the office.
 */

import type { Queryable } from './pg';
import { badRequest, conflict, notFound } from './http';
import { A, accountBalance, outstandingDocuments } from './posting';
import { allocateNumber } from './series';
import { BUILTIN_UPI_ID, builtinQrApplies } from './builtinQr';
import { migrationApplied } from './billing';

export const PAYMENT_REPORT_MARK = '[Payment reported]';

export interface PayItem {
  readonly documentId: string;
  readonly label: string;
  readonly reference: string;
  readonly amountPaise: number;
  readonly dueOn: string;
}

export interface PayState {
  readonly flatId: string;
  readonly flatNo: string;
  readonly ownerName: string | null;
  readonly isDemo: boolean;
  /** What the resident owes now, after any advance: never negative. */
  readonly duePaise: number;
  readonly advancePaise: number;
  readonly items: PayItem[];
  readonly upi: { readonly id: string; readonly payee: string } | null;
  readonly help: { readonly phone: string | null; readonly email: string | null };
  /** A payment the resident has reported and the office has not yet confirmed. */
  readonly pending: { readonly ticketNo: string; readonly amountPaise: number; readonly reportedAt: string; readonly reference: string | null } | null;
  /** The latest receipt the office has recorded for this flat. */
  readonly lastReceipt: { readonly receiptNo: string; readonly amountPaise: number; readonly receivedOn: string } | null;
}

const PERIOD_RE = /^[A-Z][a-z]{2} \d{4}$/;

export async function payState(tx: Queryable, input: { societyId: string; flatId: string; today: string }): Promise<PayState> {
  const flat = (await tx.query<{ flat_no: string; owner: string | null }>(
    `SELECT f.flat_no,
            (SELECT o.full_name FROM flat_ownership fo JOIN owners o ON o.id = fo.owner_id
              WHERE fo.flat_id = f.id AND fo.role = 'owner' AND fo.held_until IS NULL LIMIT 1) AS owner
       FROM flats f WHERE f.id = $1 AND f.society_id = $2`,
    [input.flatId, input.societyId],
  )).rows[0];
  if (flat === undefined) throw notFound('That flat');

  // One after the other: inside a transaction there is one connection.
  const open = await outstandingDocuments(tx, { societyId: input.societyId, flatId: input.flatId, asAt: input.today });
  const advance = await accountBalance(tx, { societyId: input.societyId, code: A.MEMBER_ADVANCE, party: flat.flat_no, asAt: input.today });
  // Bills that have gone out but are not tax invoices yet: what a member is
  // asked to pay. A proforma posts nothing, so the ledger does not know it.
  const proformas = await tx.query<{ id: string; proforma_no: string; period: string; gross: string; due_on: string }>(
    `SELECT id, proforma_no, period, gross::text, due_on::text FROM billing_documents
      WHERE society_id = $1 AND flat_id = $2 AND state = 'released' AND tax_invoice_no IS NULL
        AND opening_batch_id IS NULL
      ORDER BY issued_on, proforma_no`,
    [input.societyId, input.flatId],
  );
  const periods = await tx.query<{ tax_invoice_no: string; period: string; opening: string }>(
    `SELECT tax_invoice_no, period, (opening_batch_id IS NOT NULL)::text AS opening FROM billing_documents
      WHERE society_id = $1 AND flat_id = $2 AND tax_invoice_no IS NOT NULL`,
    [input.societyId, input.flatId],
  );
  const periodOf = new Map(periods.rows.map(r => [r.tax_invoice_no, r]));

  const items: PayItem[] = [
    ...open.filter(o => o.outstanding > 0).map(o => {
      const p = periodOf.get(o.taxInvoiceNo);
      const opening = p?.opening === 'true' || p?.opening === 't';
      return {
        documentId: o.documentId,
        label: opening ? 'Earlier dues (arrears)' : `Maintenance${p !== undefined && PERIOD_RE.test(p.period) ? `, ${p.period}` : ''}`,
        reference: o.taxInvoiceNo,
        amountPaise: o.outstanding,
        dueOn: o.dueOn,
      };
    }),
    ...proformas.rows.map(r => ({
      documentId: r.id,
      label: `Maintenance, ${r.period}`,
      reference: r.proforma_no,
      amountPaise: Number(r.gross),
      dueOn: r.due_on,
    })),
  ];
  const gross = items.reduce((sum, i) => sum + i.amountPaise, 0);

  const soc = (await tx.query<{ name: string; mode: string; contact_email: string | null; contact_phone: string | null; upi: string | null }>(
    `SELECT name, mode, contact_email, contact_phone,
            ${(await migrationApplied(tx, '013_payment_qr.sql')) ? 'pay_upi_id' : 'NULL::text'} AS upi
       FROM societies WHERE id = $1`,
    [input.societyId],
  )).rows[0];
  const upiId = soc?.upi ?? (soc !== undefined && builtinQrApplies(soc.mode, soc.name) ? BUILTIN_UPI_ID : null);

  const pending = (await tx.query<{ ticket_no: string; description: string; raised_at: string }>(
    `SELECT t.ticket_no, t.description, t.raised_at::text FROM tickets t
      WHERE t.society_id = $1 AND t.flat_id = $2 AND t.category = 'billing'
        AND t.state NOT IN ('resolved', 'confirmed', 'closed') AND t.description LIKE $3
        -- Confirmed once the office records a receipt for the flat after the
        -- report, even if nobody closes the helpdesk ticket.
        AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.society_id = t.society_id AND p.flat_id = t.flat_id
                         AND p.recorded_at >= t.raised_at)
      ORDER BY t.raised_at DESC LIMIT 1`,
    [input.societyId, input.flatId, `${PAYMENT_REPORT_MARK}%`],
  )).rows[0];
  const receipt = (await tx.query<{ receipt_no: string; amount: string; received_on: string }>(
    `SELECT receipt_no, amount::text, received_on::text FROM payments
      WHERE society_id = $1 AND flat_id = $2 ORDER BY recorded_at DESC LIMIT 1`,
    [input.societyId, input.flatId],
  )).rows[0];

  return {
    flatId: input.flatId,
    flatNo: flat.flat_no,
    ownerName: flat.owner,
    isDemo: flat.flat_no === 'DEMO-1',
    duePaise: Math.max(0, gross - advance),
    advancePaise: advance,
    items,
    upi: upiId === null || soc === undefined ? null : { id: upiId, payee: soc.name },
    help: { phone: soc?.contact_phone ?? null, email: soc?.contact_email ?? null },
    pending: pending === undefined ? null : {
      ticketNo: pending.ticket_no,
      amountPaise: Math.round(Number(/INR ([\d,]+\.\d\d)/.exec(pending.description)?.[1]?.replace(/,/g, '') ?? '0') * 100),
      reportedAt: pending.raised_at,
      reference: /reference ([^\s.]+)/.exec(pending.description)?.[1] ?? null,
    },
    lastReceipt: receipt === undefined ? null : { receiptNo: receipt.receipt_no, amountPaise: Number(receipt.amount), receivedOn: receipt.received_on },
  };
}

/** The resident says they have paid: a Billing query for the office to check and record. */
export async function reportPayment(
  tx: Queryable,
  input: { societyId: string; flatId: string; userId: string; amountPaise: number; reference: string | null; paidOn: string },
): Promise<{ ticketNo: string }> {
  const state = await payState(tx, { societyId: input.societyId, flatId: input.flatId, today: input.paidOn });
  if (state.isDemo) throw badRequest('DEMO-1 is the demo flat. No payment is reported from it.');
  if (state.pending !== null) {
    throw conflict(`Your payment reported as ${state.pending.ticketNo} is still being confirmed. Please do not pay again.`);
  }
  if (input.amountPaise <= 0) throw badRequest('Enter the amount you paid.');
  const ticketNo = await allocateNumber(tx, { societyId: input.societyId, kind: 'ticket' }, async () => {
    const next = await tx.query<{ next: string }>(
      `SELECT COALESCE(MAX(NULLIF(regexp_replace(ticket_no, '^.*-', ''), '')::int), 0) + 1 AS next
         FROM tickets WHERE society_id = $1`,
      [input.societyId],
    );
    return `TKT-${String(next.rows[0].next).padStart(5, '0')}`;
  });
  const sla = (await tx.query<{ sla_hours: string }>(
    `SELECT sla_hours::text FROM ticket_categories WHERE society_id = $1 AND key = 'billing'`, [input.societyId],
  )).rows[0]?.sla_hours ?? '72';
  const rupees = (input.amountPaise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const description =
    `${PAYMENT_REPORT_MARK} Flat ${state.flatNo} paid INR ${rupees} by UPI on ${input.paidOn}` +
    (input.reference === null ? '' : `, reference ${input.reference}`) +
    '. Please check the bank statement and record the receipt.';
  const inserted = await tx.query<{ id: string }>(
    `INSERT INTO tickets (society_id, ticket_no, flat_id, raised_by, category, description, priority, due_at)
     VALUES ($1,$2,$3,$4,'billing',$5,'normal', now() + ($6 || ' hours')::interval) RETURNING id`,
    [input.societyId, ticketNo, input.flatId, input.userId, description, sla],
  );
  await tx.query(
    `INSERT INTO ticket_events (ticket_id, actor_user, actor_label, to_state, note) VALUES ($1,$2,'resident','open','Payment reported')`,
    [inserted.rows[0].id, input.userId],
  );
  return { ticketNo };
}

/** The link that opens the portal on this bill's Pay screen (after sign-in). */
export function payLink(origin: string, documentId: string): string {
  return `${origin.replace(/\/$/, '')}/?pay=${encodeURIComponent(documentId)}`;
}

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A plain e-mail body as HTML, with a large "Pay online" button above it. */
export function htmlWithPayButton(text: string, link: string): string {
  const paragraphs = escapeHtml(text).split(/\n{2,}/).map(p => `<p style="margin:0 0 12px">${p.replace(/\n/g, '<br>')}</p>`).join('');
  return '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2a24;max-width:560px">' +
    `<p style="margin:0 0 18px"><a href="${escapeHtml(link)}" style="display:inline-block;background:#0b3d2e;color:#ffffff;` +
    'text-decoration:none;font-weight:bold;padding:14px 28px;border-radius:10px;font-size:16px">Pay online</a></p>' +
    paragraphs + '</div>';
}
