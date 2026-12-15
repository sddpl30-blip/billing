import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronUp, Clock, Copy, HelpCircle, Phone, Mail, Smartphone, X, XCircle } from 'lucide-react';
import type { ApiClient } from '../api/client';
import { EMAIL, PHONE } from '../policies/content';

/**
 * The resident's dues and the Pay button: on the home screen, mobile first.
 *
 * Paying is by UPI straight to the association's account (the UPI ID printed
 * on every bill), with the payee and the amount filled in by the UPI app link.
 * The portal cannot see the money arrive, so the resident then says "I have
 * paid" with the UPI reference; the office checks the bank and records the
 * receipt. Until it does, the screen says the payment is being confirmed and
 * asks them not to pay again. See server/src/residentPay.ts.
 */

interface PayItem { documentId: string; label: string; reference: string; amountPaise: number; dueOn: string }
interface PayState {
  flatId: string; flatNo: string; ownerName: string | null; isDemo: boolean;
  duePaise: number; advancePaise: number; items: PayItem[];
  upi: { id: string; payee: string } | null;
  help: { phone: string | null; email: string | null };
  pending: { ticketNo: string; amountPaise: number; reportedAt: string; reference: string | null } | null;
  lastReceipt: { receiptNo: string; amountPaise: number; receivedOn: string } | null;
  gateway?: { available: boolean; mode: 'uat' | 'live' | null; reason: string | null };
}

interface OnlineOrder {
  orderId: string; flatNo: string; state: 'created' | 'pending' | 'success' | 'failed'; mode: 'uat' | 'live';
  amountPaise: number; merchantTxnNo: string; gatewayTxnId: string | null; message: string | null; createdAt: string;
}

/** A bill opened from the e-mail's "Pay online" link: kept through sign-in. */
const PAY_KEY = 'mv.payDocument';
/** The order the bank has just sent the payer back about. */
const STATUS_KEY = 'mv.payStatus';
try {
  const back = new URLSearchParams(window.location.search).get('payStatus');
  if (back !== null && /^([0-9a-f-]{36}|unknown)$/i.test(back)) {
    sessionStorage.setItem(STATUS_KEY, back);
    const url = new URL(window.location.href);
    url.searchParams.delete('payStatus');
    window.history.replaceState(null, '', url.toString());
  }
} catch { /* no storage */ }
try {
  const asked = new URLSearchParams(window.location.search).get('pay');
  if (asked !== null && /^[0-9a-f-]{36}$/i.test(asked)) {
    sessionStorage.setItem(PAY_KEY, asked);
    const url = new URL(window.location.href);
    url.searchParams.delete('pay');
    window.history.replaceState(null, '', url.toString());
  }
} catch { /* no storage: the link still opens the portal, just not on the bill */ }

const rupees = (paise: number): string =>
  `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dateText = (iso: string): string => {
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00+05:30` : iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
};

function upiLink(state: PayState, amountPaise: number): string | null {
  if (state.upi === null) return null;
  const params = new URLSearchParams({
    pa: state.upi.id, pn: state.upi.payee, am: (amountPaise / 100).toFixed(2), cu: 'INR',
    tn: `Maintenance ${state.flatNo}`,
  });
  return `upi://pay?${params.toString()}`;
}

function HelpAndLinks() {
  return (
    <div className="pt-3 mt-3 border-t border-[var(--mv-border)] text-xs text-[var(--mv-muted)] space-y-2">
      <p className="flex items-center gap-1.5 font-semibold text-[var(--mv-ink)]"><HelpCircle className="w-4 h-4" aria-hidden /> Need help?</p>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {PHONE !== null && (
          <a href={`tel:${PHONE.replace(/\s/g, '')}`} className="flex items-center gap-1 underline"><Phone className="w-3.5 h-3.5" aria-hidden />{PHONE}</a>
        )}
        <a href={`mailto:${EMAIL}`} className="flex items-center gap-1 underline break-all"><Mail className="w-3.5 h-3.5" aria-hidden />{EMAIL}</a>
      </div>
      <p className="flex flex-wrap gap-x-3 gap-y-1">
        <a href="/terms" target="_blank" rel="noopener" className="underline">Terms and Conditions</a>
        <a href="/refund-policy" target="_blank" rel="noopener" className="underline">Refund and Cancellation</a>
        <a href="/privacy" target="_blank" rel="noopener" className="underline">Privacy Policy</a>
      </p>
    </div>
  );
}

