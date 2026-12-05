# ICICI payment gateway: UAT on the live portal

What is built (UAT only):
- The demo flat DEMO-1 gets **Pay online through the bank**, with a consent tick for the Terms and Refund Policy.
- The amount is the flat's dues, read by the server. The browser never sets it.
- The order is signed and sent to `initiateSale`, and the payer goes to the bank's test page.
- The bank sends the payer back to `/api/pay/online/return`:
  - the signature is checked and stored;
  - the bank's status API (`/tsp/pg/api/command`, STATUS) then decides the outcome;
  - the payer sees one of three screens: received, being confirmed ("please do not pay again"), or not completed.
- Holds, not paid: a forged signature, an amount that differs from the order, and a second payment while one is pending.
- A reply about an order we never made is recorded as unmatched.
- Every request and reply is kept raw in `payment_gateway_events`.
- In UAT nothing reaches the books: no receipt and no ledger entry. Real flats do not see the button.

Built to ICICI's "Initiate Sale & Transaction APIs (UAT)" and the Gateway
Interface Specification v0.4. The hash function reproduces the bank's own
sample hashes for the status request, the refund request and a real payment
advice. Payment Advice (the bank's webhook) is received at
`/api/pay/online/advice`. Ask ICICI to map it to the MID:
`https://billing-five-kappa.vercel.app/api/pay/online/advice`.

UAT test payment details (from the bank's document):
- Card: 4761 3400 0000 0035, expiry 12/26, CVV 123, OTP 123456.
- Net banking: "CC Avenue Test Bank", login/OTP 123456.
- UPI: test@ybl.

## Switching it on (UAT)

1. Neon (live database, SQL Editor): run `docs/neon/018-apply.sql` once.
   Migrations 013 to 017 must already be applied.
2. Vercel → project → Settings → Environment Variables (Production), add:

   | Name | Value |
   |---|---|
   | `ICICI_PG_MID` | the UAT MID |
   | `ICICI_PG_AGG_ID` | the UAT Aggregator ID |
   | `ICICI_PG_KEY` | the UAT key |
   | `ICICI_PG_URL` | `https://pgpayuat.icici.bank.in` |
   | `ICICI_PG_MODE` | `uat` |

   Never put a key in the repository, in chat, or in a `VITE_` variable.
3. Redeploy. Sign in as the demo resident and open Pay. The bank box appears only for DEMO-1.

## Live

Live is not built yet. It means:
- the receipt, posted through the existing receipt code and keyed on the order;
- the receipt e-mail;
- refunds;
- the office's Online payments screen.

`ICICI_PG_MODE=live` is refused until then, and the Secretary's "go live" comes only after the UAT results.
