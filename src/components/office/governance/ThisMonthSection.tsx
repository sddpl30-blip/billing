import { useState } from 'react';
import {
  advanceCycle, approveBill, cycleStatus, editContact, listEmailProblems, resendBill, resendTaxInvoice, setAutoCycle,
  type CycleStatus, type EmailProblem,
} from '../../../api/office/governance';
import type { OfficeContext } from '../types';
import { Badge, Button, Card, LoadState, inputClass, labelClass, refusalOf, todayInIndia, useLoad } from './ui';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthOf = (iso: string): string => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;
const nextMonth = (iso: string): string => {
  const m = Number(iso.slice(5, 7));
  return m === 12 ? `Jan ${Number(iso.slice(0, 4)) + 1}` : `${MONTHS[m]} ${iso.slice(0, 4)}`;
};

type StepState = 'done' | 'pending' | 'blocked' | 'waiting';

interface Step {
  readonly title: string;
  readonly state: StepState;
  readonly detail: string;
  readonly who: string;
}

const TAG: Record<StepState, { label: string; tone: 'ok' | 'warn' | 'muted' }> = {
  done: { label: 'Done', tone: 'ok' },
  pending: { label: 'Your turn', tone: 'warn' },
  blocked: { label: 'Blocked', tone: 'warn' },
  waiting: { label: 'Automatic, later', tone: 'muted' },
};

/** The month's steps, in order, from the server's counts. */
function stepsOf(s: CycleStatus): Step[] {
  const c = s.counts;
  const live = c.total;
  const pastApproval = c.approved + c.released + c.taxInvoice;
  const out: Step[] = [];
  out.push({
    title: '1. Bills (PI) drafted',
    state: live > 0 ? 'done' : s.auto.on ? 'waiting' : 'pending',
    detail: live > 0 ? `${live} bill(s) for ${s.period}.` : s.auto.on ? `Drafted automatically on the 1st (from ${s.auto.startFrom ?? '—'}).` : 'Run the billing for this month (Billing screen), or switch on the monthly cycle below.',
    who: s.people.maker ?? s.auto.maker ?? 'maker',
  });
  out.push({
    title: '2. Approved by the Treasurer',
    state: live === 0 ? 'waiting' : c.draft === 0 ? 'done' : 'pending',
    detail: c.draft === 0 ? `${pastApproval} approved.` : `${c.draft} waiting for approval. Maker-checker: the Treasurer approves (not the person who drafted).`,
    who: s.people.approver ?? 'Treasurer',
  });
  out.push({
    title: '3. Released and e-mailed to owners',
    state: pastApproval === 0 ? 'waiting' : c.approved === 0 ? 'done' : s.auto.on ? 'pending' : 'pending',
    detail: c.approved === 0
      ? `${c.released + c.taxInvoice} released; ${c.proformaEmailed} e-mailed.`
      : `${c.approved} approved but not yet sent.${s.auto.on ? ' Press "Run next step now", or it goes by itself at 6 am.' : ' Release them from the Billing screen.'}`,
    who: s.auto.on ? 'automatic' : 'Secretary / Treasurer',
  });
  out.push({
    title: '4. Tax invoices issued (on payment, or on the due date)',
    state: c.released + c.taxInvoice === 0 ? 'waiting' : c.released === 0 ? 'done' : !s.checks.gstSignedOff ? 'blocked' : 'waiting',
    detail: `${c.taxInvoice} issued; ${c.released} not yet.` +
      (s.dueOn === null ? '' : ` Due date ${s.dueOn}: unpaid bills become tax invoices then${s.auto.on ? ', automatically' : ''}.`) +
      (!s.checks.gstSignedOff ? ' Blocked: the GST treatment is not signed off (Settings & GST).' : ''),
    who: s.auto.on ? 'automatic' : 'Treasurer',
  });
  out.push({
    title: '5. Tax invoices e-mailed',
    state: c.taxInvoice === 0 ? 'waiting' : c.taxInvoiceUnsent === 0 ? 'done' : !s.checks.taxIdentityConfirmed ? 'blocked' : 'pending',
    detail: `${c.taxInvoiceEmailed} e-mailed; ${c.taxInvoiceUnsent} not yet.` +
      (!s.checks.taxIdentityConfirmed ? ' Held until "Tax identity confirmed" is set and approved (Settings & GST).' : s.auto.on ? ' New ones go by themselves; re-issued ones go from Tax invoices → Review, with the message on top.' : ' Send from Tax invoices → Review e-mails.'),
    who: s.auto.on ? 'automatic' : 'Secretary / Treasurer',
  });
  out.push({
    title: '6. E-mail problems checked',
    state: c.problems === 0 ? 'done' : 'pending',
    detail: c.problems === 0 ? 'No bill e-mail of this month failed.' : `${c.problems} bill e-mail(s) did not reach the owner: fix the address below and resend.`,
    who: 'Secretary',
  });
  return out;
}

