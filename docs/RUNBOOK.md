# MVRA billing portal: runbook

The Secretary and Treasurer run everything below from the portal. The last section lists the few things that need the developer, and why.

## Every month (Office → Approvals & admin → **This month**)

| Step | Who | With the monthly cycle ON |
|---|---|---|
| 1. Bills (PI) drafted | maker (whoever switched the cycle on) | Automatic on the 1st, 6 am |
| 2. Approve the bills | **Treasurer** (never the maker) | Press **Approve N bill(s)**. A reminder e-mail arrives each morning while bills wait |
| 3. Release and e-mail to owners | automatic | Goes as soon as you approve, or by itself at 6 am |
| 4. Tax invoice | automatic | Issued on payment, or on the due date if unpaid |
| 5. E-mail the tax invoices | automatic | Only once "Tax identity confirmed" is approved (Settings & GST). Re-issued invoices go from Tax invoices → Review, with the message on top |
| 6. E-mail problems | **Secretary** | Fix the address in the list and press **Resend** |

**Switching the cycle on:** This month → "First month to bill automatically" → **Switch on**. Use the **Secretary** login, so the Treasurer can approve; the person who switches it on becomes the maker. **Switch off** stops everything automatic.

**Run next step now** does the automatic steps straight away, in batches. Long months never time out ("Something went wrong").

## New in this release

- **Report e-mails:** after every PI, tax invoice, receipt approval or re-issue run, a report with a CSV (flat, owner, document no., amount, e-mail, status, reason) goes out. Flats that were left out are listed too. A month-end summary (billed, received, still owed) goes on the 1st of the next month. To choose who gets them, go to Settings & GST → **Report e-mails**: up to 10 addresses, default `mvra2026@gmail.com`. This month → **E-mail PI report / tax invoice report / month summary** sends one now.
- **Round off:** Settings & GST → *Round off the bill total* (ceiling, nearest, nearest 50 paise, none), from a month you choose. The **Secretary** saves it and the **Treasurer** approves it. It appears as its own line on the bill; GST does not change.
- **Tax invoice on the due date:** Settings & GST → on/off. Off means a tax invoice is issued only when payment comes. The Secretary saves it and the Treasurer approves it. Confirm with the CA first.
- **Bills from a sheet** (Secretary): upload a CSV (flat, month, amount or sq ft). Check the preview, then raise the bills as drafts. The **Treasurer** approves them on This month. One file can hold several months.
- **Bulk payments** (Secretary): Receipts → upload the bank sheet. Leave "Send to the Treasurer" ticked. The **Treasurer** then presses Approve all.
- **Arrears check:** upload the committee's dues sheet (for example "Upto Sept 2026") and compare it with the books flat by flat. This only reads; it changes nothing.
- **Reversed receipts** show as *Reversed on DATE: reason* in the list and on the receipt PDF.
- **Manager's login e-mail:** Users & roles → **E-mail**. This works for manager, resident and auditor logins only; it never works for the Treasurer or Secretary.

## Fixing mistakes

- **Wrong address or prefix on issued tax invoices:** fix it in Society profile, or set a new prefix in Settings & GST. Then go to Tax invoices → **Re-issue**:
  1. Dry run.
  2. Sample PDF.
  3. Reason and Run.
  4. Mapping CSV.
  5. Send from Review, with the "ignore the previous e-mail" quick message on top.
- **Re-issue finds 0 invoices:** the old invoices already use the current series. Set a new invoice prefix first (for example `MVRA/TI`).
- **Owner did not get a mail:** This month → E-mail problems. For an address on the mail service's block-list, use Flats & owners → **Unblock**.
- **Message on top of an e-mail:** a box on every send screen, with a preview. `[date]` and `[invoice no.]` are filled in. When a value is not known, that part of the sentence is left out.

## Needs the developer (not doable from the portal)

| Item | Why | How to check it is fine |
|---|---|---|
| Database migrations (`docs/neon/0NN-apply.sql`) | Changes the database structure | Health page, `/api/system/database` |
| Migration 020 (round off), `docs/neon/020-apply.sql`, before this release goes live | Adds the round-off line and account 4070 | Health page shows schema `020_round_off.sql` |
| Vercel environment variables | Secrets must never pass through the portal | Health page and the This month screen show what is missing |
| `CRON_SECRET` in Vercel | The 6 am run is refused without it | This month → "Last run" shows a time every morning |
| E-mail service keys (Brevo) | Secret | This month shows "No e-mail service is set up" if missing |
| ICICI payment gateway keys and activation | Bank-side activation; secret keys | Resident pay page shows the bank's own error code |
| Code changes (new features, permissions) | Code | — |

## Claude's operator access (ops connector)

Two endpoints let Claude look after the deployment without a browser login.
Both answer 404 until `OPS_TOKEN` is set.

1. In Vercel → Project → Settings → Environment Variables (Production), add
   `OPS_TOKEN` = output of `openssl rand -hex 32`. Add `OPS_ALLOW_WRITE=true`
   only if Claude may change data; leave it out for read-only.
2. Redeploy.
3. In the Claude session, save the same token as a network secret for the
   site's host (Authorization: Bearer). Never paste it in chat.
4. Optional, for deploys/rollbacks/runtime logs: a Vercel token scoped to this
   project, saved the same way for `api.vercel.com`.

- `GET /api/ops/status` — build commit, database reachability and TLS, schema
  version, job and notification queues.
- `POST /api/ops/sql` — `{ "sql": "...", "params": [] }` runs read-only;
  `"write": true` commits (needs `OPS_ALLOW_WRITE=true`); `"script": true` with
  write runs a multi-statement file such as `docs/neon/020-apply.sql`.
  Every write is in the audit trail as `ops.sql` with the statement.
- `POST /api/ops/settle-named-invoices` — `{ "societyId": "..." }` is a dry
  run: for each approved receipt request whose reason names a tax invoice of
  the flat, what would move onto that invoice (from an older bill or the
  advance). `"apply": true` (needs `OPS_ALLOW_WRITE=true`) makes the moves: one
  balanced entry per payment dated the day of the correction, keyed so it is
  never made twice, audited as `payment.settle-named`. Call again while
  `remaining` is above 0. The flat's total owed does not change.

To take the access away: delete `OPS_TOKEN` (or just `OPS_ALLOW_WRITE`) and
redeploy.
