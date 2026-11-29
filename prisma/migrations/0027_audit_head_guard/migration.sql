-- Audit chain head guard (T6.10; D-60, D-89).
--
-- `audit_chains` holds the newest sequence and hash of each scope. The hash
-- chain and this table live in the same database, so the walk can only prove
-- that the rows and the head agree with each other: one update that rewinds the
-- head, next to a drop of the newest partition, presents a shorter history that
-- verifies clean. This migration makes the head the second witness inside the
-- database; `npm run audit:verify` keeps a third one outside it (an anchor file).
--
-- The append path makes exactly two writes to a head row:
--   1. INSERT ... ON CONFLICT DO UPDATE SET last_seq = last_seq + 1, which keeps
--      the previous hash and reserves the new sequence under the row lock.
--   2. UPDATE ... SET last_hash = <new hash> WHERE last_seq = <reserved>, which
--      stores the hash without moving the sequence.
-- Anything else is refused: a rewind, a jump, a rewind to a different hash, a
-- scope-key change, a delete or a truncate.

CREATE OR REPLACE FUNCTION "audit_chains_guard"()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."scope_key" IS DISTINCT FROM OLD."scope_key" THEN
    RAISE EXCEPTION 'audit_chains scope key is immutable';
  END IF;

  -- The reservation step: exactly one sequence forward, same predecessor hash.
  IF NEW."last_seq" = OLD."last_seq" + 1
     AND NEW."last_hash" IS NOT DISTINCT FROM OLD."last_hash" THEN
    RETURN NEW;
  END IF;

  -- The seal step: the hash for the sequence just reserved. A stored hash can
  -- never be cleared, because that would leave a sealed sequence unsealed.
  IF NEW."last_seq" = OLD."last_seq"
     AND NEW."last_hash" IS DISTINCT FROM OLD."last_hash"
     AND NOT (OLD."last_hash" IS NOT NULL AND NEW."last_hash" IS NULL) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'audit_chains allows only a one-step advance';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "audit_chains_one_step"
  BEFORE UPDATE ON "audit_chains"
  FOR EACH ROW EXECUTE FUNCTION "audit_chains_guard"();

-- A deleted head cannot be re-inserted at a lower sequence if the delete is
-- refused. Truncate has its own trigger because a row trigger never sees it.
CREATE OR REPLACE FUNCTION "audit_chains_reject_removal"()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_chains is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "audit_chains_no_delete"
  BEFORE DELETE ON "audit_chains"
  FOR EACH ROW EXECUTE FUNCTION "audit_chains_reject_removal"();

CREATE TRIGGER "audit_chains_no_truncate"
  BEFORE TRUNCATE ON "audit_chains"
  FOR EACH STATEMENT EXECUTE FUNCTION "audit_chains_reject_removal"();