/**
 * "This month": every step of the month's billing in one list, who does it
 * and whether it is done; the switch that makes the routine steps run by
 * themselves; a button that does the next step now; and the bills whose
 * e-mail did not arrive, fixable on the spot.
 */
export function ThisMonthSection({ ctx }: { ctx: OfficeContext }) {
  const today = todayInIndia();
  const [period, setPeriod] = useState(monthOf(today));
  const [asked, setAsked] = useState(period);
  const loaded = useLoad(() => cycleStatus(ctx.client, asked), [ctx, asked]);
  const problems = useLoad(() => listEmailProblems(ctx.client), [ctx]);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [startFrom, setStartFrom] = useState(nextMonth(today));
  const s = loaded.data ?? undefined;

  const refresh = async (): Promise<void> => { await Promise.all([loaded.refresh(), problems.refresh()]); };

  const work = async (tag: string, job: () => Promise<string>): Promise<void> => {
    setBusy(tag);
    try { ctx.toast(await job(), 'info'); } catch (err) { ctx.toast(refusalOf(err), 'error'); }
    finally { setBusy(null); setProgress(null); await refresh(); }
  };

  /** "Next step": in batches until nothing is left, so no single request times out. */
  const runNow = (): Promise<string> => (async () => {
    let released = 0; let mailed = 0; let converted = 0; let tiMailed = 0; let drafted = 0; let note: string | null = null;
    for (let round = 0; round < 30; round += 1) {
      const r = await advanceCycle(ctx.client);
      released += r.released; mailed += r.proformaEmails.sent; converted += r.converted; tiMailed += r.taxInvoiceEmails.sent;
      drafted += r.drafted.created; note ??= r.drafted.note ?? r.notConverted[0]?.why ?? null;
      setProgress(`Working… ${released} released, ${mailed + tiMailed} e-mailed`);
      if (!r.moreToDo) break;
    }
    return `${drafted > 0 ? `${drafted} drafted; ` : ''}${released} released, ${mailed} bill e-mail(s), ${converted} tax invoice(s) issued, ${tiMailed} tax invoice e-mail(s).` + (note === null ? '' : ` Note: ${note}`);
  })();

  const approveAll = (): void => {
    if (s === undefined) return;
    if (!window.confirm(`Approve all ${s.draftIds.length} bill(s) for ${s.period}? Check the amounts on the Billing screen first.`)) return;
    void work('approve', async () => {
      let done = 0; let refused: string | null = null;
      for (const id of s.draftIds) {
        try { await approveBill(ctx.client, id, today); done += 1; setProgress(`Approving… ${done} of ${s.draftIds.length}`); }
        catch (err) { refused ??= refusalOf(err); }
      }
      let after = '';
      if (done > 0 && s.auto.on) after = ` ${await runNow()}`;
      return `${done} approved.` + (refused === null ? '' : ` Not approved: ${refused}`) + after;
    });
  };

  const switchCycle = (on: boolean): void => {
    const text = on
      ? `Switch on the monthly cycle from ${startFrom}?\n\nYou become the maker of the monthly drafts, so the Treasurer (someone else) approves them. Bills are drafted on the 1st, released and e-mailed once approved, and become tax invoices on payment or on the due date.`
      : 'Switch off the monthly cycle? Nothing more is drafted, released or e-mailed by itself.';
    if (!window.confirm(text)) return;
    void work('switch', async () => {
      const r = await setAutoCycle(ctx.client, on, on ? startFrom : undefined);
      return r.on ? `Monthly cycle on from ${r.startFrom}. Maker: ${r.maker}.` : 'Monthly cycle switched off.';
    });
  };

  return (
    <div className="space-y-5">
      <Card title="This month">
        <form className="flex flex-wrap items-end gap-2" onSubmit={e => { e.preventDefault(); setAsked(period.trim()); }}>
          <div>
            <label htmlFor="tm-period" className={labelClass}>Month</label>
            <input id="tm-period" className={inputClass} value={period} onChange={e => setPeriod(e.target.value)} placeholder="Nov 2026" />
          </div>
          <Button type="submit">Show</Button>
        </form>
        <LoadState loaded={loaded} empty="" isEmpty={false} />
        {s !== undefined && (
          <div className="mt-4 space-y-4">
            <ol className="space-y-2">
              {stepsOf(s).map(step => (
                <li key={step.title} className="rounded-xl border border-[var(--mv-border)] p-3 flex flex-col sm:flex-row sm:items-start gap-2">
                  <div className="flex-1 min-w-0">
                    <p className="font-bold text-sm">{step.title}</p>
                    <p className="text-xs text-[var(--mv-muted)] mt-0.5">{step.detail}</p>
                  </div>
                  <div className="flex items-center gap-2 text-xs">
                    <span className="text-[var(--mv-muted)]">{step.who}</span>
                    <Badge tone={TAG[step.state].tone}>{TAG[step.state].label}</Badge>
                  </div>
                </li>
              ))}
            </ol>

            <div className="flex flex-wrap gap-2">
              {ctx.can('billing.approve') && s.draftIds.length > 0 && (
                <Button tone="primary" disabled={busy !== null} onClick={approveAll}>
                  {busy === 'approve' ? (progress ?? 'Approving…') : `Approve ${s.draftIds.length} bill(s)`}
                </Button>
              )}
              {s.auto.on && (
                <Button tone={s.draftIds.length > 0 ? 'secondary' : 'primary'} disabled={busy !== null} onClick={() => { void work('run', runNow); }}>
                  {busy === 'run' ? (progress ?? 'Working…') : 'Run next step now'}
                </Button>
              )}
            </div>

            {s.todo.length > 0 && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
                <p className="font-bold">Waiting for a person</p>
                <ul className="list-disc ml-4 mt-1 space-y-0.5">{s.todo.map(t => <li key={t}>{t}</li>)}</ul>
              </div>
            )}

            <div className="rounded-xl border border-[var(--mv-border)] p-3 space-y-2 text-sm">
              <p className="font-bold">Monthly cycle: {s.auto.on ? `ON from ${s.auto.startFrom}` : 'OFF'}</p>
              <p className="text-xs text-[var(--mv-muted)]">
                {s.auto.on
                  ? `Maker: ${s.auto.maker ?? '—'}. Every morning at 6 am: drafts the month's bills on the 1st, releases and e-mails approved bills, issues tax invoices on the due date, e-mails them, and sends the Treasurer and Secretary one reminder for anything waiting.`
                  : 'Switch it on and the routine steps run by themselves every morning at 6 am. Approval stays with the Treasurer.'}
                {s.lastRun !== null && ` Last run: ${s.lastRun.at.slice(0, 16)}.`}
                {s.lastReminder !== null && ` Last reminder: ${s.lastReminder.at.slice(0, 16)}${s.lastReminder.detail?.to ? ` to ${s.lastReminder.detail.to.join(', ')}` : ''}.`}
              </p>
              {!s.checks.emailDelivers && <p className="text-xs text-red-700">No e-mail service is set up ({s.checks.emailProvider}): nothing can be e-mailed.</p>}
              {ctx.can('settings.manage') && (
                s.auto.on
                  ? <Button disabled={busy !== null} onClick={() => switchCycle(false)}>Switch off</Button>
                  : (
                    <div className="flex flex-wrap items-end gap-2">
                      <div>
                        <label htmlFor="tm-start" className={labelClass}>First month to bill automatically</label>
                        <input id="tm-start" className={inputClass} value={startFrom} onChange={e => setStartFrom(e.target.value)} />
                      </div>
                      <Button tone="primary" disabled={busy !== null} onClick={() => switchCycle(true)}>Switch on</Button>
                    </div>
                  )
              )}
            </div>
          </div>
        )}
      </Card>

      <Card title="E-mail problems">
        <p className="text-xs text-[var(--mv-muted)] mb-2">
          Bills whose last e-mail did not reach the owner (refused, on the block-list, or no address). Correct the address, then Resend.
          Addresses on the mail service&apos;s block-list are unblocked from Flats &amp; owners.
        </p>
        <LoadState loaded={problems} empty="No e-mail problems." isEmpty={(problems.data?.problems.length ?? 0) === 0} />
        <ul className="divide-y divide-[var(--mv-border)]">
          {(problems.data?.problems ?? []).map(p => <ProblemRow key={p.documentId} ctx={ctx} problem={p} onDone={refresh} />)}
        </ul>
      </Card>

      <ReportNowCard ctx={ctx} period={asked} />

      <Card title="Monthly checklist">
        <div className="grid md:grid-cols-2 gap-4 text-sm" data-testid="monthly-checklist">
          <div>
            <p className="text-xs font-bold uppercase tracking-wider text-[var(--mv-muted)] mb-1">Secretary (prepares)</p>
            <ol className="list-decimal ml-5 space-y-1">
              <li>By the 1st: check rates and GST in <strong>Rates</strong> / <strong>Settings &amp; GST</strong>; new owners and e-mails in <strong>Flats &amp; owners</strong>.</li>
              <li>1st: bills are drafted (automatically when the cycle is on), or upload them from <strong>Bills from a sheet</strong>.</li>
              <li>Bank statement or payment sheet: upload in <strong>Receipts</strong> → it goes to the Treasurer for approval.</li>
              <li>Clear the <strong>E-mail problems</strong> list (fix address → Resend).</li>
              <li>Read the report e-mails (who got it, who did not, why) and act on the &quot;not sent&quot; lines.</li>
            </ol>
          </div>
          <div>
            <p className="text-xs font-bold uppercase tracking-wider text-[var(--mv-muted)] mb-1">Treasurer (approves)</p>
            <ol className="list-decimal ml-5 space-y-1">
              <li>Check the drafts on the Billing screen, then press <strong>Approve</strong> here: bills are released and e-mailed.</li>
              <li><strong>Receipts</strong> → waiting for approval: check against the bank, then <strong>Approve all</strong>.</li>
              <li>Approve any setting or rate change waiting in <strong>Settings &amp; GST</strong> (you cannot approve your own).</li>
              <li>Tax invoices: issued on payment (and on the due date if that setting is on); e-mailed once &quot;Tax identity confirmed&quot; is approved.</li>
              <li>Month end: read the summary e-mail (billed, collected, still owed); compare with the bank.</li>
            </ol>
          </div>
        </div>
        <p className="text-xs text-[var(--mv-muted)] mt-2">Anything that changes money or the books needs two people: one prepares, a different one approves. A mistake on issued invoices: Tax invoices → Re-issue (dry run, sample, run).</p>
      </Card>
    </div>
  );
}

