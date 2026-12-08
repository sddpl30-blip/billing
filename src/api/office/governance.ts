/**
 * The calls behind the Office's "Approvals & admin" panel.
 *
 * Shapes are the server's own, read from server/src/routes.ts and
 * routesAdmin.ts; nothing here reshapes a figure. Money stays in paise and a
 * rate in paise per square foot until the screen formats it.
 */

import type { ApiClient, TicketResponse } from '../client';

export type AreaBasis = 'carpet' | 'built-up' | 'super-built-up';
export const AREA_BASES: readonly AreaBasis[] = ['carpet', 'built-up', 'super-built-up'];

// --- rates ---------------------------------------------------------------

export interface Rate {
  readonly id: string;
  readonly paisePerSqFt: number;
  readonly ratePerSqFt: number;
  readonly basis: AreaBasis;
  readonly effectiveFrom: string;
  readonly authority: string;
  readonly approved: boolean;
  readonly approvedOn: string | null;
}

export interface NewRate {
  readonly paisePerSqFt: number;
  readonly basis: AreaBasis;
  readonly effectiveFrom: string;
  readonly authority: string;
}

export async function listRates(client: ApiClient): Promise<Rate[]> {
  const body = await client.get<{ rates: Rate[] }>('/api/rates');
  return body.rates;
}

export function addRate(client: ApiClient, rate: NewRate): Promise<{ id: string; approved: false; note: string }> {
  return client.post('/api/rates', rate);
}

export function approveRate(client: ApiClient, id: string, on: string): Promise<{ id: string; approved: true }> {
  return client.post(`/api/rates/${encodeURIComponent(id)}/approve`, { on });
}

// --- settings ------------------------------------------------------------

export interface Setting {
  readonly key: string;
  readonly value: unknown;
  readonly approved: boolean;
  readonly approvedOn: string | null;
  readonly note: string | null;
  readonly updatedAt: string;
}

export async function listSettings(client: ApiClient): Promise<Setting[]> {
  const body = await client.get<{ settings: Setting[] }>('/api/settings');
  return body.settings;
}

export function putSetting(
  client: ApiClient, key: string, value: unknown, note?: string,
): Promise<{ key: string; value: unknown; approved: false }> {
  return client.put(`/api/settings/${encodeURIComponent(key)}`, note === undefined ? { value } : { value, note });
}

export function approveSetting(
  client: ApiClient, key: string, on: string, note?: string,
): Promise<{ key: string; approved: true; approvedOn: string }> {
  return client.post(
    `/api/settings/${encodeURIComponent(key)}/approve`,
    note === undefined ? { on } : { on, note },
  );
}

// --- periods -------------------------------------------------------------

export interface FinancialPeriod {
  readonly period: string;
  readonly state: 'open' | 'closed' | 'reopened' | string;
  readonly closedAt: string | null;
  readonly trialBalancePaise: number | null;
  readonly reopenedReason: string | null;
}

export async function listPeriods(client: ApiClient): Promise<FinancialPeriod[]> {
  const body = await client.get<{ periods: FinancialPeriod[] }>('/api/periods');
  return body.periods;
}

export function closePeriod(
  client: ApiClient, period: string,
): Promise<{ period: string; closedOn: string; trialBalancePaise: number; note: string }> {
  return client.post(`/api/periods/${encodeURIComponent(period)}/close`, {});
}

export function reopenPeriod(client: ApiClient, period: string, reason: string): Promise<{ period: string; state: 'reopened' }> {
  return client.post(`/api/periods/${encodeURIComponent(period)}/reopen`, { reason });
}

// --- users ---------------------------------------------------------------

export interface UserAccount {
  readonly id: string;
  readonly email: string;
  readonly active: boolean;
  readonly hasPassword: boolean;
  readonly lastLoginAt: string | null;
  /** When a welcome e-mail was last queued for the account; null if never. Absent from older servers. */
  readonly welcomedAt?: string | null;
  /** Other addresses that sign in to this account (resident accounts only). Absent from older servers. */
  readonly alsoSignsInAs?: readonly string[];
  readonly ownerName: string | null;
  readonly roles: readonly string[];
  readonly flats: readonly string[];
}

export async function listUsers(client: ApiClient): Promise<{ users: UserAccount[]; availableRoles: string[] }> {
  return client.get('/api/users');
}

