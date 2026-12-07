/**
 * The "This month" screen: where the month's billing stands, step by step,
 * the switch for the automatic monthly cycle, a "Next step" that moves it on
 * in batches, and the bills whose e-mail did not reach the owner.
 */

import { audit } from './audit';
import { badRequest, conflict, type RouteDefinition, type RequestContext, route } from './http';
import { hasPermission, requirePermission, type Permission, type Principal } from './rbac';
import { v } from './validate';
import { isoDateInIndia, canonicalPeriod } from '../../src/accounting/clock';
import { advanceCycle, emailProblems, pendingForPeople, periodOfDate, readAutoCycle } from './monthlyCycle';
import { SETTING_KEYS, gstTreatment, taxIdentityConfirmed, writeSetting } from './settings';
import type { PgPool } from './pg';
import type { Logger } from './logger';
import type { EmailProvider } from './providers/email';

export interface CycleDependencies {
  readonly pool: PgPool;
  readonly email: EmailProvider;
  readonly log: Logger;
}

const ok = (body: unknown) => ({ status: 200, body });

function who(ctx: RequestContext): Principal {
  if (ctx.principal === null) throw new Error(`route ${ctx.path} read the principal but is not marked authenticated`);
  return ctx.principal;
}

const MONTH_ROLES: readonly Permission[] = ['billing.release', 'billing.approve', 'billing.convert', 'settings.manage'];

function needMonth(ctx: RequestContext): Principal {
  const principal = who(ctx);
  if (!MONTH_ROLES.some(p => hasPermission(principal, p))) requirePermission(principal, 'billing.release');
  return principal;
}

