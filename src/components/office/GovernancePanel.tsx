/**
 * Approvals & admin: the committee's sign-offs and housekeeping.
 *
 * Rates and settings are entered by one person and approved by another; the
 * server enforces that, so this screen only shows each action to an account
 * whose permissions allow it and passes the server's refusal through when it
 * says no. Each sub-section loads its own data when opened.
 */

import { useState } from 'react';
import type { OfficeContext } from './types';
import { RatesSection } from './governance/RatesSection';
import { SettingsSection } from './governance/SettingsSection';
import { PeriodsSection } from './governance/PeriodsSection';
import { CorrectionsSection } from './governance/CorrectionsSection';
import { MailLogSection } from './governance/MailLogSection';
import { UsersSection } from './governance/UsersSection';
import { FlatsSection } from './governance/FlatsSection';
import { HelpdeskSection } from './governance/HelpdeskSection';
import { OpeningBalancesSection } from './governance/OpeningBalancesSection';
import { SocietyProfileSection } from './governance/SocietyProfileSection';
import { MyPasswordSection } from './governance/MyPasswordSection';
import { NoticesSection } from './governance/NoticesSection';
import { ReceiptsSection } from './governance/ReceiptsSection';
import { TaxInvoicesSection } from './governance/TaxInvoicesSection';
import { ThisMonthSection } from './governance/ThisMonthSection';
import { SheetBillsSection } from './governance/SheetBillsSection';
import { ArrearsCheckSection } from './governance/ArrearsCheckSection';
import { BulkEmailSection } from './governance/BulkEmailSection';
import { DemoReminder, DemoResidentSection } from './governance/DemoResidentSection';

type TabKey = 'month' | 'sheet' | 'arrears' | 'rates' | 'settings' | 'periods' | 'corrections' | 'receipts' | 'taxinv' | 'maillog' | 'users' | 'flats' | 'opening' | 'profile' | 'helpdesk' | 'notices' | 'email' | 'demo' | 'password';

interface Tab {
  readonly key: TabKey;
  readonly label: string;
  /** Any one of these opens the tab; none listed means every account. */
  readonly anyOf: readonly string[];
}

/**
 * "How to" for each screen: who does it, the steps, and who approves. Short on
 * purpose; the monthly checklist is on This month.
 */
const HOW_TO: Record<TabKey, string> = {
  month: 'See where this month stands. Treasurer approves the drafted bills here; the checklist below says who does what each month.',
  sheet: 'Secretary: upload a CSV of flat, month, amount or sq ft → check the preview → raise drafts. Treasurer approves them on This month.',
  arrears: 'Upload the committee\'s dues sheet (flat, amount) → compare with the books as at a date → download the differences. Reads only; changes nothing.',
  rates: 'Secretary enters a new rate with its start date → Treasurer approves it. Bills use the rate approved for their month.',
  settings: 'Change a setting → it waits for approval by a different person (Treasurer). "Report e-mails" and labels take effect on save.',
  periods: 'Close a month once its books are checked: nothing can then be posted in it. Reopening needs a reason, which stays on record.',
  corrections: 'Fix a draft or approved bill (amount, month, rate) with a reason; a changed bill goes back to the Treasurer for approval. Issued tax invoices are corrected by credit/debit note or Re-issue.',
  receipts: 'Secretary records a payment or uploads the bank sheet → it waits for the Treasurer → Approve (or Approve all). Reversal also needs two people.',
  taxinv: 'Tax invoices are made when a payment comes (and on the due date if that setting is on). Preview, then e-mail. Re-issue fixes issued invoices.',
  maillog: 'Every e-mail sent, with its result. A failed one shows the exact reason; fix the address in Flats & owners and resend.',
  users: 'Add a committee member or resident and give them a role. Office bearers keep their own e-mail; manager/auditor e-mail can be changed here.',
  flats: 'Owners, e-mails and areas per flat. Change an e-mail here, then resend any bill that did not reach them.',
  opening: 'Balances brought forward from the old books (owner dues, bank, funds). Check them against the Arrears check before approving.',
  profile: 'Society name, address, GSTIN, PAN, registration number as printed on bills. Check them against the certificates.',
  helpdesk: 'Resident complaints: assign to someone, then mark resolved with a note.',
  notices: 'Write a notice → it is e-mailed to the residents chosen.',
  email: 'E-mail residents a message; pick the flats, preview, send.',
  demo: 'The test resident used for the ICICI payment check. Kept out of every report and bill run.',
  password: 'Change your own password.',
};

