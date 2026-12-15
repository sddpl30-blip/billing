/**
 * Paying online through the bank: the order, the payer's return, and the
 * bank's own confirmation.
 *
 * The amount is always the flat's dues as the server reads them, never a
 * figure from the browser. The return to our site is trusted only as a
 * prompt: its signature is checked and stored, and then the bank's status
 * API is asked what really happened. One order changes state once.
 *
 * In UAT the gateway is open to the demo flat DEMO-1 alone, and an order
 * never becomes a receipt: test money must not reach the books.
 *
 * Live (ICICI_PG_MODE=live): open to every member's flat except DEMO-1. Once
 * the bank's status API confirms the payment, for the order's amount, it is
 * taken into the books at once as a receipt (method "online"), against the
 * flat's oldest dues, exactly as a receipt entered on the payment screen:
 * the proforma it pays becomes a tax invoice, and the member's portal shows
 * it paid. The bank's word is the check here, so there is no second person:
 * the receipt is posted under the member who paid. One order makes one
 * receipt, however often the bank or the payer comes back.
 */

import { randomBytes } from 'node:crypto';
import type { PgPool, Queryable } from './pg';
import { badRequest, conflict, notFound } from './http';
import { bankSafeEmail, gatewayConfig, hashMatches, initiateSale, outcomeOf, statusCheck, type GatewayConfig, type GatewayOutcome } from './iciciPg';
import { payState } from './residentPay';
import { migrationApplied } from './billing';
import { takePayment } from './takePayment';
import { isoDateInIndia } from '../../src/accounting/clock';

export interface GatewayAvailability {
  readonly available: boolean;
  readonly mode: 'uat' | 'live' | null;
  /** Why it is not offered to this flat, when it is not. */
  readonly reason: string | null;
}

export async function gatewayFor(q: Queryable, flatNo: string): Promise<GatewayAvailability> {
  const config = gatewayConfig();
  if (config === null) return { available: false, mode: null, reason: 'The bank gateway is not configured.' };
  if (!(await migrationApplied(q, '018_payment_orders.sql'))) {
    return { available: false, mode: config.mode, reason: 'Database migration 018 is not applied.' };
  }
  if (config.mode === 'live') {
    if (flatNo === 'DEMO-1') return { available: false, mode: 'live', reason: 'The demo flat cannot pay with real money.' };
    return { available: true, mode: 'live', reason: null };
  }
  if (flatNo !== 'DEMO-1') return { available: false, mode: 'uat', reason: 'In bank testing (UAT) only the demo flat can pay online.' };
  return { available: true, mode: 'uat', reason: null };
}

function orderNo(): string {
  // Letters and digits only, at most 20 (the spec), unique.
  return `MV${Date.now().toString(36).toUpperCase()}${randomBytes(3).toString('hex').toUpperCase()}`;
}

async function event(q: Queryable, orderId: string | null, kind: string, verified: boolean, payload: unknown): Promise<void> {
  await q.query(
    'INSERT INTO payment_gateway_events (order_id, kind, verified, payload) VALUES ($1,$2,$3,$4::jsonb)',
    [orderId, kind, verified, JSON.stringify(payload ?? {})],
  );
}