function ProblemRow({ ctx, problem, onDone }: { ctx: OfficeContext; problem: EmailProblem; onDone: () => Promise<void> }) {
  const [emails, setEmails] = useState(problem.emails ?? '');
  const [busy, setBusy] = useState(false);
  const act = async (fix: boolean): Promise<void> => {
    setBusy(true);
    try {
      if (fix) {
        await editContact(ctx.client, problem.flatId, { emails: emails.trim(), reason: `E-mail did not reach the owner (${problem.failure})` });
      }
      const r = problem.kind === 'tax-invoice'
        ? await resendTaxInvoice(ctx.client, problem.documentId)
        : await resendBill(ctx.client, problem.documentId);
      ctx.toast(r.note, 'info');
      await onDone();
    } catch (err) {
      ctx.toast(refusalOf(err), 'error');
    } finally { setBusy(false); }
  };
  const changed = emails.trim() !== (problem.emails ?? '').trim();
  return (
    <li className="py-2 text-sm space-y-1">
      <p><strong>{problem.flatNo}</strong> · {problem.owner ?? 'owner not on record'} · <span className="font-mono">{problem.reference}</span> · {problem.period}</p>
      <p className="text-xs text-red-700 break-words">{problem.failure === 'no-recipient' ? 'No e-mail address on record.' : problem.note}</p>
      <div className="flex flex-wrap gap-2 items-center">
        <input aria-label={`E-mail for ${problem.flatNo}`} className={`${inputClass} flex-1 min-w-[14rem]`} value={emails}
          onChange={e => setEmails(e.target.value)} placeholder="owner@example.com" />
        {ctx.can('member.manage') && changed && (
          <Button tone="primary" disabled={busy || emails.trim() === ''} onClick={() => { void act(true); }}>Save address and resend</Button>
        )}
        <Button disabled={busy} onClick={() => { void act(false); }}>{busy ? 'Sending…' : 'Resend'}</Button>
      </div>
    </li>
  );
}

