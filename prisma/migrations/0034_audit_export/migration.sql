-- Signed audit exports (T6.10; D-60, INV-08; D-107).
--
-- D-60 keeps the private signing key outside the database and publishes only
-- the key id and the public key, so an artifact signed before a rotation still
-- verifies afterwards. `audit_signing_keys` is therefore append-only: a key is
-- added once, never rewritten and never deleted, and rotation adds a row.
--
-- `audit_export_artifacts` holds one export: the canonical document that was
-- signed, the detached Ed25519 signature and the key that made it. D-60 keeps
-- an export for seven days, so the ceiling is a table CHECK and not only a
-- service rule: a row that outlives it would be a copy of history kept past the
-- approved period, whatever the code did. Artifacts are not append-only,
-- because dropping an expired copy is the retention the record describes.
--
-- Export bytes stay in PostgreSQL until D-61 approves private object storage;
-- the code contract does not depend on the provider. Both tables follow the
-- application role's boundary (D-103, D-104): SELECT and INSERT, no update and
-- no delete, and one explicit policy so the grants are what limit the role.

CREATE TABLE "audit_signing_keys" (
  "key_id" VARCHAR(64) PRIMARY KEY,
  "algorithm" VARCHAR(16) NOT NULL DEFAULT 'ed25519',
  "public_key" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "audit_signing_keys_algorithm"
    CHECK ("algorithm" = 'ed25519'),
  CONSTRAINT "audit_signing_keys_key_id"
    CHECK ("key_id" ~ '^[A-Za-z0-9._-]{1,64}$')
);

CREATE FUNCTION "audit_signing_keys_append_only"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit_signing_keys is append-only' USING ERRCODE = 'P0001';
END;
$$;

CREATE TRIGGER "audit_signing_keys_no_update"
  BEFORE UPDATE ON "audit_signing_keys"
  FOR EACH ROW EXECUTE FUNCTION "audit_signing_keys_append_only"();

CREATE TRIGGER "audit_signing_keys_no_delete"
  BEFORE DELETE ON "audit_signing_keys"
  FOR EACH ROW EXECUTE FUNCTION "audit_signing_keys_append_only"();

CREATE TRIGGER "audit_signing_keys_no_truncate"
  BEFORE TRUNCATE ON "audit_signing_keys"
  FOR EACH STATEMENT EXECUTE FUNCTION "audit_signing_keys_append_only"();

CREATE TABLE "audit_export_artifacts" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "scope_key" VARCHAR(80) NOT NULL,
  "key_id" VARCHAR(64) NOT NULL,
  "signature" TEXT NOT NULL,
  "document" JSONB NOT NULL,
  "event_count" INTEGER NOT NULL,
  "first_seq" BIGINT,
  "last_seq" BIGINT,
  "head_hash" CHAR(64),
  "requested_by" VARCHAR(128) NOT NULL,
  "request_id" VARCHAR(128),
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "expires_at" TIMESTAMPTZ NOT NULL,
  CONSTRAINT "audit_export_artifacts_tenant"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants" ("id") ON DELETE CASCADE,
  CONSTRAINT "audit_export_artifacts_key"
    FOREIGN KEY ("key_id") REFERENCES "audit_signing_keys" ("key_id"),
  CONSTRAINT "audit_export_artifacts_ttl"
    CHECK ("expires_at" > "created_at" AND "expires_at" <= "created_at" + interval '7 days'),
  CONSTRAINT "audit_export_artifacts_events"
    CHECK ("event_count" >= 0)
);

CREATE INDEX "audit_export_artifacts_tenant_created_idx"
  ON "audit_export_artifacts" ("tenant_id", "created_at" DESC);

CREATE INDEX "audit_export_artifacts_expires_idx"
  ON "audit_export_artifacts" ("expires_at");

-- The append path signs and stores; it never changes a stored key or an
-- existing artifact, and it never removes one.
GRANT SELECT, INSERT ON TABLE "audit_signing_keys" TO "velaris_app";
GRANT SELECT, INSERT ON TABLE "audit_export_artifacts" TO "velaris_app";

ALTER TABLE "audit_signing_keys" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audit_export_artifacts" ENABLE ROW LEVEL SECURITY;

-- Supabase enables row security on every new public table; the grants stay the
-- boundary (D-104), so each table gets the same explicit policy as the rest.
SELECT "velaris_app_policy"('audit_signing_keys'::regclass);
SELECT "velaris_app_policy"('audit_export_artifacts'::regclass);