export function addUser(
  client: ApiClient,
  input: { email: string; roles: readonly string[]; password?: string; sendWelcome?: boolean },
): Promise<{ id: string; email: string; roles: string[]; passwordSet: boolean; welcomeQueued?: boolean }> {
  return client.post('/api/users', input);
}

export function setRoles(client: ApiClient, id: string, roles: readonly string[]): Promise<{ id: string; roles: string[] }> {
  return client.post(`/api/users/${encodeURIComponent(id)}/roles`, { roles });
}

export function deactivateUser(
  client: ApiClient, id: string, reason: string,
): Promise<{ id: string; active: false; sessionsRevoked: number }> {
  return client.post(`/api/users/${encodeURIComponent(id)}/deactivate`, { reason });
}

/** A resident's sign-in address. The server refuses this for an office-bearer. */
export function changeUserEmail(
  client: ApiClient, id: string, email: string,
): Promise<{ id: string; email: string; ownerEmailUpdated: boolean }> {
  return client.post(`/api/users/${encodeURIComponent(id)}/email`, { email });
}

/** Sets a resident's password and ends their sessions. Refused for an office-bearer. */
export function setUserPassword(
  client: ApiClient, id: string, password: string,
): Promise<{ id: string; passwordSet: true; sessionsRevoked: number }> {
  return client.post(`/api/users/${encodeURIComponent(id)}/password`, { password });
}

/** The signed-in account's own password; its other sessions end. */
export function changeOwnPassword(
  client: ApiClient, currentPassword: string, newPassword: string,
): Promise<{ changed: true; otherSessionsEnded: number }> {
  return client.post('/api/auth/password/change', { currentPassword, newPassword });
}

/** Queues welcome e-mails: to the named accounts, or every resident not yet signed in or welcomed. */
export function sendWelcome(
  client: ApiClient, userIds?: readonly string[],
): Promise<{ queued: number; emailDelivers: boolean; note: string }> {
  return client.post('/api/users/welcome', userIds === undefined ? {} : { userIds });
}

/**
 * Sends the society's queued e-mail in small batches until none is left,
 * reporting progress. Each call is one short request, so no single request
 * outlives the platform's time limit. Stops on the first batch that sends
 * nothing (no provider, or every message failing).
 */
export async function sendQueuedNow(
  client: ApiClient, onProgress?: (sent: number, remaining: number) => void,
): Promise<{ sent: number; failed: number; remaining: number | null; delivered: boolean }> {
  let sent = 0;
  let failed = 0;
  for (let round = 0; round < 200; round++) {
    const r = await client.post<{ sent: number; failed: number; remaining: number | null; delivered: boolean }>(
      '/api/notifications/send-now', {},
    );
    if (!r.delivered) return { sent, failed, remaining: r.remaining, delivered: false };
    sent += r.sent; failed += r.failed;
    onProgress?.(sent, r.remaining ?? 0);
    if (r.remaining === 0 || r.remaining === null || r.sent === 0) {
      return { sent, failed, remaining: r.remaining, delivered: true };
    }
  }
  return { sent, failed, remaining: null, delivered: true };
}

/** Lets another address sign in to a resident's account (Google or password). */
export function addLoginEmail(client: ApiClient, id: string, email: string): Promise<{ note: string }> {
  return client.post(`/api/users/${encodeURIComponent(id)}/login-emails`, { email });
}

export function removeLoginEmail(client: ApiClient, id: string, email: string): Promise<{ removed: string }> {
  return client.post(`/api/users/${encodeURIComponent(id)}/login-emails/remove`, { email });
}

export type BulkAudience = 'owners' | 'portal-users' | 'flats';

export function previewBulkEmail(
  client: ApiClient, input: { subject: string; body: string; audience: BulkAudience; flats?: string[]; topNote?: string },
): Promise<{ recipients: number; sample: string[]; email?: { subject: string; text: string; html: string } }> {
  return client.post('/api/emails/bulk', { ...input, preview: true });
}

export function sendBulkEmail(
  client: ApiClient, input: { subject: string; body: string; audience: BulkAudience; flats?: string[]; topNote?: string },
): Promise<{ queued: number; emailDelivers: boolean; note: string }> {
  return client.post('/api/emails/bulk', input);
}

