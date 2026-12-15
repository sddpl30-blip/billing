/**
 * The ICICI payment gateway (PayPhi, "pgpay"): the two calls we make and the
 * signature on everything.
 *
 * Configuration comes only from the environment, never from the repository
 * or the browser:
 *   ICICI_PG_MID      merchant id
 *   ICICI_PG_AGG_ID   aggregator id
 *   ICICI_PG_KEY      secure key (HMAC)
 *   ICICI_PG_URL      the bank's host; optional (UAT https://pgpayuat.icici.bank.in,
 *                     live https://pgpay.icici.bank.in). Any path given is ignored.
 *   ICICI_PG_MODE     'uat' (default) or 'live' (real money; see onlinePay.ts).
 *
 * Follows ICICI's "Initiate Sale & Transaction APIs (UAT)" and the Gateway
 * Interface Specification v0.4: initiateSale (JSON, hash in the body),
 * STATUS on the command API (form, merchantTxnNo = originalTxnNo), the
 * return as a form POST, and the Payment Advice webhook. Every request and
 * every answer is stored raw (payment_gateway_events).
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export interface GatewayConfig {
  /** The API root: /tsp/pg/api on UAT, /pg/api in production (the bank's section 7). */
  readonly apiRoot: string;
  readonly merchantId: string;
  readonly aggregatorId: string;
  readonly key: string;
  readonly baseUrl: string;
  readonly mode: 'uat' | 'live';
}

