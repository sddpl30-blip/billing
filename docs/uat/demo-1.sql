-- UAT ONLY: the demo resident ICICI is shown.
--
-- Creates flat DEMO-1, owner "Demo Resident", a resident login for the demo
-- e-mail (sign-in by e-mailed code, no password), and one released bill of
-- INR 100.00 for the current month. A proforma posts nothing to the books.
--
-- Run it in Neon's SQL Editor on the UAT database (societybooks-uat), after
-- the UAT setup in docs/UAT-SETUP.md (migrations and demo seed). Put the demo
-- e-mail on the line marked CHANGE THIS first.
--
-- It refuses to run on a database that has a live (production) society, so it
-- cannot touch the live portal. Running it twice changes nothing.

DO $$
DECLARE
  demo_email TEXT := lower(trim('PUT-DEMO-EMAIL-HERE'));   -- CHANGE THIS
  soc UUID; maker UUID; checker UUID; flat UUID; own UUID; usr UUID; doc UUID;
  bill_period TEXT := to_char(current_date, 'Mon YYYY');
BEGIN
  IF demo_email = 'put-demo-email-here' OR demo_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'Put the demo e-mail on the line marked CHANGE THIS first.';
  END IF;
  IF EXISTS (SELECT 1 FROM societies WHERE mode = 'production') THEN
    RAISE EXCEPTION 'This database has a live society. This script is for the UAT database only. Nothing was changed.';
  END IF;
  IF (SELECT count(*) FROM societies WHERE mode = 'demo') <> 1 THEN
    RAISE EXCEPTION 'Expected exactly one demo society (from the UAT seed). Nothing was changed.';
  END IF;
  SELECT id INTO soc FROM societies WHERE mode = 'demo';
  SELECT u.id INTO maker FROM users u JOIN user_roles r ON r.user_id = u.id
   WHERE u.society_id = soc AND r.role = 'manager' AND u.is_active ORDER BY u.created_at LIMIT 1;
  SELECT u.id INTO checker FROM users u JOIN user_roles r ON r.user_id = u.id
   WHERE u.society_id = soc AND r.role = 'treasurer' AND u.is_active AND u.id <> maker ORDER BY u.created_at LIMIT 1;
  IF maker IS NULL OR checker IS NULL THEN
    RAISE EXCEPTION 'The demo society needs a manager and a treasurer (the UAT seed makes both).';
  END IF;

  INSERT INTO flats (society_id, flat_no, wing, floor, billing_area_sqft, area_basis)
  VALUES (soc, 'DEMO-1', 'DEMO', 0, 1, 'super-built-up')
  ON CONFLICT (society_id, flat_no) DO NOTHING;
  SELECT id INTO flat FROM flats WHERE society_id = soc AND flat_no = 'DEMO-1';

  INSERT INTO owners (society_id, full_name, email) VALUES (soc, 'Demo Resident', demo_email)
  ON CONFLICT (society_id, email) DO UPDATE SET full_name = 'Demo Resident';
  SELECT id INTO own FROM owners WHERE society_id = soc AND email = demo_email;

  IF NOT EXISTS (SELECT 1 FROM flat_ownership WHERE flat_id = flat AND role = 'owner' AND held_until IS NULL) THEN
    INSERT INTO flat_ownership (flat_id, owner_id, role, held_from) VALUES (flat, own, 'owner', current_date);
  END IF;

  INSERT INTO users (society_id, email, password_hash, owner_id) VALUES (soc, demo_email, NULL, own)
  ON CONFLICT (society_id, email) DO UPDATE SET owner_id = own, is_active = true;
  SELECT id INTO usr FROM users WHERE society_id = soc AND email = demo_email;
  INSERT INTO user_roles (user_id, role) VALUES (usr, 'resident') ON CONFLICT DO NOTHING;

  -- The INR 100 bill, made by the manager and approved by the treasurer.
  IF NOT EXISTS (SELECT 1 FROM billing_documents WHERE flat_id = flat AND period = bill_period AND state <> 'cancelled') THEN
    INSERT INTO billing_documents (society_id, proforma_no, flat_id, period, estimated_tax, gross, issued_on, due_on, state)
    VALUES (soc, 'DEMO/PI/' || to_char(current_date, 'YYYYMM'), flat, bill_period, 0, 10000, current_date, current_date + 10, 'draft')
    RETURNING id INTO doc;
    INSERT INTO billing_document_lines (document_id, head, amount, taxable, position) VALUES (doc, 'maintenance', 10000, false, 0);
    INSERT INTO approvals (society_id, subject_table, subject_id, requested_by, decided_by, decided_at, decision)
    VALUES (soc, 'billing_documents', doc, maker, checker, now(), 'approved');
    UPDATE billing_documents SET state = 'approved', approved_by = checker, approved_on = current_date WHERE id = doc;
    UPDATE billing_documents SET state = 'released' WHERE id = doc;
  END IF;

  RAISE NOTICE 'Done: DEMO-1, Demo Resident, %, bill INR 100.00 for %.', demo_email, bill_period;
END $$;

-- What it made (one row):
SELECT f.flat_no, o.full_name, u.email, d.proforma_no, d.period, d.gross / 100.0 AS rupees, d.state
  FROM flats f
  JOIN flat_ownership fo ON fo.flat_id = f.id AND fo.role = 'owner' AND fo.held_until IS NULL
  JOIN owners o ON o.id = fo.owner_id
  JOIN users u ON u.owner_id = o.id
  LEFT JOIN billing_documents d ON d.flat_id = f.id AND d.state <> 'cancelled'
 WHERE f.flat_no = 'DEMO-1';
