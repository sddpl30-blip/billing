/**
 * The resident's Pay screen: what they owe, and "I have paid".
 * See residentPay.ts for why paying is by UPI straight to the association
 * until the bank's gateway is connected.
 */

import type { PgPool } from './pg';
import { badRequest, route, type RequestContext, type Reply, type RouteDefinition } from './http';
import { v } from './validate';
import { requireFlatAccess, type Principal } from './rbac';
import { audit } from './audit';
import { payState, reportPayment } from './residentPay';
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

export function createPayRoutes(deps: { pool: PgPool }): RouteDefinition[] {
  const { pool } = deps;

  const getPay = route('GET', '/api/pay', async (ctx) => {
    const principal = who(ctx);
    const flatId = flatOf(principal, ctx.query.get('flatId'));
    return ok(await payState(pool, { societyId: principal.societyId, flatId, today: isoDateInIndia() }));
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

  return [getPay, reportPaid];
}
