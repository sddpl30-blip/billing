/**
 * The operator's door: what an automated assistant (Claude) uses to look after
 * the deployment without a browser session.
 *
 * Closed unless OPS_TOKEN is set (at least 32 characters). The token goes in
 * `Authorization: Bearer …`; there are no cookies here, so CSRF does not
 * apply, and the comparison is constant-time.
 *
 *   GET  /api/ops/status — build, database reachability and connection
 *        security, schema version, job and e-mail queue counts.
 *   POST /api/ops/sql    — one statement, `{ sql, params?, write? }`.
 *        Without `write` it runs in a READ ONLY transaction, so it cannot
 *        change anything whatever the SQL says. With `write: true` it commits,
 *        but only when OPS_ALLOW_WRITE=true on the deployment: the owner keeps
 *        a switch that needs no code change. `script: true` (write only) runs a
 *        multi-statement script such as a docs/neon/*-apply.sql file.
 *   POST /api/ops/settle-named-invoices — `{ societyId, apply? }`. Receipts
 *        whose request names an invoice, set against that invoice (see
 *        settleNamed.ts). Without `apply` it is a dry run that writes nothing;
 *        with it, OPS_ALLOW_WRITE must be on. Call again while `remaining`.
 *
 * Every write is recorded in audit_log as `ops.sql` with the statement, so a
 * change made through this door is as visible as one made on a screen. Reads
 * are logged, not audited.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { route, type RouteDefinition } from './http';
import type { PgPool, PgConnection, Queryable, QueryResult } from './pg';
import type { Config } from './config';
import type { Logger } from './logger';
import { EXPECTED_SCHEMA_VERSION } from './schemaVersion';
import { settleNamedInvoices } from './settleNamed';

export interface OpsDependencies {
  readonly pool: PgPool;
  readonly config: Config;
  readonly log: Logger;
}

const MAX_ROWS = 500;
const STATEMENT_TIMEOUT_MS = 20_000;
const MAX_SQL_CHARS = 200_000;

const bearer = (header: string | string[] | undefined): string | null => {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  return match === null ? null : match[1].trim();
};

/** Hashing first makes the lengths equal, so timingSafeEqual never throws. */
const matches = (presented: string, expected: string): boolean => {
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
};

type Param = string | number | boolean | null;

