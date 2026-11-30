-- Audit purge ledger partition names (T6.10; D-60, D-90).
--
-- Migration 0029 makes a ledger row the evidence for a floor rise, but it
-- accepts a row with an empty `dropped_partitions`. Such a row claims a purge
-- and names nothing that left, yet the head guard and the verification walk
-- both accept it: the row exists and `existingPartitions` has no name to check.
--
-- This CHECK requires at least one name, and every name must be a month
-- partition of `audit_events` (`audit_events_YYYY_MM`). `array_to_string`
-- joins the list with a comma, and the anchored pattern accepts one or more
-- names and nothing else, so `{}`, a foreign table name and a name with a
-- suffix all fail. A null element is not a name, and `array_to_string` would
-- skip it, so the CHECK refuses that case too.

ALTER TABLE "audit_purge_ledger"
  ADD CONSTRAINT "audit_purge_ledger_partitions_named"
  CHECK (
    array_position("dropped_partitions", NULL) IS NULL
    AND array_to_string("dropped_partitions", ',')
      ~ '^audit_events_[0-9]{4}_[0-9]{2}(,audit_events_[0-9]{4}_[0-9]{2})*$'
  );