export function createCycleRoutes(deps: CycleDependencies): RouteDefinition[] {
  const { pool } = deps;

  const status = route('GET', '/api/cycle/status', async (ctx) => {
    const principal = needMonth(ctx);
    const today = isoDateInIndia();
    const asked = ctx.query.get('period');
    const period = asked === null || asked.trim() === '' ? periodOfDate(today) : canonicalPeriod(asked);
    if (period === null) throw badRequest(`"${asked}" is not a month such as "Nov 2026".`);
    const societyId = principal.societyId;

    const counts = (await pool.query<{ state: string; n: string; due: string | null }>(
      `SELECT d.state, count(*)::text AS n, min(d.due_on)::text AS due
         FROM billing_documents d JOIN flats f ON f.id = d.flat_id
        WHERE d.society_id = $1 AND d.period = $2 AND d.opening_batch_id IS NULL AND f.flat_no <> 'DEMO-1'
        GROUP BY d.state`,
      [societyId, period],
    )).rows;
    const n = (state: string): number => Number(counts.find(c => c.state === state)?.n ?? '0');
    const dueOn = counts.map(c => c.due).filter((d): d is string => d !== null).sort()[0] ?? null;

    const mailed = (await pool.query<{ pi: string; ti: string; ti_unsent: string }>(
      `SELECT
         count(*) FILTER (WHERE EXISTS (SELECT 1 FROM dispatch_attempts x WHERE x.document_id = d.id AND x.delivered))::text AS pi,
         count(*) FILTER (WHERE d.state = 'tax-invoice' AND EXISTS (SELECT 1 FROM audit_log a WHERE a.society_id = d.society_id
              AND a.subject_id = d.id::text AND a.action = 'tax-invoice.email' AND a.detail->>'outcome' IN ('sent', 'in-app')))::text AS ti,
         count(*) FILTER (WHERE d.state = 'tax-invoice' AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.society_id = d.society_id
              AND a.subject_id = d.id::text AND a.action = 'tax-invoice.email' AND a.detail->>'outcome' IN ('sent', 'in-app')))::text AS ti_unsent
         FROM billing_documents d JOIN flats f ON f.id = d.flat_id
        WHERE d.society_id = $1 AND d.period = $2 AND d.opening_batch_id IS NULL AND f.flat_no <> 'DEMO-1'
          AND d.state IN ('released', 'tax-invoice')`,
      [societyId, period],
    )).rows[0];

    const people = (await pool.query<{ maker: string | null; approver: string | null }>(
      `SELECT string_agg(DISTINCT mu.email, ', ') AS maker, string_agg(DISTINCT au.email, ', ') AS approver
         FROM billing_documents d
         LEFT JOIN approvals ap ON ap.subject_table = 'billing_documents' AND ap.subject_id = d.id::text
         LEFT JOIN users mu ON mu.id = ap.requested_by
         LEFT JOIN users au ON au.id = d.approved_by
        WHERE d.society_id = $1 AND d.period = $2 AND d.opening_batch_id IS NULL`,
      [societyId, period],
    )).rows[0];

    const draftIds = (await pool.query<{ id: string }>(
      `SELECT d.id FROM billing_documents d JOIN flats f ON f.id = d.flat_id
        WHERE d.society_id = $1 AND d.period = $2 AND d.state = 'draft' AND d.opening_batch_id IS NULL AND f.flat_no <> 'DEMO-1'
        ORDER BY f.flat_no`,
      [societyId, period],
    )).rows.map(r => r.id);

    const lastRun = (await pool.query<{ at: string; detail: string | null }>(
      `SELECT at::text, detail::text FROM audit_log WHERE society_id = $1 AND action = 'cycle.run' ORDER BY at DESC LIMIT 1`,
      [societyId],
    )).rows[0];
    const lastReminder = (await pool.query<{ at: string; detail: string | null }>(
      `SELECT at::text, detail::text FROM audit_log WHERE society_id = $1 AND action = 'cycle.reminder' ORDER BY at DESC LIMIT 1`,
      [societyId],
    )).rows[0];
    const gst = await gstTreatment(pool, societyId);
    const auto = await readAutoCycle(pool, societyId);
    const problems = await emailProblems(pool, societyId);

    return ok({
      period, today,
      auto: { on: auto.on, startFrom: auto.startFrom, maker: auto.makerEmail, since: auto.since },
      counts: {
        total: counts.filter(c => c.state !== 'cancelled').reduce((s, c) => s + Number(c.n), 0),
        draft: n('draft'), approved: n('approved'), released: n('released'), taxInvoice: n('tax-invoice'), cancelled: n('cancelled'),
        proformaEmailed: Number(mailed?.pi ?? '0'), taxInvoiceEmailed: Number(mailed?.ti ?? '0'), taxInvoiceUnsent: Number(mailed?.ti_unsent ?? '0'),
        problems: problems.filter(p => p.period === period).length,
      },
      dueOn,
      people: { maker: people?.maker ?? null, approver: people?.approver ?? null },
      draftIds,
      checks: { emailDelivers: deps.email.delivers, emailProvider: deps.email.name, taxIdentityConfirmed: await taxIdentityConfirmed(pool, societyId), gstSignedOff: !gst.chargeGst || gst.approved },
      lastRun: lastRun === undefined ? null : { at: lastRun.at, detail: lastRun.detail === null ? null : JSON.parse(lastRun.detail) },
      lastReminder: lastReminder === undefined ? null : { at: lastReminder.at, detail: lastReminder.detail === null ? null : JSON.parse(lastReminder.detail) },
      todo: await pendingForPeople(pool, societyId),
    });
  });

  /** Moves the cycle on now, in a batch that stops well inside the time limit; called again while there is more. */
  const advance = route('POST', '/api/cycle/advance', async (ctx) => {
    const principal = needMonth(ctx);
    const auto = await readAutoCycle(pool, principal.societyId);
    if (!auto.on) throw conflict('The monthly cycle is switched off. Switch it on at the top of this screen first.');
    const result = await advanceCycle(deps, principal.societyId, {
      today: isoDateInIndia(), deadline: Date.now() + 30_000, requestId: ctx.requestId, actorLabel: principal.email,
    });
    return ok(result);
  });

  /** Switches the cycle on or off. Whoever switches it on is the maker of the monthly drafts. */
  const settings = route('PUT', '/api/cycle/settings', async (ctx) => {
    const principal = who(ctx);
    requirePermission(principal, 'settings.manage');
    const input = ctx.body(v.object({ on: v.boolean(), startFrom: v.text({ max: 20 }).optional() }));
    const startFrom = input.startFrom === undefined ? null : canonicalPeriod(input.startFrom);
    if (input.on && startFrom === null) throw badRequest('Choose the first month to bill automatically, such as "Jan 2027".');
    await pool.transaction(async (tx) => {
      await writeSetting(tx, {
        societyId: principal.societyId, key: SETTING_KEYS.AUTO_CYCLE,
        value: { on: input.on, startFrom }, requestedBy: principal.userId,
        note: input.on ? `Switched on by ${principal.email}, from ${startFrom}` : `Switched off by ${principal.email}`,
      });
      await audit(tx, {
        societyId: principal.societyId, actorUser: principal.userId, actorLabel: principal.email,
        action: 'settings.manage', subjectTable: 'society_settings', subjectId: SETTING_KEYS.AUTO_CYCLE,
        detail: { on: input.on, startFrom }, requestId: ctx.requestId,
      });
    });
    return ok({ on: input.on, startFrom, maker: principal.email });
  });

  /** Bills whose last e-mail did not reach the owner, with the reason. */
  const problems = route('GET', '/api/cycle/email-problems', async (ctx) => {
    const principal = needMonth(ctx);
    return ok({ problems: await emailProblems(pool, principal.societyId) });
  });

  return [status, advance, settings, problems];
}