export async function createOrder(
  pool: PgPool,
  input: {
    societyId: string; flatId: string; userId: string; email: string; origin: string; consent: boolean; today: string;
    /** A part payment; absent, the full dues. Never more than the dues, never under ₹1. */
    amountPaise?: number;
  },
): Promise<{ orderId: string; redirectUrl: string }> {
  if (!input.consent) throw badRequest('Please tick that you agree to the Terms and the Refund Policy.');
  const state = await payState(pool, { societyId: input.societyId, flatId: input.flatId, today: input.today });
  const gateway = await gatewayFor(pool, state.flatNo);
  const config = gatewayConfig() as GatewayConfig;
  if (!gateway.available) throw conflict(gateway.reason ?? 'Online payment is not available.');
  if (state.pending !== null) throw conflict('A payment is already being confirmed. Please do not pay again.');
  if (state.duePaise <= 0) throw badRequest('Nothing is due.');
  const amountPaise = input.amountPaise ?? state.duePaise;
  if (!Number.isInteger(amountPaise) || amountPaise < 100) throw badRequest('The amount must be at least ₹1.');
  if (amountPaise > state.duePaise) throw badRequest(`Online, you can pay up to your dues, ${(state.duePaise / 100).toFixed(2)}.`);
  const open = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM payment_orders WHERE flat_id = $1 AND state = 'pending' AND created_at > now() - interval '30 minutes'`,
    [input.flatId],
  );
  if (Number(open.rows[0]?.n ?? '0') > 0) {
    throw conflict('A payment for this flat is still being confirmed by the bank. Please wait a few minutes and do not pay again.');
  }

  const merchantTxnNo = orderNo();
  const orderId = (await pool.query<{ id: string }>(
    `INSERT INTO payment_orders (society_id, flat_id, merchant_txn_no, amount_paise, mode, consent_at, created_by)
     VALUES ($1,$2,$3,$4,$5, now(), $6) RETURNING id`,
    [input.societyId, input.flatId, merchantTxnNo, amountPaise, config.mode, input.userId],
  )).rows[0].id;

  const email = bankSafeEmail(input.email, state.help.email === null ? null : bankSafeEmail(state.help.email, null));
  if (email === null) throw conflict('No e-mail address the bank will accept. Add a plain e-mail address to the account or the Society profile.');
  const result = await initiateSale(config, {
    merchantTxnNo, amountPaise,
    returnUrl: `${input.origin.replace(/\/$/, '')}/api/pay/online/return`,
    email, name: state.ownerName, note: `Flat ${state.flatNo}`,
  });
  await event(pool, orderId, 'initiate', result.ok, { request: result.request, response: result.response });
  if (!result.ok || result.redirectUrl === null) {
    await pool.query(
      `UPDATE payment_orders SET state = 'failed', response_code = $2, response_text = $3, updated_at = now() WHERE id = $1`,
      [orderId, result.responseCode, result.message ?? 'The bank did not accept the payment request.'],
    );
    // The bank's own code and words, so the cause is visible without a database query.
    const raw = (result.response ?? {}) as Record<string, unknown>;
    const detail = [
      result.responseCode,
      result.message ?? (typeof raw.respDescription === 'string' ? raw.respDescription : null)
        ?? (typeof raw.raw === 'string' ? raw.raw.slice(0, 120) : null)
        ?? (typeof raw.httpStatus === 'number' ? `HTTP ${raw.httpStatus}` : null)
        ?? (Object.keys(raw).length > 0 ? JSON.stringify(raw).slice(0, 160) : null),
    ].filter((x): x is string => x !== null && x !== '').join(' ');
    throw conflict(`The bank did not accept the payment request${detail === '' ? '' : ` (${detail})`}. Please try again later.`);
  }
  await pool.query(`UPDATE payment_orders SET state = 'pending', updated_at = now() WHERE id = $1`, [orderId]);
  return { orderId, redirectUrl: result.redirectUrl };
}

/** Sets an order's outcome once; a later message for a settled order changes nothing. */
async function settle(q: Queryable, orderId: string, outcome: GatewayOutcome, fields: Record<string, unknown>): Promise<void> {
  if (outcome === 'pending') return;
  await q.query(
    `UPDATE payment_orders
        SET state = $2, gateway_txn_id = COALESCE($3, gateway_txn_id), response_code = $4, response_text = $5, updated_at = now()
      WHERE id = $1 AND state IN ('created', 'pending')`,
    [
      orderId, outcome,
      typeof fields.txnID === 'string' ? fields.txnID : null,
      String(fields.txnResponseCode ?? fields.responseCode ?? ''),
      typeof fields.respDescription === 'string' ? fields.respDescription : typeof fields.txnRespDescription === 'string' ? fields.txnRespDescription : null,
    ],
  );
}

/** Asks the bank about an open order and records the answer. */
export async function refreshOrder(pool: PgPool, orderId: string): Promise<void> {
  const config = gatewayConfig();
  if (config === null) return;
  const order = (await pool.query<{ merchant_txn_no: string; state: string; amount_paise: string }>(
    'SELECT merchant_txn_no, state, amount_paise::text FROM payment_orders WHERE id = $1', [orderId],
  )).rows[0];
  if (order === undefined) return;
  // Confirmed before but not booked (the booking failed after the bank said
  // yes): book it now. Booking is once per order, so this is safe to repeat.
  if (order.state === 'success') { await bookSafely(pool, orderId); return; }
  if (order.state !== 'pending' && order.state !== 'created') return;
  const status = await statusCheck(config, order.merchant_txn_no);
  await event(pool, orderId, 'status', status.verified, status.error === null ? status.fields : { error: status.error });
  // The amount the bank reports must be the order's. A mismatch is kept as an
  // exception, never settled as paid.
  const amount = status.fields.amount;
  if (status.outcome === 'success' && amount !== undefined && Math.round(Number(amount) * 100) !== Number(order.amount_paise)) {
    await event(pool, orderId, 'status', false, { mismatch: true, bankAmount: amount, orderPaise: order.amount_paise });
    return;
  }
  await settle(pool, orderId, status.outcome, status.fields);
  if (status.outcome === 'success') await bookSafely(pool, orderId);
}

/** Books a confirmed order; a failure is kept on the order's record for the office, never lost. */
async function bookSafely(pool: PgPool, orderId: string): Promise<void> {
  try {
    await bookOnlineReceipt(pool, orderId);
  } catch (err) {
    await event(pool, orderId, 'status', false, { bookingFailed: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * A confirmed live order, taken into the books once. Locks the order row, so
 * the payer's return and the bank's advice arriving together make one receipt.
 * Quiet for a UAT order, one not confirmed, or one already booked.
 */
export async function bookOnlineReceipt(pool: PgPool, orderId: string): Promise<string | null> {
  return pool.transaction(async (tx) => {
    const order = (await tx.query<{
      society_id: string; flat_id: string; flat_no: string; amount_paise: string; mode: string; state: string;
      payment_id: string | null; merchant_txn_no: string; gateway_txn_id: string | null;
      created_by: string | null; email: string | null;
    }>(
      `SELECT o.society_id, o.flat_id, f.flat_no, o.amount_paise::text, o.mode, o.state, o.payment_id,
              o.merchant_txn_no, o.gateway_txn_id, o.created_by, u.email
         FROM payment_orders o JOIN flats f ON f.id = o.flat_id LEFT JOIN users u ON u.id = o.created_by
        WHERE o.id = $1 FOR UPDATE OF o`,
      [orderId],
    )).rows[0];
    if (order === undefined || order.mode !== 'live' || order.state !== 'success' || order.payment_id !== null) return null;
    const receipt = await takePayment(tx, {
      societyId: order.society_id,
      userId: order.created_by as string,
      email: `${order.email ?? 'member'} (paid online, ICICI)`,
    }, {
      flatId: order.flat_id, flatNo: order.flat_no, amountPaise: Number(order.amount_paise),
      receivedOn: isoDateInIndia(), method: 'online',
      instrumentRef: order.gateway_txn_id ?? order.merchant_txn_no,
    }, `online:${order.merchant_txn_no}`, `online:${orderId}`);
    await tx.query('UPDATE payment_orders SET payment_id = $2, updated_at = now() WHERE id = $1', [orderId, receipt.paymentId]);
    return receipt.paymentId;
  });
}

/** The payer comes back from the bank's page (a form POST). Returns the order to show. */
export async function handleReturn(pool: PgPool, fields: Record<string, unknown>): Promise<string | null> {
  const config = gatewayConfig();
  const merchantTxnNo = typeof fields.merchantTxnNo === 'string' ? fields.merchantTxnNo : null;
  const order = merchantTxnNo === null ? undefined : (await pool.query<{ id: string }>(
    'SELECT id FROM payment_orders WHERE merchant_txn_no = $1', [merchantTxnNo],
  )).rows[0];
  const verified = config !== null && hashMatches(fields, config.key);
  if (order === undefined) {
    await event(pool, null, 'unmatched', verified, fields);
    return null;
  }
  await event(pool, order.id, 'return', verified, fields);
  // Never settled from the browser's trip alone: the bank's status API decides.
  await refreshOrder(pool, order.id);
  // If the status API could not say, a verified failure on the return is enough to say "failed";
  // a claimed success without the status API stays pending.
  if (verified && outcomeOf(fields) === 'failed') {
    const still = (await pool.query<{ state: string }>('SELECT state FROM payment_orders WHERE id = $1', [order.id])).rows[0];
    if (still?.state === 'pending') await settle(pool, order.id, 'failed', fields);
  }
  return order.id;
}

export interface OrderView {
  readonly orderId: string;
  readonly flatNo: string;
  readonly state: 'created' | 'pending' | 'success' | 'failed';
  readonly mode: 'uat' | 'live';
  readonly amountPaise: number;
  readonly merchantTxnNo: string;
  readonly gatewayTxnId: string | null;
  readonly message: string | null;
  readonly createdAt: string;
}

export async function orderView(q: Queryable, input: { societyId: string; orderId: string }): Promise<OrderView & { flatId: string }> {
  const row = (await q.query<{
    id: string; flat_id: string; flat_no: string; state: string; mode: string; amount_paise: string;
    merchant_txn_no: string; gateway_txn_id: string | null; response_text: string | null; created_at: string;
  }>(
    `SELECT o.id, o.flat_id, f.flat_no, o.state, o.mode, o.amount_paise::text, o.merchant_txn_no, o.gateway_txn_id,
            o.response_text, o.created_at::text
       FROM payment_orders o JOIN flats f ON f.id = o.flat_id WHERE o.id = $1 AND o.society_id = $2`,
    [input.orderId, input.societyId],
  )).rows[0];
  if (row === undefined) throw notFound('That payment');
  return {
    orderId: row.id, flatId: row.flat_id, flatNo: row.flat_no, state: row.state as OrderView['state'],
    mode: row.mode as 'uat' | 'live', amountPaise: Number(row.amount_paise), merchantTxnNo: row.merchant_txn_no,
    gatewayTxnId: row.gateway_txn_id, message: row.response_text, createdAt: row.created_at,
  };
}
