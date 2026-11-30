/**
 * The demo resident shown to the payment gateway's reviewers (ICICI).
 *
 * One flat, DEMO-1, owned by "Demo Resident", whose login is an e-mail the
 * office controls (sign-in by e-mailed code, no password), with one bill of
 * INR 100.00 so the resident view has something on it. It is kept out of the
 * accounts on purpose:
 *
 *   - the bill is a proforma, which posts nothing to the ledger, the GST
 *     register, dues or any report built from the books;
 *   - its due date is 31.12.2099, so the daily job that turns overdue
 *     proformas into tax invoices never reaches it;
 *   - it is for "Mar 2026", a month before the portal, so it is not counted
 *     with any real month's bills;
 *   - the flat has no area, so a monthly billing run skips it.
 *
 * Switching it off cancels the bill, ends the ownership and switches the
 * login off. Nothing is deleted: the audit trail refers to it.
 */

import type { Queryable } from './pg';
import { badRequest, conflict } from './http';

export const DEMO_FLAT_NO = 'DEMO-1';
export const DEMO_OWNER_NAME = 'Demo Resident';
const DEMO_PERIOD = 'Mar 2026';
const DEMO_DUE = '2099-12-31';
const DEMO_BILL_PAISE = 10_000;

export interface DemoResidentState {
  readonly exists: boolean;
  readonly active: boolean;
  readonly email: string | null;
  readonly proformaNo: string | null;
  readonly billPaise: number | null;
  readonly billState: string | null;
}

export async function demoResidentState(tx: Queryable, societyId: string): Promise<DemoResidentState> {
  const found = await tx.query<{ email: string | null; active: string | null; proforma_no: string | null; gross: string | null; state: string | null }>(
    `SELECT u.email, u.is_active::text AS active, d.proforma_no, d.gross::text, d.state
       FROM flats f
       LEFT JOIN flat_ownership fo ON fo.flat_id = f.id AND fo.role = 'owner' AND fo.held_until IS NULL
       LEFT JOIN users u ON u.owner_id = fo.owner_id
       LEFT JOIN LATERAL (SELECT proforma_no, gross, state FROM billing_documents
                           WHERE flat_id = f.id AND state <> 'cancelled' ORDER BY issued_on DESC LIMIT 1) d ON true
      WHERE f.society_id = $1 AND f.flat_no = $2`,
    [societyId, DEMO_FLAT_NO],
  );
  const row = found.rows[0];
  if (row === undefined) return { exists: false, active: false, email: null, proformaNo: null, billPaise: null, billState: null };
  return {
    exists: true,
    active: row.active === 't' || row.active === 'true',
    email: row.email,
    proformaNo: row.proforma_no,
    billPaise: row.gross === null ? null : Number(row.gross),
    billState: row.state,
  };
}