const TABS: readonly Tab[] = [
  { key: 'month', label: 'This month', anyOf: ['billing.release', 'billing.approve', 'billing.convert', 'settings.manage'] },
  { key: 'sheet', label: 'Bills from a sheet', anyOf: ['billing.run'] },
  { key: 'arrears', label: 'Arrears check', anyOf: ['report.read'] },
  { key: 'rates', label: 'Rates', anyOf: ['settings.manage', 'rate.approve'] },
  { key: 'settings', label: 'Settings & GST', anyOf: ['settings.manage', 'rate.approve'] },
  { key: 'periods', label: 'Periods', anyOf: ['period.close', 'period.reopen'] },
  { key: 'corrections', label: 'Corrections', anyOf: ['billing.run', 'member.manage', 'settings.manage'] },
  { key: 'receipts', label: 'Receipts & advances', anyOf: ['payment.request', 'payment.reverse'] },
  { key: 'taxinv', label: 'Tax invoices', anyOf: ['billing.convert', 'billing.release', 'payment.record'] },
  { key: 'users', label: 'Users & roles', anyOf: ['user.manage'] },
  { key: 'maillog', label: 'E-mail log', anyOf: ['notice.send'] },
  { key: 'flats', label: 'Flats & owners', anyOf: ['member.manage'] },
  { key: 'opening', label: 'Opening balances', anyOf: ['settings.manage', 'period.close'] },
  { key: 'profile', label: 'Society profile', anyOf: ['settings.manage', 'report.read'] },
  { key: 'helpdesk', label: 'Helpdesk', anyOf: ['ticket.assign', 'ticket.resolve'] },
  { key: 'notices', label: 'Notices', anyOf: ['notice.send'] },
  { key: 'email', label: 'E-mail residents', anyOf: ['notice.send'] },
  { key: 'demo', label: 'Demo resident (ICICI)', anyOf: ['member.manage'] },
  { key: 'password', label: 'My password', anyOf: [] },
];

export default function GovernancePanel({ ctx }: { ctx: OfficeContext }) {
  const offered = TABS.filter(t => t.anyOf.length === 0 || t.anyOf.some(p => ctx.can(p)));
  const [open, setOpen] = useState<TabKey | null>(offered[0]?.key ?? null);
  const current = offered.find(t => t.key === open) ?? offered[0];

  if (current === undefined) {
    return <p className="text-sm text-[var(--mv-muted)]">This account has no approval or admin permissions.</p>;
  }

  return (
    <div className="space-y-4">
      {ctx.can('member.manage') && <DemoReminder ctx={ctx} />}
      <div role="tablist" aria-label="Approvals and admin" className="flex flex-wrap gap-1 pb-1">
        {offered.map(t => (
          <button
            key={t.key}
            id={`gov-tab-${t.key}`}
            role="tab"
            aria-selected={current.key === t.key}
            aria-controls={`gov-panel-${t.key}`}
            onClick={() => setOpen(t.key)}
            className={`shrink-0 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
              current.key === t.key
                ? 'bg-[var(--mv-ink)] text-white border-[var(--mv-ink)]'
                : 'bg-[var(--mv-surface)] text-[var(--mv-ink)] border-[var(--mv-border)] hover:border-[var(--mv-accent)]'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`gov-panel-${current.key}`} aria-labelledby={`gov-tab-${current.key}`}>
        <p className="text-xs text-[var(--mv-muted)] bg-[var(--mv-soft)] rounded-xl px-3 py-2 mb-3" data-testid="howto">
          <strong>How to:</strong> {HOW_TO[current.key]}
        </p>
        {current.key === 'rates' && <RatesSection ctx={ctx} />}
        {current.key === 'settings' && <SettingsSection ctx={ctx} />}
        {current.key === 'periods' && <PeriodsSection ctx={ctx} />}
        {current.key === 'corrections' && <CorrectionsSection ctx={ctx} />}
        {current.key === 'receipts' && <ReceiptsSection ctx={ctx} />}
        {current.key === 'month' && <ThisMonthSection ctx={ctx} />}
        {current.key === 'sheet' && <SheetBillsSection ctx={ctx} />}
        {current.key === 'arrears' && <ArrearsCheckSection ctx={ctx} />}
        {current.key === 'taxinv' && <TaxInvoicesSection ctx={ctx} />}
        {current.key === 'maillog' && <MailLogSection ctx={ctx} />}
        {current.key === 'users' && <UsersSection ctx={ctx} />}
        {current.key === 'flats' && <FlatsSection ctx={ctx} />}
        {current.key === 'opening' && <OpeningBalancesSection ctx={ctx} />}
        {current.key === 'profile' && <SocietyProfileSection ctx={ctx} />}
        {current.key === 'helpdesk' && <HelpdeskSection ctx={ctx} />}
        {current.key === 'notices' && <NoticesSection ctx={ctx} />}
        {current.key === 'email' && <BulkEmailSection ctx={ctx} />}
        {current.key === 'demo' && <DemoResidentSection ctx={ctx} />}
        {current.key === 'password' && <MyPasswordSection ctx={ctx} />}
      </div>
    </div>
  );
}
