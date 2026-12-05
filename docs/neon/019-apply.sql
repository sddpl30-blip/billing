-- Applies migration 019 (an issued tax invoice cannot be changed) to a database
-- that already has 001–018. Run it once in Neon's SQL Editor, on the
-- societybooks database. It records itself in schema_migrations with the
-- checksum the migration runner computes.
--
-- GENERATED from server/migrations/019_issued_invoice_protection.sql. Do not edit.

-- Migration 019: an issued tax invoice cannot be changed.
--
-- Once a proforma has become a tax invoice, what makes it that invoice -- its
-- number, flat, period, dates, amounts, the entry it posted and its lines --
-- is fixed. The only thing that may still happen to it is cancellation, which
-- the books answer with a credit note. A mistake is corrected by a credit or
-- debit note, never by editing the invoice. The stored copy of the PDF
-- (generated_documents) is fixed too, and cannot be deleted.
--
-- This was already how the application behaved. It is now enforced by the
-- database as well, so no route, script or manual statement can quietly
-- rewrite a document that has gone to an owner. Opening dues brought forward
-- are not tax invoices and are left alone (they have their own correction).

BEGIN;

CREATE OR REPLACE FUNCTION protect_issued_tax_invoice() RETURNS TRIGGER AS $$
BEGIN
  IF OLD.state = 'tax-invoice' AND OLD.opening_batch_id IS NULL THEN
    IF NEW.state NOT IN ('tax-invoice', 'cancelled') THEN
      RAISE EXCEPTION 'tax invoice % cannot go back to %; cancel it and raise a credit note', OLD.tax_invoice_no, NEW.state;
    END IF;
    IF NEW.tax_invoice_no IS DISTINCT FROM OLD.tax_invoice_no
       OR NEW.proforma_no IS DISTINCT FROM OLD.proforma_no
       OR NEW.flat_id IS DISTINCT FROM OLD.flat_id
       OR NEW.period IS DISTINCT FROM OLD.period
       OR NEW.issued_on IS DISTINCT FROM OLD.issued_on
       OR NEW.due_on IS DISTINCT FROM OLD.due_on
       OR NEW.converted_on IS DISTINCT FROM OLD.converted_on
       OR NEW.gross IS DISTINCT FROM OLD.gross
       OR NEW.estimated_tax IS DISTINCT FROM OLD.estimated_tax
       OR NEW.posted_entry_id IS DISTINCT FROM OLD.posted_entry_id THEN
      RAISE EXCEPTION 'tax invoice % has been issued and cannot be changed; correct it with a credit or debit note', OLD.tax_invoice_no;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER billing_documents_issued_fixed
  BEFORE UPDATE ON billing_documents
  FOR EACH ROW EXECUTE FUNCTION protect_issued_tax_invoice();

CREATE OR REPLACE FUNCTION protect_issued_invoice_lines() RETURNS TRIGGER AS $$
DECLARE
  doc UUID;
  issued BOOLEAN;
BEGIN
  doc := CASE WHEN TG_OP = 'INSERT' THEN NEW.document_id ELSE OLD.document_id END;
  SELECT (d.tax_invoice_no IS NOT NULL AND d.opening_batch_id IS NULL AND d.state IN ('tax-invoice', 'cancelled'))
    INTO issued FROM billing_documents d WHERE d.id = doc;
  IF COALESCE(issued, false) THEN
    RAISE EXCEPTION 'the lines of an issued tax invoice cannot be changed; correct it with a credit or debit note';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER billing_document_lines_issued_fixed
  BEFORE INSERT OR UPDATE OR DELETE ON billing_document_lines
  FOR EACH ROW EXECUTE FUNCTION protect_issued_invoice_lines();

CREATE OR REPLACE FUNCTION protect_stored_documents() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.kind IN ('tax-invoice', 'credit-note', 'debit-note', 'receipt') THEN
      RAISE EXCEPTION 'a stored % cannot be deleted', OLD.kind;
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.kind IN ('tax-invoice', 'credit-note', 'debit-note', 'receipt')
     AND (NEW.render_payload IS DISTINCT FROM OLD.render_payload
          OR NEW.sha256 IS DISTINCT FROM OLD.sha256
          OR NEW.kind IS DISTINCT FROM OLD.kind
          OR NEW.document_id IS DISTINCT FROM OLD.document_id
          OR NEW.payment_id IS DISTINCT FROM OLD.payment_id
          OR NEW.adjustment_id IS DISTINCT FROM OLD.adjustment_id) THEN
    RAISE EXCEPTION 'a stored % cannot be changed', OLD.kind;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER generated_documents_fixed
  BEFORE UPDATE OR DELETE ON generated_documents
  FOR EACH ROW EXECUTE FUNCTION protect_stored_documents();

INSERT INTO schema_migrations (version, checksum) VALUES ('019_issued_invoice_protection.sql', 'e3ec623316a16fb3');

COMMIT;
