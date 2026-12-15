/**
 * The resident's Pay screen: what they owe, and "I have paid".
 * See residentPay.ts for why paying is by UPI straight to the association
 * until the bank's gateway is connected.
 */

import type { PgPool } from './pg';
import type { Config } from './config';
import { badRequest, route, type RequestContext, type Reply, type RouteDefinition } from './http';
import { v } from './validate';
import { requireFlatAccess, type Principal } from './rbac';
import { audit } from './audit';
import { payState, reportPayment } from './residentPay';
import { createOrder, gatewayFor, handleReturn, orderView, refreshOrder } from './onlinePay';
import { isoDateInIndia } from '../../src/accounting/clock';

const ok = (body: unknown): Reply => ({ status: 200, body });

function who(ctx: RequestContext): Principal {
  if (ctx.principal === null) throw new Error(`route ${ctx.path} read the principal but is not marked authenticated`);
  return ctx.principal;
}

/** The flat asked for, or the signed-in member's own. */
function flatOf(principal: Principal, asked: string | null): string {
  const flatId = asked ?? principal.flatIds[0];
  if (flatId === undefined) throw badRequest('No flat is linked to this account.');
  requireFlatAccess(principal, flatId, 'invoice.read.any');
  return flatId;
}

export function createPayRoutes(deps: { pool: PgPool; config: Config }): RouteDefinition[] {
  const { pool, config } = deps;
  const origin = config.allowedOrigin.replace(/\/$/, '');

  const getPay = route('GET', '/api/pay', async (ctx) => {
    const principal = who(ctx);
    const flatId = flatOf(principal, ctx.query.get('flatId'));
    const state = await payState(pool, { societyId: principal.societyId, flatId, today: isoDateInIndia() });
    return ok({ ...state, gateway: await gatewayFor(pool, state.flatNo) });
  });

  const reportPaid = route('POST', '/api/pay/report', async (ctx) => {
    const principal = who(ctx);
    const input = ctx.body(v.object({
      flatId: v.uuid().optional(),
      amountPaise: v.paise({ min: 100 }),
      reference: v.string({ min: 4, max: 40 }).optional(),
    }));
    const flatId = flatOf(principal, input.flatId ?? null);
    const reference = input.reference === undefined ? null : input.reference.trim().replace(/[^A-Za-z0-9-]/g, '').slice(0, 40) || null;
    const result = await pool.transaction(async (tx) => {
      const done = await reportPayment(tx, {
        societyId: principal.societyId, flatId, userId: principal.userId,
        amountPaise: input.amountPaise, reference, paidOn: isoDateInIndia(),
      });
      await audit(tx, {
        societyId: principal.societyId, actorUser: principal.userId, actorLabel: principal.email,
        action: 'payment.reported', subjectTable: 'flats', subjectId: flatId,
        detail: { ticketNo: done.ticketNo, amountPaise: input.amountPaise, reference }, requestId: ctx.requestId,
      });
      return done;
    });
    return ok({ ...result, state: await payState(pool, { societyId: principal.societyId, flatId, today: isoDateInIndia() }) });
  });

  // --- online through the bank (ICICI), UAT for now --------------------------

  const startOnline = route('POST', '/api/pay/online/order', async (ctx) => {
    const principal = who(ctx);
    const input = ctx.body(v.object({ flatId: v.uuid().optional(), consent: v.boolean(), amountPaise: v.paise({ min: 100 }).optional() }));
    const flatId = flatOf(principal, input.flatId ?? null);
    const order = await createOrder(pool, {
      societyId: principal.societyId, flatId, userId: principal.userId, email: principal.email,
      origin, consent: input.consent, today: isoDateInIndia(),
      ...(input.amountPaise === undefined ? {} : { amountPaise: input.amountPaise }),
    });
    await pool.transaction(tx => audit(tx, {
      societyId: principal.societyId, actorUser: principal.userId, actorLabel: principal.email,
      action: 'payment.online.start', subjectTable: 'payment_orders', subjectId: order.orderId,
      detail: { flatId, amountPaise: input.amountPaise ?? null }, requestId: ctx.requestId,
    }));
    return ok(order);
  });

  /** Where the bank sends the payer back: a form POST (or a GET). Then on to the status screen. */
  const back = async (fields: Record<string, unknown>): Promise<Reply> => {
    const orderId = await handleReturn(pool, fields);
    return { status: 303, headers: { Location: `${origin}/?payStatus=${orderId ?? 'unknown'}` }, body: { orderId } };
  };
  const returnPost = route('POST', '/api/pay/online/return', async (ctx) => {
    const raw = ctx.rawBody;
    return back(raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {});
  }, { authenticated: false, csrfExempt: true });
  const returnGet = route('GET', '/api/pay/online/return', async (ctx) => {
    const fields: Record<string, unknown> = {};
    ctx.query.forEach((value, key) => { fields[key] = value; });
    return back(fields);
  }, { authenticated: false, csrfExempt: true });

  /**
   * Payment Advice (the bank's section 3.1): the bank tells our server directly,
   * as a form or JSON, even if the payer never comes back. Recorded, then the
   * status API decides, exactly as for the return. Any 200 is "delivered".
   */
  const advice = route('POST', '/api/pay/online/advice', async (ctx) => {
    const raw = ctx.rawBody;
    const orderId = await handleReturn(pool, raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {});
    return ok({ received: true, matched: orderId !== null });
  }, { authenticated: false, csrfExempt: true });

  const onlineStatus = route('GET', '/api/pay/online/orders/:id', async (ctx) => {
    const principal = who(ctx);
    let view = await orderView(pool, { societyId: principal.societyId, orderId: ctx.params.id });
    requireFlatAccess(principal, view.flatId, 'invoice.read.any');
    if (view.state === 'pending' || view.state === 'created') {
      await refreshOrder(pool, view.orderId);
      view = await orderView(pool, { societyId: principal.societyId, orderId: ctx.params.id });
    }
    const { flatId: _flat, ...shown } = view;
    return ok(shown);
  });

  return [getPay, reportPaid, startOnline, returnPost, returnGet, advice, onlineStatus];
}
