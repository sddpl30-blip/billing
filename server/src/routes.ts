/**
 * The API.
 *
 * Every route states the permission it needs and reads the flats the caller
 * may see from the principal, not from the request. A resident asking for
 * another flat's invoice is refused here, on the server, whatever the front
 * end sent.
 *
 * Money-moving routes take an Idempotency-Key header and that key reaches the
 * database as a unique constraint, so a retried request is a no-op rather than
 * a second payment.
 *
 * Nothing in this file claims an external effect. Releasing an invoice records
 * a dispatch attempt with `delivered` set by the provider's answer; with no
 * provider configured that is false, and the response says so.
 */

import type { PgPool, Queryable } from './pg';
import type { Config } from './config';
import type { Logger } from './logger';
import type { AuthService } from './auth';
import type { EmailProvider } from './providers/email';
import type { BankApiProvider } from './providers/bank';
import { StatementFormatError, parseStatement } from './providers/bank';
import { EXPECTED_SCHEMA_VERSION, MINIMUM_SCHEMA_VERSION } from './schemaVersion';
import { badRequest, conflict, notFound, route, type RequestContext, type Reply, type RouteDefinition } from './http';
import { v } from './validate';
import {
  clearCookie, csrfCookie, sessionCookie, sha256, SESSION_COOKIE,
} from './security';
import {
  ForbiddenError, hasPermission, permissionsOf, readableFlats, requireFlatAccess, requirePermission,
  type Permission, type Principal,
} from './rbac';
import { audit, readAudit } from './audit';
import {
  A, accountBalance, bookVendorBill, convertToTaxInvoice, financialYearStart, outstandingDocuments,
  payVendor, recordReceipt, remitTds, reverseEntry, tdsQuarter,
} from './posting';
import { formatRupees, percentOf } from '../../src/accounting/money';
import { ownerMailSql, recipientsOf } from './contactEmails';
import { emailTaxInvoice, topNoteText } from './taxInvoiceMail';
import { issueForPeriod, issueTaxInvoice } from './taxInvoiceIssue';
import { reissueCandidates, reissueMapping, reissueOne, reissueSample } from './reissue';
import { payLink } from './residentPay';
import { DEFAULT_QUICK_MESSAGES, composeHtml, composeText, dottedDate, finalNote } from './emailCompose';
import { alignDueDatesOnRelease, listDocuments, migrationApplied, periodBounds, runBilling } from './billing';
import { cancellationCreditNote, generateDocument } from './documents';
import { allocateNumber, lockFlatBalance } from './series';
import { namedInvoice } from './settleNamed';
import { settleAdvanceFor } from './advances';
import { canonicalPeriod, isoDateInIndia } from '../../src/accounting/clock';
import {
  ageing, balanceSheet, collectionSummary, gstSummary, incomeAndExpenditure, memberStatement,
  tdsSummary, trialBalance,
} from './reports';
import { ROUND_OFF_METHODS } from '../../src/accounting/roundOff';
import { CAM_UPLOAD_MAX_BYTES, checkArrears, checkCamUpload } from './camUpload';
import { SETTING_KEYS, conversionMode, gstTreatment, invoicePrefix, quickMessages, readSettings, taxIdentityConfirmed, writeSetting } from './settings';
import { BULK_PAYMENTS_MAX_BYTES, checkBulkPayments } from './bulkPayments';
import { monthSummaryLines, periodReportRows, receiptRequestRows, sendPeriodReport, sendRunReport } from './runReport';

export interface RouteDependencies {
  readonly pool: PgPool;
  readonly config: Config;
  readonly log: Logger;
  readonly auth: AuthService;
  readonly email: EmailProvider;
  readonly bankApi: BankApiProvider;
}

const ok = (body: unknown): Reply => ({ status: 200, body });
const created = (body: unknown): Reply => ({ status: 201, body });

/** The principal on an authenticated route. */
function who(ctx: RequestContext): Principal {
  if (ctx.principal === null) {
    // Unreachable through the router, which refuses an unauthenticated request
    // to a route marked authenticated. Thrown rather than asserted so a future
    // route that forgets the flag fails loudly instead of running as nobody.
    throw new Error(`route ${ctx.path} read the principal but is not marked authenticated`);
  }
  return ctx.principal;
}

function need(ctx: RequestContext, permission: Permission): Principal {
  const principal = who(ctx);
  requirePermission(principal, permission);
  return principal;
}

/**
 * The caller's idempotency key.
 *
 * Required, not optional, on anything that moves money. A client that does not
 * send one cannot be given at-most-once semantics, and silently generating one
 * server-side would defeat the purpose: the retry would get a fresh key and
 * take the money twice.
 */
function idempotencyKey(ctx: RequestContext): string {
  const header = ctx.headers['idempotency-key'];
  const value = Array.isArray(header) ? header[0] : header;
  if (value === undefined || value.trim().length < 8) {
    throw badRequest(
      'This request needs an Idempotency-Key header of at least 8 characters. It is what ' +
      'makes a retry safe: the same key cannot take the money twice.',
    );
  }
  if (value.length > 200) throw badRequest('The Idempotency-Key header is too long.');
  return value.trim();
}

const today = (): string => isoDateInIndia(); // India's date, not UTC's: see clock.ts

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
  principal: Principal,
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

async function takePayment(
  tx: Queryable,
  principal: Principal,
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

/** `asAt` from the query string, defaulting to today. */
function asAtOf(ctx: RequestContext): string {
  const raw = ctx.query.get('asAt');
  if (raw === null) return today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw badRequest('asAt must be a date as YYYY-MM-DD.');
  return raw;
}

function dateRange(ctx: RequestContext): { from: string; to: string } {
  const to = ctx.query.get('to') ?? today();
  const from = ctx.query.get('from') ?? `${financialYearStart(to)}-04-01`; // the FY `to` is in
  for (const [name, value] of [['from', from], ['to', to]] as const) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw badRequest(`${name} must be a date as YYYY-MM-DD.`);
  }
  if (from > to) throw badRequest('from is after to.');
  return { from, to };
}

