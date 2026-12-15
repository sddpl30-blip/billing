/**
 * Taking a member's payment into the books: shared by the payment screen, the
 * bulk upload, approved receipt requests and a payment confirmed by the bank
 * online, so none of them can drift from the others.
 */

import type { Queryable } from './pg';
import type { Principal } from './rbac';
import { badRequest } from './http';
import { audit } from './audit';
import { recordReceipt } from './posting';
import { migrationApplied } from './billing';
import { allocateNumber, lockFlatBalance } from './series';
import { settleAdvanceFor } from './advances';
import { conversionMode, gstTreatment, invoicePrefix } from './settings';

/** Who takes the payment: a signed-in person, or the member whose online payment the bank confirmed. */
export type Payer = Pick<Principal, 'societyId' | 'userId' | 'email'>;

/**
 * One receipt, inside the caller's transaction: the flat's balance lock, the
 * receipt number, the posting and the audit row. Shared by the single
 * payment screen and the bulk upload, so the two cannot drift apart.
 */
/**
 * In approval mode, the proformas this payment settles go to the treasurer's
 * queue instead of becoming tax invoices: the one named, or else the flat's
 * oldest issued proformas until the money is used up (a partial payment still
 * queues the proforma it part-pays). A proforma already queued just gains the
 * receipt.
 */
async function queueTaxInvoices(
  tx: Queryable,
  principal: Payer,
  input: { flatId: string; amountPaise: number; receivedOn: string; receiptNo: string; againstDocumentId?: string },
): Promise<void> {
  const candidates = await tx.query<{ id: string; gross: string; state: string; issued_on: string }>(
    `SELECT id, gross::text, state, issued_on::text FROM billing_documents
      WHERE society_id = $1 AND flat_id = $2 AND state IN ('approved', 'released')
        AND issued_on <= $3::date AND ($4::uuid IS NULL OR id = $4::uuid)
      ORDER BY issued_on, proforma_no`,
    [principal.societyId, input.flatId, input.receivedOn, input.againstDocumentId ?? null],
  );
  let left = input.amountPaise;
  for (const doc of candidates.rows) {
    if (left <= 0) break;
    const part = Math.min(left, Number(doc.gross));
    left -= part;
    await tx.query(
      `INSERT INTO tax_invoice_requests (society_id, document_id, flat_id, receipt_nos, paid_on, paid_paise, requested_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (document_id) DO UPDATE
          SET receipt_nos = tax_invoice_requests.receipt_nos || ', ' || EXCLUDED.receipt_nos,
              paid_on = GREATEST(tax_invoice_requests.paid_on, EXCLUDED.paid_on),
              paid_paise = tax_invoice_requests.paid_paise + EXCLUDED.paid_paise
        WHERE tax_invoice_requests.decision IS NULL`,
      [principal.societyId, doc.id, input.flatId, input.receiptNo, input.receivedOn, part, principal.userId],
    );
  }
}

export async function takePayment(
  tx: Queryable,
  principal: Payer,
  input: {
    flatId: string; flatNo: string; amountPaise: number; receivedOn: string;
    method: string; instrumentRef?: string; bankAccountId?: string; againstDocumentId?: string;
  },
  key: string,
  requestId: string,
) {
  // The flat's balance lock first, before the receipt series. The receipt
  // series is per month, so it did not serialise two receipts for one
  // flat dated in different months: both read the same open invoice and
  // both allocated against it. See lockFlatBalance.
  await lockFlatBalance(tx, { societyId: principal.societyId, flatId: input.flatId });
  // The demo flat shown to the payment gateway is never paid against: a
  // receipt is real money in the books.
  const target = await tx.query<{ flat_no: string }>('SELECT flat_no FROM flats WHERE id = $1', [input.flatId]);
  if (target.rows[0]?.flat_no === 'DEMO-1') {
    throw badRequest('DEMO-1 is the demo flat for the payment gateway review. No payment can be recorded against it.');
  }

  // A receipt number per month, with the series locked so two payments
  // taken at the same moment cannot be given the same number. Before the
  // lock, seven of eight concurrent payments were refused on the unique
  // index — see series.ts.
  const month = input.receivedOn.slice(0, 7);
  const receiptNo = await allocateNumber(
    tx,
    { societyId: principal.societyId, kind: 'receipt', scope: month },
    async () => {
      const next = await tx.query<{ next: string }>(
        `SELECT COALESCE(MAX(substring(receipt_no from '/([0-9]+)$')::int), 0) + 1 AS next
           FROM payments WHERE society_id = $1 AND receipt_no LIKE $2`,
        [principal.societyId, `RC/${month}/%`],
      );
      return `RC/${month}/${String(next.rows[0].next).padStart(4, '0')}`;
    },
  );

  const awaitApproval = (await conversionMode(tx, principal.societyId)) === 'approval'
    && (await migrationApplied(tx, '017_tax_invoice_requests.sql'));
  const receipt = await recordReceipt(tx, {
    societyId: principal.societyId,
    flatId: input.flatId,
    flatNo: input.flatNo,
    amount: input.amountPaise,
    receivedOn: input.receivedOn,
    method: input.method,
    receiptNo,
    idempotencyKey: key,
    bankAccountId: input.bankAccountId ?? null,
    instrumentRef: input.instrumentRef ?? null,
    postedBy: principal.userId,
    postedByLabel: principal.email,
    ...(input.againstDocumentId !== undefined
      ? { againstDocumentId: input.againstDocumentId }
      : {}),
    // A payment for a proforma converts it, as the browser's register does;
    // see recordReceipt. In "approval" mode (Office > Settings) it does not:
    // the receipt stands, and the proforma waits in the treasurer's queue.
    ...(awaitApproval
      ? {}
      : {
          conversion: {
            gst: await gstTreatment(tx, principal.societyId),
            invoicePrefix: await invoicePrefix(tx, principal.societyId),
          },
        }),
  });

  if (awaitApproval) {
    await queueTaxInvoices(tx, principal, {
      flatId: input.flatId, amountPaise: input.amountPaise, receivedOn: input.receivedOn,
      receiptNo, ...(input.againstDocumentId === undefined ? {} : { againstDocumentId: input.againstDocumentId }),
    });
  }

  // Any advance the flat holds goes against what is still open, so a receipt
  // for the net figure on a bill leaves nothing showing as owed.
  await settleAdvanceFor(tx, {
    societyId: principal.societyId, flatId: input.flatId, on: input.receivedOn,
    postedBy: principal.userId, postedByLabel: principal.email,
  });

  await audit(tx, {
    societyId: principal.societyId,
    actorUser: principal.userId,
    actorLabel: principal.email,
    action: 'payment.record',
    subjectTable: 'payments',
    subjectId: receipt.paymentId,
    detail: {
      receiptNo: receipt.receiptNo,
      amountPaise: input.amountPaise,
      appliedToDues: receipt.appliedToDues,
      heldAsAdvance: receipt.heldAsAdvance,
      converted: receipt.converted.map(c => c.taxInvoiceNo),
    },
    requestId,
  });
  return receipt;
}