export function createOpsRoutes(deps: OpsDependencies): RouteDefinition[] {
  const { pool, config, log } = deps;

  /** Null when the caller may proceed, otherwise the reply. 404 when closed. */
  const refuse = (header: string | string[] | undefined) => {
    if (config.opsToken === null && config.opsTokenProblem !== null) {
      return { status: 503, body: { error: 'ops_misconfigured', message: config.opsTokenProblem } };
    }
    if (config.opsToken === null) {
      return { status: 404, body: { error: 'not_found', message: 'Not found.' } };
    }
    const presented = bearer(header);
    if (presented === null || !matches(presented, config.opsToken)) {
      log.warn('an ops call was refused', { presented: presented === null ? 'nothing' : 'a token' });
      return { status: 401, body: { error: 'unauthenticated', message: 'Not the operator.' } };
    }
    return null;
  };

  const status = route('GET', '/api/ops/status', async (ctx) => {
    const refusal = refuse(ctx.headers.authorization);
    if (refusal !== null) return refusal;

    const started = Date.now();
    let database: Record<string, unknown>;
    try {
      const r = await pool.query<{ version: string | null; now: string }>(
        `SELECT (SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1) AS version,
                now()::text AS now`,
      );
      const queues = await pool.query<{ kind: string; state: string; n: string }>(
        `SELECT 'job' AS kind, state, COUNT(*)::text AS n FROM scheduled_jobs GROUP BY state
         UNION ALL
         SELECT channel, state, COUNT(*)::text FROM notifications GROUP BY channel, state`,
      ).catch(() => ({ rows: [] as Array<{ kind: string; state: string; n: string }> }));
      const security = pool.connectionSecurity;
      database = {
        reachable: true,
        latencyMs: Date.now() - started,
        serverTime: r.rows[0]?.now ?? null,
        schemaVersion: r.rows[0]?.version ?? null,
        expectedSchemaVersion: EXPECTED_SCHEMA_VERSION,
        security,
        queues: queues.rows.map(q => ({ kind: q.kind, state: q.state, count: Number(q.n) })),
      };
    } catch (err) {
      database = { reachable: false, error: err instanceof Error ? err.message : String(err) };
    }

    return {
      status: 200,
      body: {
        build: {
          commit: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
          ref: process.env.VERCEL_GIT_COMMIT_REF ?? null,
          env: process.env.VERCEL_ENV ?? null,
        },
        mode: config.mode,
        writeEnabled: config.opsAllowWrite,
        database,
        connection: pool.describe,
        pool: pool.stats,
      },
    };
  });

  const sql = route('POST', '/api/ops/sql', async (ctx) => {
    const refusal = refuse(ctx.headers.authorization);
    if (refusal !== null) return refusal;

    const body = ctx.rawBody as Record<string, unknown> | null;
    const text = typeof body?.sql === 'string' ? body.sql : '';
    const write = body?.write === true;
    const script = body?.script === true;
    const rawParams = body?.params ?? [];
    if (text.trim() === '' || text.length > MAX_SQL_CHARS) {
      return { status: 400, body: { error: 'bad_request', message: 'sql must be a non-empty string.' } };
    }
    if (!Array.isArray(rawParams) || !rawParams.every(p =>
      p === null || ['string', 'number', 'boolean'].includes(typeof p))) {
      return { status: 400, body: { error: 'bad_request', message: 'params must be an array of scalars.' } };
    }
    if (script && (!write || rawParams.length > 0)) {
      return { status: 400, body: { error: 'bad_request', message: 'script needs write: true and no params.' } };
    }
    if (write && !config.opsAllowWrite) {
      return {
        status: 403,
        body: { error: 'write_disabled', message: 'Writes are off. Set OPS_ALLOW_WRITE=true on the deployment.' },
      };
    }
    const params = rawParams as Param[];
    const digest = createHash('sha256').update(text).digest('hex').slice(0, 16);
    log.info('ops sql', { write, script, digest, requestId: ctx.requestId });

    try {
      const result = await pool.transaction(async (tx) => {
        if (!write) await tx.query('SET TRANSACTION READ ONLY');
        await tx.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
        const r: QueryResult = script
          ? await (tx as unknown as PgConnection).simple(text)
          : await tx.query(text, params);
        if (write) await recordWrite(tx, text, params, r.rowCount, ctx.requestId);
        return r;
      });
      const rows = result.rows;
      return {
        status: 200,
        body: {
          write,
          command: result.command,
          rowCount: result.rowCount,
          rows: rows.slice(0, MAX_ROWS),
          truncated: rows.length > MAX_ROWS,
        },
      };
    } catch (err) {
      const e = err as { message?: string; code?: string; detail?: string };
      return {
        status: 400,
        body: { error: 'sql_error', message: e.message ?? String(err), code: e.code ?? null, detail: e.detail ?? null },
      };
    }
  });

  const settle = route('POST', '/api/ops/settle-named-invoices', async (ctx) => {
    const refusal = refuse(ctx.headers.authorization);
    if (refusal !== null) return refusal;
    const body = ctx.rawBody as Record<string, unknown> | null;
    const societyId = typeof body?.societyId === 'string' ? body.societyId : '';
    const apply = body?.apply === true;
    if (!/^[0-9a-f-]{36}$/i.test(societyId)) {
      return { status: 400, body: { error: 'bad_request', message: 'societyId must be a society id.' } };
    }
    if (apply && !config.opsAllowWrite) {
      return {
        status: 403,
        body: { error: 'write_disabled', message: 'Writes are off. Set OPS_ALLOW_WRITE=true on the deployment.' },
      };
    }
    log.info('ops settle-named-invoices', { societyId, apply, requestId: ctx.requestId });
    const run = await settleNamedInvoices(pool, {
      societyId, apply, label: 'ops (Claude)', requestId: ctx.requestId, budgetMs: 25_000,
    });
    return { status: 200, body: { apply, ...run } };
  });

  return [
    { ...status, authenticated: false, csrfExempt: true },
    { ...sql, authenticated: false, csrfExempt: true },
    { ...settle, authenticated: false, csrfExempt: true },
  ];
}

/** One audit row per write, against every society. */
async function recordWrite(
  tx: Queryable, text: string, params: readonly Param[], rowCount: number | null, requestId: string,
): Promise<void> {
  await tx.query(
    `INSERT INTO audit_log (society_id, actor_user, actor_label, action, subject_table, detail, request_id)
     SELECT id, NULL, 'ops (Claude)', 'ops.sql', NULL, $1::jsonb, $2
       FROM societies`,
    [JSON.stringify({ sql: text.slice(0, 20_000), params, rowCount }), requestId],
  );
}