export function gatewayConfig(env: Record<string, string | undefined> = process.env): GatewayConfig | null {
  const merchantId = (env.ICICI_PG_MID ?? '').trim();
  const aggregatorId = (env.ICICI_PG_AGG_ID ?? '').trim();
  const key = (env.ICICI_PG_KEY ?? '').trim();
  if (merchantId === '' || key === '') return null;
  const mode = (env.ICICI_PG_MODE ?? 'uat').trim() === 'live' ? 'live' : 'uat';
  // Only the host is used: the path is the code's (UAT /tsp/pg/api, live
  // /pg/api). A full API address pasted from the bank's mail works the same.
  const rawUrl = (env.ICICI_PG_URL ?? '').trim();
  let baseUrl = mode === 'live' ? 'https://pgpay.icici.bank.in' : 'https://pgpayuat.icici.bank.in';
  if (rawUrl !== '') {
    baseUrl = /^https?:\/\/[^/?#]+/i.exec(rawUrl)?.[0] ?? rawUrl.replace(/\/$/, '');
  }
  return { merchantId, aggregatorId, key, mode, baseUrl, apiRoot: `${baseUrl}${mode === 'live' ? '/pg/api' : '/tsp/pg/api'}` };
}

/**
 * The secure hash (the bank's section 2.1): HMAC-SHA256, keyed with the secure
 * key, over the values of every field except secureHash, in ascending order of
 * the field names, joined with nothing. Null and empty values are left out; a
 * nested object (udfFields) goes in as its JSON. Lower-case hex.
 */
export function secureHash(fields: Record<string, unknown>, key: string): string {
  const text = Object.keys(fields)
    .filter(k => k !== 'secureHash' && fields[k] !== undefined && fields[k] !== null && String(fields[k]) !== '')
    .sort()
    .map(k => (typeof fields[k] === 'object' ? JSON.stringify(fields[k]) : String(fields[k])))
    .join('');
  return createHmac('sha256', key).update(text, 'utf8').digest('hex');
}

export function hashMatches(fields: Record<string, unknown>, key: string): boolean {
  const given = String(fields.secureHash ?? '').toLowerCase();
  const expected = secureHash(fields, key);
  if (given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

/** yyyyMMddHHmmss in India. */
export function txnDate(now: Date = new Date()): string {
  const india = new Date(now.getTime() + 330 * 60_000);
  return india.toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

export const rupeesText = (paise: number): string => (paise / 100).toFixed(2);

/**
 * The customer e-mail as the bank will take it. The spec allows special
 * characters only "on confirmation", so a "+tag" (name+tag@gmail.com, which
 * delivers to name@gmail.com anyway) is dropped, and an address still holding
 * anything but letters, digits, dot, hyphen and underscore gives way to the
 * fallback (the association's own address).
 */
export function bankSafeEmail(email: string, fallback: string | null): string | null {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf('@');
  if (at > 0) {
    const local = trimmed.slice(0, at).replace(/\+.*$/, '');
    const candidate = `${local}@${trimmed.slice(at + 1)}`;
    if (/^[a-z0-9._-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(candidate) && candidate.length <= 48) return candidate;
  }
  return fallback;
}

export interface InitiateResult {
  readonly ok: boolean;
  readonly redirectUrl: string | null;
  readonly responseCode: string | null;
  readonly message: string | null;
  readonly request: Record<string, string | number>;
  readonly response: unknown;
}

/** initiateSale (section 1.1): the bank answers with where to send the payer. */
export async function initiateSale(
  config: GatewayConfig,
  input: {
    merchantTxnNo: string; amountPaise: number; returnUrl: string; email: string;
    mobile?: string | null; name?: string | null; note?: string | null;
  },
): Promise<InitiateResult> {
  const request: Record<string, string | number> = {
    merchantId: config.merchantId,
    ...(config.aggregatorId === '' ? {} : { aggregatorID: config.aggregatorId }),
    merchantTxnNo: input.merchantTxnNo,
    amount: rupeesText(input.amountPaise),
    currencyCode: '356',
    payType: 0,
    customerEmailID: input.email,
    transactionType: 'SALE',
    returnURL: input.returnUrl,
    txnDate: txnDate(),
    ...(input.mobile ? { customerMobileNo: input.mobile.replace(/\D/g, '').slice(-10) } : {}),
    ...(input.name ? { customerName: input.name.slice(0, 60) } : {}),
    ...(input.note ? { addlParam1: input.note.slice(0, 40) } : {}),
  };
  const body = { ...request, secureHash: secureHash(request, config.key) };
  let response: unknown = null;
  try {
    const r = await fetch(`${config.apiRoot}/v2/initiateSale`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await r.text();
    try { response = JSON.parse(text); } catch { response = { raw: text.slice(0, 2000), httpStatus: r.status }; }
  } catch (err) {
    return { ok: false, redirectUrl: null, responseCode: null, message: `The bank could not be reached: ${err instanceof Error ? err.message : 'error'}`, request, response };
  }
  const res = (response ?? {}) as Record<string, unknown>;
  const code = typeof res.responseCode === 'string' ? res.responseCode : null;
  const redirect = typeof res.redirectURI === 'string' ? res.redirectURI : null;
  const ctx = typeof res.tranCtx === 'string' ? res.tranCtx : null;
  // R1000: request accepted (the bank's section 4.1).
  const ok = code === 'R1000' && redirect !== null && ctx !== null;
  return {
    ok,
    redirectUrl: ok ? `${redirect}${redirect.includes('?') ? '&' : '?'}tranCtx=${encodeURIComponent(ctx as string)}` : null,
    responseCode: code,
    message: typeof res.respDescription === 'string' ? res.respDescription : typeof res.responseMessage === 'string' ? res.responseMessage : null,
    request,
    response,
  };
}

export type GatewayOutcome = 'success' | 'failed' | 'pending';

/**
 * What a status answer, or the return to our site, says happened. On a status
 * answer txnStatus decides (SUC, REJ, ERR; REQ is still in process). Without
 * one (the return form, the advice), 0 / 00 / 000 / 0000 is success, and
 * P0030 (awaiting the payer), U1000 (pending) and R1000 (accepted) are still
 * pending, never failed (the bank's FAQ 9). Anything else is a failure.
 */
const SUCCESS_CODES = new Set(['0', '00', '000', '0000']);
const PENDING_CODES = new Set(['P0030', 'U1000', 'R1000', 'REQ', '']);

export function outcomeOf(fields: Record<string, unknown>): GatewayOutcome {
  const status = String(fields.txnStatus ?? '').toUpperCase();
  if (status === 'SUC') return 'success';
  if (status === 'REJ' || status === 'ERR') return 'failed';
  if (status !== '') return 'pending';
  const code = String(fields.txnResponseCode ?? fields.responseCode ?? '').toUpperCase();
  if (SUCCESS_CODES.has(code)) return 'success';
  if (PENDING_CODES.has(code)) return 'pending';
  return 'failed';
}

/** STATUS on the command API (spec 12.1): the bank's own word on an order. merchantTxnNo is the original's. */
export async function statusCheck(
  config: GatewayConfig, merchantTxnNo: string,
): Promise<{ outcome: GatewayOutcome; fields: Record<string, unknown>; verified: boolean; error: string | null }> {
  const request: Record<string, string> = {
    merchantId: config.merchantId,
    ...(config.aggregatorId === '' ? {} : { aggregatorID: config.aggregatorId }),
    merchantTxnNo,
    originalTxnNo: merchantTxnNo,
    transactionType: 'STATUS',
  };
  const signed: Record<string, string> = { ...request, secureHash: secureHash(request, config.key) };
  const form = Object.entries(signed).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  try {
    const r = await fetch(`${config.apiRoot}/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form,
      signal: AbortSignal.timeout(20_000),
    });
    const text = await r.text();
    let fields: Record<string, unknown>;
    try { fields = JSON.parse(text) as Record<string, unknown>; } catch { fields = { raw: text.slice(0, 2000), httpStatus: r.status }; }
    const verified = typeof fields.secureHash === 'string' ? hashMatches(fields, config.key) : false;
    return { outcome: outcomeOf(fields), fields, verified, error: null };
  } catch (err) {
    return { outcome: 'pending', fields: {}, verified: false, error: err instanceof Error ? err.message : 'error' };
  }
}
