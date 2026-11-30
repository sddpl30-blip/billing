/**
 * The reminder e-mailed to an owner a few days before a bill falls due.
 *
 * Off unless the society sets "billing.reminderDaysBefore" (1 to 15). Run by
 * the daily scheduled job. Each bill is reminded at most once: the audit trail
 * records every reminder and is what stops a second one. Bills already paid,
 * the demo flat, and opening dues are left out.
 */

import type { PgPool } from './pg';
import type { EmailProvider } from './providers/email';
import { audit } from './audit';
import { ownerMailSql, recipientsOf } from './contactEmails';
import { reminderDaysBefore } from './settings';
import { htmlWithPayButton, payLink } from './residentPay';

const dotted = (iso: string): string => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export async function sendDueReminders(
  pool: PgPool, email: EmailProvider,
  input: { today: string; origin: string | null; limit?: number },
): Promise<{ sent: number; failed: number; skipped: number }> {
  const totals = { sent: 0, failed: 0, skipped: 0 };
  if (!email.delivers) return totals;
  const societies = await pool.query<{ id: string; name: string }>('SELECT id, name FROM societies');
  for (const society of societies.rows) {
    const days = await reminderDaysBefore(pool, society.id);
    if (days === null) continue;
    const dueOn = addDays(input.today, days);
    const bills = await pool.query<{
      id: string; reference: string; flat_no: string; period: string; amount: string; recipients: string | null;
    }>(
      `SELECT d.id, COALESCE(d.tax_invoice_no, d.proforma_no) AS reference, f.flat_no, d.period,
              (CASE WHEN d.tax_invoice_no IS NULL THEN d.gross
                    ELSE COALESCE((SELECT SUM(p.debit - p.credit) FROM journal_postings p
                                    WHERE p.society_id = d.society_id AND p.account_code = '1100'
                                      AND p.doc_ref = d.tax_invoice_no), 0) END)::text AS amount,
              (SELECT ${await ownerMailSql(pool)} FROM flat_ownership fo JOIN owners o ON o.id = fo.owner_id
                WHERE fo.flat_id = d.flat_id AND fo.role = 'owner' AND fo.held_until IS NULL LIMIT 1) AS recipients
         FROM billing_documents d JOIN flats f ON f.id = d.flat_id
        WHERE d.society_id = $1 AND d.due_on = $2::date AND d.opening_batch_id IS NULL
          AND d.state IN ('released', 'tax-invoice') AND f.flat_no <> 'DEMO-1'
          AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.society_id = d.society_id
                           AND a.action = 'bill.reminder' AND a.subject_id = d.id::text)
        ORDER BY f.flat_no
        LIMIT $3`,
      [society.id, dueOn, input.limit ?? 50],
    );
    for (const bill of bills.rows) {
      const amount = Number(bill.amount);
      const to = bill.recipients === null ? [] : recipientsOf(bill.recipients);
      if (amount <= 0 || to.length === 0) {
        totals.skipped += 1;
        await pool.transaction(tx => audit(tx, {
          societyId: society.id, actorUser: null, actorLabel: 'scheduled reminder', action: 'bill.reminder',
          subjectTable: 'billing_documents', subjectId: bill.id,
          detail: { outcome: amount <= 0 ? 'paid' : 'no-address', reference: bill.reference },
        }));
        continue;
      }
      const rupees = (amount / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const link = input.origin === null ? null : payLink(input.origin, bill.id);
      const text =
        `Dear member,\n\nA friendly reminder: the maintenance bill ${bill.reference} for unit ${bill.flat_no} ` +
        `(${bill.period}) of INR ${rupees} is due on ${dotted(dueOn)}.\n` +
        (link === null ? '' : `Pay online (UPI, amount filled in): ${link}\n`) +
        '\nIf you have already paid, thank you, and please ignore this message.\n\n' + society.name;
      let outcome = 'sent';
      try {
        await email.send({
          to: to.join(', '),
          subject: `Reminder: maintenance due on ${dotted(dueOn)}, unit ${bill.flat_no}`,
          text,
          ...(link === null ? {} : { html: htmlWithPayButton(text, link) }),
        });
        totals.sent += 1;
      } catch (err) {
        outcome = `failed: ${err instanceof Error ? err.message : 'send failed'}`;
        totals.failed += 1;
      }
      await pool.transaction(tx => audit(tx, {
        societyId: society.id, actorUser: null, actorLabel: 'scheduled reminder', action: 'bill.reminder',
        subjectTable: 'billing_documents', subjectId: bill.id,
        detail: { outcome, reference: bill.reference, dueOn, to: to.length },
      }));
    }
  }
  return totals;
}