type Step = 'pay' | 'report' | 'pending' | 'failed' | 'success' | 'online';

export function ResidentPay({ client, onError }: { client: ApiClient; onError?: (message: string) => void }) {
  const [state, setState] = useState<PayState | null>(null);
  const [open, setOpen] = useState(false);
  const [breakdown, setBreakdown] = useState(false);
  const [step, setStep] = useState<Step>('pay');
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [consent, setConsent] = useState(false);
  const [order, setOrder] = useState<OnlineOrder | null | 'unknown'>(null);

  const load = useCallback(async () => {
    try {
      const s = await client.get<PayState>('/api/pay');
      setState(s);
      return s;
    } catch {
      // An older server, or an account with no flat: no card at all.
      setState(null);
      return null;
    }
  }, [client]);

  useEffect(() => {
    void load().then(s => {
      if (s === null) return;
      let back: string | null = null;
      try { back = sessionStorage.getItem(STATUS_KEY); sessionStorage.removeItem(STATUS_KEY); } catch { /* none */ }
      if (back !== null) {
        setStep('online');
        setOpen(true);
        if (back === 'unknown') { setOrder('unknown'); return; }
        void watchOrder(back);
        return;
      }
      let asked: string | null = null;
      try { asked = sessionStorage.getItem(PAY_KEY); sessionStorage.removeItem(PAY_KEY); } catch { /* none */ }
      if (asked === null) return;
      const item = s.items.find(i => i.documentId === asked);
      openSheet(s, item?.amountPaise);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  /** Reads the order; while the bank has not settled it, asks again for a minute. */
  const watchOrder = async (orderId: string): Promise<void> => {
    for (let i = 0; i < 12; i += 1) {
      try {
        const o = await client.get<OnlineOrder>(`/api/pay/online/orders/${encodeURIComponent(orderId)}`);
        setOrder(o);
        if (o.state === 'success' || o.state === 'failed') { void load(); return; }
      } catch {
        setOrder('unknown');
        return;
      }
      await new Promise(r => setTimeout(r, 5000));
    }
  };

  const startOnline = async (): Promise<void> => {
    if (state === null) return;
    setBusy(true);
    setProblem(null);
    try {
      const r = await client.post<{ orderId: string; redirectUrl: string }>('/api/pay/online/order', { flatId: state.flatId, consent, amountPaise });
      window.location.assign(r.redirectUrl);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'The bank could not be reached. Please try again.';
      setProblem(message);
      onError?.(message);
      setBusy(false);
    }
  };

  const openSheet = (s: PayState, paise?: number): void => {
    setAmount(((paise ?? s.duePaise) / 100).toFixed(2));
    setReference('');
    setProblem(null);
    setStep(s.pending !== null ? 'pending' : 'pay');
    setOpen(true);
  };

  if (state === null) return null;
  const amountPaise = Math.round(Number(amount) * 100);
  const amountOk = Number.isFinite(amountPaise) && amountPaise >= 100;
  const earliestDue = state.items.map(i => i.dueOn).sort()[0];
  const link = amountOk ? upiLink(state, amountPaise) : null;

  const report = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      const r = await client.post<{ state: PayState }>('/api/pay/report', {
        flatId: state.flatId, amountPaise, ...(reference.trim() === '' ? {} : { reference: reference.trim() }),
      });
      setState(r.state);
      setStep('pending');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'That could not be sent. Please try again.';
      setProblem(message);
      onError?.(message);
    } finally {
      setBusy(false);
    }
  };

  const recheck = async (): Promise<void> => {
    setBusy(true);
    const s = await load();
    setBusy(false);
    if (s !== null && s.pending === null) setStep('success');
  };

  const copyUpi = async (): Promise<void> => {
    if (state.upi === null) return;
    try { await navigator.clipboard.writeText(state.upi.id); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { /* ignore */ }
  };

  const recentReceipt = state.lastReceipt !== null
    && Date.now() - new Date(`${state.lastReceipt.receivedOn}T00:00:00+05:30`).getTime() < 31 * 86_400_000;

  return (
    <>
      {/* The card on the home screen. */}
      <section aria-label="Aapka baaki" className="rounded-2xl border border-[var(--mv-border)] bg-[var(--mv-surface)] p-4 sm:p-5 shadow-sm">
        <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--mv-muted)]">Aapka baaki · Flat {state.flatNo}</p>
        {state.pending !== null ? (
          <div className="mt-2 space-y-3">
            <p className="flex items-start gap-2 text-sm text-amber-900 bg-amber-50 border border-amber-300 rounded-xl p-3">
              <Clock className="w-5 h-5 shrink-0" aria-hidden />
              <span>
                Your payment of <strong>{rupees(state.pending.amountPaise)}</strong> is being confirmed
                ({state.pending.ticketNo}). <strong>Please do not pay again.</strong>
              </span>
            </p>
            <button type="button" onClick={() => openSheet(state)} className="w-full min-h-[52px] rounded-xl border border-[var(--mv-border)] font-semibold">
              See status
            </button>
          </div>
        ) : state.duePaise > 0 ? (
          <div className="mt-1 space-y-3">
            <p className="text-3xl sm:text-4xl font-bold text-[var(--mv-ink)] font-mono">{rupees(state.duePaise)}</p>
            {earliestDue !== undefined && <p className="text-xs text-[var(--mv-muted)]">Please pay by {dateText(earliestDue)}</p>}
            <button
              type="button"
              onClick={() => openSheet(state)}
              className="w-full min-h-[56px] rounded-xl bg-[var(--mv-accent)] text-white text-lg font-bold shadow active:scale-[0.99]"
            >
              Pay {rupees(state.duePaise)}
            </button>
            <button type="button" onClick={() => setBreakdown(b => !b)} aria-expanded={breakdown}
              className="w-full flex items-center justify-center gap-1 text-sm text-[var(--mv-ink)] underline py-1">
              {breakdown ? 'Hide breakdown' : 'See breakdown'}
              {breakdown ? <ChevronUp className="w-4 h-4" aria-hidden /> : <ChevronDown className="w-4 h-4" aria-hidden />}
            </button>
            {breakdown && (
              <ul className="text-sm divide-y divide-[var(--mv-border)]">
                {state.items.map(i => (
                  <li key={i.documentId} className="py-2 flex justify-between gap-3">
                    <span className="min-w-0">
                      <span className="block">{i.label}</span>
                      <span className="block text-[11px] text-[var(--mv-muted)] break-all">{i.reference} · due {dateText(i.dueOn)}</span>
                    </span>
                    <span className="font-mono shrink-0">{rupees(i.amountPaise)}</span>
                  </li>
                ))}
                {state.advancePaise > 0 && (
                  <li className="py-2 flex justify-between gap-3 text-[var(--mv-muted)]">
                    <span>Less: advance already paid</span><span className="font-mono">-{rupees(state.advancePaise)}</span>
                  </li>
                )}
              </ul>
            )}
          </div>
        ) : (
          <div className="mt-2 space-y-1">
            <p className="flex items-center gap-2 text-lg font-bold text-emerald-800"><CheckCircle2 className="w-6 h-6" aria-hidden /> Nothing due. Thank you!</p>
            {recentReceipt && state.lastReceipt !== null && (
              <p className="text-xs text-[var(--mv-muted)]">
                Last payment {rupees(state.lastReceipt.amountPaise)} on {dateText(state.lastReceipt.receivedOn)}, receipt {state.lastReceipt.receiptNo}.
              </p>
            )}
          </div>
        )}
        <HelpAndLinks />
      </section>

      {/* The pay sheet: full screen on a phone, a dialog on a computer. */}
      {open && (
        <div role="dialog" aria-modal="true" aria-label="Pay" className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40">
          <div className="w-full sm:max-w-md max-h-[100dvh] overflow-y-auto bg-[var(--mv-surface)] text-[var(--mv-ink)] rounded-t-2xl sm:rounded-2xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-bold">
                {step === 'pay' ? `Pay for flat ${state.flatNo}`
                  : step === 'report' ? 'Tell us you have paid'
                  : step === 'pending' ? 'Payment being confirmed'
                  : step === 'failed' ? 'Payment not completed'
                  : step === 'online' ? (order === null || order === 'unknown' || order.state === 'pending' || order.state === 'created'
                    ? 'Payment is being confirmed' : order.state === 'success' ? 'Payment received' : 'Payment not completed')
                  : 'Payment received'}
              </h2>
              <button type="button" aria-label="Close" onClick={() => setOpen(false)} className="p-2 -m-2"><X className="w-5 h-5" aria-hidden /></button>
            </div>

            {step === 'pay' && (
              <>
                {state.isDemo && (
                  <p role="alert" className="text-sm text-amber-900 bg-amber-50 border border-amber-300 rounded-xl p-3">
                    {state.gateway?.available === true
                      ? 'Demo flat: only the bank test (UAT) payment below works. UPI and "I have paid" are off.'
                      : 'Demo flat: this shows the payment screens only. No money can be paid from here.'}
                  </p>
                )}
                <div>
                  <label htmlFor="pay-amount" className="text-xs font-semibold text-[var(--mv-muted)]">Amount</label>
                  <div className="mt-1 flex items-center rounded-xl border border-[var(--mv-border)] px-3">
                    <span className="text-xl font-bold">{'₹'}</span>
                    <input id="pay-amount" inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value.replace(/[^\d.]/g, ''))}
                      className="w-full bg-transparent px-2 py-3 text-2xl font-bold font-mono outline-none" />
                  </div>
                  {amountOk && amountPaise !== state.duePaise && state.duePaise > 0 && (
                    <p className="text-[11px] text-[var(--mv-muted)] mt-1">Your full dues are {rupees(state.duePaise)}.</p>
                  )}
                </div>
                <dl className="text-sm rounded-xl bg-[var(--mv-bg,transparent)] border border-[var(--mv-border)] divide-y divide-[var(--mv-border)]">
                  <div className="flex justify-between px-3 py-2"><dt>Amount</dt><dd className="font-mono">{amountOk ? rupees(amountPaise) : '-'}</dd></div>
                  <div className="flex justify-between px-3 py-2"><dt>Charges</dt><dd className="font-mono">{'₹'}0.00 <span className="text-[11px] text-[var(--mv-muted)]">(no charge for UPI)</span></dd></div>
                  <div className="flex justify-between px-3 py-2 font-bold"><dt>You pay</dt><dd className="font-mono">{amountOk ? rupees(amountPaise) : '-'}</dd></div>
                </dl>

                {state.gateway?.available === true && (
                  <div className="rounded-xl border-2 border-[var(--mv-accent)] p-3 space-y-2">
                    <p className="text-sm font-bold">Pay online through the bank (card, net banking, UPI)</p>
                    {state.gateway.mode === 'uat' && (
                      <p className="text-[11px] text-amber-900 bg-amber-50 border border-amber-300 rounded-lg p-2">
                        Bank test mode (UAT): the bank's test page, no real money moves.
                      </p>
                    )}
                    <p className="text-[11px] text-[var(--mv-muted)]">
                      You pay the amount above: your full dues are {rupees(state.duePaise)}, or less for a part payment (at least {'₹'}1).
                      It cannot be changed on the bank's page.
                    </p>
                    {amountOk && amountPaise > state.duePaise && (
                      <p role="alert" className="text-xs text-red-700">Online, you can pay up to your dues, {rupees(state.duePaise)}.</p>
                    )}
                    <label className="flex items-start gap-2 text-xs">
                      <input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} className="mt-0.5 w-4 h-4 accent-[var(--mv-accent)]" />
                      <span>I agree to the <a href="/terms" target="_blank" rel="noopener" className="underline">Terms</a> and the{' '}
                        <a href="/refund-policy" target="_blank" rel="noopener" className="underline">Refund Policy</a>.</span>
                    </label>
                    {problem !== null && <p role="alert" className="text-xs text-red-700">{problem}</p>}
                    <button type="button" disabled={!consent || busy || !amountOk || amountPaise > state.duePaise} onClick={() => void startOnline()}
                      className="w-full min-h-[56px] rounded-xl bg-[var(--mv-accent)] text-white text-lg font-bold disabled:opacity-50">
                      {busy ? 'Opening the bank…' : `Pay ${amountOk ? rupees(amountPaise) : ''} online`}
                    </button>
                  </div>
                )}

                {/* UPI first. */}
                {state.isDemo || state.upi === null || link === null ? (
                  <button type="button" disabled className="w-full min-h-[56px] rounded-xl bg-gray-300 text-gray-600 font-bold">
                    <span className="inline-flex items-center gap-2"><Smartphone className="w-5 h-5" aria-hidden />Pay with UPI app</span>
                  </button>
                ) : (
                  <a href={link} onClick={() => setTimeout(() => setStep('report'), 1500)}
                    className="flex items-center justify-center gap-2 w-full min-h-[56px] rounded-xl bg-[var(--mv-accent)] text-white text-lg font-bold">
                    <Smartphone className="w-5 h-5" aria-hidden />Pay with UPI app
                  </a>
                )}
                {state.upi !== null && (
                  <div className="text-xs text-[var(--mv-muted)] space-y-1">
                    <p>Opens GPay, PhonePe, Paytm or your bank app with the amount filled in. On a computer, pay to this UPI ID from your phone:</p>
                    <p className="flex items-center gap-2">
                      <span className="font-mono text-[var(--mv-ink)] break-all">{state.upi.id}</span>
                      <button type="button" onClick={() => void copyUpi()} className="shrink-0 inline-flex items-center gap-1 underline">
                        <Copy className="w-3.5 h-3.5" aria-hidden />{copied ? 'Copied' : 'Copy'}
                      </button>
                    </p>
                    <p>Payee: {state.upi.payee}. Other ways (bank transfer, cheque) are on your bill PDF.</p>
                  </div>
                )}
                {!state.isDemo && (
                  <div className="grid grid-cols-2 gap-2">
                    <button type="button" onClick={() => setStep('report')} className="min-h-[48px] rounded-xl border border-[var(--mv-border)] font-semibold">I have paid</button>
                    <button type="button" onClick={() => setStep('failed')} className="min-h-[48px] rounded-xl border border-[var(--mv-border)] font-semibold">Payment failed</button>
                  </div>
                )}
              </>
            )}

            {step === 'report' && (
              <>
                <p className="text-sm">So the office can match it with the bank, tell us the amount and the UPI reference (the 12-digit UTR in your UPI app).</p>
                <div>
                  <label htmlFor="pay-report-amount" className="text-xs font-semibold text-[var(--mv-muted)]">Amount paid</label>
                  <input id="pay-report-amount" inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value.replace(/[^\d.]/g, ''))}
                    className="mt-1 w-full rounded-xl border border-[var(--mv-border)] px-3 py-3 text-lg font-mono bg-transparent" />
                </div>
                <div>
                  <label htmlFor="pay-report-ref" className="text-xs font-semibold text-[var(--mv-muted)]">UPI reference / UTR (optional)</label>
                  <input id="pay-report-ref" inputMode="numeric" value={reference} maxLength={40} onChange={e => setReference(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[var(--mv-border)] px-3 py-3 font-mono bg-transparent" placeholder="e.g. 431234567890" />
                </div>
                {problem !== null && <p role="alert" className="text-sm text-red-700">{problem}</p>}
                <button type="button" disabled={busy || !amountOk} onClick={() => void report()}
                  className="w-full min-h-[56px] rounded-xl bg-[var(--mv-accent)] text-white text-lg font-bold disabled:opacity-60">
                  {busy ? 'Sending…' : 'Send to the office'}
                </button>
                <button type="button" onClick={() => setStep('pay')} className="w-full text-sm underline">Back</button>
              </>
            )}

            {step === 'pending' && state.pending !== null && (
              <div className="space-y-3 text-sm">
                <p className="flex items-start gap-2 text-amber-900 bg-amber-50 border border-amber-300 rounded-xl p-3">
                  <Clock className="w-6 h-6 shrink-0" aria-hidden />
                  <span><strong>Please do not pay again.</strong> The office is checking your payment of {rupees(state.pending.amountPaise)} with the bank.</span>
                </p>
                <p>Reported on {dateText(state.pending.reportedAt)} as {state.pending.ticketNo}
                  {state.pending.reference === null ? '' : `, UPI reference ${state.pending.reference}`}.
                  When it is confirmed your receipt is e-mailed to you and this screen shows it.</p>
                <button type="button" disabled={busy} onClick={() => void recheck()} className="w-full min-h-[48px] rounded-xl border border-[var(--mv-border)] font-semibold">
                  {busy ? 'Checking…' : 'Check again'}
                </button>
              </div>
            )}

            {step === 'failed' && (
              <div className="space-y-3 text-sm">
                <p className="flex items-start gap-2 text-red-800 bg-red-50 border border-red-200 rounded-xl p-3">
                  <XCircle className="w-6 h-6 shrink-0" aria-hidden />
                  <span>The payment did not go through. If no money left your account, you can try again.</span>
                </p>
                <p>If money was taken but the payment shows as failed, your bank usually returns it in 5 to 7 working days. Please do not pay again until you check; call or e-mail us below if you are unsure.</p>
                <button type="button" onClick={() => setStep('pay')} className="w-full min-h-[52px] rounded-xl bg-[var(--mv-accent)] text-white font-bold">Try again</button>
              </div>
            )}

            {step === 'online' && (
              <div className="space-y-3 text-sm">
                {order === 'unknown' ? (
                  <p className="flex items-start gap-2 text-amber-900 bg-amber-50 border border-amber-300 rounded-xl p-3">
                    <Clock className="w-6 h-6 shrink-0" aria-hidden />
                    <span>We could not match the bank's reply to a payment. <strong>Please do not pay again.</strong> Call or e-mail us below and we will check.</span>
                  </p>
                ) : order === null || order.state === 'pending' || order.state === 'created' ? (
                  <>
                    <p className="flex items-start gap-2 text-amber-900 bg-amber-50 border border-amber-300 rounded-xl p-3">
                      <Clock className="w-6 h-6 shrink-0" aria-hidden />
                      <span><strong>Please do not pay again.</strong> The bank is confirming your payment{order === null ? '' : ` of ${rupees(order.amountPaise)}`}. This page checks by itself.</span>
                    </p>
                    {order !== null && <p className="text-xs text-[var(--mv-muted)]">Reference {order.merchantTxnNo}</p>}
                  </>
                ) : order.state === 'success' ? (
                  <>
                    <p className="flex items-start gap-2 text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl p-3">
                      <CheckCircle2 className="w-6 h-6 shrink-0" aria-hidden />
                      <span><strong>Payment received</strong>: {rupees(order.amountPaise)}. Thank you.</span>
                    </p>
                    <p className="text-xs text-[var(--mv-muted)]">Reference {order.merchantTxnNo}{order.gatewayTxnId === null ? '' : `, bank reference ${order.gatewayTxnId}`}.
                      {order.mode === 'uat' ? ' Bank test mode: no real money moved and nothing is recorded in the accounts.' : ' It is recorded in the society\'s accounts and your dues above are updated.'}</p>
                  </>
                ) : (
                  <>
                    <p className="flex items-start gap-2 text-red-800 bg-red-50 border border-red-200 rounded-xl p-3">
                      <XCircle className="w-6 h-6 shrink-0" aria-hidden />
                      <span>The payment did not go through{order.message === null ? '' : `: ${order.message}`}.</span>
                    </p>
                    <p>No money was taken, or if it was, your bank returns it in 5 to 7 working days.</p>
                    <button type="button" onClick={() => setStep('pay')} className="w-full min-h-[52px] rounded-xl bg-[var(--mv-accent)] text-white font-bold">Try again</button>
                  </>
                )}
              </div>
            )}

            {step === 'success' && (
              <div className="space-y-3 text-sm">
                <p className="flex items-start gap-2 text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-xl p-3">
                  <CheckCircle2 className="w-6 h-6 shrink-0" aria-hidden />
                  <span><strong>Payment received.</strong> Thank you.</span>
                </p>
                {state.lastReceipt !== null && (
                  <p>{rupees(state.lastReceipt.amountPaise)} on {dateText(state.lastReceipt.receivedOn)}, receipt {state.lastReceipt.receiptNo}. The receipt is e-mailed to you.</p>
                )}
                <button type="button" onClick={() => setOpen(false)} className="w-full min-h-[48px] rounded-xl border border-[var(--mv-border)] font-semibold">Done</button>
              </div>
            )}

            <HelpAndLinks />
          </div>
        </div>
      )}
    </>
  );
}