export interface BulkSend {
  readonly id: string; readonly subject: string; readonly by: string; readonly queuedAt: string;
  readonly sent: number; readonly failed: number; readonly waiting: number;
}

export function listBulkEmails(client: ApiClient): Promise<{ sends: BulkSend[] }> {
  return client.get('/api/emails/bulk');
}

// --- flats and owners ----------------------------------------------------

export interface FlatRow {
  readonly id: string;
  readonly flatNo: string;
  readonly wing: string | null;
  readonly floor: number | null;
  readonly billingAreaSqFt: number | null;
  readonly areaBasis: AreaBasis | null;
  readonly nonOccupied: boolean;
  readonly owner: string | null;
  /** Every address the owner's bills go to, comma-separated. Shown to those who manage members. */
  readonly ownerEmails?: string | null;
  readonly ownerPhone?: string | null;
  /** The owner's GSTIN, when the owner is a registered business. */
  readonly ownerGstin?: string | null;
  readonly billable: boolean;
}

export async function listFlats(client: ApiClient): Promise<FlatRow[]> {
  const body = await client.get<{ flats: FlatRow[] }>('/api/flats');
  return body.flats;
}

export interface NewFlat {
  readonly flatNo: string;
  readonly wing?: string;
  readonly floor?: number;
  readonly billingAreaSqFt?: number;
  readonly areaBasis?: AreaBasis;
  readonly nonOccupied?: boolean;
}

export function addFlat(client: ApiClient, flat: NewFlat): Promise<{ id: string; flatNo: string; billable: boolean }> {
  return client.post('/api/flats', flat);
}

export interface OwnerChange {
  readonly fullName: string;
  readonly email: string;
  readonly phone?: string;
  readonly role: 'owner' | 'co-owner' | 'tenant';
  readonly heldFrom: string;
  readonly replaceCurrent: boolean;
}

export function setOwner(
  client: ApiClient, flatId: string, change: OwnerChange,
): Promise<{ ownerId: string; flatNo: string; note: string }> {
  return client.post(`/api/flats/${encodeURIComponent(flatId)}/owner`, change);
}

// --- helpdesk ------------------------------------------------------------

export type Ticket = TicketResponse;

export async function listTickets(client: ApiClient): Promise<Ticket[]> {
  const body = await client.get<{ tickets: Ticket[] }>('/api/tickets');
  return body.tickets;
}

export function assignTicket(
  client: ApiClient, id: string,
  to: { userId: string } | { vendorId: string },
  note?: string,
): Promise<{ id: string; state: 'assigned' }> {
  return client.post(`/api/tickets/${encodeURIComponent(id)}/assign`, note === undefined ? to : { ...to, note });
}

export function resolveTicket(
  client: ApiClient, id: string, resolution: string, costPaise?: number,
): Promise<{ id: string; state: 'resolved'; note: string }> {
  return client.post(
    `/api/tickets/${encodeURIComponent(id)}/resolve`,
    costPaise === undefined ? { resolution } : { resolution, costPaise },
  );
}

export interface VendorOption {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  readonly active: boolean;
}

export async function listVendors(client: ApiClient): Promise<VendorOption[]> {
  const body = await client.get<{ vendors: VendorOption[] }>('/api/vendors');
  return body.vendors;
}

// --- going live: the member list from a CSV ------------------------------

/** The import's columns, in the order the template writes them. */
export const FLAT_IMPORT_COLUMNS = [
  'flat_no', 'tower', 'floor', 'area_sqft', 'area_basis',
  'owner_name', 'owner_email', 'owner_mobile',
  'co_owner_name', 'co_owner_email', 'owner_pan',
] as const;

export interface FlatImportReport {
  readonly dryRun: boolean;
  readonly committed: boolean;
  readonly rows: number;
  readonly columns: readonly string[];
  readonly ignoredColumns: readonly string[];
  /** Null while no rate is approved: rows without a basis stay pending verification. */
  readonly defaultAreaBasis: AreaBasis | null;
  readonly flats: { readonly new: number; readonly updated: number; readonly unchanged: number };
  readonly accounts: { readonly created: number; readonly linked: number };
  readonly errors: ReadonlyArray<{ line: number; flatNo?: string; message: string }>;
  readonly changes: ReadonlyArray<{ line: number; flatNo: string; action: 'new' | 'updated' | 'unchanged'; what: readonly string[] }>;
}