export function createRoutes(deps: RouteDependencies): RouteDefinition[] {
  const { pool, config, auth } = deps;

  const cookieOptions = { secure: config.secureCookies, maxAgeSeconds: config.sessionTtlMinutes * 60 };

  // --- health and readiness ------------------------------------------------

  const health = route('GET', '/api/health', async () => {
    // Reports what it can prove. A database it cannot reach makes this
    // degraded, with the reason, rather than 200 with a cheerful body.
    // The driver's message goes to the log, not the body: this route needs no
    // sign-in, and a connection error can name the database host and user.
    let database: { reachable: boolean; detail?: string };
    try {
      const r = await pool.query<{ one: string }>('SELECT 1::text AS one');
      database = { reachable: r.rows[0]?.one === '1' };
    } catch (err) {
      deps.log.error('health check could not reach the database', {
        error: err instanceof Error ? err.message : 'unknown',
      });
      database = { reachable: false, detail: 'The database could not be reached.' };
    }

    const migrations = database.reachable
      ? (await pool.query<{ version: string }>(
          'SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1',
        )).rows[0]?.version ?? null
      : null;

    // Whether the connection to the database is encrypted, and nothing else
    // about it. The host, the user and the cipher are behind a permission:
    // this endpoint is unauthenticated, and an unauthenticated endpoint should
    // not name the database server.
    const security = pool.connectionSecurity;

    // A database below the minimum is degraded: the books cannot be opened
    // on it. One between the minimum and the newest is ok, with the pending
    // migration named: only the features that need it are off, and each says
    // so. Versions sort by their numeric prefix.
    const schemaBehind = database.reachable && (migrations === null || migrations < MINIMUM_SCHEMA_VERSION);
    const schemaPending = database.reachable && !schemaBehind && migrations !== null
      && migrations < EXPECTED_SCHEMA_VERSION;
    const healthy = database.reachable && !schemaBehind;

    return {
      status: healthy ? 200 : 503,
      body: {
        status: healthy ? 'ok' : 'degraded',
        mode: config.mode,
        database: {
          ...database,
          ...(security === null ? {} : { encrypted: security.encrypted }),
        },
        schemaVersion: migrations,
        expectedSchemaVersion: EXPECTED_SCHEMA_VERSION,
        // Which build is answering, so "is it deployed?" has an answer: the
        // short commit Vercel built from (absent off Vercel).
        build: { commit: (process.env.VERCEL_GIT_COMMIT_SHA ?? '').slice(0, 7) || null },
        ...(schemaBehind
          ? {
              message:
                `The database schema is at ${migrations ?? 'nothing'} and this version of the app ` +
                `needs ${EXPECTED_SCHEMA_VERSION}. Apply the missing migrations ` +
                '(npm run db:migrate:node, or docs/neon/ for the SQL Editor) and reload.',
            }
          : schemaPending
            ? {
                schemaPending: true,
                message:
                  `The database schema is at ${migrations} and the newest is ${EXPECTED_SCHEMA_VERSION}. ` +
                  'The books open normally; only the features that need the newer migrations are off ' +
                  'until they are applied (npm run db:migrate:node, or docs/neon/ for the SQL Editor).',
              }
            : {}),
        // Named for what they do, so nothing reads as connected when it is not.
        providers: {
          otp: config.otpProvider,
          email: deps.email.name,
          emailDelivers: deps.email.delivers,
          bankApi: deps.bankApi.name,
          google: config.google !== null,
        },
        pool: pool.stats,
        // A setting that is present but unused, said here so it is noticed
        // without reading the deployment log.
        ...(config.opsTokenProblem === null ? {} : { warnings: [config.opsTokenProblem] }),
      },
    };
  }, { authenticated: false });

  /**
   * The database connection, in detail, for whoever runs the deployment.
   *
   * Behind `report.read` because it names the host and the user. It carries no
   * password and no connection string — `describeConnection` reports whether a
   * password is configured, never what it is.
   */
  const databaseReport = route('GET', '/api/system/database', async (ctx) => {
    need(ctx, 'report.read');

    const server = await pool.query<{
      version: string; database: string; user: string; now: string;
    }>(
      `SELECT version() AS version, current_database() AS database,
              current_user AS user, now()::text AS now`,
    );
    const migrations = await pool.query<{ version: string; applied_at: string }>(
      'SELECT version, applied_at::text FROM schema_migrations ORDER BY version',
    );
    const security = pool.connectionSecurity;

    return ok({
      connection: pool.describe,
      // From the connection itself, not from the configuration.
      encrypted: security?.encrypted ?? null,
      cipher: security?.cipher ?? null,
      authMechanism: security?.authMechanism ?? null,
      server: {
        version: server.rows[0]?.version ?? null,
        database: server.rows[0]?.database ?? null,
        user: server.rows[0]?.user ?? null,
        time: server.rows[0]?.now ?? null,
      },
      migrations: migrations.rows.map(r => ({ version: r.version, appliedAt: r.applied_at })),
      pool: pool.stats,
    });
  });

  // --- authentication ------------------------------------------------------

  const requestCode = route('POST', '/api/auth/request-code', async (ctx) => {
    const input = ctx.body(v.object({ email: v.email() }));
    const result = await auth.startSignIn({ email: input.email, ip: ctx.ip });
    return ok(result);
  }, { authenticated: false, csrfExempt: true });

  const verifyCode = route('POST', '/api/auth/verify-code', async (ctx) => {
    const input = ctx.body(v.object({
      email: v.email(),
      code: v.string({ min: 6, max: 10, pattern: /^[0-9]+$/, patternName: 'digits' }),
    }));
    const userAgent = ctx.headers['user-agent'];
    const result = await auth.completeSignIn({
      email: input.email,
      code: input.code,
      ip: ctx.ip,
      ...(typeof userAgent === 'string' ? { userAgent } : {}),
    });
    return signedIn(result);
  }, { authenticated: false, csrfExempt: true });

  const passwordSignIn = route('POST', '/api/auth/password', async (ctx) => {
    const input = ctx.body(v.object({
      email: v.email(),
      password: v.string({ min: 8, max: 200 }),
    }));
    const userAgent = ctx.headers['user-agent'];
    const result = await auth.signInWithPassword({
      email: input.email,
      password: input.password,
      ip: ctx.ip,
      ...(typeof userAgent === 'string' ? { userAgent } : {}),
    });
    return signedIn(result);
  }, { authenticated: false, csrfExempt: true });

  function signedIn(result: {
    principal: Principal; sessionToken: string; csrfToken: string; expiresAt: string;
  }): Reply {
    return {
      status: 200,
      headers: {
        'Set-Cookie': [
          sessionCookie(result.sessionToken, cookieOptions),
          csrfCookie(result.csrfToken, cookieOptions),
        ],
      },
      body: {
        // The token itself is never in the body: it is in an HttpOnly cookie,
        // so a script that reads the response cannot read the session.
        user: {
          email: result.principal.email,
          roles: result.principal.roles,
          permissions: permissionsOf(result.principal),
          flatIds: result.principal.flatIds,
        },
        csrfToken: result.csrfToken,
        expiresAt: result.expiresAt,
      },
    };
  }

  const signOut = route('POST', '/api/auth/sign-out', async (ctx) => {
    await auth.signOut(ctx.cookies[SESSION_COOKIE]);
    return {
      status: 200,
      headers: {
        'Set-Cookie': [
          clearCookie(SESSION_COOKIE, config.secureCookies),
          clearCookie('sb_csrf', config.secureCookies),
        ],
      },
      body: { signedOut: true },
    };
  });

  const changePassword = route('POST', '/api/auth/password/change', async (ctx) => {
    const principal = who(ctx);
    const input = ctx.body(v.object({
      currentPassword: v.string({ min: 1, max: 200 }),
      newPassword: v.string({ min: 12, max: 200 }),
    }));
    const result = await auth.changeOwnPassword({
      userId: principal.userId,
      sessionToken: ctx.cookies[SESSION_COOKIE],
      currentPassword: input.currentPassword,
      newPassword: input.newPassword,
      ip: ctx.ip,
    });
    await audit(pool, {
      societyId: principal.societyId,
      actorUser: principal.userId,
      actorLabel: principal.email,
      action: 'user.password.change',
      subjectTable: 'users',
      subjectId: principal.userId,
      detail: { sessionsRevoked: result.sessionsRevoked },
      requestId: ctx.requestId,
    });
    return ok({ changed: true, otherSessionsEnded: result.sessionsRevoked });
  });

  const me = route('GET', '/api/auth/me', async (ctx) => {
    const principal = who(ctx);
    const flats = await pool.query<{ id: string; flat_no: string }>(
      principal.flatIds.length === 0
        ? 'SELECT id, flat_no FROM flats WHERE false'
        : `SELECT id, flat_no FROM flats WHERE id IN (${
            principal.flatIds.map((_, i) => `$${i + 1}`).join(',')
          }) ORDER BY flat_no`,
      [...principal.flatIds],
    );
    return ok({
      email: principal.email,
      societyId: principal.societyId,
      roles: principal.roles,
      permissions: permissionsOf(principal),
      flats: flats.rows.map(f => ({ id: f.id, flatNo: f.flat_no })),
    });
  });

  // --- reference data ------------------------------------------------------

  const listFlats = route('GET', '/api/flats', async (ctx) => {
    const principal = who(ctx);
    const visible = readableFlats(principal, 'invoice.read.any');
    const params: string[] = [principal.societyId];
    let filter = '';
    if (visible !== null) {
      if (visible.length === 0) return ok({ flats: [] });
      filter = ` AND f.id IN (${visible.map(id => {
        params.push(id);
        return `$${params.length}`;
      }).join(',')})`;
    }
    const result = await pool.query<{
      id: string; flat_no: string; wing: string | null; floor: string | null;
      billing_area_sqft: string | null; area_basis: string | null; non_occupied: string;
      owner: string | null; owner_emails: string | null; owner_phone: string | null; owner_gstin: string | null;
    }>(
      `SELECT f.id, f.flat_no, f.wing, f.floor::text, f.billing_area_sqft::text,
              f.area_basis, f.non_occupied::text,
              (SELECT o.full_name FROM flat_ownership fo
                 JOIN owners o ON o.id = fo.owner_id
                WHERE fo.flat_id = f.id AND fo.role = 'owner' AND fo.held_until IS NULL
                LIMIT 1) AS owner,
              (SELECT ${await ownerMailSql(pool)} FROM flat_ownership fo
                 JOIN owners o ON o.id = fo.owner_id
                WHERE fo.flat_id = f.id AND fo.role = 'owner' AND fo.held_until IS NULL
                LIMIT 1) AS owner_emails,
              (SELECT o.phone FROM flat_ownership fo
                 JOIN owners o ON o.id = fo.owner_id
                WHERE fo.flat_id = f.id AND fo.role = 'owner' AND fo.held_until IS NULL
                LIMIT 1) AS owner_phone,
              ${(await migrationApplied(pool, '016_owner_gstin.sql')) ? `(SELECT o.gstin FROM flat_ownership fo
                 JOIN owners o ON o.id = fo.owner_id
                WHERE fo.flat_id = f.id AND fo.role = 'owner' AND fo.held_until IS NULL
                LIMIT 1)` : 'NULL::text'} AS owner_gstin
         FROM flats f
        WHERE f.society_id = $1${filter}
        ORDER BY f.flat_no`,
      params,
    );
    return ok({
      flats: result.rows.map(r => ({
        id: r.id,
        flatNo: r.flat_no,
        wing: r.wing,
        floor: r.floor === null ? null : Number(r.floor),
        billingAreaSqFt: r.billing_area_sqft === null ? null : Number(r.billing_area_sqft),
        areaBasis: r.area_basis,
        nonOccupied: r.non_occupied === 't' || r.non_occupied === 'true',
        owner: r.owner,
        // Only the people who manage members see how to reach an owner.
        ...(hasPermission(principal, 'member.manage') ? { ownerEmails: r.owner_emails, ownerPhone: r.owner_phone, ownerGstin: r.owner_gstin } : {}),
        // Said plainly, because a flat in this state cannot be billed and the
        // screen should show why rather than an empty row.
        billable: r.billing_area_sqft !== null && r.area_basis !== null,
      })),
    });
  });

  // --- settings and rates --------------------------------------------------

  const getSettings = route('GET', '/api/settings', async (ctx) => {
    const principal = need(ctx, 'report.read');
    const rows = await readSettings(pool, principal.societyId);
    return ok({
      settings: rows.map(r => ({
        key: r.key,
        value: r.value,
        // Shown, not hidden: an unapproved treatment is the reason billing
        // will refuse, and the screen needs to be able to say so.
        approved: r.approvedBy !== null,
        approvedOn: r.approvedOn,
        note: r.note,
        updatedAt: r.updatedAt,
      })),
    });
  });

  const putSetting = route('PUT', '/api/settings/:key', async (ctx) => {
    const principal = need(ctx, 'settings.manage');
    const input = ctx.body(v.object({
      value: v.json(),
      note: v.text({ max: 500 }).optional(),
    }));

    let value: unknown = input.value;
    if (ctx.params.key === SETTING_KEYS.ROUND_OFF) {
      const r = value as { method?: unknown; from?: unknown } | null;
      if (r === null || typeof r !== 'object' || !ROUND_OFF_METHODS.some(m => m === r.method)
        || typeof r.from !== 'string' || canonicalPeriod(r.from) === null) {
        throw badRequest('Round off needs a method (ceiling, nearest, nearest-half or none) and a first month such as "Nov 2026".');
      }
      value = { method: r.method, from: canonicalPeriod(r.from) };
    }
    if (ctx.params.key === SETTING_KEYS.REPORT_TO) {
      const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,;]+/) : null;
      const cleaned = (list ?? []).map(x => (typeof x === 'string' ? x.trim() : '')).filter(x => x !== '');
      if (list === null || cleaned.length > 10 || cleaned.some(x => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x))) {
        throw badRequest('Report e-mails: up to 10 addresses, separated by commas.');
      }
      value = [...new Set(cleaned.map(x => x.toLowerCase()))];
    }
    if (ctx.params.key === SETTING_KEYS.DUE_DATE_CONVERSION && typeof value !== 'boolean') {
      throw badRequest('Tax invoice on the due date is on (true) or off (false).');
    }
    await pool.transaction(async (tx) => {
      // Written without an approval. Approving is a separate call by a
      // different person, which is what keeps "the committee agreed 5%" and
      // "someone typed 5%" apart. Changing a value also drops any earlier
      // sign-off, in writeSetting.
      await writeSetting(tx, {
        societyId: principal.societyId,
        key: ctx.params.key,
        value: value,
        note: input.note ?? null,
        requestedBy: principal.userId,
      });
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'settings.manage',
        subjectTable: 'society_settings',
        subjectId: ctx.params.key,
        detail: { value: value },
        requestId: ctx.requestId,
      });
    });
    return ok({ key: ctx.params.key, value: value, approved: false });
  });

  const approveSetting = route('POST', '/api/settings/:key/approve', async (ctx) => {
    const principal = need(ctx, 'rate.approve');
    const input = ctx.body(v.object({
      on: v.isoDate(),
      note: v.text({ max: 500 }).optional(),
    }));

    const result = await pool.transaction(async (tx) => {
      const existing = await tx.query<{ value: string; approved_by: string | null; requested_by: string | null }>(
        `SELECT value::text, approved_by, requested_by FROM society_settings
          WHERE society_id = $1 AND key = $2`,
        [principal.societyId, ctx.params.key],
      );
      const row = existing.rows[0];
      if (row === undefined) throw notFound(`Setting ${ctx.params.key}`);
      if (row.approved_by === principal.userId) {
        throw conflict('That setting is already approved by this account.');
      }
      if (row.requested_by === principal.userId) {
        // Maker-checker: the person who typed the value cannot also be the
        // person who says the committee agreed to it.
        throw conflict('A setting has to be approved by someone other than the person who set it.');
      }
      await tx.query(
        `UPDATE society_settings SET approved_by = $1, approved_on = $2, note = COALESCE($3, note)
          WHERE society_id = $4 AND key = $5`,
        [principal.userId, input.on, input.note ?? null, principal.societyId, ctx.params.key],
      );
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'settings.approve',
        subjectTable: 'society_settings',
        subjectId: ctx.params.key,
        detail: { value: JSON.parse(row.value), on: input.on },
        requestId: ctx.requestId,
      });
      return { key: ctx.params.key, approved: true, approvedOn: input.on };
    });
    return ok(result);
  });

  const listRates = route('GET', '/api/rates', async (ctx) => {
    const principal = need(ctx, 'report.read');
    const result = await pool.query<{
      id: string; rate_paise_per_sqft: string; area_basis: string; effective_from: string;
      authority: string; approved_by: string | null; approved_on: string | null;
    }>(
      `SELECT id, rate_paise_per_sqft::text, area_basis, effective_from::text, authority,
              approved_by, approved_on::text
         FROM maintenance_rates WHERE society_id = $1 ORDER BY effective_from DESC`,
      [principal.societyId],
    );
    return ok({
      rates: result.rows.map(r => ({
        id: r.id,
        paisePerSqFt: Number(r.rate_paise_per_sqft),
        ratePerSqFt: Number(r.rate_paise_per_sqft) / 100,
        basis: r.area_basis,
        effectiveFrom: r.effective_from,
        authority: r.authority,
        approved: r.approved_by !== null,
        approvedOn: r.approved_on,
      })),
    });
  });

  const addRate = route('POST', '/api/rates', async (ctx) => {
    const principal = need(ctx, 'settings.manage');
    const input = ctx.body(v.object({
      paisePerSqFt: v.paise({ min: 1 }),
      basis: v.enumOf(['carpet', 'built-up', 'super-built-up'] as const),
      effectiveFrom: v.isoDate(),
      authority: v.text({ max: 300 }),
    }));

    const result = await pool.transaction(async (tx) => {
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO maintenance_rates
           (society_id, rate_paise_per_sqft, area_basis, effective_from, authority, requested_by)
         VALUES ($1,$2,$3,$4,$5,$6)
         RETURNING id`,
        [principal.societyId, input.paisePerSqFt, input.basis, input.effectiveFrom, input.authority,
         principal.userId],
      );
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'rate.add',
        subjectTable: 'maintenance_rates',
        subjectId: inserted.rows[0].id,
        detail: { ...input },
        requestId: ctx.requestId,
      });
      return inserted.rows[0].id;
    });

    return created({
      id: result,
      approved: false,
      // Said at the point of creation, because this is the step people forget
      // and the billing run's refusal is otherwise puzzling.
      note: 'Recorded but not approved. A billing run refuses to use an unapproved rate.',
    });
  });

  const approveRate = route('POST', '/api/rates/:id/approve', async (ctx) => {
    const principal = need(ctx, 'rate.approve');
    const input = ctx.body(v.object({ on: v.isoDate() }));

    await pool.transaction(async (tx) => {
      const found = await tx.query<{ effective_from: string; approved_by: string | null; requested_by: string | null }>(
        `SELECT effective_from::text, approved_by, requested_by FROM maintenance_rates
          WHERE id = $1 AND society_id = $2`,
        [ctx.params.id, principal.societyId],
      );
      const rate = found.rows[0];
      if (rate === undefined) throw notFound('That rate');
      if (rate.approved_by !== null) throw conflict('That rate is already approved.');
      if (rate.requested_by === principal.userId) {
        throw conflict('A rate has to be approved by someone other than the person who entered it.');
      }

      await tx.query(
        'UPDATE maintenance_rates SET approved_by = $1, approved_on = $2 WHERE id = $3',
        [principal.userId, input.on, ctx.params.id],
      );
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'rate.approve',
        subjectTable: 'maintenance_rates',
        subjectId: ctx.params.id,
        detail: { effectiveFrom: rate.effective_from, on: input.on },
        requestId: ctx.requestId,
      });
    });

    return ok({ id: ctx.params.id, approved: true });
  });

  // --- billing -------------------------------------------------------------

  /**
   * Bills from a sheet (flat, month, amount or area). confirm:false checks
   * every line and changes nothing; confirm:true, only when every line is
   * clean, raises each month's bills as drafts in one transaction, the
   * uploader being the maker and the treasurer the approver.
   */
  const camUpload = route('POST', '/api/billing/cam-upload', async (ctx) => {
    const principal = need(ctx, 'billing.run');
    const input = ctx.body(v.object({
      csv: v.string({ min: 1, max: CAM_UPLOAD_MAX_BYTES }),
      confirm: v.boolean(),
      issuedOn: v.isoDate().optional(),
    }));
    const issuedOn = input.issuedOn ?? today();
    const outcome = await pool.transaction(async (tx) => {
      const lines = await checkCamUpload(tx, { societyId: principal.societyId, csv: input.csv });
      const problems = lines.filter(l => l.problems.length > 0).length;
      if (!input.confirm || problems > 0) return { lines, problems, runs: null };
      const byPeriod = new Map<string, Map<string, { maintenancePaise?: number; areaSqft?: number }>>();
      for (const l of lines) {
        const period = l.period as string;
        const overrides = byPeriod.get(period) ?? new Map();
        overrides.set(l.flatId as string, l.source === 'sqft' ? { areaSqft: l.areaSqft as number } : { maintenancePaise: l.maintenancePaise as number });
        byPeriod.set(period, overrides);
      }
      const runs = [];
      for (const [period, overrides] of byPeriod) {
        const run = await runBilling(tx, {
          societyId: principal.societyId, period, issuedOn, requestedBy: principal.userId,
          flatIds: [...overrides.keys()], overrides,
        });
        runs.push({ period, issued: run.issued.length, skipped: run.skipped, grossPaise: run.totals.gross });
        await audit(tx, {
          societyId: principal.societyId, actorUser: principal.userId, actorLabel: principal.email,
          action: 'billing.run', subjectTable: 'billing_documents', subjectId: period,
          detail: { source: 'sheet', issued: run.issued.length, skipped: run.skipped.length, grossPaise: run.totals.gross },
          requestId: ctx.requestId,
        });
      }
      return { lines, problems, runs };
    });
    if (input.confirm && outcome.runs === null) {
      throw conflict(`${outcome.problems} of ${outcome.lines.length} lines have problems, so no bill was raised. Fix them in the sheet and check it again.`);
    }
    const total = outcome.lines.reduce((s, l) => s + (l.totalPaise ?? 0), 0);
    return ok({
      checked: outcome.lines.length, problems: outcome.problems, totalPaise: total, lines: outcome.lines, runs: outcome.runs,
      note: outcome.runs !== null
        ? `${outcome.runs.reduce((s, r) => s + r.issued, 0)} draft bills raised (${outcome.runs.map(r => `${r.period}: ${r.issued}`).join(', ')}). The treasurer approves them in Billing; nothing is e-mailed or posted until then.`
        : outcome.problems === 0
          ? `All ${outcome.lines.length} lines are ready. Nothing has been raised yet.`
          : `${outcome.problems} line${outcome.problems === 1 ? ' has' : 's have'} a problem. Nothing has been raised.`,
    });
  });

  /** A sheet of dues set against the books as at a date. Reads only. */
  /** Sends the committee's report e-mail now: a month's PIs, its tax invoices, or the month-end summary. */
  const emailReportNow = route('POST', '/api/reports/email-now', async (ctx) => {
    const principal = need(ctx, 'report.read');
    const input = ctx.body(v.object({
      period: v.string({ min: 6, max: 20 }),
      kind: v.enumOf(['proforma', 'tax-invoice', 'month-end'] as const),
    }));
    const period = canonicalPeriod(input.period);
    if (period === null) throw badRequest('Give the month as, for example, "Nov 2026".');
    if (!deps.email.delivers) throw conflict(`No email provider is configured (${deps.email.name}), so no report can be sent.`);
    const reportDeps = { pool, email: deps.email, log: deps.log };
    if (input.kind === 'month-end') {
      const { startsOn, endsOn } = periodBounds(period);
      const rows = await periodReportRows(pool, principal.societyId, period, 'proforma');
      const r = await sendRunReport(reportDeps, principal.societyId, {
        title: `Month summary, ${period} (asked for by ${principal.email})`,
        summary: await monthSummaryLines(pool, principal.societyId, { period, firstDay: startsOn, lastDay: endsOn }),
        rows: rows.rows, leftOut: rows.leftOut, fileName: `month-${period.replace(/\s+/g, '-')}.csv`, actorLabel: principal.email,
      });
      return ok({ sentTo: r.sentTo, failed: r.failed });
    }
    const r = await sendPeriodReport(reportDeps, principal.societyId, period, input.kind, `report asked for by ${principal.email}`, principal.email);
    return ok({ sentTo: r.sentTo, failed: r.failed });
  });

  const arrearsCheck = route('POST', '/api/reports/arrears-check', async (ctx) => {
    const principal = need(ctx, 'report.read');
    const input = ctx.body(v.object({ csv: v.string({ min: 1, max: CAM_UPLOAD_MAX_BYTES }), asAt: v.isoDate() }));
    const result = await checkArrears(pool, { societyId: principal.societyId, csv: input.csv, asAt: input.asAt });
    const differ = result.lines.filter(l => l.differencePaise !== null && l.differencePaise !== 0).length;
    return ok({
      asAt: input.asAt, ...result, differ,
      note: `${result.lines.length} flats checked against the books as at ${input.asAt}: ${differ} differ` +
        `${result.missing.length > 0 ? `; ${result.missing.length} flats owe in the books but are not on the sheet` : ''}.`,
    });
  });

  const billingRun = route('POST', '/api/billing/run', async (ctx) => {
    const principal = need(ctx, 'billing.run');
    const input = ctx.body(v.object({
      period: v.period(),
      issuedOn: v.isoDate(),
      flatIds: v.array(v.uuid(), { max: 2000 }).optional(),
    }));

    const result = await pool.transaction(async (tx) => {
      const run = await runBilling(tx, {
        societyId: principal.societyId,
        period: input.period,
        issuedOn: input.issuedOn,
        requestedBy: principal.userId,
        ...(input.flatIds !== undefined ? { flatIds: input.flatIds } : {}),
      });
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'billing.run',
        subjectTable: 'billing_documents',
        subjectId: input.period,
        detail: {
          issued: run.issued.length,
          skipped: run.skipped.length,
          grossPaise: run.totals.gross,
        },
        requestId: ctx.requestId,
      });
      return run;
    });

    return created({
      ...result,
      // Said rather than implied: a proforma has no accounting effect, and the
      // committee should not read this response as "the month is billed".
      posted: false,
      note:
        'Proformas issued. Nothing has been posted to the ledger and no invoice has been ' +
        'sent: a proforma becomes a tax invoice on payment or on its due date.',
    });
  });

  const listBillingDocuments = route('GET', '/api/billing/documents', async (ctx) => {
    const principal = who(ctx);
    const visible = readableFlats(principal, 'invoice.read.any');
    if (visible === null) requirePermission(principal, 'invoice.read.any');
    else requirePermission(principal, 'invoice.read.own');

    const period = ctx.query.get('period');
    const state = ctx.query.get('state');
    const documents = await listDocuments(pool, {
      societyId: principal.societyId,
      asAt: asAtOf(ctx),
      flatIds: visible,
      ...(period !== null ? { period } : {}),
      ...(state !== null ? { state } : {}),
    });
    return ok({ documents });
  });

  const approveDocument = route('POST', '/api/billing/documents/:id/approve', async (ctx) => {
    const principal = need(ctx, 'billing.approve');
    const input = ctx.body(v.object({ on: v.isoDate() }));

    const result = await pool.transaction(async (tx) => {
      const found = await tx.query<{
        state: string; proforma_no: string; issued_on: string; approved_by: string | null;
      }>(
        `SELECT state, proforma_no, issued_on::text, approved_by FROM billing_documents
          WHERE id = $1 AND society_id = $2`,
        [ctx.params.id, principal.societyId],
      );
      const doc = found.rows[0];
      if (doc === undefined) throw notFound('That document');
      if (doc.state === 'cancelled') throw conflict('That document was cancelled.');
      if (doc.approved_by !== null) throw conflict('That document is already approved.');
      if (input.on < doc.issued_on) {
        throw badRequest(`An approval cannot be dated before the proforma's ${doc.issued_on}.`);
      }

      // The maker-checker decision. The CHECK on approvals refuses a decider
      // who is the requester, so this UPDATE is what fails — at the database —
      // if the person who ran the billing tries to approve their own run.
      const decision = await tx.query(
        `UPDATE approvals
            SET decided_by = $1, decided_at = now(), decision = 'approved'
          WHERE society_id = $2 AND subject_table = 'billing_documents'
            AND subject_id = $3 AND decision IS NULL`,
        [principal.userId, principal.societyId, ctx.params.id],
      );
      if (decision.rowCount === 0) {
        throw conflict('There is no pending approval request for that document.');
      }

      await tx.query(
        `UPDATE billing_documents SET state = 'approved', approved_by = $1, approved_on = $2
          WHERE id = $3`,
        [principal.userId, input.on, ctx.params.id],
      );
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'billing.approve',
        subjectTable: 'billing_documents',
        subjectId: ctx.params.id,
        detail: { proformaNo: doc.proforma_no, on: input.on },
        requestId: ctx.requestId,
      });
      return { proformaNo: doc.proforma_no };
    });

    return ok({ id: ctx.params.id, state: 'approved', ...result });
  });

  /** What was sent for one document, and what the provider answered. */
  const documentDispatches = route('GET', '/api/billing/documents/:id/dispatches', async (ctx) => {
    const principal = need(ctx, 'billing.release');
    const rows = await pool.query<{
      attempted_at: string; by_user: string | null; channel: string; delivered: string; failure: string | null; note: string;
    }>(
      `SELECT a.attempted_at::text, u.email AS by_user, a.channel, a.delivered::text, a.failure, a.note
         FROM dispatch_attempts a
         JOIN billing_documents d ON d.id = a.document_id
         LEFT JOIN users u ON u.id = a.by_user
        WHERE a.document_id = $1 AND d.society_id = $2
        ORDER BY a.attempted_at DESC LIMIT 50`,
      [ctx.params.id, principal.societyId],
    );
    return ok({
      dispatches: rows.rows.map(r => ({
        at: r.attempted_at, by: r.by_user, channel: r.channel,
        delivered: r.delivered === 't' || r.delivered === 'true', failure: r.failure, note: r.note,
      })),
    });
  });

  const releaseDocument = route('POST', '/api/billing/documents/:id/release', async (ctx) => {
    const principal = need(ctx, 'billing.release');
    const input = ctx.body(v.object({
      channel: v.enumOf(['email', 'in-app'] as const),
      /** The office's message for the top of the e-mail, e.g. "Please ignore the earlier e-mail". */
      note: v.text({ max: 500 }).optional(),
    }));

    const result = await pool.transaction(async (tx) => {
      const found = await tx.query<{
        proforma_no: string; state: string; period: string; gross: string;
        flat_no: string; owner_email: string | null; due_on: string;
      }>(
        `SELECT d.proforma_no, d.state, d.period, d.gross::text, f.flat_no, d.due_on::text,
                (SELECT ${await ownerMailSql(tx)} FROM flat_ownership fo
                   JOIN owners o ON o.id = fo.owner_id
                  WHERE fo.flat_id = d.flat_id AND fo.role = 'owner' AND fo.held_until IS NULL
                  LIMIT 1) AS owner_email
           FROM billing_documents d JOIN flats f ON f.id = d.flat_id
          WHERE d.id = $1 AND d.society_id = $2`,
        [ctx.params.id, principal.societyId],
      );
      const doc = found.rows[0];
      if (doc === undefined) throw notFound('That document');
      if (doc.state === 'draft') throw conflict('That document has not been approved yet.');
      if (doc.state === 'cancelled') throw conflict('That document was cancelled.');

      // Released first, so the flat's unpaid arrears fall due ten days (the
      // society's days to pay) from today before the member is told.
      let aligned: { dueOn: string; openingMoved: number } | null = null;
      if (doc.state === 'approved') {
        await tx.query(`UPDATE billing_documents SET state = 'released' WHERE id = $1`, [ctx.params.id]);
        aligned = await alignDueDatesOnRelease(tx, {
          societyId: principal.societyId, documentId: ctx.params.id, releasedOn: isoDateInIndia(),
        });
      }

      // The office's message, with [invoice no.] and [date] (the last time this bill was e-mailed) filled in.
      const lastSent = (await tx.query<{ at: string }>(
        `SELECT (attempted_at AT TIME ZONE 'Asia/Kolkata')::date::text AS at FROM dispatch_attempts
          WHERE document_id = $1 AND delivered ORDER BY attempted_at DESC LIMIT 1`,
        [ctx.params.id],
      )).rows[0]?.at ?? null;
      const top = finalNote(input.note, { invoiceNo: doc.proforma_no, date: lastSent === null ? null : dottedDate(lastSent) });

      let delivered = false;
      let channel = input.channel;
      let providerId: string | null = null;
      let failure: string | null = null;
      let note: string;

      if (input.channel === 'email') {
        if (doc.owner_email === null) {
          channel = 'in-app';
          note = 'No current owner email on record, so nothing was emailed.';
          failure = 'no-recipient';
        } else if (!deps.email.delivers) {
          note =
            `No email provider is configured (${deps.email.name}), so nothing was sent. ` +
            `The document is available to the member in the app.`;
          failure = 'provider-not-configured';
        } else {
          try {
            // The proforma itself, as the member will keep it.
            const generated = await generateDocument(tx, {
              societyId: principal.societyId, kind: 'proforma', documentId: ctx.params.id,
              // A fresh copy on first release, so it carries the due date
              // just set; a resend serves the copy already on file.
              asAt: isoDateInIndia(), reprint: aligned === null,
            });
            const dueText = doc.due_on;
            const link = payLink(deps.config.allowedOrigin, ctx.params.id);
            const body =
              `Dear member,\n\nPlease find attached proforma invoice ${doc.proforma_no} for unit ` +
              `${doc.flat_no}, maintenance for ${doc.period}.\n` +
              `Amount: INR ${(Number(doc.gross) / 100).toFixed(2)} (plus any previous outstanding shown on the invoice).\n` +
              (dueText === null ? '' : `Please pay by ${dueText}.\n`) +
              `Pay online (UPI, amount filled in): ${link}\n` +
              'Kindly quote the PI number and unit number in the payment narration.\n\n' +
              'This is a proforma invoice. A tax invoice is issued on payment or on the due date.';
            const sent = await deps.email.send({
              to: doc.owner_email,
              subject: `Proforma invoice ${doc.proforma_no} — unit ${doc.flat_no}, ${doc.period}`,
              text: composeText(top, body),
              html: composeHtml(body, { topNote: top, payLink: link }),
              attachments: [{
                filename: `${doc.proforma_no.replace(/[^A-Za-z0-9.-]/g, '-')}.pdf`,
                contentType: 'application/pdf',
                body: generated.pdf,
              }],
            });
            // Only now, and only because a provider said so.
            delivered = true;
            providerId = sent.providerMessageId;
            note = `Emailed via ${sent.provider}, with the proforma attached.`;
          } catch (err) {
            failure = err instanceof Error ? err.message : 'send failed';
            note = `The provider refused the message: ${failure}`;
          }
        }
      } else {
        note = 'Released in the app. Nothing was emailed.';
      }

      await tx.query(
        `INSERT INTO dispatch_attempts
           (document_id, by_user, channel, delivered, provider_id, failure, note)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [ctx.params.id, principal.userId, channel, delivered, providerId, failure, note],
      );
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'billing.release',
        subjectTable: 'billing_documents',
        subjectId: ctx.params.id,
        detail: {
          channel, delivered, failure, ...(aligned === null ? {} : { dueOn: aligned.dueOn, openingDueMoved: aligned.openingMoved }),
          // The office's message on the e-mail, kept with the log.
          ...(channel === 'email' && top !== '' ? { topNote: top } : {}),
        },
        requestId: ctx.requestId,
      });

      return {
        delivered, channel, note,
        ...(aligned === null ? {} : { arrearsDueOn: aligned.dueOn, arrearsMoved: aligned.openingMoved }),
      };
    });

    // In "on release" mode the tax invoice is issued with the release. Its own
    // transaction: a refusal (an unsigned GST treatment) never undoes the release.
    let taxInvoiceNo: string | null = null;
    let taxInvoiceNote: string | null = null;
    if ((await conversionMode(pool, principal.societyId)) === 'on-release') {
      try {
        taxInvoiceNo = (await issueTaxInvoice(pool, {
          societyId: principal.societyId, documentId: ctx.params.id, on: isoDateInIndia(), because: 'manual',
          postedBy: principal.userId, postedByLabel: principal.email, requestId: ctx.requestId,
        })).taxInvoiceNo;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'failed';
        // Already issued is not a problem; anything else is told.
        if (!/already a tax invoice/.test(message)) taxInvoiceNote = `Released, but the tax invoice was not issued: ${message}`;
      }
    }

    return ok({
      id: ctx.params.id, state: 'released', ...result,
      ...(taxInvoiceNo === null ? {} : { taxInvoiceNo }),
      ...(taxInvoiceNote === null ? {} : { taxInvoiceNote }),
    });
  });

  // --- tax invoices waiting for the treasurer (conversion mode "approval") ---

  const taxInvoiceQueue = route('GET', '/api/tax-invoice-requests', async (ctx) => {
    const principal = who(ctx);
    if (!hasPermission(principal, 'billing.convert') && !hasPermission(principal, 'billing.release') && !hasPermission(principal, 'payment.record')) {
      requirePermission(principal, 'billing.convert');
    }
    const mode = await conversionMode(pool, principal.societyId);
    if (!(await migrationApplied(pool, '017_tax_invoice_requests.sql'))) {
      return ok({ available: false, mode, pending: [], recent: [] });
    }
    const rows = await pool.query<{
      id: string; document_id: string; flat_no: string; proforma_no: string; period: string; gross: string;
      receipt_nos: string; paid_on: string; paid_paise: string; requested_by: string | null; requested_at: string;
      decided_at: string | null; tax_invoice_no: string | null;
      last_channel: string | null; last_delivered: string | null; last_failure: string | null; last_note: string | null; last_at: string | null;
    }>(
      `SELECT r.id, r.document_id, f.flat_no, d.proforma_no, d.period, d.gross::text, r.receipt_nos, r.paid_on::text,
              r.paid_paise::text, ru.email AS requested_by, r.requested_at::text, r.decided_at::text, r.tax_invoice_no,
              a.channel AS last_channel, a.delivered::text AS last_delivered, a.failure AS last_failure, a.note AS last_note,
              a.attempted_at::text AS last_at
         FROM tax_invoice_requests r
         JOIN billing_documents d ON d.id = r.document_id
         JOIN flats f ON f.id = r.flat_id
         LEFT JOIN users ru ON ru.id = r.requested_by
         LEFT JOIN LATERAL (SELECT channel, delivered, failure, note, attempted_at FROM dispatch_attempts
                             WHERE document_id = r.document_id ORDER BY attempted_at DESC LIMIT 1) a ON true
        WHERE r.society_id = $1
        ORDER BY (r.decision IS NULL) DESC, COALESCE(r.decided_at, r.requested_at) DESC
        LIMIT 200`,
      [principal.societyId],
    );
    const shape = (r: typeof rows.rows[number]) => ({
      id: r.id, documentId: r.document_id, flatNo: r.flat_no, proformaNo: r.proforma_no, period: r.period,
      grossPaise: Number(r.gross), receiptNos: r.receipt_nos, paidOn: r.paid_on, paidPaise: Number(r.paid_paise),
      requestedBy: r.requested_by, requestedAt: r.requested_at, taxInvoiceNo: r.tax_invoice_no,
    });
    const mail = (r: typeof rows.rows[number]) => {
      if (r.last_at === null) return { state: 'none', note: null, at: null };
      const delivered = r.last_delivered === 't' || r.last_delivered === 'true';
      const failure = r.last_failure ?? '';
      const state = failure.startsWith('blocked') ? 'blocked'
        : failure === 'no-recipient' ? 'in-app'
        : delivered ? 'sent' : 'failed';
      return { state, note: r.last_note, at: r.last_at };
    };
    return ok({
      available: true,
      mode,
      pending: rows.rows.filter(r => r.decided_at === null).map(shape),
      recent: rows.rows.filter(r => r.decided_at !== null).map(r => ({ ...shape(r), decidedAt: r.decided_at, email: mail(r) })),
    });
  });

  const approveTaxInvoices = route('POST', '/api/tax-invoice-requests/approve', async (ctx) => {
    const principal = need(ctx, 'billing.convert');
    const input = ctx.body(v.object({ ids: v.array(v.uuid(), { max: 200 }) }));
    if (input.ids.length === 0) throw badRequest('Choose at least one.');
    const results: Array<Record<string, unknown>> = [];
    for (const id of input.ids) {
      // One transaction each: a failure on one never undoes the others.
      try {
        const issued = await pool.transaction(async (tx) => {
          const found = await tx.query<{ document_id: string; paid_on: string; requested_by: string | null; decision: string | null; flat_no: string }>(
            `SELECT r.document_id, r.paid_on::text, r.requested_by, r.decision, f.flat_no
               FROM tax_invoice_requests r JOIN flats f ON f.id = r.flat_id
              WHERE r.id = $1 AND r.society_id = $2 FOR UPDATE OF r`,
            [id, principal.societyId],
          );
          const req = found.rows[0];
          if (req === undefined) throw notFound('That request');
          if (req.decision !== null) throw conflict('Already approved.');
          if (req.requested_by === principal.userId) throw new ForbiddenError('You recorded this payment, so someone else has to approve its tax invoice.');
          const converted = await convertToTaxInvoice(tx, {
            societyId: principal.societyId, documentId: req.document_id, on: req.paid_on, because: 'payment-received',
            postedBy: principal.userId, postedByLabel: principal.email,
            gst: await gstTreatment(tx, principal.societyId), invoicePrefix: await invoicePrefix(tx, principal.societyId),
          });
          // The money already received is set against the invoice just issued.
          const advance = await settleAdvanceFor(tx, {
            societyId: principal.societyId, documentId: req.document_id, on: req.paid_on,
            postedBy: principal.userId, postedByLabel: principal.email,
          });
          await tx.query(
            `UPDATE tax_invoice_requests SET decided_by = $2, decided_at = now(), decision = 'approved', tax_invoice_no = $3 WHERE id = $1`,
            [id, principal.userId, converted.taxInvoiceNo],
          );
          await audit(tx, {
            societyId: principal.societyId, actorUser: principal.userId, actorLabel: principal.email,
            action: 'tax-invoice.approve', subjectTable: 'billing_documents', subjectId: req.document_id,
            detail: { taxInvoiceNo: converted.taxInvoiceNo, grossPaise: converted.gross, advanceAppliedPaise: advance?.appliedPaise ?? 0 },
            requestId: ctx.requestId,
          });
          return { documentId: req.document_id, flatNo: req.flat_no, taxInvoiceNo: converted.taxInvoiceNo };
        });
        const mailed = await emailTaxInvoice(pool, deps.email, {
          societyId: principal.societyId, documentId: issued.documentId, userId: principal.userId,
          userLabel: principal.email, requestId: ctx.requestId, today: isoDateInIndia(),
        });
        results.push({ id, ok: true, ...issued, email: mailed.outcome, emailNote: mailed.note });
      } catch (err) {
        results.push({ id, ok: false, error: err instanceof Error ? err.message : 'failed' });
      }
    }
    const done = results.filter(r => r.ok === true).length;
    return ok({ approved: done, failed: results.length - done, results });
  });

  // --- a month's tax invoices: look, generate for everyone, send --------------

  /**
   * How long one batch request may work before it stops and says how many are
   * left: well inside the platform's 60 s limit, so a long month never ends in
   * a timeout ("Something went wrong"). The screens call again until none are left.
   */
  const BATCH_BUDGET_MS = 35_000;

  const periodOf = (raw: string): string => {
    const period = canonicalPeriod(raw);
    if (period === null) throw badRequest(`"${raw}" is not a period such as "Oct 2026".`);
    return period;
  };

  const periodTaxInvoices = route('GET', '/api/billing/periods/:period/tax-invoices', async (ctx) => {
    const principal = who(ctx);
    if (!hasPermission(principal, 'billing.convert') && !hasPermission(principal, 'billing.release')) requirePermission(principal, 'billing.convert');
    const period = periodOf(ctx.params.period);
    const rows = await pool.query<{
      id: string; flat_no: string; state: string; proforma_no: string; tax_invoice_no: string | null;
      gross: string; owner: string | null; owner_gstin: string | null; sent: string; last_outcome: string | null;
      recipients: string | null; outstanding: string;
    }>(
      `SELECT d.id, f.flat_no, d.state, d.proforma_no, d.tax_invoice_no, d.gross::text,
              (SELECT ${await ownerMailSql(pool)} FROM flat_ownership fo JOIN owners o ON o.id = fo.owner_id
                WHERE fo.flat_id = d.flat_id AND fo.role = 'owner' AND fo.held_until IS NULL LIMIT 1) AS recipients,
              COALESCE((SELECT SUM(p.debit - p.credit) FROM journal_postings p
                         WHERE p.society_id = d.society_id AND p.account_code = '1100' AND p.doc_ref = d.tax_invoice_no), 0)::text AS outstanding,
              (SELECT o.full_name FROM flat_ownership fo JOIN owners o ON o.id = fo.owner_id
                WHERE fo.flat_id = d.flat_id AND fo.role = 'owner' AND fo.held_until IS NULL LIMIT 1) AS owner,
              ${(await migrationApplied(pool, '016_owner_gstin.sql'))
                ? `(SELECT o.gstin FROM flat_ownership fo JOIN owners o ON o.id = fo.owner_id
                    WHERE fo.flat_id = d.flat_id AND fo.role = 'owner' AND fo.held_until IS NULL LIMIT 1)`
                : 'NULL::text'} AS owner_gstin,
              (SELECT count(*) FROM audit_log a WHERE a.society_id = d.society_id AND a.subject_id = d.id::text
                  AND a.action = 'tax-invoice.email' AND a.detail->>'outcome' = 'sent')::text AS sent,
              (SELECT a.detail->>'outcome' FROM audit_log a WHERE a.society_id = d.society_id AND a.subject_id = d.id::text
                  AND a.action = 'tax-invoice.email' ORDER BY a.at DESC LIMIT 1) AS last_outcome
         FROM billing_documents d JOIN flats f ON f.id = d.flat_id
        WHERE d.society_id = $1 AND d.period = $2 AND d.opening_batch_id IS NULL AND d.state <> 'cancelled'
          AND f.flat_no <> 'DEMO-1'
        ORDER BY f.flat_no`,
      [principal.societyId, period],
    );
    const gst = await gstTreatment(pool, principal.societyId);
    const shaped = rows.rows.map(r => ({
      documentId: r.id, flatNo: r.flat_no, owner: r.owner, state: r.state, proformaNo: r.proforma_no,
      taxInvoiceNo: r.tax_invoice_no, grossPaise: Number(r.gross),
      invoiceType: r.owner_gstin !== null && r.owner_gstin.trim() !== '' ? 'B2B' : 'B2C',
      gstin: r.owner_gstin !== null && r.owner_gstin.trim() !== '' ? r.owner_gstin.trim() : null,
      emails: r.recipients === null ? [] : recipientsOf(r.recipients),
      // For an issued invoice, what is still owed on it; for a bill not yet invoiced, its total.
      paid: r.state === 'tax-invoice' && Number(r.outstanding) <= 0,
      emailed: Number(r.sent) > 0, lastEmail: r.last_outcome,
    }));
    return ok({
      period,
      mode: await conversionMode(pool, principal.societyId),
      gst: { chargeGst: gst.chargeGst, approved: gst.approved },
      counts: {
        total: shaped.length,
        waiting: shaped.filter(r => r.state === 'released').length,
        notReleased: shaped.filter(r => r.state === 'draft' || r.state === 'approved').length,
        issued: shaped.filter(r => r.state === 'tax-invoice').length,
        emailed: shaped.filter(r => r.state === 'tax-invoice' && r.emailed).length,
        b2b: shaped.filter(r => r.invoiceType === 'B2B').length,
        noEmail: shaped.filter(r => r.emails.length === 0).length,
      },
      emailsHeld: !(await taxIdentityConfirmed(pool, principal.societyId)),
      rows: shaped,
    });
  });

  const generatePeriodTaxInvoices = route('POST', '/api/billing/periods/:period/generate-tax-invoices', async (ctx) => {
    const principal = need(ctx, 'billing.convert');
    const input = ctx.body(v.object({ on: v.isoDate().optional() }));
    const period = periodOf(ctx.params.period);
    const gst = await gstTreatment(pool, principal.societyId);
    if (gst.chargeGst && !gst.approved) {
      throw conflict('The GST treatment has not been signed off, so no tax invoice can be issued yet. Approve it in Settings first.');
    }
    const result = await issueForPeriod(pool, {
      societyId: principal.societyId, period, on: input.on ?? isoDateInIndia(),
      postedBy: principal.userId, postedByLabel: principal.email, requestId: ctx.requestId,
      deadline: Date.now() + BATCH_BUDGET_MS,
    });
    return ok(result);
  });

  const sendPeriodTaxInvoices = route('POST', '/api/billing/periods/:period/send-tax-invoices', async (ctx) => {
    const principal = who(ctx);
    if (!hasPermission(principal, 'billing.release') && !hasPermission(principal, 'billing.convert')) requirePermission(principal, 'billing.release');
    const input = ctx.body(v.object({ limit: v.int({ min: 1, max: 40 }).optional(), note: v.text({ max: 500 }).optional() }));
    const period = periodOf(ctx.params.period);
    // Only invoices that have not gone out. One that failed or was blocked is
    // tried again on the next press (after the address is fixed or unblocked);
    // one with no e-mail address at all is in-app only and is not retried.
    const pending = await pool.query<{ id: string }>(
      `SELECT d.id FROM billing_documents d JOIN flats f ON f.id = d.flat_id
        WHERE d.society_id = $1 AND d.period = $2 AND d.state = 'tax-invoice' AND d.opening_batch_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM audit_log a WHERE a.society_id = d.society_id AND a.subject_id = d.id::text
                           AND a.action = 'tax-invoice.email' AND a.detail->>'outcome' IN ('sent', 'in-app'))
        ORDER BY f.flat_no`,
      [principal.societyId, period],
    );
    if (!(await taxIdentityConfirmed(pool, principal.societyId))) {
      throw conflict(
        'Tax invoice e-mails are held until the society\'s GSTIN, registration number and PAN are confirmed. ' +
        'Check them in Society profile, then set "Tax identity confirmed" in Settings & GST and have a second person approve it.',
      );
    }
    const batch = pending.rows.slice(0, input.limit ?? 25);
    const results: Array<{ documentId: string; outcome: string; note: string }> = [];
    const stopAt = Date.now() + BATCH_BUDGET_MS;
    for (const row of batch) {
      if (Date.now() > stopAt) break;
      const mailed = await emailTaxInvoice(pool, deps.email, {
        societyId: principal.societyId, documentId: row.id, userId: principal.userId,
        userLabel: principal.email, requestId: ctx.requestId, today: isoDateInIndia(), topNote: input.note ?? null,
      });
      results.push({ documentId: row.id, outcome: mailed.outcome, note: mailed.note });
    }
    const remainingMail = pending.rows.length - results.length;
    if (remainingMail === 0 && results.length > 0) {
      await sendPeriodReport({ pool, email: deps.email, log: deps.log }, principal.societyId, period, 'tax-invoice', 'e-mail run finished', principal.email);
    }
    return ok({ attempted: results.length, remaining: remainingMail, results });
  });

  // --- re-issuing a month's tax invoices under new numbers ---------------------

  const needReissue = (ctx: RequestContext): Principal => {
    const principal = who(ctx);
    if (hasPermission(principal, 'billing.reissue')) return principal;
    requirePermission(principal, 'billing.cancel');
    requirePermission(principal, 'billing.convert');
    return principal;
  };

  /** Dry run: which invoices would be cancelled and issued again, and which are left alone. Writes nothing. */
  const reissuePlan = route('GET', '/api/billing/periods/:period/reissue', async (ctx) => {
    const principal = needReissue(ctx);
    const period = periodOf(ctx.params.period);
    const on = isoDateInIndia();
    const plan = await reissueCandidates(pool, { societyId: principal.societyId, period, on });
    const ready = plan.candidates.filter(c => c.blocked === null);
    return ok({
      period, on, newSeries: `${plan.stem}/…`,
      counts: {
        found: plan.candidates.length,
        ready: ready.length,
        leftAlone: plan.candidates.length - ready.length,
        paidOrPartlyPaid: ready.filter(c => c.settledPaise > 0).length,
        withoutEmail: ready.filter(c => c.emails.length === 0).length,
      },
      totals: {
        grossPaise: ready.reduce((sum, c) => sum + c.grossPaise, 0),
        movedToAdvancePaise: ready.reduce((sum, c) => sum + c.settledPaise, 0),
      },
      leftAlone: plan.candidates.filter(c => c.blocked !== null).map(c => ({ flatNo: c.flatNo, taxInvoiceNo: c.taxInvoiceNo, why: c.blocked })),
      rows: plan.candidates.map(c => ({
        documentId: c.documentId, flatNo: c.flatNo, taxInvoiceNo: c.taxInvoiceNo, proformaNo: c.proformaNo,
        grossPaise: c.grossPaise, settledPaise: c.settledPaise, emails: c.emails, blocked: c.blocked,
      })),
      done: await reissueMapping(pool, { societyId: principal.societyId, period }),
    });
  });

  /** A sample: one invoice re-issued inside a transaction that is rolled back; the new PDF is returned. */
  const reissueSamplePdf = route('POST', '/api/billing/periods/:period/reissue/sample', async (ctx) => {
    const principal = needReissue(ctx);
    const input = ctx.body(v.object({ documentId: v.uuid().optional(), reason: v.text({ max: 300 }).optional() }));
    const period = periodOf(ctx.params.period);
    const on = isoDateInIndia();
    const plan = await reissueCandidates(pool, { societyId: principal.societyId, period, on });
    const pick = plan.candidates.find(c => c.blocked === null && (input.documentId === undefined || c.documentId === input.documentId));
    if (pick === undefined) throw badRequest('No invoice of that month can be re-issued.');
    const sample = await reissueSample(pool, {
      societyId: principal.societyId, documentId: pick.documentId, on, reason: input.reason ?? 'Sample (not kept)',
      userId: principal.userId, userLabel: principal.email, requestId: ctx.requestId,
    });
    return {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="SAMPLE-${sample.newNo.replace(/[^A-Za-z0-9.-]/g, '-')}.pdf"`,
        'X-Old-Invoice': sample.oldNo, 'X-New-Invoice': sample.newNo, 'X-Sample-Only': 'true',
      },
      body: sample.pdf,
    };
  });

  /** The real run, in batches: each invoice in its own transaction. Never e-mails. */
  const reissueRun = route('POST', '/api/billing/periods/:period/reissue', async (ctx) => {
    const principal = needReissue(ctx);
    const input = ctx.body(v.object({
      reason: v.text({ max: 300 }), confirm: v.boolean(), limit: v.int({ min: 1, max: 40 }).optional(),
    }));
    if (!input.confirm) throw badRequest('Confirm the re-issue.');
    if (input.reason.trim() === '') throw badRequest('Give the reason (it is printed on the cancellation).');
    const period = periodOf(ctx.params.period);
    const on = isoDateInIndia();
    const plan = await reissueCandidates(pool, { societyId: principal.societyId, period, on });
    const ready = plan.candidates.filter(c => c.blocked === null);
    const batch = ready.slice(0, input.limit ?? 20);
    const results: Array<{ flatNo: string; oldNo: string; ok: boolean; newNo?: string; error?: string }> = [];
    const stopAt = Date.now() + BATCH_BUDGET_MS;
    for (const c of batch) {
      if (Date.now() > stopAt) break;
      try {
        const done = await pool.transaction(tx => reissueOne(tx, {
          societyId: principal.societyId, documentId: c.documentId, on, reason: input.reason.trim(),
          userId: principal.userId, userLabel: principal.email, requestId: ctx.requestId,
        }));
        results.push({ flatNo: c.flatNo, oldNo: done.oldNo, ok: true, newNo: done.newNo });
      } catch (err) {
        results.push({ flatNo: c.flatNo, oldNo: c.taxInvoiceNo, ok: false, error: err instanceof Error ? err.message : 'failed' });
      }
    }
    const reissued = results.filter(r => r.ok).length;
    const remainingReissue = ready.length - results.length;
    if (results.length > 0) {
      await sendRunReport({ pool, email: deps.email, log: deps.log }, principal.societyId, {
        title: `Tax invoices re-issued for ${period}${remainingReissue > 0 ? ` (batch; ${remainingReissue} still to do)` : ''}`,
        rows: results.map(r => ({
          flatNo: r.flatNo, owner: null, documentNo: r.ok ? `${r.newNo ?? ''} (was ${r.oldNo})` : r.oldNo, amountPaise: 0, email: null,
          status: r.ok ? 'reissued' : 'failed', reason: r.error ?? null,
        })),
        leftOut: plan.candidates.filter(c => c.blocked !== null).map(c => ({ flatNo: c.flatNo, why: String(c.blocked) })),
        fileName: `reissue-${period.replace(/\s+/g, '-')}.csv`, actorLabel: principal.email,
      });
    }
    return ok({ reissued, failed: results.length - reissued, remaining: remainingReissue, results });
  });

  const reissueMap = route('GET', '/api/billing/periods/:period/reissue/mapping', async (ctx) => {
    const principal = needReissue(ctx);
    const period = periodOf(ctx.params.period);
    const mapping = await reissueMapping(pool, { societyId: principal.societyId, period });
    if (ctx.query.get('format') === 'csv') {
      const csv = ['flat,old_invoice,new_invoice,credit_note,amount_inr,at',
        ...mapping.map(m => [m.flatNo, m.oldNo, m.newNo, m.creditNoteNo ?? '', (m.grossPaise / 100).toFixed(2), m.at].join(','))].join('\n');
      return { status: 200, headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="reissue-${period.replace(' ', '-')}.csv"` }, body: Buffer.from(csv, 'utf8') };
    }
    return ok({ period, mapping });
  });

  /**
   * What the next tax invoice e-mail of the month will look like, with the
   * office's message filled in. Sends nothing and records nothing.
   */
  const previewPeriodTaxInvoiceEmail = route('POST', '/api/billing/periods/:period/send-tax-invoices/preview', async (ctx) => {
    const principal = who(ctx);
    if (!hasPermission(principal, 'billing.release') && !hasPermission(principal, 'billing.convert')) requirePermission(principal, 'billing.release');
    const input = ctx.body(v.object({ note: v.text({ max: 500 }).optional() }));
    const period = periodOf(ctx.params.period);
    // The first one the Send button would pick, else any issued one of the month.
    const first = await pool.query<{ id: string }>(
      `SELECT d.id FROM billing_documents d JOIN flats f ON f.id = d.flat_id
        WHERE d.society_id = $1 AND d.period = $2 AND d.state = 'tax-invoice' AND d.opening_batch_id IS NULL
        ORDER BY (EXISTS (SELECT 1 FROM audit_log a WHERE a.society_id = d.society_id AND a.subject_id = d.id::text
                           AND a.action = 'tax-invoice.email' AND a.detail->>'outcome' IN ('sent', 'in-app'))), f.flat_no
        LIMIT 1`,
      [principal.societyId, period],
    );
    const row = first.rows[0];
    if (row === undefined) throw conflict('No issued tax invoice for this month to preview.');
    const mailed = await emailTaxInvoice(pool, deps.email, {
      societyId: principal.societyId, documentId: row.id, userId: principal.userId,
      userLabel: principal.email, requestId: ctx.requestId, today: isoDateInIndia(), topNote: input.note ?? null, preview: true,
    });
    return ok({ documentId: row.id, ...mailed.preview });
  });

  /** The office's saved messages for the top of an e-mail. */
  const canWriteMail = (principal: Principal): boolean =>
    ['billing.release', 'billing.convert', 'notice.send'].some(p => hasPermission(principal, p as Parameters<typeof hasPermission>[1]));
  const listQuickMessages = route('GET', '/api/email/quick-messages', async (ctx) => {
    const principal = who(ctx);
    if (!canWriteMail(principal)) requirePermission(principal, 'notice.send');
    return ok({ messages: await quickMessages(pool, principal.societyId, DEFAULT_QUICK_MESSAGES) });
  });
  const saveQuickMessages = route('PUT', '/api/email/quick-messages', async (ctx) => {
    const principal = who(ctx);
    if (!canWriteMail(principal)) requirePermission(principal, 'notice.send');
    const input = ctx.body(v.object({ messages: v.array(v.text({ max: 500 }), { min: 0, max: 20 }) }));
    const messages = [...new Set(input.messages.map(m => topNoteText(m)).filter(m => m !== ''))];
    await pool.transaction(async (tx) => {
      await writeSetting(tx, { societyId: principal.societyId, key: SETTING_KEYS.QUICK_MESSAGES, value: messages, requestedBy: principal.userId });
      await audit(tx, {
        societyId: principal.societyId, actorUser: principal.userId, actorLabel: principal.email,
        action: 'settings.manage', subjectTable: 'society_settings', subjectId: SETTING_KEYS.QUICK_MESSAGES,
        detail: { value: messages }, requestId: ctx.requestId,
      });
    });
    return ok({ messages });
  });

  /** Sends an issued tax invoice again (after an address was corrected or unblocked). */
  const resendTaxInvoice = route('POST', '/api/billing/documents/:id/resend-tax-invoice', async (ctx) => {
    const principal = who(ctx);
    if (!hasPermission(principal, 'billing.release') && !hasPermission(principal, 'billing.convert')) requirePermission(principal, 'billing.release');
    const input = ctx.body(v.object({ note: v.text({ max: 500 }).optional() }));
    const mailed = await emailTaxInvoice(pool, deps.email, {
      societyId: principal.societyId, documentId: ctx.params.id, userId: principal.userId,
      userLabel: principal.email, requestId: ctx.requestId, today: isoDateInIndia(), topNote: input.note ?? null,
    });
    return ok({ email: mailed.outcome, note: mailed.note });
  });

  const convertDocument = route('POST', '/api/billing/documents/:id/convert', async (ctx) => {
    const principal = need(ctx, 'billing.convert');
    const input = ctx.body(v.object({
      on: v.isoDate(),
      because: v.enumOf(['payment-received', 'due-date-reached', 'manual'] as const),
    }));

    const result = await pool.transaction(async (tx) => {
      const gst = await gstTreatment(tx, principal.societyId);
      const prefix = await invoicePrefix(tx, principal.societyId);
      const converted = await convertToTaxInvoice(tx, {
        societyId: principal.societyId,
        documentId: ctx.params.id,
        on: input.on,
        because: input.because,
        postedBy: principal.userId,
        postedByLabel: principal.email,
        gst,
        invoicePrefix: prefix,
      });
      // The flat's advance, if it holds one, is set against what it now owes.
      const advance = await settleAdvanceFor(tx, {
        societyId: principal.societyId, documentId: ctx.params.id, on: input.on,
        postedBy: principal.userId, postedByLabel: principal.email,
      });
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'billing.convert',
        subjectTable: 'billing_documents',
        subjectId: ctx.params.id,
        detail: {
          taxInvoiceNo: converted.taxInvoiceNo,
          grossPaise: converted.gross,
          because: input.because,
          ...(advance === null ? {} : { advanceAppliedPaise: advance.appliedPaise }),
        },
        requestId: ctx.requestId,
      });
      return { ...converted, advanceAppliedPaise: advance?.appliedPaise ?? 0 };
    });

    return ok({ ...result, posted: true });
  });

  const cancelDocument = route('POST', '/api/billing/documents/:id/cancel', async (ctx) => {
    const principal = need(ctx, 'billing.cancel');
    const input = ctx.body(v.object({
      reason: v.text({ max: 500 }),
      on: v.isoDate(),
    }));
    if (input.reason.trim() === '') throw badRequest('A cancellation needs a reason.');

    const result = await pool.transaction(async (tx) => {
      const found = await tx.query<{
        state: string; proforma_no: string; posted_entry_id: string | null;
        flat_id: string; tax_invoice_no: string | null; gross: string;
      }>(
        `SELECT state, proforma_no, posted_entry_id, flat_id, tax_invoice_no, gross::text
           FROM billing_documents
          WHERE id = $1 AND society_id = $2`,
        [ctx.params.id, principal.societyId],
      );
      const doc = found.rows[0];
      if (doc === undefined) throw notFound('That document');
      if (doc.state === 'cancelled') throw conflict('That document is already cancelled.');

      let reversalId: string | null = null;
      let creditNoteNo: string | null = null;
      if (doc.posted_entry_id !== null) {
        // Nothing may be settled against it. The reversal takes the whole
        // gross back out of the receivable; if a receipt (or a note) has
        // already taken some of it, what is left is a receivable below zero —
        // the society owing the member money that no account records as an
        // advance. The browser's register refuses this, and so does this now:
        // the receipt is reversed or the note undone first, deliberately.
        //
        // Read under the flat's lock, so a receipt cannot land between this
        // check and the reversal.
        await lockFlatBalance(tx, { societyId: principal.societyId, flatId: doc.flat_id });
        const outstanding = await accountBalance(tx, {
          societyId: principal.societyId,
          code: A.MAINTENANCE_RECEIVABLE,
          docRef: doc.tax_invoice_no as string,
        });
        const gross = Number(doc.gross);
        if (outstanding !== gross) {
          const settled = gross - outstanding;
          throw conflict(
            settled > 0
              ? `${doc.tax_invoice_no} has ${formatRupees(settled)} received or credited against it. ` +
                `Reverse that receipt or note first; cancelling now would reverse the whole ` +
                `${formatRupees(gross)} and leave the member's account below zero.`
              : `${doc.tax_invoice_no} carries ${formatRupees(-settled)} of debit notes beyond the ` +
                `invoice. Reverse those first; cancelling now would leave them standing ` +
                `against a cancelled invoice.`,
          );
        }

        // A posted invoice is not unposted. It is reversed, and both entries
        // stay in the ledger.
        reversalId = await reverseEntry(tx, {
          societyId: principal.societyId,
          entryId: doc.posted_entry_id,
          date: input.on,
          reason: `Cancellation of ${doc.proforma_no}: ${input.reason}`,
          postedBy: principal.userId,
          postedByLabel: principal.email,
        });

        // And the register follows the ledger.
        //
        // Reversing the entry took the output tax out of the books and left
        // the invoice's row in `gst_register`, so a return built from the
        // register overstated the period by exactly the cancelled invoice. In
        // GST terms a cancellation of an issued invoice *is* a credit note,
        // so that is what this records: an adjustment for the whole invoice,
        // posted by the reversal, and a register row that nets it off.
        creditNoteNo = await cancellationCreditNote(tx, {
          societyId: principal.societyId,
          documentId: ctx.params.id,
          reversalEntryId: reversalId,
          on: input.on,
          reason: input.reason,
          by: principal.userId,
        });
      }

      await tx.query(
        `UPDATE billing_documents
            SET state = 'cancelled', cancelled_by = $1, cancelled_reason = $2
          WHERE id = $3`,
        [principal.userId, input.reason, ctx.params.id],
      );
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'billing.cancel',
        subjectTable: 'billing_documents',
        subjectId: ctx.params.id,
        detail: {
          reason: input.reason,
          reversalEntryId: reversalId,
          creditNoteNo,
        },
        requestId: ctx.requestId,
      });
      return { reversalEntryId: reversalId, creditNoteNo };
    });

    return ok({ id: ctx.params.id, state: 'cancelled', ...result });
  });

  /**
   * Cancels every proforma of one period that has not gone out: drafts and
   * approved-but-unreleased proformas, which have posted nothing and reached
   * nobody. For a run made for the wrong month, so the office does not cancel
   * 179 documents one at a time. Released, converted and opening documents are
   * left alone; each of those has its own route.
   */
  const cancelUnsentPeriod = route('POST', '/api/billing/periods/:period/cancel-unsent', async (ctx) => {
    const principal = need(ctx, 'billing.cancel');
    const input = ctx.body(v.object({ reason: v.text({ max: 500 }) }));
    if (input.reason.trim() === '') throw badRequest('A cancellation needs a reason.');
    const period = canonicalPeriod(ctx.params.period);
    if (period === null) throw badRequest(`"${ctx.params.period}" is not a period such as "Oct 2026".`);

    const cancelled = await pool.transaction(async (tx) => {
      const rows = await tx.query<{ id: string; proforma_no: string }>(
        `UPDATE billing_documents
            SET state = 'cancelled', cancelled_by = $1, cancelled_reason = $2
          WHERE society_id = $3 AND period = $4
            AND state IN ('draft', 'approved')
            AND posted_entry_id IS NULL AND opening_batch_id IS NULL
          RETURNING id, proforma_no`,
        [principal.userId, input.reason.trim(), principal.societyId, period],
      );
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'billing.cancel-unsent',
        subjectTable: 'billing_documents',
        subjectId: period,
        detail: { reason: input.reason.trim(), cancelled: rows.rows.length },
        requestId: ctx.requestId,
      });
      return rows.rows.length;
    });

    return ok({
      period,
      cancelled,
      note: cancelled === 0
        ? `No unsent proforma for ${period} was found, so nothing was cancelled.`
        : `${cancelled} unsent proforma${cancelled === 1 ? '' : 's'} for ${period} cancelled. ` +
          'Nothing had been posted or sent, so nothing else changes.',
    });
  });

  // --- money in ------------------------------------------------------------

  const recordPayment = route('POST', '/api/payments', async (ctx) => {
    const principal = need(ctx, 'payment.record');
    const key = idempotencyKey(ctx);
    const input = ctx.body(v.object({
      flatId: v.uuid(),
      amountPaise: v.paise({ min: 1 }),
      receivedOn: v.isoDate(),
      method: v.enumOf(['upi', 'neft', 'imps', 'cheque', 'cash', 'nach', 'card'] as const),
      instrumentRef: v.text({ max: 100 }).optional(),
      bankAccountId: v.uuid().optional(),
      againstDocumentId: v.uuid().optional(),
    }));

    const result = await pool.transaction(async (tx) => {
      const flat = await tx.query<{ flat_no: string }>(
        'SELECT flat_no FROM flats WHERE id = $1 AND society_id = $2',
        [input.flatId, principal.societyId],
      );
      if (flat.rows[0] === undefined) throw notFound('That flat');
      return takePayment(tx, principal, {
        ...input, flatNo: flat.rows[0].flat_no,
      }, key, ctx.requestId);
    });

    return created({
      ...result,
      // The receipt records money the society says it has received. Nothing
      // here contacted a bank or a payment gateway.
      note:
        'Recorded in the books. This is a receipt for money already received; no bank or ' +
        'gateway was contacted by this request.',
    });
  });

  /**
   * Many receipts from one CSV. Without `confirm` it only checks, line by
   * line; with it, and only if every line passed, it records them all in one
   * transaction, each through takePayment. The Idempotency-Key covers the
   * whole file: each line's own key is derived from it and the line number,
   * so sending the same confirmed upload twice cannot take the money twice.
   */
  const importPayments = route('POST', '/api/payments/import', async (ctx) => {
    const input = ctx.body(v.object({
      csv: v.string({ min: 1, max: BULK_PAYMENTS_MAX_BYTES }),
      confirm: v.boolean(),
      bankAccountId: v.uuid().optional(),
      /** Each line becomes a receipt request for the treasurer to approve, instead of a receipt now. */
      asRequests: v.boolean().optional(),
      fileName: v.text({ max: 120 }).optional(),
    }));
    const principal = need(ctx, input.asRequests === true ? 'payment.request' : 'payment.record');
    if (input.asRequests === true) await requestsReady();
    const key = input.confirm ? idempotencyKey(ctx) : null;

    const outcome = await pool.transaction(async (tx) => {
      const checked = await checkBulkPayments(tx, {
        societyId: principal.societyId, csv: input.csv, today: today(),
      });
      // A line already waiting for approval from an earlier upload is a duplicate too.
      // One query at a time: a transaction's connection does not take them in parallel.
      const lines: typeof checked = [];
      for (const l of checked) {
        if (input.asRequests !== true || l.flatId === null || l.amountPaise === null || l.receivedOn === null) { lines.push(l); continue; }
        const open = await tx.query(
          `SELECT 1 FROM receipt_requests WHERE society_id = $1 AND kind = 'add' AND decision IS NULL
              AND flat_id = $2 AND amount_paise = $3 AND received_on = $4 AND COALESCE(instrument_ref, '') = $5`,
          [principal.societyId, l.flatId, l.amountPaise, l.receivedOn, l.reference ?? ''],
        );
        lines.push(open.rows[0] === undefined ? l : { ...l, problems: [...l.problems, 'already waiting for approval from an earlier upload'] });
      }
      const bad = lines.filter(l => l.problems.length > 0);
      if (key === null || bad.length > 0) return { lines, receipts: null, requests: null };

      if (input.asRequests === true) {
        const label = `Bulk upload${input.fileName ? ` ${input.fileName}` : ''} on ${today()}`;
        const requests = [];
        for (const line of lines) {
          const made = await tx.query<{ id: string }>(
            `INSERT INTO receipt_requests
               (society_id, kind, flat_id, amount_paise, received_on, method, instrument_ref, bank_account_id, reason, requested_by)
             VALUES ($1,'add',$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
            [principal.societyId, line.flatId, line.amountPaise, line.receivedOn, line.method, line.reference,
              input.bankAccountId ?? null, `${label}, line ${line.line}`, principal.userId],
          );
          requests.push({ line: line.line, flatNo: line.flatNo, id: made.rows[0].id, amountPaise: line.amountPaise });
        }
        await audit(tx, {
          societyId: principal.societyId, actorUser: principal.userId, actorLabel: principal.email,
          action: 'payment.request', subjectTable: 'receipt_requests', subjectId: requests[0]?.id ?? 'none',
          detail: { kind: 'bulk-add', lines: requests.length, label }, requestId: ctx.requestId,
        });
        return { lines, receipts: null, requests };
      }

      const receipts = [];
      for (const line of lines) {
        const receipt = await takePayment(tx, principal, {
          flatId: line.flatId as string,
          flatNo: line.flatNo,
          amountPaise: line.amountPaise as number,
          receivedOn: line.receivedOn as string,
          method: line.method as string,
          ...(line.reference === null ? {} : { instrumentRef: line.reference }),
          ...(input.bankAccountId === undefined ? {} : { bankAccountId: input.bankAccountId }),
        }, `${key}:line-${line.line}`, ctx.requestId);
        receipts.push({ line: line.line, flatNo: line.flatNo, receiptNo: receipt.receiptNo, amountPaise: line.amountPaise });
      }
      return { lines, receipts, requests: null };
    });

    const totalPaise = outcome.lines.reduce((sum, l) => sum + (l.amountPaise ?? 0), 0);
    const problems = outcome.lines.filter(l => l.problems.length > 0).length;
    if (input.confirm && outcome.receipts === null && outcome.requests === null) {
      throw conflict(
        `${problems} of ${outcome.lines.length} lines have problems, so nothing was recorded. ` +
        'Fix them in the file and check it again.',
      );
    }
    return ok({
      checked: outcome.lines.length,
      problems,
      totalPaise,
      lines: outcome.lines,
      recorded: outcome.receipts,
      requested: outcome.requests,
      note: outcome.requests !== null
        ? `${outcome.requests.length} receipts are waiting for the treasurer's approval. Nothing is in the books until approved.`
        : outcome.receipts === null
        ? (problems === 0
          ? `All ${outcome.lines.length} lines are ready. Nothing has been recorded yet.`
          : `${problems} line${problems === 1 ? ' has' : 's have'} a problem. Nothing has been recorded.`)
        : `${outcome.receipts.length} receipts recorded. No bank or gateway was contacted.`,
    });
  });

  const listPayments = route('GET', '/api/payments', async (ctx) => {
    const principal = who(ctx);
    const visible = readableFlats(principal, 'payment.read.any');
    if (visible === null) requirePermission(principal, 'payment.read.any');
    else requirePermission(principal, 'payment.read.own');

    const params: Array<string | number> = [principal.societyId];
    let filter = '';
    if (visible !== null) {
      if (visible.length === 0) return ok({ payments: [] });
      filter = ` AND p.flat_id IN (${visible.map(id => {
        params.push(id);
        return `$${params.length}`;
      }).join(',')})`;
    }
    params.push(Number(ctx.query.get('limit') ?? 200));

    const result = await pool.query<{
      id: string; receipt_no: string; flat_no: string; received_on: string; amount: string;
      method: string; instrument_ref: string | null; allocations: string;
      reversed_on: string | null; reversal_reason: string | null;
    }>(
      `SELECT p.id, p.receipt_no, f.flat_no, p.received_on::text, p.amount::text, p.method,
              p.instrument_ref,
              rev.entry_date::text AS reversed_on,
              (SELECT a.detail->>'reason' FROM audit_log a
                WHERE a.society_id = p.society_id AND a.action = 'payment.reverse'
                  AND a.subject_id = p.id::text
                ORDER BY a.at DESC LIMIT 1) AS reversal_reason,
              COALESCE((
                SELECT json_agg(json_build_object(
                         'documentId', a.document_id,
                         'taxInvoiceNo', d.tax_invoice_no,
                         'amount', a.amount,
                         'head', a.head))
                  FROM receipt_allocations a
                  LEFT JOIN billing_documents d ON d.id = a.document_id
                 WHERE a.payment_id = p.id
              ), '[]'::json)::text AS allocations
         FROM payments p JOIN flats f ON f.id = p.flat_id
         LEFT JOIN journal_entries je ON je.id = p.posted_entry_id
         LEFT JOIN journal_entries rev ON rev.id = je.reversed_by
        WHERE p.society_id = $1${filter}
        ORDER BY p.received_on DESC, p.receipt_no DESC
        LIMIT $${params.length}`,
      params,
    );

    return ok({
      payments: result.rows.map(r => ({
        id: r.id,
        receiptNo: r.receipt_no,
        flatNo: r.flat_no,
        receivedOn: r.received_on,
        amountPaise: Number(r.amount),
        method: r.method,
        instrumentRef: r.instrument_ref,
        // A reversed receipt keeps its row and allocations for the history,
        // but settles nothing: the ledger carries the mirror entry.
        allocations: r.reversed_on === null ? JSON.parse(r.allocations) : [],
        reversed: r.reversed_on === null ? null : { on: r.reversed_on, reason: r.reversal_reason },
      })),
    });
  });

  /**
   * Reverses a posted receipt by a mirror entry. The payment row and its
   * allocations stay; what changes is the ledger, which is why a bounced
   * cheque or a wrong receipt leaves a visible history rather than a gap.
   */
  const reverseReceipt = async (
    tx: Queryable, principal: Principal,
    input: { paymentId: string; on: string; reason: string; requestId: string },
  ): Promise<{ receiptNo: string; reversalEntryId: string }> => {
    const found = await tx.query<{ receipt_no: string; posted_entry_id: string | null }>(
      'SELECT receipt_no, posted_entry_id FROM payments WHERE id = $1 AND society_id = $2',
      [input.paymentId, principal.societyId],
    );
    const payment = found.rows[0];
    if (payment === undefined) throw notFound('That payment');
    if (payment.posted_entry_id === null) throw conflict('That payment was never posted.');
    const reversalId = await reverseEntry(tx, {
      societyId: principal.societyId,
      entryId: payment.posted_entry_id,
      date: input.on,
      reason: `Reversal of receipt ${payment.receipt_no}: ${input.reason}`,
      postedBy: principal.userId,
      postedByLabel: principal.email,
    });
    await audit(tx, {
      societyId: principal.societyId,
      actorUser: principal.userId,
      actorLabel: principal.email,
      action: 'payment.reverse',
      subjectTable: 'payments',
      subjectId: input.paymentId,
      detail: { receiptNo: payment.receipt_no, reason: input.reason, reversalEntryId: reversalId },
      requestId: input.requestId,
    });
    return { receiptNo: payment.receipt_no, reversalEntryId: reversalId };
  };

  const reversePayment = route('POST', '/api/payments/:id/reverse', async (ctx) => {
    const principal = need(ctx, 'payment.reverse');
    const input = ctx.body(v.object({
      on: v.isoDate(),
      reason: v.text({ max: 500 }),
    }));
    const result = await pool.transaction(tx => reverseReceipt(tx, principal, {
      paymentId: ctx.params.id, on: input.on, reason: input.reason, requestId: ctx.requestId,
    }));
    return ok(result);
  });

  // --- receipts and advances, prepared by one person and decided by another ---

  const requestsReady = async (): Promise<void> => {
    if (!(await migrationApplied(pool, '014_receipt_requests.sql'))) {
      throw badRequest(
        'Adding and reversing receipts needs database migration 014. Run docs/neon/014-apply.sql ' +
        'in Neon (societybooks database) once.',
      );
    }
  };

  const listReceiptRequests = route('GET', '/api/receipt-requests', async (ctx) => {
    const principal = who(ctx);
    if (!hasPermission(principal, 'payment.request') && !hasPermission(principal, 'payment.reverse')) {
      requirePermission(principal, 'payment.request');
    }
    if (!(await migrationApplied(pool, '014_receipt_requests.sql'))) return ok({ available: false, requests: [] });
    const rows = await pool.query<{
      id: string; kind: string; flat_no: string | null; receipt_no: string | null; amount_paise: string | null;
      received_on: string | null; effective_on: string | null; method: string | null; instrument_ref: string | null;
      reason: string; requested_by: string; requested_at: string; decided_by: string | null; decided_at: string | null;
      decision: string | null; decision_note: string | null; result_receipt_no: string | null;
    }>(
      `SELECT r.id, r.kind,
              COALESCE(f.flat_no, pf.flat_no) AS flat_no,
              p.receipt_no, COALESCE(r.amount_paise, p.amount)::text AS amount_paise,
              r.received_on::text, r.effective_on::text, r.method, r.instrument_ref, r.reason,
              ru.email AS requested_by, r.requested_at::text,
              du.email AS decided_by, r.decided_at::text, r.decision, r.decision_note,
              rp.receipt_no AS result_receipt_no
         FROM receipt_requests r
         LEFT JOIN flats f ON f.id = r.flat_id
         LEFT JOIN payments p ON p.id = r.payment_id
         LEFT JOIN flats pf ON pf.id = p.flat_id
         LEFT JOIN payments rp ON rp.id = r.result_payment_id
         JOIN users ru ON ru.id = r.requested_by
         LEFT JOIN users du ON du.id = r.decided_by
        WHERE r.society_id = $1
        ORDER BY (r.decision IS NULL) DESC, r.requested_at DESC
        LIMIT 2000`,
      [principal.societyId],
    );
    return ok({
      available: true,
      requests: rows.rows.map(r => ({
        id: r.id, kind: r.kind, flatNo: r.flat_no, receiptNo: r.receipt_no,
        amountPaise: r.amount_paise === null ? null : Number(r.amount_paise),
        receivedOn: r.received_on, effectiveOn: r.effective_on, method: r.method, instrumentRef: r.instrument_ref,
        reason: r.reason, requestedBy: r.requested_by, requestedAt: r.requested_at,
        decidedBy: r.decided_by, decidedAt: r.decided_at, decision: r.decision, decisionNote: r.decision_note,
        resultReceiptNo: r.result_receipt_no,
      })),
    });
  });

  const requestReceipt = route('POST', '/api/receipt-requests', async (ctx) => {
    const principal = need(ctx, 'payment.request');
    await requestsReady();
    const input = ctx.body(v.object({
      kind: v.enumOf(['add', 'reverse'] as const),
      reason: v.text({ max: 500 }),
      flatId: v.uuid().optional(),
      amountPaise: v.paise({ min: 1 }).optional(),
      receivedOn: v.isoDate().optional(),
      method: v.enumOf(['upi', 'neft', 'imps', 'cheque', 'cash', 'nach', 'card'] as const).optional(),
      instrumentRef: v.text({ max: 100 }).optional(),
      bankAccountId: v.uuid().optional(),
      paymentId: v.uuid().optional(),
      effectiveOn: v.isoDate().optional(),
    }));
    if (input.reason.trim().length < 3) throw badRequest('Give the reason, in a few words.');
    if (input.kind === 'add') {
      if (input.flatId === undefined || input.amountPaise === undefined || input.receivedOn === undefined || input.method === undefined) {
        throw badRequest('To add a receipt or advance, give the flat, amount, date received and method.');
      }
    } else if (input.paymentId === undefined || input.effectiveOn === undefined) {
      throw badRequest('To reverse a receipt, choose the receipt and the date of the reversal.');
    }
    const id = await pool.transaction(async (tx) => {
      if (input.kind === 'add') {
        const flat = await tx.query('SELECT 1 FROM flats WHERE id = $1 AND society_id = $2', [input.flatId ?? null, principal.societyId]);
        if (flat.rows[0] === undefined) throw notFound('That flat');
      } else {
        const pay = await tx.query('SELECT 1 FROM payments WHERE id = $1 AND society_id = $2', [input.paymentId ?? null, principal.societyId]);
        if (pay.rows[0] === undefined) throw notFound('That receipt');
        const open = await tx.query(
          `SELECT 1 FROM receipt_requests WHERE payment_id = $1 AND kind = 'reverse'
              AND (decision IS NULL OR decision = 'approved')`, [input.paymentId ?? null]);
        if (open.rows[0] !== undefined) throw conflict('That receipt already has a reversal waiting for a decision, or already reversed.');
      }
      const made = await tx.query<{ id: string }>(
        `INSERT INTO receipt_requests
           (society_id, kind, flat_id, amount_paise, received_on, method, instrument_ref, bank_account_id,
            payment_id, effective_on, reason, requested_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [principal.societyId, input.kind, input.flatId ?? null, input.amountPaise ?? null, input.receivedOn ?? null,
          input.method ?? null, input.instrumentRef ?? null, input.bankAccountId ?? null, input.paymentId ?? null,
          input.effectiveOn ?? null, input.reason.trim(), principal.userId],
      );
      await audit(tx, {
        societyId: principal.societyId, actorUser: principal.userId, actorLabel: principal.email,
        action: 'payment.request', subjectTable: 'receipt_requests', subjectId: made.rows[0].id,
        detail: { kind: input.kind, reason: input.reason }, requestId: ctx.requestId,
      });
      return made.rows[0].id;
    });
    return created({ id, note: 'Prepared. The treasurer has to approve it before anything is posted.' });
  });

  /** Decides one receipt request inside the caller's transaction: posts it, or records the rejection. */
  const decideOneRequest = async (
    tx: Queryable, principal: Principal, id: string, decision: 'approved' | 'rejected', note0: string | undefined, requestId: string,
  ): Promise<string> => {
    const found = await tx.query<{
      kind: string; flat_id: string | null; amount_paise: string | null; received_on: string | null;
      method: string | null; instrument_ref: string | null; bank_account_id: string | null;
      payment_id: string | null; effective_on: string | null; reason: string; requested_by: string; decision: string | null;
    }>(
      `SELECT kind, flat_id, amount_paise::text, received_on::text, method, instrument_ref, bank_account_id,
              payment_id, effective_on::text, reason, requested_by, decision
         FROM receipt_requests WHERE id = $1 AND society_id = $2 FOR UPDATE`,
      [id, principal.societyId],
    );
    const req = found.rows[0];
    if (req === undefined) throw notFound('That request');
    if (req.decision !== null) throw conflict('That request has already been decided.');
    if (req.requested_by === principal.userId) {
      throw new ForbiddenError('You prepared this request, so someone else has to decide it.');
    }
    let resultPaymentId: string | null = null;
    let reversalEntryId: string | null = null;
    let note = decision === 'rejected' ? 'Rejected. Nothing was posted.' : '';
    if (decision === 'approved') {
      if (req.kind === 'add') {
        const flat = await tx.query<{ flat_no: string }>('SELECT flat_no FROM flats WHERE id = $1', [req.flat_id]);
        const named = await namedInvoice(tx, principal.societyId, req.flat_id as string, req.reason);
        const done = await takePayment(tx, principal, {
          flatId: req.flat_id as string, flatNo: flat.rows[0].flat_no,
          amountPaise: Number(req.amount_paise), receivedOn: req.received_on as string, method: req.method as string,
          ...(req.instrument_ref === null ? {} : { instrumentRef: req.instrument_ref }),
          ...(req.bank_account_id === null ? {} : { bankAccountId: req.bank_account_id }),
          ...(named === null ? {} : { againstDocumentId: named }),
        }, `receipt-request:${id}`, requestId);
        resultPaymentId = (done as { paymentId?: string }).paymentId ?? null;
        note = `Approved and recorded as ${(done as { receiptNo?: string }).receiptNo ?? 'a receipt'}.`;
      } else {
        const reversed = await reverseReceipt(tx, principal, {
          paymentId: req.payment_id as string, on: req.effective_on as string, reason: req.reason, requestId: requestId,
        });
        reversalEntryId = reversed.reversalEntryId;
        note = `Approved. Receipt ${reversed.receiptNo} is reversed by a mirror entry; the history stays.`;
      }
    }
    await tx.query(
      `UPDATE receipt_requests SET decided_by = $2, decided_at = now(), decision = $3, decision_note = $4,
              result_payment_id = $5, reversal_entry_id = $6 WHERE id = $1`,
      [id, principal.userId, decision, note0 ?? null, resultPaymentId, reversalEntryId],
    );
    await audit(tx, {
      societyId: principal.societyId, actorUser: principal.userId, actorLabel: principal.email,
      action: 'payment.request.decide', subjectTable: 'receipt_requests', subjectId: id,
      detail: { decision: decision, kind: req.kind }, requestId: requestId,
    });
    return note;
  };

  const decideReceiptRequest = route('POST', '/api/receipt-requests/:id/decide', async (ctx) => {
    const principal = need(ctx, 'payment.reverse');
    await requestsReady();
    const input = ctx.body(v.object({
      decision: v.enumOf(['approved', 'rejected'] as const),
      note: v.text({ max: 500 }).optional(),
    }));
    if (input.decision === 'rejected' && (input.note ?? '').trim().length < 3) {
      throw badRequest('Say why it is rejected.');
    }
    const result = await pool.transaction(tx => decideOneRequest(tx, principal, ctx.params.id, input.decision, input.note, ctx.requestId));
    return ok({ note: result });
  });

  /**
   * Approves (or rejects) many receipt requests at once, such as a bank
   * upload of a month's payments. Each in its own transaction, so one
   * refusal does not undo the rest; stops well inside the time limit and
   * says how many remain, for the screen to call again.
   */
  const decideManyReceiptRequests = route('POST', '/api/receipt-requests/decide-many', async (ctx) => {
    const principal = need(ctx, 'payment.reverse');
    await requestsReady();
    const input = ctx.body(v.object({
      ids: v.array(v.uuid(), { max: 2000 }),
      decision: v.enumOf(['approved', 'rejected'] as const),
      note: v.text({ max: 500 }).optional(),
    }));
    if (input.decision === 'rejected' && (input.note ?? '').trim().length < 3) {
      throw badRequest('Say why they are rejected.');
    }
    const stopAt = Date.now() + BATCH_BUDGET_MS;
    const done: Array<{ id: string; note: string }> = [];
    const failed: Array<{ id: string; why: string }> = [];
    let next = 0;
    for (; next < input.ids.length && Date.now() < stopAt; next += 1) {
      const id = input.ids[next];
      try {
        done.push({ id, note: await pool.transaction(tx => decideOneRequest(tx, principal, id, input.decision, input.note, ctx.requestId)) });
      } catch (err) {
        failed.push({ id, why: err instanceof Error ? err.message : 'failed' });
      }
    }
    if (done.length + failed.length > 0) {
      const rows = await receiptRequestRows(pool, principal.societyId, done.map(d => d.id), failed);
      await sendRunReport({ pool, email: deps.email, log: deps.log }, principal.societyId, {
        title: `Receipts ${input.decision === 'approved' ? 'approved' : 'rejected'} by ${principal.email}${next < input.ids.length ? ` (batch; ${input.ids.length - next} still to do)` : ''}`,
        rows, fileName: `receipts-${isoDateInIndia()}.csv`, actorLabel: principal.email,
      });
    }
    return ok({ done, failed, remaining: input.ids.length - next, remainingIds: input.ids.slice(next) });
  });

  const flatDues = route('GET', '/api/flats/:id/dues', async (ctx) => {
    const principal = who(ctx);
    requireFlatAccess(principal, ctx.params.id, 'invoice.read.any');

    const asAt = asAtOf(ctx);
    const flat = await pool.query<{ flat_no: string }>(
      'SELECT flat_no FROM flats WHERE id = $1 AND society_id = $2',
      [ctx.params.id, principal.societyId],
    );
    if (flat.rows[0] === undefined) throw notFound('That flat');
    const flatNo = flat.rows[0].flat_no;

    const [open, advance, receivable] = await Promise.all([
      outstandingDocuments(pool, { societyId: principal.societyId, flatId: ctx.params.id, asAt }),
      accountBalance(pool, { societyId: principal.societyId, code: A.MEMBER_ADVANCE, party: flatNo, asAt }),
      accountBalance(pool, { societyId: principal.societyId, code: A.MAINTENANCE_RECEIVABLE, party: flatNo, asAt }),
    ]);

    return ok({
      flatNo,
      asAt,
      outstandingPaise: receivable,
      advancePaise: advance,
      // What the member actually owes once an advance on account is applied.
      netPayablePaise: receivable - advance,
      invoices: open,
    });
  });

  // --- money out -----------------------------------------------------------

  /**
   * Statutory withholding rates, in basis points.
   *
   * Here as a documented default rather than a silent constant: 194C is 2% for
   * a company and 1% for an individual or HUF, 194J and 194I are 10%. A bill
   * may override the rate — a lower-deduction certificate is a real thing —
   * and the override is recorded on the bill, which is what the TDS register
   * then reports.
   */
  const TDS_RATE_BPS: Record<string, { company: number; 'individual-or-huf': number }> = {
    '194C': { company: 200, 'individual-or-huf': 100 },
    '194J': { company: 1000, 'individual-or-huf': 1000 },
    '194I': { company: 1000, 'individual-or-huf': 1000 },
  };

  const listVendors = route('GET', '/api/vendors', async (ctx) => {
    const principal = need(ctx, 'report.read');
    const result = await pool.query<{
      id: string; name: string; category: string; pan: string | null; gstin: string | null;
      tds_section: string | null; payee_kind: string | null; bank_last4: string | null;
      active: string; payable: string;
    }>(
      `SELECT v.id, v.name, v.category, v.pan, v.gstin, v.tds_section, v.payee_kind,
              v.bank_last4, v.active::text,
              COALESCE((
                SELECT SUM(p.credit - p.debit)
                  FROM journal_postings p
                 WHERE p.society_id = v.society_id
                   AND p.account_code = $2
                   -- The party on a vendor-payable leg is the vendor's id, not
                   -- its name: a renamed vendor must not orphan its balance.
                   AND p.party = v.id::text
              ), 0)::text AS payable
         FROM vendors v WHERE v.society_id = $1 ORDER BY v.name`,
      [principal.societyId, A.VENDOR_PAYABLE],
    );
    return ok({
      vendors: result.rows.map(r => ({
        id: r.id,
        name: r.name,
        category: r.category,
        pan: r.pan,
        gstin: r.gstin,
        tdsSection: r.tds_section,
        payeeKind: r.payee_kind,
        // Last four only. There is no column here for anything more, and
        // nothing in this system can initiate a bank transfer.
        bankLast4: r.bank_last4,
        active: r.active === 't' || r.active === 'true',
        payablePaise: Number(r.payable),
      })),
    });
  });

  const addVendor = route('POST', '/api/vendors', async (ctx) => {
    const principal = need(ctx, 'vendor.manage');
    const input = ctx.body(v.object({
      name: v.text({ max: 200 }),
      category: v.text({ max: 100 }),
      pan: v.string({ min: 10, max: 10, pattern: /^[A-Z]{5}[0-9]{4}[A-Z]$/, patternName: 'a PAN' }).optional(),
      gstin: v.string({ min: 15, max: 15 }).optional(),
      tdsSection: v.enumOf(['194C', '194J', '194I', 'none'] as const),
      payeeKind: v.enumOf(['company', 'individual-or-huf'] as const),
      bankLast4: v.string({ min: 4, max: 4, pattern: /^[0-9]{4}$/, patternName: 'four digits' }).optional(),
      bankIfsc: v.string({ min: 11, max: 11, pattern: /^[A-Z]{4}0[A-Z0-9]{6}$/, patternName: 'an IFSC' }).optional(),
    }));

    const id = await pool.transaction(async (tx) => {
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO vendors
           (society_id, name, category, pan, gstin, tds_section, payee_kind, bank_last4, bank_ifsc)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING id`,
        [
          principal.societyId, input.name, input.category, input.pan ?? null,
          input.gstin ?? null, input.tdsSection, input.payeeKind,
          input.bankLast4 ?? null, input.bankIfsc ?? null,
        ],
      );
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'vendor.manage',
        subjectTable: 'vendors',
        subjectId: inserted.rows[0].id,
        detail: { name: input.name, tdsSection: input.tdsSection },
        requestId: ctx.requestId,
      });
      return inserted.rows[0].id;
    });
    return created({ id });
  });

  const addVendorBill = route('POST', '/api/vendors/:id/bills', async (ctx) => {
    const principal = need(ctx, 'vendor.manage');
    const input = ctx.body(v.object({
      billNo: v.text({ max: 100 }),
      billDate: v.isoDate(),
      receivedOn: v.isoDate().optional(),
      expenseAccount: v.string({ min: 3, max: 10, pattern: /^[0-9]{4}$/, patternName: 'an account code' }),
      grossPaise: v.paise({ min: 1 }),
      inputGstPaise: v.paise({ min: 0 }).optional(),
      /** Overrides the statutory rate, for a lower-deduction certificate. */
      tdsRateBps: v.int({ min: 0, max: 3000 }).optional(),
    }));

    const result = await pool.transaction(async (tx) => {
      const vendor = await tx.query<{ name: string; tds_section: string | null; payee_kind: string | null }>(
        'SELECT name, tds_section, payee_kind FROM vendors WHERE id = $1 AND society_id = $2',
        [ctx.params.id, principal.societyId],
      );
      const found = vendor.rows[0];
      if (found === undefined) throw notFound('That vendor');

      const section = found.tds_section ?? 'none';
      const kind = found.payee_kind ?? 'company';
      const statutory = section === 'none'
        ? 0
        : TDS_RATE_BPS[section]?.[kind as 'company' | 'individual-or-huf'] ?? 0;
      const rateBps = input.tdsRateBps ?? statutory;
      if (section === 'none' && rateBps > 0) {
        throw badRequest(
          `${found.name} is recorded as not subject to withholding, so a rate cannot be applied. ` +
          `Correct the vendor's TDS section first.`,
        );
      }
      // Withholding is on the value of the service, not on the GST charged on
      // it: CBDT circular 23/2017 excludes GST shown separately on the bill.
      // It was on the whole gross, so every vendor charging GST had 18% more
      // withheld than the law asks, and the TDS register over-stated their
      // credit. Rounded half-up to the paisa by the engine's `percentOf` —
      // this was a truncating Math.floor, so the server and the browser
      // withheld a paisa apart on the same bill.
      const inputGst = input.inputGstPaise ?? 0;
      if (inputGst > input.grossPaise) {
        throw badRequest('The input GST on a bill cannot be more than its gross.');
      }
      const tdsBase = input.grossPaise - inputGst;
      const tds = rateBps === 0 || tdsBase === 0 ? 0 : percentOf(tdsBase, rateBps / 100);
      const net = input.grossPaise - tds;

      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO vendor_bills
           (society_id, vendor_id, bill_no, bill_date, received_on, expense_account,
            gross, input_gst, tds_section, tds_rate_bps, tds_amount, net_payable, state)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'awaiting-approval')
         RETURNING id`,
        [
          principal.societyId, ctx.params.id, input.billNo, input.billDate,
          input.receivedOn ?? null, input.expenseAccount, input.grossPaise,
          input.inputGstPaise ?? 0, section, rateBps, tds, net,
        ],
      );
      const billId = inserted.rows[0].id;

      // Maker-checker again: whoever entered the bill cannot approve it.
      await tx.query(
        `INSERT INTO approvals (society_id, subject_table, subject_id, requested_by)
         VALUES ($1, 'vendor_bills', $2, $3)`,
        [principal.societyId, billId, principal.userId],
      );
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'vendor.bill.enter',
        subjectTable: 'vendor_bills',
        subjectId: billId,
        detail: { billNo: input.billNo, grossPaise: input.grossPaise, tdsPaise: tds, rateBps },
        requestId: ctx.requestId,
      });

      return { id: billId, tdsPaise: tds, netPayablePaise: net, tdsRateBps: rateBps, state: 'awaiting-approval' };
    });

    return created({
      ...result,
      posted: false,
      note: 'Entered for approval. Nothing is in the ledger until the bill is booked.',
    });
  });

  const listVendorBills = route('GET', '/api/vendor-bills', async (ctx) => {
    const principal = need(ctx, 'report.read');
    const state = ctx.query.get('state');
    const params: Array<string | number> = [principal.societyId];
    let filter = '';
    if (state !== null) {
      params.push(state);
      filter = ` AND b.state = $${params.length}`;
    }
    const result = await pool.query<{
      id: string; bill_no: string; vendor: string; bill_date: string; gross: string;
      tds_amount: string; net_payable: string; state: string; expense_account: string;
      paid: string;
    }>(
      `SELECT b.id, b.bill_no, v.name AS vendor, b.bill_date::text, b.gross::text,
              b.tds_amount::text, b.net_payable::text, b.state, b.expense_account,
              COALESCE((SELECT SUM(amount) FROM vendor_payments vp WHERE vp.bill_id = b.id), 0)::text AS paid
         FROM vendor_bills b JOIN vendors v ON v.id = b.vendor_id
        WHERE b.society_id = $1${filter}
        ORDER BY b.bill_date DESC`,
      params,
    );
    return ok({
      bills: result.rows.map(r => ({
        id: r.id,
        billNo: r.bill_no,
        vendor: r.vendor,
        billDate: r.bill_date,
        grossPaise: Number(r.gross),
        tdsPaise: Number(r.tds_amount),
        netPayablePaise: Number(r.net_payable),
        paidPaise: Number(r.paid),
        state: r.state,
        expenseAccount: r.expense_account,
      })),
    });
  });

  const approveVendorBill = route('POST', '/api/vendor-bills/:id/approve', async (ctx) => {
    const principal = need(ctx, 'vendor.bill.approve');

    await pool.transaction(async (tx) => {
      const found = await tx.query<{ state: string; bill_no: string }>(
        'SELECT state, bill_no FROM vendor_bills WHERE id = $1 AND society_id = $2',
        [ctx.params.id, principal.societyId],
      );
      const bill = found.rows[0];
      if (bill === undefined) throw notFound('That bill');
      if (bill.state !== 'awaiting-approval') {
        throw conflict(`That bill is ${bill.state}, so it cannot be approved now.`);
      }

      const decision = await tx.query(
        `UPDATE approvals SET decided_by = $1, decided_at = now(), decision = 'approved'
          WHERE society_id = $2 AND subject_table = 'vendor_bills'
            AND subject_id = $3 AND decision IS NULL`,
        [principal.userId, principal.societyId, ctx.params.id],
      );
      if (decision.rowCount === 0) {
        throw conflict('There is no pending approval request for that bill.');
      }

      await tx.query(
        `UPDATE vendor_bills SET state = 'approved', approved_by = $1 WHERE id = $2`,
        [principal.userId, ctx.params.id],
      );
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'vendor.bill.approve',
        subjectTable: 'vendor_bills',
        subjectId: ctx.params.id,
        detail: { billNo: bill.bill_no },
        requestId: ctx.requestId,
      });
    });

    return ok({
      id: ctx.params.id,
      state: 'approved',
      posted: false,
      note: 'Approved. Still not in the ledger: booking is the next, separate step.',
    });
  });

  const bookVendorBillRoute = route('POST', '/api/vendor-bills/:id/book', async (ctx) => {
    const principal = need(ctx, 'vendor.bill.book');
    const input = ctx.body(v.object({ on: v.isoDate() }));

    const entryId = await pool.transaction(async (tx) => {
      const id = await bookVendorBill(tx, {
        societyId: principal.societyId,
        billId: ctx.params.id,
        on: input.on,
        postedBy: principal.userId,
        postedByLabel: principal.email,
      });
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'vendor.bill.book',
        subjectTable: 'vendor_bills',
        subjectId: ctx.params.id,
        detail: { entryId: id, on: input.on },
        requestId: ctx.requestId,
      });
      return id;
    });

    return ok({
      id: ctx.params.id,
      state: 'booked',
      entryId,
      posted: true,
      note: 'Expense and payable recorded. The bank has not moved: paying is a separate step.',
    });
  });

  const payVendorBill = route('POST', '/api/vendor-bills/:id/pay', async (ctx) => {
    const principal = need(ctx, 'vendor.pay');
    const key = idempotencyKey(ctx);
    const input = ctx.body(v.object({
      amountPaise: v.paise({ min: 1 }),
      paidOn: v.isoDate(),
      method: v.enumOf(['neft', 'rtgs', 'imps', 'upi', 'cheque', 'cash'] as const),
      paymentRef: v.text({ max: 100 }),
      bankAccountId: v.uuid().optional(),
    }));

    const entryId = await pool.transaction(async (tx) => {
      const id = await payVendor(tx, {
        societyId: principal.societyId,
        billId: ctx.params.id,
        amount: input.amountPaise,
        paidOn: input.paidOn,
        method: input.method,
        paymentRef: input.paymentRef,
        idempotencyKey: key,
        bankAccountId: input.bankAccountId ?? null,
        postedBy: principal.userId,
        postedByLabel: principal.email,
      });
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'vendor.pay',
        subjectTable: 'vendor_bills',
        subjectId: ctx.params.id,
        detail: { amountPaise: input.amountPaise, paymentRef: input.paymentRef, entryId: id },
        requestId: ctx.requestId,
      });
      return id;
    });

    return ok({
      entryId,
      posted: true,
      // The distinction the demo collapsed. This records a payment the society
      // made through its own bank; nothing here instructed a bank to pay.
      note:
        'Recorded as paid in the books. No transfer was initiated by this request: there is ' +
        'no banking connection in this system and no credential for one.',
    });
  });

  const remitTdsRoute = route('POST', '/api/tds/:quarter/remit', async (ctx) => {
    const principal = need(ctx, 'tds.remit');
    const key = idempotencyKey(ctx);
    const input = ctx.body(v.object({
      section: v.enumOf(['194C', '194J', '194I'] as const),
      challanNo: v.text({ max: 60 }),
      challanDate: v.isoDate(),
      bankAccountId: v.uuid().optional(),
    }));

    const result = await pool.transaction(async (tx) => {
      const remittance = await remitTds(tx, {
        societyId: principal.societyId,
        section: input.section,
        quarter: ctx.params.quarter,
        challanNo: input.challanNo,
        challanDate: input.challanDate,
        idempotencyKey: key,
        bankAccountId: input.bankAccountId ?? null,
        postedBy: principal.userId,
        postedByLabel: principal.email,
      });
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'tds.remit',
        subjectTable: 'tds_register',
        subjectId: `${input.section}:${ctx.params.quarter}`,
        detail: { amountPaise: remittance.amount, challanNo: input.challanNo },
        requestId: ctx.requestId,
      });
      return remittance;
    });

    return ok({
      ...result,
      note:
        'Recorded against the challan you supplied. Nothing was filed with the income-tax ' +
        'portal: this system has no connection to it.',
    });
  });

  // --- banking -------------------------------------------------------------

  const listBankAccounts = route('GET', '/api/bank-accounts', async (ctx) => {
    const principal = need(ctx, 'report.read');
    const result = await pool.query<{
      id: string; label: string; bank_name: string; account_last4: string; ifsc: string;
      ledger_account: string; purpose: string; active: string; balance: string;
    }>(
      `SELECT b.id, b.label, b.bank_name, b.account_last4, b.ifsc, b.ledger_account,
              b.purpose, b.active::text,
              COALESCE((
                SELECT SUM(p.debit - p.credit) FROM journal_postings p
                 WHERE p.society_id = b.society_id AND p.account_code = b.ledger_account
              ), 0)::text AS balance
         FROM bank_accounts b WHERE b.society_id = $1 ORDER BY b.label`,
      [principal.societyId],
    );
    return ok({
      accounts: result.rows.map(r => ({
        id: r.id,
        label: r.label,
        bankName: r.bank_name,
        accountLast4: r.account_last4,
        ifsc: r.ifsc,
        ledgerAccount: r.ledger_account,
        purpose: r.purpose,
        active: r.active === 't' || r.active === 'true',
        ledgerBalancePaise: Number(r.balance),
      })),
    });
  });

  /**
   * Records one of the society's bank accounts: the bank's name, the last
   * four digits and the IFSC, never the full number (the table has no column
   * for it). Each account is tied to its own ledger code, the operating
   * account to 1000 and the sinking fund account to 1010, so a reconciliation
   * compares one bank with one ledger; a second active account on the same
   * code is refused rather than letting two banks share one balance.
   */
  const addBankAccount = route('POST', '/api/bank-accounts', async (ctx) => {
    const principal = need(ctx, 'settings.manage');
    const input = ctx.body(v.object({
      purpose: v.enumOf(['operating', 'sinking'] as const),
      bankName: v.string({ min: 2, max: 100 }),
      last4: v.string({ pattern: /^[0-9]{4}$/, patternName: 'the last four digits' }),
      ifsc: v.string({ pattern: /^[A-Za-z]{4}0[A-Za-z0-9]{6}$/, patternName: 'an IFSC code' }),
      label: v.string({ min: 2, max: 60 }).optional(),
    }));
    const ledger = input.purpose === 'operating' ? A.BANK_OPERATING : A.BANK_SINKING;
    const label = input.label?.trim()
      || (input.purpose === 'operating' ? 'Operating account' : 'Sinking fund account');

    const id = await pool.transaction(async (tx) => {
      const taken = await tx.query<{ label: string }>(
        'SELECT label FROM bank_accounts WHERE society_id = $1 AND ledger_account = $2 AND active = true',
        [principal.societyId, ledger],
      );
      if (taken.rows[0] !== undefined) {
        throw conflict(
          `"${taken.rows[0].label}" is already the society's ${input.purpose} account. ` +
          'Two banks on one ledger would share one balance and could not be reconciled.',
        );
      }
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO bank_accounts (society_id, label, bank_name, account_last4, ifsc, ledger_account, purpose)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [principal.societyId, label, input.bankName.trim(), input.last4, input.ifsc.toUpperCase(), ledger, input.purpose],
      );
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'bank_account.create',
        subjectTable: 'bank_accounts',
        subjectId: inserted.rows[0].id,
        detail: { label, bankName: input.bankName.trim(), last4: input.last4, ifsc: input.ifsc.toUpperCase(), purpose: input.purpose },
        requestId: ctx.requestId,
      });
      return inserted.rows[0].id;
    });
    return created({ id, label, ledgerAccount: ledger, purpose: input.purpose });
  });

  const importStatement = route('POST', '/api/bank/imports', async (ctx) => {
    const principal = need(ctx, 'bank.import');
    const input = ctx.body(v.object({
      bankAccountId: v.uuid(),
      format: v.enumOf(['csv', 'mt940'] as const),
      filename: v.text({ max: 300 }),
      content: v.text({ max: 900_000 }),
    }));

    let parsed: ReturnType<typeof parseStatement>;
    try {
      parsed = parseStatement(input.format, input.content);
    } catch (err) {
      // What is wrong with the file is the uploader's to fix, and the message
      // says what; it is not a server fault.
      if (err instanceof StatementFormatError) throw badRequest(err.message);
      throw err;
    }
    const digest = sha256(input.content);

    const result = await pool.transaction(async (tx) => {
      const account = await tx.query<{ id: string }>(
        'SELECT id FROM bank_accounts WHERE id = $1 AND society_id = $2',
        [input.bankAccountId, principal.societyId],
      );
      if (account.rows[0] === undefined) throw notFound('That bank account');

      const seen = await tx.query<{ id: string; imported_at: string }>(
        `SELECT id, imported_at::text FROM statement_imports
          WHERE society_id = $1 AND bank_account_id = $2 AND content_sha256 = $3`,
        [principal.societyId, input.bankAccountId, digest],
      );
      if (seen.rows[0] !== undefined) {
        // The same file, byte for byte. Refused rather than re-imported: the
        // transaction-level dedupe would catch most of it, but saying so is
        // more use than silently importing nothing.
        throw conflict(
          `That exact statement was already imported on ${seen.rows[0].imported_at}.`,
        );
      }

      const imported = await tx.query<{ id: string }>(
        `INSERT INTO statement_imports
           (society_id, bank_account_id, format, filename, content_sha256,
            period_from, period_to, rows_total, rows_rejected, imported_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         RETURNING id`,
        [
          principal.societyId, input.bankAccountId, input.format, input.filename, digest,
          parsed.periodFrom ?? null, parsed.periodTo ?? null,
          parsed.transactions.length + parsed.rejected.length,
          parsed.rejected.length, principal.userId,
        ],
      );
      const importId = imported.rows[0].id;

      let inserted = 0;
      let duplicate = 0;
      for (const transaction of parsed.transactions) {
        const row = await tx.query<{ id: string }>(
          `INSERT INTO bank_transactions
             (society_id, bank_account_id, import_id, value_date, narration, reference,
              amount, running_balance, dedupe_key)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (society_id, bank_account_id, dedupe_key) DO NOTHING
           RETURNING id`,
          [
            principal.societyId, input.bankAccountId, importId, transaction.valueDate,
            transaction.narration, transaction.reference ?? null, transaction.amount,
            transaction.runningBalance ?? null, transaction.dedupeKey,
          ],
        );
        if (row.rows[0] === undefined) duplicate += 1;
        else inserted += 1;
      }

      await tx.query(
        `UPDATE statement_imports SET rows_imported = $1, rows_duplicate = $2 WHERE id = $3`,
        [inserted, duplicate, importId],
      );
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'bank.import',
        subjectTable: 'statement_imports',
        subjectId: importId,
        detail: { filename: input.filename, inserted, duplicate, rejected: parsed.rejected.length },
        requestId: ctx.requestId,
      });

      return { importId, inserted, duplicate, rejected: parsed.rejected };
    });

    return created({
      ...result,
      // Importing a statement posts nothing. Matching is what connects a bank
      // line to a receipt, and that is a separate, deliberate act.
      posted: false,
      note: 'Statement lines recorded. Nothing has been posted: matching is the next step.',
    });
  });

  const listBankTransactions = route('GET', '/api/bank/transactions', async (ctx) => {
    const principal = need(ctx, 'report.read');
    const state = ctx.query.get('state') ?? 'unmatched';
    const account = ctx.query.get('bankAccountId');
    const result = await pool.query<{
      id: string; bank_account_id: string; value_date: string; narration: string;
      reference: string | null; amount: string; state: string;
      suggestion: string | null; suggestion_receipt: string | null;
    }>(
      // One row per statement line. A plain join returned the line once per
      // candidate receipt; the lateral join keeps only the closest by date.
      `SELECT t.id, t.bank_account_id, t.value_date::text, t.narration, t.reference,
              t.amount::text, t.state,
              s.id AS suggestion, s.receipt_no AS suggestion_receipt
         FROM bank_transactions t
         LEFT JOIN LATERAL (
                SELECT p.id, p.receipt_no
                  FROM payments p
                 WHERE p.society_id = t.society_id
                   AND p.amount = t.amount
                   AND p.received_on BETWEEN t.value_date - 3 AND t.value_date + 3
                   AND NOT EXISTS (
                         SELECT 1 FROM bank_transactions o
                          WHERE o.matched_payment_id = p.id AND o.state = 'matched')
                 ORDER BY abs(p.received_on - t.value_date), p.received_on
                 LIMIT 1
              ) s ON t.state = 'unmatched'
        WHERE t.society_id = $1 AND t.state = $2
          AND ($3::uuid IS NULL OR t.bank_account_id = $3::uuid)
        ORDER BY t.value_date DESC
        LIMIT 500`,
      [principal.societyId, state, account],
    );
    return ok({
      transactions: result.rows.map(r => ({
        id: r.id,
        bankAccountId: r.bank_account_id,
        valueDate: r.value_date,
        narration: r.narration,
        reference: r.reference,
        amountPaise: Number(r.amount),
        state: r.state,
        // A suggestion, named as one: same amount within three days and not
        // already matched. A human confirms it.
        suggestedPaymentId: r.suggestion,
        suggestedReceiptNo: r.suggestion_receipt,
      })),
    });
  });

  const matchBankTransaction = route('POST', '/api/bank/transactions/:id/match', async (ctx) => {
    const principal = need(ctx, 'bank.match');
    const input = ctx.body(v.object({
      paymentId: v.uuid().optional(),
      vendorPaymentId: v.uuid().optional(),
      suspenseReason: v.text({ max: 300 }).optional(),
    }));
    const chosen = [input.paymentId, input.vendorPaymentId, input.suspenseReason]
      .filter(x => x !== undefined).length;
    if (chosen !== 1) {
      throw badRequest('Send exactly one of paymentId, vendorPaymentId or suspenseReason.');
    }

    await pool.transaction(async (tx) => {
      const found = await tx.query<{ state: string; amount: string }>(
        'SELECT state, amount::text FROM bank_transactions WHERE id = $1 AND society_id = $2',
        [ctx.params.id, principal.societyId],
      );
      const line = found.rows[0];
      if (line === undefined) throw notFound('That bank line');
      if (line.state === 'matched') throw conflict('That line is already matched.');

      if (input.suspenseReason !== undefined) {
        await tx.query(
          `UPDATE bank_transactions SET state = 'suspense', suspense_reason = $1,
                  matched_by = $2, matched_at = now()
            WHERE id = $3`,
          [input.suspenseReason, principal.userId, ctx.params.id],
        );
      } else {
        const table = input.paymentId !== undefined ? 'payments' : 'vendor_payments';
        const id = input.paymentId ?? input.vendorPaymentId;
        const counterpart = await tx.query<{ amount: string }>(
          `SELECT amount::text FROM ${table} WHERE id = $1 AND society_id = $2`,
          [id as string, principal.societyId],
        );
        if (counterpart.rows[0] === undefined) throw notFound('That payment');
        // Signs differ: a member receipt is money in, a vendor payment money
        // out, and the statement line is signed.
        const expected = input.paymentId !== undefined
          ? Number(counterpart.rows[0].amount)
          : -Number(counterpart.rows[0].amount);
        if (expected !== Number(line.amount)) {
          throw conflict(
            `That line is ${formatRupees(Number(line.amount))} and the payment is ` +
            `${formatRupees(expected)}. A match that does not agree on the amount is not a match.`,
          );
        }
        // One payment is one movement on the statement. Matching it to a
        // second line would reconcile money that never arrived twice; the
        // unique index in migration 009 stops a concurrent attempt as well.
        const column = input.paymentId !== undefined ? 'matched_payment_id' : 'matched_vendor_payment_id';
        const already = await tx.query<{ id: string }>(
          `SELECT id FROM bank_transactions
            WHERE ${column} = $1 AND state = 'matched' AND id <> $2 LIMIT 1`,
          [id as string, ctx.params.id],
        );
        if (already.rows[0] !== undefined) {
          throw conflict('That payment is already matched to another statement line.');
        }
        await tx.query(
          `UPDATE bank_transactions
              SET state = 'matched', matched_payment_id = $1, matched_vendor_payment_id = $2,
                  matched_by = $3, matched_at = now()
            WHERE id = $4`,
          [input.paymentId ?? null, input.vendorPaymentId ?? null, principal.userId, ctx.params.id],
        );
      }

      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'bank.match',
        subjectTable: 'bank_transactions',
        subjectId: ctx.params.id,
        detail: { ...input },
        requestId: ctx.requestId,
      });
    });

    return ok({ id: ctx.params.id, matched: input.suspenseReason === undefined });
  });

  const reconcile = route('POST', '/api/bank/reconciliations', async (ctx) => {
    const principal = need(ctx, 'bank.reconcile');
    const input = ctx.body(v.object({
      bankAccountId: v.uuid(),
      asAt: v.isoDate(),
      statementBalancePaise: v.int({ min: -1_000_000_000_000, max: 1_000_000_000_000 }),
    }));

    const result = await pool.transaction(async (tx) => {
      const account = await tx.query<{ ledger_account: string }>(
        'SELECT ledger_account FROM bank_accounts WHERE id = $1 AND society_id = $2',
        [input.bankAccountId, principal.societyId],
      );
      const found = account.rows[0];
      if (found === undefined) throw notFound('That bank account');

      const ledgerBalance = await accountBalance(tx, {
        societyId: principal.societyId,
        code: found.ledger_account,
        asAt: input.asAt,
      });
      const unmatched = await tx.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM bank_transactions
          WHERE society_id = $1 AND bank_account_id = $2 AND value_date <= $3::date
            AND state IN ('unmatched','suggested','suspense')`,
        [principal.societyId, input.bankAccountId, input.asAt],
      );
      const difference = input.statementBalancePaise - ledgerBalance;

      // Signed off only when the difference is zero, and the database enforces
      // that too. A reconciliation that records a difference is a working
      // paper, not a sign-off.
      const signOff = difference === 0;
      await tx.query(
        `INSERT INTO bank_reconciliations
           (society_id, bank_account_id, as_at, statement_balance, ledger_balance,
            unmatched_count, difference, reconciled_by, reconciled_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (society_id, bank_account_id, as_at) DO UPDATE
            SET statement_balance = EXCLUDED.statement_balance,
                ledger_balance = EXCLUDED.ledger_balance,
                unmatched_count = EXCLUDED.unmatched_count,
                difference = EXCLUDED.difference,
                reconciled_by = EXCLUDED.reconciled_by,
                reconciled_at = EXCLUDED.reconciled_at`,
        [
          principal.societyId, input.bankAccountId, input.asAt, input.statementBalancePaise,
          ledgerBalance, Number(unmatched.rows[0]?.count ?? '0'), difference,
          signOff ? principal.userId : null, signOff ? new Date().toISOString() : null,
        ],
      );
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'bank.reconcile',
        subjectTable: 'bank_reconciliations',
        subjectId: input.bankAccountId,
        detail: { asAt: input.asAt, differencePaise: difference, signedOff: signOff },
        requestId: ctx.requestId,
      });

      return {
        asAt: input.asAt,
        statementBalancePaise: input.statementBalancePaise,
        ledgerBalancePaise: ledgerBalance,
        differencePaise: difference,
        unmatchedCount: Number(unmatched.rows[0]?.count ?? '0'),
        signedOff: signOff,
      };
    });

    return ok(result);
  });

  // --- reports -------------------------------------------------------------

  const reportTrialBalance = route('GET', '/api/reports/trial-balance', async (ctx) => {
    const principal = need(ctx, 'report.read');
    return ok(await trialBalance(pool, { societyId: principal.societyId, asAt: asAtOf(ctx) }));
  });

  const reportBalanceSheet = route('GET', '/api/reports/balance-sheet', async (ctx) => {
    const principal = need(ctx, 'report.read');
    return ok(await balanceSheet(pool, { societyId: principal.societyId, asAt: asAtOf(ctx) }));
  });

  const reportIncomeExpenditure = route('GET', '/api/reports/income-expenditure', async (ctx) => {
    const principal = need(ctx, 'report.read');
    const { from, to } = dateRange(ctx);
    return ok(await incomeAndExpenditure(pool, { societyId: principal.societyId, from, to }));
  });

  const reportAgeing = route('GET', '/api/reports/ageing', async (ctx) => {
    const principal = who(ctx);
    const visible = readableFlats(principal, 'report.read');
    if (visible === null) requirePermission(principal, 'report.read');
    else requirePermission(principal, 'invoice.read.own');
    return ok(await ageing(pool, {
      societyId: principal.societyId,
      asAt: asAtOf(ctx),
      flatIds: visible,
    }));
  });

  const reportCollections = route('GET', '/api/reports/collections', async (ctx) => {
    const principal = need(ctx, 'report.read');
    const { from, to } = dateRange(ctx);
    return ok(await collectionSummary(pool, { societyId: principal.societyId, from, to }));
  });

  const reportGst = route('GET', '/api/reports/gst', async (ctx) => {
    const principal = need(ctx, 'report.read');
    const period = ctx.query.get('taxPeriod') ?? today().slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(period)) throw badRequest('taxPeriod must be YYYY-MM.');
    const summary = await gstSummary(pool, { societyId: principal.societyId, taxPeriod: period });
    return ok({
      ...summary,
      filed: false,
      note:
        'A summary of what a return would be built from, cross-checked against the ledger. ' +
        'Nothing has been filed: there is no GSTN connection in this system.',
    });
  });

  const reportTds = route('GET', '/api/reports/tds', async (ctx) => {
    const principal = need(ctx, 'report.read');
    const quarter = ctx.query.get('quarter') ?? tdsQuarter(today());
    return ok(await tdsSummary(pool, { societyId: principal.societyId, quarter }));
  });

  const reportStatement = route('GET', '/api/reports/statement/:flatId', async (ctx) => {
    const principal = who(ctx);
    requireFlatAccess(principal, ctx.params.flatId, 'invoice.read.any');
    const flat = await pool.query<{ flat_no: string }>(
      'SELECT flat_no FROM flats WHERE id = $1 AND society_id = $2',
      [ctx.params.flatId, principal.societyId],
    );
    if (flat.rows[0] === undefined) throw notFound('That flat');
    const to = ctx.query.get('to') ?? today();
    const from = ctx.query.get('from');
    return ok(await memberStatement(pool, {
      societyId: principal.societyId,
      flatNo: flat.rows[0].flat_no,
      to,
      ...(from !== null ? { from } : {}),
    }));
  });

  const readLedger = route('GET', '/api/ledger/entries', async (ctx) => {
    const principal = need(ctx, 'ledger.read');
    const { from, to } = dateRange(ctx);
    const result = await pool.query<{
      id: string; entry_ref: string; entry_date: string; narration: string;
      source_kind: string; source_ref: string | null; total_debit: string;
      reversal_of: string | null; reversed_by: string | null; posted_by_label: string;
      legs: string;
    }>(
      `SELECT e.id, e.entry_ref, e.entry_date::text, e.narration, e.source_kind, e.source_ref,
              e.total_debit::text, e.reversal_of, e.reversed_by, e.posted_by_label,
              COALESCE((
                SELECT json_agg(json_build_object(
                         'accountCode', p.account_code, 'debit', p.debit, 'credit', p.credit,
                         'party', p.party, 'docRef', p.doc_ref, 'memo', p.memo)
                       ORDER BY p.id)
                  FROM journal_postings p WHERE p.entry_id = e.id
              ), '[]'::json)::text AS legs
         FROM journal_entries e
        WHERE e.society_id = $1 AND e.entry_date >= $2::date AND e.entry_date <= $3::date
        ORDER BY e.entry_date, e.posted_at
        LIMIT 1000`,
      [principal.societyId, from, to],
    );
    return ok({
      from,
      to,
      entries: result.rows.map(r => ({
        id: r.id,
        entryRef: r.entry_ref,
        date: r.entry_date,
        narration: r.narration,
        sourceKind: r.source_kind,
        sourceRef: r.source_ref,
        amountPaise: Number(r.total_debit),
        reversalOf: r.reversal_of,
        reversedBy: r.reversed_by,
        postedBy: r.posted_by_label,
        legs: JSON.parse(r.legs),
      })),
    });
  });

  const readAuditTrail = route('GET', '/api/audit', async (ctx) => {
    const principal = need(ctx, 'audit.read');
    const action = ctx.query.get('action');
    const subjectId = ctx.query.get('subjectId');
    const rows = await readAudit(pool, {
      societyId: principal.societyId,
      limit: Math.min(Number(ctx.query.get('limit') ?? 200), 1000),
      ...(action !== null ? { action } : {}),
      ...(subjectId !== null ? { subjectId } : {}),
    });
    return ok({ entries: rows });
  });

  // --- helpdesk ------------------------------------------------------------

  const createTicket = route('POST', '/api/tickets', async (ctx) => {
    const principal = need(ctx, 'ticket.create');
    const input = ctx.body(v.object({
      flatId: v.uuid(),
      category: v.string({ min: 2, max: 40 }),
      description: v.text({ max: 4000 }),
      priority: v.enumOf(['emergency', 'high', 'normal', 'low'] as const),
    }));
    requireFlatAccess(principal, input.flatId, 'ticket.read.any');
    if (input.description.trim() === '') throw badRequest('A ticket needs a description.');

    const result = await pool.transaction(async (tx) => {
      const category = await tx.query<{ sla_hours: string }>(
        'SELECT sla_hours::text FROM ticket_categories WHERE society_id = $1 AND key = $2',
        [principal.societyId, input.category],
      );
      const found = category.rows[0];
      if (found === undefined) throw badRequest(`"${input.category}" is not a ticket category.`);

      const ticketNo = await allocateNumber(
        tx,
        { societyId: principal.societyId, kind: 'ticket' },
        async () => {
          const next = await tx.query<{ next: string }>(
            `SELECT COALESCE(MAX(substring(ticket_no from '-([0-9]+)$')::int), 0) + 1 AS next
               FROM tickets WHERE society_id = $1`,
            [principal.societyId],
          );
          return `TKT-${String(next.rows[0].next).padStart(5, '0')}`;
        },
      );

      const inserted = await tx.query<{ id: string; due_at: string }>(
        `INSERT INTO tickets
           (society_id, ticket_no, flat_id, raised_by, category, description, priority, due_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7, now() + ($8 || ' hours')::interval)
         RETURNING id, due_at::text`,
        [
          principal.societyId, ticketNo, input.flatId, principal.userId, input.category,
          input.description, input.priority, found.sla_hours,
        ],
      );
      await tx.query(
        `INSERT INTO ticket_events (ticket_id, actor_user, actor_label, to_state, note)
         VALUES ($1,$2,$3,'open','Raised')`,
        [inserted.rows[0].id, principal.userId, principal.email],
      );
      return { id: inserted.rows[0].id, ticketNo, dueAt: inserted.rows[0].due_at };
    });

    return created(result);
  });

  const listTickets = route('GET', '/api/tickets', async (ctx) => {
    const principal = who(ctx);
    const visible = readableFlats(principal, 'ticket.read.any');
    if (visible === null) requirePermission(principal, 'ticket.read.any');
    else requirePermission(principal, 'ticket.read.own');

    const params: Array<string | number> = [principal.societyId];
    let filter = '';
    if (visible !== null) {
      if (visible.length === 0) return ok({ tickets: [] });
      filter = ` AND t.flat_id IN (${visible.map(id => {
        params.push(id);
        return `$${params.length}`;
      }).join(',')})`;
    }

    const result = await pool.query<{
      id: string; ticket_no: string; flat_no: string | null; category: string;
      description: string; priority: string; state: string; raised_at: string;
      due_at: string; resolved_at: string | null; overdue: string;
    }>(
      `SELECT t.id, t.ticket_no, f.flat_no, t.category, t.description, t.priority, t.state,
              t.raised_at::text, t.due_at::text, t.resolved_at::text,
              (t.resolved_at IS NULL AND t.due_at < now())::text AS overdue
         FROM tickets t LEFT JOIN flats f ON f.id = t.flat_id
        WHERE t.society_id = $1${filter}
        ORDER BY t.raised_at DESC
        LIMIT 500`,
      params,
    );
    return ok({
      tickets: result.rows.map(r => ({
        id: r.id,
        ticketNo: r.ticket_no,
        flatNo: r.flat_no,
        category: r.category,
        description: r.description,
        priority: r.priority,
        state: r.state,
        raisedAt: r.raised_at,
        dueAt: r.due_at,
        resolvedAt: r.resolved_at,
        // Derived from the clock and the SLA, not a stored flag that someone
        // has to remember to update.
        breachingSla: r.overdue === 't' || r.overdue === 'true',
      })),
    });
  });

  const assignTicket = route('POST', '/api/tickets/:id/assign', async (ctx) => {
    const principal = need(ctx, 'ticket.assign');
    const input = ctx.body(v.object({
      userId: v.uuid().optional(),
      vendorId: v.uuid().optional(),
      note: v.text({ max: 500 }).optional(),
    }));
    if ((input.userId === undefined) === (input.vendorId === undefined)) {
      throw badRequest('Assign to exactly one of a user or a vendor.');
    }

    await pool.transaction(async (tx) => {
      const found = await tx.query<{ state: string }>(
        'SELECT state FROM tickets WHERE id = $1 AND society_id = $2',
        [ctx.params.id, principal.societyId],
      );
      const ticket = found.rows[0];
      if (ticket === undefined) throw notFound('That ticket');
      if (ticket.state === 'closed') throw conflict('That ticket is closed.');

      await tx.query(
        `UPDATE tickets SET state = 'assigned', assigned_to_user = $1, assigned_to_vendor = $2
          WHERE id = $3`,
        [input.userId ?? null, input.vendorId ?? null, ctx.params.id],
      );
      await tx.query(
        `INSERT INTO ticket_events (ticket_id, actor_user, actor_label, from_state, to_state, note)
         VALUES ($1,$2,$3,$4,'assigned',$5)`,
        [ctx.params.id, principal.userId, principal.email, ticket.state, input.note ?? 'Assigned'],
      );
    });

    return ok({ id: ctx.params.id, state: 'assigned' });
  });

  const resolveTicket = route('POST', '/api/tickets/:id/resolve', async (ctx) => {
    const principal = need(ctx, 'ticket.resolve');
    const input = ctx.body(v.object({
      resolution: v.text({ max: 2000 }),
      costPaise: v.paise({ min: 0 }).optional(),
    }));
    if (input.resolution.trim() === '') throw badRequest('A resolution needs a note.');

    await pool.transaction(async (tx) => {
      const found = await tx.query<{ state: string }>(
        'SELECT state FROM tickets WHERE id = $1 AND society_id = $2',
        [ctx.params.id, principal.societyId],
      );
      const ticket = found.rows[0];
      if (ticket === undefined) throw notFound('That ticket');
      if (ticket.state === 'resolved' || ticket.state === 'confirmed' || ticket.state === 'closed') {
        throw conflict(`That ticket is already ${ticket.state}.`);
      }

      await tx.query(
        `UPDATE tickets
            SET state = 'resolved', resolved_at = now(), resolution_note = $1, cost = $2
          WHERE id = $3`,
        [input.resolution, input.costPaise ?? null, ctx.params.id],
      );
      await tx.query(
        `INSERT INTO ticket_events (ticket_id, actor_user, actor_label, from_state, to_state, note)
         VALUES ($1,$2,$3,$4,'resolved',$5)`,
        [ctx.params.id, principal.userId, principal.email, ticket.state, input.resolution],
      );
    });

    return ok({
      id: ctx.params.id,
      state: 'resolved',
      // The resident confirms. A ticket the staff closed on their own is not
      // evidence that the problem is gone.
      note: 'Marked resolved. It closes when the resident confirms.',
    });
  });

  const confirmTicket = route('POST', '/api/tickets/:id/confirm', async (ctx) => {
    const principal = need(ctx, 'ticket.confirm.own');
    const input = ctx.body(v.object({
      satisfied: v.boolean(),
      satisfaction: v.int({ min: 1, max: 5 }).optional(),
      note: v.text({ max: 1000 }).optional(),
    }));

    const result = await pool.transaction(async (tx) => {
      const found = await tx.query<{ state: string; flat_id: string | null; reopened_count: string }>(
        'SELECT state, flat_id, reopened_count::text FROM tickets WHERE id = $1 AND society_id = $2',
        [ctx.params.id, principal.societyId],
      );
      const ticket = found.rows[0];
      if (ticket === undefined) throw notFound('That ticket');
      if (ticket.flat_id !== null) {
        requireFlatAccess(principal, ticket.flat_id, 'ticket.read.any');
      }
      if (ticket.state !== 'resolved') {
        throw conflict(`That ticket is ${ticket.state}; only a resolved ticket can be confirmed.`);
      }

      if (input.satisfied) {
        await tx.query(
          `UPDATE tickets SET state = 'confirmed', confirmed_at = now(), satisfaction = $1
            WHERE id = $2`,
          [input.satisfaction ?? null, ctx.params.id],
        );
      } else {
        // Reopened, with the count kept: a ticket resolved three times and
        // reopened three times is a different story from one resolved once.
        await tx.query(
          `UPDATE tickets
              SET state = 'reopened', resolved_at = NULL, resolution_note = NULL,
                  reopened_count = reopened_count + 1
            WHERE id = $1`,
          [ctx.params.id],
        );
      }
      await tx.query(
        `INSERT INTO ticket_events (ticket_id, actor_user, actor_label, from_state, to_state, note)
         VALUES ($1,$2,$3,'resolved',$4,$5)`,
        [
          ctx.params.id, principal.userId, principal.email,
          input.satisfied ? 'confirmed' : 'reopened',
          input.note ?? (input.satisfied ? 'Confirmed by resident' : 'Reopened by resident'),
        ],
      );
      return input.satisfied ? 'confirmed' : 'reopened';
    });

    return ok({ id: ctx.params.id, state: result });
  });

  // --- financial periods ---------------------------------------------------

  const closePeriod = route('POST', '/api/periods/:period/close', async (ctx) => {
    const principal = need(ctx, 'period.close');
    const period = ctx.params.period;
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw badRequest('A period is YYYY-MM.');

    const result = await pool.transaction(async (tx) => {
      const lastDay = new Date(Date.UTC(
        Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0,
      )).toISOString().slice(0, 10);

      // The trial balance it closes on, recorded. The CHECK on the table
      // refuses a close whose two sides do not agree, so a period cannot be
      // closed over a ledger that does not tie.
      const tb = await trialBalance(tx, {
        societyId: principal.societyId,
        asAt: lastDay,
      });
      if (!tb.tiesOut) {
        throw conflict(
          `The trial balance to ${lastDay} does not tie: ${tb.totalDebit} debit against ` +
          `${tb.totalCredit} credit. A period cannot be closed over that.`,
        );
      }

      await tx.query(
        `INSERT INTO financial_periods
           (society_id, period, starts_on, ends_on, state, closed_by, closed_at,
            trial_balance_debit, trial_balance_credit)
         VALUES ($1,$2,$3,$4,'closed',$5, now(), $6, $7)
         ON CONFLICT (society_id, period) DO UPDATE
            SET state = 'closed', closed_by = EXCLUDED.closed_by, closed_at = now(),
                trial_balance_debit = EXCLUDED.trial_balance_debit,
                trial_balance_credit = EXCLUDED.trial_balance_credit`,
        [
          principal.societyId, period, `${period}-01`, lastDay, principal.userId,
          tb.totalDebit, tb.totalCredit,
        ],
      );
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'period.close',
        subjectTable: 'financial_periods',
        subjectId: period,
        detail: { trialBalanceDebit: tb.totalDebit, trialBalanceCredit: tb.totalCredit },
        requestId: ctx.requestId,
      });
      return { period, closedOn: lastDay, trialBalancePaise: tb.totalDebit };
    });

    return ok({
      ...result,
      note: 'Closed. The database now refuses any posting dated in that period.',
    });
  });

  const reopenPeriod = route('POST', '/api/periods/:period/reopen', async (ctx) => {
    const principal = need(ctx, 'period.reopen');
    const input = ctx.body(v.object({ reason: v.text({ max: 500 }) }));
    if (input.reason.trim() === '') throw badRequest('Reopening a period needs a reason.');

    await pool.transaction(async (tx) => {
      const updated = await tx.query(
        `UPDATE financial_periods
            SET state = 'reopened', reopened_by = $1, reopened_reason = $2
          WHERE society_id = $3 AND period = $4 AND state = 'closed'`,
        [principal.userId, input.reason, principal.societyId, ctx.params.period],
      );
      if (updated.rowCount === 0) {
        throw conflict(`${ctx.params.period} is not a closed period.`);
      }
      await audit(tx, {
        societyId: principal.societyId,
        actorUser: principal.userId,
        actorLabel: principal.email,
        action: 'period.reopen',
        subjectTable: 'financial_periods',
        subjectId: ctx.params.period,
        detail: { reason: input.reason },
        requestId: ctx.requestId,
      });
    });

    return ok({ period: ctx.params.period, state: 'reopened' });
  });

  const listPeriods = route('GET', '/api/periods', async (ctx) => {
    const principal = need(ctx, 'report.read');
    const result = await pool.query<{
      period: string; state: string; closed_at: string | null;
      trial_balance_debit: string | null; reopened_reason: string | null;
    }>(
      `SELECT period, state, closed_at::text, trial_balance_debit::text, reopened_reason
         FROM financial_periods WHERE society_id = $1 ORDER BY period DESC`,
      [principal.societyId],
    );
    return ok({
      periods: result.rows.map(r => ({
        period: r.period,
        state: r.state,
        closedAt: r.closed_at,
        trialBalancePaise: r.trial_balance_debit === null ? null : Number(r.trial_balance_debit),
        reopenedReason: r.reopened_reason,
      })),
    });
  });

  // --- scheduled work ------------------------------------------------------

  const listJobs = route('GET', '/api/jobs', async (ctx) => {
    const principal = need(ctx, 'report.read');
    const result = await pool.query<{
      id: string; kind: string; run_key: string; scheduled_for: string; state: string;
      attempts: string; max_attempts: string; next_attempt_at: string | null;
      last_error: string | null; result: string | null; finished_at: string | null;
    }>(
      `SELECT id, kind, run_key, scheduled_for::text, state, attempts::text,
              max_attempts::text, next_attempt_at::text, last_error, result::text,
              finished_at::text
         FROM scheduled_jobs
        WHERE society_id = $1
        ORDER BY scheduled_for DESC
        LIMIT 200`,
      [principal.societyId],
    );
    return ok({
      jobs: result.rows.map(r => ({
        id: r.id,
        kind: r.kind,
        runKey: r.run_key,
        scheduledFor: r.scheduled_for,
        state: r.state,
        attempts: Number(r.attempts),
        maxAttempts: Number(r.max_attempts),
        nextAttemptAt: r.next_attempt_at,
        // Kept and shown. A job that failed five times and gave up is
        // something the committee needs to see, not something to hide.
        lastError: r.last_error,
        result: r.result === null ? null : JSON.parse(r.result),
        finishedAt: r.finished_at,
      })),
    });
  });

  const scheduleJob = route('POST', '/api/jobs', async (ctx) => {
    const input = ctx.body(v.object({
      kind: v.enumOf(['monthly-billing', 'due-date-conversion', 'notification-dispatch'] as const),
      runKey: v.string({ min: 3, max: 120 }),
      scheduledFor: v.isoDate(),
      payload: v.json({ maxBytes: 4000 }),
    }));
    // A job does what its kind does, so it needs the permission that work
    // needs when done by hand. Scheduling a conversion with `billing.run`
    // would otherwise turn proformas into tax invoices without the treasurer.
    const principal = need(ctx, input.kind === 'due-date-conversion' ? 'billing.convert' : 'billing.run');
    const payload = input.payload;
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw badRequest('payload must be an object.');
    }
    const fields = payload as Record<string, unknown>;
    for (const name of ['on', 'issuedOn'] as const) {
      const value = fields[name];
      if (value === undefined) continue;
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        throw badRequest(`payload.${name} must be a date as YYYY-MM-DD.`);
      }
    }
    if (input.kind === 'due-date-conversion' && typeof fields.on === 'string' && fields.on > today()) {
      // Conversion is for bills whose due date has passed. A date in the
      // future would convert bills that are not yet due.
      throw badRequest('payload.on cannot be after today.');
    }

    const result = await pool.transaction(async (tx) => {
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO scheduled_jobs (society_id, kind, run_key, scheduled_for, payload)
         VALUES ($1,$2,$3,$4::date,$5::jsonb)
         ON CONFLICT (society_id, kind, run_key) DO NOTHING
         RETURNING id`,
        [
          principal.societyId, input.kind, input.runKey, input.scheduledFor,
          JSON.stringify({ ...(input.payload as Record<string, unknown>), requestedBy: principal.userId }),
        ],
      );
      if (inserted.rows[0] === undefined) {
        // The business key already exists, so the work is already scheduled or
        // already done. Saying so is the right answer to a double submit.
        throw conflict(`${input.kind} is already scheduled for ${input.runKey}.`);
      }
      return inserted.rows[0].id;
    });

    return created({ id: result, kind: input.kind, runKey: input.runKey });
  });

  return [
    health, databaseReport,
    requestCode, verifyCode, passwordSignIn, signOut, me, changePassword,
    listFlats, flatDues,
    getSettings, putSetting, approveSetting,
    listRates, addRate, approveRate,
    billingRun, listBillingDocuments, approveDocument, releaseDocument, convertDocument,
    taxInvoiceQueue, approveTaxInvoices, resendTaxInvoice, previewPeriodTaxInvoiceEmail, listQuickMessages, saveQuickMessages,
    periodTaxInvoices, generatePeriodTaxInvoices, sendPeriodTaxInvoices,
    reissuePlan, reissueSamplePdf, reissueRun, reissueMap,
    cancelDocument, cancelUnsentPeriod,
    recordPayment, importPayments, listPayments, reversePayment,
    camUpload, arrearsCheck, emailReportNow, listReceiptRequests, requestReceipt, decideReceiptRequest, decideManyReceiptRequests, documentDispatches,
    listVendors, addVendor, addVendorBill, listVendorBills, approveVendorBill,
    bookVendorBillRoute, payVendorBill, remitTdsRoute,
    listBankAccounts, addBankAccount, importStatement, listBankTransactions, matchBankTransaction, reconcile,
    reportTrialBalance, reportBalanceSheet, reportIncomeExpenditure, reportAgeing,
    reportCollections, reportGst, reportTds, reportStatement, readLedger, readAuditTrail,
    createTicket, listTickets, assignTicket, resolveTicket, confirmTicket,
    closePeriod, reopenPeriod, listPeriods,
    listJobs, scheduleJob,
  ];
}
