import { useState } from 'react';
import { formatRupees } from '../../../accounting/money';
import { ARREARS_LABEL_DEFAULT, arrearsLabel } from '../../../accounting/billLabel';
import { gstOnContribution } from '../../../accounting/transactions';
import { approveSetting, listSettings, putSetting, type Setting } from '../../../api/office/governance';
import type { OfficeContext } from '../types';
import {
  Badge, Button, Card, FormDialog, LoadState, inputClass, labelClass, todayInIndia,
  useLoad, useWrite,
} from './ui';

const GST = 'gst.treatment';
const FUNDS_THROUGH_INCOME = 'accounting.sinkingFundThroughIncome';
/** The statutory per-member exemption the server applies when none is named. */
const DEFAULT_THRESHOLD_RUPEES = 7500;

/** What the screen knows about each setting the server reads. */
const KNOWN: Record<string, { label: string; treatment: boolean; help: string }> = {
  [GST]: {
    label: 'GST treatment', treatment: true,
    help: 'Whether maintenance carries GST, at what rate, the per-member monthly exemption, whether the sinking fund is taxed too, and whether CGST and SGST are rounded to the rupee. Billing refuses to issue a tax invoice that charges an unapproved treatment.',
  },
  [FUNDS_THROUGH_INCOME]: {
    label: 'Sinking fund through income', treatment: true,
    help: 'When on, fund contributions are credited to income and appropriated later instead of to the fund directly. While on and unapproved, nothing that credits a fund can be posted.',
  },
  'billing.invoicePrefix': { label: 'Invoice prefix', treatment: false, help: 'Capital letters, digits, hyphens and slashes. With a slash, one gapless series runs for the financial year: "MVRA/TI" numbers the invoices MVRA/TI/2026-27/001, 002 and so on. Without a slash the earlier PREFIX/2026/00001 style is kept. Anything else falls back to INV.' },
  'billing.dueDays': { label: 'Days to pay', treatment: false, help: 'Whole days from the invoice date, 0–90, as the committee fixed them. A live society cannot bill until this is entered and approved.' },
  'billing.sinkingFundPercent': { label: 'Sinking fund share (%)', treatment: false, help: 'Percentage of maintenance, 0–100, as the AGM fixed it. A live society cannot bill until this is entered and approved.' },
  'billing.arrearsLabelDate': {
    label: 'Arrears label date', treatment: false,
    help: 'The date opening dues read "Arrears upto …" on every screen, report, PDF and e-mail. A label only: the opening balances, their postings, amounts and due dates do not change. Takes effect as soon as it is saved; bills already sent keep the label they went with.',
  },
  'billing.conversionMode': {
    label: 'When tax invoices are issued', treatment: false,
    help: '"immediate": a payment turns the proforma into a tax invoice at once (as before). "approval": the payment waits as a request in the treasurer\'s Tax invoices queue; the tax invoice is numbered, posted and e-mailed only when the treasurer approves. "on release": the month\'s tax invoices are issued for every flat when the bills are released (or with the Generate button in Tax invoices), and are e-mailed only when you press Send. Takes effect when saved. GST is worked out on the whole invoice at conversion in every mode.',
  },
  'billing.taxIdentityConfirmed': {
    label: 'Tax identity confirmed', treatment: true,
    help: 'Tick only after checking the GSTIN, registration number and PAN in Society profile against the real certificates. Until it is ticked and approved by a second person, no tax invoice is e-mailed to anyone.',
  },
  'billing.reminderDaysBefore': {
    label: 'Reminder before due date (days)', treatment: false,
    help: 'Owners of unpaid bills are e-mailed a reminder, with a Pay online button, this many days before the due date (1 to 15). Each bill is reminded once. Leave unset for no reminders. Takes effect when saved.',
  },
  'billing.roundOff': {
    label: 'Round off the bill total', treatment: true,
    help: 'The bill total (charges + GST) is rounded, from the month you choose: "ceiling" up to the next rupee (₹12,574.08 → ₹12,575), "nearest" to the nearest rupee, "nearest-half" to the nearest 50 paise, "none" not at all. The difference prints as its own "Round off" line; the GST base, CGST and SGST do not change. Bills already raised for earlier months are never changed. Takes effect once a second person approves it.',
  },
  'billing.dueDateConversion': {
    label: 'Tax invoice on the due date', treatment: true,
    help: 'On (as before): a bill still unpaid on its due date becomes a tax invoice that day. Off: a tax invoice is issued only when the payment comes. Confirm with the CA first. Takes effect once a second person approves it.',
  },
  'email.reportTo': {
    label: 'Report e-mails', treatment: false,
    help: 'After every PI, tax invoice, receipt approval or re-issue run, a report with a CSV (flat, owner, document no., amount, e-mail, status) goes to these addresses; also a month-end summary. Up to 10, separated by commas. Unset: mvra2026@gmail.com. Takes effect when saved.',
  },
  'billing.dayOfMonth': { label: 'Billing day of month', treatment: false, help: 'The day of the month the monthly run is scheduled for.' },
};

