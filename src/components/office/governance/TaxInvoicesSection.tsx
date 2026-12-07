import { useState } from 'react';
import { formatRupees } from '../../../accounting/money';
import {
  approveTaxInvoices, generatePeriodTaxInvoices, reissuePlan, reissueSamplePdf, runReissue, listPeriodTaxInvoices, listTaxInvoiceQueue, resendTaxInvoice,
  previewPeriodTaxInvoiceEmail, sendPeriodTaxInvoices, type TaxInvoiceRequest,
} from '../../../api/office/governance';
import { TopNoteField } from './TopNoteField';
import type { OfficeContext } from '../types';
import { Badge, Button, Card, LoadState, inputClass, labelClass, todayInIndia, useLoad, useWrite } from './ui';

const EMAIL_TAG: Record<string, { label: string; tone: 'ok' | 'warn' | 'muted'; red?: boolean }> = {
  sent: { label: 'E-mailed', tone: 'ok' },
  failed: { label: 'E-mail failed', tone: 'warn', red: true },
  blocked: { label: 'E-mail blocked', tone: 'warn', red: true },
  'in-app': { label: 'In-app only', tone: 'muted' },
  none: { label: 'Not sent yet', tone: 'muted' },
};


/** The default quick message, for re-issued invoices. */
const REISSUE_NOTE = 'Please ignore the previous e-mail sent on [date] for [invoice no.]; it had a wrong address. Kindly use this corrected invoice. / ' +
  'कृपया [date] को भेजा गया पिछला ई-मेल अनदेखा करें; उसमें पता गलत था। कृपया यह सही चालान देखें।';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const currentPeriod = (): string => {
  const today = todayInIndia();
  return `${MONTHS[Number(today.slice(5, 7)) - 1]} ${today.slice(0, 4)}`;
};

/**
 * One month's tax invoices for every flat: how many are waiting, issued and
 * e-mailed; a button that issues all that are waiting, and one that e-mails
 * the ones nobody has been sent yet. Issuing and sending are two steps, so the
 * invoices can be looked at before any owner receives one.
 */