export async function createDemoResident(
  tx: Queryable,
  input: { societyId: string; email: string; byUser: string; today: string },
): Promise<{ created: boolean }> {
  const email = input.email.trim().toLowerCase();
  const taken = await tx.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM users u
      WHERE lower(u.email) = $1 AND u.is_active
        AND (u.owner_id IS NULL OR u.owner_id NOT IN (SELECT id FROM owners WHERE society_id = $2 AND full_name = $3))`,
    [email, input.societyId, DEMO_OWNER_NAME],
  );
  if (Number(taken.rows[0]?.n ?? '0') > 0) {
    throw badRequest('That e-mail already belongs to a real account. Use a new address made for the demo.');
  }
  const current = await demoResidentState(tx, input.societyId);
  if (current.exists && current.active && current.email !== null && current.email !== email) {
    throw conflict(`The demo resident already exists with ${current.email}. Switch it off first to use another address.`);
  }

  await tx.query(
    `INSERT INTO flats (society_id, flat_no, wing, floor, billing_area_sqft, area_basis)
     VALUES ($1, $2, 'DEMO', NULL, NULL, NULL) ON CONFLICT (society_id, flat_no) DO NOTHING`,
    [input.societyId, DEMO_FLAT_NO],
  );
  const flatId = (await tx.query<{ id: string }>(
    'SELECT id FROM flats WHERE society_id = $1 AND flat_no = $2', [input.societyId, DEMO_FLAT_NO],
  )).rows[0].id;
  const ownerId = (await tx.query<{ id: string }>(
    `INSERT INTO owners (society_id, full_name, email) VALUES ($1, $2, $3)
     ON CONFLICT (society_id, email) DO UPDATE SET full_name = EXCLUDED.full_name RETURNING id`,
    [input.societyId, DEMO_OWNER_NAME, email],
  )).rows[0].id;
  const holder = await tx.query('SELECT 1 FROM flat_ownership WHERE flat_id = $1 AND role = $2 AND held_until IS NULL', [flatId, 'owner']);
  if (holder.rows.length === 0) {
    await tx.query(
      `INSERT INTO flat_ownership (flat_id, owner_id, role, held_from) VALUES ($1, $2, 'owner', $3::date)`,
      [flatId, ownerId, input.today],
    );
  }
  const userId = (await tx.query<{ id: string }>(
    `INSERT INTO users (society_id, email, password_hash, owner_id) VALUES ($1, $2, NULL, $3)
     ON CONFLICT (society_id, email) DO UPDATE SET owner_id = EXCLUDED.owner_id, is_active = true RETURNING id`,
    [input.societyId, email, ownerId],
  )).rows[0].id;
  await tx.query(`INSERT INTO user_roles (user_id, role) VALUES ($1, 'resident') ON CONFLICT DO NOTHING`, [userId]);

  const live = await tx.query('SELECT 1 FROM billing_documents WHERE flat_id = $1 AND state <> $2', [flatId, 'cancelled']);
  if (live.rows.length > 0) return { created: false };
  const count = await tx.query<{ n: string }>('SELECT count(*)::text AS n FROM billing_documents WHERE flat_id = $1', [flatId]);
  const proformaNo = `DEMO/PI/${String(Number(count.rows[0].n) + 1).padStart(3, '0')}`;
  const doc = (await tx.query<{ id: string }>(
    `INSERT INTO billing_documents (society_id, proforma_no, flat_id, period, estimated_tax, gross, issued_on, due_on, state, approved_by, approved_on)
     VALUES ($1, $2, $3, $4, 0, $5, $6::date, $7::date, 'released', $8, $6::date) RETURNING id`,
    [input.societyId, proformaNo, flatId, DEMO_PERIOD, DEMO_BILL_PAISE, input.today, DEMO_DUE, input.byUser],
  )).rows[0].id;
  await tx.query(
    `INSERT INTO billing_document_lines (document_id, head, amount, taxable, position) VALUES ($1, 'maintenance', $2, false, 0)`,
    [doc, DEMO_BILL_PAISE],
  );
  return { created: true };
}

export async function switchOffDemoResident(tx: Queryable, societyId: string, today: string): Promise<{ changed: boolean }> {
  const flat = await tx.query<{ id: string }>('SELECT id FROM flats WHERE society_id = $1 AND flat_no = $2', [societyId, DEMO_FLAT_NO]);
  const flatId = flat.rows[0]?.id;
  if (flatId === undefined) return { changed: false };
  const invoiced = await tx.query('SELECT 1 FROM billing_documents WHERE flat_id = $1 AND tax_invoice_no IS NOT NULL', [flatId]);
  if (invoiced.rows.length > 0) {
    throw conflict('DEMO-1 has a tax invoice, so it is in the books. It cannot be switched off from here; ask the developer.');
  }
  await tx.query(
    `UPDATE billing_documents SET state = 'cancelled', cancelled_reason = 'Demo for the payment gateway review, no longer needed.'
      WHERE flat_id = $1 AND state <> 'cancelled'`,
    [flatId],
  );
  await tx.query(
    `UPDATE users SET is_active = false WHERE owner_id IN (SELECT owner_id FROM flat_ownership WHERE flat_id = $1)`,
    [flatId],
  );
  // India's date, as the ownership was started with; never before its start.
  await tx.query(
    `UPDATE flat_ownership SET held_until = GREATEST(held_from, $2::date) WHERE flat_id = $1 AND held_until IS NULL`,
    [flatId, today],
  );
  return { changed: true };
}
