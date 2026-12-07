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
| Vercel environment variables | Secrets must never pass through the portal | Health page and the This month screen show what is missing |
| `CRON_SECRET` in Vercel | The 6 am run is refused without it | This month → "Last run" shows a time every morning |
| E-mail service keys (Brevo) | Secret | This month shows "No e-mail service is set up" if missing |
| ICICI payment gateway keys and activation | Bank-side activation; secret keys | Resident pay page shows the bank's own error code |
| Code changes (new features, permissions) | Code | — |