export function importFlats(
  client: ApiClient, csv: string, dryRun: boolean, filename?: string,
): Promise<FlatImportReport> {
  return client.post('/api/flats/import', filename === undefined ? { csv, dryRun } : { csv, dryRun, filename });
}

// --- going live: opening balances -----------------------------------------

export interface OpeningAccountLine {
  readonly accountCode: string;
  readonly debitPaise: number;
  readonly creditPaise: number;
  readonly vendorId?: string | null;
  readonly reference?: string | null;
  readonly expenseAccount?: string | null;
  readonly memo?: string | null;
}

export interface OpeningFlatLine {
  readonly flatNo: string;
  readonly duePaise: number;
  readonly advancePaise: number;
  readonly dueSince?: string | null;
}

export interface OpeningPlan {
  readonly asAt: string;
  readonly autoBalance: boolean;
  readonly flats: ReadonlyArray<OpeningFlatLine & { flatId: string }>;
  readonly accounts: ReadonlyArray<OpeningAccountLine & { accountName: string; vendorName?: string; isBalancing: boolean }>;
  readonly totals: {
    readonly duePaise: number; readonly advancePaise: number;
    readonly debitPaise: number; readonly creditPaise: number; readonly differencePaise: number;
  };
  readonly errors: ReadonlyArray<{ part: 'flats' | 'accounts' | 'batch'; line?: number; message: string }>;
  readonly blockers: readonly string[];
}

export interface OpeningBatch {
  readonly id: string;
  readonly batchNo: number;
  readonly asAt: string;
  readonly state: 'draft' | 'posted' | 'reversed' | 'discarded';
  readonly autoBalance: boolean;
  readonly note: string | null;
  readonly preparedBy: string;
  readonly preparedAt: string;
  readonly approvedBy: string | null;
  readonly approvedAt: string | null;
  readonly postedEntryId: string | null;
  readonly reversedBy: string | null;
  readonly reversedAt: string | null;
  readonly reversalReason: string | null;
}

export interface OpeningView {
  readonly current: (OpeningBatch & { plan: OpeningPlan }) | null;
  readonly history: readonly OpeningBatch[];
  readonly accounts: ReadonlyArray<{ code: string; name: string; class: string; control: string | null }>;
  readonly expenseAccounts: ReadonlyArray<{ code: string; name: string }>;
  readonly balancingAccount: string;
  readonly canPrepare: boolean;
  readonly canApprove: boolean;
  readonly you: string;
}

export function readOpening(client: ApiClient): Promise<OpeningView> {
  return client.get('/api/opening-balances');
}

export interface OpeningDraftInput {
  readonly asAt: string;
  readonly autoBalance: boolean;
  readonly dryRun: boolean;
  readonly note?: string;
  readonly flatsCsv?: string;
  readonly flatLines?: readonly OpeningFlatLine[];
  readonly accountLines: readonly OpeningAccountLine[];
}

export function saveOpeningDraft(
  client: ApiClient, input: OpeningDraftInput,
): Promise<{ dryRun: boolean; saved: boolean; batchId: string | null; plan: OpeningPlan }> {
  return client.post('/api/opening-balances/draft', input);
}

export function approveOpening(
  client: ApiClient, id: string,
): Promise<{ entryId: string; documents: number; vendorBills: number; totalPaise: number }> {
  return client.post(`/api/opening-balances/${encodeURIComponent(id)}/approve`, {});
}

export function discardOpening(client: ApiClient, id: string): Promise<{ id: string; state: 'discarded' }> {
  return client.post(`/api/opening-balances/${encodeURIComponent(id)}/discard`, {});
}

export function reverseOpening(
  client: ApiClient, id: string, reason: string,
): Promise<{ reversalEntryId: string; note: string }> {
  return client.post(`/api/opening-balances/${encodeURIComponent(id)}/reverse`, { reason });
}

export function applyAdvances(
  client: ApiClient, on: string,
): Promise<{ flats: number; appliedPaise: number }> {
  return client.post('/api/advances/apply', { on });
}

// --- the society's profile -------------------------------------------------

