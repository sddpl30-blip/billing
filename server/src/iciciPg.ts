/**
 * The ICICI payment gateway (PayPhi, "pgpay"): the two calls we make and the
 * signature on everything.
 *
 * Configuration comes only from the environment, never from the repository
 * or the browser:
 *   ICICI_PG_MID      merchant id
 *   ICICI_PG_AGG_ID   aggregator id
 *   ICICI_PG_KEY      secure key (HMAC)
 *   ICICI_PG_URL      base, default https://pgpayuat.icici.bank.in (UAT)
 *   ICICI_PG_MODE     'uat' (default). 'live' is refused until it is built.
 *
 * WRITTEN WITHOUT THE BANK'S API DOCUMENT, from the platform's published
 * conventions. The parts to confirm against the document are marked
 * [confirm]. Every request and every answer is stored raw
 * (payment_gateway_events), so a difference shows up in UAT straight away.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export interface GatewayConfig {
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
  return {
    merchantId, aggregatorId, key, mode,
    baseUrl: ((env.ICICI_PG_URL ?? '').trim() || 'https://pgpayuat.icici.bank.in').replace(/\/$/, ''),
  };
}

/**
 * The secure hash: HMAC-SHA256, keyed with the secure key, over the values of
 * every non-empty field except secureHash, in the order of the field names,
 * joined with nothing; lower-case hex. [confirm]
 */
export function secureHash(fields: Record<string, unknown>, key: string): string {
  const text = Object.keys(fields)
    .filter(k => k !== 'secureHash' && fields[k] !== undefined && fields[k] !== null && String(fields[k]) !== '')
    .sort()
    .map(k => String(fields[k]))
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

export interface InitiateResult {
  readonly ok: boolean;
  readonly redirectUrl: string | null;
  readonly responseCode: string | null;
  readonly message: string | null;
  readonly request: Record<string, string>;
  readonly response: unknown;
}

/** initiateSale: the bank answers with where to send the payer. [confirm field names] */
export async function initiateSale(
  config: GatewayConfig,
  input: {
    merchantTxnNo: string; amountPaise: number; returnUrl: string; email: string;
    mobile?: string | null; name?: string | null; note?: string | null;
  },
): Promise<InitiateResult> {
  const request: Record<string, string> = {
    merchantId: config.merchantId,
    ...(config.aggregatorId === '' ? {} : { aggregatorID: config.aggregatorId }),
    merchantTxnNo: input.merchantTxnNo,
    amount: rupeesText(input.amountPaise),
    currencyCode: '356',
    payType: '0',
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
    const r = await fetch(`${config.baseUrl}/tsp/pg/api/v2/initiateSale`, {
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
  // R1000 is "request accepted". [confirm]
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

/** What a status answer, or the return to our site, says happened. [confirm codes] */
export function outcomeOf(fields: Record<string, unknown>): GatewayOutcome {
  const status = String(fields.txnStatus ?? '').toUpperCase();
  const code = String(fields.txnResponseCode ?? fields.responseCode ?? '');
  if (status === 'SUC' || status === 'SUCCESS') return 'success';
  if (status === 'REJ' || status === 'ERR' || status === 'FAIL' || status === 'FAILED') return 'failed';
  if (status === '' && (code === '0000' || code === '000')) return 'success';
  if (status === 'PEN' || status === 'PENDING' || status === 'INI' || code === '') return 'pending';
  if (status === '' && code !== '0000' && code !== '000' && code !== 'R1000') return 'failed';
  return 'pending';
}

/** STATUS on the command API: the bank's own word on an order. [confirm] */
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
    const r = await fetch(`${config.baseUrl}/tsp/pg/api/command`, {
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