function PeriodTaxInvoices({ ctx }: { ctx: OfficeContext }) {
  const [period, setPeriod] = useState(currentPeriod());
  const [asked, setAsked] = useState(period);
  const [reviewing, setReviewing] = useState(false);
  const [topNote, setTopNote] = useState('');
  const month = useLoad(() => listPeriodTaxInvoices(ctx.client, asked), [ctx, asked]);
  const { busy, run } = useWrite(ctx, month.refresh);
  const mayIssue = ctx.can('billing.convert');
  const maySend = ctx.can('billing.release') || mayIssue;
  const data = month.data ?? undefined;
  const money = (paise: number): string => formatRupees(paise, { paise: true });
  const toSend = data === undefined ? [] : data.rows.filter(r => r.state === 'tax-invoice' && !r.emailed && r.emails.length > 0 && r.lastEmail !== 'in-app');
  const noEmail = data === undefined ? [] : data.rows.filter(r => r.emails.length === 0);

  const download = async (documentId: string): Promise<void> => {
    try {
      const blob = await ctx.client.pdf(`/api/billing/documents/${encodeURIComponent(documentId)}/pdf`);
      window.open(URL.createObjectURL(blob), '_blank', 'noopener');
    } catch (err) {
      ctx.toast(err instanceof Error ? err.message : 'The PDF could not be opened.', 'error');
    }
  };

  /** Sends in batches until none are left, after the explicit approval. */
  const approveAndSend = (): void => {
    if (data === undefined) return;
    void run('send', async () => {
      let attempted = 0;
      for (let round = 0; round < 20; round += 1) {
        const r = await sendPeriodTaxInvoices(ctx.client, data.period, topNote);
        attempted += r.attempted;
        if (r.remaining === 0 || r.attempted === 0) break;
      }
      setReviewing(false);
      return { attempted };
    }, x => `${(x as { attempted: number }).attempted} tax invoice e-mail${(x as { attempted: number }).attempted === 1 ? '' : 's'} attempted. Check each row for sent, failed or blocked.`);
  };

  return (
    <Card title="A month's tax invoices">
      <p className="text-xs text-[var(--mv-muted)] leading-relaxed">
        Three steps: look at the list, generate the tax invoices for every released bill, then review who gets them and
        approve the e-mails. Nothing is e-mailed before that approval. An issued tax invoice is never edited: a mistake is
        corrected with a credit or debit note. Bills already invoiced (for example on payment) are never issued twice.
      </p>
      <form className="flex flex-wrap items-end gap-2" onSubmit={e => { e.preventDefault(); setAsked(period.trim()); setReviewing(false); }}>
        <div>
          <label htmlFor="gov-period-ti" className={labelClass}>Month</label>
          <input id="gov-period-ti" className={inputClass} value={period} onChange={e => setPeriod(e.target.value)} placeholder="Oct 2026" />
        </div>
        <Button type="submit">Show</Button>
      </form>
      <LoadState loaded={month} empty="" isEmpty={false} />
      {data !== undefined && (
        <>
          <p className="text-sm">
            <strong>{data.period}</strong>: {data.counts.total} bills · {data.counts.issued} tax invoices already issued ·{' '}
            {data.counts.waiting} released and waiting for one · {data.counts.emailed} e-mailed ·{' '}
            {data.counts.b2b} B2B (owner GSTIN) · {data.counts.noEmail} without an e-mail address
            {data.counts.notReleased > 0 ? ` · ${data.counts.notReleased} not released yet` : ''}
          </p>
          {data.emailsHeld && (
            <p role="alert" className="text-xs text-amber-900 bg-amber-50 border border-amber-300 rounded-xl p-2">
              Tax invoice e-mails are held: the society's GSTIN, registration number and PAN have not been confirmed. Check
              them in Society profile, then tick "Tax identity confirmed" in Settings &amp; GST and have a second person approve it.
              You can still generate and look at the invoices.
            </p>
          )}
          {data.gst.chargeGst && !data.gst.approved && (
            <p role="alert" className="text-xs text-amber-900 bg-amber-50 border border-amber-300 rounded-xl p-2">
              The GST treatment has not been signed off, so no tax invoice can be issued yet. Approve it in Settings &amp; GST.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {mayIssue && (
              <Button tone="primary" disabled={busy !== null || data.counts.waiting === 0}
                onClick={() => {
                  if (!window.confirm(`Issue ${data.counts.waiting} tax invoice${data.counts.waiting === 1 ? '' : 's'} for ${data.period}? They are numbered and posted to the books, cannot be edited afterwards, and are NOT e-mailed by this step.`)) return;
                  void run('generate', async () => {
                    // In batches: each call stops well inside the time limit and says how many are left.
                    let issued = 0; let failed = 0; let alreadyIssued = 0; const results: Array<{ ok: boolean; error?: string }> = [];
                    for (let round = 0; round < 40; round += 1) {
                      const r = await generatePeriodTaxInvoices(ctx.client, data.period);
                      issued += r.issued; failed += r.failed; if (round === 0) alreadyIssued = r.alreadyIssued; results.push(...r.results);
                      if ((r.remaining ?? 0) === 0 || r.issued + r.failed === 0) break;
                    }
                    return { issued, failed, alreadyIssued, results };
                  }, x => {
                    const r = x as { issued: number; failed: number; alreadyIssued: number; results: Array<{ ok: boolean; error?: string }> };
                    return `${r.issued} tax invoice${r.issued === 1 ? '' : 's'} issued (${r.alreadyIssued} were already issued)` +
                      (r.failed > 0 ? `; ${r.failed} not issued: ${r.results.find(y => !y.ok)?.error ?? 'refused'}` : '.');
                  });
                }}>
                {busy === 'generate' ? 'Issuing…' : `Generate tax invoices (${data.counts.waiting})`}
              </Button>
            )}
            {maySend && (
              <Button disabled={busy !== null || toSend.length === 0 || data.emailsHeld} onClick={() => {
                const opening = !reviewing;
                setReviewing(opening);
                // Re-issued invoices (PI number ending -R1): start from the "ignore the earlier e-mail" message.
                if (opening && topNote === '' && toSend.some(r => /-R\d+$/.test(r.proformaNo))) setTopNote(REISSUE_NOTE);
              }}>
                {reviewing ? 'Close the review' : `Review e-mails to send (${toSend.length})`}
              </Button>
            )}
          </div>

          {reviewing && (
            <div className="rounded-xl border-2 border-[var(--mv-accent)] p-3 space-y-2">
              <p className="text-sm font-bold">These {toSend.length} tax invoices will be e-mailed, each to every address the owner has:</p>
              <ul className="text-xs divide-y divide-[var(--mv-border)] max-h-72 overflow-y-auto">
                {toSend.map(r => (
                  <li key={r.documentId} className="py-1.5 flex flex-wrap gap-x-3">
                    <strong>{r.flatNo}</strong><span className="font-mono">{r.taxInvoiceNo}</span>
                    <span>{money(r.grossPaise)}</span><span>{r.invoiceType}</span>
                    <span className="break-all text-[var(--mv-muted)]">{r.emails.join(', ')}</span>
                  </li>
                ))}
              </ul>
              <TopNoteField ctx={ctx} id="gov-ti-topnote" value={topNote} onChange={setTopNote}
                preview={() => previewPeriodTaxInvoiceEmail(ctx.client, data.period, topNote)} />
              <Button tone="primary" disabled={busy !== null} onClick={approveAndSend}>
                {busy === 'send' ? 'Sending…' : `Approve and send ${toSend.length} e-mail${toSend.length === 1 ? '' : 's'}`}
              </Button>
            </div>
          )}

          {noEmail.length > 0 && (
            <div className="rounded-xl border border-red-300 bg-red-50 p-3 text-xs text-red-900">
              <p className="font-bold">No e-mail address ({noEmail.length}): print or hand these over, or add an address in Flats &amp; owners.</p>
              <p className="mt-1">{noEmail.map(r => `${r.flatNo}${r.owner === null ? '' : ` (${r.owner})`}`).join(' · ')}</p>
            </div>
          )}

          {data.rows.length > 0 && (
            <ul className="divide-y divide-[var(--mv-border)]">
              {data.rows.map(r => (
                <li key={r.documentId} className="py-2 flex flex-col sm:flex-row sm:items-center gap-2 text-sm">
                  <div className="flex-1 min-w-0 break-words">
                    <strong>{r.flatNo}</strong> · {r.owner ?? 'owner not on record'} ·{' '}
                    <span className="font-mono">{r.taxInvoiceNo ?? r.proformaNo}</span> · {money(r.grossPaise)}
                    {r.state === 'tax-invoice' ? (r.paid ? ' · paid' : ' · unpaid') : ''} · {r.invoiceType}{r.gstin === null ? '' : ` (${r.gstin})`}
                    <span className={`block text-[11px] break-all ${r.emails.length === 0 ? 'text-red-700' : 'text-[var(--mv-muted)]'}`}>
                      {r.emails.length === 0 ? 'No e-mail address' : r.emails.join(', ')}
                    </span>
                  </div>
                  <Badge tone={r.state === 'tax-invoice' ? 'ok' : 'muted'}>
                    {r.state === 'tax-invoice'
                      ? (r.emailed ? 'Issued, e-mailed' : r.lastEmail === 'failed' || r.lastEmail === 'blocked' ? `Issued, e-mail ${r.lastEmail}` : 'Issued')
                      : r.state === 'released' ? 'Waiting' : 'Not released'}
                  </Badge>
                  {r.state === 'tax-invoice' && (
                    <Button onClick={() => void download(r.documentId)} aria-label={`Download PDF of ${r.taxInvoiceNo ?? 'tax invoice'}`}>PDF</Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </Card>
  );
}

/**
 * Re-issuing a month's tax invoices that went out with a wrong detail: each
 * old invoice is cancelled with a credit note and the same bill issued again
 * under a new number, payments carried over. A dry run first (counts and a
 * sample PDF that is not kept); nothing is e-mailed here.
 */
function ReissuePanel({ ctx }: { ctx: OfficeContext }) {
  const [period, setPeriod] = useState('Oct 2026');
  const [asked, setAsked] = useState<string | null>(null);
  const [reason, setReason] = useState('The association\'s address on the invoice was wrong');
  const plan = useLoad(() => (asked === null ? Promise.resolve(null) : reissuePlan(ctx.client, asked)), [ctx, asked]);
  const { busy, run } = useWrite(ctx, plan.refresh);
  const data = plan.data ?? undefined;
  const money = (paise: number): string => formatRupees(paise, { paise: true });
  if (!(ctx.can('billing.reissue') || (ctx.can('billing.cancel') && ctx.can('billing.convert')))) return null;

  const sample = async (): Promise<void> => {
    if (data === undefined || data === null) return;
    try {
      const blob = await reissueSamplePdf(ctx.client, data.period);
      window.open(URL.createObjectURL(blob), '_blank', 'noopener');
    } catch (err) {
      ctx.toast(err instanceof Error ? err.message : 'The sample could not be made.', 'error');
    }
  };

  const reissueAll = (): void => {
    if (data === undefined || data === null) return;
    if (!window.confirm(`Cancel ${data.counts.ready} tax invoices of ${data.period} with credit notes and issue them again under new numbers (${data.newSeries})? Payments move to the new invoices. Nothing is e-mailed. This cannot be undone.`)) return;
    void run('reissue', async () => {
      let reissued = 0; let failed = 0; let firstError: string | undefined;
      for (let round = 0; round < 20; round += 1) {
        const r = await runReissue(ctx.client, data.period, reason.trim());
        reissued += r.reissued; failed += r.failed;
        firstError ??= r.results.find(x => !x.ok)?.error;
        if (r.remaining === 0 || r.reissued === 0) break;
      }
      return { reissued, failed, firstError };
    }, x => {
      const r = x as { reissued: number; failed: number; firstError?: string };
      return `${r.reissued} re-issued` + (r.failed > 0 ? `; ${r.failed} not: ${r.firstError ?? 'refused'}` : '.');
    });
  };

  return (
    <Card title="Re-issue a month's tax invoices">
      <p className="text-xs text-[var(--mv-muted)] leading-relaxed">
        For invoices that went out with a wrong detail (such as the association's address). Each old invoice is cancelled with
        a credit note and the same bill is issued again under a new number, with the society profile as it is now. Money
        already paid moves to the new invoice. Same amounts. Nothing is e-mailed here: send the new invoices from the panel
        above when you are ready. Look at the dry run and the sample first.
      </p>
      <form className="flex flex-wrap items-end gap-2" onSubmit={e => { e.preventDefault(); setAsked(period.trim()); }}>
        <div>
          <label htmlFor="gov-reissue-period" className={labelClass}>Month</label>
          <input id="gov-reissue-period" className={inputClass} value={period} onChange={e => setPeriod(e.target.value)} />
        </div>
        <Button type="submit">Dry run</Button>
      </form>
      <LoadState loaded={plan} empty="" isEmpty={false} />
      {data !== undefined && data !== null && (
        <div className="space-y-2 text-sm">
          <p>
            <strong>{data.period}</strong>: {data.counts.found} old invoices found · <strong>{data.counts.ready} ready to re-issue</strong>{' '}
            ({money(data.totals.grossPaise)}) · {data.counts.paidOrPartlyPaid} paid or part-paid ({money(data.totals.movedToAdvancePaise)} carried over) ·{' '}
            {data.counts.leftAlone} left alone · new numbers from {data.newSeries}
          </p>
          {data.leftAlone.length > 0 && (
            <ul className="text-xs text-amber-900 bg-amber-50 border border-amber-300 rounded-xl p-2">
              {data.leftAlone.map(l => <li key={l.taxInvoiceNo}><strong>{l.flatNo}</strong> {l.taxInvoiceNo}: {l.why}</li>)}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy !== null || data.counts.ready === 0} onClick={() => void sample()}>Sample PDF (not kept)</Button>
          </div>
          <div>
            <label htmlFor="gov-reissue-reason" className={labelClass}>Reason (printed on the cancellation)</label>
            <input id="gov-reissue-reason" className={inputClass} value={reason} maxLength={300} onChange={e => setReason(e.target.value)} />
          </div>
          <Button tone="primary" disabled={busy !== null || data.counts.ready === 0 || reason.trim() === ''} onClick={reissueAll}>
            {busy === 'reissue' ? 'Re-issuing…' : `Re-issue ${data.counts.ready} invoices`}
          </Button>
          {data.done.length > 0 && (
            <div>
              <p className="text-xs font-bold mt-2">Old and new numbers ({data.done.length})</p>
              <a className="text-xs underline" href={`/api/billing/periods/${encodeURIComponent(data.period)}/reissue/mapping?format=csv`}>Download as CSV</a>
              <ul className="text-xs divide-y divide-[var(--mv-border)] max-h-64 overflow-y-auto">
                {data.done.map(m => (
                  <li key={m.oldNo} className="py-1 flex flex-wrap gap-x-3">
                    <strong>{m.flatNo}</strong><span className="font-mono">{m.oldNo}</span><span>→</span>
                    <span className="font-mono">{m.newNo}</span><span className="text-[var(--mv-muted)]">credit note {m.creditNoteNo ?? '-'}</span>
                    <span>{money(m.grossPaise)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

/**
 * Tax invoices waiting for the treasurer. In "approval" mode (Settings) a
 * payment leaves the proforma here instead of issuing the invoice. Approving
 * (one or many) numbers and posts the tax invoice, builds its PDF and e-mails
 * it to every address the owner has. What the mail service answered stays on
 * each issued invoice: a failed or blocked send shows red, with Resend.
 */
export function TaxInvoicesSection({ ctx }: { ctx: OfficeContext }) {
  const queue = useLoad(() => listTaxInvoiceQueue(ctx.client), [ctx]);
  const { busy, run } = useWrite(ctx, queue.refresh);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const mayApprove = ctx.can('billing.convert');
  const mayResend = ctx.can('billing.release') || mayApprove;
  const pending = queue.data?.pending ?? [];
  const recent = queue.data?.recent ?? [];

  const toggle = (id: string): void => setChosen(c => { const n = new Set(c); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allChosen = pending.length > 0 && pending.every(p => chosen.has(p.id));

  const approve = (ids: string[]): void => {
    if (ids.length === 0) return;
    void run('approve', async () => {
      const r = await approveTaxInvoices(ctx.client, ids);
      setChosen(new Set());
      return r;
    }, result => {
      const r = result as { approved: number; failed: number; results: Array<{ ok: boolean; error?: string; email?: string }> };
      const bad = r.results.filter(x => x.ok && (x.email === 'failed' || x.email === 'blocked')).length;
      const refused = r.results.find(x => !x.ok);
      return `${r.approved} tax invoice${r.approved === 1 ? '' : 's'} issued` +
        (bad > 0 ? `; ${bad} e-mail${bad === 1 ? '' : 's'} failed or blocked (marked red below)` : '') +
        (r.failed > 0 ? `; ${r.failed} not approved: ${refused?.error ?? 'refused'}` : '.');
    });
  };

  const download = async (documentId: string): Promise<void> => {
    try {
      const blob = await ctx.client.pdf(`/api/billing/documents/${encodeURIComponent(documentId)}/pdf`);
      window.open(URL.createObjectURL(blob), '_blank', 'noopener');
    } catch (err) {
      ctx.toast(err instanceof Error ? err.message : 'The PDF could not be opened.', 'error');
    }
  };

  const money = (paise: number): string => formatRupees(paise, { paise: true });

  const row = (r: TaxInvoiceRequest, issued: boolean) => {
    const tag = issued ? EMAIL_TAG[r.email?.state ?? 'none'] : null;
    return (
      <li key={r.id} className="py-2 flex flex-col sm:flex-row sm:items-center gap-2 text-sm">
        {!issued && mayApprove && (
          <input type="checkbox" className="w-4 h-4 accent-[var(--mv-accent)]" checked={chosen.has(r.id)} onChange={() => toggle(r.id)} aria-label={`Select ${r.proformaNo}`} />
        )}
        <div className="flex-1 min-w-0 break-words">
          <p>
            <strong>{r.flatNo}</strong> · {issued ? <span className="font-mono">{r.taxInvoiceNo}</span> : r.proformaNo} · {r.period}
            {' '}· bill {money(r.grossPaise)}
          </p>
          <p className="text-[11px] text-[var(--mv-muted)]">
            Paid {money(r.paidPaise)}{r.paidPaise < r.grossPaise ? ' (part payment)' : ''} on {r.paidOn} · receipt {r.receiptNos}
            {!issued && r.requestedBy !== null ? ` · recorded by ${r.requestedBy}` : ''}
          </p>
          {issued && r.email?.note != null && (
            <p className={`text-[11px] break-words ${tag?.red === true ? 'text-red-700' : 'text-[var(--mv-muted)]'}`}>{r.email.note}</p>
          )}
        </div>
        {tag !== null && (
          <span className={tag.red === true ? 'rounded-full ring-2 ring-red-500' : ''}>
            <Badge tone={tag.tone}>{tag.label}</Badge>
          </span>
        )}
        {issued && (
          <div className="flex flex-wrap gap-1">
            {mayResend && (
              <Button disabled={busy !== null} onClick={() => {
                const note = window.prompt('Message at the top of the e-mail (optional), e.g. "Please ignore the earlier e-mail":', '');
                if (note === null) return;
                void run(`resend:${r.id}`, () => resendTaxInvoice(ctx.client, r.documentId, note), x => (x as { note: string }).note);
              }}
                aria-label={`Resend ${r.taxInvoiceNo ?? 'tax invoice'}`}>Resend</Button>
            )}
            <Button onClick={() => void download(r.documentId)} aria-label={`Download PDF of ${r.taxInvoiceNo ?? 'tax invoice'}`}>Print / Download PDF</Button>
          </div>
        )}
      </li>
    );
  };

  return (
    <>
    <PeriodTaxInvoices ctx={ctx} />
    <ReissuePanel ctx={ctx} />
    <Card
      title="Tax invoices"
      actions={mayApprove && pending.length > 0 ? (
        <>
          <Button onClick={() => setChosen(allChosen ? new Set() : new Set(pending.map(p => p.id)))}>{allChosen ? 'Clear selection' : 'Select all'}</Button>
          <Button tone="primary" disabled={busy !== null || chosen.size === 0} onClick={() => approve([...chosen])}>
            {busy === 'approve' ? 'Approving…' : `Approve all selected (${chosen.size})`}
          </Button>
        </>
      ) : undefined}
    >
      <p className="text-xs text-[var(--mv-muted)] leading-relaxed">
        A payment (UPI, cash, bank) waits here until the treasurer approves it. Approving issues the next tax invoice
        number, posts it, and e-mails the PDF to every address the owner has. Whoever recorded the payment cannot approve
        it. Nothing already issued or posted is changed; a wrong invoice is corrected by a credit note.
      </p>
      <LoadState loaded={queue} empty="" isEmpty={false} />
      {queue.data?.available === false && (
        <p role="alert" className="text-xs text-amber-900 bg-amber-50 border border-amber-300 rounded-xl p-2">
          This needs database migration 017. Run docs/neon/017-apply.sql in Neon (societybooks) once.
        </p>
      )}
      {queue.data?.available === true && queue.data.mode === 'immediate' && (
        <p className="text-xs text-amber-900 bg-amber-50 border border-amber-300 rounded-xl p-2">
          Payments currently issue the tax invoice at once, with no approval and no e-mail. To use this queue, set
          "Tax invoice on payment" to <strong>approval</strong> in Settings &amp; GST.
        </p>
      )}
      {queue.data?.available === true && (
        <>
          <h4 className="text-[10px] font-bold uppercase tracking-wider text-[var(--mv-muted)]">Pending approval ({pending.length})</h4>
          {pending.length === 0
            ? <p className="text-xs text-[var(--mv-muted)]">Nothing is waiting.</p>
            : <ul className="divide-y divide-[var(--mv-border)]">{pending.map(r => row(r, false))}</ul>}
          <h4 className="text-[10px] font-bold uppercase tracking-wider text-[var(--mv-muted)]">Issued through this queue</h4>
          {recent.length === 0
            ? <p className="text-xs text-[var(--mv-muted)]">None yet.</p>
            : <ul className="divide-y divide-[var(--mv-border)]">{recent.map(r => row(r, true))}</ul>}
        </>
      )}
    </Card>
    </>
  );
}