export interface SocietyProfile {
  readonly name: string;
  readonly mode: 'demo' | 'production';
  readonly registrationNo: string | null;
  readonly gstin: string | null;
  readonly stateCode: string | null;
  readonly tan: string | null;
  readonly address: string | null;
  readonly contactEmail: string | null;
  readonly contactPhone: string | null;
  /** The account members pay into, printed on proforma invoices. Absent from older servers. */
  readonly payBankName?: string | null;
  readonly payBranch?: string | null;
  readonly payAccountNo?: string | null;
  readonly payIfsc?: string | null;
  readonly payUpiId?: string | null;
  readonly canEdit: boolean;
}

export type SocietyProfileInput = Omit<SocietyProfile, 'mode' | 'canEdit'>;

export function readSociety(client: ApiClient): Promise<SocietyProfile> {
  return client.get('/api/society');
}

export function saveSociety(
  client: ApiClient, profile: SocietyProfileInput,
): Promise<SocietyProfile & { changed: string[]; note: string }> {
  // Null is "not recorded"; the server reads an empty string the same way.
  const body = Object.fromEntries(Object.entries(profile).map(([k, v]) => [k, v ?? '']));
  return client.put('/api/society', body);
}

export interface PaymentQrState {
  readonly present: boolean;
  readonly available: boolean;
  readonly imageBase64?: string;
  readonly widthPx?: number;
  readonly heightPx?: number;
}

export function readPaymentQr(client: ApiClient): Promise<PaymentQrState> {
  return client.get('/api/society/payment-qr');
}

/** Saves a JPEG (base64) as the payment QR, or removes it when `imageBase64` is null. */
export function savePaymentQr(client: ApiClient, imageBase64: string | null): Promise<{ present: boolean; note: string }> {
  return client.put('/api/society/payment-qr', imageBase64 === null ? { remove: true } : { imageBase64 });
}

// --- the e-mail log ----------------------------------------------------------

export interface MailLogRow {
  readonly id: string;
  readonly template: string;
  readonly to: string;
  readonly subject: string | null;
  readonly state: string;
  readonly attempts: number;
  readonly provider: string | null;
  readonly error: string | null;
  readonly queuedAt: string;
  readonly sentAt: string | null;
}

export function listMailLog(client: ApiClient): Promise<{ emailDelivers: boolean; provider: string; messages: MailLogRow[] }> {
  return client.get('/api/notifications/log');
}

// --- receipts and advances: prepared by one person, decided by another ---------

export interface ReceiptRequest {
  readonly id: string;
  readonly kind: 'add' | 'reverse';
  readonly flatNo: string | null;
  readonly receiptNo: string | null;
  readonly amountPaise: number | null;
  readonly receivedOn: string | null;
  readonly effectiveOn: string | null;
  readonly method: string | null;
  readonly instrumentRef: string | null;
  readonly reason: string;
  readonly requestedBy: string;
  readonly requestedAt: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly decision: 'approved' | 'rejected' | null;
  readonly decisionNote: string | null;
  readonly resultReceiptNo: string | null;
}

export function listReceiptRequests(client: ApiClient): Promise<{ available: boolean; requests: ReceiptRequest[] }> {
  return client.get('/api/receipt-requests');
}

export type ReceiptRequestInput =
  | { kind: 'add'; flatId: string; amountPaise: number; receivedOn: string; method: string; instrumentRef?: string; reason: string }
  | { kind: 'reverse'; paymentId: string; effectiveOn: string; reason: string };

export function requestReceipt(client: ApiClient, input: ReceiptRequestInput): Promise<{ id: string; note: string }> {
  return client.post('/api/receipt-requests', input);
}

export function decideReceiptRequest(
  client: ApiClient, id: string, decision: 'approved' | 'rejected', note?: string,
): Promise<{ note: string }> {
  return client.post(`/api/receipt-requests/${encodeURIComponent(id)}/decide`, { decision, ...(note === undefined ? {} : { note }) });
}

/** Decides many requests in one batch; call again with `remainingIds` while `remaining` > 0. */
export function decideManyReceiptRequests(
  client: ApiClient, ids: readonly string[], decision: 'approved' | 'rejected', note?: string,
): Promise<{ done: Array<{ id: string; note: string }>; failed: Array<{ id: string; why: string }>; remaining: number; remainingIds: string[] }> {
  return client.post('/api/receipt-requests/decide-many', { ids, decision, ...(note === undefined ? {} : { note }) });
}

