-- Applies migration 020 (round off on a bill) to a database that already has
-- 001–019. Run it once in Neon's SQL Editor, on the societybooks database. It
-- records itself in schema_migrations with the checksum the migration runner
-- computes.
--
-- GENERATED from server/migrations/020_round_off.sql. Do not edit.

-- Migration 020: round off on a bill.
--
-- A bill's total (lines plus GST) may be rounded to the rupee, by the method
-- the committee approves in Settings (billing.roundOff). The difference is a
-- line of its own, head 'roundoff', never taxable, so the GST base and the
-- CGST and SGST are unchanged and only the total moves. It is a few paise:
-- positive when rounded up, negative when rounded down, never zero (no line
-- is written then). It is credited, or debited, to income account 4070.
--
-- Bills already raised are not touched: the line is only ever written for a
-- month the setting covers.

BEGIN;

ALTER TABLE billing_document_lines DROP CONSTRAINT billing_document_lines_head_check;
ALTER TABLE billing_document_lines ADD CONSTRAINT billing_document_lines_head_check
  CHECK (head IN ('maintenance','sinking','festival','rental','reimbursement','other','roundoff'));

ALTER TABLE billing_document_lines DROP CONSTRAINT billing_document_lines_amount_check;
ALTER TABLE billing_document_lines ADD CONSTRAINT billing_document_lines_amount_check
  CHECK (amount > 0 OR (head = 'roundoff' AND amount <> 0 AND amount BETWEEN -99 AND 99));
ALTER TABLE billing_document_lines ADD CONSTRAINT billing_document_lines_roundoff_small
  CHECK (head <> 'roundoff' OR (amount BETWEEN -99 AND 99 AND NOT taxable));

INSERT INTO accounts (society_id, code, name, class, grp, is_cash, control)
SELECT id, '4070', 'Round off', 'income', 'Maintenance charges', false, NULL FROM societies
ON CONFLICT (society_id, code) DO NOTHING;

INSERT INTO schema_migrations (version, checksum) VALUES ('020_round_off.sql', '0784f52deb2b0ec8');

COMMIT;