/** Sends the committee's report e-mail (with CSV) for the month on demand. */
function ReportNowCard({ ctx, period }: { ctx: OfficeContext; period: string }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  if (!ctx.can('report.read')) return null;
  const send = async (kind: 'proforma' | 'tax-invoice' | 'month-end'): Promise<void> => {
    setBusy(true); setResult(null);
    try {
      const r = await ctx.client.post<{ sentTo: string[]; failed: string[] }>('/api/reports/email-now', { period, kind });
      setResult(r.sentTo.length > 0 ? `Sent to ${r.sentTo.join(', ')}.${r.failed.length > 0 ? ` Not sent to ${r.failed.join(', ')}.` : ''}` : `Not sent${r.failed.length > 0 ? ` (to ${r.failed.join(', ')})` : ''}.`);
    } catch (err) {
      setResult(refusalOf(err));
    } finally { setBusy(false); }
  };
  return (
    <Card title="Report e-mail">
      <p className="text-xs text-[var(--mv-muted)] mb-2">
        A report with a CSV (flat, owner, document no., amount, e-mail, status, reason) goes out after each run on its own.
        Send one now for {period}. The addresses are in Settings &amp; GST → Report e-mails.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy} onClick={() => { void send('proforma'); }}>E-mail PI report</Button>
        <Button disabled={busy} onClick={() => { void send('tax-invoice'); }}>E-mail tax invoice report</Button>
        <Button disabled={busy} onClick={() => { void send('month-end'); }}>E-mail month summary</Button>
      </div>
      {result !== null && <p className="text-xs mt-2" data-testid="report-now-result">{result}</p>}
    </Card>
  );
}