// --- contact corrections and resending a bill ----------------------------------

/** Corrects the current owner's e-mail address(es) and phone. Not a sale; nothing else moves. */
export function editContact(
  client: ApiClient, flatId: string, input: { emails?: string; phone?: string; gstin?: string; reason?: string; linkToExisting?: boolean },
): Promise<{ flat: string; note: string }> {
  return client.post(`/api/flats/${encodeURIComponent(flatId)}/contact`, input);
}

export interface Dispatch {
  readonly at: string;
  readonly by: string | null;
  readonly channel: string;
  readonly delivered: boolean;
  readonly failure: string | null;
  readonly note: string;
}

export async function listDispatches(client: ApiClient, documentId: string): Promise<Dispatch[]> {
  const body = await client.get<{ dispatches: Dispatch[] }>(`/api/billing/documents/${encodeURIComponent(documentId)}/dispatches`);
  return body.dispatches;
}

/** E-mails a released bill again, to the owner's addresses as they now stand. Logged in the dispatch history. */
export function resendBill(client: ApiClient, documentId: string, topNote?: string): Promise<{ delivered: boolean; note: string }> {
  return client.post(`/api/billing/documents/${encodeURIComponent(documentId)}/release`, {
    channel: 'email', ...(topNote === undefined || topNote.trim() === '' ? {} : { note: topNote.trim() }),
  });
}

// --- the mail service's block-list ---------------------------------------------

export interface BlockedOwner {
  readonly flatNo: string;
  readonly owner: string;
  readonly email: string;
  readonly primary: boolean;
  readonly reason: string;
  readonly blockedAt: string | null;
}

export interface BlockList {
  /** False when the service cannot say (no Brevo, or its key may not read the list). */
  readonly checked: boolean;
  readonly provider: string;
  readonly problem: string | null;
  readonly blocked: BlockedOwner[];
}

export function readBlockList(client: ApiClient): Promise<BlockList> {
  return client.get('/api/notifications/blocked');
}

/** Takes an owner's address off the mail service's block-list. Wrong addresses bounce and are blocked again. */
export function unblockAddress(client: ApiClient, email: string): Promise<{ email: string; flat: string; note: string }> {
  return client.post('/api/notifications/unblock', { email });
}

// --- tax invoices waiting for the treasurer ------------------------------------

export interface TaxInvoiceRequest {
  readonly id: string;
  readonly documentId: string;
  readonly flatNo: string;
  readonly proformaNo: string;
  readonly period: string;
  readonly grossPaise: number;
  readonly receiptNos: string;
  readonly paidOn: string;
  readonly paidPaise: number;
  readonly requestedBy: string | null;
  readonly requestedAt: string;
  readonly taxInvoiceNo: string | null;
  readonly decidedAt?: string;
  readonly email?: { readonly state: 'sent' | 'failed' | 'blocked' | 'in-app' | 'none'; readonly note: string | null; readonly at: string | null };
}

export interface TaxInvoiceQueue {
  readonly available: boolean;
  readonly mode: 'immediate' | 'approval' | 'on-release';
  readonly pending: TaxInvoiceRequest[];
  readonly recent: TaxInvoiceRequest[];
}

export function listTaxInvoiceQueue(client: ApiClient): Promise<TaxInvoiceQueue> {
  return client.get('/api/tax-invoice-requests');
}

export interface TaxInvoiceApproval {
  readonly approved: number;
  readonly failed: number;
  readonly results: ReadonlyArray<{ id: string; ok: boolean; flatNo?: string; taxInvoiceNo?: string; email?: string; emailNote?: string; error?: string }>;
}

export function approveTaxInvoices(client: ApiClient, ids: string[]): Promise<TaxInvoiceApproval> {
  return client.post('/api/tax-invoice-requests/approve', { ids });
}

export function resendTaxInvoice(client: ApiClient, documentId: string, topNote?: string): Promise<{ email: string; note: string }> {
  return client.post(`/api/billing/documents/${encodeURIComponent(documentId)}/resend-tax-invoice`,
    topNote === undefined || topNote.trim() === '' ? {} : { note: topNote.trim() });
}

// --- a month's tax invoices ------------------------------------------------------

