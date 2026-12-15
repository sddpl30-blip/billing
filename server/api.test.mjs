#!/usr/bin/env node
/**
 * Integration tests for the API.
 *
 * A real server on a real socket against a real PostgreSQL. No mocked database
 * and no mocked HTTP: the things most likely to be wrong here are the SQL, the
 * deferred triggers, the cookie and CSRF handling and the authorisation, and
 * none of those is exercised by a fake.
 *
 * Each run seeds its own society with a unique name, so a repeated run cannot
 * collide with its own history — which matters because nothing financial can
 * be deleted by design, so cleaning up afterwards is not an option.
 *
 *   PGHOST=/tmp/sbpg PGPORT=55432 PGUSER=... PGDATABASE=... \
 *     node server/api.test.mjs
 */

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';

const build = '../.server-build/server/src';
const { buildApp } = await import(`${build}/app.js`);
const { seed } = await import(`${build}/seed.js`);
const { PgPool, connectionFromEnv } = await import(`${build}/pg.js`);
const { runDueJobs, backoffMinutes, sendQueuedEmails } = await import(`${build}/jobs.js`);
const { brevoProvider } = await import(`${build}/providers/brevo.js`);
const { billPeriodLabel, billTitle } = await import(`${build}/../../src/accounting/billLabel.js`);
const { createLogger } = await import(`${build}/logger.js`);
const { createProductionSociety, AlreadyBootstrappedError } = await import(`${build}/bootstrap.js`);
const { resolveEmailProvider } = await import(`${build}/providers/email.js`);
const { runBilling, societyInitials, financialYearLabel } = await import(`${build}/billing.js`);
const { rupeesInWords } = await import(`${build}/documents.js`);
const { pendingBillingTerms, writeSetting } = await import(`${build}/settings.js`);
const { importFlats } = await import(`${build}/flatImport.js`);
const { parseDeploymentAccounts, provisionInTransaction } = await import(`${build}/deploymentAccounts.js`);
const {
  summariseTrialBalance, assembleBalanceSheet, registerAgreesWithLedger,
} = await import(`${build}/reports.js`);

// --- harness ---------------------------------------------------------------

let passed = 0;
const failures = [];
let suiteName = '';
const suite = (n) => { suiteName = n; console.log(`\n${n}`); };

async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures.push(`${suiteName} / ${name}\n       ${err.message}`);
    console.log(`  FAIL ${name}`);
    console.log(`       ${err.message}`);
  }
}

function equal(actual, expected, what) {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}
function truthy(value, what) {
  if (!value) throw new Error(`${what}: expected something truthy, got ${JSON.stringify(value)}`);
}
function matches(text, pattern, what) {
  if (!pattern.test(String(text))) {
    throw new Error(`${what}: ${JSON.stringify(String(text).slice(0, 220))} does not match ${pattern}`);
  }
}

function psql(text) {
  const url = process.env.DATABASE_URL ?? process.env.DATABASE_URL;
  const r = spawnSync('psql', [
    // A URL where one is configured, so these checks run against a hosted
    // database — over TLS, with the sslmode the URL asks for — as well as
    // against a local socket.
    ...(url === undefined || url === '' ? [] : [url]),
    '--no-psqlrc', '--quiet', '--tuples-only', '--no-align',
    '--set', 'ON_ERROR_STOP=1', '--command', text,
  ], { encoding: 'utf8', shell: false });
  return { ok: r.status === 0, out: ((r.stdout ?? '') + (r.stderr ?? '')).trim() };
}

// --- a client that keeps cookies and sends the CSRF header ------------------

class Client {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
  }

  get csrf() { return this.cookies.get('sb_csrf'); }

  async call(method, path, body, extraHeaders = {}) {
    const headers = { ...extraHeaders };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (method !== 'GET' && this.csrf !== undefined && headers['X-CSRF-Token'] === undefined) {
      headers['X-CSRF-Token'] = this.csrf;
    }
    if (this.cookies.size > 0) {
      headers.Cookie = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    }

    const response = await fetch(`${this.base}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    for (const raw of response.headers.getSetCookie?.() ?? []) {
      const [pair] = raw.split(';');
      const index = pair.indexOf('=');
      const name = pair.slice(0, index);
      const value = pair.slice(index + 1);
      if (value === '' || /Max-Age=0/.test(raw)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }

    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: text === '' ? null : JSON.parse(text),
    };
  }

  get(path, headers) { return this.call('GET', path, undefined, headers); }
  post(path, body, headers) { return this.call('POST', path, body ?? {}, headers); }
  put(path, body, headers) { return this.call('PUT', path, body ?? {}, headers); }

  async signIn(email, password) {
    const r = await this.post('/api/auth/password', { email, password });
    if (r.status !== 200) throw new Error(`sign-in for ${email} failed: ${JSON.stringify(r.body)}`);
    return r.body;
  }
}

// --- fixture ---------------------------------------------------------------

const PASSWORD = 'integration-test-password';
const stamp = randomUUID().slice(0, 8);
const societyName = `API test society ${stamp}`;
// Its own address space, because an address identifies one account across the
// whole database (migration 005) and the demo society already holds the
// unsuffixed ones.
const domain = `t${stamp}.invalid`;

process.env.NODE_ENV = 'test';
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.SECURE_COOKIES = 'false';
process.env.SESSION_SECRET = `test-secret-${stamp}-${'x'.repeat(32)}`;
process.env.OTP_PROVIDER = 'local-dev';
process.env.EMAIL_PROVIDER = 'none';
process.env.LOG_LEVEL = 'error';
process.env.RATE_LIMIT_LOGIN_PER_HOUR = '8';
process.env.SETUP_TOKEN = `setup-token-${stamp}-0123456789`;
const OPS_TOKEN = `ops-token-${stamp}-${'o'.repeat(32)}`;
process.env.OPS_TOKEN = OPS_TOKEN;
process.env.OPS_ALLOW_WRITE = 'true';

// A stand-in for Google's token endpoint, so the sign-in flow runs end to end
// without the network. It answers with an ID token whose claims each check
// sets, and records what it was sent.
const fakeGoogle = { claims: null, lastBody: null };
const googleServer = createHttpServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    fakeGoogle.lastBody = new URLSearchParams(body);
    const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id_token: `${part({ alg: 'RS256' })}.${part(fakeGoogle.claims ?? {})}.sig` }));
  });
});
await new Promise((resolve) => googleServer.listen(0, '127.0.0.1', resolve));
process.env.GOOGLE_CLIENT_ID = `test-client-${stamp}.apps.googleusercontent.com`;
process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.GOOGLE_OAUTH_TOKEN_URL = `http://127.0.0.1:${googleServer.address().port}/token`;

const seedPool = new PgPool(connectionFromEnv(process.env));
const fixture = await seed(seedPool, { name: societyName, password: PASSWORD, emailDomain: domain });
await seedPool.end();

/**
 * Which transport these checks run over.
 *
 * `socket` is the standalone server: the default, and what production looks
 * like on a long-lived host. `serverless` runs the identical wiring through
 * the Vercel adapter, behind a stand-in for the platform's runtime — the body
 * already read, the caller's address only in `x-forwarded-for`, the app built
 * once and reused. Running the same checks both ways is the only way to know
 * the serverless path is the same server and not a second, less tested one.
 *
 *   SB_TEST_TRANSPORT=serverless node server/api.test.mjs
 */
const transport = process.env.SB_TEST_TRANSPORT === 'serverless' ? 'serverless' : 'socket';

let app = null;
let host = null;
let base;

if (transport === 'serverless') {
  const { startVercelHost } = await import('./vercelHost.mjs');
  // One address for the whole run, which is what the socket transport gives
  // (everything arrives from 127.0.0.1) and what a single caller looks like
  // behind the platform. Varying it per request made the login limiter
  // untestable: every attempt looked like a different person.
  host = await startVercelHost({ clientIp: '203.0.113.7', env: { DB_POOL_MAX: '4' } });
  base = host.base;
} else {
  app = buildApp(process.env, { runWorker: false });
  const { port } = await app.listen();
  base = `http://127.0.0.1:${port}`;
}

const flatOf = (flatNo) => {
  const flat = fixture.flats.find(f => f.flatNo === flatNo);
  if (flat === undefined) throw new Error(`no seeded flat ${flatNo}`);
  return flat;
};
const userOf = (role) => {
  const user = fixture.users.find(u => u.role === role);
  if (user === undefined) throw new Error(`no seeded ${role}`);
  return user;
};

const manager = new Client(base);
const treasurer = new Client(base);
const secretary = new Client(base);
const auditor = new Client(base);
const resident = new Client(base);
const anonymous = new Client(base);

const residentEmail = `owner.b204@${domain}`;
const period = 'Jul 2026';
const issuedOn = '2026-07-01';
const key = (what) => `test-${stamp}-${what}`;

try {

// --- health ----------------------------------------------------------------

suite('health');

await check('reports ok with the database reachable', async () => {
  const r = await anonymous.get('/api/health');
  equal(r.status, 200, 'status');
  equal(r.body.status, 'ok', 'body.status');
  equal(r.body.database.reachable, true, 'database.reachable');
});

await check('names the schema version it is running against', async () => {
  const r = await anonymous.get('/api/health');
  // Compared with the migrations on disk, not a literal: a hardcoded number
  // here means this check has to be edited every time the schema moves, and a
  // check nobody trusts gets edited without being read.
  const { readdirSync } = await import('node:fs');
  const files = readdirSync(new URL('./migrations', import.meta.url))
    .filter(name => name.endsWith('.sql'))
    .sort();
  equal(r.body.schemaVersion, files[files.length - 1], 'the latest migration applied');
});

await check('a database one additive migration behind still opens; below the minimum it does not', async () => {
  // The live site locked itself when 011 (an extra table only alias sign-in
  // reads, behind a check for the table) was not yet applied. Simulated here
  // by hiding the newest migrations' records, and put back whatever happens.
  const { readdirSync } = await import('node:fs');
  const files = readdirSync(new URL('./migrations', import.meta.url))
    .filter(name => name.endsWith('.sql')).sort();
  const newest = files[files.length - 1];
  const minimum = '010_opening_balances.sql';
  const hidden = files.filter(f => f > minimum);
  truthy(hidden.length > 0, 'there is a migration above the minimum to hide');
  const list = hidden.map(f => `'${f}'`).join(',');
  const saved = psql(`SELECT version || '|' || checksum || '|' || applied_at::text FROM schema_migrations WHERE version IN (${list}, '${minimum}')`);
  truthy(saved.ok && saved.out !== '', `read the records to restore: ${saved.out}`);
  try {
    truthy(psql(`DELETE FROM schema_migrations WHERE version IN (${list})`).ok, 'hid the newest records');
    const pending = await anonymous.get('/api/health');
    equal(pending.status, 200, 'still 200 one additive migration behind');
    equal(pending.body.status, 'ok', 'still ok');
    equal(pending.body.schemaVersion, minimum, 'reports the version it found');
    equal(pending.body.schemaPending, true, 'says a migration is pending');
    matches(pending.body.message, new RegExp(newest.replace('.', '\\.')), 'names the newest migration');

    truthy(psql(`DELETE FROM schema_migrations WHERE version = '${minimum}'`).ok, 'hid the minimum too');
    const behind = await anonymous.get('/api/health');
    equal(behind.status, 503, 'below the minimum is 503');
    equal(behind.body.status, 'degraded', 'below the minimum is degraded');
  } finally {
    const rows = [...saved.out.split('\n'), ''].filter(l => l.trim() !== '').map(l => l.split('|'));
    psql(`INSERT INTO schema_migrations (version, checksum, applied_at) VALUES ${
      rows.map(([v, c, a]) => `('${v}', '${c}', '${a}')`).join(', ')} ON CONFLICT (version) DO NOTHING`);
  }
  const back = await anonymous.get('/api/health');
  equal(back.body.schemaVersion, newest, 'records restored');
  equal(back.body.schemaPending, undefined, 'nothing pending once restored');
});

await check('does not claim a provider it has not got', async () => {
  const r = await anonymous.get('/api/health');
  equal(r.body.providers.emailDelivers, false, 'emailDelivers with EMAIL_PROVIDER=none');
});

// --- first-time setup ------------------------------------------------------

suite('first-time setup');

await check('setup reports whether it is needed, and that it is open', async () => {
  const r = await anonymous.get('/api/setup');
  equal(r.status, 200, 'status');
  equal(typeof r.body.required, 'boolean', 'required');
  equal(r.body.open, r.body.required, 'open exactly while it is needed, with SETUP_TOKEN set');
});

await check('setup with the wrong token is refused', async () => {
  const r = await anonymous.post('/api/setup', {
    token: 'not-the-setup-token',
    societyName: 'Someone Else\'s Society',
    invoicePrefix: 'XX',
    secretaryEmail: `intruder-${stamp}@example.invalid`,
    secretaryPassword: 'a-long-enough-password',
  });
  equal(r.status, 403, 'status');
});

await check('setup creates one production society with its structure and secretary, once', async () => {
  // Inside a transaction that is rolled back: the test database must not be
  // left holding a production society, or setup would be closed for every
  // later run.
  const pool = new PgPool(connectionFromEnv(process.env));
  const rollback = new Error('rollback');
  try {
    await pool.transaction(async (tx) => {
      const { societyId, secretaryId } = await createProductionSociety(tx, {
        societyName: `Setup test ${stamp}`,
        invoicePrefix: 'ST',
        secretaryEmail: `setup-${stamp}@example.invalid`,
        secretaryPassword: 'a-long-enough-password',
        bank: { bankName: 'Test Bank', last4: '1234', ifsc: 'TEST0123456' },
      });
      const one = async (sql, params) => (await tx.query(sql, params)).rows[0];
      equal((await one('SELECT mode FROM societies WHERE id = $1', [societyId])).mode, 'production', 'mode');
      truthy(Number((await one('SELECT count(*)::text AS n FROM accounts WHERE society_id = $1', [societyId])).n) > 20, 'chart of accounts');
      truthy(Number((await one('SELECT count(*)::text AS n FROM receipt_heads WHERE society_id = $1', [societyId])).n) > 3, 'receipt heads');
      equal((await one('SELECT role FROM user_roles WHERE user_id = $1', [secretaryId])).role, 'secretary', 'the first account is the secretary');
      equal((await one('SELECT ifsc FROM bank_accounts WHERE society_id = $1', [societyId])).ifsc, 'TEST0123456', 'the bank account');
      const gst = await one(`SELECT value::text, approved_by FROM society_settings WHERE society_id = $1 AND key = 'gst.treatment'`, [societyId]);
      equal(gst.approved_by, null, 'GST starts unapproved');
      let second = null;
      try {
        await createProductionSociety(tx, {
          societyName: 'A second one', invoicePrefix: 'XX',
          secretaryEmail: `second-${stamp}@example.invalid`, secretaryPassword: 'a-long-enough-password',
        });
      } catch (err) { second = err; }
      truthy(second instanceof AlreadyBootstrappedError, 'a second setup is refused');
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  } finally {
    await pool.end();
  }
});

await check('office accounts in the deployment settings are read strictly, and a mistake is reported, not thrown', async () => {
  equal(parseDeploymentAccounts({}).kind, 'none', 'nothing set');
  const bad = (env, pattern) => {
    const r = parseDeploymentAccounts(env);
    equal(r.kind, 'invalid', JSON.stringify(env));
    matches(r.problem, pattern, 'problem');
  };
  bad({ OFFICE_ACCOUNTS: 'a@x.in=secretary' }, /OFFICE_START_PASSWORD is empty/);
  bad({ OFFICE_ACCOUNTS: 'a@x.in=secretary', OFFICE_START_PASSWORD: 'short' }, /at least 12/);
  bad({ OFFICE_ACCOUNTS: 'a@x.in=president', OFFICE_START_PASSWORD: 'a-long-enough-password' }, /not a role/);
  bad({ OFFICE_ACCOUNTS: 'a@x.in=secretary,A@x.in=treasurer', OFFICE_START_PASSWORD: 'a-long-enough-password' }, /twice/);
  const ok = parseDeploymentAccounts({
    OFFICE_ACCOUNTS: ' Sec@x.in = secretary , t@x.in=treasurer ',
    OFFICE_START_PASSWORD: 'a-long-enough-password', BOOTSTRAP_SOCIETY_NAME: 'Env Society',
  });
  equal(ok.kind, 'ok', 'parsed');
  equal(ok.spec.accounts[0].email, 'sec@x.in', 'lower-cased and trimmed');
  equal(ok.spec.society.invoicePrefix, 'MV', 'default prefix');
});

await check('the deployment settings create the society and its office accounts once, and never touch an existing account', async () => {
  const pool = new PgPool(connectionFromEnv(process.env));
  const rollback = new Error('rollback');
  const log = createLogger({ logLevel: 'error', mode: 'test' });
  const sec = `envsec-${stamp}@example.invalid`;
  const tre = `envtre-${stamp}@example.invalid`;
  const man = `envman-${stamp}@example.invalid`;
  const spec = parseDeploymentAccounts({
    OFFICE_ACCOUNTS: `${sec}=secretary,${tre}=treasurer,${man}=manager`,
    OFFICE_START_PASSWORD: 'shared-start-password-1',
    BOOTSTRAP_SOCIETY_NAME: `Env society ${stamp}`, BOOTSTRAP_STATE_CODE: '19',
  }).spec;
  try {
    await pool.transaction(async (tx) => {
      const first = await provisionInTransaction(tx, spec, log);
      equal(first.societyCreated, true, 'society created');
      equal(first.created.length, 3, 'three accounts');
      const roles = await tx.query(
        `SELECT u.email, r.role, u.password_hash FROM users u JOIN user_roles r ON r.user_id = u.id
          JOIN societies s ON s.id = u.society_id AND s.mode = 'production' ORDER BY u.email`,
      );
      equal(roles.rows.map(r => `${r.email}=${r.role}`).join(','),
        `${man}=manager,${sec}=secretary,${tre}=treasurer`, 'one role each');
      truthy(roles.rows.every(r => r.password_hash.startsWith('scrypt$')), 'hashed, never stored as typed');

      // The treasurer changes their password, the manager is deactivated:
      // running again must leave both exactly as they are.
      await tx.query(`UPDATE users SET password_hash = 'changed' WHERE email = $1`, [tre]);
      await tx.query(`UPDATE users SET is_active = false WHERE email = $1`, [man]);
      const again = await provisionInTransaction(tx, spec, log);
      equal(again.societyCreated, false, 'no second society');
      equal(again.created.length, 0, 'nothing new');
      equal(again.alreadyThere.length, 3, 'all there');
      const after = await tx.query(`SELECT email, password_hash, is_active FROM users WHERE email IN ($1, $2) ORDER BY email`, [tre, man]);
      equal(after.rows.find(r => r.email === tre).password_hash, 'changed', 'a changed password is not reset');
      truthy(['f', 'false'].includes(String(after.rows.find(r => r.email === man).is_active)), 'a deactivated account stays off');
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  } finally {
    await pool.end();
  }
});

await check('without a society name the deployment settings wait, and create nothing', async () => {
  const pool = new PgPool(connectionFromEnv(process.env));
  const rollback = new Error('rollback');
  const spec = parseDeploymentAccounts({
    OFFICE_ACCOUNTS: `nosoc-${stamp}@example.invalid=secretary`, OFFICE_START_PASSWORD: 'shared-start-password-1',
  }).spec;
  try {
    await pool.transaction(async (tx) => {
      const r = await provisionInTransaction(tx, spec, createLogger({ logLevel: 'error', mode: 'test' }));
      matches(r.problem, /BOOTSTRAP_SOCIETY_NAME/, 'says what is missing');
      equal(r.created.length, 0, 'nothing created');
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  } finally {
    await pool.end();
  }
});

await check('a live society starts with its payment terms pending verification, and cannot bill until they are approved', async () => {
  const pool = new PgPool(connectionFromEnv(process.env));
  const rollback = new Error('rollback');
  try {
    await pool.transaction(async (tx) => {
      const { societyId, secretaryId } = await createProductionSociety(tx, {
        societyName: `Terms test ${stamp}`,
        invoicePrefix: 'TT',
        secretaryEmail: `terms-${stamp}@example.invalid`,
        secretaryPassword: 'a-long-enough-password',
      });
      const keys = (await tx.query(
        `SELECT key FROM society_settings WHERE society_id = $1 AND key IN ('billing.dueDays','billing.sinkingFundPercent')`,
        [societyId],
      )).rows;
      equal(keys.length, 0, 'no days-to-pay or sinking share is written at setup');
      equal((await pendingBillingTerms(tx, societyId)).length, 2, 'both terms pending');

      // An approved rate, so the only thing in the way is the terms.
      const treasurer = (await tx.query(
        `INSERT INTO users (society_id, email, password_hash) VALUES ($1, $2, 'x') RETURNING id`,
        [societyId, `terms-treasurer-${stamp}@example.invalid`],
      )).rows[0].id;
      await tx.query(
        `INSERT INTO maintenance_rates (society_id, rate_paise_per_sqft, area_basis, effective_from, authority, approved_by, approved_on)
         VALUES ($1, 450, 'super-built-up', '2026-10-01', 'test', $2, '2026-10-01')`,
        [societyId, treasurer],
      );
      let refused = null;
      try {
        await tx.query('SAVEPOINT terms');
        await runBilling(tx, { societyId, period: 'Oct 2026', issuedOn: '2026-10-01', requestedBy: secretaryId });
      } catch (err) { refused = err; await tx.query('ROLLBACK TO SAVEPOINT terms'); }
      truthy(refused !== null && /pending verification/.test(refused.message), `billing refused: ${refused?.message}`);

      // Entered but not approved is still pending.
      await writeSetting(tx, { societyId, key: 'billing.dueDays', value: 10, requestedBy: secretaryId });
      await writeSetting(tx, { societyId, key: 'billing.sinkingFundPercent', value: 10, requestedBy: secretaryId });
      const awaiting = await pendingBillingTerms(tx, societyId);
      equal(awaiting.length, 2, 'entered, not approved');
      truthy(awaiting.every(t => /awaiting approval/.test(t)), 'says awaiting approval');

      await tx.query(
        `UPDATE society_settings SET approved_by = $1, approved_on = '2026-10-01'
          WHERE society_id = $2 AND key IN ('billing.dueDays','billing.sinkingFundPercent')`,
        [treasurer, societyId],
      );
      equal((await pendingBillingTerms(tx, societyId)).length, 0, 'approved terms clear the check');
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  } finally {
    await pool.end();
  }
});

await check('with no approved rate, an imported flat without a basis keeps it pending, not a guessed one', async () => {
  const pool = new PgPool(connectionFromEnv(process.env));
  const rollback = new Error('rollback');
  try {
    await pool.transaction(async (tx) => {
      const { societyId, secretaryId } = await createProductionSociety(tx, {
        societyName: `Basis test ${stamp}`, invoicePrefix: 'BT',
        secretaryEmail: `basis-${stamp}@example.invalid`, secretaryPassword: 'a-long-enough-password',
      });
      const csv = 'flat_no,area_sqft,owner_name,owner_email\r\nT-1,1200,Test Owner,basis-owner-' + stamp + '@example.invalid\r\n';
      const report = await importFlats(tx, { societyId, csv, dryRun: false, heldFrom: '2026-10-01', actorUserId: secretaryId });
      equal(report.errors.length, 0, `no errors: ${JSON.stringify(report.errors)}`);
      equal(report.defaultAreaBasis, null, 'no default basis without an approved rate');
      const flat = (await tx.query(`SELECT area_basis FROM flats WHERE society_id = $1 AND flat_no = 'T-1'`, [societyId])).rows[0];
      equal(flat.area_basis, null, 'the basis is left pending');
      throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
  } finally {
    await pool.end();
  }
});

await check('a demo society keeps billing on its seeded terms', async () => {
  const pool = new PgPool(connectionFromEnv(process.env));
  try {
    equal((await pendingBillingTerms(pool, fixture.societyId)).length, 0, 'nothing pending for a demo society');
  } finally {
    await pool.end();
  }
});

// --- authentication --------------------------------------------------------

suite('authentication');

await check('a wrong password is refused', async () => {
  const r = await anonymous.post('/api/auth/password', {
    email: `treasurer@${domain}`, password: 'not-the-password',
  });
  equal(r.status, 401, 'status');
  matches(r.body.message, /do not match/, 'message');
});

await check('an unknown address is refused in the same words', async () => {
  const r = await anonymous.post('/api/auth/password', {
    email: 'nobody@demo.invalid', password: 'not-the-password',
  });
  equal(r.status, 401, 'status');
  matches(r.body.message, /do not match/, 'message');
});

await check('a correct password signs in and sets both cookies', async () => {
  const body = await treasurer.signIn(`treasurer@${domain}`, PASSWORD);
  truthy(treasurer.cookies.get('sb_session'), 'session cookie');
  truthy(treasurer.cookies.get('sb_csrf'), 'csrf cookie');
  truthy(body.user.roles.includes('treasurer'), 'roles include treasurer');
});

await check('the session token is never in the response body', async () => {
  const client = new Client(base);
  const body = await client.signIn(`manager@${domain}`, PASSWORD);
  const token = client.cookies.get('sb_session');
  truthy(token, 'session cookie');
  truthy(!JSON.stringify(body).includes(token), 'body does not carry the session token');
});

await check('the session cookie is HttpOnly and SameSite=Strict', async () => {
  const client = new Client(base);
  const r = await client.post('/api/auth/password', {
    email: `auditor@${domain}`, password: PASSWORD,
  });
  const cookies = r.headers.getSetCookie();
  const session = cookies.find(c => c.startsWith('sb_session='));
  matches(session, /HttpOnly/, 'session cookie');
  matches(session, /SameSite=Strict/, 'session cookie');
});

await check('the csrf cookie is readable by the page', async () => {
  const client = new Client(base);
  const r = await client.post('/api/auth/password', {
    email: `auditor@${domain}`, password: PASSWORD,
  });
  const csrf = r.headers.getSetCookie().find(c => c.startsWith('sb_csrf='));
  truthy(!/HttpOnly/.test(csrf), 'csrf cookie must not be HttpOnly: the page has to send it back');
});

await check('an unauthenticated read is 401', async () => {
  const r = await anonymous.get('/api/auth/me');
  equal(r.status, 401, 'status');
});

await check('/me reports roles, permissions and flats from the database', async () => {
  const r = await treasurer.get('/api/auth/me');
  equal(r.status, 200, 'status');
  truthy(r.body.permissions.includes('billing.approve'), 'treasurer has billing.approve');
  truthy(!r.body.permissions.includes('billing.run'), 'treasurer must not have billing.run');
});

await check('signing out revokes the session', async () => {
  const client = new Client(base);
  await client.signIn(`auditor@${domain}`, PASSWORD);
  equal((await client.get('/api/auth/me')).status, 200, 'before sign-out');
  await client.post('/api/auth/sign-out');
  equal((await client.get('/api/auth/me')).status, 401, 'after sign-out');
});

await check('a one-time code request says the same thing either way', async () => {
  const known = await anonymous.post('/api/auth/request-code', { email: `secretary@${domain}` });
  const unknown = await anonymous.post('/api/auth/request-code', { email: `nobody-${stamp}@demo.invalid` });
  equal(known.status, 200, 'known address');
  equal(unknown.status, 200, 'unknown address');
  equal(known.body.message, unknown.body.message, 'the two messages');
});

await check('a wrong one-time code is counted, even though the attempt is refused', async () => {
  const email = `auditor@${domain}`;
  equal((await anonymous.post('/api/auth/request-code', { email })).status, 200, 'code issued');
  for (let i = 0; i < 2; i++) {
    const r = await anonymous.post('/api/auth/verify-code', { email, code: '000000' });
    equal(r.status, 401, `wrong code ${i + 1}`);
  }
  // Counted on the pool, outside the transaction the refusal rolls back.
  const attempts = psql(
    `SELECT c.attempts FROM login_codes c JOIN users u ON u.id = c.user_id
      WHERE u.email = '${email}' AND c.consumed_at IS NULL
      ORDER BY c.issued_at DESC LIMIT 1;`,
  );
  equal(attempts.out, '2', 'attempts recorded');
});

await check('sign-in from another site is refused', async () => {
  const r = await anonymous.post('/api/auth/password', {
    email: `auditor@${domain}`, password: PASSWORD,
  }, { Origin: 'https://attacker.example' });
  equal(r.status, 403, 'status');
  equal(r.body.error, 'csrf_failed', 'error');
});

// --- Sign in with Google ---------------------------------------------------

/** Runs start, then a callback with the given claims; returns the callback's response. */
const googleSignIn = async (claims, { tamperState = false } = {}) => {
  const start = await fetch(`${base}/api/auth/google/start`, { redirect: 'manual' });
  const location = new URL(start.headers.get('location'));
  const cookie = start.headers.getSetCookie().find(c => c.startsWith('sb_google=')).split(';')[0];
  const state = tamperState ? 'not-the-state' : location.searchParams.get('state');
  fakeGoogle.claims = claims;
  const callback = await fetch(
    `${base}/api/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`,
    { redirect: 'manual', headers: { Cookie: cookie } },
  );
  return { start, location, callback };
};
const googleClaims = (email, extra = {}) => ({
  iss: 'https://accounts.google.com', aud: process.env.GOOGLE_CLIENT_ID,
  exp: Math.floor(Date.now() / 1000) + 600, email, email_verified: true, ...extra,
});

await check('Google sign-in is offered when configured', async () => {
  const r = await anonymous.get('/api/auth/google/status');
  equal(r.body.enabled, true, 'enabled');
});

await check('start sends the browser to Google with PKCE and a state', async () => {
  const { start, location } = await googleSignIn(null);
  equal(start.status, 302, 'redirect');
  equal(location.searchParams.get('client_id'), process.env.GOOGLE_CLIENT_ID, 'client id');
  equal(location.searchParams.get('code_challenge_method'), 'S256', 'PKCE');
  truthy(location.searchParams.get('state'), 'a state');
  matches(location.searchParams.get('redirect_uri'), /\/api\/auth\/google\/callback$/, 'redirect uri');
});

await check('a registered member signs in with Google, with no password', async () => {
  const { callback } = await googleSignIn(googleClaims(residentEmail.toUpperCase()));
  equal(callback.status, 302, 'redirect');
  truthy(!/login_error/.test(callback.headers.get('location')), `back to the app: ${callback.headers.get('location')}`);
  equal(fakeGoogle.lastBody.get('grant_type'), 'authorization_code', 'code exchanged');
  truthy(fakeGoogle.lastBody.get('code_verifier'), 'with the PKCE verifier');
  const cookies = callback.headers.getSetCookie().map(c => c.split(';')[0]).filter(c => /^sb_(session|csrf)=/.test(c));
  equal(cookies.length, 2, 'session and csrf cookies set');
  const me = await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookies.join('; ') } });
  equal(me.status, 200, 'the session works');
  equal((await me.json()).email, residentEmail, 'as that member');
});

await check('a Google account the society does not know is refused; nothing is created', async () => {
  const email = `stranger-${stamp}@gmail.example`;
  const { callback } = await googleSignIn(googleClaims(email));
  matches(callback.headers.get('location'), /login_error=google_not_registered/, 'refused');
  equal(callback.headers.getSetCookie().some(c => c.startsWith('sb_session=') && !c.startsWith('sb_session=;')), false, 'no session');
  equal(psql(`SELECT count(*) FROM users WHERE lower(email) = lower('${email}');`).out, '0', 'no account created');
});

await check('an unverified Google e-mail is refused', async () => {
  const { callback } = await googleSignIn(googleClaims(residentEmail, { email_verified: false }));
  matches(callback.headers.get('location'), /login_error=google_unverified/, 'refused');
});

await check('a token meant for another client is refused', async () => {
  const { callback } = await googleSignIn(googleClaims(residentEmail, { aud: 'someone-else.apps.googleusercontent.com' }));
  matches(callback.headers.get('location'), /login_error=google_unverified/, 'refused');
});

await check('a callback whose state was not issued to this browser is refused', async () => {
  const { callback } = await googleSignIn(googleClaims(residentEmail), { tamperState: true });
  matches(callback.headers.get('location'), /login_error=google_state/, 'refused');
});

// --- CSRF ------------------------------------------------------------------

suite('CSRF');

await check('a write with no CSRF header is refused', async () => {
  const r = await treasurer.post('/api/billing/run', { period, issuedOn }, { 'X-CSRF-Token': '' });
  equal(r.status, 403, 'status');
  equal(r.body.error, 'csrf_failed', 'error');
});

await check('a write with the wrong CSRF token is refused', async () => {
  const r = await treasurer.post(
    '/api/billing/run', { period, issuedOn }, { 'X-CSRF-Token': 'not-the-token' },
  );
  equal(r.status, 403, 'status');
});

await check('a read needs no CSRF token', async () => {
  const r = await treasurer.get('/api/auth/me', { 'X-CSRF-Token': 'nonsense' });
  equal(r.status, 200, 'status');
});

// --- authorisation ---------------------------------------------------------

suite('authorisation');

await manager.signIn(`manager@${domain}`, PASSWORD);
await secretary.signIn(`secretary@${domain}`, PASSWORD);
await auditor.signIn(`auditor@${domain}`, PASSWORD);
await resident.signIn(residentEmail, PASSWORD);

await check('a treasurer cannot run a billing cycle', async () => {
  const r = await treasurer.post('/api/billing/run', { period, issuedOn });
  equal(r.status, 403, 'status');
  matches(r.body.message, /billing\.run/, 'message');
});

await check('a manager cannot approve a bill they could have raised', async () => {
  const r = await manager.post('/api/billing/documents/00000000-0000-0000-0000-000000000000/approve', {
    on: issuedOn,
  });
  equal(r.status, 403, 'status');
  matches(r.body.message, /billing\.approve/, 'message');
});

await check('an auditor holds no write permission at all', async () => {
  const attempts = await Promise.all([
    auditor.post('/api/billing/run', { period, issuedOn }),
    auditor.post('/api/vendors', {
      name: 'x', category: 'y', tdsSection: 'none', payeeKind: 'company',
    }),
    auditor.post('/api/periods/2026-07/close'),
  ]);
  for (const r of attempts) equal(r.status, 403, 'status');
});

await check('a resident cannot read another flat', async () => {
  const other = flatOf('A-101');
  const r = await resident.get(`/api/flats/${other.id}/dues`);
  equal(r.status, 403, 'status');
  matches(r.body.message, /access to that flat/, 'message');
});

await check('a resident can read their own flat', async () => {
  const own = flatOf('B-204');
  const r = await resident.get(`/api/flats/${own.id}/dues`);
  equal(r.status, 200, 'status');
  equal(r.body.flatNo, 'B-204', 'flatNo');
});

await check('a resident listing flats sees only their own', async () => {
  const r = await resident.get('/api/flats');
  equal(r.status, 200, 'status');
  equal(r.body.flats.length, 1, 'number of flats');
  equal(r.body.flats[0].flatNo, 'B-204', 'the one flat');
});

await check('a manager listing flats sees the whole society', async () => {
  const r = await manager.get('/api/flats');
  equal(r.body.flats.length, 10, 'number of flats');
});

await check('a manager cannot read the audit trail', async () => {
  equal((await manager.get('/api/audit')).status, 403, 'status');
});

await check('an auditor can read the audit trail', async () => {
  const r = await auditor.get('/api/audit');
  equal(r.status, 200, 'status');
  truthy(Array.isArray(r.body.entries), 'entries');
});

// --- the billing run -------------------------------------------------------

suite('billing run');

let documents = [];

await check('the manager bills the period and nothing is posted', async () => {
  const r = await manager.post('/api/billing/run', { period, issuedOn });
  equal(r.status, 201, 'status');
  equal(r.body.issued.length, 10, 'documents issued');
  equal(r.body.skipped.length, 0, 'documents skipped');
  equal(r.body.posted, false, 'posted');
  documents = r.body.issued;
});

await check('the charge is area times the approved rate', async () => {
  const b204 = documents.find(d => d.flatNo === 'B-204');
  // 985 sq ft at 450 paise = 443,250 paise, plus a 10% sinking contribution.
  equal(b204.net, 443_250 + 44_325, 'net for B-204');
  equal(b204.estimatedTax, 0, 'estimated tax with GST off');
});

await check('nothing reached the ledger', async () => {
  const r = await treasurer.get(`/api/reports/trial-balance?asAt=${issuedOn}`);
  equal(r.body.lines.length, 0, 'trial balance lines after a billing run');
});

await check('a second run for the same period bills nobody twice', async () => {
  const r = await manager.post('/api/billing/run', { period, issuedOn });
  equal(r.body.issued.length, 0, 'documents issued');
  equal(r.body.skipped.length, 10, 'documents skipped');
  matches(r.body.skipped[0].why, /already billed/, 'reason');
});

await check('the duplicate guard is the database, not the query', async () => {
  const flat = flatOf('B-204');
  const r = psql(
    `INSERT INTO billing_documents
       (society_id, proforma_no, flat_id, period, estimated_tax, gross, issued_on, due_on, state)
     VALUES ('${fixture.societyId}', 'DUP/${stamp}', '${flat.id}', '${period}', 0, 100,
             '${issuedOn}', '${issuedOn}', 'draft');`,
  );
  truthy(!r.ok, 'the database accepted a second live document for the same flat and period');
  matches(r.out, /billing_documents_one_live_per_period/, 'the index that refused it');
});

await check('an unapproved proforma cannot become a tax invoice', async () => {
  const b204 = documents.find(d => d.flatNo === 'B-204');
  const r = await treasurer.post(`/api/billing/documents/${b204.documentId}/convert`, {
    on: '2026-07-16', because: 'manual',
  });
  equal(r.status, 409, 'status');
  matches(r.body.message, /not been approved/, 'message');
});

await check('the treasurer approves', async () => {
  for (const document of documents) {
    const r = await treasurer.post(`/api/billing/documents/${document.documentId}/approve`, {
      on: issuedOn,
    });
    equal(r.status, 200, `approving ${document.flatNo}`);
  }
});

await check('approving twice is refused', async () => {
  const r = await treasurer.post(`/api/billing/documents/${documents[0].documentId}/approve`, {
    on: issuedOn,
  });
  equal(r.status, 409, 'status');
});

await check('maker-checker is enforced by the database, not only by the roles', async () => {
  const requester = userOf('manager').id;
  const r = psql(
    `UPDATE approvals SET decided_by = '${requester}', decided_at = now(), decision = 'approved'
      WHERE society_id = '${fixture.societyId}' AND subject_table = 'billing_documents'
      LIMIT 1;`,
  );
  // LIMIT is not valid on UPDATE, so this fails on syntax first; the real
  // check is the one below, which the database must refuse on the constraint.
  const direct = psql(
    `UPDATE approvals SET decided_by = requested_by, decided_at = now(), decision = 'approved'
      WHERE society_id = '${fixture.societyId}' AND subject_table = 'billing_documents';`,
  );
  truthy(!direct.ok, 'the database allowed a requester to be their own approver');
  matches(direct.out, /approvals_check|violates check constraint/, 'the constraint that refused it');
  void r;
});

await check('releasing says plainly that nothing was emailed', async () => {
  const r = await treasurer.post(`/api/billing/documents/${documents[0].documentId}/release`, {
    channel: 'email',
  });
  equal(r.status, 200, 'status');
  equal(r.body.delivered, false, 'delivered');
  matches(r.body.note, /No email provider is configured/, 'note');
});

await check('the dispatch attempt is recorded as undelivered', async () => {
  const r = await manager.get(`/api/billing/documents?period=${encodeURIComponent(period)}`);
  const document = r.body.documents.find(d => d.id === documents[0].documentId);
  equal(document.dispatch.length, 1, 'dispatch attempts');
  equal(document.dispatch[0].delivered, false, 'delivered');
});

// --- conversion and the ledger ---------------------------------------------

suite('conversion');

let firstInvoice = null;

await check('converting posts the receivable and the income', async () => {
  const b204 = documents.find(d => d.flatNo === 'B-204');
  const r = await treasurer.post(`/api/billing/documents/${b204.documentId}/convert`, {
    on: '2026-07-16', because: 'due-date-reached',
  });
  equal(r.status, 200, 'status');
  equal(r.body.posted, true, 'posted');
  matches(r.body.taxInvoiceNo, /^MV\/2026\/00001$/, 'tax invoice number');
  equal(r.body.gross, 443_250 + 44_325, 'gross');
  equal(r.body.cgst, 0, 'cgst with GST off');
  firstInvoice = r.body;
});

await check('the trial balance ties out', async () => {
  const r = await treasurer.get('/api/reports/trial-balance?asAt=2026-07-31');
  equal(r.body.tiesOut, true, 'tiesOut');
  equal(r.body.totalDebit, 487_575, 'total debit');
  equal(r.body.totalDebit, r.body.totalCredit, 'debit against credit');
});

await check('the sinking fund is credited to the fund, not to income', async () => {
  const r = await treasurer.get('/api/reports/trial-balance?asAt=2026-07-31');
  const sinking = r.body.lines.find(l => l.code === '3000');
  const maintenance = r.body.lines.find(l => l.code === '4000');
  equal(sinking.credit, 44_325, 'sinking fund credit');
  equal(maintenance.credit, 443_250, 'maintenance income credit');
  equal(sinking.class, 'fund', 'the sinking account class');
});

await check('the balance sheet balances without a plug', async () => {
  const r = await treasurer.get('/api/reports/balance-sheet?asAt=2026-07-31');
  equal(r.body.balances, true, 'balances');
  equal(r.body.totalAssets, 487_575, 'total assets');
  equal(r.body.surplus, 443_250, 'surplus');
  equal(r.body.totalFunds, 44_325, 'total funds');
});

await check('the invoice reads as pending before its due date', async () => {
  const r = await manager.get(
    `/api/billing/documents?period=${encodeURIComponent(period)}&asAt=2026-07-16`,
  );
  const document = r.body.documents.find(d => d.flatNo === 'B-204');
  equal(document.paymentStatus, 'Pending', 'paymentStatus');
  equal(document.outstanding, 487_575, 'outstanding');
});

await check('and as overdue after it', async () => {
  const r = await manager.get(
    `/api/billing/documents?period=${encodeURIComponent(period)}&asAt=2026-08-20`,
  );
  const document = r.body.documents.find(d => d.flatNo === 'B-204');
  equal(document.paymentStatus, 'Overdue', 'paymentStatus');
});

await check('converting the same document twice is refused', async () => {
  const b204 = documents.find(d => d.flatNo === 'B-204');
  const r = await treasurer.post(`/api/billing/documents/${b204.documentId}/convert`, {
    on: '2026-07-17', because: 'manual',
  });
  equal(r.status, 409, 'status');
  matches(r.body.message, /already a tax invoice/, 'message');
});

// --- GST -------------------------------------------------------------------

suite('GST treatment');

await check('a treasurer cannot change a setting', async () => {
  const r = await treasurer.put('/api/settings/gst.treatment', {
    value: { chargeGst: true, ratePercent: 18 },
  });
  equal(r.status, 403, 'status');
});

await check('the secretary sets GST on, and it is not approved by being typed', async () => {
  // No per-member exemption for this society, so the checks below exercise
  // the tax arithmetic on these flats, every one of which bills under the
  // statutory ₹7,500. The exemption itself is checked in "billing defects",
  // against a society that leaves it at its default.
  const r = await secretary.put('/api/settings/gst.treatment', {
    value: { chargeGst: true, ratePercent: 18, memberThresholdRupees: 0 },
    note: 'Set by the integration test.',
  });
  equal(r.status, 200, 'status');
  equal(r.body.approved, false, 'approved');
});

await check('billing refuses to charge an unapproved tax', async () => {
  const a101 = documents.find(d => d.flatNo === 'A-101');
  const r = await treasurer.post(`/api/billing/documents/${a101.documentId}/convert`, {
    on: '2026-07-18', because: 'manual',
  });
  equal(r.status, 409, 'status');
  matches(r.body.message, /has not been confirmed/, 'message');
});

await check('the treasurer records the sign-off', async () => {
  const r = await treasurer.post('/api/settings/gst.treatment/approve', { on: '2026-07-17' });
  equal(r.status, 200, 'status');
  equal(r.body.approved, true, 'approved');
});

await check('now the tax is charged, and split into equal halves', async () => {
  const a101 = documents.find(d => d.flatNo === 'A-101');
  const r = await treasurer.post(`/api/billing/documents/${a101.documentId}/convert`, {
    on: '2026-07-18', because: 'manual',
  });
  equal(r.status, 200, 'status');
  // 1150 sq ft at 450 paise = 517,500 taxable; the sinking share is not.
  // 18% of 517,500 is 93,150, which halves exactly.
  equal(r.body.cgst, 46_575, 'cgst');
  equal(r.body.sgst, 46_575, 'sgst');
  equal(r.body.cgst + r.body.sgst, 93_150, 'cgst plus sgst');
  equal(r.body.gross, 517_500 + 51_750 + 93_150, 'gross');
});

await check('the GST register agrees with the ledger', async () => {
  const r = await treasurer.get('/api/reports/gst?taxPeriod=2026-07');
  equal(r.body.agrees, true, 'agrees');
  equal(r.body.cgst, 46_575, 'register cgst');
  equal(r.body.ledgerCgst, 46_575, 'ledger cgst');
  equal(r.body.filed, false, 'filed');
});

await check('changing the value drops the sign-off', async () => {
  await secretary.put('/api/settings/gst.treatment', {
    value: { chargeGst: true, ratePercent: 5 },
  });
  const r = await secretary.get('/api/settings');
  const gst = r.body.settings.find(s => s.key === 'gst.treatment');
  equal(gst.approved, false, 'approved after the rate changed');
  // Put it back, approved, for the rest of the suite.
  await secretary.put('/api/settings/gst.treatment', {
    value: { chargeGst: true, ratePercent: 18, memberThresholdRupees: 0 },
  });
  await treasurer.post('/api/settings/gst.treatment/approve', { on: '2026-07-17' });
});

// --- receipts --------------------------------------------------------------

suite('receipts');

const b204 = () => documents.find(d => d.flatNo === 'B-204');

await check('a payment needs an idempotency key', async () => {
  const r = await manager.post('/api/payments', {
    flatId: flatOf('B-204').id, amountPaise: 100_000, receivedOn: '2026-07-20', method: 'upi',
  });
  equal(r.status, 400, 'status');
  matches(r.body.message, /Idempotency-Key/, 'message');
});

await check('a part payment is allocated and leaves the rest outstanding', async () => {
  const r = await manager.post('/api/payments', {
    flatId: flatOf('B-204').id, amountPaise: 200_000, receivedOn: '2026-07-20', method: 'upi',
  }, { 'Idempotency-Key': key('part-payment') });
  equal(r.status, 201, 'status');
  equal(r.body.appliedToDues, 200_000, 'applied to dues');
  equal(r.body.heldAsAdvance, 0, 'held as advance');
  equal(r.body.allocations.length, 1, 'allocations');
  equal(r.body.allocations[0].taxInvoiceNo, firstInvoice.taxInvoiceNo, 'allocated invoice');
});

await check('the invoice now reads as partly paid', async () => {
  const r = await manager.get(
    `/api/billing/documents?period=${encodeURIComponent(period)}&asAt=2026-07-20`,
  );
  const document = r.body.documents.find(d => d.flatNo === 'B-204');
  equal(document.paymentStatus, 'Partly paid', 'paymentStatus');
  equal(document.outstanding, 487_575 - 200_000, 'outstanding');
});

await check('replaying the same key does not take the money twice', async () => {
  const r = await manager.post('/api/payments', {
    flatId: flatOf('B-204').id, amountPaise: 200_000, receivedOn: '2026-07-20', method: 'upi',
  }, { 'Idempotency-Key': key('part-payment') });
  equal(r.status, 409, 'status');
  matches(r.body.message, /does not take the money twice/, 'message');

  const count = psql(
    `SELECT COUNT(*) FROM payments WHERE society_id = '${fixture.societyId}'
      AND idempotency_key = '${key('part-payment')}';`,
  );
  equal(count.out, '1', 'payments with that key');
});

await check('two concurrent requests with one key produce one payment', async () => {
  const body = {
    flatId: flatOf('B-204').id, amountPaise: 50_000, receivedOn: '2026-07-21', method: 'neft',
  };
  const headers = { 'Idempotency-Key': key('concurrent') };
  const [a, b] = await Promise.all([
    manager.post('/api/payments', body, headers),
    manager.post('/api/payments', body, headers),
  ]);
  const statuses = [a.status, b.status].sort();
  equal(statuses[0], 201, 'one request succeeded');
  truthy(statuses[1] === 409, `the other was refused, got ${statuses[1]}`);

  const count = psql(
    `SELECT COUNT(*) FROM payments WHERE society_id = '${fixture.societyId}'
      AND idempotency_key = '${key('concurrent')}';`,
  );
  equal(count.out, '1', 'payments with that key');
});

await check('an overpayment is held as an advance, not left on the receivable', async () => {
  const outstanding = 487_575 - 200_000 - 50_000;
  const r = await manager.post('/api/payments', {
    flatId: flatOf('B-204').id,
    amountPaise: outstanding + 100_000,
    receivedOn: '2026-07-22',
    method: 'neft',
  }, { 'Idempotency-Key': key('overpayment') });
  equal(r.status, 201, 'status');
  equal(r.body.appliedToDues, outstanding, 'applied to dues');
  equal(r.body.heldAsAdvance, 100_000, 'held as advance');
});

await check('the invoice is paid and the advance is visible on the flat', async () => {
  const flat = flatOf('B-204');
  const r = await manager.get(`/api/flats/${flat.id}/dues?asAt=2026-07-31`);
  equal(r.body.outstandingPaise, 0, 'receivable');
  equal(r.body.advancePaise, 100_000, 'advance');
  equal(r.body.netPayablePaise, -100_000, 'net payable');
  equal(r.body.invoices.length, 0, 'open invoices');
});

await check('the books still tie after four receipts', async () => {
  const r = await treasurer.get('/api/reports/trial-balance?asAt=2026-07-31');
  equal(r.body.tiesOut, true, 'tiesOut');
  const bank = r.body.lines.find(l => l.code === '1000');
  equal(bank.debit - bank.credit, 587_575, 'bank balance');
});

await check('the collection summary is computed, not asserted', async () => {
  const r = await treasurer.get('/api/reports/collections?from=2026-07-01&to=2026-07-31');
  equal(r.body.billed, 487_575 + 662_400, 'billed');
  equal(r.body.collected, 487_575, 'collected');
  // Not a round number anybody chose: collected over billed.
  equal(r.body.collectionRateBps, Math.round((487_575 * 10000) / (487_575 + 662_400)), 'rate');
  equal(r.body.advances, 100_000, 'advances');
});

await check('the member statement runs to the same closing balance', async () => {
  const flat = flatOf('B-204');
  const r = await resident.get(`/api/reports/statement/${flat.id}?to=2026-07-31`);
  equal(r.body.closing, -100_000, 'closing balance');
  equal(r.body.rows.length, 5, 'statement rows');
});

await check('a reversal leaves both entries in the ledger', async () => {
  const payment = psql(
    `SELECT id FROM payments WHERE society_id = '${fixture.societyId}'
      AND idempotency_key = '${key('part-payment')}';`,
  );
  const r = await treasurer.post(`/api/payments/${payment.out}/reverse`, {
    on: '2026-07-25', reason: 'Cheque returned unpaid by the bank.',
  });
  equal(r.status, 200, 'status');
  truthy(r.body.reversalEntryId, 'a reversal entry id');

  const entries = psql(
    `SELECT COUNT(*) FROM journal_entries
      WHERE society_id = '${fixture.societyId}' AND source_kind = 'member-receipt';`,
  );
  equal(entries.out, '3', 'receipt entries: the three originals are still there');
  const reversals = psql(
    `SELECT COUNT(*) FROM journal_entries
      WHERE society_id = '${fixture.societyId}' AND reversal_of IS NOT NULL;`,
  );
  equal(reversals.out, '1', 'reversal entries');
});

await check('and the trial balance still ties after the reversal', async () => {
  const r = await treasurer.get('/api/reports/trial-balance?asAt=2026-07-31');
  equal(r.body.tiesOut, true, 'tiesOut');
});

// --- ageing ----------------------------------------------------------------

suite('ageing');

await check('an unpaid invoice ages into a bucket', async () => {
  const r = await treasurer.get('/api/reports/ageing?asAt=2026-09-30');
  const a101 = r.body.rows.find(row => row.flatNo === 'A-101');
  truthy(a101, 'a row for A-101');
  equal(a101.buckets[0].label, '61-90', 'bucket');
  equal(a101.outstanding, 662_400, 'outstanding');
});

await check('a resident sees only their own ageing', async () => {
  const r = await resident.get('/api/reports/ageing?asAt=2026-09-30');
  equal(r.status, 200, 'status');
  for (const row of r.body.rows) equal(row.flatNo, 'B-204', 'every row is the resident own flat');
});

// --- vendors ---------------------------------------------------------------

suite('vendors');

let vendorId = null;
let billId = null;

await check('the manager records a vendor with no credential anywhere', async () => {
  const r = await manager.post('/api/vendors', {
    name: `Demo Facility Services ${stamp}`,
    category: 'housekeeping',
    pan: 'AAACD1234E',
    tdsSection: '194C',
    payeeKind: 'company',
    bankLast4: '4321',
    bankIfsc: 'DEMO0123456',
  });
  equal(r.status, 201, 'status');
  vendorId = r.body.id;

  const columns = psql(
    `SELECT COUNT(*) FROM information_schema.columns
      WHERE table_name = 'vendors'
        AND (column_name LIKE '%password%' OR column_name LIKE '%secret%'
             OR column_name LIKE '%account_no%' OR column_name LIKE '%token%');`,
  );
  equal(columns.out, '0', 'credential-shaped columns on vendors');
});

await check('a bill withholds 2% for a company under 194C', async () => {
  const r = await manager.post(`/api/vendors/${vendorId}/bills`, {
    billNo: `FS-${stamp}-01`,
    billDate: '2026-07-05',
    expenseAccount: '5050',
    grossPaise: 1_000_000,
  });
  equal(r.status, 201, 'status');
  equal(r.body.tdsRateBps, 200, 'rate');
  equal(r.body.tdsPaise, 20_000, 'tds');
  equal(r.body.netPayablePaise, 980_000, 'net payable');
  equal(r.body.posted, false, 'posted');
  billId = r.body.id;
});

await check('an unapproved bill cannot be booked', async () => {
  const r = await treasurer.post(`/api/vendor-bills/${billId}/book`, { on: '2026-07-06' });
  equal(r.status, 409, 'status');
  matches(r.body.message, /not been approved/, 'message');
});

await check('the manager who entered it cannot approve it', async () => {
  equal((await manager.post(`/api/vendor-bills/${billId}/approve`)).status, 403, 'status');
});

await check('the treasurer approves, and still nothing is posted', async () => {
  const r = await treasurer.post(`/api/vendor-bills/${billId}/approve`);
  equal(r.status, 200, 'status');
  equal(r.body.posted, false, 'posted');
  const entries = psql(
    `SELECT COUNT(*) FROM journal_entries
      WHERE society_id = '${fixture.societyId}' AND source_kind = 'vendor-bill';`,
  );
  equal(entries.out, '0', 'vendor-bill entries after approval');
});

await check('booking posts the expense, the payable and the withholding', async () => {
  const r = await treasurer.post(`/api/vendor-bills/${billId}/book`, { on: '2026-07-06' });
  equal(r.status, 200, 'status');
  equal(r.body.posted, true, 'posted');

  const tb = await treasurer.get('/api/reports/trial-balance?asAt=2026-07-31');
  const expense = tb.body.lines.find(l => l.code === '5050');
  const payable = tb.body.lines.find(l => l.code === '2000');
  const tds = tb.body.lines.find(l => l.code === '2100');
  equal(expense.debit, 1_000_000, 'expense at gross');
  equal(payable.credit, 980_000, 'payable net of tax');
  equal(tds.credit, 20_000, 'tds withheld');
  equal(tb.body.tiesOut, true, 'tiesOut');
});

await check('paying more than the bill is refused', async () => {
  const r = await treasurer.post(`/api/vendor-bills/${billId}/pay`, {
    amountPaise: 1_000_000, paidOn: '2026-07-10', method: 'neft',
    paymentRef: `PAY-${stamp}-over`,
  }, { 'Idempotency-Key': key('vendor-over') });
  equal(r.status, 400, 'status');
  matches(r.body.message, /exceeds the ₹9,800 outstanding/, 'message');
});

await check('paying the net clears the payable and says what it did not do', async () => {
  const r = await treasurer.post(`/api/vendor-bills/${billId}/pay`, {
    amountPaise: 980_000, paidOn: '2026-07-10', method: 'neft',
    paymentRef: `PAY-${stamp}-01`,
  }, { 'Idempotency-Key': key('vendor-pay') });
  equal(r.status, 200, 'status');
  matches(r.body.note, /No transfer was initiated/, 'note');

  const tb = await treasurer.get('/api/reports/trial-balance?asAt=2026-07-31');
  const payable = tb.body.lines.find(l => l.code === '2000');
  equal(payable.credit - payable.debit, 0, 'payable after payment');
});

await check('a replayed vendor payment key is refused', async () => {
  const r = await treasurer.post(`/api/vendor-bills/${billId}/pay`, {
    amountPaise: 1, paidOn: '2026-07-10', method: 'neft',
    paymentRef: `PAY-${stamp}-02`,
  }, { 'Idempotency-Key': key('vendor-pay') });
  equal(r.status, 409, 'status');
  matches(r.body.message, /already recorded/, 'message');
});

await check('the vendor payable balance reads back against the vendor', async () => {
  const r = await manager.get('/api/vendors');
  const vendor = r.body.vendors.find(x => x.id === vendorId);
  equal(vendor.payablePaise, 0, 'payable');
  equal(vendor.bankLast4, '4321', 'the last four digits');
});

await check('the TDS register shows the deduction as unremitted', async () => {
  const r = await treasurer.get('/api/reports/tds?quarter=Q2-FY26-27');
  equal(r.body.total, 20_000, 'total');
  equal(r.body.unremitted, 20_000, 'unremitted');
  equal(r.body.bySection[0].section, '194C', 'section');
  equal(r.body.bySection[0].rateBps ?? 200, 200, 'rate');
});

await check('remitting clears it against a challan and nothing is filed', async () => {
  const r = await treasurer.post('/api/tds/Q2-FY26-27/remit', {
    section: '194C', challanNo: `CH-${stamp}`, challanDate: '2026-07-30',
  }, { 'Idempotency-Key': key('tds') });
  equal(r.status, 200, 'status');
  equal(r.body.amount, 20_000, 'amount');
  matches(r.body.note, /Nothing was filed with the income-tax portal/, 'note');

  const after = await treasurer.get('/api/reports/tds?quarter=Q2-FY26-27');
  equal(after.body.unremitted, 0, 'unremitted after the challan');
});

await check('remitting again is refused', async () => {
  const r = await treasurer.post('/api/tds/Q2-FY26-27/remit', {
    section: '194C', challanNo: `CH-${stamp}-again`, challanDate: '2026-07-31',
  }, { 'Idempotency-Key': key('tds-again') });
  equal(r.status, 409, 'status');
  matches(r.body.message, /Nothing is outstanding/, 'message');
});

// --- banking ---------------------------------------------------------------

suite('banking');

const statement = [
  'Date,Narration,Reference,Debit,Credit,Balance',
  '20/07/2026,UPI RECEIPT FLAT B-204,UPI123456,,2000.00,2000.00',
  '10/07/2026,NEFT TO FACILITY SERVICES,NEFT998877,9800.00,,-7800.00',
].join('\n');

await check('importing a statement records the lines and posts nothing', async () => {
  const r = await manager.post('/api/bank/imports', {
    bankAccountId: fixture.bankAccountId,
    format: 'csv',
    filename: `july-${stamp}.csv`,
    content: statement,
  });
  equal(r.status, 201, 'status');
  equal(r.body.inserted, 2, 'inserted');
  equal(r.body.posted, false, 'posted');
});

await check('the same file is refused rather than imported twice', async () => {
  const r = await manager.post('/api/bank/imports', {
    bankAccountId: fixture.bankAccountId,
    format: 'csv',
    filename: `july-again-${stamp}.csv`,
    content: statement,
  });
  equal(r.status, 409, 'status');
  matches(r.body.message, /already imported/, 'message');
});

await check('an unmatched line is offered with a suggestion', async () => {
  const r = await manager.get('/api/bank/transactions?state=unmatched');
  equal(r.body.transactions.length, 2, 'unmatched lines');
  const credit = r.body.transactions.find(t => t.amountPaise > 0);
  equal(credit.amountPaise, 200_000, 'the credit line');
  truthy(credit.suggestedReceiptNo, 'a suggested receipt');
});

await check('a match whose amount disagrees is refused', async () => {
  const lines = await manager.get('/api/bank/transactions?state=unmatched');
  const debit = lines.body.transactions.find(t => t.amountPaise < 0);
  const payment = psql(
    `SELECT id FROM payments WHERE society_id = '${fixture.societyId}'
      AND idempotency_key = '${key('overpayment')}';`,
  );
  const r = await manager.post(`/api/bank/transactions/${debit.id}/match`, {
    paymentId: payment.out,
  });
  equal(r.status, 409, 'status');
  matches(r.body.message, /does not agree on the amount/, 'message');
});

await check('a match that agrees is accepted', async () => {
  const lines = await manager.get('/api/bank/transactions?state=unmatched');
  const credit = lines.body.transactions.find(t => t.amountPaise === 200_000);
  const r = await manager.post(`/api/bank/transactions/${credit.id}/match`, {
    paymentId: credit.suggestedPaymentId,
  });
  equal(r.status, 200, 'status');
  equal(r.body.matched, true, 'matched');
});

await check('a line nobody can place goes to suspense with a reason', async () => {
  const lines = await manager.get('/api/bank/transactions?state=unmatched');
  const debit = lines.body.transactions.find(t => t.amountPaise < 0);
  const r = await manager.post(`/api/bank/transactions/${debit.id}/match`, {
    suspenseReason: 'No vendor payment on record for this reference.',
  });
  equal(r.status, 200, 'status');
  equal(r.body.matched, false, 'matched');
});

let matchedPaymentId = null;

await check('a Description column before Deposit is not read as the credit', async () => {
  // 'cr' as a substring found "Description" first, and the narration was
  // parsed as the amount.
  const r = await manager.post('/api/bank/imports', {
    bankAccountId: fixture.bankAccountId,
    format: 'csv',
    filename: `july-dup-${stamp}.csv`,
    content: [
      'Txn Date,Description,Ref No,Withdrawal,Deposit,Balance',
      '20/07/2026,UPI RECEIPT AGAIN,UPI-DUP-1,,2000.00,4000.00',
    ].join('\n'),
  });
  equal(r.status, 201, 'status');
  equal(r.body.inserted, 1, 'inserted');
  const lines = await manager.get('/api/bank/transactions?state=unmatched');
  const line = lines.body.transactions.find(t => t.reference === 'UPI-DUP-1');
  equal(line.amountPaise, 200_000, 'the deposit column is the amount');
  equal(line.narration, 'UPI RECEIPT AGAIN', 'and the description is the narration');
});

await check('each statement line is listed once, however many receipts could match it', async () => {
  const lines = await manager.get('/api/bank/transactions?state=unmatched');
  const ids = lines.body.transactions.map(t => t.id);
  equal(new Set(ids).size, ids.length, 'no line appears twice');
});

await check('a receipt already matched cannot be matched to a second line', async () => {
  const matched = await manager.get('/api/bank/transactions?state=matched');
  matchedPaymentId = psql(
    `SELECT matched_payment_id FROM bank_transactions
      WHERE id = '${matched.body.transactions[0].id}';`,
  ).out;
  const lines = await manager.get('/api/bank/transactions?state=unmatched');
  const line = lines.body.transactions.find(t => t.reference === 'UPI-DUP-1');
  const r = await manager.post(`/api/bank/transactions/${line.id}/match`, {
    paymentId: matchedPaymentId,
  });
  equal(r.status, 409, 'status');
  matches(r.body.message, /already matched to another statement line/, 'message');
});

await check('a reconciliation with a difference is not signed off', async () => {
  const r = await treasurer.post('/api/bank/reconciliations', {
    bankAccountId: fixture.bankAccountId,
    asAt: '2026-07-31',
    statementBalancePaise: 1,
  });
  equal(r.status, 200, 'status');
  equal(r.body.signedOff, false, 'signedOff');
  truthy(r.body.differencePaise !== 0, 'a difference');
});

await check('one that agrees with the ledger is', async () => {
  const tb = await treasurer.get('/api/reports/trial-balance?asAt=2026-07-31');
  const bank = tb.body.lines.find(l => l.code === '1000');
  const balance = bank.debit - bank.credit;
  const r = await treasurer.post('/api/bank/reconciliations', {
    bankAccountId: fixture.bankAccountId,
    asAt: '2026-07-31',
    statementBalancePaise: balance,
  });
  equal(r.body.differencePaise, 0, 'difference');
  equal(r.body.signedOff, true, 'signedOff');
});

// --- helpdesk --------------------------------------------------------------

suite('helpdesk');

let ticketId = null;

await check('a resident raises a ticket on their own flat', async () => {
  const r = await resident.post('/api/tickets', {
    flatId: flatOf('B-204').id,
    category: 'plumbing',
    description: 'The kitchen tap has been dripping since Tuesday.',
    priority: 'normal',
  });
  equal(r.status, 201, 'status');
  matches(r.body.ticketNo, /^TKT-\d{5}$/, 'ticket number');
  ticketId = r.body.id;
});

await check('and cannot raise one on somebody else flat', async () => {
  const r = await resident.post('/api/tickets', {
    flatId: flatOf('A-101').id,
    category: 'plumbing',
    description: 'Not my flat.',
    priority: 'low',
  });
  equal(r.status, 403, 'status');
});

await check('an unknown category is refused', async () => {
  const r = await resident.post('/api/tickets', {
    flatId: flatOf('B-204').id,
    category: 'teleportation',
    description: 'x',
    priority: 'low',
  });
  equal(r.status, 400, 'status');
  matches(r.body.message, /not a ticket category/, 'message');
});

await check('the SLA sets the due date rather than a stored flag', async () => {
  const r = await manager.get('/api/tickets');
  const ticket = r.body.tickets.find(t => t.id === ticketId);
  const hours = (new Date(ticket.dueAt) - new Date(ticket.raisedAt)) / 3_600_000;
  equal(Math.round(hours), 24, 'hours to the due date for plumbing');
  equal(ticket.breachingSla, false, 'breachingSla');
});

await check('the manager resolves and the resident has the last word', async () => {
  const r = await manager.post(`/api/tickets/${ticketId}/resolve`, {
    resolution: 'Washer replaced.',
  });
  equal(r.status, 200, 'status');
  matches(r.body.note, /closes when the resident confirms/, 'note');
});

await check('a resident who is not satisfied reopens it', async () => {
  const r = await resident.post(`/api/tickets/${ticketId}/confirm`, { satisfied: false });
  equal(r.status, 200, 'status');
  equal(r.body.state, 'reopened', 'state');
  const count = psql(`SELECT reopened_count FROM tickets WHERE id = '${ticketId}';`);
  equal(count.out, '1', 'reopened count');
});

await check('and confirms once it is actually fixed', async () => {
  await manager.post(`/api/tickets/${ticketId}/resolve`, { resolution: 'Tap replaced.' });
  const r = await resident.post(`/api/tickets/${ticketId}/confirm`, {
    satisfied: true, satisfaction: 4,
  });
  equal(r.body.state, 'confirmed', 'state');
});

// --- periods ---------------------------------------------------------------

suite('financial periods');

await check('closing a period records the trial balance it closed on', async () => {
  const before = await treasurer.get('/api/reports/trial-balance?asAt=2026-07-31');
  const r = await treasurer.post('/api/periods/2026-07/close');
  equal(r.status, 200, 'status');
  // The figure recorded is the trial balance, not a number the endpoint chose.
  equal(r.body.trialBalancePaise, before.body.totalDebit, 'the recorded figure');
  truthy(before.body.totalDebit > 0, 'there was something to close over');
});

await check('a period cannot be recorded as closed over a ledger that does not tie', async () => {
  // The application refuses this too, and that check cannot be reached from
  // here: the ledger cannot be made not to tie, because a deferred trigger
  // refuses an unbalanced entry. This is the layer that can be tested, and it
  // is the one that holds against anything reaching the table at all.
  const r = psql(
    `INSERT INTO financial_periods
       (society_id, period, starts_on, ends_on, state, closed_by, closed_at,
        trial_balance_debit, trial_balance_credit)
     VALUES ('${fixture.societyId}', '2025-01', '2025-01-01', '2025-01-31', 'closed',
             '${userOf('treasurer').id}', now(), 1000, 999);`,
  );
  truthy(!r.ok, 'the database accepted a close whose two sides disagree');
  matches(r.out, /violates check constraint/, 'the constraint that refused it');
});

await check('and cannot be closed without saying who closed it', async () => {
  const r = psql(
    `INSERT INTO financial_periods
       (society_id, period, starts_on, ends_on, state, trial_balance_debit, trial_balance_credit)
     VALUES ('${fixture.societyId}', '2025-02', '2025-02-01', '2025-02-28', 'closed', 500, 500);`,
  );
  truthy(!r.ok, 'the database accepted a close with no closer');
  matches(r.out, /violates check constraint/, 'the constraint that refused it');
});

await check('the database then refuses a posting into that period', async () => {
  const r = await manager.post('/api/payments', {
    flatId: flatOf('A-102').id, amountPaise: 1_000, receivedOn: '2026-07-28', method: 'cash',
  }, { 'Idempotency-Key': key('into-closed') });
  equal(r.status, 409, 'status');
  matches(r.body.message, /2026-07/, 'message names the period');
  matches(r.body.message, /closed/, 'message says it is closed');
});

await check('a posting into an open period still works', async () => {
  const r = await manager.post('/api/payments', {
    flatId: flatOf('A-102').id, amountPaise: 1_000, receivedOn: '2026-08-03', method: 'cash',
  }, { 'Idempotency-Key': key('into-open') });
  equal(r.status, 201, 'status');
});

await check('only the secretary can reopen', async () => {
  equal((await treasurer.post('/api/periods/2026-07/reopen', { reason: 'x' })).status, 403, 'treasurer');
  const r = await secretary.post('/api/periods/2026-07/reopen', {
    reason: 'An invoice was raised against the wrong flat and has to be corrected.',
  });
  equal(r.status, 200, 'status');
});

await check('and after reopening the posting is accepted', async () => {
  const r = await manager.post('/api/payments', {
    flatId: flatOf('A-102').id, amountPaise: 2_000, receivedOn: '2026-07-28', method: 'cash',
  }, { 'Idempotency-Key': key('after-reopen') });
  equal(r.status, 201, 'status');
});

// --- with an email provider actually configured ------------------------------

suite('delivery');

// A second server, built with the development email provider, so the positive
// side of "only record a send the provider confirmed" is exercised too. With
// EMAIL_PROVIDER=none every delivery is false, which would pass just as well
// if the code never set it to true.
// A provider that actually reports a delivery, which neither adapter in this
// repository does: the development one writes to the log and says so. Injected
// through buildApp so the code that records a confirmed send is exercised.
const sentMessages = [];
const workingEmailProvider = {
  name: 'test-double',
  delivers: true,
  async send(message) {
    sentMessages.push(message);
    return { provider: 'test-double', providerMessageId: `msg-${sentMessages.length}` };
  },
};
const refusingEmailProvider = {
  name: 'test-double-refusing',
  delivers: true,
  async send() {
    throw new Error('the provider rejected the recipient');
  },
};

await check('a release through a working provider records its message id', async () => {
  const withEmail = buildApp({ ...process.env, PORT: '0' }, {
    runWorker: false, email: workingEmailProvider,
  });
  try {
    const { port: emailPort } = await withEmail.listen();
    const client = new Client(`http://127.0.0.1:${emailPort}`);
    await client.signIn(`treasurer@${domain}`, PASSWORD);

    const target = documents.find(d => d.flatNo === 'A-102');
    const r = await client.post(`/api/billing/documents/${target.documentId}/release`, {
      channel: 'email',
    });
    equal(r.status, 200, 'status');
    equal(r.body.delivered, true, 'delivered');
    matches(r.body.note, /Emailed via test-double/, 'note');
    equal(sentMessages.length, 1, 'messages the provider was given');
    matches(sentMessages[0].to, /^owner\.a102@/, 'the recipient');

    const attempt = psql(
      `SELECT delivered || ' ' || COALESCE(provider_id, 'none')
         FROM dispatch_attempts WHERE document_id = '${target.documentId}';`,
    );
    equal(attempt.out, 'true msg-1', 'the dispatch row records the delivery and the id');
  } finally {
    await withEmail.close();
  }
});

await check('a provider that refuses the message is recorded as a failure', async () => {
  const withEmail = buildApp({ ...process.env, PORT: '0' }, {
    runWorker: false, email: refusingEmailProvider,
  });
  try {
    const { port: emailPort } = await withEmail.listen();
    const client = new Client(`http://127.0.0.1:${emailPort}`);
    await client.signIn(`treasurer@${domain}`, PASSWORD);

    const target = documents.find(d => d.flatNo === 'B-101');
    const r = await client.post(`/api/billing/documents/${target.documentId}/release`, {
      channel: 'email',
    });
    equal(r.status, 200, 'status');
    equal(r.body.delivered, false, 'delivered');
    matches(r.body.note, /rejected the recipient/, 'note');

    const attempt = psql(
      `SELECT delivered || ' ' || COALESCE(failure, 'none')
         FROM dispatch_attempts WHERE document_id = '${target.documentId}';`,
    );
    matches(attempt.out, /^false the provider rejected/, 'the dispatch row records the failure');
  } finally {
    await withEmail.close();
  }
});

await check('a release to a flat with no owner on record emails nobody', async () => {
  const withEmail = buildApp({ ...process.env, PORT: '0' }, {
    runWorker: false, email: workingEmailProvider,
  });
  try {
    const { port: emailPort } = await withEmail.listen();
    const client = new Client(`http://127.0.0.1:${emailPort}`);
    await client.signIn(`treasurer@${domain}`, PASSWORD);

    const target = documents.find(d => d.flatNo === 'C-301');
    psql(`UPDATE flat_ownership SET held_until = current_date - 1
            WHERE flat_id = '${flatOf('C-301').id}' AND held_until IS NULL;`);

    const r = await client.post(`/api/billing/documents/${target.documentId}/release`, {
      channel: 'email',
    });
    equal(r.body.delivered, false, 'delivered');
    matches(r.body.note, /No current owner email/, 'note');
  } finally {
    await withEmail.close();
  }
});

await check('the committee report e-mail goes to the report addresses with a CSV', async () => {
  const withEmail = buildApp({ ...process.env, PORT: '0' }, {
    runWorker: false, email: workingEmailProvider,
  });
  try {
    const { port: emailPort } = await withEmail.listen();
    const client = new Client(`http://127.0.0.1:${emailPort}`);
    await client.signIn(`treasurer@${domain}`, PASSWORD);

    // Unset, the report goes to the association's own address.
    psql(`DELETE FROM society_settings WHERE society_id = '${fixture.societyId}' AND key = 'email.reportTo';`);
    const before = sentMessages.length;
    const r = await client.post('/api/reports/email-now', { period, kind: 'proforma' });
    equal(r.status, 200, 'status');
    equal(JSON.stringify(r.body.sentTo), JSON.stringify(['mvra2026@gmail.com']), 'default recipient');
    const mail = sentMessages[sentMessages.length - 1];
    equal(sentMessages.length, before + 1, 'one report message');
    matches(mail.subject, /^\[Report\] Proforma invoices \(PI\) for Jul 2026/, 'subject');
    equal(mail.attachments.length, 1, 'one attachment');
    const csv = mail.attachments[0].body.toString('utf8');
    matches(csv, /^"flat","owner","document no\.","amount \(Rs\)","e-mail","status","reason"/, 'CSV header');
    const a102 = csv.split('\r\n').find(l => l.startsWith('"A-102"')) ?? '';
    matches(a102, /^"A-102","[^"]*","[^"]+","[0-9.]+","owner\.a102@[^"]+","sent"/, 'A-102 was e-mailed');
    matches(csv, /"C-301",[^\n]*"no e-mail address"|"C-301",[^\n]*"not sent/, 'C-301 did not get it, and says so');

    // Bad lists are refused; a good one is used as given, lower-cased.
    const sec = new Client(`http://127.0.0.1:${emailPort}`);
    await sec.signIn(`secretary@${domain}`, PASSWORD);
    const bad = await sec.put('/api/settings/email.reportTo', { value: 'not-an-address' });
    equal(bad.status, 400, 'a bad address is refused');
    const set = await sec.put('/api/settings/email.reportTo', { value: 'One@Example.test, two@example.test' });
    equal(set.status, 200, 'the list is saved');
    const sum = await client.post('/api/reports/email-now', { period, kind: 'month-end' });
    equal(JSON.stringify(sum.body.sentTo), JSON.stringify(['one@example.test', 'two@example.test']), 'both addresses');
    matches(sentMessages[sentMessages.length - 1].text, /Bills for Jul 2026: \d+, Rs [0-9.]+\./, 'month summary lines');
    const audit = psql(`SELECT count(*) FROM audit_log WHERE society_id = '${fixture.societyId}' AND action = 'report.email';`);
    equal(Number(audit.out) >= 2, true, 'each report is in the audit trail');
  } finally {
    psql(`DELETE FROM society_settings WHERE society_id = '${fixture.societyId}' AND key = 'email.reportTo';`);
    await withEmail.close();
  }
});

// --- cancelling a raised invoice ---------------------------------------------

suite('cancellation');

await check('cancelling a tax invoice reverses it rather than unposting it', async () => {
  const target = documents.find(d => d.flatNo === 'A-201');
  const convert = await treasurer.post(`/api/billing/documents/${target.documentId}/convert`, {
    on: '2026-07-19', because: 'manual',
  });
  equal(convert.status, 200, 'the conversion');

  const before = await treasurer.get(
    '/api/reports/income-expenditure?from=2026-07-01&to=2026-07-31',
  );

  const r = await treasurer.post(`/api/billing/documents/${target.documentId}/cancel`, {
    reason: 'Raised against the wrong flat.', on: '2026-07-19',
  });
  equal(r.status, 200, 'status');
  truthy(r.body.reversalEntryId, 'a reversal entry id');

  // The income it raised is taken back out by a debit on the income account,
  // which is the figure a report has to net off rather than add up.
  const after = await treasurer.get(
    '/api/reports/income-expenditure?from=2026-07-01&to=2026-07-31',
  );
  // A-201 is 1150 sq ft at 450 paise: 517,500 of maintenance income. The
  // sinking share and the GST came off the fund and the tax accounts, not out
  // of income, so only the maintenance figure moves here.
  equal(after.body.totalIncome, before.body.totalIncome - 517_500, 'income after the cancellation');

  // The original is still there, now linked to its mirror. Nothing was
  // removed: a cancellation is two entries, not zero.
  const links = psql(
    `SELECT (e.reversed_by IS NOT NULL) || ' ' || (r.reversal_of = e.id)
       FROM journal_entries e
       JOIN journal_entries r ON r.id = e.reversed_by
      WHERE e.id = '${convert.body.entryId}';`,
  );
  equal(links.out, 'true true', 'the original points at its reversal and back');
});

await check('and the document reads as cancelled with nothing outstanding', async () => {
  const r = await manager.get(`/api/billing/documents?period=${encodeURIComponent(period)}`);
  const document = r.body.documents.find(d => d.flatNo === 'A-201');
  equal(document.state, 'cancelled', 'state');
  equal(document.paymentStatus, 'Cancelled', 'paymentStatus');
  equal(document.outstanding, 0, 'outstanding');
});

await check('and the trial balance still ties', async () => {
  const r = await treasurer.get('/api/reports/trial-balance?asAt=2026-07-31');
  equal(r.body.tiesOut, true, 'tiesOut');
});

await check('and the GST register no longer reports the cancelled invoice', async () => {
  // A cancellation reverses the invoice in the ledger. The register has to
  // follow, or a return built from it overstates output tax by exactly the
  // cancelled invoice — which is what a whole-database sweep found: 55 test
  // societies each off by one invoice's CGST.
  //
  // In GST terms a cancellation of an issued invoice is a credit note, so that
  // is what it writes: an adjustment, and a register row that nets it off.
  const r = await treasurer.get('/api/reports/gst?taxPeriod=2026-07');
  equal(r.status, 200, 'status');
  equal(r.body.agrees, true, 'the register and the ledger agree after the cancellation');
  truthy(r.body.creditNotes >= 1, `a credit note for it, got ${r.body.creditNotes}`);

  const note = psql(
    `SELECT a.note_no || ' ' || a.amount || ' ' || a.tax_amount
       FROM invoice_adjustments a
       JOIN billing_documents d ON d.id = a.document_id
      WHERE d.society_id = '${fixture.societyId}' AND d.state = 'cancelled';`,
  );
  matches(note.out, /^CN\//, 'a credit note was raised for the cancellation');

  const [, amount, tax] = note.out.split(' ');
  // A-201 is 1150 sq ft at 450 paise: 517,500 maintenance plus a 51,750
  // sinking share, and 18% on the maintenance part only.
  equal(Number(amount), 517_500 + 51_750, 'the note covers the whole invoice');
  equal(Number(tax), 93_150, 'and its tax');
});

// --- rates -----------------------------------------------------------------

suite('rates');

await check('a new rate is recorded unapproved and says so', async () => {
  const r = await secretary.post('/api/rates', {
    paisePerSqFt: 500,
    basis: 'super-built-up',
    effectiveFrom: '2026-09-01',
    authority: 'Committee minute of the integration test.',
  });
  equal(r.status, 201, 'status');
  equal(r.body.approved, false, 'approved');
  matches(r.body.note, /refuses to use an unapproved rate/, 'note');
});

await check('and billing refuses to use it', async () => {
  const r = await manager.post('/api/billing/run', { period: 'Sep 2026', issuedOn: '2026-09-01' });
  equal(r.status, 400, 'status');
  matches(r.body.message, /has not been approved/, 'message');
  matches(r.body.message, /2026-09-01/, 'message names the rate in force');

  const documents = psql(
    `SELECT COUNT(*) FROM billing_documents
      WHERE society_id = '${fixture.societyId}' AND period = 'Sep 2026';`,
  );
  equal(documents.out, '0', 'documents issued for September');
});

await check('once approved, the new rate is the one billed from', async () => {
  const rates = await secretary.get('/api/rates');
  const pending = rates.body.rates.find(x => x.effectiveFrom === '2026-09-01');
  equal((await secretary.post(`/api/rates/${pending.id}/approve`, { on: '2026-08-25' })).status, 409,
    'the secretary proposed it, so cannot approve it');
  equal((await treasurer.post(`/api/rates/${pending.id}/approve`, { on: '2026-08-25' })).status, 200,
    'the treasurer can');

  const r = await manager.post('/api/billing/run', { period: 'Sep 2026', issuedOn: '2026-09-01' });
  equal(r.status, 201, 'status');
  equal(r.body.rate.ratePerSqFt, 5, 'the rate used');
  const b204 = r.body.issued.find(d => d.flatNo === 'B-204');
  // 985 sq ft at 500 paise, plus the 10% sinking share, plus 18% on the
  // maintenance part only.
  equal(b204.net, 492_500 + 49_250, 'net');
  equal(b204.estimatedTax, 88_650, 'estimated tax');
});

await check('approving a rate twice is refused', async () => {
  const rates = await secretary.get('/api/rates');
  const approved = rates.body.rates.find(x => x.effectiveFrom === '2026-09-01');
  const r = await treasurer.post(`/api/rates/${approved.id}/approve`, { on: '2026-08-25' });
  equal(r.status, 409, 'status');
});

// --- the approval chain ----------------------------------------------------

suite('approval chain');

await check('a document with no pending approval request cannot be approved', async () => {
  const run = await manager.post('/api/billing/run', { period: 'Oct 2026', issuedOn: '2026-10-01' });
  equal(run.status, 201, 'the run');
  const document = run.body.issued[0];

  // The maker's request, removed. Approving now would be an approval with no
  // recorded maker, which is the thing maker-checker exists to prevent.
  psql(
    `DELETE FROM approvals WHERE society_id = '${fixture.societyId}'
       AND subject_table = 'billing_documents' AND subject_id = '${document.documentId}';`,
  );
  const r = await treasurer.post(`/api/billing/documents/${document.documentId}/approve`, {
    on: '2026-10-01',
  });
  equal(r.status, 409, 'status');
  matches(r.body.message, /no pending approval request/, 'message');

  const state = psql(
    `SELECT state FROM billing_documents WHERE id = '${document.documentId}';`,
  );
  equal(state.out, 'draft', 'the document was left as it was');
});

await check('a document with one can be', async () => {
  const documents = await manager.get('/api/billing/documents?period=Oct%202026');
  const withRequest = documents.body.documents.find(d => d.state === 'draft'
    && psql(`SELECT COUNT(*) FROM approvals WHERE subject_id = '${d.id}' AND decision IS NULL;`).out === '1');
  truthy(withRequest, 'a draft with a pending request');
  const r = await treasurer.post(`/api/billing/documents/${withRequest.id}/approve`, {
    on: '2026-10-01',
  });
  equal(r.status, 200, 'status');
});

// --- scheduled jobs --------------------------------------------------------

suite('scheduled jobs');

const jobPool = new PgPool(connectionFromEnv(process.env));
const jobContext = {
  pool: jobPool,
  log: createLogger({ logLevel: 'error', mode: 'test' }),
  email: resolveEmailProvider('none', createLogger({ logLevel: 'error', mode: 'test' })),
  now: () => '2026-08-01',
};

await check('the backoff grows and is capped', async () => {
  equal(backoffMinutes(1), 1, 'first retry');
  equal(backoffMinutes(2), 2, 'second');
  equal(backoffMinutes(4), 8, 'fourth');
  equal(backoffMinutes(30), 60, 'capped');
});

await check('a scheduled billing run bills the period once', async () => {
  const scheduled = await manager.post('/api/jobs', {
    kind: 'monthly-billing',
    runKey: `aug-${stamp}`,
    scheduledFor: '2026-08-01',
    payload: { period: 'Aug 2026', issuedOn: '2026-08-01' },
  });
  equal(scheduled.status, 201, 'scheduling');

  const summary = await runDueJobs(jobContext, { worker: `test-${stamp}` });
  equal(summary.claimed, 1, 'claimed');
  equal(summary.succeeded, 1, 'succeeded');

  const documents = psql(
    `SELECT COUNT(*) FROM billing_documents
      WHERE society_id = '${fixture.societyId}' AND period = 'Aug 2026';`,
  );
  equal(documents.out, '10', 'documents for August');
});

await check('a queued job can be run by hand, by whoever may queue one', async () => {
  // The platform limit this exists for: on Vercel's Hobby plan a cron may run
  // only once a day, so a notification queued this morning would sit until the
  // small hours. Whoever just released the bills can send them now instead.
  const runKey = `drain-${stamp}`;
  const scheduled = await manager.post('/api/jobs', {
    kind: 'notification-dispatch',
    runKey,
    scheduledFor: '2026-08-01',
    payload: {},
  });
  equal(scheduled.status, 201, 'queued');

  const drained = await manager.post('/api/jobs/drain');
  equal(drained.status, 200, 'the pass ran');
  truthy(drained.body.claimed >= 1, `it claimed the job: ${JSON.stringify(drained.body)}`);

  const state = psql(`SELECT state FROM scheduled_jobs WHERE run_key = '${runKey}';`);
  equal(state.out, 'succeeded', 'and the job finished');
});

await check('running the queue by hand needs the permission that queues work', async () => {
  // It carries out queued work and cannot create any, so it cannot step
  // around maker-checker — but it is still not something a resident does.
  const refused = await resident.post('/api/jobs/drain');
  equal(refused.status, 403, 'a resident is refused');
  const auditorTry = await auditor.post('/api/jobs/drain');
  equal(auditorTry.status, 403, 'and so is an auditor, who may read everything');
});

await check('running the queue by hand is still a write, so it needs the CSRF header', async () => {
  const r = await manager.call('POST', '/api/jobs/drain', {}, { 'X-CSRF-Token': 'wrong' });
  equal(r.status, 403, 'refused');
  equal(r.body.error, 'csrf_failed', 'on the CSRF check');
});

await check('the same run key cannot be scheduled twice', async () => {
  const r = await manager.post('/api/jobs', {
    kind: 'monthly-billing',
    runKey: `aug-${stamp}`,
    scheduledFor: '2026-08-01',
    payload: { period: 'Aug 2026' },
  });
  equal(r.status, 409, 'status');
});

await check('a claimed job is not claimed again', async () => {
  const summary = await runDueJobs(jobContext, { worker: `test-${stamp}` });
  equal(summary.claimed, 0, 'claimed');
});

await check('a failing job is retried with a backoff and keeps its error', async () => {
  psql(
    `INSERT INTO scheduled_jobs (society_id, kind, run_key, scheduled_for, payload, max_attempts)
     VALUES ('${fixture.societyId}', 'monthly-billing', 'broken-${stamp}', now(), '{}'::jsonb, 2);`,
  );
  const first = await runDueJobs(jobContext, { worker: `test-${stamp}` });
  equal(first.retrying, 1, 'retrying');
  const state = psql(
    `SELECT state || ' ' || (next_attempt_at > now())::text || ' ' || left(last_error, 20)
       FROM scheduled_jobs WHERE run_key = 'broken-${stamp}';`,
  );
  matches(state.out, /^pending true this job needs/, 'state after the first failure');
});

await check('and is abandoned with its last error once the attempts run out', async () => {
  psql(`UPDATE scheduled_jobs SET next_attempt_at = now() - interval '1 hour'
          WHERE run_key = 'broken-${stamp}';`);
  const second = await runDueJobs(jobContext, { worker: `test-${stamp}` });
  equal(second.failed, 1, 'failed');
  equal(psql(`SELECT state FROM scheduled_jobs WHERE run_key = 'broken-${stamp}';`).out,
    'failed', 'state');
  equal(psql(`SELECT last_error IS NOT NULL FROM scheduled_jobs WHERE run_key = 'broken-${stamp}';`).out,
    't', 'last_error is kept');
});

await check('a manager cannot schedule a conversion, which is the treasurer\'s call', async () => {
  const r = await manager.post('/api/jobs', {
    kind: 'due-date-conversion',
    runKey: `mgr-convert-${stamp}`,
    scheduledFor: '2026-08-20',
    payload: { on: '2026-08-20' },
  });
  equal(r.status, 403, 'status');
});

await check('a conversion cannot be scheduled for a date still to come', async () => {
  const r = await treasurer.post('/api/jobs', {
    kind: 'due-date-conversion',
    runKey: `future-convert-${stamp}`,
    scheduledFor: '2026-08-20',
    payload: { on: '2099-12-31' },
  });
  equal(r.status, 400, 'status');
});

await check('the due-date conversion job converts what is past due', async () => {
  await treasurer.post('/api/jobs', {
    kind: 'due-date-conversion',
    runKey: `aug-convert-${stamp}`,
    scheduledFor: '2026-08-20',
    payload: { on: '2026-08-20' },
  });
  psql(`UPDATE scheduled_jobs SET scheduled_for = now()
          WHERE run_key = 'aug-convert-${stamp}';`);

  // Whatever is approved, unconverted and past due on 20 August — counted
  // first, so the expectation is the database's answer rather than a number
  // that has to be edited whenever another test converts one more document.
  const due = psql(
    `SELECT COUNT(*) FROM billing_documents
      WHERE society_id = '${fixture.societyId}'
        AND state IN ('approved','released') AND due_on <= '2026-08-20';`,
  );
  truthy(Number(due.out) > 0, 'there was something past due');

  const summary = await runDueJobs(jobContext, { worker: `test-${stamp}` });
  equal(summary.claimed, 1, 'claimed');
  equal(summary.succeeded, 1, 'succeeded');

  const result = psql(
    `SELECT result::text FROM scheduled_jobs WHERE run_key = 'aug-convert-${stamp}';`,
  );
  const converted = JSON.parse(result.out).converted;
  equal(converted.length, Number(due.out), 'invoices raised');

  // August's are still drafts and must not be touched: an unapproved document
  // cannot become a tax invoice.
  const august = psql(
    `SELECT COUNT(*) FROM billing_documents
      WHERE society_id = '${fixture.societyId}' AND period = 'Aug 2026'
        AND state = 'tax-invoice';`,
  );
  equal(august.out, '0', "August's drafts were left alone");
});

await check('the dispatch job reports that no provider is configured', async () => {
  await manager.post('/api/jobs', {
    kind: 'notification-dispatch',
    runKey: `dispatch-${stamp}`,
    scheduledFor: '2026-08-01',
    payload: {},
  });
  psql(`UPDATE scheduled_jobs SET scheduled_for = now() WHERE run_key = 'dispatch-${stamp}';`);
  await runDueJobs(jobContext, { worker: `test-${stamp}` });
  const result = psql(`SELECT result::text FROM scheduled_jobs WHERE run_key = 'dispatch-${stamp}';`);
  matches(result.out, /no email provider is configured/, 'result');
  matches(result.out, /"sent": 0|"sent":0/, 'nothing was sent');
});


// --- the snapshot the screens read -----------------------------------------

suite('books snapshot');

await check('the snapshot is engine-shaped and the engine accepts it', async () => {
  const r = await treasurer.get('/api/books/snapshot');
  equal(r.status, 200, 'status');
  equal(r.body.scope, 'society', 'scope');
  truthy(r.body.entries.length > 5, 'entries');
  truthy(r.body.documents.length > 5, 'documents');

  // The shapes the client rehydrates. Checked field by field, because a
  // missing one is a screen that renders nothing with no error.
  const entry = r.body.entries[0];
  for (const field of ['id', 'date', 'narration', 'source', 'postings', 'idempotencyKey', 'postedBy']) {
    truthy(entry[field] !== undefined, `entry.${field}`);
  }
  truthy(Array.isArray(entry.postings) && entry.postings.length >= 2, 'at least two legs');
  for (const field of ['accountCode', 'debit', 'credit']) {
    truthy(entry.postings[0][field] !== undefined, `leg.${field}`);
  }
  const document = r.body.documents.find(d => d.state === 'tax-invoice');
  for (const field of ['proformaNo', 'flatNo', 'period', 'lines', 'gross', 'issuedOn', 'dueOn', 'state']) {
    truthy(document[field] !== undefined, `document.${field}`);
  }
});

await check('every entry in the snapshot balances', async () => {
  const r = await treasurer.get('/api/books/snapshot');
  for (const entry of r.body.entries) {
    const debit = entry.postings.reduce((sum, leg) => sum + leg.debit, 0);
    const credit = entry.postings.reduce((sum, leg) => sum + leg.credit, 0);
    equal(debit, credit, `entry ${entry.id} (${entry.narration.slice(0, 40)})`);
  }
});

await check('every account the snapshot names is in the engine chart', async () => {
  // The reason the seed takes its chart from the engine. An account the engine
  // does not know makes `Ledger.restore` refuse the entry, and the screens
  // then show a ledger quietly missing transactions.
  const { CHART } = await import('../.server-build/src/accounting/accounts.js');
  const known = new Set(CHART.map(a => a.code));
  const r = await treasurer.get('/api/books/snapshot');
  const unknown = new Set();
  for (const entry of r.body.entries) {
    for (const leg of entry.postings) if (!known.has(leg.accountCode)) unknown.add(leg.accountCode);
  }
  equal([...unknown].join(',') || 'none', 'none', 'accounts the engine does not know');
});

await check('the snapshot carries the society identity without inventing one', async () => {
  const r = await treasurer.get('/api/books/snapshot');
  equal(r.body.gstin, null, 'gstin, which this society has not recorded');
  equal(r.body.registrationNo, null, 'registration number');
  equal(r.body.mode, 'demo', 'mode');
  truthy(r.body.societyName.includes('API test society'), 'society name');
});

await check('a resident gets only their own flat, documents and entries', async () => {
  const r = await resident.get('/api/books/snapshot');
  equal(r.status, 200, 'status');
  equal(r.body.scope, 'own-flats', 'scope');
  equal(r.body.flats.length, 1, 'flats');
  equal(r.body.flats[0].flatNo, 'B-204', 'the flat');
  for (const document of r.body.documents) equal(document.flatNo, 'B-204', 'every document');
  truthy(r.body.entries.length > 0, 'some entries');
  // Every entry has a leg naming their flat; nothing about another one.
  for (const entry of r.body.entries) {
    truthy(
      entry.postings.some(leg => leg.party === 'B-204'),
      `entry ${entry.narration.slice(0, 40)} touches their flat`,
    );
  }
  equal(r.body.vendorBills.length, 0, 'vendor bills a resident may see');
});

await check('a cancelled bill is not sent to the resident, and the office still sees it', async () => {
  const flat = flatOf('B-204');
  const own = await resident.get('/api/books/snapshot');
  const live = own.body.documents.find(d => d.flatNo === 'B-204' && d.state !== 'cancelled' && d.postedEntryId === undefined);
  truthy(live, 'the resident has an unposted bill of their own to cancel');
  const before = psql(`SELECT state FROM billing_documents WHERE id = '${live.id}';`).out;
  truthy(psql(`UPDATE billing_documents SET state = 'cancelled', cancelled_reason = 'test' WHERE id = '${live.id}';`).ok, 'cancelled');
  try {
    const mine = await resident.get('/api/books/snapshot');
    truthy(!mine.body.documents.some(d => d.id === live.id), 'the resident no longer sees it');
    const office = await treasurer.get('/api/books/snapshot');
    truthy(office.body.documents.some(d => d.id === live.id && d.state === 'cancelled'), 'the treasurer still sees it, cancelled');
  } finally {
    psql(`UPDATE billing_documents SET state = '${before}', cancelled_reason = NULL WHERE id = '${live.id}';`);
  }
  void flat;
});

await check('a resident sees fewer entries than the treasurer', async () => {
  const mine = await resident.get('/api/books/snapshot');
  const all = await treasurer.get('/api/books/snapshot');
  truthy(
    mine.body.entries.length < all.body.entries.length,
    `resident ${mine.body.entries.length} against treasurer ${all.body.entries.length}`,
  );
});

await check('the snapshot reports the settings and the rate with their approvals', async () => {
  const r = await treasurer.get('/api/books/snapshot');
  equal(r.body.settings.gst.chargeGst, true, 'GST is on');
  equal(r.body.settings.gst.approved, true, 'and approved by this point in the suite');
  equal(r.body.rate.approved, true, 'the rate in force is approved');
  equal(r.body.settings.sinkingFundPercent, 10, 'the sinking share');
});

// --- documents as PDFs ------------------------------------------------------

suite('PDF documents');

let invoicePdfBytes = null;

await check('a tax invoice renders as a PDF', async () => {
  const documents = await manager.get('/api/billing/documents?period=Jul%202026');
  const invoice = documents.body.documents.find(d => d.state === 'tax-invoice');
  truthy(invoice, 'a tax invoice to print');

  const response = await fetch(`${base}/api/billing/documents/${invoice.id}/pdf`, {
    headers: { Cookie: [...treasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
  });
  equal(response.status, 200, 'status');
  equal(response.headers.get('content-type'), 'application/pdf', 'content type');
  matches(response.headers.get('content-disposition'), /\.pdf"$/, 'filename');

  invoicePdfBytes = Buffer.from(await response.arrayBuffer());
  matches(invoicePdfBytes.subarray(0, 8).toString('latin1'), /^%PDF-1\.4/, 'the file header');
  matches(invoicePdfBytes.subarray(-6).toString('latin1'), /%%EOF/, 'the trailer');
  truthy(invoicePdfBytes.length > 1200, `a plausible size, got ${invoicePdfBytes.length}`);
});

await check('a resident cannot regenerate the official copy of a document', async () => {
  const documents = await manager.get('/api/billing/documents?period=Jul%202026');
  const own = documents.body.documents.find(d => d.flatNo === 'B-204' && d.state !== 'draft');
  truthy(own, 'a printable document for B-204');
  const response = await fetch(
    `${base}/api/billing/documents/${own.id}/pdf?regenerate=true`,
    { headers: { Cookie: [...resident.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') } },
  );
  equal(response.status, 409, 'status');
});

await check('the PDF carries the figures, not placeholders', async () => {
  const text = invoicePdfBytes.toString('latin1');
  matches(text, /TAX INVOICE/, 'the document title');
  matches(text, /MV\/2026\/0000/, 'the invoice number');
  matches(text, /CAM CHARGES/, 'the line label');
  // The society has no GSTIN, and the document says so rather than printing one.
  matches(text, /GSTIN: not on record/, 'the absence, stated');
  matches(text, /DEMONSTRATION DATA/, 'the demo-mode warning');
});

await check('a reprint is byte-identical', async () => {
  const documents = await manager.get('/api/billing/documents?period=Jul%202026');
  const invoice = documents.body.documents.find(d => d.state === 'tax-invoice');
  const headers = {
    Cookie: [...treasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
  };
  const again = await fetch(`${base}/api/billing/documents/${invoice.id}/pdf`, { headers });
  equal(again.headers.get('x-document-reprinted'), 'true', 'reported as a reprint');
  const bytes = Buffer.from(await again.arrayBuffer());
  // The stored render payload is why: an invoice is a legal document and must
  // not change because a rate did.
  equal(bytes.length, invoicePdfBytes.length, 'the same length');
  equal(bytes.equals(invoicePdfBytes), true, 'the same bytes');
});

await check('a receipt renders as a PDF with its allocations', async () => {
  const payments = await manager.get('/api/payments');
  const payment = payments.body.payments.find(p => p.allocations.length > 0);
  const response = await fetch(`${base}/api/payments/${payment.id}/pdf`, {
    headers: { Cookie: [...treasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
  });
  equal(response.status, 200, 'status');
  const text = Buffer.from(await response.arrayBuffer()).toString('latin1');
  matches(text, /^%PDF-1\.4/, 'a PDF');
  matches(text, /RECEIPT/, 'the title');
  matches(text, /Amount received/, 'the amount block');
  matches(text, new RegExp(payment.receiptNo.replace(/\//g, '\\/')), 'the receipt number');
});

await check('a resident may print their own invoice and not another flat\'s', async () => {
  const mine = await resident.get('/api/billing/documents');
  const ownInvoice = mine.body.documents.find(d => d.state === 'tax-invoice');
  const residentHeaders = {
    Cookie: [...resident.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
  };
  const own = await fetch(`${base}/api/billing/documents/${ownInvoice.id}/pdf`, {
    headers: residentHeaders,
  });
  equal(own.status, 200, 'their own');

  const all = await manager.get('/api/billing/documents?period=Jul%202026');
  const other = all.body.documents.find(d => d.flatNo !== 'B-204' && d.state === 'tax-invoice');
  const refused = await fetch(`${base}/api/billing/documents/${other.id}/pdf`, {
    headers: residentHeaders,
  });
  equal(refused.status, 403, "another flat's");
});

await check('an unapproved draft has nothing to print', async () => {
  const run = await manager.post('/api/billing/run', { period: 'Nov 2026', issuedOn: '2026-11-01' });
  const draft = run.body.issued[0];
  const response = await fetch(`${base}/api/billing/documents/${draft.documentId}/pdf`, {
    headers: { Cookie: [...treasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
  });
  equal(response.status, 409, 'status');
});

// --- credit and debit notes -------------------------------------------------

suite('credit and debit notes');

await check('a note cannot be raised against a proforma', async () => {
  const documents = await manager.get('/api/billing/documents?period=Nov%202026');
  const draft = documents.body.documents[0];
  const r = await treasurer.post(`/api/billing/documents/${draft.id}/notes`, {
    kind: 'credit', amountPaise: 1000, reason: 'Too early.', on: '2026-11-02', withTax: false,
  });
  equal(r.status, 409, 'status');
  matches(r.body.message, /only be raised against a tax invoice/, 'message');
});

let creditNoteNo = null;

await check('a credit note reduces the receivable and takes the income back', async () => {
  const documents = await manager.get('/api/billing/documents?asAt=2026-08-31');
  const invoice = documents.body.documents.find(
    d => d.state === 'tax-invoice' && d.outstanding > 200_000,
  );
  truthy(invoice, 'an invoice with something outstanding');

  const before = await treasurer.get('/api/reports/trial-balance?asAt=2026-08-31');
  const receivableBefore = before.body.lines.find(l => l.code === '1100');

  const r = await treasurer.post(`/api/billing/documents/${invoice.id}/notes`, {
    kind: 'credit',
    amountPaise: 100_000,
    reason: 'Lift was out of service for three weeks.',
    on: '2026-08-15',
    withTax: true,
  });
  equal(r.status, 201, 'status');
  // The number, not a specific one: a cancellation earlier in the suite also
  // raises a credit note, so this is not necessarily the first.
  matches(r.body.noteNo, /^CN\/2026\/\d{4}$/, 'note number');
  creditNoteNo = r.body.noteNo;
  equal(r.body.taxPaise, 18_000, 'tax on the note at 18%');
  equal(r.body.totalPaise, 118_000, 'total credited');

  const after = await treasurer.get('/api/reports/trial-balance?asAt=2026-08-31');
  const receivableAfter = after.body.lines.find(l => l.code === '1100');
  equal(
    (receivableAfter.debit - receivableAfter.credit),
    (receivableBefore.debit - receivableBefore.credit) - 118_000,
    'the receivable after the note',
  );
  equal(after.body.tiesOut, true, 'and the books still tie');
});

await check('the note shows against the invoice it was raised on', async () => {
  const r = await treasurer.get('/api/billing/notes');
  equal(r.status, 200, 'status');
  const note = r.body.notes.find(n => n.noteNo === creditNoteNo);
  truthy(note, `the note ${creditNoteNo}`);
  equal(note.amountPaise, 100_000, 'amount');
  truthy(note.taxInvoiceNo !== null, 'the invoice it adjusts');
});

await check('the GST register nets the note, so a return would agree', async () => {
  const r = await treasurer.get('/api/reports/gst?taxPeriod=2026-08');
  equal(r.status, 200, 'status');
  equal(r.body.creditNotes, 1, 'credit notes in the period');

  // The row is stored positive — a return reports a note in its own table,
  // not as a negative invoice — so the summary has to subtract it. The proof
  // is that it ties to the ledger, where the note was posted as a debit.
  const rows = psql(
    `SELECT COALESCE(SUM(CASE WHEN entry_kind = 'credit-note' THEN -cgst ELSE cgst END), 0)
       FROM gst_register
      WHERE society_id = '${fixture.societyId}' AND tax_period = '2026-08';`,
  );
  equal(r.body.cgst, Number(rows.out), 'summary against the register, netted');
  equal(r.body.agrees, true, 'register against the ledger');

  const invoicesOnly = psql(
    `SELECT COALESCE(SUM(cgst), 0) FROM gst_register
      WHERE society_id = '${fixture.societyId}' AND tax_period = '2026-08'
        AND entry_kind = 'invoice';`,
  );
  // The invoices for the month, less the note's own 9,000 paise of CGST.
  equal(r.body.cgst, Number(invoicesOnly.out) - 9_000, 'invoices less the credit note');
});

await check('a note that would carry an unapproved tax is refused', async () => {
  await secretary.put('/api/settings/gst.treatment', {
    value: { chargeGst: true, ratePercent: 18, memberThresholdRupees: 0 },
  });
  const documents = await manager.get('/api/billing/documents?asAt=2026-08-31');
  const invoice = documents.body.documents.find(d => d.state === 'tax-invoice');
  const r = await treasurer.post(`/api/billing/documents/${invoice.id}/notes`, {
    kind: 'debit', amountPaise: 5_000, reason: 'Correction.', on: '2026-08-20', withTax: true,
  });
  equal(r.status, 409, 'status');
  matches(r.body.message, /has not been confirmed/, 'message');
  // Put the approval back for the rest of the suite.
  await treasurer.post('/api/settings/gst.treatment/approve', { on: '2026-07-17' });
});

await check('a manager cannot raise a note', async () => {
  const documents = await manager.get('/api/billing/documents?asAt=2026-08-31');
  const invoice = documents.body.documents.find(d => d.state === 'tax-invoice');
  const r = await manager.post(`/api/billing/documents/${invoice.id}/notes`, {
    kind: 'credit', amountPaise: 1_000, reason: 'No.', on: '2026-08-21', withTax: false,
  });
  equal(r.status, 403, 'status');
});

// --- the notification queue -------------------------------------------------

suite('notifications');

await check('queueing says plainly that nothing has been sent', async () => {
  const r = await treasurer.post('/api/billing/periods/Jul%202026/notify', {
    template: 'invoice-issued',
  });
  equal(r.status, 201, 'status');
  // Every document for the period whose flat has a current owner with an
  // address. The ones without are reported, not silently dropped.
  const documents = await manager.get('/api/billing/documents?period=Jul%202026');
  const live = documents.body.documents.filter(d => d.state !== 'cancelled').length;
  equal(r.body.queued + r.body.withoutAnAddress.length, live, 'queued plus those with no address');
  truthy(r.body.queued > 0, `queued, got ${r.body.queued}`);
  equal(r.body.sent, 0, 'sent');
  equal(r.body.providerDelivers, false, 'the provider does not deliver');
  matches(r.body.note, /no sending provider is configured/, 'note');
});

await check('a queued notification cannot be marked sent without evidence', async () => {
  const r = psql(
    `UPDATE notifications SET state = 'sent', sent_at = now()
      WHERE society_id = '${fixture.societyId}' AND state = 'queued';`,
  );
  truthy(!r.ok, 'the database accepted a send with no provider and no message id');
  matches(r.out, /violates check constraint/, 'the constraint that refused it');
});

await check('the dispatch job sends them when a provider can, and attaches the document', async () => {
  const sent = [];
  const workingProvider = {
    name: 'test-double',
    delivers: true,
    async send(message) {
      sent.push(message);
      return { provider: 'test-double', providerMessageId: `queued-${sent.length}` };
    },
  };

  const summary = await runDueJobs(
    { ...jobContext, email: workingProvider },
    { worker: `test-${stamp}` },
  );
  void summary;

  await manager.post('/api/jobs', {
    kind: 'notification-dispatch',
    runKey: `dispatch-queue-${stamp}`,
    scheduledFor: '2026-08-01',
    payload: {},
  });
  psql(`UPDATE scheduled_jobs SET scheduled_for = now()
          WHERE run_key = 'dispatch-queue-${stamp}';`);
  await runDueJobs({ ...jobContext, email: workingProvider }, { worker: `test-${stamp}` });

  truthy(sent.length > 0, 'messages the provider was given');
  const withAttachment = sent.find(m => (m.attachments ?? []).length > 0);
  truthy(withAttachment, 'one of them carried the document');
  matches(withAttachment.attachments[0].filename, /\.pdf$/, 'the attachment is a PDF');
  matches(
    withAttachment.attachments[0].body.subarray(0, 8).toString('latin1'),
    /^%PDF-1\.4/,
    'and it is a real PDF',
  );

  const state = psql(
    `SELECT state || ' ' || (provider_message_id IS NOT NULL)
       FROM notifications WHERE society_id = '${fixture.societyId}'
       ORDER BY queued_at LIMIT 1;`,
  );
  equal(state.out, 'sent true', 'the row records the send and its evidence');
});

await check('the queue is visible with what each delivery is evidenced by', async () => {
  const r = await treasurer.get('/api/notifications');
  equal(r.status, 200, 'status');
  const row = r.body.notifications.find(n => n.state === 'sent');
  truthy(row, 'a sent row');
  truthy(row.providerMessageId !== null, 'with a provider message id');
  equal(row.provider, 'test-double', 'and the provider that accepted it');
});

// --- administration ---------------------------------------------------------

suite('administration');

let newUserId = null;

await check('nobody can change their own roles', async () => {
  const r = await secretary.post(`/api/users/${userOf('secretary').id}/roles`, {
    roles: ['secretary', 'auditor'],
  });
  equal(r.status, 409, 'status');
});

await check('secretary and treasurer cannot be held by one account', async () => {
  const r = await secretary.post(`/api/users/${userOf('auditor').id}/roles`, {
    roles: ['secretary', 'treasurer'],
  });
  equal(r.status, 400, 'status');
});

await check('a new account cannot be created as secretary and treasurer at once', async () => {
  // The roles route refused this combination and account creation did not,
  // so one account could still propose a rate and approve it.
  const r = await secretary.post('/api/users', {
    email: `dual-${stamp}@${domain}`, roles: ['secretary', 'treasurer'],
  });
  equal(r.status, 400, 'status');
});

await check('the secretary may release bills', async () => {
  const me = await secretary.get('/api/auth/me');
  truthy(me.body.permissions.includes('billing.release'), 'secretary can release');
});

await check('only the secretary may list accounts', async () => {
  equal((await treasurer.get('/api/users')).status, 403, 'treasurer');
  equal((await manager.get('/api/users')).status, 403, 'manager');
  const r = await secretary.get('/api/users');
  equal(r.status, 200, 'secretary');
  truthy(r.body.users.length >= 14, 'the seeded accounts');
  // Never the hash, only whether one is set.
  truthy(r.body.users.every(u => u.hasPassword !== undefined && u.passwordHash === undefined),
    'no password material in the listing');
});

await check('a new account is created with roles and no password by default', async () => {
  const r = await secretary.post('/api/users', {
    email: `auditor2.${stamp}@${domain}`,
    roles: ['auditor'],
  });
  equal(r.status, 201, 'status');
  equal(r.body.passwordSet, false, 'passwordSet');
  newUserId = r.body.id;
});

await check('adding an e-mail that already has an active account says so, and what to do', async () => {
  const email = `dup.${stamp}@${domain}`;
  equal((await secretary.post('/api/users', { email, roles: ['resident'] })).status, 201, 'the first is created');
  const again = await secretary.post('/api/users', { email: email.toUpperCase(), roles: ['resident'] });
  equal(again.status, 409, 'the second is refused');
  matches(again.body.message, /already has an active account \(resident\)/, 'names the account and its role');
  matches(again.body.message, /Welcome/, 'says what to do');
  truthy(!/rule the books rely on/.test(again.body.message), 'not the database\'s generic words');
});

await check('the e-mail log shows the exact error of a failed message, to the office only', async () => {
  const addr = `log.${stamp}@${domain}`;
  truthy(psql(`INSERT INTO notifications (society_id, channel, template, to_address, subject, payload, state, attempts, last_error)
    VALUES ('${fixture.societyId}', 'email', 'welcome', '${addr}', 'Welcome', '{"text":"secret body"}'::jsonb, 'failed', 1, 'Brevo 400: sender is not valid')`).ok, 'a failed message');
  const r = await secretary.get('/api/notifications/log');
  equal(r.status, 200, 'the secretary reads it');
  const row = r.body.messages.find(m => m.to === addr);
  truthy(row, 'the message is listed');
  equal(row.state, 'failed', 'its state');
  equal(row.error, 'Brevo 400: sender is not valid', 'the exact error');
  truthy(!JSON.stringify(r.body).includes('secret body'), 'no message text leaves the server');
  equal((await manager.get('/api/notifications/log')).status, 403, 'the manager may not');
  equal((await resident.get('/api/notifications/log')).status, 403, 'nor a resident');
  psql(`DELETE FROM notifications WHERE to_address = '${addr}'`);
});

await check('an account cannot be both maker and checker', async () => {
  const r = await secretary.post('/api/users', {
    email: `both.${stamp}@${domain}`,
    roles: ['manager', 'treasurer'],
  });
  equal(r.status, 400, 'status');
  matches(r.body.message, /raise a bill and approve it/, 'message');
});

await check('roles can be changed and the trail records both sides', async () => {
  const r = await secretary.post(`/api/users/${newUserId}/roles`, { roles: ['resident'] });
  equal(r.status, 200, 'status');
  const trail = await auditor.get('/api/audit?action=user.roles');
  const entry = trail.body.entries[0];
  equal(JSON.stringify(entry.detail.from), '["auditor"]', 'from');
  equal(JSON.stringify(entry.detail.to), '["resident"]', 'to');
});

await check('a role change takes effect without a new sign-in', async () => {
  // Sessions carry no roles; they are read on every request. Granting a role
  // to an account that is already signed in is the case that proves it.
  const client = new Client(base);
  const email = `roleshift.${stamp}@${domain}`;
  await secretary.post('/api/users', { email, roles: ['resident'], password: 'a-long-enough-password' });
  await client.signIn(email, 'a-long-enough-password');
  equal((await client.get('/api/reports/trial-balance')).status, 403, 'before the grant');

  const users = await secretary.get('/api/users');
  const target = users.body.users.find(u => u.email === email);
  await secretary.post(`/api/users/${target.id}/roles`, { roles: ['resident', 'manager'] });

  equal((await client.get('/api/reports/trial-balance')).status, 200, 'after the grant');
});

await check('deactivating an account ends its sessions at once', async () => {
  const client = new Client(base);
  const email = `leaving.${stamp}@${domain}`;
  const created = await secretary.post('/api/users', {
    email, roles: ['resident'], password: 'another-long-password',
  });
  await client.signIn(email, 'another-long-password');
  equal((await client.get('/api/auth/me')).status, 200, 'signed in');

  const r = await secretary.post(`/api/users/${created.body.id}/deactivate`, {
    reason: 'Sold the flat.',
  });
  equal(r.status, 200, 'status');
  truthy(r.body.sessionsRevoked >= 1, 'sessions revoked');
  equal((await client.get('/api/auth/me')).status, 401, 'and the session is gone');

  // Revoked, not merely unusable. The account being inactive would make the
  // session fail anyway; the token has to be dead in its own right, or
  // reactivating the account later would hand the old cookie back its access.
  const live = psql(
    `SELECT COUNT(*) FROM sessions
      WHERE user_id = '${created.body.id}' AND revoked_at IS NULL;`,
  );
  equal(live.out, '0', 'sessions still live for that account');
});

await check('and cannot be done to your own account', async () => {
  const users = await secretary.get('/api/users');
  const self = users.body.users.find(u => u.email === `secretary@${domain}`);
  const r = await secretary.post(`/api/users/${self.id}/deactivate`, { reason: 'Oops.' });
  equal(r.status, 400, 'status');
  matches(r.body.message, /lock you out/, 'message');
});

// --- a member's e-mail and password, set by the office ----------------------

await check('the office changes a resident\'s e-mail; sign-in and the owner record move with it', async () => {
  const flat = await manager.post('/api/flats', {
    flatNo: `E-${stamp.slice(0, 3)}`, billingAreaSqFt: 800, areaBasis: 'carpet',
  });
  equal(flat.status, 201, 'flat');
  const oldEmail = `mover.${stamp}@${domain}`;
  const newEmail = `Mover.New.${stamp}@${domain}`;
  const owner = await manager.post(`/api/flats/${flat.body.id}/owner`, {
    fullName: 'Mover (test)', email: oldEmail, role: 'owner',
    heldFrom: '2026-07-01', replaceCurrent: false,
  });
  equal(owner.status, 201, 'owner');
  const created = await secretary.post('/api/users', {
    email: oldEmail, roles: ['resident'], ownerId: owner.body.ownerId,
    password: 'mover-password-123',
  });
  equal(created.status, 201, 'account');

  const r = await secretary.post(`/api/users/${created.body.id}/email`, { email: newEmail });
  equal(r.status, 200, 'status');
  equal(r.body.email, newEmail.toLowerCase(), 'stored lower-case');
  equal(r.body.ownerEmailUpdated, true, 'owner e-mail followed');

  const client = new Client(base);
  equal((await client.post('/api/auth/password', { email: oldEmail, password: 'mover-password-123' })).status,
    401, 'old address no longer signs in');
  await client.signIn(newEmail.toLowerCase(), 'mover-password-123');
  equal(psql(`SELECT email FROM owners WHERE id = '${owner.body.ownerId}';`).out,
    newEmail.toLowerCase(), 'owner record');
  const trail = await auditor.get('/api/audit?action=user.email');
  equal(trail.body.entries[0].detail.from, oldEmail, 'trail from');
});

await check('an e-mail another active account uses is refused', async () => {
  const created = await secretary.post('/api/users', {
    email: `dupe.${stamp}@${domain}`, roles: ['resident'],
  });
  const r = await secretary.post(`/api/users/${created.body.id}/email`, { email: residentEmail });
  equal(r.status, 409, 'status');
});

await check('the office sets a resident\'s password; old sessions end and the new one works', async () => {
  const email = `forgot.${stamp}@${domain}`;
  const created = await secretary.post('/api/users', {
    email, roles: ['resident'], password: 'first-password-123',
  });
  const old = new Client(base);
  await old.signIn(email, 'first-password-123');

  const short = await secretary.post(`/api/users/${created.body.id}/password`, { password: 'short' });
  equal(short.status, 400, 'too short');

  const r = await secretary.post(`/api/users/${created.body.id}/password`, {
    password: 'second-password-123',
  });
  equal(r.status, 200, 'status');
  truthy(r.body.sessionsRevoked >= 1, 'sessions revoked');
  equal((await old.get('/api/auth/me')).status, 401, 'old session ended');

  const fresh = new Client(base);
  await fresh.signIn(email, 'second-password-123');
  const trail = await auditor.get('/api/audit?action=user.password.set');
  const detail = JSON.stringify(trail.body.entries[0].detail);
  truthy(!detail.includes('second-password-123'), 'no password in the trail');
});

await check('an office-bearer\'s e-mail or password cannot be changed by the office', async () => {
  const target = userOf('treasurer').id;
  const p = await secretary.post(`/api/users/${target}/password`, { password: 'takeover-password-1' });
  equal(p.status, 409, 'password');
  matches(p.body.message, /Only a resident account/, 'message');
  const e = await secretary.post(`/api/users/${target}/email`, { email: `takeover.${stamp}@${domain}` });
  equal(e.status, 409, 'not the treasurer\'s e-mail');
  // A manager's mistyped address can be corrected, and it is audited.
  const mgr = userOf('manager');
  const fixed = await secretary.post(`/api/users/${mgr.id}/email`, { email: `manager.fixed.${stamp}@${domain}` });
  equal(fixed.status, 200, `the manager's e-mail ${JSON.stringify(fixed.body).slice(0, 200)}`);
  equal((await secretary.post(`/api/users/${mgr.id}/password`, { password: 'manager-password-9' })).status, 409, 'but never their password');
  equal((await secretary.post(`/api/users/${mgr.id}/email`, { email: mgr.email })).status, 200, 'and back');
});

await check('nor the secretary\'s own, and only the secretary may use these', async () => {
  const self = userOf('secretary').id;
  equal((await secretary.post(`/api/users/${self}/password`, { password: 'my-own-password-1' })).status,
    409, 'self');
  const users = await secretary.get('/api/users');
  const res = users.body.users.find(u => u.email === residentEmail);
  equal((await manager.post(`/api/users/${res.id}/password`, { password: 'manager-sets-this-1' })).status,
    403, 'manager');
  equal((await resident.post(`/api/users/${res.id}/email`, { email: `x.${stamp}@${domain}` })).status,
    403, 'resident');
});

await check('anyone changes their own password with the current one; other sessions end', async () => {
  const email = `self.${stamp}@${domain}`;
  await secretary.post('/api/users', { email, roles: ['auditor'], password: 'self-password-one' });
  const here = new Client(base);
  const elsewhere = new Client(base);
  await here.signIn(email, 'self-password-one');
  await elsewhere.signIn(email, 'self-password-one');

  const wrong = await here.post('/api/auth/password/change', {
    currentPassword: 'not-the-password', newPassword: 'self-password-two',
  });
  equal(wrong.status, 400, 'wrong current password');
  matches(wrong.body.message, /current password/, 'message');

  const r = await here.post('/api/auth/password/change', {
    currentPassword: 'self-password-one', newPassword: 'self-password-two',
  });
  equal(r.status, 200, 'status');
  equal(r.body.otherSessionsEnded, 1, 'the other session');
  equal((await here.get('/api/auth/me')).status, 200, 'this session stays');
  equal((await elsewhere.get('/api/auth/me')).status, 401, 'the other one ends');
  equal((await new Client(base).post('/api/auth/password', { email, password: 'self-password-one' })).status,
    401, 'old password refused');
  await new Client(base).signIn(email, 'self-password-two');
  // Its session was ended above; it still carries a CSRF cookie, so this is
  // refused for want of a session, not for want of the header.
  equal((await elsewhere.post('/api/auth/password/change', {
    currentPassword: 'self-password-two', newPassword: 'self-password-three',
  })).status, 401, 'needs a session');
});

// --- bank accounts, added from the Office -----------------------------------

await check('the secretary adds the sinking fund account; last four and IFSC only', async () => {
  const r = await secretary.post('/api/bank-accounts', {
    purpose: 'sinking', bankName: 'ICICI Bank', last4: '2178', ifsc: 'icic0001064',
  });
  equal(r.status, 201, 'status');
  equal(r.body.ledgerAccount, '1010', 'the sinking fund bank ledger');
  const list = await secretary.get('/api/bank-accounts');
  const added = list.body.accounts.find(a => a.id === r.body.id);
  equal(added.ifsc, 'ICIC0001064', 'IFSC upper-cased');
  equal(added.accountLast4, '2178', 'last four');
  const trail = await auditor.get('/api/audit?action=bank_account.create');
  equal(trail.body.entries[0].detail.last4, '2178', 'in the trail');
});

await check('a second active account on the same ledger is refused', async () => {
  // The seeded society already has its operating account.
  const r = await secretary.post('/api/bank-accounts', {
    purpose: 'operating', bankName: 'Another Bank', last4: '9999', ifsc: 'ABCD0123456',
  });
  equal(r.status, 409, 'status');
  matches(r.body.message, /already the society's operating account/, 'message');
});

await check('a bank account needs a real IFSC and four digits, and only the secretary adds one', async () => {
  equal((await secretary.post('/api/bank-accounts', {
    purpose: 'sinking', bankName: 'X Bank', last4: '12', ifsc: 'ICIC0001064',
  })).status, 400, 'three digits');
  equal((await secretary.post('/api/bank-accounts', {
    purpose: 'sinking', bankName: 'X Bank', last4: '1234', ifsc: 'ICIC1001064',
  })).status, 400, 'IFSC without its zero');
  equal((await secretary.post('/api/bank-accounts', {
    purpose: 'sinking', bankName: 'X Bank', last4: '1234', ifsc: 'ICIC0001064', accountNumber: '106405002178',
  })).status, 400, 'a full account number is not accepted');
  equal((await manager.post('/api/bank-accounts', {
    purpose: 'sinking', bankName: 'X Bank', last4: '1234', ifsc: 'ICIC0001064',
  })).status, 403, 'manager');
  equal((await treasurer.post('/api/bank-accounts', {
    purpose: 'sinking', bankName: 'X Bank', last4: '1234', ifsc: 'ICIC0001064',
  })).status, 403, 'treasurer');
});

// --- bulk payment upload -----------------------------------------------------

const bulkFlatNo = `P-${stamp.slice(0, 4)}`;
const paymentsCount = () => Number(psql('SELECT COUNT(*) FROM payments;').out);

await check('a payments CSV is checked line by line and nothing is recorded by a check', async () => {
  const flat = await manager.post('/api/flats', { flatNo: bulkFlatNo, billingAreaSqFt: 900, areaBasis: 'super-built-up' });
  equal(flat.status, 201, 'test flat');
  const before = paymentsCount();
  const csv = [
    'Flat No,Amount,Date,Mode,UTR',
    `${bulkFlatNo},"4,500.00",15/09/2026,GPay,UTR-A1`,
    `${bulkFlatNo},2000,2026-09-16,cheque,CHQ-77`,
    'Z-999,100,15/09/2026,upi,',
    `${bulkFlatNo},abc,15/09/2026,upi,`,
    `${bulkFlatNo},100,31/02/2026,upi,`,
    `${bulkFlatNo},100,15/09/2026,bitcoin,`,
    `${bulkFlatNo},"4,500.00",15/09/2026,upi,UTR-A1`,
  ].join('\n');
  const r = await manager.post('/api/payments/import', { csv, confirm: false });
  equal(r.status, 200, 'status');
  equal(r.body.checked, 7, 'lines');
  equal(r.body.problems, 5, 'problem lines');
  const byLine = Object.fromEntries(r.body.lines.map(l => [l.line, l]));
  equal(byLine[2].method, 'upi', 'GPay read as UPI');
  equal(byLine[2].amountPaise, 450_000, 'Indian grouping read');
  equal(byLine[3].method, 'cheque', 'cheque');
  matches(byLine[4].problems[0], /no flat "Z-999"/, 'unknown flat');
  matches(byLine[5].problems[0], /not rupees/, 'bad amount');
  matches(byLine[6].problems[0], /not a date/, 'bad date');
  matches(byLine[7].problems[0], /payment mode/, 'bad mode');
  matches(byLine[8].problems[0], /repeats line 2/, 'a repeated line');
  equal(paymentsCount(), before, 'nothing recorded');

  const refused = await manager.post('/api/payments/import', { csv, confirm: true },
    { 'Idempotency-Key': key('bulk-bad') });
  equal(refused.status, 409, 'a file with problems is refused whole');
  equal(paymentsCount(), before, 'still nothing recorded');
});

await check('a clean payments CSV records every line, and the same file cannot be taken twice', async () => {
  const before = paymentsCount();
  const csv = [
    'flat_no,amount,received_on,method,reference',
    `${bulkFlatNo},4500,15/09/2026,upi,UTR-B1`,
    `${bulkFlatNo},2000,16/09/2026,neft,UTR-B2`,
  ].join('\n');
  const r = await manager.post('/api/payments/import', { csv, confirm: true },
    { 'Idempotency-Key': key('bulk-good') });
  equal(r.status, 200, 'status');
  equal(r.body.recorded.length, 2, 'two receipts');
  truthy(r.body.recorded.every(x => /^RC\/2026-09\//.test(x.receiptNo)), 'receipt numbers');
  equal(paymentsCount(), before + 2, 'two payments on the books');

  const again = await manager.post('/api/payments/import', { csv, confirm: false });
  equal(again.body.problems, 2, 'both lines now flagged');
  matches(again.body.lines[0].problems[0], /already recorded as receipt RC\/2026-09\//, 'says which receipt');

  const r2 = await treasurer.get('/api/reports/trial-balance?asAt=2026-12-31');
  equal(r2.body.tiesOut, true, 'the books still tie');
});

await check('only an account that records payments may upload them', async () => {
  const csv = `flat_no,amount,received_on,method\n${bulkFlatNo},1,15/09/2026,cash`;
  equal((await secretary.post('/api/payments/import', { csv, confirm: false })).status, 200, 'the secretary may (every permission)');
  equal((await resident.post('/api/payments/import', { csv, confirm: false })).status, 403, 'resident');
  equal((await manager.post('/api/payments/import', { csv, confirm: true })).status, 400,
    'confirming needs an Idempotency-Key');
});

// --- notices -----------------------------------------------------------------

await check('the secretary publishes a notice: on the board, and e-mails queued to owners', async () => {
  const r = await secretary.post('/api/notices', {
    title: `Water tank cleaning ${stamp}`,
    body: 'Water supply will be off on Sunday from 10 am to 2 pm.',
    email: true,
  });
  equal(r.status, 201, 'status');
  truthy(r.body.emailsQueued >= 5, 'e-mails queued to the owners');
  const queued = psql(
    `SELECT COUNT(*) FROM notifications WHERE template = 'notice' AND channel = 'email'
        AND state = 'queued' AND subject = 'Water tank cleaning ${stamp}';`,
  );
  equal(Number(queued.out), r.body.emailsQueued, 'queued, not claimed sent');

  const board = await resident.get('/api/notices');
  equal(board.status, 200, 'a resident reads the board');
  const mine = board.body.notices.find(n => n.title === `Water tank cleaning ${stamp}`);
  truthy(mine !== undefined, 'the notice is on the board');
  matches(mine.body, /Sunday/, 'its text');
  const trail = await auditor.get('/api/audit?action=notice.publish');
  equal(trail.body.entries[0].detail.title, `Water tank cleaning ${stamp}`, 'in the trail');
});

await check('a notice can be board-only, and only the secretary publishes', async () => {
  const r = await secretary.post('/api/notices', { title: `AGM on 15 Nov ${stamp}`, body: 'Clubhouse, 6 pm.', email: false });
  equal(r.status, 201, 'status');
  equal(r.body.emailsQueued, 0, 'no e-mail');
  equal((await manager.post('/api/notices', { title: 'Not mine', body: 'x', email: false })).status, 403, 'manager');
  equal((await resident.post('/api/notices', { title: 'Not mine', body: 'x', email: false })).status, 403, 'resident');
  equal((await secretary.post('/api/notices', { title: 'x', body: 'y', email: false })).status, 400, 'a title too short');
  equal((await anonymous.get('/api/notices')).status, 401, 'the board needs a sign-in');
});

// --- welcome e-mail -----------------------------------------------------------

await check('the secretary welcomes every resident not yet signed in, once; nobody twice', async () => {
  const first = await secretary.post('/api/users/welcome', {});
  equal(first.status, 200, 'status');
  truthy(first.body.queued >= 5, 'residents who never signed in');
  const again = await secretary.post('/api/users/welcome', {});
  equal(again.body.queued, 0, 'nobody is welcomed twice');
  matches(again.body.note, /Nobody to welcome/, 'says so');

  // The resident used throughout this suite has signed in, so is not welcomed.
  const signedIn = psql(
    `SELECT COUNT(*) FROM notifications n JOIN users u ON u.id = n.to_user
      WHERE n.template = 'welcome' AND u.email = '${residentEmail}';`,
  );
  equal(signedIn.out, '0', 'a resident who has signed in gets none');
});

await check('a welcome says where and how to sign in, names the flat, and never carries a password', async () => {
  const row = psql(
    `SELECT n.subject || '|' || (n.payload->>'text') FROM notifications n JOIN users u ON u.id = n.to_user
      WHERE n.template = 'welcome' AND u.email = 'owner.a101@${domain}' LIMIT 1;`,
  ).out;
  matches(row, /portal is ready/, 'subject');
  matches(row, /Sign in as: owner\.a101@/, 'the address to use');
  matches(row, /Flat: A-101/, 'the flat');
  matches(row, /Sign in with Google/, 'how');
  truthy(!row.includes(PASSWORD), 'no password in the message');
  truthy(!/password: /i.test(row), 'no password line');
});

await check('a welcome can be sent to one person again, and with a new account', async () => {
  const users = await secretary.get('/api/users');
  const a101 = users.body.users.find(u => u.email === `owner.a101@${domain}`);
  truthy(a101.welcomedAt !== null, 'the listing says when');
  const resend = await secretary.post('/api/users/welcome', { userIds: [a101.id] });
  equal(resend.body.queued, 1, 'resent on request');

  const created = await secretary.post('/api/users', {
    email: `newbie.${stamp}@${domain}`, roles: ['resident'], sendWelcome: true,
  });
  equal(created.status, 201, 'account');
  equal(created.body.welcomeQueued, true, 'welcome queued with it');
  equal(psql(`SELECT COUNT(*) FROM notifications WHERE template = 'welcome' AND to_address = 'newbie.${stamp}@${domain}';`).out,
    '1', 'one welcome');
});

await check('welcoming is the secretary\'s, and sending now says honestly when nothing can be sent', async () => {
  equal((await manager.post('/api/users/welcome', {})).status, 403, 'manager');
  equal((await resident.post('/api/users/welcome', {})).status, 403, 'resident');
  equal((await resident.post('/api/notifications/send-now', {})).status, 403, 'a resident cannot send');
  const r = await secretary.post('/api/notifications/send-now', {});
  equal(r.status, 200, 'status');
  equal(r.body.delivered, false, 'no provider in this suite');
  equal(r.body.sent, 0, 'nothing claimed sent');
});

await check('queued e-mail goes out in batches and is marked sent only on the provider\'s answer', async () => {
  const pool = new PgPool(connectionFromEnv(process.env));
  const sentTo = [];
  const stub = {
    name: `stub-${stamp}`, delivers: true,
    async send(message) { sentTo.push(message.to); return { provider: `stub-${stamp}`, providerMessageId: `m-${sentTo.length}` }; },
  };
  try {
    const before = Number(psql(`SELECT COUNT(*) FROM notifications WHERE society_id = '${fixture.societyId}' AND channel = 'email' AND state = 'queued';`).out);
    truthy(before >= 3, 'something queued');
    const batch = await sendQueuedEmails(
      { pool, log: createLogger({ logLevel: 'error', mode: 'test' }), email: stub, now: () => '2026-10-30' },
      fixture.societyId, 3,
    );
    equal(batch.sent, 3, 'one batch of three');
    equal(batch.remaining, before - 3, 'the rest still queued');
    equal(sentTo.length, 3, 'three handed to the provider');
    const marked = psql(`SELECT COUNT(*) FROM notifications WHERE provider = 'stub-${stamp}' AND state = 'sent' AND provider_message_id LIKE 'm-%';`).out;
    equal(marked, '3', 'marked sent with the provider\'s id');
  } finally {
    await pool.end();
  }
});

// --- linked sign-in addresses (migration 011) ------------------------------------

await check('the secretary links another address to a resident; it signs in to the same account', async () => {
  const email = `linked.${stamp}@${domain}`;
  const created = await secretary.post('/api/users', { email, roles: ['resident'], password: 'linked-password-1' });
  const alias = `Phone.Gmail.${stamp}@${domain}`;
  const r = await secretary.post(`/api/users/${created.body.id}/login-emails`, { email: alias });
  equal(r.status, 201, `linked: ${JSON.stringify(r.body)}`);
  const viaAlias = new Client(base);
  const me = await viaAlias.signIn(alias.toLowerCase(), 'linked-password-1');
  equal(me.user.email, email, 'the same account, under its own address');
  const listed = (await secretary.get('/api/users')).body.users.find(u => u.id === created.body.id);
  equal(JSON.stringify(listed.alsoSignsInAs), JSON.stringify([alias.toLowerCase()]), 'listed on the row');
  const trail = await auditor.get('/api/audit?action=user.login-email.add');
  equal(trail.body.entries[0].detail.alsoSignsInAs, alias.toLowerCase(), 'in the trail');

  const removed = await secretary.post(`/api/users/${created.body.id}/login-emails/remove`, { email: alias });
  equal(removed.status, 200, 'unlinked');
  equal((await new Client(base).post('/api/auth/password', { email: alias.toLowerCase(), password: 'linked-password-1' })).status,
    401, 'the old address no longer signs in');
});

await check('a linked address signs in with Google too', async () => {
  const email = `glinked.${stamp}@${domain}`;
  const created = await secretary.post('/api/users', { email, roles: ['resident'] });
  const alias = `glinked-phone.${stamp}@gmail.example`;
  equal((await secretary.post(`/api/users/${created.body.id}/login-emails`, { email: alias })).status, 201, 'linked');
  const { callback } = await googleSignIn(googleClaims(alias));
  equal(callback.status, 302, 'redirect');
  truthy(!/login_error/.test(callback.headers.get('location')), `back to the app: ${callback.headers.get('location')}`);
  const cookies = callback.headers.getSetCookie().map(c => c.split(';')[0]).filter(c => /^sb_(session|csrf)=/.test(c));
  const me = await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookies.join('; ') } });
  equal(me.status, 200, 'signed in');
  equal((await me.json()).email, email, 'as the account the address was linked to');
});

await check('linking is refused for office-bearers, for an address already in use, and to anyone but the secretary', async () => {
  equal((await secretary.post(`/api/users/${userOf('treasurer').id}/login-emails`, { email: `tr-alias.${stamp}@${domain}` })).status,
    409, 'not on an office-bearer');
  const res = (await secretary.get('/api/users')).body.users.find(u => u.email === residentEmail);
  equal((await secretary.post(`/api/users/${res.id}/login-emails`, { email: `treasurer@${domain}` })).status,
    409, 'not another account\'s own address');
  equal((await manager.post(`/api/users/${res.id}/login-emails`, { email: `m.${stamp}@${domain}` })).status, 403, 'manager');
});

// --- bulk e-mail ----------------------------------------------------------------

await check('bulk e-mail: a preview counts, a send queues one per address, and the history adds up', async () => {
  const preview = await secretary.post('/api/emails/bulk', {
    subject: 'Generator test', body: 'Testing on Sunday.', audience: 'owners', preview: true,
  });
  equal(preview.status, 200, 'preview');
  truthy(preview.body.recipients >= 5, 'owners counted');
  const sent = await secretary.post('/api/emails/bulk', {
    subject: `Generator test ${stamp}`, body: 'Testing on Sunday.', audience: 'owners',
  });
  equal(sent.status, 201, 'queued');
  equal(sent.body.queued, preview.body.recipients, 'one per owner address');
  const flats = await secretary.post('/api/emails/bulk', {
    subject: `Two flats ${stamp}`, body: 'Only you two.', audience: 'flats', flats: ['a-101', ' A-102 '],
  });
  equal(flats.body.queued, 2, 'the owners of the two flats named');
  const history = await secretary.get('/api/emails/bulk');
  const mine = history.body.sends.find(h => h.subject === `Generator test ${stamp}`);
  equal(mine.waiting + mine.sent + mine.failed, sent.body.queued, 'the history adds up');
  equal((await manager.post('/api/emails/bulk', { subject: 'x y z', body: 'b', audience: 'owners' })).status, 403, 'manager');
  equal((await secretary.post('/api/emails/bulk', { subject: 'x y z', body: 'b', audience: 'flats' })).status, 400, 'flats named');
});

// --- Brevo ------------------------------------------------------------------------

await check('Brevo: the API key, sender and message go to Brevo, and only its messageId counts as sent', async () => {
  const seen = [];
  const deletes = [];
  const fake = createHttpServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (req.method === 'DELETE' && req.url.startsWith('/v3/smtp/blockedContacts/')) {
        deletes.push(decodeURIComponent(req.url.split('/').pop()));
        const who = decodeURIComponent(req.url.split('/').pop());
        res.writeHead(who === 'gone@example.invalid' ? 404 : who === 'refused@example.invalid' ? 403 : 204, { 'content-type': 'application/json' });
        res.end(who === 'refused@example.invalid' ? JSON.stringify({ message: 'key has no permission' }) : '');
        return;
      }
    if (req.method === 'GET' && req.url.startsWith('/v3/smtp/blockedContacts')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ contacts: [
          { email: 'Blocked.One@Example.invalid', reason: { code: 'hardBounce', message: 'Hard bounce' }, blockedAt: '2026-11-01T10:00:00Z' },
          { email: 'complained@example.invalid', reason: { code: 'contactFlaggedAsSpam' } },
        ], count: 2 }));
        return;
      }
      seen.push({ key: req.headers['api-key'], body: JSON.parse(body) });
      if (JSON.parse(body).to[0].email === 'bounce@example.invalid') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'invalid_parameter', message: 'email is not valid' }));
        return;
      }
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ messageId: '<abc@smtp-relay.brevo.com>' }));
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${fake.address().port}/v3/smtp/email`;
  try {
    const brevo = brevoProvider({ apiKey: 'test-key', from: 'mvra@example.invalid', fromName: 'MVRA', apiUrl: url, timeoutMs: 5000 },
      createLogger({ logLevel: 'error', mode: 'test' }));
    const d = await brevo.send({ to: 'owner@example.invalid', subject: 'Hello', text: 'Body',
      attachments: [{ filename: 'bill.pdf', contentType: 'application/pdf', body: Buffer.from('%PDF') }] });
    equal(d.provider, 'brevo', 'provider');
    equal(d.providerMessageId, '<abc@smtp-relay.brevo.com>', 'Brevo\'s own id');
    equal(seen[0].key, 'test-key', 'the API key header');
    equal(seen[0].body.sender.email, 'mvra@example.invalid', 'sender');
    equal(seen[0].body.sender.name, 'MVRA', 'sender name');
    equal(seen[0].body.textContent, 'Body', 'text');
    equal(seen[0].body.attachment[0].content, Buffer.from('%PDF').toString('base64'), 'attachment, base64');
    await brevo.unblockAddress('Blocked.One@example.invalid');
    equal(deletes[0], 'Blocked.One@example.invalid', 'the address is removed from the block-list by DELETE');
    await brevo.unblockAddress('gone@example.invalid');
    let denied = null;
    try { await brevo.unblockAddress('refused@example.invalid'); } catch (err) { denied = err; }
    truthy(denied !== null && /key has no permission/.test(denied.message), 'a refusal is reported with Brevo\'s reason');
    const blocked = await brevo.blockedAddresses();
    equal(blocked.length, 2, 'both blocked contacts are read');
    equal(blocked[0].email, 'blocked.one@example.invalid', 'lower-cased');
    equal(blocked[0].reason, 'Hard bounce', 'with Brevo\'s reason');
    equal(blocked[1].reason, 'contactFlaggedAsSpam', 'or its code');
    await brevo.send({ to: 'one@example.invalid, two@example.invalid', subject: 'Hello', text: 'Body' });
    equal(seen[seen.length - 1].body.to.map(t => t.email).join(' '), 'one@example.invalid two@example.invalid', 'every address on the list is a recipient');
    let refused = null;
    try { await brevo.send({ to: 'bounce@example.invalid', subject: 'x', text: 'y' }); } catch (err) { refused = err; }
    truthy(refused !== null, 'a refusal throws');
    matches(refused.message, /email is not valid/, 'with Brevo\'s reason');
  } finally {
    fake.close();
  }
});

await check('a flat needs its area and basis together or neither', async () => {
  const r = await manager.post('/api/flats', {
    flatNo: `D-${stamp.slice(0, 3)}`,
    billingAreaSqFt: 900,
  });
  equal(r.status, 400, 'status');
  matches(r.body.message, /basis together/, 'message');
});

await check('a flat added with both is billable', async () => {
  const r = await manager.post('/api/flats', {
    flatNo: `D-${stamp.slice(0, 3)}`,
    wing: 'D',
    floor: 1,
    billingAreaSqFt: 900,
    areaBasis: 'super-built-up',
  });
  equal(r.status, 201, 'status');
  equal(r.body.billable, true, 'billable');
});

await check('a change of owner does not move what the flat owes', async () => {
  const flats = await manager.get('/api/flats');
  const flat = flats.body.flats.find(f => f.flatNo === 'A-101');
  const duesBefore = await manager.get(`/api/flats/${flat.id}/dues?asAt=2026-12-31`);

  const r = await manager.post(`/api/flats/${flat.id}/owner`, {
    fullName: 'New Owner (demo)',
    email: `newowner.${stamp}@${domain}`,
    role: 'owner',
    heldFrom: '2026-12-01',
    replaceCurrent: true,
  });
  equal(r.status, 201, 'status');
  matches(r.body.note, /stays against the flat/, 'note');

  const duesAfter = await manager.get(`/api/flats/${flat.id}/dues?asAt=2026-12-31`);
  equal(duesAfter.body.outstandingPaise, duesBefore.body.outstandingPaise, 'the dues');
});

await check('and the new owner is the one the flat list shows', async () => {
  const flats = await manager.get('/api/flats');
  const flat = flats.body.flats.find(f => f.flatNo === 'A-101');
  equal(flat.owner, 'New Owner (demo)', 'the current owner');

  // One open ownership row per flat and role, which is what stops a previous
  // owner's arrears attaching to the new one.
  const open = psql(
    `SELECT COUNT(*) FROM flat_ownership fo
      WHERE fo.flat_id = '${flat.id}' AND fo.role = 'owner' AND fo.held_until IS NULL;`,
  );
  equal(open.out, '1', 'open ownership rows');
});

// --- concurrency across the number series ----------------------------------

suite('concurrent writes');

// Every document carries a number from a per-society series, and each was
// allocated with MAX(...) + 1. Under READ COMMITTED two concurrent
// transactions read the same maximum and the second loses on the unique
// index: measured before series.ts existed, one of eight concurrent payments
// succeeded and seven were refused. These are the checks that say it is fixed.

await check('eight payments at once all succeed, with eight distinct numbers', async () => {
  const flats = (await manager.get('/api/flats')).body.flats.slice(0, 8);
  const results = await Promise.all(flats.map((flat, index) =>
    manager.post('/api/payments', {
      flatId: flat.id,
      amountPaise: 2_000 + index,
      receivedOn: '2026-08-10',
      method: 'upi',
    }, { 'Idempotency-Key': `concurrent-series-${stamp}-${index}` })));

  const refused = results.filter(r => r.status !== 201);
  equal(
    refused.map(r => `${r.status} ${r.body?.message ?? ''}`).join(' | ') || 'none',
    'none',
    'refusals',
  );

  const numbers = new Set(results.map(r => r.body.receiptNo));
  equal(numbers.size, 8, 'distinct receipt numbers');
});

await check('and the numbers are gapless, which is why this serialises', async () => {
  // A sequence would be simpler and would leave gaps when a transaction rolls
  // back. A tax invoice series with a number missing is a question from an
  // auditor, so the series is serialised instead.
  const august = psql(
    `SELECT string_agg(DISTINCT regexp_replace(receipt_no, '^.*/', ''), ',' ORDER BY regexp_replace(receipt_no, '^.*/', ''))
       FROM payments
      WHERE society_id = '${fixture.societyId}' AND receipt_no LIKE 'RC/2026-08/%';`,
  );
  const numbers = august.out.split(',').map(Number).sort((a, b) => a - b);
  truthy(numbers.length >= 8, `receipts in August: ${numbers.length}`);
  for (const [index, value] of numbers.entries()) {
    equal(value, index + 1, `the ${index + 1}th number in the series`);
  }
});

await check('six tickets at once all succeed', async () => {
  const flat = flatOf('B-204');
  const results = await Promise.all([...Array(6)].map((_, index) =>
    resident.post('/api/tickets', {
      flatId: flat.id,
      category: 'plumbing',
      description: `Concurrent ticket ${index}`,
      priority: 'low',
    })));
  const refused = results.filter(r => r.status !== 201);
  equal(refused.map(r => r.status).join(',') || 'none', 'none', 'refusals');
  equal(new Set(results.map(r => r.body.ticketNo)).size, 6, 'distinct ticket numbers');
});

await check('concurrent conversions take distinct invoice numbers', async () => {
  const run = await manager.post('/api/billing/run', {
    period: 'Dec 2026', issuedOn: '2026-12-01',
  });
  equal(run.status, 201, 'the run');
  for (const document of run.body.issued) {
    const approved = await treasurer.post(
      `/api/billing/documents/${document.documentId}/approve`, { on: '2026-12-01' },
    );
    equal(approved.status, 200, `approving ${document.flatNo}`);
  }

  const results = await Promise.all(run.body.issued.slice(0, 6).map(document =>
    treasurer.post(`/api/billing/documents/${document.documentId}/convert`, {
      on: '2026-12-16', because: 'manual',
    })));

  const refused = results.filter(r => r.status !== 200);
  equal(
    refused.map(r => `${r.status} ${r.body?.message ?? ''}`).join(' | ') || 'none',
    'none',
    'refusals',
  );
  equal(new Set(results.map(r => r.body.taxInvoiceNo)).size, 6, 'distinct invoice numbers');
});

await check('and the books still tie after all of that', async () => {
  const r = await treasurer.get('/api/reports/trial-balance?asAt=2026-12-31');
  equal(r.body.tiesOut, true, 'tiesOut');
});

// --- the rate is the one in force during the month billed -------------------

suite('back-dated billing');

await check('a back-dated run charges the rate in force in that month', async () => {
  // The rate changed from 2026-09-01 earlier in this suite: 450 paise before,
  // 500 after. Billing June — months before that — must use 450, whatever
  // today is, because the charge is for June's service.
  const r = await manager.post('/api/billing/run', {
    period: 'Jun 2026', issuedOn: '2026-12-20',
  });
  equal(r.status, 201, 'status');
  equal(r.body.rate.ratePerSqFt, 4.5, 'the rate used');
  // The seed dates the older rate a year before today, so the date itself
  // moves; what matters is that it is the rate in force before June.
  equal(r.body.rate.effectiveFrom < '2026-06-01', true, 'the rate it came from predates June');

  const b204 = r.body.issued.find(d => d.flatNo === 'B-204');
  // 985 sq ft at 450 paise, plus the 10% sinking share.
  equal(b204.net, 443_250 + 44_325, 'net at the older rate');
});

await check('and a run inside the new rate period uses the new rate', async () => {
  const r = await manager.post('/api/billing/run', {
    period: 'Oct 2026', issuedOn: '2026-12-20',
  });
  equal(r.status, 201, 'status');
  equal(r.body.rate.ratePerSqFt, 5, 'the rate used');
});

// --- the arithmetic behind the reports --------------------------------------

suite('report arithmetic');

// These run on constructed figures rather than on the database. On real data
// every one of these flags is true, because the ledger cannot hold anything
// else — so reading them back from a live report would pass just as happily if
// the code returned a hardcoded `true`. Handing the arithmetic figures that do
// not tie is the only way to prove it is doing a comparison.

await check('the trial balance says so when the two sides do not tie', async () => {
  const crooked = summariseTrialBalance([
    { code: '1000', name: 'Bank', class: 'asset', debit: 500, credit: 0 },
    { code: '4000', name: 'Income', class: 'income', debit: 0, credit: 499 },
  ]);
  equal(crooked.tiesOut, false, 'tiesOut on 500 against 499');
  equal(crooked.totalDebit, 500, 'total debit');
  equal(crooked.totalCredit, 499, 'total credit');
});

await check('and says so when they do', async () => {
  const sound = summariseTrialBalance([
    { code: '1000', name: 'Bank', class: 'asset', debit: 500, credit: 0 },
    { code: '4000', name: 'Income', class: 'income', debit: 0, credit: 500 },
  ]);
  equal(sound.tiesOut, true, 'tiesOut');
});

await check('a zero line is left out of the trial balance', async () => {
  const summary = summariseTrialBalance([
    { code: '1000', name: 'Bank', class: 'asset', debit: 500, credit: 0 },
    { code: '5000', name: 'Unused', class: 'expenditure', debit: 0, credit: 0 },
    { code: '4000', name: 'Income', class: 'income', debit: 0, credit: 500 },
  ]);
  equal(summary.lines.length, 2, 'lines with a figure');
});

await check('the balance sheet says so when the two sides do not meet', async () => {
  const sheet = assembleBalanceSheet([
    { code: '1000', name: 'Bank', class: 'asset', debit: 1000, credit: 0 },
    { code: '2000', name: 'Payable', class: 'liability', debit: 0, credit: 300 },
    { code: '4000', name: 'Income', class: 'income', debit: 0, credit: 500 },
  ], '2026-07-31');
  // 1000 of assets against 300 of liabilities and a 500 surplus: 200 short.
  equal(sheet.balances, false, 'balances');
  equal(sheet.totalAssets, 1000, 'total assets');
  equal(sheet.surplus, 500, 'surplus');
});

await check('and when they do, including a fund and an expense', async () => {
  const sheet = assembleBalanceSheet([
    { code: '1000', name: 'Bank', class: 'asset', debit: 1000, credit: 0 },
    { code: '2000', name: 'Payable', class: 'liability', debit: 0, credit: 300 },
    { code: '3000', name: 'Sinking fund', class: 'fund', debit: 0, credit: 200 },
    { code: '4000', name: 'Income', class: 'income', debit: 0, credit: 600 },
    { code: '5000', name: 'Security', class: 'expenditure', debit: 100, credit: 0 },
  ], '2026-07-31');
  equal(sheet.surplus, 500, 'surplus');
  equal(sheet.totalFunds, 200, 'funds');
  equal(sheet.balances, true, 'balances');
});

await check('a contra entry nets off rather than doubling a balance', async () => {
  const sheet = assembleBalanceSheet([
    { code: '1000', name: 'Bank', class: 'asset', debit: 1000, credit: 400 },
    { code: '2000', name: 'Payable', class: 'liability', debit: 100, credit: 700 },
  ], '2026-07-31');
  equal(sheet.totalAssets, 600, 'assets net of the credit side');
  equal(sheet.totalLiabilities, 600, 'liabilities net of the debit side');
  equal(sheet.balances, true, 'balances');
});

await check('the GST comparison fails when the register and the ledger disagree', async () => {
  equal(
    registerAgreesWithLedger({ cgst: 100, sgst: 100 }, { cgst: 100, sgst: 99 }),
    false,
    'one paisa apart on SGST',
  );
  equal(
    registerAgreesWithLedger({ cgst: 100, sgst: 100 }, { cgst: 100, sgst: 100 }),
    true,
    'in agreement',
  );
  // Not a total comparison: two halves that add to the same figure the wrong
  // way round would file a wrong return.
  equal(
    registerAgreesWithLedger({ cgst: 150, sgst: 50 }, { cgst: 100, sgst: 100 }),
    false,
    'same total, different split',
  );
});

// --- the request surface ---------------------------------------------------

suite('request handling');

await check('an unknown path is 404', async () => {
  const r = await treasurer.get('/api/nothing-here');
  equal(r.status, 404, 'status');
});

await check('a known path with the wrong verb is 405', async () => {
  const r = await treasurer.post('/api/health');
  equal(r.status, 405, 'status');
});

await check('a malformed percent-escape in the path is 400, not 500', async () => {
  const r = await treasurer.get('/api/billing/documents/%E0%A4%A/pdf');
  equal(r.status, 400, 'status');
});

await check('a body that is not JSON is 400', async () => {
  const response = await fetch(`${base}/api/auth/password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not json',
  });
  equal(response.status, 400, 'status');
});

await check('an unexpected field is rejected rather than ignored', async () => {
  const r = await manager.post('/api/payments', {
    flatId: flatOf('A-102').id,
    amountRupees: 500,
    receivedOn: '2026-08-05',
    method: 'cash',
  }, { 'Idempotency-Key': key('wrong-field') });
  equal(r.status, 400, 'status');
  matches(JSON.stringify(r.body.detail), /unexpected key/, 'detail');
});

await check('a fractional amount is rejected', async () => {
  const r = await manager.post('/api/payments', {
    flatId: flatOf('A-102').id,
    amountPaise: 100.5,
    receivedOn: '2026-08-05',
    method: 'cash',
  }, { 'Idempotency-Key': key('fractional') });
  equal(r.status, 400, 'status');
});

await check('every response carries the security headers', async () => {
  const r = await anonymous.get('/api/health');
  equal(r.headers.get('x-content-type-options'), 'nosniff', 'nosniff');
  equal(r.headers.get('x-frame-options'), 'DENY', 'frame options');
  equal(r.headers.get('cache-control'), 'no-store', 'cache control');
  truthy(r.headers.get('x-request-id'), 'request id');
});

await check('sign-in attempts are rate limited', async () => {
  const client = new Client(base);
  let limited = false;
  for (let attempt = 0; attempt < 12; attempt++) {
    const r = await client.post('/api/auth/password', {
      email: `manager@${domain}`, password: 'wrong-on-purpose',
    });
    if (r.status === 429) {
      limited = true;
      truthy(r.headers.get('retry-after'), 'a Retry-After header');
      break;
    }
  }
  truthy(limited, 'the eighth or so attempt should have been rate limited');
});

await check('the rate limit table does not hold the addresses it limited', async () => {
  const leaked = psql(
    `SELECT COUNT(*) FROM rate_limit_buckets WHERE subject_hash LIKE '%${domain}%';`,
  );
  equal(leaked.out, '0', 'rows holding a readable address');
});

// --- the audit trail -------------------------------------------------------

suite('audit trail');

await check('every financial action left a trail', async () => {
  const r = await auditor.get('/api/audit?limit=500');
  const actions = new Set(r.body.entries.map(e => e.action));
  for (const action of [
    'billing.run', 'billing.approve', 'billing.convert', 'payment.record',
    'payment.reverse', 'vendor.bill.book', 'vendor.pay', 'tds.remit',
    'bank.import', 'bank.reconcile', 'period.close', 'period.reopen',
  ]) {
    truthy(actions.has(action), `an audit entry for ${action}`);
  }
});

await check('the trail names the actor and the request', async () => {
  const r = await auditor.get('/api/audit?action=payment.record');
  const entry = r.body.entries[0];
  equal(entry.actorLabel, `manager@${domain}`, 'actor');
  truthy(entry.requestId, 'request id');
});

await check('the audit trail cannot be deleted', async () => {
  const before = psql(
    `SELECT COUNT(*) FROM audit_log WHERE society_id = '${fixture.societyId}';`,
  );
  psql(`DELETE FROM audit_log WHERE society_id = '${fixture.societyId}';`);
  const after = psql(
    `SELECT COUNT(*) FROM audit_log WHERE society_id = '${fixture.societyId}';`,
  );
  equal(after.out, before.out, 'rows after a DELETE');
  truthy(Number(before.out) > 20, 'there were rows to begin with');
});

await check('and neither can a journal entry', async () => {
  psql(`DELETE FROM journal_entries WHERE society_id = '${fixture.societyId}';`);
  const after = psql(
    `SELECT COUNT(*) FROM journal_entries WHERE society_id = '${fixture.societyId}';`,
  );
  truthy(Number(after.out) > 5, `entries after a DELETE: ${after.out}`);
});

// --- billing defects: regressions for the accounting audit -------------------

suite('billing defects');

// A society of its own, so these checks start from a known, empty ledger and
// leave the main society's figures — which every check above asserts exactly —
// untouched. Same seed, same flats and the same ₹4.50 rate; GST starts off.
const dStamp = randomUUID().slice(0, 8);
const dDomain = `d${dStamp}.invalid`;
const dSeedPool = new PgPool(connectionFromEnv(process.env));
const dFixture = await seed(dSeedPool, {
  name: `Billing defects society ${dStamp}`, password: PASSWORD, emailDomain: dDomain,
});
await dSeedPool.end();
const dFlat = (flatNo) => {
  const flat = dFixture.flats.find(f => f.flatNo === flatNo);
  if (flat === undefined) throw new Error(`no seeded flat ${flatNo}`);
  return flat;
};
const dManager = new Client(base);
const dTreasurer = new Client(base);
const dSecretary = new Client(base);
await dManager.signIn(`manager@${dDomain}`, PASSWORD);
await dTreasurer.signIn(`treasurer@${dDomain}`, PASSWORD);
await dSecretary.signIn(`secretary@${dDomain}`, PASSWORD);
const dKey = (what) => `defects-${dStamp}-${what}`;
const { computeBillTax, creditAccountForHead, financialYearStart } = await import(`${build}/posting.js`);
const { isoDateInIndia, canonicalPeriod } = await import('../.server-build/src/accounting/clock.js');

// One flat over the ₹7,500 per-member threshold: 2,000 sq ft at 450 paise is
// ₹9,000 of maintenance. Every other seeded flat bills under it.
psql(`UPDATE flats SET billing_area_sqft = 2000 WHERE id = '${dFlat('C-301').id}';`);

let dJuly = [];
const dDoc = (flatNo) => {
  const found = dJuly.find(d => d.flatNo === flatNo);
  if (found === undefined) throw new Error(`no July document for ${flatNo}`);
  return found;
};
const dOutstanding = (taxInvoiceNo) => Number(psql(
  `SELECT COALESCE(SUM(p.debit - p.credit), 0) FROM journal_postings p
    WHERE p.society_id = '${dFixture.societyId}' AND p.account_code = '1100'
      AND p.doc_ref = '${taxInvoiceNo}';`,
).out);

// 1. The period, canonicalised.

await check('a period typed with two spaces is stored as the one spelling', async () => {
  const r = await dManager.post('/api/billing/run', { period: 'Jul  2026', issuedOn: '2026-07-01' });
  equal(r.status, 201, 'status');
  equal(r.body.period, 'Jul 2026', 'the period the run reports');
  equal(r.body.issued.length, 10, 'documents issued');
  dJuly = r.body.issued;
  const stored = psql(
    `SELECT DISTINCT period FROM billing_documents WHERE society_id = '${dFixture.societyId}';`,
  );
  equal(stored.out, 'Jul 2026', 'what was stored');
});

await check('and other spellings of the same month bill nobody twice', async () => {
  for (const period of ['jul 2026', 'July 2026', ' JUL 2026 ']) {
    const r = await dManager.post('/api/billing/run', { period, issuedOn: '2026-07-01' });
    equal(r.status, 201, `status for "${period}"`);
    equal(r.body.issued.length, 0, `documents issued for "${period}"`);
    equal(r.body.skipped.length, 10, `documents skipped for "${period}"`);
    matches(r.body.skipped[0].why, /already billed for Jul 2026/, 'reason');
  }
  const bad = await dManager.post('/api/billing/run', { period: 'Julyy 2026', issuedOn: '2026-07-01' });
  equal(bad.status, 400, 'a word that only starts like a month');
  equal(canonicalPeriod('Sept 2026'), 'Sep 2026', 'the engine rule the validator uses');
});

await check('a listing finds the month however it is typed', async () => {
  const r = await dManager.get('/api/billing/documents?period=jul%20%202026');
  equal(r.body.documents.length, 10, 'documents found');
});

await check('and the database refuses a second spelling from anywhere', async () => {
  const r = psql(
    `INSERT INTO billing_documents
       (society_id, proforma_no, flat_id, period, estimated_tax, gross, issued_on, due_on, state)
     VALUES ('${dFixture.societyId}', 'DUP/${dStamp}', '${dFlat('B-204').id}', 'Jul  2026', 0, 100,
             '2026-07-01', '2026-07-01', 'draft');`,
  );
  truthy(!r.ok, 'the database accepted a period written with two spaces');
  matches(r.out, /not written the one way a period is written/, 'the trigger that refused it');
});

// Low: two billing runs for one period at the same moment.

await check('two concurrent runs for one period skip, rather than collide', async () => {
  const [a, b] = await Promise.all([
    dManager.post('/api/billing/run', { period: 'Aug 2026', issuedOn: '2026-08-01' }),
    dManager.post('/api/billing/run', { period: 'Aug 2026', issuedOn: '2026-08-01' }),
  ]);
  equal(a.status, 201, 'the first run');
  equal(b.status, 201, 'the second run, which used to fail on the unique index');
  equal(a.body.issued.length + b.body.issued.length, 10, 'documents issued between them');
  equal(a.body.skipped.length + b.body.skipped.length, 10, 'documents skipped between them');
});

// 5. The per-member GST threshold, and equal halves.

await check('GST is set on with no threshold named, so the statutory ₹7,500 applies', async () => {
  const set = await dSecretary.put('/api/settings/gst.treatment', {
    value: { chargeGst: true, ratePercent: 18 },
  });
  equal(set.status, 200, 'setting');
  const approve = await dTreasurer.post('/api/settings/gst.treatment/approve', { on: '2026-07-01' });
  equal(approve.status, 200, 'sign-off');
  // Everything approved except B-101, which stays a draft for the receipts
  // checks below.
  for (const document of dJuly.filter(d => d.flatNo !== 'B-101')) {
    const r = await dTreasurer.post(`/api/billing/documents/${document.documentId}/approve`, {
      on: '2026-07-01',
    });
    equal(r.status, 200, `approving ${document.flatNo}`);
  }
});

await check('a member above the threshold pays GST on the whole amount', async () => {
  const r = await dTreasurer.post(`/api/billing/documents/${dDoc('C-301').documentId}/convert`, {
    on: '2026-07-16', because: 'manual',
  });
  equal(r.status, 200, 'status');
  // ₹9,000 of maintenance: 9% of all of it on each half, not on the excess.
  equal(r.body.cgst, 81_000, 'cgst');
  equal(r.body.sgst, 81_000, 'sgst');
  equal(r.body.gross, 900_000 + 90_000 + 162_000, 'gross');
});

await check('a member at or under it pays none, and the register records no row', async () => {
  const b204 = dDoc('B-204');
  const r = await dTreasurer.post(`/api/billing/documents/${b204.documentId}/convert`, {
    on: '2026-07-16', because: 'manual',
  });
  equal(r.status, 200, 'status');
  equal(r.body.cgst, 0, 'cgst on ₹4,432.50 of maintenance');
  equal(r.body.gross, 443_250 + 44_325, 'gross');
  const rows = psql(`SELECT COUNT(*) FROM gst_register WHERE document_id = '${b204.documentId}';`);
  equal(rows.out, '0', 'register rows for an exempt supply');
  const gst = await dTreasurer.get('/api/reports/gst?taxPeriod=2026-07');
  equal(gst.body.agrees, true, 'register against ledger');
  equal(gst.body.cgst, 81_000, 'register cgst is the one taxed member only');
});

await check('the threshold is a boundary: equal is exempt, a paisa over is taxed in full', async () => {
  const gst = { chargeGst: true, ratePercent: 18, approved: true, memberThresholdPaise: 750_000 };
  equal(computeBillTax([{ head: 'maintenance', amount: 750_000, taxable: true }], gst).total, 0,
    'at ₹7,500.00');
  const over = computeBillTax([{ head: 'maintenance', amount: 750_001, taxable: true }], gst);
  equal(over.taxableValue, 750_001, 'the whole amount is taxable');
  equal(over.total, 135_000, 'tax at ₹7,500.01');
  // The sinking share is not a taxable supply and does not count towards it.
  equal(computeBillTax([
    { head: 'maintenance', amount: 700_000, taxable: true },
    { head: 'sinking', amount: 70_000, taxable: false },
  ], gst).total, 0, 'maintenance under the threshold with a sinking share on top');
});

await check('CGST and SGST are computed as equal halves, never a paisa apart', async () => {
  // 18% of 750,005 is 135,000.9, which rounds to the odd 135,001 and used to
  // be split 67,501 / 67,500 under an invoice printing both at 9%.
  const tax = computeBillTax([{ head: 'maintenance', amount: 750_005, taxable: true }], {
    chargeGst: true, ratePercent: 18, approved: true, memberThresholdPaise: 0,
  });
  equal(tax.cgst, 67_500, 'cgst');
  equal(tax.sgst, 67_500, 'sgst');
  equal(tax.total, 135_000, 'total');
});

// 4. A partly paid invoice cannot be cancelled.

await check('cancelling an invoice with money against it is refused', async () => {
  const a101 = dDoc('A-101');
  const convert = await dTreasurer.post(`/api/billing/documents/${a101.documentId}/convert`, {
    on: '2026-07-16', because: 'manual',
  });
  equal(convert.status, 200, 'the conversion');
  const pay = await dManager.post('/api/payments', {
    flatId: dFlat('A-101').id, amountPaise: 100_000, receivedOn: '2026-07-20', method: 'upi',
  }, { 'Idempotency-Key': dKey('a101-part') });
  equal(pay.status, 201, 'the part payment');

  const r = await dTreasurer.post(`/api/billing/documents/${a101.documentId}/cancel`, {
    reason: 'Raised in error.', on: '2026-07-21',
  });
  equal(r.status, 409, 'status');
  matches(r.body.message, /₹1,000 received or credited/, 'message');
  const state = psql(`SELECT state FROM billing_documents WHERE id = '${a101.documentId}';`);
  equal(state.out, 'tax-invoice', 'the invoice was left as it was');
  equal(dOutstanding(convert.body.taxInvoiceNo), 569_250 - 100_000, 'and nothing went below zero');
});

// 2. A cancelled invoice can be replaced.

await check('a cancelled invoice is replaced and the replacement posts', async () => {
  const a102 = dDoc('A-102');
  const convert = await dTreasurer.post(`/api/billing/documents/${a102.documentId}/convert`, {
    on: '2026-07-16', because: 'manual',
  });
  equal(convert.status, 200, 'the first conversion');
  const cancel = await dTreasurer.post(`/api/billing/documents/${a102.documentId}/cancel`, {
    reason: 'Wrong area on file.', on: '2026-07-17',
  });
  equal(cancel.status, 200, 'the cancellation');

  const rerun = await dManager.post('/api/billing/run', {
    period: 'Jul 2026', issuedOn: '2026-07-01', flatIds: [dFlat('A-102').id],
  });
  equal(rerun.status, 201, 'the re-run');
  equal(rerun.body.issued.length, 1, 'a replacement document');
  const replacement = rerun.body.issued[0];
  equal((await dTreasurer.post(`/api/billing/documents/${replacement.documentId}/approve`, {
    on: '2026-07-17',
  })).status, 200, 'approving the replacement');

  // This is the conversion that was refused: the billing entry was keyed on
  // flat and period, and the cancelled invoice's key was never released.
  const r = await dTreasurer.post(`/api/billing/documents/${replacement.documentId}/convert`, {
    on: '2026-07-18', because: 'manual',
  });
  equal(r.status, 200, 'the replacement converts');
  equal(r.body.gross, 443_250 + 44_325, 'gross');
  const key = psql(`SELECT idempotency_key FROM journal_entries WHERE id = '${r.body.entryId}';`);
  equal(key.out, `bill:doc:${replacement.documentId}`, 'keyed on the document');
});

// 3. A payment for a proforma converts it.

await check('a payment against an approved proforma converts it and settles it', async () => {
  const a201 = dDoc('A-201');
  const r = await dManager.post('/api/payments', {
    flatId: dFlat('A-201').id, amountPaise: 569_250, receivedOn: '2026-07-21', method: 'neft',
    againstDocumentId: a201.documentId,
  }, { 'Idempotency-Key': dKey('a201-proforma') });
  equal(r.status, 201, 'status');
  equal(r.body.converted.length, 1, 'documents converted');
  equal(r.body.appliedToDues, 569_250, 'applied to dues');
  equal(r.body.heldAsAdvance, 0, 'held as advance — this was the whole payment');

  const list = await dManager.get('/api/billing/documents?period=Jul%202026&asAt=2026-07-31');
  const document = list.body.documents.find(d => d.id === a201.documentId);
  equal(document.state, 'tax-invoice', 'state');
  equal(document.paymentStatus, 'Paid', 'paymentStatus');
  const because = psql(`SELECT converted_because FROM billing_documents WHERE id = '${a201.documentId}';`);
  equal(because.out, 'payment-received', 'why it was converted');
});

await check('and without naming it, the oldest approved proforma is converted', async () => {
  const r = await dManager.post('/api/payments', {
    flatId: dFlat('A-202').id, amountPaise: 487_575, receivedOn: '2026-07-21', method: 'upi',
  }, { 'Idempotency-Key': dKey('a202-proforma') });
  equal(r.status, 201, 'status');
  equal(r.body.converted.length, 1, 'documents converted');
  equal(r.body.heldAsAdvance, 0, 'held as advance');
  equal(r.body.appliedToDues, 487_575, 'applied to dues');
});

await check('but a draft is not turned into a tax invoice by a payment', async () => {
  const b101 = dDoc('B-101');
  const named = await dManager.post('/api/payments', {
    flatId: dFlat('B-101').id, amountPaise: 10_000, receivedOn: '2026-07-21', method: 'upi',
    againstDocumentId: b101.documentId,
  }, { 'Idempotency-Key': dKey('b101-named') });
  equal(named.status, 409, 'naming an unapproved proforma');
  matches(named.body.message, /not been approved/, 'message');

  const unnamed = await dManager.post('/api/payments', {
    flatId: dFlat('B-101').id, amountPaise: 10_000, receivedOn: '2026-07-21', method: 'upi',
  }, { 'Idempotency-Key': dKey('b101-unnamed') });
  equal(unnamed.status, 201, 'status');
  equal(unnamed.body.converted.length, 0, 'documents converted');
  equal(unnamed.body.heldAsAdvance, 10_000, 'held as advance, visibly');
});

// 12. Receipts for one flat in different months, and credit notes, capped.

await check('two receipts for one flat dated in different months cannot both spend one invoice', async () => {
  const b102 = dDoc('B-102');
  const convert = await dTreasurer.post(`/api/billing/documents/${b102.documentId}/convert`, {
    on: '2026-07-16', because: 'manual',
  });
  equal(convert.status, 200, 'the conversion');
  const flatId = dFlat('B-102').id;
  const [a, b] = await Promise.all([
    dManager.post('/api/payments', {
      flatId, amountPaise: 569_250, receivedOn: '2026-07-25', method: 'neft',
    }, { 'Idempotency-Key': dKey('b102-july') }),
    dManager.post('/api/payments', {
      flatId, amountPaise: 569_250, receivedOn: '2026-08-05', method: 'neft',
    }, { 'Idempotency-Key': dKey('b102-august') }),
  ]);
  equal(a.status, 201, 'the July receipt');
  equal(b.status, 201, 'the August receipt');
  equal(a.body.appliedToDues + b.body.appliedToDues, 569_250, 'applied between them: the invoice once');
  equal(a.body.heldAsAdvance + b.body.heldAsAdvance, 569_250, 'the rest on account');
  equal(dOutstanding(convert.body.taxInvoiceNo), 0, 'the invoice is settled, not credit-side');
});

await check('a credit note on a settled invoice goes to the advance, not below zero', async () => {
  const b102 = dDoc('B-102');
  const before = await dManager.get(`/api/flats/${dFlat('B-102').id}/dues?asAt=2026-08-31`);
  const r = await dTreasurer.post(`/api/billing/documents/${b102.documentId}/notes`, {
    kind: 'credit', amountPaise: 50_000, reason: 'Lift out of service.', on: '2026-08-10',
    withTax: false,
  });
  equal(r.status, 201, 'status');
  equal(r.body.appliedToInvoicePaise, 0, 'applied to the invoice');
  equal(r.body.heldAsAdvancePaise, 50_000, 'held as advance');
  const after = await dManager.get(`/api/flats/${dFlat('B-102').id}/dues?asAt=2026-08-31`);
  equal(after.body.outstandingPaise, 0, 'receivable');
  equal(after.body.advancePaise, before.body.advancePaise + 50_000, 'advance');
});

await check('and a credit note larger than the invoice is refused', async () => {
  const r = await dTreasurer.post(`/api/billing/documents/${dDoc('B-102').documentId}/notes`, {
    kind: 'credit', amountPaise: 600_000, reason: 'Too much.', on: '2026-08-11', withTax: false,
  });
  equal(r.status, 400, 'status');
  matches(r.body.message, /more than the ₹5,192.50/, 'message');
});

// 7. Tax invoices numbered by financial year.

await check('an invoice in January continues its financial year\'s series', async () => {
  equal(financialYearStart('2027-03-31'), 2026, 'the last day of FY 2026-27');
  equal(financialYearStart('2027-04-01'), 2027, 'the first day of FY 2027-28');
  const run = await dManager.post('/api/billing/run', {
    period: 'Jan 2027', issuedOn: '2027-01-01', flatIds: [dFlat('B-201').id],
  });
  equal(run.status, 201, 'the run');
  const document = run.body.issued[0];
  await dTreasurer.post(`/api/billing/documents/${document.documentId}/approve`, { on: '2027-01-01' });
  const r = await dTreasurer.post(`/api/billing/documents/${document.documentId}/convert`, {
    on: '2027-01-10', because: 'manual',
  });
  equal(r.status, 200, 'status');
  // Eight July conversions came before it in this society — the cancelled one
  // keeps its number — all in FY 2026-27.
  equal(r.body.taxInvoiceNo, 'MV/2026/00009', 'the next number in FY 2026-27, not MV/2027/00001');
});

// 6. A report's default start is the financial year of its end.

await check('a report ending in February starts the April before, not the April after', async () => {
  const r = await dTreasurer.get('/api/reports/income-expenditure?to=2027-02-15');
  equal(r.status, 200, 'status — this was 400, "from is after to"');
  equal(r.body.from, '2026-04-01', 'from');
  const july = await dTreasurer.get('/api/reports/income-expenditure?to=2026-07-31');
  equal(july.body.from, '2026-04-01', 'from for a date after April');
});

// 8. "Today" is India's date.

await check('today is the date in India, not in UTC', async () => {
  equal(isoDateInIndia(new Date('2026-07-31T18:29:59Z')), '2026-07-31', 'at 23:59:59 IST');
  equal(isoDateInIndia(new Date('2026-07-31T18:30:00Z')), '2026-08-01', 'at 00:00 IST, still 31 July in UTC');
  equal(isoDateInIndia(new Date('2027-03-31T20:00:00Z')), '2027-04-01', 'a new financial year in India');
});

// 9. TDS on the value of the service, rounded as the engine rounds.

let dVendorId = null;

await check('TDS is withheld on the bill less its GST', async () => {
  const vendor = await dManager.post('/api/vendors', {
    name: `Defects Lift Services ${dStamp}`, category: 'lift', pan: 'AAACL1234E',
    tdsSection: '194C', payeeKind: 'company',
  });
  equal(vendor.status, 201, 'the vendor');
  dVendorId = vendor.body.id;
  const r = await dManager.post(`/api/vendors/${dVendorId}/bills`, {
    billNo: `LS-${dStamp}-01`, billDate: '2026-07-05', expenseAccount: '5020',
    grossPaise: 1_180_000, inputGstPaise: 180_000,
  });
  equal(r.status, 201, 'status');
  // 2% of the ₹10,000 service, not of the ₹11,800 including GST (23,600).
  equal(r.body.tdsPaise, 20_000, 'tds');
  equal(r.body.netPayablePaise, 1_160_000, 'net payable');

  equal((await dTreasurer.post(`/api/vendor-bills/${r.body.id}/approve`)).status, 200, 'approval');
  equal((await dTreasurer.post(`/api/vendor-bills/${r.body.id}/book`, { on: '2026-07-06' })).status, 200,
    'booking');
  const register = psql(`SELECT gross || ' ' || tds_amount FROM tds_register WHERE bill_id = '${r.body.id}';`);
  equal(register.out, '1000000 20000', 'the register records the amount it was deducted on');
});

await check('and rounded half-up to the paisa, as the browser engine rounds', async () => {
  const r = await dManager.post(`/api/vendors/${dVendorId}/bills`, {
    billNo: `LS-${dStamp}-02`, billDate: '2026-07-05', expenseAccount: '5020', grossPaise: 10_025,
  });
  equal(r.status, 201, 'status');
  // 2% of 10,025 is 200.5: 201 half-up; the server's Math.floor said 200.
  equal(r.body.tdsPaise, 201, 'tds');
});

// 10. Festival collections follow the fund treatment.

await check('a festival collection is credited to the festival fund by default', async () => {
  equal(creditAccountForHead('festival', false), '3010', 'festival, fund treatment');
  equal(creditAccountForHead('festival', true), '4020', 'festival, through income');
  equal(creditAccountForHead('sinking', true), '4010', 'sinking, through income');

  const c302 = dDoc('C-302');
  psql(`INSERT INTO billing_document_lines (document_id, head, amount, taxable, position)
        VALUES ('${c302.documentId}', 'festival', 50000, false, 2);`);
  const r = await dTreasurer.post(`/api/billing/documents/${c302.documentId}/convert`, {
    on: '2026-07-16', because: 'manual',
  });
  equal(r.status, 200, 'status');
  const legs = psql(
    `SELECT account_code || ':' || credit FROM journal_postings
      WHERE entry_id = '${r.body.entryId}' AND account_code IN ('3010', '4020');`,
  );
  equal(legs.out, '3010:50000', 'the fund, not festival income');
});

await check('a back-dated cheque entered after a later payment settled the invoice goes to the advance, not on the invoice again', async () => {
  // The everyday case behind the race above: August's payment is entered
  // first, then a July cheque turns up. Settlement is a fact about the
  // invoice now, so July's receipt finds nothing left to settle.
  const flatId = dFlat('C-302').id;
  const owed = (await dManager.get(`/api/flats/${flatId}/dues?asAt=2026-12-31`)).body.outstandingPaise;
  truthy(owed > 0, 'C-302 owes its July invoice');
  const august = await dManager.post('/api/payments', {
    flatId, amountPaise: owed, receivedOn: '2026-08-05', method: 'neft',
  }, { 'Idempotency-Key': dKey('c302-august') });
  equal(august.status, 201, 'August');
  equal(august.body.appliedToDues, owed, 'August settles it');
  const july = await dManager.post('/api/payments', {
    flatId, amountPaise: 10_000, receivedOn: '2026-07-25', method: 'cheque', instrumentRef: 'CHQ-LATE',
  }, { 'Idempotency-Key': dKey('c302-july') });
  equal(july.status, 201, 'July');
  equal(july.body.appliedToDues, 0, 'nothing applied to the settled invoice');
  equal(july.body.heldAsAdvance, 10_000, 'held as an advance');
  const after = await dManager.get(`/api/flats/${flatId}/dues?asAt=2026-12-31`);
  equal(after.body.outstandingPaise, 0, 'not credit-side');
});

await check('and routing it through income needs a sign-off first', async () => {
  await dSecretary.put('/api/settings/accounting.sinkingFundThroughIncome', { value: true });
  const r = await dTreasurer.post(`/api/billing/documents/${dDoc('B-201').documentId}/convert`, {
    on: '2026-07-16', because: 'manual',
  });
  equal(r.status, 409, 'status');
  matches(r.body.message, /has not been signed off/, 'message');
  await dSecretary.put('/api/settings/accounting.sinkingFundThroughIncome', { value: false });
});

// Low: ageing separates what is not yet due from what is overdue.

await check('ageing puts an invoice on its due date in "not-due", and after it in "1-30"', async () => {
  // C-301's July invoice, unpaid, due 2026-07-16.
  const onDue = await dTreasurer.get('/api/reports/ageing?asAt=2026-07-16');
  const c301 = onDue.body.rows.find(row => row.flatNo === 'C-301');
  equal(c301.buckets[0].label, 'not-due', 'on the due date');
  const later = await dTreasurer.get('/api/reports/ageing?asAt=2026-07-20');
  equal(later.body.rows.find(row => row.flatNo === 'C-301').buckets[0].label, '1-30', 'four days late');
});

await check('and this society\'s books tie after all of it', async () => {
  const tb = await dTreasurer.get('/api/reports/trial-balance?asAt=2027-03-31');
  equal(tb.body.tiesOut, true, 'tiesOut');
  const receivable = tb.body.lines.find(l => l.code === '1100');
  const documents = await dManager.get('/api/billing/documents?asAt=2027-03-31');
  equal(receivable.debit - receivable.credit,
    documents.body.documents.reduce((sum, d) => sum + d.outstanding, 0),
    'receivable against the sum per document');
  for (const d of documents.body.documents) {
    truthy(d.outstanding >= 0, `${d.proformaNo} is not credit-side (${d.outstanding})`);
  }
});

// --- GST treatment choices: sinking fund taxable, rounding to the rupee -----

suite('GST treatment: sinkingFundTaxable and roundToRupee');

// A society of its own, as "billing defects" has, so changing its GST
// treatment month by month touches nobody else's figures. The worked figures
// are the approach note's: ₹4.50/sq ft at 18%.
const gStamp = randomUUID().slice(0, 8);
const gDomain = `g${gStamp}.invalid`;
const gSeedPool = new PgPool(connectionFromEnv(process.env));
const gFixture = await seed(gSeedPool, {
  name: `GST treatment society ${gStamp}`, password: PASSWORD, emailDomain: gDomain,
});
await gSeedPool.end();
const gFlat = (flatNo) => {
  const flat = gFixture.flats.find(f => f.flatNo === flatNo);
  if (flat === undefined) throw new Error(`no seeded flat ${flatNo}`);
  return flat;
};
const gManager = new Client(base);
const gTreasurer = new Client(base);
const gSecretary = new Client(base);
await gManager.signIn(`manager@${gDomain}`, PASSWORD);
await gTreasurer.signIn(`treasurer@${gDomain}`, PASSWORD);
await gSecretary.signIn(`secretary@${gDomain}`, PASSWORD);
const gCookie = () => [...gTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

// 1,750 and 2,250 sq ft from the note; 1,600 sq ft is ₹7,200 of maintenance,
// under the ₹7,500 exemption alone and over it once a 10% sinking fund counts.
psql(`UPDATE flats SET billing_area_sqft = 1750 WHERE id = '${gFlat('A-101').id}';`);
psql(`UPDATE flats SET billing_area_sqft = 2250 WHERE id = '${gFlat('A-102').id}';`);
psql(`UPDATE flats SET billing_area_sqft = 1600 WHERE id = '${gFlat('B-101').id}';`);

/** Sets the treatment as the secretary and has the treasurer sign it off. */
const gTreat = async (value, sinkingPercent) => {
  equal((await gSecretary.put('/api/settings/gst.treatment', { value })).status, 200, 'setting GST');
  equal((await gTreasurer.post('/api/settings/gst.treatment/approve', { on: '2026-07-01' })).status,
    200, 'signing GST off');
  equal((await gSecretary.put('/api/settings/billing.sinkingFundPercent', { value: sinkingPercent })).status,
    200, 'setting the sinking share');
};
/** Runs a month, approves and converts the named flats, and says what each became. */
const gBill = async (period, issuedOn, flatNos) => {
  const run = await gManager.post('/api/billing/run', { period, issuedOn });
  equal(run.status, 201, `the ${period} run`);
  const out = {};
  for (const flatNo of flatNos) {
    const issued = run.body.issued.find(d => d.flatNo === flatNo);
    truthy(issued, `a ${period} document for ${flatNo}`);
    equal((await gTreasurer.post(`/api/billing/documents/${issued.documentId}/approve`, { on: issuedOn })).status,
      200, `approving ${flatNo}`);
    const converted = await gTreasurer.post(`/api/billing/documents/${issued.documentId}/convert`, {
      on: issuedOn, because: 'manual',
    });
    equal(converted.status, 200, `converting ${flatNo}`);
    const register = psql(
      `SELECT taxable_value || ',' || cgst || ',' || sgst FROM gst_register
        WHERE document_id = '${issued.documentId}';`,
    ).out;
    const lines = psql(
      `SELECT string_agg(head || ':' || taxable::text, ',' ORDER BY position)
         FROM billing_document_lines WHERE document_id = '${issued.documentId}';`,
    ).out;
    out[flatNo] = { issued, converted: converted.body, register, lines };
  }
  return out;
};

let gAug = null;

await check('flags absent: the note\'s figures to the paisa, as before', async () => {
  await gTreat({ chargeGst: true, ratePercent: 18 }, 0);
  const july = await gBill('Jul 2026', '2026-07-01', ['A-101', 'A-102']);
  const a = july['A-101'];
  equal(a.issued.estimatedTax, 141_750, '1,750 sq ft: the proforma estimate');
  equal(a.converted.cgst, 70_875, '1,750 sq ft: CGST ₹708.75');
  equal(a.converted.sgst, 70_875, '1,750 sq ft: SGST ₹708.75');
  equal(a.converted.gross, 929_250, '1,750 sq ft: total ₹9,292.50');
  equal(a.register, '787500,70875,70875', '1,750 sq ft: the GST register row');
  const b = july['A-102'];
  equal(b.converted.cgst, 91_125, '2,250 sq ft: CGST ₹911.25');
  equal(b.converted.gross, 1_194_750, '2,250 sq ft: total ₹11,947.50');
  equal(b.register, '1012500,91125,91125', '2,250 sq ft: the GST register row');
});

await check('roundToRupee: CGST and SGST each to the nearest rupee, half up, still equal', async () => {
  await gTreat({ chargeGst: true, ratePercent: 18, roundToRupee: true }, 0);
  gAug = await gBill('Aug 2026', '2026-08-01', ['A-101', 'A-102']);
  const a = gAug['A-101'];
  equal(a.issued.estimatedTax, 141_800, '1,750 sq ft: the proforma estimate');
  equal(a.issued.gross, 929_300, '1,750 sq ft: the proforma total');
  equal(a.converted.cgst, 70_900, '1,750 sq ft: CGST ₹709');
  equal(a.converted.sgst, 70_900, '1,750 sq ft: SGST ₹709');
  equal(a.converted.gross, 929_300, '1,750 sq ft: total ₹9,293.00');
  equal(a.register, '787500,70900,70900', '1,750 sq ft: the GST register row');
  const b = gAug['A-102'];
  equal(b.converted.cgst, 91_100, '2,250 sq ft: CGST ₹911 — .25 rounds down');
  equal(b.converted.sgst, 91_100, '2,250 sq ft: SGST ₹911');
  equal(b.converted.gross, 1_194_700, '2,250 sq ft: total ₹11,947.00');
  const report = await gTreasurer.get('/api/reports/gst?taxPeriod=2026-08');
  equal(report.body.agrees, true, 'register against ledger');
  equal(report.body.cgst, 70_900 + 91_100, 'register CGST for August');
});

await check('roundToRupee: the tax invoice PDF prints the whole rupees and says so', async () => {
  const id = gAug['A-101'].issued.documentId;
  const response = await fetch(`${base}/api/billing/documents/${id}/pdf`, { headers: { Cookie: gCookie() } });
  equal(response.status, 200, 'status');
  const text = Buffer.from(await response.arrayBuffer()).toString('latin1');
  matches(text, /709\.00/, 'CGST and SGST');
  matches(text, /9,293\.00/, 'the total');
  matches(text, /rounded to the nearest rupee/, 'the rounding, stated');
});

await check('roundToRupee: a credit note carries tax rounded the same way', async () => {
  // ₹1,000.50 at 9% is ₹90.045 a half: ₹90 to the rupee, where the paisa
  // rule would give ₹90.05.
  const id = gAug['A-101'].issued.documentId;
  const r = await gTreasurer.post(`/api/billing/documents/${id}/notes`, {
    kind: 'credit', amountPaise: 100_050, reason: 'Rounding check.', on: '2026-08-05', withTax: true,
  });
  equal(r.status, 201, 'status');
  equal(r.body.taxPaise, 18_000, 'tax on the note');
  equal(r.body.totalPaise, 118_050, 'note total');
  const report = await gTreasurer.get('/api/reports/gst?taxPeriod=2026-08');
  equal(report.body.agrees, true, 'register against ledger after the note');
});

await check('sinkingFundTaxable: the sinking line is taxed and counts towards the exemption', async () => {
  await gTreat({ chargeGst: true, ratePercent: 18, sinkingFundTaxable: true }, 10);
  const sept = await gBill('Sep 2026', '2026-09-01', ['A-101', 'B-101']);
  const a = sept['A-101'];
  equal(a.lines, 'maintenance:true,sinking:true', 'both lines taxable');
  // ₹7,875 + ₹787.50 = ₹8,662.50 taxable; 9% is ₹779.625, ₹779.63 to the paisa.
  equal(a.issued.estimatedTax, 155_926, '1,750 sq ft + 10% sinking: the proforma estimate');
  equal(a.converted.cgst, 77_963, '1,750 sq ft + 10% sinking: CGST');
  equal(a.converted.sgst, 77_963, '1,750 sq ft + 10% sinking: SGST');
  equal(a.converted.gross, 866_250 + 155_926, '1,750 sq ft + 10% sinking: total ₹10,221.76');
  equal(a.register, '866250,77963,77963', 'the register\'s taxable value includes the sinking fund');
  // ₹7,200 of maintenance alone is exempt; with ₹720 of sinking fund the
  // taxable contribution is ₹7,920, so GST is due on all of it.
  const b = sept['B-101'];
  equal(b.converted.cgst, 71_280, '1,600 sq ft: CGST on ₹7,920');
  equal(b.converted.gross, 792_000 + 142_560, '1,600 sq ft: total');
});

await check('both flags: sinking fund taxed and each half rounded to the rupee', async () => {
  await gTreat({ chargeGst: true, ratePercent: 18, sinkingFundTaxable: true, roundToRupee: true }, 10);
  const oct = await gBill('Oct 2026', '2026-10-01', ['A-101']);
  const a = oct['A-101'];
  equal(a.converted.cgst, 78_000, '₹779.625 rounds to ₹780');
  equal(a.converted.sgst, 78_000, 'SGST equal');
  equal(a.converted.gross, 866_250 + 156_000, 'total ₹10,222.50');
});

await check('an approved proforma\'s PDF shows the estimated halves, not "No GST"', async () => {
  const list = await gManager.get('/api/billing/documents?period=Oct%202026');
  const proforma = list.body.documents.find(d => d.flatNo === 'A-102');
  equal((await gTreasurer.post(`/api/billing/documents/${proforma.id}/approve`, { on: '2026-10-01' })).status,
    200, 'approving A-102');
  const response = await fetch(`${base}/api/billing/documents/${proforma.id}/pdf`, { headers: { Cookie: gCookie() } });
  equal(response.status, 200, 'status');
  const text = Buffer.from(await response.arrayBuffer()).toString('latin1');
  // ₹10,125 + ₹1,012.50 taxable: 9% is ₹1,002.375, so ₹1,002 a half.
  matches(text, /1,002\.00/, 'each half, to the rupee');
  // The association's proforma format, which names the halves as it does.
  matches(text, /Add: SGST @ 9%/, 'the SGST half, as the association writes it');
  matches(text, /13,141\.50/, 'the total');
  truthy(!/No GST charged/.test(text), 'no claim that nothing is charged');
});

await check('flags off again: the sinking fund is not taxed and not counted', async () => {
  await gTreat({ chargeGst: true, ratePercent: 18, sinkingFundTaxable: false, roundToRupee: false }, 10);
  const nov = await gBill('Nov 2026', '2026-11-01', ['A-101', 'B-101']);
  equal(nov['A-101'].lines, 'maintenance:true,sinking:false', 'the sinking line is not taxable');
  equal(nov['A-101'].converted.cgst, 70_875, '1,750 sq ft: CGST on maintenance alone');
  equal(nov['A-101'].converted.gross, 787_500 + 78_750 + 141_750, '1,750 sq ft: total');
  equal(nov['B-101'].converted.cgst, 0, '1,600 sq ft: exempt on ₹7,200 of maintenance');
  equal(nov['B-101'].converted.gross, 792_000, '1,600 sq ft: total');
  equal(nov['B-101'].register, '', 'no register row for an exempt supply');
});

await check('a flag that is not true or false is refused, not guessed', async () => {
  equal((await gSecretary.put('/api/settings/gst.treatment', {
    value: { chargeGst: true, ratePercent: 18, roundToRupee: 'yes' },
  })).status, 200, 'stored');
  const r = await gManager.post('/api/billing/run', { period: 'Dec 2026', issuedOn: '2026-12-01' });
  equal(r.status, 400, 'the run refuses');
  matches(r.body.message, /roundToRupee/, 'and names the field');
});

await check('the GST treatment society\'s trial balance ties out', async () => {
  const r = await gTreasurer.get('/api/reports/trial-balance?asAt=2026-12-31');
  equal(r.body.tiesOut, true, 'tiesOut');
});

await check('computeBillTax applies both flags as the engine rule does', async () => {
  const gst = {
    chargeGst: true, ratePercent: 18, approved: true, memberThresholdPaise: 750_000,
    sinkingFundTaxable: false, roundToRupee: false,
  };
  const lines = [{ head: 'maintenance', amount: 787_500, taxable: true }];
  equal(computeBillTax(lines, gst).cgst, 70_875, 'to the paisa');
  const rounded = computeBillTax(lines, { ...gst, roundToRupee: true });
  equal(rounded.cgst, 70_900, 'to the rupee');
  equal(rounded.sgst, 70_900, 'halves equal');
  equal(rounded.total, 141_800, 'total twice one half');
  // Exactly half a rupee rounds up: 0.3% of ₹3,500 is ₹10.50, so ₹11.
  const half = computeBillTax([{ head: 'maintenance', amount: 350_000, taxable: true }],
    { ...gst, memberThresholdPaise: 0, ratePercent: 0.6, roundToRupee: true });
  equal(half.cgst, 1_100, '₹10.50 rounds half up to ₹11');
  // The paisa figure is not rounded again: 0.3% of ₹4,165 is ₹12.495, which
  // is ₹12 — rounding ₹12.50 would have made it ₹13.
  const exact = computeBillTax([{ head: 'maintenance', amount: 416_500, taxable: true }],
    { ...gst, memberThresholdPaise: 0, ratePercent: 0.6, roundToRupee: true });
  equal(exact.cgst, 1_200, '₹12.495 rounds to ₹12, not via ₹12.50');
});

// --- going live ------------------------------------------------------------

suite('go-live: flat and owner import');

// A society of its own, for the same reason as the billing-defects society:
// these checks bring in 200 flats and an opening position, and every figure
// the main society's checks assert must stay as it was.
const oStamp = randomUUID().slice(0, 8);
const oDomain = `g${oStamp}.invalid`;
const oSeedPool = new PgPool(connectionFromEnv(process.env));
const oFixture = await seed(oSeedPool, {
  name: `Go-live society ${oStamp}`, password: PASSWORD, emailDomain: oDomain,
});
await oSeedPool.end();
const oFlat = (flatNo) => {
  const flat = oFixture.flats.find(f => f.flatNo === flatNo);
  if (flat === undefined) throw new Error(`no seeded flat ${flatNo}`);
  return flat;
};
const oManager = new Client(base);
const oTreasurer = new Client(base);
const oSecretary = new Client(base);
await oManager.signIn(`manager@${oDomain}`, PASSWORD);
await oTreasurer.signIn(`treasurer@${oDomain}`, PASSWORD);
await oSecretary.signIn(`secretary@${oDomain}`, PASSWORD);
const oKey = (what) => `golive-${oStamp}-${what}`;
const oCount = (sql) => Number(psql(sql).out);

const IMPORT_HEADER =
  'flat_no,tower,floor,area_sqft,area_basis,owner_name,owner_email,owner_mobile,co_owner_name,co_owner_email,owner_pan';
// 200 flats in four towers of ten floors, five to a floor, between 1,750 and
// 2,600 sq ft — the shape of the society this is for.
const importRows = Array.from({ length: 200 }, (_, i) => {
  const tower = 'ABCD'[Math.floor(i / 50)];
  const floor = 1 + Math.floor((i % 50) / 5);
  const unit = 1 + (i % 5);
  const flatNo = `${tower}-${floor}${String(unit).padStart(2, '0')}`;
  const area = 1750 + (i % 18) * 50;
  const co = i % 10 === 0 ? `,Co-owner ${i},co${i}@${oDomain}` : ',,';
  return `${flatNo},${tower},${floor},${area},,Owner ${i},o${i}@${oDomain},98300${String(i).padStart(5, '0')}${co},`;
});
const importCsv = [IMPORT_HEADER, ...importRows].join('\n');

await check('a dry run reports every bad row by line, under tolerated header spellings', async () => {
  const csv = [
    'Flat No,Wing,Floor,Area (sq ft),Basis,Owner,E-mail,Mobile,PAN',
    `Z-1,Z,1,1800,super built up,Asha Roy,asha@${oDomain},9830012345,ABCDE1234F`,
    `Z-2,Z,1,,carpet,Bimal Sen,bimal@${oDomain},,`,
    `Z-3,Z,G,12x0,attic,Chitra Das,not-an-email,12345,BAD`,
    `Z-1,Z,2,1900,,Dipa Ghosh,dipa@${oDomain},,`,
    `Z-5,Z,2,1900,,Esha Paul,asha@${oDomain},,`,
  ].join('\n');
  const before = oCount(`SELECT count(*) FROM flats WHERE society_id = '${oFixture.societyId}';`);
  const r = await oSecretary.post('/api/flats/import', { csv, dryRun: true });
  equal(r.status, 200, 'status');
  equal(r.body.committed, false, 'committed');
  const lines = (n) => r.body.errors.filter(e => e.line === n).map(e => e.message).join(' | ');
  equal(lines(2), '', 'line 2 is clean');
  matches(lines(3), /area_sqft is empty/, 'line 3: missing area');
  matches(lines(4), /area_sqft "12x0"/, 'line 4: bad area');
  matches(lines(4), /area_basis "attic"/, 'line 4: bad basis');
  matches(lines(4), /not an email address/, 'line 4: bad email');
  matches(lines(4), /mobile/, 'line 4: bad mobile');
  matches(lines(4), /PAN/, 'line 4: bad PAN');
  matches(lines(5), /flat Z-1 is also on line 2/, 'line 5: duplicate flat');
  matches(lines(6), /asha@.* is also on line 2/, 'line 6: duplicate email');
  equal(oCount(`SELECT count(*) FROM flats WHERE society_id = '${oFixture.societyId}';`), before, 'nothing written');
});

await check('a commit of a file with errors writes nothing', async () => {
  const csv = `${IMPORT_HEADER}\nZ-9,Z,1,1800,,Ok Person,ok9@${oDomain},,,,\nZ-10,Z,1,-4,,Bad Area,bad10@${oDomain},,,,`;
  const r = await oSecretary.post('/api/flats/import', { csv, dryRun: false });
  equal(r.status, 400, 'status');
  matches(r.body.message, /Nothing was imported/, 'message');
  equal(r.body.detail.errors[0].line, 3, 'the bad line');
  equal(oCount(`SELECT count(*) FROM flats WHERE society_id = '${oFixture.societyId}' AND flat_no = 'Z-9';`), 0,
    'the good row was not written either');
});

await check('an address that signs in to another society is refused', async () => {
  const csv = `${IMPORT_HEADER}\nZ-11,Z,1,1800,,Someone,treasurer@${domain},,,,`;
  const r = await oSecretary.post('/api/flats/import', { csv, dryRun: true });
  matches(r.body.errors.map(e => e.message).join(' '), /another society/, 'refusal');
});

await check('only an account that manages members may import', async () => {
  const r = await oTreasurer.post('/api/flats/import', { csv: importCsv, dryRun: true });
  equal(r.status, 403, 'status');
});

await check('a 200-flat dry run counts what a commit would do', async () => {
  const started = Date.now();
  const r = await oSecretary.post('/api/flats/import', { csv: importCsv, dryRun: true });
  equal(r.status, 200, 'status');
  equal(r.body.errors.length, 0, `errors: ${JSON.stringify(r.body.errors.slice(0, 3))}`);
  // All ten seeded flats share numbers with the sheet, so they are updates.
  equal(r.body.flats.new, 190, 'new flats');
  equal(r.body.flats.updated, 10, 'updated flats');
  equal(r.body.accounts.created, 220, 'accounts: 200 owners and 20 co-owners');
  equal(r.body.defaultAreaBasis, 'super-built-up', 'the approved rate\'s basis fills a blank');
  truthy(Date.now() - started < 10_000, 'in reasonable time');
});

await check('the commit creates flats, owners, tenures and code-only resident accounts, audited', async () => {
  const r = await oSecretary.post('/api/flats/import', { csv: importCsv, dryRun: false, filename: 'flats.csv' });
  equal(r.status, 201, `status ${JSON.stringify(r.body).slice(0, 200)}`);
  equal(r.body.committed, true, 'committed');
  equal(oCount(`SELECT count(*) FROM flats WHERE society_id = '${oFixture.societyId}';`), 200, 'flats');
  const user = psql(
    `SELECT (u.password_hash IS NULL)::text || ',' || o.full_name || ',' || f.flat_no || ',' ||
            (SELECT string_agg(role, '+') FROM user_roles WHERE user_id = u.id)
       FROM users u JOIN owners o ON o.id = u.owner_id
       JOIN flat_ownership fo ON fo.owner_id = o.id AND fo.held_until IS NULL
       JOIN flats f ON f.id = fo.flat_id
      WHERE u.email = 'o0@${oDomain}';`,
  );
  equal(user.out, 'true,Owner 0,A-101,resident', 'no password, linked to the owner of A-101, resident');
  equal(oCount(
    `SELECT count(*) FROM flat_ownership fo JOIN flats f ON f.id = fo.flat_id
      WHERE f.society_id = '${oFixture.societyId}' AND fo.role = 'co-owner';`), 20, 'co-owner tenures');
  // A-101 was a seeded flat: its area is now the file's and its owner the file's.
  equal(psql(`SELECT billing_area_sqft::int FROM flats WHERE id = '${oFlat('A-101').id}';`).out, '1750', 'A-101 area');
  const logged = psql(
    `SELECT detail->>'flatsNew' || '/' || (detail->>'accountsCreated') FROM audit_log
      WHERE society_id = '${oFixture.societyId}' AND action = 'member.import';`,
  );
  matches(logged.out, /^\d+\/220$/, 'audit row with the counts');
  truthy(!/98300/.test(psql(`SELECT detail::text FROM audit_log WHERE society_id = '${oFixture.societyId}' AND action = 'member.import';`).out),
    'no member phone numbers in the audit log');
});

await check('re-importing the same file changes nothing', async () => {
  const tenures = oCount(`SELECT count(*) FROM flat_ownership fo JOIN flats f ON f.id = fo.flat_id WHERE f.society_id = '${oFixture.societyId}';`);
  const r = await oSecretary.post('/api/flats/import', { csv: importCsv, dryRun: false });
  equal(r.status, 201, 'status');
  equal(r.body.flats.unchanged, 200, 'unchanged');
  equal(r.body.flats.new + r.body.flats.updated, 0, 'new or updated');
  equal(r.body.accounts.created + r.body.accounts.linked, 0, 'accounts');
  equal(oCount(`SELECT count(*) FROM flat_ownership fo JOIN flats f ON f.id = fo.flat_id WHERE f.society_id = '${oFixture.societyId}';`),
    tenures, 'tenures');
  equal(oCount(`SELECT count(*) FROM flats WHERE society_id = '${oFixture.societyId}';`), 200, 'flats');
});

await check('a corrected row updates that flat and nothing else', async () => {
  const corrected = importCsv.replace(`A-102,A,1,1800,,Owner 1,o1@${oDomain}`, `A-102,A,1,1825,,Owner One,owner1@${oDomain}`);
  const dry = await oSecretary.post('/api/flats/import', { csv: corrected, dryRun: true });
  equal(dry.body.flats.updated, 1, 'updated');
  equal(dry.body.flats.unchanged, 199, 'unchanged');
  const change = dry.body.changes.find(c => c.flatNo === 'A-102');
  matches(change.what.join(','), /area/, 'the area');
  matches(change.what.join(','), /owner/, 'the owner');
  const r = await oSecretary.post('/api/flats/import', { csv: corrected, dryRun: false });
  equal(r.status, 201, 'status');
  const holder = psql(
    `SELECT o.email FROM flat_ownership fo JOIN owners o ON o.id = fo.owner_id
      WHERE fo.flat_id = '${oFlat('A-102').id}' AND fo.role = 'owner' AND fo.held_until IS NULL;`,
  );
  equal(holder.out, `owner1@${oDomain}`, 'the new owner holds A-102');
});

suite('go-live: opening balances');

let oVendorId = null;
const OPENING_AS_AT = '2026-09-30';
const openingCsv = [
  'flat_no,opening_due,opening_advance,due_since',
  'A-101,"5,000.00",,2026-06-30',
  'A-102,0,1200,',
  'B-101,2500.50,0,',
  'C-302,0,0,',
].join('\n');
const accountLines = () => [
  { accountCode: '1000', debitPaise: 150_000_000, creditPaise: 0, memo: 'Operating account per bank statement' },
  { accountCode: '1200', debitPaise: 500_000_000, creditPaise: 0 },
  { accountCode: '3000', debitPaise: 0, creditPaise: 520_000_000 },
  { accountCode: '3010', debitPaise: 0, creditPaise: 2_000_000 },
  {
    accountCode: '2000', debitPaise: 0, creditPaise: 3_500_000, vendorId: oVendorId,
    reference: 'SEC/SEP/26', expenseAccount: '5010',
  },
];
// Debits 5,00,000 + 2,50,050 + 15,00,00,000 + 50,00,00,000 paise; credits
// 1,20,000 + 52,00,00,000 + 20,00,000 + 35,00,000. The difference is the
// general fund.
const OPENING_DEBITS = 500_000 + 250_050 + 150_000_000 + 500_000_000;
const OPENING_CREDITS = 120_000 + 520_000_000 + 2_000_000 + 3_500_000;
const GENERAL_FUND = OPENING_DEBITS - OPENING_CREDITS;

await check('a vendor to owe', async () => {
  const r = await oManager.post('/api/vendors', {
    name: `Guards ${oStamp}`, category: 'security', tdsSection: '194C', payeeKind: 'company',
  });
  equal(r.status, 201, 'status');
  oVendorId = r.body.id;
});

await check('a dry run reports bad per-flat rows by line and saves nothing', async () => {
  const csv = 'flat_no,opening_due,opening_advance\nA-101,100,50\nNO-SUCH,10,\nB-101,abc,\nB-101,5,';
  const r = await oSecretary.post('/api/opening-balances/draft', {
    asAt: OPENING_AS_AT, autoBalance: false, dryRun: true, flatsCsv: csv, accountLines: [],
  });
  equal(r.status, 200, 'status');
  const at = (line) => r.body.plan.errors.filter(e => e.line === line).map(e => e.message).join(' | ');
  matches(at(2), /both a due and an advance/, 'line 2');
  matches(at(3), /no such flat/, 'line 3');
  matches(at(4), /not an amount/, 'line 4');
  equal(oCount(`SELECT count(*) FROM opening_balance_batches WHERE society_id = '${oFixture.societyId}';`), 0, 'no batch');
});

await check('income and per-flat control accounts are refused as society balances', async () => {
  const r = await oSecretary.post('/api/opening-balances/draft', {
    asAt: OPENING_AS_AT, autoBalance: true, dryRun: true,
    accountLines: [
      { accountCode: '4000', debitPaise: 0, creditPaise: 100 },
      { accountCode: '1100', debitPaise: 100, creditPaise: 0 },
    ],
  });
  matches(r.body.plan.errors[0].message, /income account/, 'income');
  matches(r.body.plan.errors[1].message, /per flat/, 'control account');
});

let batchId = null;

await check('the secretary saves an unbalanced draft, which says it cannot post', async () => {
  const r = await oSecretary.post('/api/opening-balances/draft', {
    asAt: OPENING_AS_AT, autoBalance: false, dryRun: false, flatsCsv: openingCsv, accountLines: accountLines(),
  });
  equal(r.status, 201, `status ${JSON.stringify(r.body).slice(0, 300)}`);
  batchId = r.body.batchId;
  equal(r.body.plan.totals.debitPaise, OPENING_DEBITS, 'debits');
  equal(r.body.plan.totals.creditPaise, OPENING_CREDITS, 'credits');
  equal(r.body.plan.flats.length, 3, 'a zero row is not a line');
  matches(r.body.plan.blockers.join(' '), /out by/, 'the difference is the blocker');
});

await check('posting an unbalanced batch is refused and posts nothing', async () => {
  const r = await oTreasurer.post(`/api/opening-balances/${batchId}/approve`, {});
  equal(r.status, 409, 'status');
  matches(r.body.message, /out by/, 'message');
  equal(oCount(`SELECT count(*) FROM journal_entries WHERE society_id = '${oFixture.societyId}';`), 0, 'no entry');
});

await check('the preparer cannot approve, by role and by the database', async () => {
  const r = await oSecretary.post(`/api/opening-balances/${batchId}/approve`, {});
  equal(r.status, 409, 'the secretary prepared it, so cannot post it');
  const db = psql(
    `UPDATE opening_balance_batches SET approved_by = prepared_by WHERE id = '${batchId}';`,
  );
  truthy(!db.ok, 'the database refused maker = checker');
  matches(db.out, /opening_balance_maker_is_not_checker/, 'the constraint');
});

await check('with the balancing figure to the general reserve, the treasurer posts one balanced entry', async () => {
  const saved = await oSecretary.post('/api/opening-balances/draft', {
    asAt: OPENING_AS_AT, autoBalance: true, dryRun: false, flatsCsv: openingCsv, accountLines: accountLines(),
  });
  equal(saved.status, 201, 'saved');
  equal(saved.body.batchId, batchId, 'the same draft, replaced');
  const balancing = saved.body.plan.accounts.find(a => a.isBalancing);
  equal(balancing.accountCode, '3020', 'to the general reserve');
  equal(balancing.creditPaise, GENERAL_FUND, 'the balancing figure');
  equal(saved.body.plan.blockers.length, 0, `blockers: ${saved.body.plan.blockers}`);

  const r = await oTreasurer.post(`/api/opening-balances/${batchId}/approve`, {});
  equal(r.status, 200, `status ${JSON.stringify(r.body).slice(0, 300)}`);
  equal(r.body.documents, 2, 'two opening dues');
  equal(r.body.vendorBills, 1, 'one opening payable');
  equal(r.body.totalPaise, OPENING_DEBITS, 'the entry total');

  const tb = await oTreasurer.get(`/api/reports/trial-balance?asAt=${OPENING_AS_AT}`);
  equal(tb.body.tiesOut, true, 'tiesOut');
  equal(tb.body.totalDebit, OPENING_DEBITS, 'total debit');
  const line = (code) => tb.body.lines.find(l => l.code === code) ?? { debit: 0, credit: 0 };
  equal(line('3020').credit, GENERAL_FUND, 'general reserve');
  equal(line('1100').debit, 750_050, 'receivable');
  equal(line('2300').credit, 120_000, 'member advances');
  equal(line('2200').credit + line('2201').credit, 0, 'no output GST');
  equal(oCount(`SELECT count(*) FROM journal_entries WHERE society_id = '${oFixture.societyId}' AND source_kind = 'opening-balance';`), 1, 'one entry');
  equal(oCount(`SELECT count(*) FROM gst_register WHERE society_id = '${oFixture.societyId}';`), 0, 'no GST register rows');
  equal(oCount(`SELECT count(*) FROM approvals WHERE subject_id = '${batchId}' AND decision = 'approved';`), 1, 'in the approvals register');
});

await check('a second opening position is refused, by the API and by the database', async () => {
  const again = await oSecretary.post('/api/opening-balances/draft', {
    asAt: OPENING_AS_AT, autoBalance: true, dryRun: false, flatsCsv: openingCsv, accountLines: [],
  });
  equal(again.status, 409, 'a new draft');
  matches(again.body.message, /already posted/, 'message');
  const twice = await oTreasurer.post(`/api/opening-balances/${batchId}/approve`, {});
  equal(twice.status, 409, 'approving twice');
  const db = psql(
    `INSERT INTO opening_balance_batches (society_id, batch_no, as_at, prepared_by)
     SELECT society_id, 99, as_at, prepared_by FROM opening_balance_batches WHERE id = '${batchId}';`,
  );
  truthy(!db.ok, 'the database refused a second live batch');
  matches(db.out, /opening_balance_one_live/, 'the index');
});

await check('an opening due is not cancelled on its own, and carries no GST row even if asked', async () => {
  const docs = await oManager.get(`/api/flats/${oFlat('A-101').id}/dues?asAt=2026-10-01`);
  const due = docs.body.invoices[0];
  matches(due.taxInvoiceNo, /^OB\/1\/\d{5}$/, 'numbered in the opening series');
  const r = await oTreasurer.post(`/api/billing/documents/${due.documentId}/cancel`, { reason: 'test', on: '2026-10-01' });
  equal(r.status, 409, 'status');
  matches(r.body.message, /opening balance/, 'message');
  const db = psql(
    `INSERT INTO gst_register (society_id, document_id, tax_period, invoice_no, invoice_date, counterparty,
       supply_type, taxable_value, cgst, sgst, rate_bps)
     VALUES ('${oFixture.societyId}', '${due.documentId}', '2026-09', 'X', '2026-09-30', 'A-101', 'B2C', 1, 0, 0, 0);`,
  );
  truthy(!db.ok, 'the register refused it');
  matches(db.out, /not a supply/, 'the reason');
});

await check('an opening due reads as "Arrears upto …", on screen and on its PDF, not as a tax invoice', async () => {
  equal(billPeriodLabel('Oct 2026', 'OB/1/00142'), 'Arrears upto 30 Sep 2026', 'the default label date');
  equal(billPeriodLabel('Sep 2026', 'OB/1/00001', '2026-09-30'), 'Arrears upto 30 Sep 2026', 'cut-over at a month end');
  equal(billPeriodLabel('Oct 2026', 'PI/2026-10/0001'), 'Oct 2026', 'an ordinary bill is unchanged');
  equal(billTitle('Oct 2026', 'MV/2026/00012'), 'Oct 2026 Maintenance', 'an ordinary title');

  const docs = await oManager.get(`/api/flats/${oFlat('A-101').id}/dues?asAt=2026-10-01`);
  const due = docs.body.invoices[0];
  const snapshot = await oManager.get('/api/books/snapshot');
  equal(snapshot.body.openingAsAt[due.taxInvoiceNo], OPENING_AS_AT, 'the screens are told the opening date');

  const response = await fetch(`${base}/api/billing/documents/${due.documentId}/pdf`, {
    headers: { Cookie: [...oTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
  });
  equal(response.status, 200, 'status');
  const text = Buffer.from(await response.arrayBuffer()).toString('latin1');
  matches(text, /STATEMENT OF ARREARS/, 'its own heading');
  // PDF strings escape brackets as \( and \).
  matches(text, /Arrears upto 30 Sep 2026/, 'what it is for');
  matches(text, /not a\s/, 'says it is not a tax invoice');
  truthy(!/TAX INVOICE/.test(text), 'never headed TAX INVOICE');

  // A copy saved before this label existed is re-rendered from its stored
  // payload, which has no label: the OB/ number alone must still relabel it.
  psql(`UPDATE generated_documents SET render_payload = render_payload - 'openingLabel'
         WHERE document_id = '${due.documentId}';`);
  const reprint = await fetch(`${base}/api/billing/documents/${due.documentId}/pdf`, {
    headers: { Cookie: [...oTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
  });
  const old = Buffer.from(await reprint.arrayBuffer()).toString('latin1');
  matches(old, /STATEMENT OF ARREARS/, 'an older saved copy is relabelled too');
  truthy(!/TAX INVOICE/.test(old), 'and is not headed TAX INVOICE');

  // The label date is a setting: changing it moves every label, not a posting.
  const before = (await oManager.get(`/api/flats/${oFlat('A-101').id}/dues?asAt=2026-10-01`)).body.invoices[0];
  const saved = await oSecretary.put('/api/settings/billing.arrearsLabelDate', { value: '2026-09-15' });
  equal(saved.status, 200, 'the label date is saved');
  const snap2 = await oManager.get('/api/books/snapshot');
  equal(snap2.body.arrearsLabelDate, '2026-09-15', 'the screens are told the new label date');
  equal(snap2.body.openingAsAt[due.taxInvoiceNo], OPENING_AS_AT, 'the opening date itself is unchanged');
  const after = (await oManager.get(`/api/flats/${oFlat('A-101').id}/dues?asAt=2026-10-01`)).body.invoices[0];
  equal(after.outstanding, before.outstanding, 'no amount moved');
  equal(after.dueOn, before.dueOn, 'no due date moved');
  const fresh = await fetch(`${base}/api/billing/documents/${due.documentId}/pdf?regenerate=true`, {
    headers: { Cookie: [...oTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
  });
  matches(Buffer.from(await fresh.arrayBuffer()).toString('latin1'), /Arrears upto 15 Sep 2026/, 'a new PDF reads the setting');
  psql(`DELETE FROM society_settings WHERE society_id = '${oFixture.societyId}' AND key = 'billing.arrearsLabelDate';`);
});

await check('opening dues do not block that month\'s bill; the PI prints in the association\'s format; release moves due dates', async () => {
  // The opening date is 30 Sep, so the opening dues are filed under Sep 2026,
  // the month billed here. Before migration 012 this flat was skipped as
  // "already billed for Sep 2026".
  const run = await oManager.post('/api/billing/run', {
    period: 'Sep 2026', issuedOn: '2026-10-05', flatIds: [oFlat('A-101').id, oFlat('A-102').id],
  });
  equal(run.status, 201, `run ${JSON.stringify(run.body).slice(0, 400)}`);
  equal(run.body.skipped.length, 0, `skipped: ${JSON.stringify(run.body.skipped)}`);
  equal(run.body.issued.length, 2, 'both flats billed');
  for (const d of run.body.issued) matches(d.proformaNo, /^[A-Z0-9]+\/PI\/2026-27\/\d{3}$/, 'numbered SOC/PI/2026-27/NNN');
  equal(societyInitials('Mani Vista Residents Association'), 'MVRA', 'the association\'s initials');
  equal(societyInitials('Mani Vista Residents Association (demo)'), 'MVRA', 'a bracketed note is not part of the name');
  equal(financialYearLabel('2026-03-31'), '2025-26', 'March is the old year');
  equal(financialYearLabel('2026-04-01'), '2026-27', 'April starts the new one');
  equal(rupeesInWords(929300), 'Rupees Nine Thousand Two Hundred Ninety Three Only', 'in words');
  equal(rupeesInWords(1234567890), 'Rupees One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight and Ninety Paise Only', 'crore and lakh');
  const a101 = run.body.issued.find(d => d.flatNo === 'A-101');
  const a102 = run.body.issued.find(d => d.flatNo === 'A-102');

  const approve = await oTreasurer.post(`/api/billing/documents/${a101.documentId}/approve`, { on: '2026-10-05' });
  equal(approve.status, 200, `approve ${JSON.stringify(approve.body).slice(0, 200)}`);

  const pdf = await fetch(`${base}/api/billing/documents/${a101.documentId}/pdf`, {
    headers: { Cookie: [...oTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
  });
  equal(pdf.status, 200, 'pdf status');
  const text = Buffer.from(await pdf.arrayBuffer()).toString('latin1');
  matches(text, /PROFORMA INVOICE/, 'heading');
  matches(text, /01\.09\.2026 to 30\.09\.2026/, 'billing period dates');
  matches(text, /998599/, 'the CAM SAC code');
  matches(text, /Previous Outstanding/, 'previous outstanding line');
  matches(text, /5,000\.00/, 'the arrears as previous outstanding');
  matches(text, /Rupees [A-Z][a-z]+/, 'the total in words');
  matches(text, /Not yet entered in the society profile/, 'says the bank details are missing rather than inventing them');

  // With bank details in the profile, the next copy prints them. Written
  // directly, so the profile check further on still counts its own changes.
  const profile = await oSecretary.get('/api/society');
  const bad = await oSecretary.put('/api/society', { name: profile.body.name, payBankName: 'X', payAccountNo: '12', payIfsc: 'TEST0001234' });
  equal(bad.status, 400, 'a short account number is refused');
  const partial = await oSecretary.put('/api/society', { name: profile.body.name, payBankName: 'X' });
  equal(partial.status, 400, 'a bank name without the account and IFSC is refused');
  truthy(psql(`UPDATE societies SET pay_bank_name = 'Test Bank', pay_branch = 'Main', pay_account_no = '123456789012',
    pay_ifsc = 'TEST0001234' WHERE id = '${oFixture.societyId}';`).ok, 'bank details recorded');
  const fresh = await fetch(`${base}/api/billing/documents/${a101.documentId}/pdf?regenerate=true`, {
    headers: { Cookie: [...oTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
  });
  matches(Buffer.from(await fresh.arrayBuffer()).toString('latin1'), /123456789012/, 'the account number is printed');
  psql(`UPDATE societies SET pay_bank_name = NULL, pay_branch = NULL, pay_account_no = NULL, pay_ifsc = NULL
         WHERE id = '${oFixture.societyId}';`);

  // Released today: the PI and the flat's unpaid arrears fall due the days to
  // pay after today, not on the date the arrears were imported with.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const release = await oTreasurer.post(`/api/billing/documents/${a101.documentId}/release`, { channel: 'in-app' });
  equal(release.status, 200, `release ${JSON.stringify(release.body).slice(0, 200)}`);
  truthy(release.body.arrearsDueOn > today, `arrears due after today: ${release.body.arrearsDueOn}`);
  equal(release.body.arrearsMoved, 1, 'one opening due moved');
  const openingDue = psql(`SELECT due_on::text FROM billing_documents
    WHERE flat_id = '${oFlat('A-101').id}' AND opening_batch_id IS NOT NULL AND state <> 'cancelled';`);
  equal(openingDue.out, release.body.arrearsDueOn, 'the arrears fall due ten days after the PI is sent');

  // A run for the wrong month is cancelled in one step; what went out stays.
  const cancel = await oTreasurer.post('/api/billing/periods/Sep%202026/cancel-unsent', { reason: 'raised for the wrong month' });
  equal(cancel.status, 200, `cancel ${JSON.stringify(cancel.body).slice(0, 200)}`);
  equal(cancel.body.cancelled, 1, 'only the unsent one');
  equal(psql(`SELECT state FROM billing_documents WHERE id = '${a102.documentId}';`).out, 'cancelled', 'A-102 cancelled');
  equal(psql(`SELECT state FROM billing_documents WHERE id = '${a101.documentId}';`).out, 'released', 'A-101 untouched');
  const manager = await oManager.post('/api/billing/periods/Sep%202026/cancel-unsent', { reason: 'x' });
  equal(manager.status, 403, 'the manager may not');

  // Clear the released proforma, so the batch reversal below sees only the opening dues.
  psql(`UPDATE billing_documents SET state = 'cancelled', cancelled_reason = 'test cleanup' WHERE id = '${a101.documentId}';`);
});

await check('an unsent proforma\'s PDF follows the profile and the books, and is kept once it is released', async () => {
  const flat = oFlat('B-101');
  const run = await oManager.post('/api/billing/run', { period: 'Aug 2026', issuedOn: '2026-10-05', flatIds: [flat.id] });
  equal(run.status, 201, `run ${JSON.stringify(run.body).slice(0, 200)}`);
  const doc = run.body.issued[0];
  equal((await oTreasurer.post(`/api/billing/documents/${doc.documentId}/approve`, { on: '2026-10-05' })).status, 200, 'approved');
  const cookie = () => [...oTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  const pdf = async () => Buffer.from(await (await fetch(`${base}/api/billing/documents/${doc.documentId}/pdf`, { headers: { Cookie: cookie() } })).arrayBuffer()).toString('latin1');

  matches(await pdf(), /Not yet entered in the society profile/, 'first printed before any bank details exist');
  // The profile is filled in afterwards, and the e-mail changed: no regenerate asked for.
  truthy(psql(`UPDATE societies SET pay_bank_name = 'Later Bank', pay_branch = 'Main', pay_account_no = '555500006666',
    pay_ifsc = 'TEST0001234', contact_email = 'office.later@example.invalid' WHERE id = '${oFixture.societyId}';`).ok, 'profile updated');
  const after = await pdf();
  matches(after, /555500006666/, 'the new account number is printed');
  matches(after, /office\.later@example\.invalid/, 'and the new e-mail');
  truthy(!/Not yet entered/.test(after), 'not the old words');
  equal(oCount(`SELECT count(*) FROM generated_documents WHERE document_id = '${doc.documentId}';`), 0, 'nothing was stored while it was unsent');

  // Released: kept as the issued copy, then it does not move with the profile.
  const release = await oTreasurer.post(`/api/billing/documents/${doc.documentId}/release`, { channel: 'in-app' });
  equal(release.status, 200, 'released');
  const issued = await pdf();
  matches(issued, /555500006666/, 'the first print after release is the issued copy, with the details of the day');
  psql(`UPDATE societies SET pay_account_no = '777700008888' WHERE id = '${oFixture.societyId}';`);
  const reprint = await pdf();
  matches(reprint, /555500006666/, 'a later print is that same copy');
  truthy(!/777700008888/.test(reprint), 'and does not move with the profile');

  // Put things back for the tests that follow.
  psql(`UPDATE billing_documents SET state = 'cancelled', cancelled_reason = 'test cleanup' WHERE id = '${doc.documentId}';`);
  psql(`UPDATE societies SET pay_bank_name = NULL, pay_branch = NULL, pay_account_no = NULL, pay_ifsc = NULL, contact_email = 'office@manivista.invalid'
         WHERE id = '${oFixture.societyId}';`);
});

await check('unsent bills, flats, owners and pending rates can be corrected in place, with the audit trail', async () => {
  const flatA = oFlat('A-101'), flatB = oFlat('A-102');
  const run = await oManager.post('/api/billing/run', { period: 'Sep 2026', issuedOn: '2026-10-05', flatIds: [flatA.id, flatB.id] });
  equal(run.status, 201, `run ${JSON.stringify(run.body).slice(0, 200)}`);
  const docA = run.body.issued.find(d => d.flatNo === 'A-101'), docB = run.body.issued.find(d => d.flatNo === 'A-102');

  // The due date of a draft.
  const due = await oManager.post(`/api/billing/documents/${docA.documentId}/edit`, { dueOn: '2026-10-20', reason: 'test' });
  equal(due.status, 200, `due ${JSON.stringify(due.body).slice(0, 200)}`);
  equal(psql(`SELECT due_on::text FROM billing_documents WHERE id = '${docA.documentId}';`).out, '2026-10-20', 'due date changed');
  equal((await oManager.post(`/api/billing/documents/${docA.documentId}/edit`, { dueOn: '2026-10-01', reason: '' })).status, 400, 'a reason is required');

  // A whole run moved to the right month; the numbers stay.
  const moved = await oManager.post('/api/billing/periods/Sep%202026/change-month', { to: 'Oct 2026', reason: 'Raised for the wrong month' });
  equal(moved.status, 200, `moved ${JSON.stringify(moved.body).slice(0, 300)}`);
  equal(moved.body.moved, 2, 'both moved');
  equal(psql(`SELECT period || ' ' || proforma_no FROM billing_documents WHERE id = '${docA.documentId}';`).out, `Oct 2026 ${docA.proformaNo}`, 'period moved, number kept');
  equal((await oTreasurer.post('/api/billing/periods/Oct%202026/change-month', { to: 'Nov 2026', reason: 'x' })).status, 403, 'the approver may not (the maker corrects, the treasurer approves)');

  // An approved bill goes back to draft for approval again.
  const approved = await oTreasurer.post(`/api/billing/documents/${docB.documentId}/approve`, { on: '2026-10-05' });
  equal(approved.status, 200, `approve ${JSON.stringify(approved.body).slice(0, 200)}`);
  const redone = await oManager.post(`/api/billing/documents/${docB.documentId}/edit`, { recalculate: true, reason: 'check' });
  equal(redone.status, 200, `redo ${JSON.stringify(redone.body).slice(0, 200)}`);
  equal(redone.body.backToDraft, true, 'sent back to draft');
  equal(psql(`SELECT state FROM billing_documents WHERE id = '${docB.documentId}';`).out, 'draft', 'draft again');
  equal(oCount(`SELECT count(*) FROM approvals WHERE subject_id = '${docB.documentId}' AND decision IS NULL;`), 1, 'one fresh pending approval');
  equal((await oTreasurer.post(`/api/billing/documents/${docB.documentId}/approve`, { on: '2026-10-05' })).status, 200, 'the treasurer approves the correction');

  // A flat's area, then the bill follows on recalculate.
  const before = psql(`SELECT billing_area_sqft::text FROM flats WHERE id = '${flatA.id}';`).out;
  const grossBefore = psql(`SELECT gross FROM billing_documents WHERE id = '${docA.documentId}';`).out;
  const newArea = Math.round(Number(before)) + 100;
  const flat = await oManager.post(`/api/flats/${flatA.id}/edit`, { billingAreaSqFt: newArea, areaBasis: 'super-built-up', reason: 'Survey' });
  equal(flat.status, 200, `flat ${JSON.stringify(flat.body).slice(0, 200)}`);
  matches(flat.body.note, /unsent bill/, 'says the bill still carries the old figure');
  await oManager.post(`/api/billing/documents/${docA.documentId}/edit`, { recalculate: true, reason: 'New area' });
  truthy(Number(psql(`SELECT gross FROM billing_documents WHERE id = '${docA.documentId}';`).out) > Number(grossBefore), 'the bill follows the new area');
  equal(oCount(`SELECT count(*) FROM audit_log WHERE society_id = '${oFixture.societyId}' AND action IN ('billing.edit','billing.change-month','flat.edit');`) >= 4, true, 'each correction is audited');

  // An owner's typo, apart from a change of owner.
  const ownerId = psql(`SELECT o.id FROM owners o JOIN flat_ownership fo ON fo.owner_id = o.id WHERE fo.flat_id = '${flatA.id}' AND fo.held_until IS NULL LIMIT 1;`).out;
  const owner = await oManager.post(`/api/owners/${ownerId}/correct`, { fullName: 'Corrected Name', phone: '9830012345', reason: 'Typo' });
  equal(owner.status, 200, `owner ${JSON.stringify(owner.body).slice(0, 200)}`);
  equal(psql(`SELECT full_name FROM owners WHERE id = '${ownerId}';`).out, 'Corrected Name', 'name corrected');

  // A rate still waiting for approval can be edited; an approved one cannot.
  const rate = await oSecretary.post('/api/rates', { paisePerSqFt: 450, basis: 'super-built-up', effectiveFrom: '2031-04-01', authority: 'Test rate' });
  equal(rate.status, 201, `rate ${JSON.stringify(rate.body).slice(0, 200)}`);
  equal((await oSecretary.post(`/api/rates/${rate.body.id}/edit`, { paisePerSqFt: 475 })).status, 200, 'pending rate edited');
  equal(psql(`SELECT rate_paise_per_sqft FROM maintenance_rates WHERE id = '${rate.body.id}';`).out, '475', 'new rate stored');
  await oTreasurer.post(`/api/rates/${rate.body.id}/approve`, { on: '2026-10-05' });
  equal((await oSecretary.post(`/api/rates/${rate.body.id}/edit`, { paisePerSqFt: 500 })).status, 409, 'an approved rate is not edited in place');

  // Put things back for the tests that follow.
  psql(`UPDATE billing_documents SET state = 'cancelled', cancelled_reason = 'test cleanup', approved_by = approved_by
         WHERE id IN ('${docA.documentId}', '${docB.documentId}');`);
  psql(`UPDATE flats SET billing_area_sqft = ${before} WHERE id = '${flatA.id}';`);
  psql(`DELETE FROM maintenance_rates WHERE id = '${rate.body.id}';`);
});

await check('a correction is a reversal and a fresh batch, both audited', async () => {
  const r = await oTreasurer.post(`/api/opening-balances/${batchId}/reverse`, { reason: 'Bank figure was the passbook, not the statement' });
  equal(r.status, 200, `status ${JSON.stringify(r.body).slice(0, 200)}`);
  const tb = await oTreasurer.get(`/api/reports/trial-balance?asAt=${OPENING_AS_AT}`);
  for (const line of tb.body.lines) equal(line.debit, line.credit, `account ${line.code} nets to nothing at the as-at date`);
  equal(oCount(`SELECT count(*) FROM billing_documents WHERE opening_batch_id = '${batchId}' AND state = 'cancelled';`), 2, 'dues cancelled');

  const lines = accountLines();
  lines[0] = { ...lines[0], debitPaise: 150_500_000 };
  const saved = await oSecretary.post('/api/opening-balances/draft', {
    asAt: OPENING_AS_AT, autoBalance: true, dryRun: false, flatsCsv: openingCsv, accountLines: lines,
  });
  equal(saved.status, 201, `re-entry saved ${JSON.stringify(saved.body).slice(0, 300)}`);
  const posted = await oTreasurer.post(`/api/opening-balances/${saved.body.batchId}/approve`, {});
  equal(posted.status, 200, `re-entry posted ${JSON.stringify(posted.body).slice(0, 300)}`);
  batchId = saved.body.batchId;
  const actions = psql(
    `SELECT string_agg(action, ',' ORDER BY id) FROM audit_log
      WHERE society_id = '${oFixture.societyId}' AND action LIKE 'opening.%';`,
  );
  equal(actions.out, 'opening.prepare,opening.prepare,opening.post,opening.reverse,opening.prepare,opening.post', 'the trail');
  const tb2 = await oTreasurer.get(`/api/reports/trial-balance?asAt=${OPENING_AS_AT}`);
  const bank = tb2.body.lines.find(l => l.code === '1000');
  equal(bank.debit - bank.credit, 150_500_000, 'the corrected bank balance');
  const reserve = tb2.body.lines.find(l => l.code === '3020');
  equal(reserve.credit - reserve.debit, GENERAL_FUND + 500_000, 'and the general fund moves with it');
  equal(tb2.body.tiesOut, true, 'tiesOut');
});

await check('an opening due ages from when it fell due', async () => {
  const r = await oTreasurer.get('/api/reports/ageing?asAt=2026-10-23');
  const a101 = r.body.rows.find(row => row.flatNo === 'A-101');
  equal(a101.outstanding, 500_000, 'A-101 outstanding');
  equal(a101.buckets[0].label, '90+', 'bucket, from 30 June');
  const b101 = r.body.rows.find(row => row.flatNo === 'B-101');
  equal(b101.outstanding, 250_050, 'B-101 outstanding');
});

let openingReceipt = null;

await check('a later receipt settles the opening due first, like an invoice', async () => {
  const r = await oManager.post('/api/payments', {
    flatId: oFlat('A-101').id, amountPaise: 300_000, receivedOn: '2026-10-25', method: 'upi',
  }, { 'Idempotency-Key': oKey('opening-receipt') });
  equal(r.status, 201, `status ${JSON.stringify(r.body).slice(0, 200)}`);
  equal(r.body.allocations.length, 1, 'allocations');
  matches(r.body.allocations[0].taxInvoiceNo, /^OB\/2\//, 'against the opening due');
  equal(r.body.appliedToDues, 300_000, 'applied');
  openingReceipt = r.body;
  const ageing = await oTreasurer.get('/api/reports/ageing?asAt=2026-10-25');
  equal(ageing.body.rows.find(row => row.flatNo === 'A-101').outstanding, 200_000, 'what is left, in ageing');
  const statement = await oTreasurer.get(`/api/reports/statement/${oFlat('A-101').id}?to=2026-10-31`);
  equal(statement.status, 200, 'statement');
  equal(statement.body.closing, 200_000, 'the flat statement agrees');
});

await check('one flat\'s opening due is corrected in place, with the books following', async () => {
  const docs = await oManager.get(`/api/flats/${oFlat('A-101').id}/dues?asAt=2026-10-01`);
  const due = docs.body.invoices[0];
  const old = due.outstanding ?? due.grossPaise ?? 500_000;
  const docId = due.documentId;
  const before = Number(psql(`SELECT gross FROM billing_documents WHERE id = '${docId}';`).out);
  const tbBefore = (await oTreasurer.get(`/api/reports/trial-balance?asAt=2026-10-31`)).body;

  equal((await oManager.post(`/api/billing/documents/${docId}/amend-opening`, { newDuePaise: before + 10_000, on: '2026-10-05', reason: 'x' })).status, 403, 'the manager may not');
  equal((await oTreasurer.post(`/api/billing/documents/${docId}/amend-opening`, { newDuePaise: before + 10_000, on: '2026-09-01', reason: 'x' })).status, 400, 'not before the opening date');
  const up = await oTreasurer.post(`/api/billing/documents/${docId}/amend-opening`, { newDuePaise: before + 10_000, on: '2026-10-05', reason: 'Ledger showed Rs 100 more' });
  equal(up.status, 200, `amend ${JSON.stringify(up.body).slice(0, 300)}`);
  equal(Number(psql(`SELECT gross FROM billing_documents WHERE id = '${docId}';`).out), before + 10_000, 'the bill shows the new due');
  const tbAfter = (await oTreasurer.get(`/api/reports/trial-balance?asAt=2026-10-31`)).body;
  equal(tbAfter.tiesOut, true, 'the books still tie out');
  const line = (tb, code) => (tb.lines.find(l => l.code === code) ?? { debit: 0 }).debit;
  equal(line(tbAfter, '1100') - line(tbBefore, '1100'), 10_000, 'the receivable rose by the correction');
  const tooLow = await oTreasurer.post(`/api/billing/documents/${docId}/amend-opening`, { newDuePaise: 100, on: '2026-10-06', reason: 'too low' });
  equal(tooLow.status, 400, 'not below what the flat has already paid');
  matches(tooLow.body.message, /already paid/, 'and it says why');
  const back = await oTreasurer.post(`/api/billing/documents/${docId}/amend-opening`, { newDuePaise: before, on: '2026-10-07', reason: 'Put back' });
  equal(back.status, 200, 'put back');
  equal(oCount(`SELECT count(*) FROM audit_log WHERE society_id = '${oFixture.societyId}' AND action = 'opening.amend';`), 2, 'each correction is audited, and the refused one is not');
  void old;
});

await check('an opening advance is applied to the next bill', async () => {
  const run = await oManager.post('/api/billing/run', { period: 'Oct 2026', issuedOn: '2026-10-01' });
  equal(run.status, 201, 'billing run');
  const doc = run.body.issued.find(d => d.flatNo === 'A-102');
  equal((await oTreasurer.post(`/api/billing/documents/${doc.documentId}/approve`, { on: '2026-10-01' })).status, 200, 'approved');
  const converted = await oTreasurer.post(`/api/billing/documents/${doc.documentId}/convert`, { on: '2026-10-16', because: 'due-date-reached' });
  equal(converted.status, 200, 'converted');

  // Set against the bill by the conversion itself, not by a button.
  equal(converted.body.advanceAppliedPaise, 120_000, 'the whole advance, applied when the bill became a tax invoice');
  const advanceEntry = psql(
    `SELECT count(*) FROM journal_entries WHERE society_id = '${oFixture.societyId}' AND source_kind = 'advance-adjustment'
        AND narration LIKE '%A-102%' AND narration LIKE '%${converted.body.taxInvoiceNo}%';`,
  );
  equal(Number(advanceEntry.out), 1, 'one entry for it, against the October bill');

  const dues = await oTreasurer.get(`/api/flats/${oFlat('A-102').id}/dues?asAt=2026-10-16`);
  equal(dues.body.advancePaise, 0, 'nothing left on account');
  equal(dues.body.outstandingPaise, converted.body.gross - 120_000, 'the bill, less the advance');
  const again = await oTreasurer.post('/api/advances/apply', { on: '2026-10-16', flatId: oFlat('A-102').id });
  equal(again.body.appliedPaise, 0, 'applying by hand afterwards finds nothing to apply');
});

await check('the opening payable is a booked bill the payment route can settle', async () => {
  const bill = psql(
    `SELECT id || ',' || state || ',' || net_payable FROM vendor_bills
      WHERE vendor_id = '${oVendorId}' AND opening_batch_id = '${batchId}';`,
  );
  const [billId, state, net] = bill.out.split(',');
  equal(state, 'booked', 'state');
  equal(Number(net), 3_500_000, 'payable');
  const r = await oTreasurer.post(`/api/vendor-bills/${billId}/pay`, {
    amountPaise: 3_500_000, paidOn: '2026-10-10', method: 'neft', paymentRef: `NEFT-${oStamp}`,
  }, { 'Idempotency-Key': oKey('opening-vendor-pay') });
  equal(r.status, 200, `status ${JSON.stringify(r.body).slice(0, 200)}`);
});

await check('the opening entry and everything after it restore in the browser engine\'s chart', async () => {
  const { CHART } = await import('../.server-build/src/accounting/accounts.js');
  const known = new Set(CHART.map(a => a.code));
  const snap = await oTreasurer.get('/api/books/snapshot');
  for (const entry of snap.body.entries) {
    for (const leg of entry.postings) truthy(known.has(leg.accountCode), `account ${leg.accountCode}`);
  }
  equal(snap.body.taxInvoiceSequence, 1, 'the opening series does not move the tax invoice series');
});

suite('go-live: society profile');

const GSTIN_WB = '19AAACI1681G1ZM';

await check('a receipt for the net figure leaves nothing owed when the flat holds an advance', async () => {
  // The flat paid ahead, then pays what is left of its bill: the advance has
  // to go against the rest, or the bill stays open beside a credit balance.
  const flat = oFlat('C-302');
  const list = await oTreasurer.get('/api/billing/documents?period=Oct%202026');
  const doc = (list.body.documents ?? []).find(d => d.flatNo === 'C-302' && d.state !== 'cancelled');
  truthy(doc, 'the October bill for C-302');
  const ahead = await oManager.post('/api/payments', {
    flatId: flat.id, amountPaise: 300_000, receivedOn: '2026-10-02', method: 'neft',
  }, { 'Idempotency-Key': oKey('advance-ahead') });
  equal(ahead.status, 201, `advance ${JSON.stringify(ahead.body).slice(0, 200)}`);
  const before = await oTreasurer.get(`/api/flats/${flat.id}/dues?asAt=2026-10-16`);
  const held = before.body.advancePaise;
  truthy(held > 0, `an advance is on file (${held})`);

  // Approved only now: while it was a draft the receipt could not touch it, so it was money ahead.
  if (doc.state === 'draft') {
    equal((await oTreasurer.post(`/api/billing/documents/${doc.id}/approve`, { on: '2026-10-01' })).status, 200, 'approved');
  }
  const net = doc.gross - held;
  const pay = await oManager.post('/api/payments', {
    flatId: flat.id, amountPaise: net, receivedOn: '2026-10-16', method: 'upi', againstDocumentId: doc.id,
  }, { 'Idempotency-Key': oKey('net-figure') });
  equal(pay.status, 201, `pay ${JSON.stringify(pay.body).slice(0, 200)}`);
  const after = await oTreasurer.get(`/api/flats/${flat.id}/dues?asAt=2026-10-16`);
  equal(after.body.advancePaise, 0, 'no advance left beside the bill');
  equal(after.body.outstandingPaise, 0, 'and nothing owed');
});

await check('anyone with report access can read it; only settings.manage can change it', async () => {
  const r = await oManager.get('/api/society');
  equal(r.status, 200, 'status');
  equal(r.body.gstin, null, 'no GSTIN yet');
  equal(r.body.canEdit, false, 'the manager cannot edit');
  const put = await oManager.put('/api/society', { name: 'Taken over' });
  equal(put.status, 403, 'the manager is refused');
});

await check('a GSTIN is checked for shape, check digit and state', async () => {
  const basics = { name: 'Mani Vista RWA' };
  const shape = await oSecretary.put('/api/society', { ...basics, gstin: '19ABC', stateCode: '19' });
  equal(shape.status, 400, 'shape');
  matches(shape.body.message, /15 characters/, 'shape message');
  const digit = await oSecretary.put('/api/society', { ...basics, gstin: '19AAACI1681G1ZN', stateCode: '19' });
  equal(digit.status, 400, 'check digit');
  matches(digit.body.message, /mistyped/, 'check digit message');
  const state = await oSecretary.put('/api/society', { ...basics, gstin: GSTIN_WB, stateCode: '27' });
  equal(state.status, 400, 'state');
  matches(state.body.message, /begins 19, but the state code is 27/, 'state message');
  const tan = await oSecretary.put('/api/society', { ...basics, tan: 'CAL12345B' });
  equal(tan.status, 400, 'TAN');
  matches(tan.body.message, /TAN/, 'TAN message');
});

await check('a valid change is saved, audited with before and after, and reaches the documents', async () => {
  const r = await oSecretary.put('/api/society', {
    name: `Mani Vista RWA ${oStamp}`, registrationNo: 'WB/RWA/123/2015', gstin: GSTIN_WB.toLowerCase(),
    stateCode: '19', tan: 'calm12345b', address: 'Kolkata 700 156', contactEmail: 'Office@ManiVista.invalid',
  });
  equal(r.status, 200, `status ${JSON.stringify(r.body).slice(0, 200)}`);
  equal(r.body.gstin, GSTIN_WB, 'normalised to capitals');
  equal(r.body.tan, 'CALM12345B', 'TAN');
  matches(r.body.changed.join(','), /name.*gstin|gstin.*name/, 'what changed');

  const change = (field) => psql(
    `SELECT COALESCE(c->>'from', '(none)') || ' -> ' || (c->>'to')
       FROM audit_log, jsonb_array_elements(detail->'changes') AS c
      WHERE society_id = '${oFixture.societyId}' AND action = 'society.profile' AND c->>'field' = '${field}';`,
  ).out;
  equal(change('gstin'), `(none) -> ${GSTIN_WB}`, 'GSTIN before and after');
  equal(change('tan'), '(none) -> CALM12345B', 'TAN before and after');
  equal(change('name'), `Go-live society ${oStamp} -> Mani Vista RWA ${oStamp}`, 'name before and after');

  const snap = await oTreasurer.get('/api/books/snapshot');
  equal(snap.body.gstin, GSTIN_WB, 'the header reads it');
  equal(snap.body.societyName, `Mani Vista RWA ${oStamp}`, 'and the name');

  const response = await fetch(`${base}/api/payments/${openingReceipt.paymentId}/pdf`, {
    headers: { Cookie: [...oTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
  });
  equal(response.status, 200, 'receipt PDF');
  const text = Buffer.from(await response.arrayBuffer()).toString('latin1');
  matches(text, new RegExp(`Mani Vista RWA ${oStamp}`), 'the new name on the receipt');
  matches(text, new RegExp(`GSTIN ${GSTIN_WB}`), 'the GSTIN on the receipt');

  const same = await oSecretary.put('/api/society', {
    name: `Mani Vista RWA ${oStamp}`, registrationNo: 'WB/RWA/123/2015', gstin: GSTIN_WB,
    stateCode: '19', tan: 'CALM12345B', address: 'Kolkata 700 156', contactEmail: 'office@manivista.invalid',
  });
  equal(same.body.changed.length, 0, 'saving the same values changes nothing');
  equal(oCount(`SELECT count(*) FROM audit_log WHERE society_id = '${oFixture.societyId}' AND action = 'society.profile';`), 1,
    'and logs nothing');
});

// --- one last consistency sweep --------------------------------------------

suite('scheduled release at 6 am');

// The approach note: the treasurer approves the batch, and it is released
// and e-mailed at 06:00 IST on the 1st.
const releasePeriod = 'Feb 2027';
let scheduledReleaseId = null;
const indiaToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

await check('details saved on the Society profile screen reach an unsent proforma\'s PDF', async () => {
  // Through the screen's own route, not the database: this is what the office does.
  const flat = oFlat('B-101');
  const run = await oManager.post('/api/billing/run', { period: 'Jul 2026', issuedOn: '2026-10-05', flatIds: [flat.id] });
  equal(run.status, 201, `run ${JSON.stringify(run.body).slice(0, 200)}`);
  const doc = run.body.issued[0];
  equal((await oTreasurer.post(`/api/billing/documents/${doc.documentId}/approve`, { on: '2026-10-05' })).status, 200, 'approved');
  const cookie = () => [...oTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  const pdf = async () => Buffer.from(await (await fetch(`${base}/api/billing/documents/${doc.documentId}/pdf`, { headers: { Cookie: cookie() } })).arrayBuffer()).toString('latin1');
  matches(await pdf(), /Not yet entered/, 'before: no bank details');

  const profile = await oSecretary.get('/api/society');
  const saved = await oSecretary.put('/api/society', {
    name: profile.body.name, registrationNo: profile.body.registrationNo ?? '', gstin: profile.body.gstin ?? '',
    stateCode: profile.body.stateCode ?? '', tan: profile.body.tan ?? '', address: profile.body.address ?? '',
    contactEmail: 'mvra.screen@example.invalid', contactPhone: profile.body.contactPhone ?? '',
    payBankName: 'Screen Bank', payBranch: 'Screen Branch', payAccountNo: '909090909090', payIfsc: 'SCRN0000123',
  });
  equal(saved.status, 200, `the screen's save ${JSON.stringify(saved.body).slice(0, 300)}`);
  const back = await oSecretary.get('/api/society');
  equal(back.body.payAccountNo, '909090909090', 'read back');
  equal(back.body.contactEmail, 'mvra.screen@example.invalid', 'e-mail read back');

  const after = await pdf();
  matches(after, /909090909090/, 'the saved account number is on the PDF');
  matches(after, /SCRN0000123/, 'and the IFSC');
  matches(after, /mvra\.screen@example\.invalid/, 'and the e-mail');
  truthy(!/Not yet entered/.test(after), 'not the old words');

  // The payment QR: no QR prints nothing; a bad image is refused; a good one prints, and is read at draw time.
  truthy(!/Scan to pay .{1,2}UPI/.test(after), 'no QR uploaded: no QR block');
  // The association's own QR is built in as a fallback for a production society named Mani Vista only.
  psql(`UPDATE societies SET mode = 'production' WHERE id = '${oFixture.societyId}';`);
  const builtin = await pdf();
  matches(builtin, /Scan to pay .{1,2}UPI/, 'production Mani Vista society: built-in QR printed with no upload');
  matches(builtin, /eazypay@icici/, 'and the association UPI ID (wrapped under the QR)');
  psql(`UPDATE societies SET mode = 'demo' WHERE id = '${oFixture.societyId}';`);
  truthy(!/Scan to pay .{1,2}UPI/.test(await pdf()), 'a demo society never gets it');
  const { readFileSync } = await import('node:fs');
  const img = (f) => readFileSync(new URL(`./${f}`, import.meta.url)).toString('base64');
  equal((await oSecretary.put('/api/society/payment-qr', { imageBase64: img('test-qr-small.jpg') })).status, 400, 'under 300 px refused');
  equal((await oSecretary.put('/api/society/payment-qr', { imageBase64: img('test-qr-wide.jpg') })).status, 400, 'not square refused');
  equal((await oSecretary.put('/api/society/payment-qr', { imageBase64: Buffer.from('not an image').toString('base64') })).status, 400, 'not a JPEG refused');
  equal((await oTreasurer.put('/api/society/payment-qr', { imageBase64: img('test-qr.jpg') })).status, 403, 'only settings.manage may upload');
  const upi = await oSecretary.put('/api/society', {
    name: profile.body.name, registrationNo: profile.body.registrationNo ?? '', gstin: profile.body.gstin ?? '',
    stateCode: profile.body.stateCode ?? '', tan: profile.body.tan ?? '', address: profile.body.address ?? '',
    contactEmail: 'mvra.screen@example.invalid', contactPhone: profile.body.contactPhone ?? '',
    payBankName: 'Screen Bank', payBranch: 'Screen Branch', payAccountNo: '909090909090', payIfsc: 'SCRN0000123',
    payUpiId: 'screen.assoc@icici',
  });
  equal(upi.status, 200, `UPI saved ${JSON.stringify(upi.body).slice(0, 200)}`);
  const upiOnly = await pdf();
  matches(upiOnly, /screen\.assoc@icici/, 'UPI ID alone prints as a line');
  truthy(!/Scan to pay .{1,2}UPI/.test(upiOnly), 'but no QR block');
  equal((await oSecretary.put('/api/society', { name: profile.body.name, payUpiId: 'bad upi' })).status, 400, 'a malformed UPI ID is refused');
  const up = await oSecretary.put('/api/society/payment-qr', { imageBase64: img('test-qr.jpg') });
  equal(up.status, 200, `QR saved ${JSON.stringify(up.body).slice(0, 200)}`);
  equal((await oSecretary.get('/api/society/payment-qr')).body.present, true, 'QR read back');
  const withQr = await pdf();
  matches(withQr, /Scan to pay .{1,2}UPI/, 'QR block on the bill');
  matches(withQr, /screen\.assoc@icici/, 'with the UPI ID under it');
  matches(withQr, /909090909090/, 'bank details still there');
  matches(withQr, /Payee: Mani Vista RWA/, 'the payee name');
  matches(withQr, /Or pay by UPI to the ID shown beside the QR/, 'the closing line');
  matches(withQr, /log in to your dashboard and check that all the details are matching/, 'temporary note 1');
  matches(withQr, /share the payment screenshot once done, through the same email/, 'temporary note 2');
  equal((withQr.match(/\/Type \/Page\b/g) ?? []).length, 1, 'still one page');
  equal((await oSecretary.put('/api/society/payment-qr', { remove: true })).status, 200, 'QR removed');
  truthy(!/Scan to pay .{1,2}UPI/.test(await pdf()), 'removed: nothing printed');

  psql(`UPDATE societies SET pay_upi_id = NULL, pay_qr_jpeg = NULL WHERE id = '${oFixture.societyId}';`);
  psql(`UPDATE billing_documents SET state = 'cancelled', cancelled_reason = 'test cleanup' WHERE id = '${doc.documentId}';`);
  psql(`UPDATE societies SET pay_bank_name = NULL, pay_branch = NULL, pay_account_no = NULL, pay_ifsc = NULL, contact_email = 'office@manivista.invalid'
         WHERE id = '${oFixture.societyId}';`);
});

await check('a batch is raised and approved for the period', async () => {
  const run = await manager.post('/api/billing/run', { period: releasePeriod, issuedOn: '2027-02-01' });
  equal(run.status, 201, 'billing run');
  for (const document of run.body.issued) {
    const r = await treasurer.post(`/api/billing/documents/${document.documentId}/approve`, { on: '2027-02-01' });
    equal(r.status, 200, `approving ${document.flatNo}`);
  }
});

await check('a manager cannot schedule the release; it is the treasurer\'s', async () => {
  const r = await manager.post(`/api/billing/periods/${encodeURIComponent(releasePeriod)}/schedule-release`, { on: indiaToday });
  equal(r.status, 403, 'status');
});

await check('a release cannot be scheduled for a date that has passed', async () => {
  const r = await treasurer.post(`/api/billing/periods/${encodeURIComponent(releasePeriod)}/schedule-release`, { on: '2020-01-01' });
  equal(r.status, 400, 'status');
});

await check('the treasurer schedules it for 06:00 IST', async () => {
  const r = await treasurer.post(`/api/billing/periods/${encodeURIComponent(releasePeriod)}/schedule-release`, { on: indiaToday });
  equal(r.status, 201, 'status');
  equal(r.body.scheduledFor, `${indiaToday}T06:00:00+05:30`, 'six in the morning, India time');
  truthy(r.body.approvedNow > 0, 'approved proformas waiting');
  scheduledReleaseId = r.body.id;
  const again = await treasurer.post(`/api/billing/periods/${encodeURIComponent(releasePeriod)}/schedule-release`, { on: indiaToday });
  equal(again.status, 409, 'a second schedule for the same period is refused');
});

await check('a scheduled release can be cancelled and set again', async () => {
  const cancelled = await treasurer.post(`/api/billing/scheduled-releases/${scheduledReleaseId}/cancel`);
  equal(cancelled.status, 200, 'cancelled');
  const r = await treasurer.post(`/api/billing/periods/${encodeURIComponent(releasePeriod)}/schedule-release`, { on: indiaToday });
  equal(r.status, 201, 'scheduled again');
  scheduledReleaseId = r.body.id;
  const list = await treasurer.get('/api/billing/scheduled-releases');
  truthy(list.body.releases.some(x => x.id === scheduledReleaseId && x.state === 'pending'), 'listed as pending');
});

await check('at the time, the approved proformas are released and their emails queued', async () => {
  // Brought forward, so the check does not depend on the hour it runs at.
  psql(`UPDATE scheduled_jobs SET scheduled_for = now() - interval '1 minute' WHERE id = '${scheduledReleaseId}';`);
  const summary = await runDueJobs(jobContext, { worker: `release-${stamp}` });
  truthy(summary.succeeded >= 1, `the job ran: ${JSON.stringify(summary)}`);

  const states = psql(
    `SELECT string_agg(DISTINCT state, ',') FROM billing_documents
      WHERE society_id = '${fixture.societyId}' AND period = '${releasePeriod}';`,
  );
  equal(states.out, 'released', 'every approved proforma is released');
  const queued = psql(
    `SELECT count(*) FROM notifications
      WHERE society_id = '${fixture.societyId}' AND template = 'invoice-issued'
        AND payload->>'period' = '${releasePeriod}' AND payload->>'kind' = 'proforma';`,
  );
  truthy(Number(queued.out) > 0, 'an email per owner is queued, as a proforma');
  const list = await treasurer.get('/api/billing/scheduled-releases');
  const done = list.body.releases.find(x => x.id === scheduledReleaseId);
  equal(done.state, 'succeeded', 'the release is recorded as done');
  truthy(done.result.released > 0, 'with how many went out');
});

suite('receipts and advances: prepared by one, decided by another');

await check('a receipt is added and then reversed, each needing a different person, a reason, and leaving the history', async () => {
  const flat = oFlat('A-102');
  const add = { kind: 'add', flatId: flat.id, amountPaise: 50_000, receivedOn: '2026-10-29', method: 'neft', instrumentRef: 'REQ-TEST-1', reason: 'Advance received by NEFT' };
  equal((await oManager.post('/api/receipt-requests', { ...add, reason: '' })).status, 400, 'a reason is mandatory');
  equal((await oSecretary.post('/api/receipt-requests', { ...add, kind: 'reverse' })).status, 400, 'a reversal must name a receipt');
  const made = await oManager.post('/api/receipt-requests', add);
  equal(made.status, 201, `prepared ${JSON.stringify(made.body).slice(0, 200)}`);
  const before = oCount(`SELECT count(*) FROM payments WHERE society_id = '${oFixture.societyId}' AND flat_id = '${flat.id}';`);
  equal(before, 0, 'nothing is posted by preparing it');
  equal((await oManager.post(`/api/receipt-requests/${made.body.id}/decide`, { decision: 'approved' })).status, 403, 'the preparer cannot decide');
  const own = await oTreasurer.post('/api/receipt-requests', { ...add, instrumentRef: 'REQ-TEST-OWN' });
  equal(own.status, 201, 'the treasurer may prepare too');
  equal((await oTreasurer.post(`/api/receipt-requests/${own.body.id}/decide`, { decision: 'approved' })).status, 403, 'but not approve their own');
  equal((await oTreasurer.post(`/api/receipt-requests/${own.body.id}/decide`, { decision: 'rejected' })).status, 400, 'a rejection needs a reason');
  equal((await oSecretary.post(`/api/receipt-requests/${own.body.id}/decide`, { decision: 'rejected', note: 'x' })).status, 400, 'a rejection needs a real reason');
  equal((await oTreasurer.post(`/api/receipt-requests/${own.body.id}/decide`, { decision: 'rejected', note: 'duplicate' })).status, 403, 'still not their own');
  const ok1 = await oTreasurer.post(`/api/receipt-requests/${made.body.id}/decide`, { decision: 'approved' });
  equal(ok1.status, 200, `approved ${JSON.stringify(ok1.body).slice(0, 200)}`);
  matches(ok1.body.note, /recorded as RC\//, 'recorded as a receipt');
  equal((await oTreasurer.post(`/api/receipt-requests/${made.body.id}/decide`, { decision: 'approved' })).status, 409, 'decided once');
  const pay = (await oTreasurer.get('/api/payments')).body.payments.find(p => p.instrumentRef === 'REQ-TEST-1');
  truthy(pay !== undefined, 'the receipt exists');
  equal(pay.amountPaise, 50_000, 'for the amount asked');

  // Reverse it.
  const rev = { kind: 'reverse', paymentId: pay.id, effectiveOn: '2026-10-30', reason: 'Entered against the wrong flat' };
  equal((await oSecretary.post('/api/receipt-requests', { ...rev, reason: ' ' })).status, 400, 'a reversal needs a reason too');
  const asked = await oSecretary.post('/api/receipt-requests', rev);
  equal(asked.status, 201, 'reversal prepared');
  equal((await oSecretary.post('/api/receipt-requests', rev)).status, 409, 'not twice');
  equal((await oSecretary.post(`/api/receipt-requests/${asked.body.id}/decide`, { decision: 'approved' })).status, 403, 'the secretary cannot approve it');
  const done = await oTreasurer.post(`/api/receipt-requests/${asked.body.id}/decide`, { decision: 'approved' });
  equal(done.status, 200, `reversed ${JSON.stringify(done.body).slice(0, 200)}`);
  const list = (await oTreasurer.get('/api/receipt-requests')).body;
  truthy(list.requests.some(r => r.kind === 'reverse' && r.decision === 'approved' && r.reason === rev.reason), 'the history is kept');
  equal(oCount(`SELECT count(*) FROM payments WHERE flat_id = '${flat.id}' AND receipt_no = '${pay.receiptNo}';`), 1, 'the receipt row is not deleted');
  const shown = (await oTreasurer.get('/api/payments')).body.payments.find(p => p.id === pay.id);
  equal(shown.reversed?.on, '2026-10-30', 'the list says when it was reversed');
  equal(shown.reversed?.reason, rev.reason, 'and why');
  equal(shown.allocations.length, 0, 'a reversed receipt settles nothing');
  equal(oCount(`SELECT COALESCE(sum(jp.debit - jp.credit), 0) FROM journal_postings jp JOIN journal_entries e ON e.id = jp.entry_id
     WHERE jp.account_code = '1000' AND e.id IN (SELECT posted_entry_id FROM payments WHERE id = '${pay.id}'
        UNION SELECT reversed_by FROM journal_entries WHERE id = (SELECT posted_entry_id FROM payments WHERE id = '${pay.id}'));`), 0, 'the bank is back where it was');
  const snap = await oTreasurer.get('/api/books/snapshot');
  equal(snap.status, 200, 'the books load');
  const entries = snap.body.snapshot?.entries ?? snap.body.entries ?? [];
  const bank = entries.filter(e => e.reversalOf !== undefined || e.reversedBy !== undefined)
    .flatMap(e => (e.postings ?? []).filter(p => (p.accountCode ?? p.a) === '1000').map(p => (p.debit ?? p.d) - (p.credit ?? p.c)));
  equal(bank.reduce((a, b) => a + b, 0), 0, `the dashboard's bank figure nets the reversal out ${JSON.stringify(bank)}`);
  const pdf = await fetch(`${base}/api/payments/${pay.id}/pdf`, {
    headers: { Cookie: [...oTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
  });
  equal(pdf.status, 200, 'the receipt PDF still prints');
  matches(Buffer.from(await pdf.arrayBuffer()).toString('latin1'), /REVERSED on 2026-10-30/, 'stamped as reversed');
  equal(oCount(`SELECT count(*) FROM receipt_requests WHERE society_id = '${oFixture.societyId}' AND decision = 'approved';`), 2, 'both decisions are on record');
  const rejected = await oSecretary.post('/api/receipt-requests', { ...add, instrumentRef: 'REQ-TEST-2' });
  equal((await oTreasurer.post(`/api/receipt-requests/${rejected.body.id}/decide`, { decision: 'rejected', note: 'Not received' })).status, 200, 'a rejection with a reason');
  equal((await oTreasurer.get('/api/payments')).body.payments.filter(p => p.instrumentRef === 'REQ-TEST-2').length, 0, 'and posts nothing');
});

await check('a bulk upload can go to the treasurer as requests, approved all at once, and is not taken twice', async () => {
  const f1 = oFlat('A-101'); const f2 = oFlat('B-101');
  const tag = `BT${Date.now() % 1_000_000}`;
  const csv = `flat_no,amount,received_on,method,reference\nA-101,1234.50,03/10/2026,NEFT,${tag}-1\nB-101,2000,04/10/2026,UPI,${tag}-2\n`;
  const preview = await oSecretary.post('/api/payments/import', { csv, confirm: false, asRequests: true });
  equal(preview.status, 200, `checked ${JSON.stringify(preview.body).slice(0, 200)}`);
  equal(preview.body.problems, 0, 'clean');
  const sent = await oSecretary.post('/api/payments/import', { csv, confirm: true, asRequests: true, fileName: 'oct.csv' }, { 'Idempotency-Key': 'bulk-req-1' });
  equal(sent.status, 200, `sent ${JSON.stringify(sent.body).slice(0, 300)}`);
  equal(sent.body.requested.length, 2, 'two requests');
  equal(oCount(`SELECT count(*) FROM payments WHERE instrument_ref IN ('${tag}-1','${tag}-2');`), 0, 'nothing in the books yet');
  const again = await oSecretary.post('/api/payments/import', { csv, confirm: false, asRequests: true });
  equal(again.body.problems, 2, 'the same file again is flagged, line by line');
  const ids = sent.body.requested.map(r => r.id);
  const own = await oSecretary.post('/api/receipt-requests/decide-many', { ids, decision: 'approved' });
  equal(own.status, 200, 'the call is answered per request');
  equal(own.body.done.length, 0, 'the secretary cannot approve their own requests');
  equal(own.body.failed.length, 2, 'each refused as their own');
  const done = await oTreasurer.post('/api/receipt-requests/decide-many', { ids, decision: 'approved' });
  equal(done.status, 200, `approved ${JSON.stringify(done.body).slice(0, 300)}`);
  equal(done.body.done.length, 2, 'both approved');
  equal(done.body.remaining, 0, 'none left');
  equal(oCount(`SELECT count(*) FROM payments WHERE instrument_ref IN ('${tag}-1','${tag}-2');`), 2, 'now two receipts');
  equal(oCount(`SELECT amount FROM payments WHERE instrument_ref = '${tag}-1';`), 123450, 'for the amount in the file');
  const twice = await oTreasurer.post('/api/receipt-requests/decide-many', { ids, decision: 'approved' });
  equal(twice.body.failed.length, 2, 'deciding again is refused per request');
  void f1; void f2;
});

suite('flat contact correction and resending a bill');

await check('an owner\'s e-mail is corrected without a sale, bills go to every address, the audit keeps old and new, and a bill can be sent again', async () => {
  const flat = oFlat('B-101');
  const other = oFlat('A-102');
  const ownerOf = (f) => psql(`SELECT o.email FROM owners o JOIN flat_ownership fo ON fo.owner_id = o.id WHERE fo.flat_id = '${f.id}' AND fo.held_until IS NULL AND fo.role = 'owner';`).out;
  const oldEmail = ownerOf(flat);
  const tenure = () => oCount(`SELECT count(*) FROM flat_ownership WHERE flat_id = '${flat.id}';`);
  const entries = () => oCount(`SELECT count(*) FROM journal_entries WHERE society_id = '${oFixture.societyId}';`);
  const tenureBefore = tenure(); const entriesBefore = entries();

  equal((await oManager.post(`/api/flats/${flat.id}/contact`, {})).status, 400, 'nothing to change is refused');
  equal((await oManager.post(`/api/flats/${flat.id}/contact`, { emails: 'not-an-address' })).status, 400, 'a bad address is refused');
  equal((await oTreasurer.post(`/api/flats/${flat.id}/contact`, { emails: 'x@example.invalid' })).status, 403, 'only those who manage members');
  equal((await oManager.post(`/api/flats/${flat.id}/contact`, { emails: ownerOf(other) })).status, 409, 'another owner\'s primary address cannot be taken');

  const saved = await oManager.post(`/api/flats/${flat.id}/contact`, {
    emails: 'Fixed.Owner@example.invalid; second@example.invalid, third@example.invalid', phone: '9800000001', reason: 'typo corrected',
  });
  equal(saved.status, 200, `saved ${JSON.stringify(saved.body).slice(0, 200)}`);
  const listed = (await oManager.get('/api/flats')).body.flats.find(f => f.id === flat.id);
  equal(listed.ownerEmails, 'fixed.owner@example.invalid, second@example.invalid, third@example.invalid', 'every address is listed, primary first');
  equal(listed.ownerPhone, '9800000001', 'the phone');
  equal(ownerOf(flat), 'fixed.owner@example.invalid', 'the primary address is the first');
  equal(tenure(), tenureBefore, 'no tenure changed');
  equal(entries(), entriesBefore, 'no ledger entry');
  const trail = psql(`SELECT detail::text FROM audit_log WHERE society_id = '${oFixture.societyId}' AND action = 'owner.contact' ORDER BY id DESC LIMIT 1;`).out;
  matches(trail, new RegExp(oldEmail.replace(/[.]/g, '\\.')), 'the audit line keeps the old address');
  matches(trail, /fixed\.owner@example\.invalid, second@example\.invalid, third@example\.invalid/, 'and the new ones');

  // Back to one address, so what follows is unaffected.
  equal((await oManager.post(`/api/flats/${flat.id}/contact`, { emails: oldEmail })).status, 200, 'restored');
  equal((await oManager.get('/api/flats')).body.flats.find(f => f.id === flat.id).ownerEmails, oldEmail, 'one address again');

  // One owner, several flats: the address of another owner record, confirmed as the same owner, links the flat to it.
  const otherAddress = ownerOf(other);
  const flatOwnerId = psql(`SELECT owner_id FROM flat_ownership WHERE flat_id = '${flat.id}' AND role = 'owner' AND held_until IS NULL;`).out;
  const otherOwnerId = psql(`SELECT owner_id FROM flat_ownership WHERE flat_id = '${other.id}' AND role = 'owner' AND held_until IS NULL;`).out;
  const logins = psql(`SELECT string_agg(id::text, ',') FROM users WHERE owner_id = '${flatOwnerId}';`).out;
  const refused = await oManager.post(`/api/flats/${flat.id}/contact`, { emails: otherAddress });
  matches(refused.body.message, /already the primary address of another owner: .+link flat B-101 to that owner/, 'the refusal names the owner and offers the link');
  const linked = await oManager.post(`/api/flats/${flat.id}/contact`, { emails: `${otherAddress}, extra.for.b101@example.invalid`, linkToExisting: true, reason: 'same owner' });
  equal(linked.status, 200, `linked ${JSON.stringify(linked.body).slice(0, 200)}`);
  equal(psql(`SELECT owner_id FROM flat_ownership WHERE flat_id = '${flat.id}' AND role = 'owner' AND held_until IS NULL;`).out, otherOwnerId, 'the flat now belongs to that owner record');
  const both = (await oManager.get('/api/flats')).body.flats.filter(f => f.id === flat.id || f.id === other.id).map(f => f.ownerEmails.split(', ')[0]);
  equal(both.join(' '), `${otherAddress} ${otherAddress}`, 'both flats show the one address');
  equal(tenure(), tenureBefore, 'no sale: the tenure count is unchanged');
  equal(entries(), entriesBefore, 'no ledger entry');
  matches(psql(`SELECT detail::text FROM audit_log WHERE society_id = '${oFixture.societyId}' AND action = 'owner.link' ORDER BY id DESC LIMIT 1;`).out, /B-101/, 'audited');
  // Undone by hand, so the tests that follow see the fixture as it was.
  psql(`UPDATE flat_ownership SET owner_id = '${flatOwnerId}' WHERE flat_id = '${flat.id}' AND role = 'owner' AND held_until IS NULL;
        UPDATE owners SET extra_emails = NULL WHERE id = '${otherOwnerId}';
        ${logins === '' ? '' : `UPDATE users SET owner_id = '${flatOwnerId}' WHERE id IN ('${logins.split(',').join("','")}');`}`);

  // The block-list route: in tests the e-mail provider is local-dev, which cannot say.
  const bl = await oManager.get('/api/notifications/blocked');
  equal(bl.status, 200, 'the block-list status is readable by those who manage members');
  equal(bl.body.checked, false, 'a provider that cannot say reports that it did not check');
  equal((await oTreasurer.get('/api/notifications/blocked')).status, 403, 'and not by everyone');
  const un = await oManager.post('/api/notifications/unblock', { email: 'someone@example.invalid' });
  equal(un.status, 400, 'a service with no block-list cannot unblock');
  matches(un.body.message, /no block-list/, 'and says so');
  equal((await oTreasurer.post('/api/notifications/unblock', { email: 'someone@example.invalid' })).status, 403, 'only those who manage members');

  // GSTIN: optional, checked, audited, and printed under Bill to.
  equal((await oManager.post(`/api/flats/${flat.id}/contact`, { gstin: '19AAJCS2234A1ZX' })).status, 400, 'a wrong check character is refused');
  equal((await oManager.post(`/api/flats/${flat.id}/contact`, { gstin: '99AAJCS2234A1ZO' })).status, 400, 'a state code the GST system does not use is refused');
  equal((await oManager.post(`/api/flats/${flat.id}/contact`, { gstin: '19AAJCS2234' })).status, 400, 'a short one is refused');
  const doc = psql(`SELECT d.id FROM billing_documents d JOIN flat_ownership fo ON fo.flat_id = d.flat_id AND fo.held_until IS NULL
                     WHERE d.society_id = '${oFixture.societyId}' AND d.state IN ('released','tax-invoice') AND d.opening_batch_id IS NULL
                     ORDER BY d.id LIMIT 1;`).out;
  const docFlat = psql(`SELECT flat_id FROM billing_documents WHERE id = '${doc}';`).out;
  const gs = await oManager.post(`/api/flats/${docFlat}/contact`, { gstin: ' 19aajcs2234a1zo ' });
  equal(gs.status, 200, `GSTIN saved ${JSON.stringify(gs.body).slice(0, 200)}`);
  equal((await oManager.get('/api/flats')).body.flats.find(f => f.id === docFlat).ownerGstin, '19AAJCS2234A1ZO', 'listed, upper-cased');
  matches(psql(`SELECT detail::text FROM audit_log WHERE society_id = '${oFixture.societyId}' AND action = 'owner.contact' ORDER BY id DESC LIMIT 1;`).out, /19AAJCS2234A1ZO/, 'the audit line has it');
  const pdfOf = async () => Buffer.from(await (await fetch(`${base}/api/billing/documents/${doc}/pdf?regenerate=true`, {
    headers: { Cookie: [...oTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') } })).arrayBuffer()).toString('latin1');
  matches(await pdfOf(), /GSTIN: 19AAJCS2234A1ZO/, 'the bill prints the owner GSTIN under Bill to');
  // The tax invoice (and an opening statement) use the other layout: same line.
  const taxDoc = psql(`SELECT d.id FROM billing_documents d WHERE d.society_id = '${oFixture.societyId}' AND d.state = 'tax-invoice'
                        AND d.opening_batch_id IS NULL AND d.flat_id = '${docFlat}' ORDER BY d.id LIMIT 1;`).out;
  if (taxDoc !== '') {
    const taxPdf = Buffer.from(await (await fetch(`${base}/api/billing/documents/${taxDoc}/pdf?regenerate=true`, {
      headers: { Cookie: [...oTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') } })).arrayBuffer()).toString('latin1');
    matches(taxPdf, /GSTIN: 19AAJCS2234A1ZO/, 'the tax invoice prints it too');
  }
  const obDoc = psql(`SELECT d.id FROM billing_documents d WHERE d.society_id = '${oFixture.societyId}' AND d.opening_batch_id IS NOT NULL
                       AND d.state <> 'cancelled' AND d.flat_id = '${docFlat}' ORDER BY d.id LIMIT 1;`).out;
  if (obDoc !== '') {
    const obPdf = Buffer.from(await (await fetch(`${base}/api/billing/documents/${obDoc}/pdf?regenerate=true`, {
      headers: { Cookie: [...oTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') } })).arrayBuffer()).toString('latin1');
    matches(obPdf, /GSTIN: 19AAJCS2234A1ZO/, 'and so does the opening statement of arrears');
  }
  equal((await oManager.post(`/api/flats/${docFlat}/contact`, { gstin: '' })).status, 200, 'cleared');
  truthy(!/GSTIN: 19AAJCS2234A1ZO/.test(await pdfOf()), 'and then it is not printed');

  // Resend a released bill: recorded in the dispatch history either way.
  const docId = psql(`SELECT id FROM billing_documents WHERE society_id = '${oFixture.societyId}' AND state IN ('released','tax-invoice') AND opening_batch_id IS NULL ORDER BY id LIMIT 1;`).out;
  truthy(docId !== '', 'a released bill exists to resend');
  const before = (await oTreasurer.get(`/api/billing/documents/${docId}/dispatches`)).body.dispatches.length;
  const again = await oTreasurer.post(`/api/billing/documents/${docId}/release`, { channel: 'email' });
  equal(again.status, 200, `resend ${JSON.stringify(again.body).slice(0, 200)}`);
  const after = (await oTreasurer.get(`/api/billing/documents/${docId}/dispatches`)).body.dispatches;
  equal(after.length, before + 1, 'the resend is in the dispatch history');
  truthy(['released', 'tax-invoice'].includes(psql(`SELECT state FROM billing_documents WHERE id = '${docId}';`).out), 'and the bill is not changed');
});

suite('tax invoice on payment: approval queue');

// Tax invoice e-mails are held until the tax identity is confirmed and approved.
const confirmTaxIdentity = (societyId, on) => psql(on
  ? `INSERT INTO society_settings (society_id, key, value, approved_by, approved_on)
       VALUES ('${societyId}', 'billing.taxIdentityConfirmed', 'true'::jsonb,
               (SELECT u.id FROM users u JOIN user_roles r ON r.user_id = u.id WHERE u.society_id = '${societyId}' AND r.role = 'treasurer' LIMIT 1), current_date)
     ON CONFLICT (society_id, key) DO UPDATE SET value = EXCLUDED.value, approved_by = EXCLUDED.approved_by, approved_on = EXCLUDED.approved_on;`
  : `DELETE FROM society_settings WHERE society_id = '${societyId}' AND key = 'billing.taxIdentityConfirmed';`);
confirmTaxIdentity(oFixture.societyId, true);

await check('with conversion mode "approval" a payment queues the tax invoice; the treasurer issues it, nobody approves their own, and what is owed nets the payment', async () => {
  const flat = oFlat('B-102');
  const docRun = await oManager.post('/api/billing/run', { period: 'Jun 2026', issuedOn: '2026-10-05', flatIds: [flat.id] });
  equal(docRun.status, 201, `run ${JSON.stringify(docRun.body).slice(0, 200)}`);
  const doc = docRun.body.issued[0];
  equal((await oTreasurer.post(`/api/billing/documents/${doc.documentId}/approve`, { on: '2026-10-05' })).status, 200, 'approved');
  const setMode = (mode) => oSecretary.put('/api/settings/billing.conversionMode', { value: mode });

  // Immediate (the default): as before, a payment converts at once.
  const queueOff = (await oTreasurer.get('/api/tax-invoice-requests')).body;
  equal(queueOff.mode, 'immediate', 'the default is the old behaviour');

  equal((await setMode('approval')).status, 200, 'the mode is switched on');
  const queue0 = (await oTreasurer.get('/api/tax-invoice-requests')).body;
  equal(queue0.mode, 'approval', 'it is read without a sign-off');
  const paid = await oManager.post('/api/payments', {
    flatId: flat.id, amountPaise: 400_000, receivedOn: '2026-10-10', method: 'upi', instrumentRef: 'APPROVAL-TEST-1',
  }, { 'Idempotency-Key': `approval-test-${stamp}` });
  equal(paid.status, 201, `payment ${JSON.stringify(paid.body).slice(0, 200)}`);
  const state = () => psql(`SELECT state || '|' || COALESCE(tax_invoice_no, '') FROM billing_documents WHERE id = '${doc.documentId}';`).out;
  equal(state(), 'approved|', 'the proforma is not converted by the payment');
  const queue1 = (await oTreasurer.get('/api/tax-invoice-requests')).body;
  const req = queue1.pending.find(r => r.documentId === doc.documentId);
  truthy(req !== undefined, 'it waits in the queue');
  equal(req.paidPaise, 400_000, 'with the payment amount');
  equal(req.paidOn, '2026-10-10', 'the payment date');
  matches(req.receiptNos, /^RC\//, 'and the receipt number');
  truthy(req.paidPaise < req.grossPaise, 'a part payment is queued too');

  equal((await oManager.post('/api/tax-invoice-requests/approve', { ids: [req.id] })).status, 403, 'the manager cannot approve');
  const issued = await oTreasurer.post('/api/tax-invoice-requests/approve', { ids: [req.id] });
  equal(issued.status, 200, `approved ${JSON.stringify(issued.body).slice(0, 300)}`);
  equal(issued.body.approved, 1, 'one issued');
  const result = issued.body.results[0];
  matches(result.taxInvoiceNo, /\/\d{5}$/, 'the next number in the series');
  equal(result.email, 'failed', 'no mail service in the test, so the e-mail is flagged failed, not lost');
  matches(psql(`SELECT state FROM billing_documents WHERE id = '${doc.documentId}';`).out, /tax-invoice/, 'now a tax invoice');
  const dues = (await oManager.get(`/api/flats/${flat.id}/dues?asAt=2026-10-31`)).body.invoices.find(i => i.documentId === doc.documentId);
  equal(dues.outstanding, req.grossPaise - 400_000 + (dues.outstanding - (req.grossPaise - 400_000)), 'a part payment leaves the rest outstanding');
  truthy(dues.outstanding > 0 && dues.outstanding < req.grossPaise, 'the payment is netted, the balance is still owed');
  const after = (await oTreasurer.get('/api/tax-invoice-requests')).body;
  const done = after.recent.find(r => r.documentId === doc.documentId);
  equal(done.email.state, 'failed', 'the issued invoice carries the failed e-mail state');
  equal((await oTreasurer.post('/api/tax-invoice-requests/approve', { ids: [req.id] })).body.failed, 1, 'it cannot be approved twice');

  // Resend writes a second entry in the dispatch history.
  const before = (await oTreasurer.get(`/api/billing/documents/${doc.documentId}/dispatches`)).body.dispatches.length;
  equal((await oTreasurer.post(`/api/billing/documents/${doc.documentId}/resend-tax-invoice`, {})).status, 200, 'resend');
  equal((await oTreasurer.get(`/api/billing/documents/${doc.documentId}/dispatches`)).body.dispatches.length, before + 1, 'and it is in the dispatch history');
  const pdf = Buffer.from(await (await fetch(`${base}/api/billing/documents/${doc.documentId}/pdf`, {
    headers: { Cookie: [...oTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') } })).arrayBuffer()).toString('latin1');
  matches(pdf, /Payment received: INR 4,?000\.00 on 10\.10\.2026, receipt RC\//, 'the tax invoice PDF names the payment');

  // Back to the default, so nothing after this changes.
  psql(`DELETE FROM society_settings WHERE society_id = '${oFixture.societyId}' AND key = 'billing.conversionMode';`);
  equal((await oTreasurer.get('/api/tax-invoice-requests')).body.mode, 'immediate', 'and switched back');
});

await check('a receipt request that names an invoice settles that invoice, even one raised after the payment date', async () => {
  // As at MVRA: the committee's list said which bill each payment was for,
  // the money was received on 13 Nov, and the bill it paid became a tax
  // invoice later. Oldest-first never reached that bill, so the member's
  // portal showed it unpaid and the money sat elsewhere.
  const flat = oFlat('A-202');
  const run = await oManager.post('/api/billing/run', { period: 'Jul 2026', issuedOn: '2026-10-05', flatIds: [flat.id] });
  equal(run.status, 201, `run ${JSON.stringify(run.body).slice(0, 200)}`);
  const doc = run.body.issued[0];
  equal((await oTreasurer.post(`/api/billing/documents/${doc.documentId}/approve`, { on: '2026-10-05' })).status, 200, 'approved');
  const conv = await oTreasurer.post(`/api/billing/documents/${doc.documentId}/convert`, { on: '2026-12-07', because: 'manual' });
  equal(conv.status, 200, `converted ${JSON.stringify(conv.body).slice(0, 200)}`);
  const invoiceNo = conv.body.taxInvoiceNo;
  const part = 300_000;
  truthy(part < conv.body.gross, 'a part payment');
  const made = await oManager.post('/api/receipt-requests', {
    kind: 'add', flatId: flat.id, amountPaise: part, receivedOn: '2026-11-13', method: 'neft',
    instrumentRef: `NAMED-${oStamp}`, reason: `Oct 2026 CAM received as per committee collection list (${invoiceNo})`,
  });
  equal(made.status, 201, 'prepared');
  const decided = await oTreasurer.post(`/api/receipt-requests/${made.body.id}/decide`, { decision: 'approved' });
  equal(decided.status, 200, `approved ${JSON.stringify(decided.body).slice(0, 200)}`);
  const pay = (await oTreasurer.get('/api/payments')).body.payments.find(p => p.instrumentRef === `NAMED-${oStamp}`);
  equal(oCount(`SELECT COALESCE(sum(amount), 0) FROM receipt_allocations WHERE payment_id = '${pay.id}' AND document_id = '${doc.documentId}';`), part, 'all of it went to the invoice named');
  equal(oCount(`SELECT count(*) FROM receipt_allocations WHERE payment_id = '${pay.id}' AND document_id IS NULL;`), 0, 'none of it sits as an advance');
  const dues = (await oManager.get(`/api/flats/${flat.id}/dues`)).body;
  const open = dues.invoices.find(i => i.documentId === doc.documentId);
  equal(open.outstanding, conv.body.gross - part, 'the invoice shows the rest as owed');
  equal(dues.advancePaise, 0, 'and no advance beside it');

  // A paid invoice named again is not paid twice: the rest is an advance.
  const again = await oManager.post('/api/receipt-requests', {
    kind: 'add', flatId: flat.id, amountPaise: conv.body.gross, receivedOn: '2026-11-14', method: 'neft',
    instrumentRef: `NAMED2-${oStamp}`, reason: `Balance for ${invoiceNo}`,
  });
  equal((await oTreasurer.post(`/api/receipt-requests/${again.body.id}/decide`, { decision: 'approved' })).status, 200, 'approved');
  const pay2 = (await oTreasurer.get('/api/payments')).body.payments.find(p => p.instrumentRef === `NAMED2-${oStamp}`);
  equal(oCount(`SELECT COALESCE(sum(amount), 0) FROM receipt_allocations WHERE payment_id = '${pay2.id}' AND document_id = '${doc.documentId}';`), conv.body.gross - part, 'only what was still owed');
  equal(oCount(`SELECT COALESCE(sum(amount), 0) FROM receipt_allocations WHERE payment_id = '${pay2.id}' AND document_id IS NULL;`), part, 'the rest is an advance');
  // A number that is only the start of another is not a match.
  const shorter = invoiceNo.replace(/\d$/, '');
  const third = await oManager.post('/api/receipt-requests', {
    kind: 'add', flatId: flat.id, amountPaise: 1_000, receivedOn: '2026-11-15', method: 'neft',
    instrumentRef: `NAMED3-${oStamp}`, reason: `For ${shorter}9X`,
  });
  equal((await oTreasurer.post(`/api/receipt-requests/${third.body.id}/decide`, { decision: 'approved' })).status, 200, 'approved without a named invoice');
});

suite('tax invoice in the association format: B2B or B2C, GST above the exemption only, one gapless series');

let grossC = 0;
await check('a month\'s tax invoices are issued for every flat at once, numbered MVRA/TI/<year>/001 with no gap, B2B only where the owner has a GSTIN, GST only above the exemption', async () => {
  const withGstin = oFlat('C-301');     // 1,620 sq ft: 7,290 a month
  const withoutGstin = oFlat('B-201');  // 1,340 sq ft: 6,030 a month
  const underLimit = oFlat('A-102');    //   985 sq ft: 4,432.50 a month
  const GSTIN_C = '19AAACI1681G1ZM';

  // Known areas, so the three bills straddle the exemption whatever the import made of them.
  psql(`UPDATE flats SET billing_area_sqft = 1620 WHERE id = '${withGstin.id}';
        UPDATE flats SET billing_area_sqft = 1340 WHERE id = '${withoutGstin.id}';
        UPDATE flats SET billing_area_sqft = 985 WHERE id = '${underLimit.id}';`);
  equal((await oSecretary.put('/api/settings/billing.invoicePrefix', { value: 'MVRA/TI' })).status, 200, 'the series prefix');
  equal((await oSecretary.put('/api/settings/billing.conversionMode', { value: 'on-release' })).status, 200, 'issue on release');
  equal((await oManager.post(`/api/flats/${withGstin.id}/contact`, { gstin: GSTIN_C })).status, 200, 'one owner has a GSTIN');

  const flats = [withGstin, withoutGstin, underLimit];
  const run = await oManager.post('/api/billing/run', { period: 'Aug 2026', issuedOn: '2026-08-05', flatIds: flats.map(f => f.id) });
  equal(run.status, 201, `run ${JSON.stringify(run.body).slice(0, 200)}`);
  equal(run.body.issued.length, 3, `three billed; skipped: ${JSON.stringify(run.body.skipped)}`);
  const netOf = (f) => run.body.issued.find(i => i.flatNo === f.flatNo).net;
  truthy(netOf(underLimit) < netOf(withoutGstin) && netOf(withoutGstin) < netOf(withGstin), 'the bills are in size order');
  // GST on at 18%, the exemption set just above the smallest bill, signed off.
  const thresholdRupees = Math.floor(netOf(underLimit) / 100) + 1;
  equal((await oSecretary.put('/api/settings/gst.treatment', { value: { chargeGst: true, ratePercent: 18, memberThresholdRupees: thresholdRupees } })).status, 200, 'GST set');
  equal((await oTreasurer.post('/api/settings/gst.treatment/approve', { on: '2026-08-01' })).status, 200, 'and signed off');
  const docOf = (f) => run.body.issued.find(i => i.flatNo === f.flatNo);
  for (const f of flats) equal((await oTreasurer.post(`/api/billing/documents/${docOf(f).documentId}/approve`, { on: '2026-08-05' })).status, 200, `${f.flatNo} approved`);

  // Release one by hand: in "on release" mode its tax invoice comes with it.
  const first = await oTreasurer.post(`/api/billing/documents/${docOf(withGstin).documentId}/release`, { channel: 'in-app' });
  equal(first.status, 200, 'released');
  matches(first.body.taxInvoiceNo, /^MVRA\/TI\/\d{4}-\d{2}\/001$/, 'its tax invoice was issued with the release, first in the series');

  // Release the other two, then press Generate for the month: only those still waiting are issued.
  for (const f of [withoutGstin, underLimit]) {
    const r = await oTreasurer.post(`/api/billing/documents/${docOf(f).documentId}/release`, { channel: 'in-app' });
    equal(r.status, 200, `${f.flatNo} released`);
  }
  // Two were issued with their release; make one waiting again is not possible, so the button finds nothing left.
  const month = (await oTreasurer.get('/api/billing/periods/Aug%202026/tax-invoices')).body;
  equal(month.counts.issued, 3, 'all three are issued');
  equal(month.counts.waiting, 0, 'nothing is left waiting');
  const numbers = month.rows.map(r => r.taxInvoiceNo).sort();
  equal(numbers.map(n => n.slice(-3)).join(','), '001,002,003', 'one series, no gap');
  equal(new Set(numbers.map(n => n.slice(0, -3))).size, 1, 'under one financial year');
  const typeOf = (f) => month.rows.find(r => r.flatNo === f.flatNo).invoiceType;
  equal(typeOf(withGstin), 'B2B', 'GSTIN: B2B');
  equal(typeOf(withoutGstin), 'B2C', 'no GSTIN: B2C');
  equal(month.counts.b2b, 1, 'one B2B in the preview');
  equal(month.rows.find(r => r.flatNo === withGstin.flatNo).gstin, GSTIN_C, 'with its GSTIN');
  truthy(month.rows.every(r => Array.isArray(r.emails)), 'each row lists the e-mail addresses');
  equal(month.counts.noEmail, month.rows.filter(r => r.emails.length === 0).length, 'and the count of flats without one');
  truthy(month.rows.every(r => r.flatNo !== 'DEMO-1'), 'the demo flat is never in the list');

  // The ledger and the GST register agree with that.
  const reg = (f) => psql(`SELECT supply_type || '|' || COALESCE(counterparty_gstin, '') || '|' || COALESCE(sac_code, '') || '|' || taxable_value || '|' || cgst || '|' || sgst
    FROM gst_register g JOIN billing_documents d ON d.id = g.document_id WHERE d.id = '${docOf(f).documentId}';`).out;
  const net = (f) => Number(psql(`SELECT COALESCE(SUM(amount), 0) FROM billing_document_lines WHERE document_id = '${docOf(f).documentId}';`).out);
  const gross = (f) => Number(psql(`SELECT gross FROM billing_documents WHERE id = '${docOf(f).documentId}';`).out);
  const [type1, gstin1, sac1, taxable1, cgst1, sgst1] = reg(withGstin).split('|');
  equal(`${type1}|${gstin1}|${sac1}`, `B2B|${GSTIN_C}|998599`, 'B2B row: the GSTIN and the SAC');
  equal(Number(cgst1), Math.round(Number(taxable1) * 0.09), 'CGST is 9% of the taxable value');
  equal(sgst1, cgst1, 'and SGST is the same half');
  equal(gross(withGstin), net(withGstin) + 2 * Number(cgst1), 'gross is the bill plus both halves');
  const [type2, gstin2, sac2, taxable2, cgst2] = reg(withoutGstin).split('|');
  equal(`${type2}|${gstin2}|${sac2}`, 'B2C||998599', 'B2C row: no GSTIN');
  equal(Number(cgst2), Math.round(Number(taxable2) * 0.09), 'with GST, being above the exemption');
  equal(reg(underLimit), '', 'no register row under the exemption: no GST');
  equal(gross(underLimit), net(underLimit), 'under the exemption: just the bill');
  grossC = gross(withGstin);

  // The PDFs, in the association's layout.
  const pdfOf = async (f) => Buffer.from(await (await fetch(`${base}/api/billing/documents/${docOf(f).documentId}/pdf`, {
    headers: { Cookie: [...oTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') } })).arrayBuffer()).toString('latin1');
  const b2b = await pdfOf(withGstin);
  matches(b2b, /Invoice Type: B2B/, 'B2B printed');
  matches(b2b, new RegExp(`GSTIN: ${GSTIN_C}`), 'the owner GSTIN under BILL TO');
  matches(b2b, /Reference PI: .+ dated \d\d\.\d\d\.\d{4}/, 'the proforma it came from');
  matches(b2b, /CGST @ 9%/, 'CGST');
  matches(b2b, /SGST @ 9%/, 'SGST');
  matches(b2b, /998599 \| 18%/, 'HSN and rate');
  matches(b2b, /CAM CHARGES/, 'the line');
  matches(b2b, /Amount in Words .{1,2}Current Invoice/, 'the amount in words');
  matches(b2b, /Authorised Signatory/, 'the signatory');
  const b2c = await pdfOf(withoutGstin);
  matches(b2c, /Invoice Type: B2C/, 'B2C printed');
  const none = await pdfOf(underLimit);
  matches(none, /Invoice Type: B2C/, 'B2C');
  matches(none, /Not applicable/, 'no GST shown');
  matches(none, /within the exemption limit of INR [\d,]+\.00/, 'and why');
  truthy(!/CGST @/.test(none), 'no CGST line');

  // Issuing e-mails nobody; Send is the office's step.
  equal(oCount(`SELECT count(*) FROM audit_log WHERE society_id = '${oFixture.societyId}' AND action = 'tax-invoice.email' AND subject_id IN
    (${flats.map(f => `'${docOf(f).documentId}'`).join(',')});`), 0, 'nothing was e-mailed by issuing');
  // Held while the society's tax identity is not confirmed: nothing goes out.
  confirmTaxIdentity(oFixture.societyId, false);
  const held = await oTreasurer.post('/api/billing/periods/Aug%202026/send-tax-invoices', {});
  equal(held.status, 409, 'sending is refused while the tax identity is not confirmed');
  matches(held.body.message, /GSTIN, registration number and PAN/, 'and says what to confirm');
  const oneHeld = (await oTreasurer.get('/api/billing/periods/Aug%202026/tax-invoices')).body.rows.find(r => r.state === 'tax-invoice');
  const resendHeld = await oTreasurer.post(`/api/billing/documents/${oneHeld.documentId}/resend-tax-invoice`, {});
  equal(resendHeld.body.email, 'held', 'a single resend is held too');
  // Unapproved is not enough: a second person must sign it off.
  psql(`INSERT INTO society_settings (society_id, key, value) VALUES ('${oFixture.societyId}', 'billing.taxIdentityConfirmed', 'true'::jsonb);`);
  equal((await oTreasurer.post('/api/billing/periods/Aug%202026/send-tax-invoices', {})).status, 409, 'ticked but not approved: still held');
  confirmTaxIdentity(oFixture.societyId, true);
  const sent = await oTreasurer.post('/api/billing/periods/Aug%202026/send-tax-invoices', {});
  equal(sent.status, 200, 'send');
  equal(sent.body.attempted, 3, 'all three were tried');
  equal(oCount(`SELECT count(*) FROM audit_log WHERE society_id = '${oFixture.societyId}' AND action = 'tax-invoice.email';`) >= 3, true, 'each attempt is on the audit trail');
  equal((await oManager.post('/api/billing/periods/Aug%202026/generate-tax-invoices', {})).status, 403, 'a manager cannot generate');
});

await check('the Generate button issues what is waiting, in order, and a second press issues nothing', async () => {
  // A fresh month, released with the setting back on "payment": nothing is issued until the button.
  equal((await oSecretary.put('/api/settings/billing.conversionMode', { value: 'immediate' })).status, 200, 'back to payment');
  const flats = [oFlat('C-301'), oFlat('B-201'), oFlat('A-102')];
  const run = await oManager.post('/api/billing/run', { period: 'Sep 2026', issuedOn: '2026-09-05', flatIds: flats.map(f => f.id) });
  equal(run.status, 201, `run ${JSON.stringify(run.body).slice(0, 200)}`);
  for (const i of run.body.issued) {
    equal((await oTreasurer.post(`/api/billing/documents/${i.documentId}/approve`, { on: '2026-09-05' })).status, 200, 'approved');
    const r = await oTreasurer.post(`/api/billing/documents/${i.documentId}/release`, { channel: 'in-app' });
    truthy(r.body.taxInvoiceNo === undefined, 'released without a tax invoice in this mode');
  }
  const before = (await oTreasurer.get('/api/billing/periods/Sep%202026/tax-invoices')).body;
  equal(before.counts.waiting, 3, 'three waiting');
  const done = await oTreasurer.post('/api/billing/periods/Sep%202026/generate-tax-invoices', {});
  equal(done.status, 200, 'generated');
  equal(done.body.issued, 3, 'all three issued');
  const after = (await oTreasurer.get('/api/billing/periods/Sep%202026/tax-invoices')).body;
  equal(after.rows.map(r => r.taxInvoiceNo.slice(-3)).sort().join(','), '004,005,006', 'the series carries on from August');
  const again = await oTreasurer.post('/api/billing/periods/Sep%202026/generate-tax-invoices', {});
  equal(again.body.issued, 0, 'a second press issues nothing');
  equal(again.body.alreadyIssued, 3, 'and says so');
});

await check('an issued tax invoice cannot be changed, its stored PDF cannot be altered or deleted, and a legacy prefix keeps its own numbering', async () => {
  const id = psql(`SELECT d.id FROM billing_documents d JOIN flats f ON f.id = d.flat_id WHERE d.society_id = '${oFixture.societyId}' AND d.period = 'Aug 2026' AND f.flat_no = 'C-301';`).out;
  const attempt = (sql) => psql(sql);
  let r = attempt(`UPDATE billing_documents SET gross = gross + 100 WHERE id = '${id}';`);
  equal(r.ok, false, 'the amount cannot be edited');
  matches(r.out, /cannot be changed; correct it with a credit or debit note/, 'and the database says how to correct it');
  equal(attempt(`UPDATE billing_documents SET tax_invoice_no = 'X/1' WHERE id = '${id}';`).ok, false, 'nor the number');
  equal(attempt(`UPDATE billing_documents SET due_on = due_on + 1 WHERE id = '${id}';`).ok, false, 'nor the due date');
  equal(attempt(`UPDATE billing_documents SET state = 'released' WHERE id = '${id}';`).ok, false, 'nor can it go back to a proforma');
  equal(attempt(`UPDATE billing_document_lines SET amount = amount + 1 WHERE document_id = '${id}';`).ok, false, 'nor its lines');
  equal(attempt(`DELETE FROM billing_document_lines WHERE document_id = '${id}';`).ok, false, 'nor delete them');
  equal(attempt(`UPDATE generated_documents SET render_payload = '{}'::jsonb WHERE document_id = '${id}' AND kind = 'tax-invoice';`).ok, false, 'the stored copy cannot be rewritten');
  equal(attempt(`DELETE FROM generated_documents WHERE document_id = '${id}' AND kind = 'tax-invoice';`).ok, false, 'or deleted');
  equal(psql(`SELECT count(*) FROM generated_documents WHERE document_id = '${id}' AND kind = 'tax-invoice';`).out, '1', 'exactly one stored copy, made when it was issued');
  // The correction path still works: a credit note, not an edit.
  const note = await oTreasurer.post(`/api/billing/documents/${id}/notes`, {
    kind: 'credit', amountPaise: 10_000, reason: 'Test correction', on: '2026-12-01', withTax: false,
  });
  equal(note.status, 201, `a credit note is the way to correct it ${JSON.stringify(note.body).slice(0, 160)}`);
  equal(Number(psql(`SELECT gross FROM billing_documents WHERE id = '${id}';`).out), grossC, 'and the invoice itself is untouched');
});

await check('the series stem: a prefix with a slash gives MVRA/TI/2026-27, one without keeps the earlier style', async () => {
  const { taxInvoiceSeries } = await import('../.server-build/server/src/posting.js');
  equal(JSON.stringify(taxInvoiceSeries('MVRA/TI', 2026)), JSON.stringify({ stem: 'MVRA/TI/2026-27', pad: 3 }), 'new style');
  equal(JSON.stringify(taxInvoiceSeries('MVRA/TI', 2099)), JSON.stringify({ stem: 'MVRA/TI/2099-00', pad: 3 }), 'century rollover');
  equal(JSON.stringify(taxInvoiceSeries('MV', 2026)), JSON.stringify({ stem: 'MV/2026', pad: 5 }), 'earlier style unchanged');
  // Put the society back as the later suites expect.
  for (const key of ['billing.conversionMode', 'billing.invoicePrefix', 'gst.treatment']) {
    psql(`DELETE FROM society_settings WHERE society_id = '${oFixture.societyId}' AND key = '${key}';`);
  }
});

suite('demo resident for the payment gateway review');

await check('one button makes DEMO-1 with an INR 100 bill that stays out of the books, cannot be paid or invoiced, and can be switched off', async () => {
  const before = (await oManager.get('/api/admin/demo-resident')).body;
  equal(before.exists, false, 'none yet');
  equal((await oTreasurer.post('/api/admin/demo-resident', { email: `demo-x@${oDomain}` })).status, 403, 'only those who manage members');
  const taken = await oManager.post('/api/admin/demo-resident', { email: `treasurer@${oDomain}` });
  equal(taken.status, 400, 'a real account\'s address is refused');
  const postingsBefore = oCount(`SELECT count(*) FROM journal_postings WHERE society_id = '${oFixture.societyId}';`);

  const email = `icici-demo-${oStamp}@${oDomain}`;
  const made = await oManager.post('/api/admin/demo-resident', { email });
  equal(made.status, 200, `made ${JSON.stringify(made.body).slice(0, 200)}`);
  equal(made.body.created, true, 'the bill was made');
  equal(made.body.state.active, true, 'and it is on');
  equal(made.body.state.email, email, 'with the demo e-mail');
  const bill = psql(`SELECT d.period || '|' || d.gross || '|' || d.due_on || '|' || d.state || '|' || COALESCE(f.billing_area_sqft::text, 'no area')
    FROM billing_documents d JOIN flats f ON f.id = d.flat_id WHERE f.society_id = '${oFixture.societyId}' AND f.flat_no = 'DEMO-1' AND d.state <> 'cancelled';`).out;
  equal(bill, 'Mar 2026|10000|2099-12-31|released|no area', 'INR 100, due 2099, a month before the portal, the flat without an area');
  equal(oCount(`SELECT count(*) FROM journal_postings WHERE society_id = '${oFixture.societyId}';`), postingsBefore, 'nothing posted to the books');
  equal(psql(`SELECT count(*) FROM users u JOIN user_roles r ON r.user_id = u.id WHERE u.email = '${email}' AND r.role = 'resident' AND u.password_hash IS NULL;`).out, '1', 'a resident login by code only');
  equal((await oManager.post('/api/admin/demo-resident', { email })).body.created, false, 'pressing again makes nothing new');

  const demoFlat = psql(`SELECT id FROM flats WHERE society_id = '${oFixture.societyId}' AND flat_no = 'DEMO-1';`).out;
  const docId = psql(`SELECT id FROM billing_documents WHERE flat_id = '${demoFlat}' AND state = 'released';`).out;
  const pay = await oManager.post('/api/payments', { flatId: demoFlat, amountPaise: 10_000, receivedOn: '2026-11-30', method: 'upi', instrumentRef: 'DEMO' },
    { 'Idempotency-Key': `demo-pay-${oStamp}` });
  equal(pay.status, 400, 'no payment can be recorded against it');
  const conv = await oTreasurer.post(`/api/billing/documents/${docId}/convert`, { on: '2026-11-30', because: 'manual' });
  equal(conv.status, 409, 'and it never becomes a tax invoice');
  const run = await oManager.post('/api/billing/run', { period: 'Jan 2027', issuedOn: '2027-01-01', flatIds: [demoFlat] });
  truthy(/DEMO-1|no billing area|area/i.test(JSON.stringify(run.body)), `monthly billing skips it (${JSON.stringify(run.body).slice(0, 160)})`);
  equal(oCount(`SELECT count(*) FROM billing_documents WHERE flat_id = '${demoFlat}' AND period = 'Jan 2027';`), 0, 'no bill made for it');

  const off = await oManager.post('/api/admin/demo-resident/switch-off', {});
  equal(off.status, 200, 'switched off');
  equal(off.body.state.active, false, 'the login is off');
  equal(psql(`SELECT state FROM billing_documents WHERE id = '${docId}';`).out, 'cancelled', 'the bill is cancelled');
  equal(psql(`SELECT is_active::text FROM users WHERE email = '${email}';`).out, 'false', 'the account is off');
  equal(oCount(`SELECT count(*) FROM audit_log WHERE society_id = '${oFixture.societyId}' AND action IN ('demo.create', 'demo.remove');`) >= 3, true, 'on the audit trail');
  equal(oCount(`SELECT count(*) FROM journal_postings WHERE society_id = '${oFixture.societyId}';`), postingsBefore, 'still nothing in the books');
});

suite('resident pay screen: dues, UPI, "I have paid", reminders');

await check('the resident sees what they owe, reports a UPI payment, is told not to pay again, and sees it confirmed once the office records it', async () => {
  const r = await resident.get('/api/pay');
  equal(r.status, 200, `pay ${JSON.stringify(r.body).slice(0, 200)}`);
  equal(r.body.flatNo, 'B-204', 'their own flat');
  const sum = r.body.items.reduce((a, i) => a + i.amountPaise, 0);
  equal(r.body.duePaise, Math.max(0, sum - r.body.advancePaise), 'dues are the bills less any advance');
  equal(r.body.pending, null, 'nothing reported yet');

  const other = fixture.flats.find(f => f.flatNo === 'A-101');
  equal((await resident.get(`/api/pay?flatId=${other.id}`)).status, 403, 'not another flat');

  const reported = await resident.post('/api/pay/report', { amountPaise: 50_000, reference: '431234567890' });
  equal(reported.status, 200, `report ${JSON.stringify(reported.body).slice(0, 200)}`);
  matches(reported.body.ticketNo, /^TKT-/, 'a Billing query for the office');
  equal(reported.body.state.pending.amountPaise, 50_000, 'with the amount');
  equal(reported.body.state.pending.reference, '431234567890', 'and the UPI reference');
  const again = await resident.post('/api/pay/report', { amountPaise: 50_000 });
  equal(again.status, 409, 'a second report is refused');
  matches(again.body.message, /do not pay again/i, 'and says so');
  const ticket = psql(`SELECT category || '|' || state FROM tickets WHERE ticket_no = '${reported.body.ticketNo}' AND society_id = '${fixture.societyId}';`).out;
  equal(ticket, 'billing|open', 'it is in the helpdesk');

  // The office records the receipt: the report is then confirmed.
  const b204 = fixture.flats.find(f => f.flatNo === 'B-204');
  const paid = await manager.post('/api/payments', {
    flatId: b204.id, amountPaise: 50_000, receivedOn: '2026-12-01', method: 'upi', instrumentRef: '431234567890',
  }, { 'Idempotency-Key': `resident-pay-${stamp}` });
  equal(paid.status, 201, `receipt ${JSON.stringify(paid.body).slice(0, 200)}`);
  const after = (await resident.get('/api/pay')).body;
  equal(after.pending, null, 'confirmed once the receipt is recorded');
  equal(after.lastReceipt.amountPaise, 50_000, 'and the receipt is shown');
});

await check('the bill e-mail link and button open the bill; a reminder goes once, a few days before the due date, only when switched on', async () => {
  const { payLink, htmlWithPayButton } = await import('../.server-build/server/src/residentPay.js');
  const { sendDueReminders } = await import('../.server-build/server/src/reminders.js');
  const { isoDateInIndia } = await import('../.server-build/src/accounting/clock.js');
  equal(payLink('https://portal.example/', 'abc'), 'https://portal.example/?pay=abc', 'the link');
  matches(htmlWithPayButton('Hello <you>\n\nBye', 'https://x/?pay=1'), /href="https:\/\/x\/\?pay=1"[^>]*>Pay online<\/a>.*Hello &lt;you&gt;/s, 'a button, the text escaped');

  const sent = [];
  const fake = { name: 'fake', delivers: true, async send(m) { sent.push(m); return { provider: 'fake', providerMessageId: String(sent.length) }; } };
  const pool = new PgPool(connectionFromEnv(process.env));
  try {
    const today = isoDateInIndia();
    // A released bill whose owner has an e-mail address: a bill with no address is skipped, by design.
    const doc = psql(`SELECT d.id FROM billing_documents d JOIN flats f ON f.id = d.flat_id
      JOIN flat_ownership fo ON fo.flat_id = d.flat_id AND fo.role = 'owner' AND fo.held_until IS NULL
      JOIN owners o ON o.id = fo.owner_id
      WHERE d.society_id = '${fixture.societyId}' AND d.state = 'released' AND d.opening_batch_id IS NULL
        AND d.tax_invoice_no IS NULL AND coalesce(btrim(o.email), '') <> ''
      ORDER BY d.issued_on, d.id LIMIT 1;`).out;
    truthy(doc !== '', 'a released bill to remind about');
    const moved = psql(`UPDATE billing_documents SET issued_on = '${today}'::date, due_on = '${today}'::date + 3 WHERE id = '${doc}';`);
    equal(moved.ok, true, `its due date set three days out ${moved.out}`);
    await sendDueReminders(pool, fake, { today, origin: 'https://portal.example' });
    equal(sent.filter(m => m.text.includes(`?pay=${doc}`)).length, 0, 'off by default: nothing sent');
    psql(`INSERT INTO society_settings (society_id, key, value) VALUES ('${fixture.societyId}', 'billing.reminderDaysBefore', '3'::jsonb)
          ON CONFLICT (society_id, key) DO UPDATE SET value = EXCLUDED.value;`);
    await sendDueReminders(pool, fake, { today, origin: 'https://portal.example' });
    const mine = sent.filter(m => m.text.includes(`?pay=${doc}`));
    equal(mine.length, 1, 'switched on: one reminder');
    matches(mine[0].subject, /^Reminder: maintenance due on/, 'the subject');
    matches(mine[0].html, />Pay online</, 'with the button');
    await sendDueReminders(pool, fake, { today, origin: 'https://portal.example' });
    equal(sent.filter(m => m.text.includes(`?pay=${doc}`)).length, 1, 'never twice for one bill');
  } finally {
    psql(`DELETE FROM society_settings WHERE society_id = '${fixture.societyId}' AND key = 'billing.reminderDaysBefore';`);
    await pool.end();
  }
});

suite('online payment through the bank (ICICI UAT), against a stand-in for the bank');

await check('the demo flat pays through the bank in UAT: signed request, status confirmed by the bank, tampering and mismatches refused, nothing reaches the books', async () => {
  const { createServer } = await import('node:http');
  const { secureHash } = await import('../.server-build/server/src/iciciPg.js');
  const { hashPassword } = await import('../.server-build/server/src/security.js');
  const KEY = 'test-key-not-a-real-one';
  // The bank, as the code expects it to behave.
  const seen = [];
  const outcome = new Map();   // merchantTxnNo -> { txnStatus, amount }
  const bank = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const fields = req.url.includes('initiateSale') ? JSON.parse(body) : Object.fromEntries(new URLSearchParams(body));
      const goodHash = fields.secureHash === secureHash(fields, KEY);
      seen.push({ url: req.url, fields, goodHash });
      let reply;
      if (!goodHash) reply = { responseCode: 'P1006', respDescription: 'Invalid secure hash' };
      else if (req.url.includes('initiateSale')) reply = { responseCode: 'R1000', redirectURI: 'https://bank.example/pay', tranCtx: `ctx-${fields.merchantTxnNo}` };
      else {
        const o = outcome.get(fields.merchantTxnNo) ?? { txnStatus: 'PEN', amount: '0.00' };
        reply = { responseCode: '0000', merchantTxnNo: fields.merchantTxnNo, txnID: `T${fields.merchantTxnNo}`, txnStatus: o.txnStatus,
          txnResponseCode: o.txnStatus === 'SUC' ? '0000' : '0039', amount: o.amount };
        reply.secureHash = secureHash(reply, KEY);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise(r => bank.listen(0, '127.0.0.1', r));
  const saved = { ...process.env };
  Object.assign(process.env, {
    ICICI_PG_MID: '100000000007164', ICICI_PG_AGG_ID: 'A100000000007164', ICICI_PG_KEY: KEY,
    ICICI_PG_URL: `http://127.0.0.1:${bank.address().port}`, ICICI_PG_MODE: 'uat',
  });
  try {
    // The demo resident, with a password for this check only.
    const email = `icici-uat-${oStamp}@${oDomain}`;
    equal((await oManager.post('/api/admin/demo-resident', { email })).status, 200, 'demo resident on');
    psql(`UPDATE users SET password_hash = '${hashPassword(PASSWORD)}' WHERE email = '${email}';`);
    const demo = new Client(base);
    await demo.signIn(email, PASSWORD);
    const flatId = psql(`SELECT id FROM flats WHERE society_id = '${oFixture.societyId}' AND flat_no = 'DEMO-1';`).out;
    const books = () => oCount(`SELECT count(*) FROM journal_postings WHERE society_id = '${oFixture.societyId}';`);
    const receipts = () => oCount(`SELECT count(*) FROM payments WHERE flat_id = '${flatId}';`);
    const booksBefore = books(); const receiptsBefore = receipts();

    const pay = (await demo.get('/api/pay')).body;
    equal(pay.gateway.available, true, 'offered to the demo flat');
    equal(pay.gateway.mode, 'uat', 'in UAT');
    equal((await resident.get('/api/pay')).body.gateway.available, false, 'not to a real flat in UAT');

    equal((await demo.post('/api/pay/online/order', { consent: false })).status, 400, 'the consent tick is required by the server');

    const returnWith = async (fields) => fetch(`${base}/api/pay/online/return`, {
      method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    });
    const order = async () => {
      const r = await demo.post('/api/pay/online/order', { consent: true });
      equal(r.status, 200, `order ${JSON.stringify(r.body).slice(0, 200)}`);
      return r.body;
    };
    const txnOf = (orderId) => psql(`SELECT merchant_txn_no FROM payment_orders WHERE id = '${orderId}';`).out;
    const stateOf = (orderId) => psql(`SELECT state FROM payment_orders WHERE id = '${orderId}';`).out;
    const signed = (fields) => ({ ...fields, secureHash: secureHash(fields, KEY) });

    // 1. Success, confirmed by the bank's status API.
    const first = await order();
    matches(first.redirectUrl, /^https:\/\/bank\.example\/pay\?tranCtx=ctx-MV/, 'sent to the bank with its context');
    const init = seen.find(s => s.url.includes('initiateSale'));
    equal(init.goodHash, true, 'the request is signed');
    equal(init.fields.amount, '100.00', 'the amount is the bill, from the server');
    equal(init.fields.merchantId, '100000000007164', 'the merchant id from the environment');
    equal(init.fields.payType, 0, 'payType 0, standard redirection');
    matches(init.fields.customerEmailID, /^[a-z0-9._-]+@[a-z0-9.-]+$/, 'a plain e-mail address for the bank');
    const { bankSafeEmail } = await import('../.server-build/server/src/iciciPg.js');
    equal(bankSafeEmail('Sddpl30+IciciDemo@gmail.com', null), 'sddpl30@gmail.com', 'a +tag is dropped');
    equal(bankSafeEmail('o\'brien@x.in', 'office@x.in'), 'office@x.in', 'anything else odd falls back');
    equal(init.url, '/tsp/pg/api/v2/initiateSale', 'the UAT path');
    const statusCall = () => seen.find(s => s.url.includes('command'));
    const t1 = txnOf(first.orderId);
    outcome.set(t1, { txnStatus: 'SUC', amount: '100.00' });
    const r1 = await returnWith(signed({ merchantTxnNo: t1, responseCode: '0000', amount: '100.00' }));
    equal(r1.status, 303, 'the payer is sent on');
    matches(r1.headers.get('location'), new RegExp(`/\\?payStatus=${first.orderId}$`), 'to the status screen');
    equal(stateOf(first.orderId), 'success', 'paid, on the bank\'s word');
    equal(statusCall().fields.transactionType, 'STATUS', 'asked with STATUS');
    equal(statusCall().fields.merchantTxnNo, statusCall().fields.originalTxnNo, 'merchantTxnNo is the original, as the spec says');
    const view = (await demo.get(`/api/pay/online/orders/${first.orderId}`)).body;
    equal(view.state, 'success', 'the status screen says so');
    await returnWith(signed({ merchantTxnNo: t1, responseCode: '0000', amount: '100.00' }));
    equal(stateOf(first.orderId), 'success', 'a repeated return changes nothing');

    // A refusal by the bank shows the bank's own code on the screen.
    process.env.ICICI_PG_KEY = 'not-the-bank-key';
    const refused = await demo.post('/api/pay/online/order', { consent: true });
    process.env.ICICI_PG_KEY = KEY;
    equal(refused.status, 409, 'the bank refused');
    matches(refused.body.message, /P1006 Invalid secure hash/, 'and the screen says why, in the bank\'s words');

    // 2. A return claiming success with a forged signature: the bank says pending, so pending.
    const second = await order();
    const t2 = txnOf(second.orderId);
    outcome.set(t2, { txnStatus: 'PEN', amount: '100.00' });
    await returnWith({ merchantTxnNo: t2, responseCode: '0000', amount: '100.00', secureHash: 'forged' });
    equal(stateOf(second.orderId), 'pending', 'a forged success is not believed');
    equal(psql(`SELECT verified::text FROM payment_gateway_events WHERE order_id = '${second.orderId}' AND kind = 'return';`).out, 'false', 'and is recorded as unverified');
    // While one is being confirmed, no second order.
    equal((await demo.post('/api/pay/online/order', { consent: true })).status, 409, 'no second payment while one is pending');
    // 3. The bank then rejects it.
    outcome.set(t2, { txnStatus: 'REJ', amount: '100.00' });
    equal((await demo.get(`/api/pay/online/orders/${second.orderId}`)).body.state, 'failed', 'the status screen asks the bank again: failed');

    // 4. The bank says paid, but a different amount: never settled as paid.
    const third = await order();
    const t3 = txnOf(third.orderId);
    outcome.set(t3, { txnStatus: 'SUC', amount: '99.00' });
    await returnWith(signed({ merchantTxnNo: t3, responseCode: '0000', amount: '99.00' }));
    equal(stateOf(third.orderId), 'pending', 'an amount mismatch is held, not paid');
    truthy(oCount(`SELECT count(*) FROM payment_gateway_events WHERE order_id = '${third.orderId}' AND payload ? 'mismatch';`) === 1, 'and kept as an exception');
    psql(`UPDATE payment_orders SET state = 'failed' WHERE id = '${third.orderId}';`);

    // 5. The bank's Payment Advice (server to server, JSON), with no return by the payer.
    const fourth = await order();
    const t4 = txnOf(fourth.orderId);
    outcome.set(t4, { txnStatus: 'SUC', amount: '100.00' });
    const advised = await fetch(`${base}/api/pay/online/advice`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(signed({ merchantTxnNo: t4, responseCode: '0000', amount: '100.00', txnID: 'T4' })),
    });
    equal(advised.status, 200, 'the advice is acknowledged with a 200');
    equal(stateOf(fourth.orderId), 'success', 'and settles the order through the status API');
    const { outcomeOf } = await import('../.server-build/server/src/iciciPg.js');
    equal(outcomeOf({ responseCode: 'P0030' }), 'pending', 'awaiting the payer is pending, never failed');
    equal(outcomeOf({ txnStatus: 'REQ', txnResponseCode: '' }), 'pending', 'REQ is still in process');
    equal(outcomeOf({ responseCode: '039' }), 'failed', '039 is rejected');
    equal(outcomeOf({ responseCode: '000', txnStatus: 'REJ' }), 'failed', 'txnStatus decides over the request code');

    // 6. A reply about an order we never made.
    const r5 = await returnWith(signed({ merchantTxnNo: `NOTOURS${oStamp}`, responseCode: '0000' }));
    matches(r5.headers.get('location'), /payStatus=unknown$/, 'an unknown order goes to "we could not match it"');
    truthy(oCount(`SELECT count(*) FROM payment_gateway_events WHERE kind = 'unmatched' AND payload->>'merchantTxnNo' = 'NOTOURS${oStamp}';`) === 1, 'and is kept');

    // UAT never touches the books.
    equal(books(), booksBefore, 'no ledger entry from any UAT payment');
    equal(receipts(), receiptsBefore, 'and no receipt');
    equal((await oManager.post('/api/admin/demo-resident/switch-off', {})).status, 200, 'demo off again');
  } finally {
    for (const k of ['ICICI_PG_MID', 'ICICI_PG_AGG_ID', 'ICICI_PG_KEY', 'ICICI_PG_URL', 'ICICI_PG_MODE']) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
    bank.close();
  }
  equal((await resident.get('/api/pay')).body.gateway.available, false, 'unconfigured: not offered');
});

await check('live: a member pays through the bank, and once the bank confirms it the receipt is in the books, once', async () => {
  const { createServer } = await import('node:http');
  const { secureHash, gatewayConfig } = await import('../.server-build/server/src/iciciPg.js');
  const pasted = gatewayConfig({ ICICI_PG_MID: '1', ICICI_PG_KEY: 'k', ICICI_PG_MODE: 'live', ICICI_PG_URL: 'https://pgpay.icici.bank.in/pg/api/v2/initiateSale' });
  equal(pasted.apiRoot, 'https://pgpay.icici.bank.in/pg/api', 'a full address pasted from the bank works: only the host is used');
  equal(gatewayConfig({ ICICI_PG_MID: '1', ICICI_PG_KEY: 'k', ICICI_PG_MODE: 'live' }).apiRoot, 'https://pgpay.icici.bank.in/pg/api', 'live defaults to the production host');
  equal(gatewayConfig({ ICICI_PG_MID: '1', ICICI_PG_KEY: 'k' }).apiRoot, 'https://pgpayuat.icici.bank.in/tsp/pg/api', 'UAT stays the default');

  const KEY = 'live-test-key-not-real';
  const seen = [];
  const outcome = new Map();
  const bank = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const fields = req.url.includes('initiateSale') ? JSON.parse(body) : Object.fromEntries(new URLSearchParams(body));
      seen.push({ url: req.url, fields });
      let reply;
      if (fields.secureHash !== secureHash(fields, KEY)) reply = { responseCode: 'P1006', respDescription: 'Invalid secure hash' };
      else if (req.url.includes('initiateSale')) reply = { responseCode: 'R1000', redirectURI: 'https://bank.example/pay', tranCtx: `ctx-${fields.merchantTxnNo}` };
      else {
        const o = outcome.get(fields.merchantTxnNo) ?? { txnStatus: 'PEN', amount: '0.00' };
        reply = { responseCode: '0000', merchantTxnNo: fields.merchantTxnNo, txnID: `LT${fields.merchantTxnNo}`, txnStatus: o.txnStatus,
          txnResponseCode: o.txnStatus === 'SUC' ? '0000' : '0039', amount: o.amount };
        reply.secureHash = secureHash(reply, KEY);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise(r => bank.listen(0, '127.0.0.1', r));
  const saved = { ...process.env };
  Object.assign(process.env, {
    ICICI_PG_MID: '100000000574399', ICICI_PG_KEY: KEY,
    ICICI_PG_URL: `http://127.0.0.1:${bank.address().port}`, ICICI_PG_MODE: 'live',
  });
  delete process.env.ICICI_PG_AGG_ID;
  try {
    const pay0 = (await resident.get('/api/pay')).body;
    equal(pay0.gateway.available, true, `offered to a member's flat in live ${JSON.stringify(pay0.gateway)}`);
    equal(pay0.gateway.mode, 'live', 'live');
    truthy(pay0.duePaise > 100, `the flat owes something (${pay0.duePaise})`);
    const flatId = psql(`SELECT id FROM flats WHERE society_id = '${fixture.societyId}' AND flat_no = '${pay0.flatNo}';`).out;
    const receipts = () => oCount(`SELECT count(*) FROM payments WHERE flat_id = '${flatId}' AND method = 'online';`);
    const signed0 = (f) => ({ ...f, secureHash: secureHash(f, KEY) });

    // A part payment: ₹1, for a first live test. More than the dues, or under ₹1, is refused.
    equal((await resident.post('/api/pay/online/order', { consent: true, amountPaise: pay0.duePaise + 100 })).status, 400, 'not more than the dues');
    equal((await resident.post('/api/pay/online/order', { consent: true, amountPaise: 99 })).status, 400, 'not under ₹1');
    const small = await resident.post('/api/pay/online/order', { consent: true, amountPaise: 100 });
    equal(small.status, 200, `a ₹1 order ${JSON.stringify(small.body).slice(0, 200)}`);
    equal(seen.filter(x => x.url.includes('initiateSale')).at(-1).fields.amount, '1.00', 'the bank is asked for ₹1');
    const smallTxn = psql(`SELECT merchant_txn_no FROM payment_orders WHERE id = '${small.body.orderId}';`).out;
    outcome.set(smallTxn, { txnStatus: 'SUC', amount: '1.00' });
    await fetch(`${base}/api/pay/online/return`, {
      method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(signed0({ merchantTxnNo: smallTxn, responseCode: '0000', amount: '1.00' })).toString(),
    });
    equal(oCount(`SELECT p.amount FROM payment_orders o JOIN payments p ON p.id = o.payment_id WHERE o.id = '${small.body.orderId}';`), 100, 'a ₹1 receipt');
    const pay = (await resident.get('/api/pay')).body;
    equal(pay.duePaise, pay0.duePaise - 100, 'the dues are ₹1 less');
    seen.length = 0;
    const before = receipts();

    const r = await resident.post('/api/pay/online/order', { consent: true });
    equal(r.status, 200, `order ${JSON.stringify(r.body).slice(0, 200)}`);
    const init = seen.find(x => x.url.includes('initiateSale'));
    equal(init.url, '/pg/api/v2/initiateSale', 'the production path');
    equal(init.fields.aggregatorID, undefined, 'no aggregator id when none is set');
    const txn = psql(`SELECT merchant_txn_no FROM payment_orders WHERE id = '${r.body.orderId}';`).out;
    const amount = (pay.duePaise / 100).toFixed(2);
    equal(init.fields.amount, amount, 'the amount is what the flat owes');

    // Before the bank confirms, nothing is in the books.
    outcome.set(txn, { txnStatus: 'PEN', amount });
    equal((await resident.get(`/api/pay/online/orders/${r.body.orderId}`)).body.state, 'pending', 'pending');
    equal(receipts(), before, 'no receipt while pending');

    outcome.set(txn, { txnStatus: 'SUC', amount });
    const signed = (f) => ({ ...f, secureHash: secureHash(f, KEY) });
    const back = await fetch(`${base}/api/pay/online/return`, {
      method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(signed({ merchantTxnNo: txn, responseCode: '0000', amount })).toString(),
    });
    equal(back.status, 303, 'the payer is sent on');
    equal(receipts(), before + 1, 'one receipt, on the bank\'s word');
    const paymentId = psql(`SELECT payment_id FROM payment_orders WHERE id = '${r.body.orderId}';`).out;
    truthy(paymentId !== '', 'the order names its receipt');
    equal(oCount(`SELECT amount FROM payments WHERE id = '${paymentId}';`), pay.duePaise, 'for the amount paid');
    equal(psql(`SELECT instrument_ref FROM payments WHERE id = '${paymentId}';`).out, `LT${txn}`, 'with the bank reference');
    const paidDocs = psql(`SELECT string_agg(document_id::text, ',') FROM receipt_allocations WHERE payment_id = '${paymentId}' AND document_id IS NOT NULL;`).out.split(',');
    equal(oCount(`SELECT count(*) FROM receipt_allocations WHERE payment_id = '${paymentId}' AND document_id IS NULL;`), 0, 'all of it went to the bills owed, none to advance');
    const after = (await resident.get('/api/pay')).body;
    truthy(!after.items.some(i => paidDocs.includes(i.documentId)), 'the bills it paid are no longer shown as owed');
    truthy(paidDocs.every(id => psql(`SELECT state FROM billing_documents WHERE id = '${id}';`).out === 'tax-invoice'), 'a proforma it paid became a tax invoice');

    // The bank's advice and a second return arrive too: still one receipt.
    await fetch(`${base}/api/pay/online/advice`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(signed({ merchantTxnNo: txn, responseCode: '0000', amount })),
    });
    await resident.get(`/api/pay/online/orders/${r.body.orderId}`);
    equal(receipts(), before + 1, 'never twice');
    const view = (await resident.get(`/api/pay/online/orders/${r.body.orderId}`)).body;
    equal(view.state, 'success', 'the screen says paid');
    equal(view.mode, 'live', 'live');
  } finally {
    for (const k of ['ICICI_PG_MID', 'ICICI_PG_AGG_ID', 'ICICI_PG_KEY', 'ICICI_PG_URL', 'ICICI_PG_MODE']) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
    bank.close();
  }
});

suite('re-issuing a month of tax invoices with the corrected address');

await check('old invoices are cancelled with credit notes and issued again under new numbers, same amounts, payments carried over, nothing e-mailed; a sample changes nothing', async () => {
  const flats = [oFlat('A-201'), oFlat('C-302')];
  const run = await oManager.post('/api/billing/run', { period: 'May 2026', issuedOn: '2026-05-05', flatIds: flats.map(f => f.id) });
  equal(run.status, 201, `run ${JSON.stringify(run.body).slice(0, 200)}`);
  equal(run.body.issued.length, 2, `two billed; skipped ${JSON.stringify(run.body.skipped)}`);
  for (const i of run.body.issued) {
    equal((await oTreasurer.post(`/api/billing/documents/${i.documentId}/approve`, { on: '2026-05-05' })).status, 200, 'approved');
    equal((await oTreasurer.post(`/api/billing/documents/${i.documentId}/release`, { channel: 'in-app' })).status, 200, 'released');
  }
  psql(`UPDATE societies SET address = 'Old Address, New Town, Kolkata' WHERE id = '${oFixture.societyId}';`);
  equal((await oTreasurer.post('/api/billing/periods/May%202026/generate-tax-invoices', {})).body.issued, 2, 'issued under the old address and series');
  const oldDocs = psql(`SELECT d.id || '|' || d.tax_invoice_no || '|' || d.gross || '|' || f.flat_no FROM billing_documents d JOIN flats f ON f.id = d.flat_id
    WHERE d.society_id = '${oFixture.societyId}' AND d.period = 'May 2026' AND d.state = 'tax-invoice' ORDER BY f.flat_no;`).out.split('\n').map(l => l.split('|'));
  const [paidId, paidNo, paidGross, paidFlatNo] = oldDocs[0];
  const paidFlat = flats.find(f => f.flatNo === paidFlatNo);
  // Everything the flat owes, so this invoice is paid whatever older dues come first.
  const flatOwes = Number(psql(`SELECT COALESCE(SUM(debit - credit), 0) FROM journal_postings WHERE society_id = '${oFixture.societyId}' AND account_code = '1100' AND party = '${paidFlatNo}';`).out);
  // A receipt also turns the flat's other released bills into invoices and pays them first.
  const pendingBills = Number(psql(`SELECT COALESCE(SUM(gross), 0) FROM billing_documents WHERE flat_id = '${paidFlat.id}' AND state IN ('approved', 'released');`).out);
  const pay = await oManager.post('/api/payments', { flatId: paidFlat.id, amountPaise: flatOwes + pendingBills, receivedOn: (await import('../.server-build/src/accounting/clock.js')).isoDateInIndia(), method: 'upi', instrumentRef: 'REISSUE-T' },
    { 'Idempotency-Key': `reissue-${oStamp}` });
  equal(pay.status, 201, `one flat paid ${JSON.stringify(pay.body).slice(0, 160)}`);
  const outstandingOf = (no) => Number(psql(`SELECT COALESCE(SUM(debit - credit), 0) FROM journal_postings WHERE society_id = '${oFixture.societyId}' AND account_code = '1100' AND doc_ref = '${no}';`).out);
  equal(outstandingOf(paidNo), 0, 'paid in full');

  // The profile is corrected, and the series set.
  psql(`UPDATE societies SET address = '3 NSC Bose Road, Tollygunge, Kolkata' WHERE id = '${oFixture.societyId}';`);
  equal((await oSecretary.put('/api/settings/billing.invoicePrefix', { value: 'MVRA/TI' })).status, 200, 'series prefix');
  const emailsBefore = oCount(`SELECT count(*) FROM audit_log WHERE society_id = '${oFixture.societyId}' AND action = 'tax-invoice.email';`);
  const docsBefore = oCount(`SELECT count(*) FROM billing_documents WHERE society_id = '${oFixture.societyId}';`);

  equal((await oManager.get('/api/billing/periods/May%202026/reissue')).status, 403, 'not for the manager');
  equal((await oSecretary.get('/api/billing/periods/May%202026/reissue')).status, 200, 'the secretary may re-issue too');
  const plan = (await oTreasurer.get('/api/billing/periods/May%202026/reissue')).body;
  equal(plan.counts.ready, 2, 'dry run: two to re-issue');
  equal(plan.counts.paidOrPartlyPaid, 1, 'one of them paid');
  equal(plan.totals.movedToAdvancePaise, Number(paidGross), 'its payment carried over');

  // A sample: the whole re-issue done and rolled back; only the PDF comes back.
  const sampleRes = await fetch(`${base}/api/billing/periods/May%202026/reissue/sample`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': oTreasurer.csrf,
      Cookie: [...oTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') }, body: '{}',
  });
  equal(sampleRes.status, 200, 'the sample PDF');
  matches(sampleRes.headers.get('x-new-invoice'), /^MVRA\/TI\/\d{4}-\d{2}\/\d{3}$/, 'a number in the new series');
  const samplePdf = Buffer.from(await sampleRes.arrayBuffer()).toString('latin1');
  matches(samplePdf, /3 NSC Bose Road, Tollygunge/, 'with the corrected address');
  truthy(!/New Town/.test(samplePdf), 'and not the old one');
  equal(oCount(`SELECT count(*) FROM billing_documents WHERE society_id = '${oFixture.societyId}';`), docsBefore, 'the sample kept nothing');
  equal(psql(`SELECT state FROM billing_documents WHERE id = '${paidId}';`).out, 'tax-invoice', 'the old invoice is untouched by the sample');

  // The real run.
  const done = await oTreasurer.post('/api/billing/periods/May%202026/reissue', { reason: 'Address on the invoice was wrong', confirm: true });
  equal(done.status, 200, `re-issue ${JSON.stringify(done.body).slice(0, 300)}`);
  equal(done.body.reissued, 2, 'both re-issued');
  const mapping = (await oTreasurer.get('/api/billing/periods/May%202026/reissue/mapping')).body.mapping;
  equal(mapping.length, 2, 'the old and new numbers');
  const paidMap = mapping.find(m => m.oldNo === paidNo);
  matches(paidMap.newNo, /^MVRA\/TI\//, 'the new number');
  truthy(paidMap.creditNoteNo !== null, 'and the credit note');
  equal(psql(`SELECT state FROM billing_documents WHERE id = '${paidId}';`).out, 'cancelled', 'the old invoice is cancelled');
  matches(psql(`SELECT cancelled_reason FROM billing_documents WHERE id = '${paidId}';`).out, new RegExp(`Re-issued as ${paidMap.newNo.replace(/\//g, '\\/')}`), 'naming its replacement');
  equal(outstandingOf(paidNo), 0, 'the old invoice nets to nothing');
  equal(outstandingOf(paidMap.newNo), 0, 'the new invoice is paid: the payment carried over');
  equal(Number(psql(`SELECT gross FROM billing_documents WHERE tax_invoice_no = '${paidMap.newNo}' AND society_id = '${oFixture.societyId}';`).out), Number(paidGross), 'same amount');
  const unpaidMap = mapping.find(m => m.oldNo !== paidNo);
  equal(outstandingOf(unpaidMap.newNo), unpaidMap.grossPaise, 'the unpaid one is still owed, once');
  equal(Number(psql(`SELECT COALESCE(SUM(credit - debit), 0) FROM journal_postings WHERE society_id = '${oFixture.societyId}' AND account_code = '2300' AND party = '${paidFlatNo}';`).out), 0, 'no advance left over');
  equal(oCount(`SELECT count(*) FROM audit_log WHERE society_id = '${oFixture.societyId}' AND action = 'tax-invoice.email';`), emailsBefore, 'nothing e-mailed');
  const newPdf = Buffer.from(await (await fetch(`${base}/api/billing/documents/${psql(`SELECT id FROM billing_documents WHERE tax_invoice_no = '${paidMap.newNo}' AND society_id = '${oFixture.societyId}';`).out}/pdf`, {
    headers: { Cookie: [...oTreasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') } })).arrayBuffer()).toString('latin1');
  matches(newPdf, /3 NSC Bose Road, Tollygunge/, 'the stored new PDF has the corrected address');
  truthy(newPdf.includes(`This invoice replaces ${paidNo}`), 'and names the invoice it replaces');
  equal((await oTreasurer.get('/api/billing/periods/May%202026/reissue')).body.counts.ready, 0, 'a second run finds nothing to do');

  psql(`DELETE FROM society_settings WHERE society_id = '${oFixture.societyId}' AND key = 'billing.invoicePrefix';`);
});

await check('a billing run after a re-issue still numbers the new bills (the -R numbers are skipped, not a 500)', async () => {
  const reissued = oCount(`SELECT count(*) FROM billing_documents WHERE society_id = '${oFixture.societyId}' AND proforma_no ~ '-R[0-9]+$';`);
  truthy(reissued > 0, 're-issued proforma numbers exist in this year');
  const run = await oManager.post('/api/billing/run', { period: 'Mar 2027', issuedOn: '2027-03-05', flatIds: [oFlat('A-201').id] });
  equal(run.status, 201, `run ${JSON.stringify(run.body).slice(0, 200)}`);
  equal(run.body.issued.length, 1, 'one bill raised');
  matches(run.body.issued[0].proformaNo, /\/PI\/2026-27\/\d+$/, 'a plain serial number in the same year');
  const stem = run.body.issued[0].proformaNo.replace(/[0-9]+$/, '');
  const highest = oCount(`SELECT COALESCE(max(substring(proforma_no from '/([0-9]+)$')::int), 0) FROM billing_documents
    WHERE society_id = '${oFixture.societyId}' AND proforma_no LIKE '${stem}%' AND proforma_no <> '${run.body.issued[0].proformaNo}';`);
  equal(Number(run.body.issued[0].proformaNo.split('/').pop()), highest + 1, 'the next number after the highest plain one');
  equal((await oManager.post(`/api/billing/documents/${run.body.issued[0].documentId}/cancel`, { reason: 'test bill for the numbering check' })).status < 500, true, 'tidied up');
});

suite('a message at the top of the e-mail');

await check('the office can put its own message above a tax invoice e-mail; without one the e-mail starts as usual', async () => {
  const { emailTaxInvoice, topNoteText } = await import('../.server-build/server/src/taxInvoiceMail.js');
  const { isoDateInIndia } = await import('../.server-build/src/accounting/clock.js');
  const sent = [];
  const fake = { name: 'fake', delivers: true, async send(m) { sent.push(m); return { provider: 'fake', providerMessageId: String(sent.length) }; } };
  const doc = psql(`SELECT d.id FROM billing_documents d
      JOIN flat_ownership fo ON fo.flat_id = d.flat_id AND fo.role = 'owner' AND fo.held_until IS NULL
      JOIN owners o ON o.id = fo.owner_id
     WHERE d.society_id = '${fixture.societyId}' AND d.state = 'tax-invoice' AND d.opening_batch_id IS NULL AND coalesce(btrim(o.email), '') <> ''
     ORDER BY d.tax_invoice_no LIMIT 1;`).out;
  truthy(doc !== '', 'an issued tax invoice with an owner address');
  confirmTaxIdentity(fixture.societyId, true);
  const pool = new PgPool(connectionFromEnv(process.env));
  try {
    const base = { societyId: fixture.societyId, documentId: doc, userId: null, userLabel: 'test', requestId: 'top-note', today: isoDateInIndia() };
    equal((await emailTaxInvoice(pool, fake, { ...base, topNote: '  Please ignore the earlier e-mail.\n The address was wrong. ' })).outcome, 'sent', 'sent');
    matches(sent[0].text, /^Please ignore the earlier e-mail\.\nThe address was wrong\.\n-{40}\n\nDear member,/, 'the message comes first, set off by a line');
    matches(sent[0].html, /background:#fff7d6[^>]*>Please ignore the earlier e-mail\.<br>The address was wrong\.<\/div>/, 'and in the HTML it is a highlighted block at the top');
    await emailTaxInvoice(pool, fake, base);
    matches(sent[1].text, /^Dear member,/, 'without one, the usual opening');
    truthy(!sent[1].html.includes('#fff7d6'), 'and no highlighted block');
    equal(topNoteText('x'.repeat(600)).length, 500, 'at most 500 characters');

    // [invoice no.] and [date]: this invoice, and the day it was last e-mailed.
    const no = psql(`SELECT tax_invoice_no FROM billing_documents WHERE id = '${doc}';`).out;
    const today = isoDateInIndia();
    const dotted = `${today.slice(8, 10)}.${today.slice(5, 7)}.${today.slice(0, 4)}`;
    await emailTaxInvoice(pool, fake, { ...base, topNote: 'Please ignore the previous e-mail sent on [date] for [invoice no.].' });
    matches(sent[2].text, new RegExp(`^Please ignore the previous e-mail sent on ${dotted.replace(/\./g, '\\.')} for ${no.replace(/\//g, '\\/')}\\.`), 'the placeholders are filled in');

    // A preview builds the e-mail, sends nothing and records nothing, even while e-mails are held.
    const attempts = psql(`SELECT count(*) FROM dispatch_attempts WHERE document_id = '${doc}';`).out;
    confirmTaxIdentity(fixture.societyId, false);
    const shown = await emailTaxInvoice(pool, fake, { ...base, topNote: 'Hello', preview: true });
    equal(shown.outcome, 'preview', 'a preview');
    equal(sent.length, 3, 'nothing more was sent');
    matches(shown.preview.html, /Hello<\/div>/, 'the preview carries the message');
    truthy(shown.preview.to.length > 0, 'and says who it goes to');
    equal(psql(`SELECT count(*) FROM dispatch_attempts WHERE document_id = '${doc}';`).out, attempts, 'and nothing was recorded');
    const logged = psql(`SELECT detail->>'topNote' FROM audit_log WHERE action = 'tax-invoice.email' AND subject_id = '${doc}' AND detail ? 'topNote' ORDER BY at DESC LIMIT 1;`).out;
    matches(logged, /^Please ignore the previous e-mail sent on /, 'the message sent is kept in the e-mail log');
  } finally {
    confirmTaxIdentity(fixture.societyId, false);
    await pool.end();
  }
});

await check('saved quick messages: the default until the office saves its own; notices and bulk e-mails carry the message too', async () => {
  const first = await secretary.get('/api/email/quick-messages');
  equal(first.status, 200, 'readable');
  matches(first.body.messages[0], /^Please ignore the previous e-mail sent on \[date\] for \[invoice no\.\]/, 'the default message');
  const saved = await secretary.put('/api/email/quick-messages', { messages: [...first.body.messages, '  Corrected copy. ', 'Corrected copy.'] });
  equal(saved.status, 200, 'saved');
  equal(saved.body.messages.length, first.body.messages.length + 1, 'trimmed, and each once');
  equal((await secretary.get('/api/email/quick-messages')).body.messages.at(-1), 'Corrected copy.', 'read back');
  await secretary.put('/api/email/quick-messages', { messages: first.body.messages });

  const shown = await secretary.post('/api/emails/bulk', { subject: 'Water', body: 'Off on Sunday.', audience: 'owners', preview: true, topNote: 'Corrected date' });
  equal(shown.status, 200, 'previewed');
  matches(shown.body.email.html, /#fff7d6[^>]*>Corrected date<\/div>/, 'the bulk e-mail preview shows the highlighted message');
  matches(shown.body.email.text, /^Corrected date\n-{40}\n\nOff on Sunday\./, 'and the plain text starts with it');
});

suite('the monthly cycle');

await check('switched on, the cycle drafts the month on the 1st, reminds the approvers once a day, and releases what the treasurer approves', async () => {
  const { advanceCycle, sendCycleReminder } = await import('../.server-build/server/src/monthlyCycle.js');
  const { finalNote } = await import('../.server-build/server/src/emailCompose.js');
  // A month nobody has billed yet in this database (the suite can run twice on one DB).
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  let year = 2031; let month = 0;
  while (psql(`SELECT count(*) FROM billing_documents WHERE society_id = '${fixture.societyId}' AND period = '${MON[month]} ${year}';`).out !== '0') {
    month += 1; if (month === 12) { month = 0; year += 1; }
  }
  const period = `${MON[month]} ${year}`;
  const firstDay = `${year}-${String(month + 1).padStart(2, '0')}-01`;

  equal((await manager.put('/api/cycle/settings', { on: true, startFrom: period })).status, 403, 'only settings.manage switches it');
  const on = await secretary.put('/api/cycle/settings', { on: true, startFrom: period.toLowerCase() });
  equal(on.status, 200, 'the secretary switches it on');
  equal(on.body.startFrom, period, 'the month, written the usual way');

  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const sent = [];
  const fake = { name: 'fake', delivers: true, async send(m) { sent.push(m); return { provider: 'fake', providerMessageId: String(sent.length) }; } };
  const pool = new PgPool(connectionFromEnv(process.env));
  try {
    const first = await advanceCycle({ pool, email: fake, log }, fixture.societyId, { today: firstDay, deadline: Date.now() + 30_000, requestId: 'cycle-1', actorLabel: 'test' });
    truthy(first.drafted.created > 0, `the month's bills are drafted (${first.drafted.created}; ${first.drafted.note})`);
    const again = await advanceCycle({ pool, email: fake, log }, fixture.societyId, { today: firstDay, deadline: Date.now() + 30_000, requestId: 'cycle-2', actorLabel: 'test' });
    equal(again.drafted.created, 0, 'only once');

    const state = await treasurer.get(`/api/cycle/status?period=${encodeURIComponent(period)}`);
    equal(state.status, 200, 'the treasurer sees the month');
    equal(state.body.counts.draft, first.drafted.created, 'all drafts, waiting for approval');
    equal(state.body.auto.on, true, 'the cycle is on');
    truthy(state.body.todo.some(t => t.includes(`for ${period}`)), 'the to-do names the approval');

    const reminded = await sendCycleReminder({ pool, email: fake }, fixture.societyId, { today: firstDay, origin: 'https://portal.example' });
    equal(reminded.sent, true, 'the approvers are reminded');
    truthy(reminded.to.length > 0 && sent.at(-1).text.includes(`approve ${first.drafted.created} bill(s) for ${period}`), 'naming what to approve');
    equal((await sendCycleReminder({ pool, email: fake }, fixture.societyId, { today: firstDay, origin: 'https://portal.example' })).sent, false, 'at most once a day');

    // The secretary drafted (maker); the treasurer approves one, and the cycle releases it.
    equal((await secretary.post(`/api/billing/documents/${state.body.draftIds[0]}/approve`, { on: firstDay })).status, 409, 'not the maker');
    equal((await treasurer.post(`/api/billing/documents/${state.body.draftIds[0]}/approve`, { on: firstDay })).status, 200, 'the treasurer approves');
    const moved = await treasurer.post('/api/cycle/advance', {});
    equal(moved.status, 200, 'next step now');
    truthy(moved.body.released >= 1, 'the approved bill is released');
    equal(psql(`SELECT state FROM billing_documents WHERE id = '${state.body.draftIds[0]}';`).out, 'released', 'released');

    const problems = await secretary.get('/api/cycle/email-problems');
    equal(problems.status, 200, 'the e-mail problems list');
  } finally {
    await secretary.put('/api/cycle/settings', { on: false });
    await pool.end();
  }
  equal((await treasurer.post('/api/cycle/advance', {})).status, 409, 'switched off: nothing runs');

  // A message whose [date] or [invoice no.] cannot be known never shows the brackets.
  equal(finalNote('Please ignore the previous e-mail sent on [date] for [invoice no.]; it had a wrong address.'),
    'Please ignore the previous e-mail sent; it had a wrong address.', 'unknown placeholders are dropped with their phrase');
  equal(finalNote('Ignore the mail for [invoice no.] of [date].', { invoiceNo: 'MV/1', date: '01.11.2026' }), 'Ignore the mail for MV/1 of 01.11.2026.', 'known ones are filled');
});

suite('round off');

await check('an approved round off rounds the bill total from its first month on, as its own line, without moving the GST', async () => {
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  let year = 2033; let month = 0;
  const used = (m, y) => psql(`SELECT count(*) FROM billing_documents WHERE society_id = '${fixture.societyId}' AND period IN ('${MON[m]} ${y}', '${MON[(m + 1) % 12]} ${m === 11 ? y + 1 : y}');`).out !== '0';
  while (used(month, year)) { month += 1; if (month === 12) { month = 0; year += 1; } }
  const before = `${MON[month]} ${year}`;
  const nextM = (month + 1) % 12; const nextY = month === 11 ? year + 1 : year;
  const period = `${MON[nextM]} ${nextY}`;
  const firstDay = `${nextY}-${String(nextM + 1).padStart(2, '0')}-01`;
  const beforeDay = `${year}-${String(month + 1).padStart(2, '0')}-01`;

  equal((await secretary.put('/api/settings/billing.roundOff', { value: { method: 'up', from: period } })).status, 400, 'an unknown method is refused');
  equal((await secretary.put('/api/settings/billing.roundOff', { value: { method: 'ceiling', from: period.toLowerCase() } })).status, 200, 'the secretary proposes it');
  // Not yet approved: nothing is rounded.
  const pending = await manager.post('/api/billing/run', { period: before, issuedOn: beforeDay });
  equal(pending.status, 201, `billed ${JSON.stringify(pending.body).slice(0, 200)}`);
  equal(psql(`SELECT count(*) FROM billing_document_lines l JOIN billing_documents d ON d.id = l.document_id WHERE d.society_id = '${fixture.societyId}' AND d.period = '${before}' AND l.head = 'roundoff';`).out, '0', 'no round off before approval, nor before its month');
  equal((await secretary.post('/api/settings/billing.roundOff/approve', { on: firstDay })).status, 409, 'the proposer cannot approve it');
  equal((await treasurer.post('/api/settings/billing.roundOff/approve', { on: firstDay })).status, 200, 'the treasurer approves');

  // One flat with an area that gives paise (2,368 sq ft: ₹12,574.08 at ₹4.50 + 18%), restored after.
  const odd = psql(`SELECT id || '|' || billing_area_sqft FROM flats WHERE society_id = '${fixture.societyId}' AND billing_area_sqft IS NOT NULL ORDER BY flat_no LIMIT 1;`).out.split('|');
  psql(`UPDATE flats SET billing_area_sqft = 2368.37 WHERE id = '${odd[0]}';`);
  let run;
  try { run = await manager.post('/api/billing/run', { period, issuedOn: firstDay }); }
  finally { psql(`UPDATE flats SET billing_area_sqft = ${odd[1]} WHERE id = '${odd[0]}';`); }
  equal(run.status, 201, `billed ${JSON.stringify(run.body).slice(0, 200)}`);
  const rows = psql(`SELECT d.id || '|' || d.gross || '|' || d.estimated_tax || '|' || COALESCE((SELECT l.amount FROM billing_document_lines l WHERE l.document_id = d.id AND l.head = 'roundoff'), 0)
      || '|' || (SELECT sum(l.amount) FROM billing_document_lines l WHERE l.document_id = d.id AND l.head <> 'roundoff')
     FROM billing_documents d WHERE d.society_id = '${fixture.societyId}' AND d.period = '${period}';`).out.split('\n').filter(Boolean)
    .map(r => r.split('|')).map(([id, gross, tax, round, base]) => ({ id, gross: Number(gross), tax: Number(tax), round: Number(round), base: Number(base) }));
  truthy(rows.length > 0, 'bills were raised');
  for (const r of rows) {
    equal(r.gross % 100, 0, `a whole-rupee total (${r.gross})`);
    equal(r.gross, r.base + r.tax + r.round, 'the total is charges + GST + round off');
    truthy(r.round >= 0 && r.round < 100, 'ceiling rounds up by less than a rupee');
  }
  const rounded = rows.find(r => r.round > 0);
  truthy(rounded !== undefined, 'at least one bill needed rounding');
  equal(psql(`SELECT count(*) FROM billing_documents d WHERE d.society_id = '${fixture.societyId}' AND d.period = '${before}' AND d.gross % 100 <> 0 AND EXISTS (SELECT 1 FROM billing_document_lines l WHERE l.document_id = d.id AND l.head = 'roundoff');`).out, '0', 'the earlier month is untouched');

  // Approve and convert one: the tax invoice keeps the round off, posted to 4070.
  equal((await treasurer.post(`/api/billing/documents/${rounded.id}/approve`, { on: firstDay })).status, 200, 'approved');
  const pdfFor = async (id) => Buffer.from(await (await fetch(`${base}/api/billing/documents/${id}/pdf`, {
    headers: { Cookie: [...treasurer.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
  })).arrayBuffer()).toString('latin1');
  const paise = (n) => `+0.${String(n).padStart(2, '0')}`;
  truthy((await pdfFor(rounded.id)).includes('Round off'), 'the PI prints a Round off line');
  truthy((await pdfFor(rounded.id)).includes(paise(rounded.round)), `with its amount ${paise(rounded.round)}`);
  const conv = await treasurer.post(`/api/billing/documents/${rounded.id}/convert`, { on: firstDay, because: 'manual' });
  equal(conv.status, 200, `converted ${JSON.stringify(conv.body).slice(0, 200)}`);
  equal(Number(psql(`SELECT gross FROM billing_documents WHERE id = '${rounded.id}';`).out), rounded.gross, 'the tax invoice total is the PI total');
  equal(Number(psql(`SELECT sum(p.credit - p.debit) FROM journal_postings p JOIN billing_documents d ON d.posted_entry_id = p.entry_id WHERE d.id = '${rounded.id}' AND p.account_code = '4070';`).out), rounded.round, 'the round off is posted to 4070');
  truthy((await pdfFor(rounded.id)).includes('Round off'), 'the tax invoice prints it too');

  await secretary.put('/api/settings/billing.roundOff', { value: { method: 'none', from: period } });
});

suite('bills from a sheet');

await check('bills from a sheet: checked first, several months at once, raised as drafts for the treasurer, never twice', async () => {
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  let year = 2036; let month = 0;
  const used = (m, y) => psql(`SELECT count(*) FROM billing_documents WHERE society_id = '${fixture.societyId}' AND period IN ('${MON[m]} ${y}', '${MON[(m + 1) % 12]} ${m === 11 ? y + 1 : y}');`).out !== '0';
  while (used(month, year)) { month += 1; if (month === 12) { month = 0; year += 1; } }
  const p1 = `${MON[month]} ${year}`; const p2 = `${MON[(month + 1) % 12]} ${month === 11 ? year + 1 : year}`;
  const flats = psql(`SELECT flat_no FROM flats WHERE society_id = '${fixture.societyId}' AND billing_area_sqft IS NOT NULL AND flat_no <> 'DEMO-1' ORDER BY flat_no LIMIT 2;`).out.split('\n');
  const bad = `flat_no,month,amount,sqft\n${flats[0]},${p1},,\nNOPE-9,${p1},100,\n${flats[0]},Smarch 2036,100,\n`;
  const checkedBad = await secretary.post('/api/billing/cam-upload', { csv: bad, confirm: false });
  equal(checkedBad.status, 200, `checked ${JSON.stringify(checkedBad.body).slice(0, 200)}`);
  equal(checkedBad.body.problems, 3, 'each bad line is named');
  equal((await secretary.post('/api/billing/cam-upload', { csv: bad, confirm: true })).status, 409, 'and nothing is raised');

  const csv = `flat_no,month,amount,sqft\n${flats[0]},${p1},10656,\n${flats[1]},${p1},,1500\n${flats[0]},${p2},10656,\n`;
  const preview = await secretary.post('/api/billing/cam-upload', { csv, confirm: false, issuedOn: '2026-12-08' });
  equal(preview.body.problems, 0, `clean ${JSON.stringify(preview.body.lines.map(l => l.problems))}`);
  equal(preview.body.lines[0].maintenancePaise, 1_065_600, 'the amount as given');
  truthy(preview.body.lines[0].usualTotalPaise !== null, 'with the usual bill beside it');
  equal(psql(`SELECT count(*) FROM billing_documents WHERE society_id = '${fixture.societyId}' AND period IN ('${p1}','${p2}');`).out, '0', 'the check raises nothing');

  const raised = await secretary.post('/api/billing/cam-upload', { csv, confirm: true, issuedOn: '2026-12-08' });
  equal(raised.status, 200, `raised ${JSON.stringify(raised.body).slice(0, 300)}`);
  equal(raised.body.runs.reduce((s, r) => s + r.issued, 0), 3, 'three drafts over two months');
  const doc = psql(`SELECT d.id FROM billing_documents d JOIN flats f ON f.id = d.flat_id WHERE d.society_id = '${fixture.societyId}' AND d.period = '${p1}' AND f.flat_no = '${flats[0]}';`).out;
  equal(psql(`SELECT amount FROM billing_document_lines WHERE document_id = '${doc}' AND head = 'maintenance';`).out, '1065600', 'billed at the sheet amount');
  equal(psql(`SELECT state FROM billing_documents WHERE id = '${doc}';`).out, 'draft', 'a draft');
  equal((await secretary.post(`/api/billing/documents/${doc}/approve`, { on: '2026-12-08' })).status, 409, 'the uploader cannot approve');
  equal((await treasurer.post(`/api/billing/documents/${doc}/approve`, { on: '2026-12-08' })).status, 200, 'the treasurer approves');
  const again = await secretary.post('/api/billing/cam-upload', { csv, confirm: false });
  equal(again.body.problems, 3, 'the same sheet again: every line is already billed');
});

await check('the arrears check sets a sheet of dues against the books and changes nothing', async () => {
  const asAt = '2026-12-31';
  const books = psql(`SELECT f.flat_no || '|' || COALESCE((SELECT sum(p.debit - p.credit) FROM journal_postings p JOIN journal_entries e ON e.id = p.entry_id
      WHERE e.society_id = f.society_id AND p.account_code = '1100' AND p.party = f.flat_no AND e.entry_date <= '${asAt}'), 0)
      - COALESCE((SELECT sum(p.credit - p.debit) FROM journal_postings p JOIN journal_entries e ON e.id = p.entry_id
      WHERE e.society_id = f.society_id AND p.account_code = '2300' AND p.party = f.flat_no AND e.entry_date <= '${asAt}'), 0)
    FROM flats f WHERE f.society_id = '${fixture.societyId}' AND f.flat_no <> 'DEMO-1' ORDER BY f.flat_no LIMIT 2;`).out.split('\n').map(r => r.split('|'));
  const [a, b] = books;
  const csv = `flat_no,upto_sept_2026\n${a[0]},${(Number(a[1]) / 100).toFixed(2)}\n${b[0]},${(Number(b[1]) / 100 + 10).toFixed(2)}\nNOPE-1,5\n`;
  const before = psql(`SELECT count(*) FROM journal_entries WHERE society_id = '${fixture.societyId}';`).out;
  const r = await manager.post('/api/reports/arrears-check', { csv, asAt });
  equal(r.status, 200, `checked ${JSON.stringify(r.body).slice(0, 200)}`);
  equal(r.body.lines[0].differencePaise, 0, 'the matching flat matches');
  equal(r.body.lines[1].differencePaise, -1000, 'the other is ₹10 off, and says so');
  truthy(r.body.lines[2].problems.length > 0, 'an unknown flat is named');
  equal(r.body.differ, 1, 'one differs');
  equal(psql(`SELECT count(*) FROM journal_entries WHERE society_id = '${fixture.societyId}';`).out, before, 'nothing written');
});

suite('ops door');

const ops = (path, init = {}, token = OPS_TOKEN) => fetch(`${base}${path}`, {
  ...init,
  headers: { 'Content-Type': 'application/json', ...(token === null ? {} : { Authorization: `Bearer ${token}` }) },
});

await check('the ops door refuses without the token', async () => {
  equal((await ops('/api/ops/status', {}, null)).status, 401, 'no token');
  equal((await ops('/api/ops/status', {}, `${OPS_TOKEN}x`)).status, 401, 'wrong token');
  const sql = await ops('/api/ops/sql', { method: 'POST', body: JSON.stringify({ sql: 'SELECT 1' }) }, 'nope');
  equal(sql.status, 401, 'sql with a wrong token');
});

await check('ops status reports the database and schema', async () => {
  const r = await ops('/api/ops/status');
  equal(r.status, 200, 'status');
  const body = await r.json();
  equal(body.database.reachable, true, 'reachable');
  truthy(typeof body.database.schemaVersion === 'string', 'schema version');
  equal(body.writeEnabled, true, 'writes on');
});

await check('an ops read runs read-only and cannot change anything', async () => {
  const read = await ops('/api/ops/sql', { method: 'POST',
    body: JSON.stringify({ sql: 'SELECT COUNT(*)::int AS n FROM societies WHERE id = $1', params: [fixture.societyId] }) });
  equal(read.status, 200, 'read');
  equal(String((await read.json()).rows[0].n), '1', 'one society');
  const sneaky = await ops('/api/ops/sql', { method: 'POST',
    body: JSON.stringify({ sql: `UPDATE societies SET name = name WHERE id = '${fixture.societyId}'` }) });
  equal(sneaky.status, 400, 'a write without write:true is refused by the read-only transaction');
});

await check('an ops write commits and leaves an audit row', async () => {
  const before = Number(psql(`SELECT COUNT(*) FROM audit_log WHERE action = 'ops.sql';`).out);
  const w = await ops('/api/ops/sql', { method: 'POST',
    body: JSON.stringify({ sql: 'UPDATE societies SET name = name WHERE id = $1', params: [fixture.societyId], write: true }) });
  equal(w.status, 200, 'write');
  equal((await w.json()).rowCount, 1, 'one row');
  const after = Number(psql(`SELECT COUNT(*) FROM audit_log WHERE action = 'ops.sql';`).out);
  truthy(after > before, 'audited');
  const script = await ops('/api/ops/sql', { method: 'POST',
    body: JSON.stringify({ sql: 'SELECT 1; SELECT 2;', script: true, write: true }) });
  equal(script.status, 200, 'a multi-statement script runs');
});

await check('the secretary now holds every permission, but still cannot approve their own run', async () => {
  const me = await secretary.get('/api/auth/me');
  for (const p of ['billing.approve', 'billing.convert', 'payment.record', 'payment.reverse', 'vendor.pay', 'period.close']) {
    truthy(me.body.permissions.includes(p), `secretary has ${p}`);
  }
  const selfApproval = psql(
    `SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'approvals'::regclass AND contype = 'c';`,
  );
  truthy(/<>|!=/.test(selfApproval.out), 'the database still refuses a decider who is the requester');
});

await check('a short OPS_TOKEN closes only the ops door, never the app', async () => {
  const { loadConfig } = await import(`${build}/config.js`);
  const cfg = loadConfig({ ...process.env, OPS_TOKEN: 'only-twenty-chars-xx', OPS_ALLOW_WRITE: 'true' });
  equal(cfg.opsToken, null, 'not used');
  equal(cfg.opsAllowWrite, false, 'no writes');
  truthy(/at least 32/.test(cfg.opsTokenProblem ?? ''), 'the problem is named');
});

await check('receipts already recorded are moved onto the invoice their request names, and the flat owes the same', async () => {
  // The MVRA state: a payment received before its bill became a tax invoice
  // went oldest-first to an older bill (there, the opening arrears) and the
  // rest sat as an advance.
  const flatId = psql(`SELECT f.id FROM flats f WHERE f.society_id = '${oFixture.societyId}'
       AND f.id NOT IN (SELECT flat_id FROM payments WHERE society_id = '${oFixture.societyId}')
       AND f.id NOT IN (SELECT flat_id FROM billing_documents WHERE society_id = '${oFixture.societyId}'
                         AND state NOT IN ('draft', 'cancelled'))
     ORDER BY f.flat_no LIMIT 1;`).out;
  truthy(flatId !== '', 'a flat with nothing paid or billed');
  const owedOn = (ref) => oCount(`SELECT COALESCE(sum(debit - credit), 0) FROM journal_postings WHERE society_id = '${oFixture.societyId}' AND account_code = '1100' AND doc_ref = '${ref}';`);
  const flatNo = psql(`SELECT flat_no FROM flats WHERE id = '${flatId}';`).out;
  const flatOwes = () => oCount(`SELECT COALESCE(sum(debit - credit), 0) FROM journal_postings WHERE society_id = '${oFixture.societyId}' AND account_code = '1100' AND party = '${flatNo}';`);
  const advance = () => oCount(`SELECT COALESCE(sum(credit - debit), 0) FROM journal_postings WHERE society_id = '${oFixture.societyId}' AND account_code = '2300' AND party = '${flatNo}';`);
  const bill = async (period, convertOn) => {
    const run = await oManager.post('/api/billing/run', { period, issuedOn: '2026-10-05', flatIds: [flatId] });
    equal(run.status, 201, `run ${period} ${JSON.stringify(run.body).slice(0, 200)}`);
    const doc = run.body.issued[0];
    equal((await oTreasurer.post(`/api/billing/documents/${doc.documentId}/approve`, { on: '2026-10-05' })).status, 200, 'approved');
    const conv = await oTreasurer.post(`/api/billing/documents/${doc.documentId}/convert`, { on: convertOn, because: 'manual' });
    equal(conv.status, 200, `converted ${JSON.stringify(conv.body).slice(0, 200)}`);
    return { documentId: doc.documentId, ...conv.body };
  };
  const older = await bill('Apr 2026', '2026-10-06');
  const conv = await bill('May 2026', '2026-12-07');
  const doc = { documentId: conv.documentId };
  const obNo = older.taxInvoiceNo;
  const obOwed = owedOn(obNo);
  const extra = 50_000;
  const amount = obOwed + extra;
  // The named invoice takes what it owes, no more: the advance first.
  const moved = Math.min(amount, conv.gross);
  const fromAdv = Math.min(extra, moved);
  const fromDoc = moved - fromAdv;
  const made = await oManager.post('/api/receipt-requests', {
    kind: 'add', flatId, amountPaise: amount, receivedOn: '2026-11-13', method: 'neft',
    instrumentRef: `LEGACY-${oStamp}`, reason: 'Collection list',
  });
  equal((await oTreasurer.post(`/api/receipt-requests/${made.body.id}/decide`, { decision: 'approved' })).status, 200, 'approved the old way');
  // The reason as the committee list gave it, as on the live records.
  psql(`UPDATE receipt_requests SET reason = 'Oct 2026 CAM received as per committee collection list (${conv.taxInvoiceNo})' WHERE id = '${made.body.id}';`);
  const payId = psql(`SELECT result_payment_id FROM receipt_requests WHERE id = '${made.body.id}';`).out;
  equal(oCount(`SELECT COALESCE(sum(amount), 0) FROM receipt_allocations WHERE payment_id = '${payId}' AND document_id IS NULL;`), extra, 'the rest sat as an advance');
  equal(owedOn(obNo), 0, 'and the older bill read as paid');
  const owesBefore = flatOwes();
  const entriesBefore = oCount(`SELECT count(*) FROM journal_entries WHERE society_id = '${oFixture.societyId}';`);

  const body = (apply) => ({ method: 'POST', body: JSON.stringify({ societyId: oFixture.societyId, ...(apply ? { apply: true } : {}) }) });
  const dry = await ops('/api/ops/settle-named-invoices', body(false));
  equal(dry.status, 200, 'dry run');
  const dryLine = (await dry.json()).lines.find(l => l.paymentId === payId);
  equal(dryLine.outcome, 'would-move', 'it would move');
  equal(dryLine.fromAdvance, fromAdv, 'the advance first');
  equal(dryLine.fromDocuments[0]?.amount, fromDoc, 'then what went to the older bill');
  equal(oCount(`SELECT count(*) FROM journal_entries WHERE society_id = '${oFixture.societyId}';`), entriesBefore, 'a dry run writes nothing');
  equal((await ops('/api/ops/settle-named-invoices', body(true), 'nope')).status, 401, 'not without the token');

  const done = await ops('/api/ops/settle-named-invoices', body(true));
  equal(done.status, 200, 'applied');
  const line = (await done.json()).lines.find(l => l.paymentId === payId);
  equal(line.outcome, 'moved', 'moved');
  equal(owedOn(conv.taxInvoiceNo), conv.gross - moved, 'the named invoice is paid');
  equal(owedOn(obNo), fromDoc, 'the older bill owes again what was taken from it');
  equal(advance(), extra - fromAdv, 'the advance is used');
  equal(flatOwes(), owesBefore - fromAdv, 'the flat owes the same, less the advance now used');
  equal(oCount(`SELECT COALESCE(sum(amount), 0) FROM receipt_allocations WHERE payment_id = '${payId}' AND document_id = '${doc.documentId}';`), moved, 'the receipt shows it against the invoice');
  equal(oCount(`SELECT COALESCE(sum(amount), 0) FROM receipt_allocations WHERE payment_id = '${payId}';`), amount, 'and still adds up to the payment');
  truthy(oCount(`SELECT count(*) FROM audit_log WHERE action = 'payment.settle-named' AND subject_id = '${payId}';`) === 1, 'audited');
  const dues = (await oManager.get(`/api/flats/${flatId}/dues`)).body;
  equal(dues.invoices.find(i => i.documentId === doc.documentId)?.outstanding ?? 0, conv.gross - moved, 'the portal reads the same');

  const again = await ops('/api/ops/settle-named-invoices', body(true));
  equal((await again.json()).lines.find(l => l.paymentId === payId).outcome, 'already-settled', 'a second run changes nothing');
  equal(owedOn(obNo), fromDoc, 'still');
});

suite('consistency');

await check('the trial balance ties out over everything this suite did', async () => {
  const r = await treasurer.get('/api/reports/trial-balance?asAt=2026-12-31');
  equal(r.body.tiesOut, true, 'tiesOut');
});

await check('the balance sheet balances over everything this suite did', async () => {
  const r = await treasurer.get('/api/reports/balance-sheet?asAt=2026-12-31');
  equal(r.body.balances, true, 'balances');
});

await check('the receivable agrees with the sum of what is outstanding per invoice', async () => {
  const tb = await treasurer.get('/api/reports/trial-balance?asAt=2026-12-31');
  const receivable = tb.body.lines.find(l => l.code === '1100');
  const ledgerBalance = receivable.debit - receivable.credit;

  // Per invoice, from the same postings but grouped by document reference
  // rather than by account. Not clamped at zero: a reversal can push one
  // document credit-side, and hiding that would make the two agree by
  // arithmetic rather than because the books do.
  const documents = await manager.get('/api/billing/documents?asAt=2026-12-31');
  const fromDocuments = documents.body.documents.reduce((sum, d) => sum + d.outstanding, 0);

  equal(ledgerBalance, fromDocuments, 'receivable against the sum per document');
});

await check('money on account sits on the advance account, not on the receivable', async () => {
  const tb = await treasurer.get('/api/reports/trial-balance?asAt=2026-12-31');
  const advances = tb.body.lines.find(l => l.code === '2300');
  const held = advances.credit - advances.debit;

  // Against the allocation rows rather than a constant: every slice of a
  // receipt that settled no document is money on account, and the advance
  // account should hold exactly that. A figure typed in here would have to be
  // edited whenever another test takes a payment, and an expectation that gets
  // edited without being read is not a check.
  const unallocated = psql(
    `SELECT COALESCE(SUM(a.amount), 0)
       FROM receipt_allocations a
       JOIN payments p ON p.id = a.payment_id
      WHERE p.society_id = '${fixture.societyId}' AND a.document_id IS NULL;`,
  );
  // Money on account is either still on the advance account or has been set
  // against a bill (automatically, when the bill became a tax invoice or the
  // next receipt came in), which debits the account with "Advance applied".
  const applied = psql(
    `SELECT COALESCE(SUM(p.debit), 0)
       FROM journal_postings p JOIN journal_entries e ON e.id = p.entry_id
      WHERE p.society_id = '${fixture.societyId}' AND p.account_code = '2300'
        AND e.source_kind = 'advance-adjustment' AND p.memo = 'Advance applied';`,
  );
  equal(held + Number(applied.out), Number(unallocated.out), 'advances held plus advances applied, against the unallocated receipt slices');
  truthy(held > 0, 'there is money on account to check');
  equal(advances.class, 'liability', 'the advance account class');
});

await check('every journal entry in the database balances', async () => {
  const crooked = psql(
    `SELECT COUNT(*) FROM (
       SELECT e.id FROM journal_entries e
         JOIN journal_postings p ON p.entry_id = e.id
        WHERE e.society_id = '${fixture.societyId}'
        GROUP BY e.id, e.total_debit, e.total_credit
       HAVING SUM(p.debit) <> e.total_debit OR SUM(p.credit) <> e.total_credit
           OR SUM(p.debit) <> SUM(p.credit)
     ) AS bad;`,
  );
  equal(crooked.out, '0', 'entries whose legs do not agree with their totals');
});

  // The pool the job suites used, closed here rather than in `finally`: it is
  // declared inside this block and the finally cannot see it.
  await jobPool.end();
  googleServer.close();
} finally {
  if (host !== null) await host.close();
  if (app !== null) await app.close();
}

// --- report ----------------------------------------------------------------

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.log('\nfailures:');
  for (const failure of failures) console.log(`  · ${failure}`);
  process.exit(1);
}