interface GstValue {
  chargeGst?: boolean;
  ratePercent?: number;
  memberThresholdRupees?: number;
  sinkingFundTaxable?: boolean;
  roundToRupee?: boolean;
  [other: string]: unknown;
}

/**
 * The approach note's worked figure — 1,750 sq ft at ₹4.50, 10% sinking fund —
 * under the treatment being edited, so the effect of each choice is visible
 * before it is saved. The same arithmetic as both engines' `gstOnContribution`:
 * each half at half the rate, to the paisa or (rounded) to the rupee half up.
 */
function gstExample(opts: { ratePercent: number; thresholdRupees: number; sinkingFundTaxable: boolean; roundToRupee: boolean }): string {
  if (!(opts.ratePercent > 0 && opts.ratePercent <= 100)) return '';
  const maintenance = 787_500;
  const sinking = 78_750;
  const taxable = maintenance + (opts.sinkingFundTaxable ? sinking : 0);
  const thresholdPaise = Number.isFinite(opts.thresholdRupees) ? Math.round(opts.thresholdRupees * 100) : 0;
  const tax = gstOnContribution(taxable, {
    ratePercent: opts.ratePercent, thresholdPaise, roundToRupee: opts.roundToRupee,
  });
  const money = (paise: number): string => formatRupees(paise, { paise: true });
  const base = `Example: ₹7,875.00 maintenance + ₹787.50 sinking fund — taxable contribution ${money(taxable)}`;
  if (tax.total === 0) return `${base}, within the exemption, so no GST; total ${money(maintenance + sinking)}.`;
  return `${base}; CGST ${money(tax.cgst)} + SGST ${money(tax.sgst)}; total ${money(maintenance + sinking + tax.total)}.`;
}

/** Payment terms a live society must enter and approve before billing. Unset, they are pending verification. */
const PAYMENT_TERMS = ['billing.dueDays', 'billing.sinkingFundPercent'];
const ARREARS_LABEL = 'billing.arrearsLabelDate';
const CONVERSION_MODE = 'billing.conversionMode';
const REMINDER_DAYS = 'billing.reminderDaysBefore';
const TAX_IDENTITY = 'billing.taxIdentityConfirmed';
const DUE_DATE_CONVERSION = 'billing.dueDateConversion';
const ROUND_OFF = 'billing.roundOff';
const REPORT_TO = 'email.reportTo';
const ROUND_OFF_LABEL: Record<string, string> = {
  ceiling: 'up to the next rupee', nearest: 'to the nearest rupee', 'nearest-half': 'to the nearest 50 paise', none: 'not rounded',
};
/** Working settings: they take effect when saved and carry no sign-off. */
const NO_SIGN_OFF = [ARREARS_LABEL, CONVERSION_MODE, REMINDER_DAYS, REPORT_TO];