export interface PeriodTaxInvoiceRow {
  readonly documentId: string;
  readonly flatNo: string;
  readonly owner: string | null;
  readonly state: string;
  readonly proformaNo: string;
  readonly taxInvoiceNo: string | null;
  readonly grossPaise: number;
  readonly invoiceType: 'B2B' | 'B2C';
  readonly gstin: string | null;
  readonly emails: string[];
  readonly paid: boolean;
  readonly emailed: boolean;
  readonly lastEmail: string | null;
}

export interface PeriodTaxInvoices {
  readonly period: string;
  readonly mode: 'immediate' | 'approval' | 'on-release';
  readonly gst: { readonly chargeGst: boolean; readonly approved: boolean };
  readonly counts: {
    readonly total: number; readonly waiting: number; readonly notReleased: number; readonly issued: number;
    readonly emailed: number; readonly b2b: number; readonly noEmail: number;
  };
  readonly emailsHeld: boolean;
  readonly rows: PeriodTaxInvoiceRow[];
}

export function listPeriodTaxInvoices(client: ApiClient, period: string): Promise<PeriodTaxInvoices> {
  return client.get(`/api/billing/periods/${encodeURIComponent(period)}/tax-invoices`);
}

export function generatePeriodTaxInvoices(client: ApiClient, period: string): Promise<{
  issued: number; failed: number; alreadyIssued: number; remaining?: number;
  results: ReadonlyArray<{ flatNo: string; ok: boolean; taxInvoiceNo?: string; error?: string }>;
}> {
  return client.post(`/api/billing/periods/${encodeURIComponent(period)}/generate-tax-invoices`, {});
}

export function sendPeriodTaxInvoices(client: ApiClient, period: string, topNote?: string): Promise<{
  attempted: number; remaining: number; results: ReadonlyArray<{ documentId: string; outcome: string; note: string }>;
}> {
  return client.post(`/api/billing/periods/${encodeURIComponent(period)}/send-tax-invoices`, {
    limit: 40, ...(topNote === undefined || topNote.trim() === '' ? {} : { note: topNote.trim() }),
  });
}

// --- the demo resident for the payment gateway review --------------------------

export interface DemoResidentState {
  readonly exists: boolean;
  readonly active: boolean;
  readonly email: string | null;
  readonly proformaNo: string | null;
  readonly billPaise: number | null;
  readonly billState: string | null;
}

export function getDemoResident(client: ApiClient): Promise<DemoResidentState> {
  return client.get('/api/admin/demo-resident');
}

export function makeDemoResident(client: ApiClient, email: string): Promise<{ created: boolean; state: DemoResidentState }> {
  return client.post('/api/admin/demo-resident', { email });
}

export function switchOffDemoResident(client: ApiClient): Promise<{ changed: boolean; state: DemoResidentState }> {
  return client.post('/api/admin/demo-resident/switch-off', {});
}

// --- re-issuing a month's tax invoices ---------------------------------------------

export interface ReissuePlan {
  readonly period: string;
  readonly on: string;
  readonly newSeries: string;
  readonly counts: { readonly found: number; readonly ready: number; readonly leftAlone: number; readonly paidOrPartlyPaid: number; readonly withoutEmail: number };
  readonly totals: { readonly grossPaise: number; readonly movedToAdvancePaise: number };
  readonly leftAlone: ReadonlyArray<{ flatNo: string; taxInvoiceNo: string; why: string }>;
  readonly rows: ReadonlyArray<{ documentId: string; flatNo: string; taxInvoiceNo: string; proformaNo: string; grossPaise: number; settledPaise: number; emails: string[]; blocked: string | null }>;
  readonly done: ReadonlyArray<{ flatNo: string; oldNo: string; newNo: string; creditNoteNo: string | null; grossPaise: number; at: string }>;
}

export function reissuePlan(client: ApiClient, period: string): Promise<ReissuePlan> {
  return client.get(`/api/billing/periods/${encodeURIComponent(period)}/reissue`);
}

export function runReissue(client: ApiClient, period: string, reason: string): Promise<{
  reissued: number; failed: number; remaining: number; results: ReadonlyArray<{ flatNo: string; oldNo: string; ok: boolean; newNo?: string; error?: string }>;
}> {
  return client.post(`/api/billing/periods/${encodeURIComponent(period)}/reissue`, { reason, confirm: true, limit: 20 });
}

/** A sample re-issued invoice: done and rolled back on the server; only the PDF comes back. */
export function reissueSamplePdf(client: ApiClient, period: string, documentId?: string): Promise<Blob> {
  return client.call<Blob>(`/api/billing/periods/${encodeURIComponent(period)}/reissue/sample`, {
    method: 'POST', body: documentId === undefined ? {} : { documentId }, expect: 'blob',
  });
}

// --- the office's message at the top of an e-mail ------------------------------

export function listQuickMessages(client: ApiClient): Promise<{ messages: string[] }> {
  return client.get('/api/email/quick-messages');
}

export function saveQuickMessages(client: ApiClient, messages: string[]): Promise<{ messages: string[] }> {
  return client.put('/api/email/quick-messages', { messages });
}

export interface EmailPreview {
  readonly to: string[]; readonly subject: string; readonly text: string; readonly html: string; readonly topNote: string;
}

/** The next tax invoice e-mail of the month as it would go, with the message filled in. Sends nothing. */
export function previewPeriodTaxInvoiceEmail(client: ApiClient, period: string, topNote?: string): Promise<EmailPreview & { documentId: string }> {
  return client.post(`/api/billing/periods/${encodeURIComponent(period)}/send-tax-invoices/preview`,
    topNote === undefined || topNote.trim() === '' ? {} : { note: topNote.trim() });
}

// --- this month: the monthly cycle ----------------------------------------------

export interface CycleStatus {
  readonly period: string;
  readonly today: string;
  readonly auto: { readonly on: boolean; readonly startFrom: string | null; readonly maker: string | null; readonly since: string | null };
  readonly counts: {
    readonly total: number; readonly draft: number; readonly approved: number; readonly released: number;
    readonly taxInvoice: number; readonly cancelled: number; readonly proformaEmailed: number;
    readonly taxInvoiceEmailed: number; readonly taxInvoiceUnsent: number; readonly problems: number;
  };
  readonly dueOn: string | null;
  readonly people: { readonly maker: string | null; readonly approver: string | null };
  readonly draftIds: readonly string[];
  readonly checks: { readonly emailDelivers: boolean; readonly emailProvider: string; readonly taxIdentityConfirmed: boolean; readonly gstSignedOff: boolean };
  readonly lastRun: { readonly at: string; readonly detail: Record<string, unknown> | null } | null;
  readonly lastReminder: { readonly at: string; readonly detail: { to?: string[]; lines?: string[] } | null } | null;
  readonly todo: readonly string[];
}

export function cycleStatus(client: ApiClient, period?: string): Promise<CycleStatus> {
  return client.get(`/api/cycle/status?period=${encodeURIComponent(period ?? '')}`);
}

export interface CycleResult {
  readonly period: string; readonly released: number; readonly converted: number; readonly moreToDo: boolean;
  readonly drafted: { readonly created: number; readonly note: string | null };
  readonly proformaEmails: { readonly sent: number; readonly failed: number };
  readonly notConverted: ReadonlyArray<{ readonly proformaNo: string; readonly why: string }>;
  readonly taxInvoicesIssued: number;
  readonly taxInvoiceEmails: { readonly sent: number; readonly notSent: number; readonly held: boolean };
}

export function advanceCycle(client: ApiClient): Promise<CycleResult> {
  return client.post('/api/cycle/advance', {});
}

export function setAutoCycle(client: ApiClient, on: boolean, startFrom?: string): Promise<{ on: boolean; startFrom: string | null; maker: string }> {
  return client.put('/api/cycle/settings', startFrom === undefined ? { on } : { on, startFrom });
}

export interface EmailProblem {
  readonly documentId: string; readonly flatId: string; readonly flatNo: string; readonly owner: string | null;
  readonly emails: string | null; readonly kind: 'proforma' | 'tax-invoice'; readonly reference: string;
  readonly period: string; readonly failure: string; readonly note: string; readonly at: string;
}

export function listEmailProblems(client: ApiClient): Promise<{ problems: EmailProblem[] }> {
  return client.get('/api/cycle/email-problems');
}

export function approveBill(client: ApiClient, documentId: string, on: string): Promise<unknown> {
  return client.post(`/api/billing/documents/${encodeURIComponent(documentId)}/approve`, { on });
}