function describe(key: string, value: unknown): string {
  if (key === TAX_IDENTITY) {
    return value === true ? 'Confirmed: tax invoices may be e-mailed once approved' : 'Not confirmed: every tax invoice e-mail is held';
  }
  if (key === ROUND_OFF) {
    const r = (value ?? null) as { method?: string; from?: string } | null;
    return r === null || r.method === undefined ? 'Not rounded' : `Rounded ${ROUND_OFF_LABEL[r.method] ?? r.method}, from ${r.from ?? '?'}`;
  }
  if (key === REPORT_TO) {
    return Array.isArray(value) && value.length > 0 ? value.join(', ') : 'mvra2026@gmail.com (default)';
  }
  if (key === DUE_DATE_CONVERSION) {
    return value === false ? 'Off: a tax invoice only when the payment comes' : 'On: an unpaid bill becomes a tax invoice on its due date';
  }
  if (key === REMINDER_DAYS) {
    return typeof value === 'number' ? `${value} day${value === 1 ? '' : 's'} before the due date` : 'Off: no reminder e-mails';
  }
  if (PAYMENT_TERMS.includes(key) && (value === undefined || value === null)) {
    return 'Pending verification — the committee\'s figure has not been entered';
  }
  if (key === GST) {
    const gst = (value ?? {}) as GstValue;
    const threshold = typeof gst.memberThresholdRupees === 'number' ? gst.memberThresholdRupees : DEFAULT_THRESHOLD_RUPEES;
    const thresholdText = `${formatRupees(Math.round(threshold * 100))}/member/month exempt` +
      (typeof gst.memberThresholdRupees === 'number' ? '' : ' (statutory default)');
    return gst.chargeGst === true
      ? `Charge GST at ${String(gst.ratePercent ?? 0)}% · ${thresholdText}` +
        (gst.sinkingFundTaxable === true ? ' · sinking fund taxed (counts towards the exemption)' : '') +
        (gst.roundToRupee === true ? ' · CGST and SGST rounded to the rupee per invoice' : '')
      : 'No GST charged';
  }
  if (key === ARREARS_LABEL) return typeof value === 'string' ? arrearsLabel(value) : 'Not set';
  if (key === CONVERSION_MODE) {
    return value === 'approval' ? 'approval: the treasurer approves each tax invoice'
      : value === 'on-release' ? 'on release: the month\'s tax invoices are issued for every flat with the bills'
      : 'immediate: a payment issues the tax invoice at once';
  }
  if (key === FUNDS_THROUGH_INCOME) {
    return value === true ? 'On — contributions credited to income' : 'Off — contributions credited to the fund';
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/**
 * Society settings. Writing a value never approves it, and changing one drops
 * an earlier sign-off, so the pending state is stated at the top: it is the
 * reason billing refuses, and the person who can fix it may not be the person
 * looking.
 */
export function SettingsSection({ ctx }: { ctx: OfficeContext }) {
  const settings = useLoad(() => listSettings(ctx.client), [ctx]);
  const { busy, run } = useWrite(ctx, settings.refresh);
  const [editing, setEditing] = useState<string | null>(null);
  const [approving, setApproving] = useState<Setting | null>(null);
  const mayEdit = ctx.can('settings.manage');
  const mayApprove = ctx.can('rate.approve');

  const stored = settings.data ?? [];
  // The two treatments are always listed: absent is a real state with a
  // meaning (no GST; fund credited directly) that someone may need to change.
  const rows: Array<Setting | { key: string; missing: true }> = [
    ...[GST, FUNDS_THROUGH_INCOME, TAX_IDENTITY, ...PAYMENT_TERMS, ARREARS_LABEL, CONVERSION_MODE, DUE_DATE_CONVERSION, ROUND_OFF, REMINDER_DAYS, REPORT_TO]
      .filter(k => !stored.some(s => s.key === k))
      .map(k => ({ key: k, missing: true as const })),
    ...stored,
  ].sort((a, b) => order(a.key) - order(b.key) || a.key.localeCompare(b.key));

  const pendingTreatments = stored.filter(s => !s.approved && KNOWN[s.key]?.treatment === true);
  const gst = stored.find(s => s.key === GST);
  const gstBlocking = gst !== undefined && !gst.approved && (gst.value as GstValue | null)?.chargeGst === true;
  const editingRow = editing === null ? null : rows.find(r => r.key === editing) ?? null;

  return (
    <Card title="Society settings">
      {settings.data !== null && pendingTreatments.length > 0 && (
        <div role="status" className="rounded-xl border-2 border-amber-400 bg-amber-50 p-3 text-xs text-amber-950 space-y-1">
          <p className="font-bold uppercase tracking-wider text-[10px]">Pending approval</p>
          {pendingTreatments.map(s => (
            <p key={s.key}>
              <strong>{KNOWN[s.key]?.label ?? s.key}</strong>: {describe(s.key, s.value)}.
              {s.key === GST && gstBlocking && ' Billing will refuse to convert any invoice that charges this GST until it is approved.'}
              {s.key === FUNDS_THROUGH_INCOME && s.value === true && ' Nothing that credits a fund can be posted until it is approved.'}
            </p>
          ))}
          <p className="text-amber-900">
            {mayApprove ? 'You can approve these below, unless you set them yourself.' : 'Someone with approval rights (the treasurer) has to sign these off.'}
          </p>
        </div>
      )}
      <LoadState loaded={settings} empty="No settings are on record." isEmpty={false} />
      {settings.data !== null && (
        <ul className="divide-y divide-[var(--mv-border)]">
          {rows.map(row => {
            const known = KNOWN[row.key];
            const missing = 'missing' in row;
            return (
              <li key={row.key} className="py-3 flex flex-col sm:flex-row sm:items-start gap-2 sm:gap-4">
                <div className="flex-1 min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-bold text-[var(--mv-ink)]">{known?.label ?? row.key}</span>
                    <code className="text-[10px] text-[var(--mv-muted)] break-all">{row.key}</code>
                  </div>
                  <p className="text-sm text-[var(--mv-ink)] break-words">
                    {missing && row.key === ARREARS_LABEL
                      ? `${arrearsLabel(ARREARS_LABEL_DEFAULT)} (default)`
                      : missing && row.key === CONVERSION_MODE
                      ? `${describe(CONVERSION_MODE, 'immediate')} (default)`
                      : missing
                      ? (PAYMENT_TERMS.includes(row.key) ? describe(row.key, undefined) : `Not set — ${describe(row.key, undefined).toLowerCase()}`)
                      : describe(row.key, row.value)}
                  </p>
                  {known !== undefined && <p className="text-[11px] text-[var(--mv-muted)]">{known.help}</p>}
                  {!missing && row.note !== null && <p className="text-[11px] text-[var(--mv-muted)] italic">Note: {row.note}</p>}
                  {!missing && (
                    <p className="text-[10px] text-[var(--mv-muted)]">
                      Last changed {row.updatedAt.slice(0, 16).replace('T', ' ')}
                      {row.approved && row.approvedOn !== null ? ` · approved on ${row.approvedOn}` : ''}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                  {NO_SIGN_OFF.includes(row.key)
                    ? <Badge tone="ok">In effect</Badge>
                    : missing
                    ? (PAYMENT_TERMS.includes(row.key) ? <Badge tone="warn">Pending verification</Badge> : <Badge tone="muted">Not set</Badge>)
                    : row.approved ? <Badge tone="ok">Approved</Badge> : <Badge tone="warn">Pending approval</Badge>}
                  {mayEdit && (
                    <Button onClick={() => setEditing(row.key)} aria-label={`Edit ${known?.label ?? row.key}`}>Edit</Button>
                  )}
                  {mayApprove && !missing && !row.approved && !NO_SIGN_OFF.includes(row.key) && (
                    <Button tone="primary" onClick={() => setApproving(row)} disabled={busy === `approve:${row.key}`}
                      aria-label={`Approve ${known?.label ?? row.key}`}>
                      Approve
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {editingRow !== null && (
        <EditSettingDialog
          settingKey={editingRow.key}
          current={'missing' in editingRow ? undefined : editingRow.value}
          busy={busy === `edit:${editingRow.key}`}
          onClose={() => setEditing(null)}
          onSubmit={async (value, note) => {
            const done = await run(
              `edit:${editingRow.key}`,
              () => putSetting(ctx.client, editingRow.key, value, note),
              editingRow.key === ARREARS_LABEL ? 'Arrears label date saved. Every screen and new PDF uses it now.' : editingRow.key === CONVERSION_MODE ? 'Saved. It applies to payments recorded from now on.' : editingRow.key === REPORT_TO ? 'Saved. Reports go to these addresses from now on.' : `${KNOWN[editingRow.key]?.label ?? editingRow.key} saved. It needs approval by someone else before it takes effect.`,
            );
            if (done) setEditing(null);
          }}
        />
      )}
      {approving !== null && (
        <ApproveSettingDialog
          setting={approving}
          busy={busy === `approve:${approving.key}`}
          onClose={() => setApproving(null)}
          onSubmit={async note => {
            const done = await run(
              `approve:${approving.key}`,
              () => approveSetting(ctx.client, approving.key, todayInIndia(), note),
              `${KNOWN[approving.key]?.label ?? approving.key} approved.`,
            );
            if (done) setApproving(null);
          }}
        />
      )}
    </Card>
  );
}

function order(key: string): number {
  if (key === GST) return 0;
  if (key === FUNDS_THROUGH_INCOME) return 1;
  return KNOWN[key] === undefined ? 3 : 2;
}

function EditSettingDialog({ settingKey, current, busy, onClose, onSubmit }: {
  settingKey: string;
  current: unknown;
  busy: boolean;
  onClose: () => void;
  onSubmit: (value: unknown, note: string | undefined) => void;
}) {
  const label = KNOWN[settingKey]?.label ?? settingKey;
  const gst = (settingKey === GST ? current ?? {} : {}) as GstValue;
  const [chargeGst, setChargeGst] = useState(gst.chargeGst === true);
  const [ratePercent, setRatePercent] = useState(gst.ratePercent !== undefined && gst.ratePercent !== 0 ? String(gst.ratePercent) : '');
  const [threshold, setThreshold] = useState(typeof gst.memberThresholdRupees === 'number' ? String(gst.memberThresholdRupees) : '');
  const [sinkingTaxable, setSinkingTaxable] = useState(gst.sinkingFundTaxable === true);
  const [roundToRupee, setRoundToRupee] = useState(gst.roundToRupee === true);
  const roundCurrent = (settingKey === ROUND_OFF ? current ?? null : null) as { method?: string; from?: string } | null;
  const [roundMethod, setRoundMethod] = useState(roundCurrent?.method ?? 'ceiling');
  const [roundFrom, setRoundFrom] = useState(roundCurrent?.from ?? 'Nov 2026');
  const [flag, setFlag] = useState(settingKey === DUE_DATE_CONVERSION ? current !== false : current === true);
  const [text, setText] = useState(
    settingKey === GST || settingKey === FUNDS_THROUGH_INCOME || settingKey === TAX_IDENTITY ? ''
      : current === undefined ? '' : typeof current === 'string' ? current
      : settingKey === REPORT_TO && Array.isArray(current) ? current.join(', ') : JSON.stringify(current),
  );
  const [note, setNote] = useState('');
  const [problem, setProblem] = useState<string | null>(null);

  const build = (): unknown => {
    if (settingKey === GST) {
      const rate = chargeGst ? Number(ratePercent) : 0;
      if (chargeGst && !(rate > 0 && rate <= 100)) throw new Error('A GST rate is a percentage above 0 and at most 100.');
      // Fields this form does not edit are kept, so saving the rate does not
      // quietly drop something else the treatment carries.
      const {
        chargeGst: _c, ratePercent: _r, memberThresholdRupees: _m,
        sinkingFundTaxable: _s, roundToRupee: _t, ...rest
      } = gst;
      const value: GstValue = { ...rest, chargeGst, ratePercent: rate };
      // Written only when on, so a treatment that never opted in keeps the
      // shape it had; absent means off on the server.
      if (sinkingTaxable) value.sinkingFundTaxable = true;
      if (roundToRupee) value.roundToRupee = true;
      if (threshold.trim() !== '') {
        const amount = Number(threshold);
        if (!(Number.isFinite(amount) && amount >= 0 && amount <= 10_000_000)) {
          throw new Error('The per-member threshold is an amount in rupees.');
        }
        value.memberThresholdRupees = amount;
      }
      return value;
    }
    if (settingKey === FUNDS_THROUGH_INCOME || settingKey === TAX_IDENTITY || settingKey === DUE_DATE_CONVERSION) return flag;
    if (settingKey === ROUND_OFF) {
      if (!/^[A-Z][a-z]{2} \d{4}$/.test(roundFrom.trim())) throw new Error('Enter the first month as e.g. "Nov 2026".');
      return { method: roundMethod, from: roundFrom.trim() };
    }
    if (settingKey === 'billing.invoicePrefix') return text.trim();
    if (settingKey === REPORT_TO) {
      const list = text.split(/[\s,;]+/).map(x => x.trim()).filter(x => x !== '');
      if (list.length === 0 || list.length > 10 || list.some(x => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x))) {
        throw new Error('Enter up to 10 e-mail addresses, separated by commas.');
      }
      return list;
    }
    if (settingKey === CONVERSION_MODE) {
      if (text !== 'immediate' && text !== 'approval' && text !== 'on-release') throw new Error('Choose immediate, approval or on release.');
      return text;
    }
    if (settingKey === ARREARS_LABEL) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(text))) throw new Error('Choose a date.');
      return text;
    }
    if (KNOWN[settingKey] !== undefined) {
      const n = Number(text);
      if (text.trim() === '' || !Number.isFinite(n)) throw new Error(`${label} is a number.`);
      return n;
    }
    try { return JSON.parse(text); } catch { throw new Error('Enter the value as JSON, e.g. "text", 12 or true.'); }
  };

  const submit = (): void => {
    try {
      const value = build();
      setProblem(null);
      onSubmit(value, note.trim() === '' ? undefined : note.trim());
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'That value is not usable.');
    }
  };

  return (
    <FormDialog
      id="gov-edit-setting"
      title={`Edit ${label}`}
      intro={NO_SIGN_OFF.includes(settingKey) ? (settingKey === ARREARS_LABEL ? 'A label only; it takes effect when saved. Nothing posted, owed or due changes.' : settingKey === REPORT_TO ? 'Takes effect when saved: the next report goes to these addresses.' : 'Takes effect when saved, for payments recorded from then on.') : 'Saving records the value unapproved and drops any earlier sign-off. Someone else with approval rights then approves it.'}
      submitLabel={NO_SIGN_OFF.includes(settingKey) ? 'Save' : 'Save for approval'}
      busy={busy}
      onClose={onClose}
      onSubmit={submit}
    >
      {settingKey === GST && (
        <>
          <div className="flex items-center gap-2">
            <input id="gov-gst-charge" type="checkbox" data-autofocus checked={chargeGst} onChange={e => setChargeGst(e.target.checked)} className="w-4 h-4 accent-[var(--mv-accent)]" />
            <label htmlFor="gov-gst-charge" className="text-sm text-[var(--mv-ink)]">Charge GST on maintenance</label>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="gov-gst-rate" className={labelClass}>Rate (%)</label>
              <input id="gov-gst-rate" className={inputClass} inputMode="decimal" value={ratePercent} disabled={!chargeGst}
                onChange={e => setRatePercent(e.target.value)} placeholder="18" />
            </div>
            <div>
              <label htmlFor="gov-gst-threshold" className={labelClass}>Exempt up to (₹/member/month)</label>
              <input id="gov-gst-threshold" className={inputClass} inputMode="decimal" value={threshold}
                onChange={e => setThreshold(e.target.value)} placeholder={String(DEFAULT_THRESHOLD_RUPEES)} />
            </div>
          </div>
          <p className="text-[11px] text-[var(--mv-muted)]">Leave the threshold blank for the statutory ₹7,500.</p>
          <div className="flex items-start gap-2">
            <input id="gov-gst-sinking" type="checkbox" checked={sinkingTaxable} disabled={!chargeGst}
              onChange={e => setSinkingTaxable(e.target.checked)} className="w-4 h-4 mt-0.5 accent-[var(--mv-accent)]" />
            <label htmlFor="gov-gst-sinking" className="text-sm text-[var(--mv-ink)]">
              Charge GST on the sinking fund too
              <span className="block text-[11px] text-[var(--mv-muted)]">
                The sinking fund line is taxed at the maintenance rate, and the exemption is tested on maintenance plus sinking fund. Off: only maintenance is taxed and counted. Applies to bills raised after approval.
              </span>
            </label>
          </div>
          <div className="flex items-start gap-2">
            <input id="gov-gst-round" type="checkbox" checked={roundToRupee} disabled={!chargeGst}
              onChange={e => setRoundToRupee(e.target.checked)} className="w-4 h-4 mt-0.5 accent-[var(--mv-accent)]" />
            <label htmlFor="gov-gst-round" className="text-sm text-[var(--mv-ink)]">
              Round CGST and SGST to the rupee per invoice
              <span className="block text-[11px] text-[var(--mv-muted)]">
                Each half is rounded to the nearest rupee, half up (₹708.75 → ₹709, ₹911.25 → ₹911), so the two stay equal. Also applies to credit and debit notes. Off: to the paisa.
              </span>
            </label>
          </div>
          {chargeGst && (
            <p className="text-[11px] text-[var(--mv-muted)] bg-[var(--mv-soft)] rounded-xl p-2">
              {gstExample({
                ratePercent: Number(ratePercent),
                thresholdRupees: threshold.trim() === '' ? DEFAULT_THRESHOLD_RUPEES : Number(threshold),
                sinkingFundTaxable: sinkingTaxable,
                roundToRupee,
              }) || 'Enter a rate to see its effect on a bill.'}
            </p>
          )}
        </>
      )}
      {settingKey === FUNDS_THROUGH_INCOME && (
        <div className="flex items-center gap-2">
          <input id="gov-fund-income" type="checkbox" data-autofocus checked={flag} onChange={e => setFlag(e.target.checked)} className="w-4 h-4 accent-[var(--mv-accent)]" />
          <label htmlFor="gov-fund-income" className="text-sm text-[var(--mv-ink)]">Credit fund contributions to income, appropriated later</label>
        </div>
      )}
      {settingKey === TAX_IDENTITY && (
        <div className="flex items-start gap-2">
          <input id="gov-tax-identity" type="checkbox" data-autofocus checked={flag} onChange={e => setFlag(e.target.checked)} className="mt-0.5 w-4 h-4 accent-[var(--mv-accent)]" />
          <label htmlFor="gov-tax-identity" className="text-sm text-[var(--mv-ink)]">
            I have checked the GSTIN, registration number and PAN in Society profile against the certificates
          </label>
        </div>
      )}
      {settingKey === DUE_DATE_CONVERSION && (
        <div className="flex items-start gap-2">
          <input id="gov-due-date-conversion" type="checkbox" data-autofocus checked={flag} onChange={e => setFlag(e.target.checked)} className="mt-0.5 w-4 h-4 accent-[var(--mv-accent)]" />
          <label htmlFor="gov-due-date-conversion" className="text-sm text-[var(--mv-ink)]">
            Issue the tax invoice on the due date when the bill is still unpaid (untick for "only on payment")
          </label>
        </div>
      )}
      {settingKey === ROUND_OFF && (
        <div className="space-y-2">
          <div>
            <label htmlFor="gov-round-method" className={labelClass}>How to round</label>
            <select id="gov-round-method" data-autofocus className={inputClass} value={roundMethod} onChange={e => setRoundMethod(e.target.value)}>
              <option value="ceiling">Ceiling: up to the next rupee (₹12,574.08 → ₹12,575)</option>
              <option value="nearest">Nearest rupee (₹9,531.45 → ₹9,531)</option>
              <option value="nearest-half">Nearest 50 paise (₹9,531.45 → ₹9,531.50)</option>
              <option value="none">None: not rounded</option>
            </select>
          </div>
          <div>
            <label htmlFor="gov-round-from" className={labelClass}>From the bills of (month)</label>
            <input id="gov-round-from" className={inputClass} value={roundFrom} onChange={e => setRoundFrom(e.target.value)} placeholder="Nov 2026" />
          </div>
          <p className="text-[11px] text-[var(--mv-muted)]">{KNOWN[ROUND_OFF].help}</p>
        </div>
      )}
      {settingKey !== GST && settingKey !== FUNDS_THROUGH_INCOME && settingKey !== TAX_IDENTITY && settingKey !== DUE_DATE_CONVERSION && settingKey !== ROUND_OFF && (
        <div>
          <label htmlFor="gov-setting-value" className={labelClass}>{KNOWN[settingKey] === undefined ? 'Value (JSON)' : 'Value'}</label>
          {settingKey === CONVERSION_MODE
            ? (
              <select id="gov-setting-value" data-autofocus className={inputClass} value={text} onChange={e => setText(e.target.value)}>
                <option value="immediate">immediate (as before)</option>
                <option value="approval">approval (treasurer approves, then e-mailed)</option>
                <option value="on-release">on release (all flats' tax invoices when the month's bills are released)</option>
              </select>
            )
            : <input id="gov-setting-value" data-autofocus className={inputClass} type={settingKey === ARREARS_LABEL ? 'date' : 'text'} value={text} onChange={e => setText(e.target.value)} />}
          {KNOWN[settingKey] !== undefined && <p className="text-[11px] text-[var(--mv-muted)] mt-1">{KNOWN[settingKey].help}</p>}
        </div>
      )}
      <div>
        <label htmlFor="gov-setting-note" className={labelClass}>Note (optional)</label>
        <input id="gov-setting-note" className={inputClass} value={note} maxLength={500}
          onChange={e => setNote(e.target.value)} placeholder="e.g. Per committee meeting of 10 Oct" />
      </div>
      {problem !== null && <p role="alert" className="text-xs text-red-700">{problem}</p>}
    </FormDialog>
  );
}

function ApproveSettingDialog({ setting, busy, onClose, onSubmit }: {
  setting: Setting; busy: boolean; onClose: () => void; onSubmit: (note: string | undefined) => void;
}) {
  const [note, setNote] = useState('');
  return (
    <FormDialog
      id="gov-approve-setting"
      title={`Approve ${KNOWN[setting.key]?.label ?? setting.key}`}
      intro="You are recording that the committee agreed to this value, dated today. The person who set it cannot approve it."
      submitLabel="Approve"
      busy={busy}
      onClose={onClose}
      onSubmit={() => onSubmit(note.trim() === '' ? undefined : note.trim())}
    >
      <p className="text-sm font-bold text-[var(--mv-ink)] bg-[var(--mv-soft)] rounded-xl p-3">
        {describe(setting.key, setting.value)}
      </p>
      <div>
        <label htmlFor="gov-approve-note" className={labelClass}>Note (optional)</label>
        <input id="gov-approve-note" data-autofocus className={inputClass} value={note} maxLength={500}
          onChange={e => setNote(e.target.value)} placeholder="e.g. Minuted at MC meeting, item 3" />
      </div>
    </FormDialog>
  );
}
