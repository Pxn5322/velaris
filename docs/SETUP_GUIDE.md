---
doc: SETUP_GUIDE
version: 0.1
status: Draft
owner: Engineering/operations owner
depends_on: [ARCHITECTURE, SECURITY, DATABASE]
---
# Setup Guide — VELARIS

Last verified: **2026-11-15** for the hosted deployment and post-deploy smoke in sections 4, 6, 6.1, 6.3 and 6.4. Other sections remain proposed examples until they are rerun on a clean machine. Record the operator and date when a step is rerun.

## Supabase setup decisions (required before database foundation)
- Create separate Supabase projects/environments for development, staging and production as appropriate to budget and risk.
- Record project region, plan capabilities, connection endpoints, pooler mode, migration role, backup/PITR policy and pgvector extension availability.
- Keep database passwords, service-role keys and provider credentials in server-side environment/secret management. Never expose service-role credentials in `NEXT_PUBLIC_*` variables or browser code.
- Verify Prisma schema validation and migration against a disposable development project before relying on commands. Do not run destructive migrations against production without a reviewed plan and human approval.
- Supabase Auth is selected for identity/session. Supabase Storage and Realtime remain undecided and must be evaluated separately against requirements.

## 1. What runs where
| Component | Local | Staging | Production |
| --- | --- | --- | --- |
| Next.js web | local dev process/container | selected web host | selected web host/CDN |
| NestJS API | local dev process/container | selected container host | selected container host |
| Worker | local worker process | worker process/container | isolated worker deployment |
| PostgreSQL/pgvector | Docker/local service | managed DB candidate | managed DB with backups/restore plan |
| Redis/BullMQ | Docker/local service | managed Redis candidate | managed Redis with access restrictions |
| Object storage | local test storage or provider sandbox | separate staging bucket | production bucket with tenant-scoped paths |
| Supabase Auth | local/test project/app configuration | separate staging configuration | production configuration with approved redirects and settings |
| LLM/embedding | fake adapter or development key | separate staging credentials | approved provider/region/data terms not yet selected |
| CI/CD | GitHub Actions | GitHub Actions + staging secrets | gated release workflow with human approval |

Region and data-residency note: **Unknown** until provider/market decisions are approved. Use synthetic data locally and in tests.

**Single-environment decision (owner, 2026-11-05; D-37).** The project uses one Supabase project and one database for local development, CI live checks and the first hosted deployment. Current keys serve all three. A staging split is deliberately not created. Before production: clear all data in the current project, then provision the production environment with its own project, keys and secrets. The table above describes the target shape after that split, not the current state.

**Current hosted deployment (2026-11-10).** `apps/web` runs on Vercel at `https://velaris-web-bice.vercel.app`. `apps/api` runs on Render at `https://velaris-api-aral.onrender.com`. Both use the current Supabase project and keys (D-37). Section 6.3 lists the exact settings and the manual steps.

## 2. Accounts and access [Owner]
| Account | Purpose | Owner | MFA |
| --- | --- | --- | --- |
| Source-control organization | Repository and CI access | Repository owner | required |
| Hosting account | Web/API/worker deployments | Operations owner | required |
| Database provider | PostgreSQL, backups and restore | Operations owner | required |
| Supabase Auth | User identity, sign-in/session and access-token issuance | Security/product owner | required |
| AI/embedding provider | Model inference and embeddings | AI/platform owner | required |
| Object storage provider | Knowledge source files | Operations owner | required |

Create accounts only with explicit owner authorization. Do not paste credentials into this guide or commit them.

## 3. Prerequisites and repository
- Proposed prerequisites: supported Node.js LTS version pinned in `.nvmrc`/toolchain file; package manager and version pinned; Docker/Compose for local dependencies; Git; Python 3 for documentation checker.
- Clone the monorepo and install from the repository root with `npm install` (npm workspaces, single root lockfile; recorded as D-09 on 2026-10-22).
- Generate the Prisma client after every install with `npx prisma generate`. npm blocks install scripts here, so `@prisma/client` exports no `PrismaClient` until this command runs. Type check and build fail without it (observed in CI on 2026-10-26; the CI type-check and build jobs run this step).
- Configure package scripts and workspace tooling as described in `docs/CODE_STYLE.md`.
- Run locally: `npm run dev:api` (NestJS API on port 3000) and `npm run dev:web` (Next.js on port 3001), both from the repository root. Verified 2026-11-02: both servers answered HTTP 200 locally, and registration through the landing page created a workspace end to end.
- The API loads a local `.env` file itself (`apps/api/src/env.ts`, Node's built-in `process.loadEnvFile`, no extra package). It reads `<repo>/.env` first, then `apps/api/.env`. A value that already exists in the process environment always wins, so a deployment secret is never shadowed by a file. A missing file is not an error: CI and unit tests run without one. The API's own connection is `APP_DATABASE_URL`, the least-privilege `velaris_app` role migration `0032_audit_app_role` creates (D-103); it falls back to `DATABASE_URL` only when the role is not configured. Set the role's password out of band with an owner connection; never commit it. `DATABASE_URL` stays the migration and maintenance credential.
- Create the local file once. Copy the names from section 4 and fill the values from your secret store. `apps/web/.env.local` holds the public `NEXT_PUBLIC_*` names and is read by Next.js automatically. Both files are git-ignored.
- If two terminals share one machine, set `PORT` explicitly for the API (`PORT=3000 npm run dev:api`). Node reads `PORT=0` as "pick any free port", so an inherited `PORT=0` moves the API off 3000 and the browser cannot reach it.
- Verify: root `npm install`, `npm run build`, `npm run test`, `npm run lint` and `npm run typecheck` were run on 2026-10-23 (Windows). Build, tests and type check pass; lint reports 0 errors. T6.02 re-ran all of them on 2026-11-04: lint exits 0 with 14 known warnings in two API spec files, and the count is recorded in `AGENTS.md`. Record tool versions with future runs.
- Release-readiness checks (T6.02): `npm run inventory:check` lists every API route and fails on an unguarded one. The load profile needs a running API: `PORT=3100 node apps/api/dist/main.js`, then `MSYS_NO_PATHCONV=1 node scripts/load-profile.mjs --url http://127.0.0.1:3100 --path / --concurrency 8 --duration 10`. The accessibility scan runs inside `npm run e2e:web`, which needs `npm run build:web` first.

## 4. Environment variables (canonical list of names)
Names below are proposed categories for the initial implementation. Add or remove names only when the architecture actually uses them; never record real values here.

The audit export signs with `AUDIT_SIGNING_KEY` and publishes `AUDIT_SIGNING_KEY_ID` with the public half (D-107). Generate the key once with `openssl genpkey -algorithm ed25519 -out audit-signing.pem`, keep it in the deployment secret store and name it, for example `audit-2026-12`. Rotation adds a new id: migration `0034_audit_export` makes `audit_signing_keys` append-only, so an artifact signed with the older key still verifies. A deployment without the pair answers 503 on the export route and changes nothing else. No canonical role holds `audit.export` until the owner records D-60, so the route answers 403 today (D-65).

| Name | Used by | Secret | Where the real value lives |
| --- | --- | --- | --- |
| `NODE_ENV` | web/API/worker | no | runtime environment configuration |
| `DATABASE_URL` | API/worker/migrations | yes | local ignored `.env`; CI/host secret store |
| `APP_DATABASE_URL` | API runtime connection | yes, the least-privilege role | local ignored `.env`; deployment secret store; user `velaris_app` with a password set out of band (D-103) |
| `AUDIT_SIGNING_KEY` | API audit export signing (D-107); PKCS#8 Ed25519 private key, as a literal PEM or on one line with `\n` escapes; when it is absent the export route answers 503 | yes | deployment secret store. It never enters the database, the repository or a log line; the database holds only the public key |
| `AUDIT_SIGNING_KEY_ID` | API audit export signing: the published id of that key, 1 to 64 characters from `A-Z`, `a-z`, `0-9`, `.`, `_` and `-` (D-107) | no | deployment environment configuration; the value is published with the artifact |
| `REDIS_URL` | API/worker BullMQ ingestion queue (D-17); when absent the API keeps the in-process adapter, so it is optional for CI and unit tests | yes | local ignored `.env`; CI/host secret store |
| `NEXT_PUBLIC_SUPABASE_URL` | Next.js browser client and server config | no, public project URL | public app config |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Next.js browser client (portal sign-in); `NEXT_PUBLIC_SUPABASE_ANON_KEY` is accepted as the same setting (T2.04) | no, publishable key; RLS is still required for any direct database exposure | public app config |
| `NEXT_PUBLIC_API_URL` | Next.js browser client (`apps/web/src/lib/api/client.ts`); build-time value | no, public API origin | public app config; set it before the web build because Next.js bakes it into the bundle |
| `SUPABASE_URL` | NestJS API/worker | no, project URL | server environment config (local: `<repo>/.env`) |
| `SUPABASE_PUBLISHABLE_KEY` | NestJS API token verifier (apikey header on `GET /auth/v1/user`) | no, public project key | server environment config |
| `SUPABASE_JWT_ISSUER` | NestJS token verifier, if configured separately | no | server environment config |
| `GROQ_API_KEY` | API `GroqLlmProvider` development adapter (D-18); when absent the factory keeps the offline deterministic adapter, so it is optional for CI and unit tests | yes | local ignored `.env`; CI/host secret store |
| `GROQ_MODEL` | API Groq adapter model name (default `openai/gpt-oss-120b`) | no | runtime environment configuration |
| `WEBHOOK_SECRET_<NAME>` | API webhook signature verification; the `secretRef` column of `integration_endpoints` names the variable (for example `WEBHOOK_SECRET_STRIPE`), so one name serves every tenant that registers it | yes | local ignored `.env`; host secret store |
| `CORS_ORIGIN` | NestJS HTTP CORS allowlist (`src/app.setup.ts`); comma-separated origins | no, defaults to `http://localhost:3000,http://localhost:3001` | server environment config; set the real web origin in every deployment |
| `SUPABASE_SERVICE_ROLE_KEY` | server-only administrative operations, only where justified; `POST /auth/signup` and member creation answer 503 "Account registration is not configured on this deployment" when this name or `SUPABASE_URL` is missing | yes | server secret store; never browser-exposed |
| `LLM_PROVIDER` | API/worker | no | environment config |
| `LLM_API_KEY` | AI adapter | yes | secret store |
| `EMBEDDING_PROVIDER` | worker/API | no | environment config |
| `EMBEDDING_API_KEY` | embedding adapter | yes | secret store |
| `OBJECT_STORAGE_ENDPOINT` | API/worker | usually no | environment config |
| `OBJECT_STORAGE_BUCKET` | API/worker | no | environment config |
| `OBJECT_STORAGE_ACCESS_KEY` | API/worker | yes | secret store |
| `OBJECT_STORAGE_SECRET_KEY` | API/worker | yes | secret store |
| `APP_BASE_URL` | web/API; invitation and recovery links, so `src/app.setup.ts` refuses to boot when the value is not an absolute http(s) URL | no | environment config |
| `LOG_LEVEL` | API/worker | no | environment config |
| `E2E_LIVE_API_URL` | Playwright live registration journey (`npm run e2e:live`); when absent the spec skips, so the default suite stays offline | no | shell environment for the check; the single environment's API origin |
| `E2E_LIVE_PASSWORD` | Password for the synthetic account the live registration journey creates (defaults to a documented test value) | yes | shell environment only; never commit a real password |
| `SMOKE_ADMIN_EMAIL` | Existing enterprise administrator for `npm run smoke:admin`; defaults to the livecheck account `admin1@velaris.test` | no | shell environment or the git-ignored `.env.livecheck` |
| `SMOKE_ADMIN_PASSWORD` | Password for the enterprise administrator; `ADMIN_USER_PASSWORD` is accepted as a fallback | yes | git-ignored `.env.livecheck`; never commit the value |
| `SMOKE_TENANT_ADMIN_EMAIL` | Existing tenant administrator for the Dashboards check; `TENANT_ADMIN_EMAIL` is accepted as a fallback | no | shell environment or the git-ignored `.env.livecheck` |
| `SMOKE_TENANT_ADMIN_PASSWORD` | Password for the tenant administrator; `TENANT_ADMIN_PASSWORD` is accepted as a fallback | yes | git-ignored `.env.livecheck`; never commit the value |
| `SMOKE_ADMIN_API_URL`, `SMOKE_ADMIN_WEB_URL` | Optional hosted origins for `npm run smoke:admin`; the command defaults to the current Render and Vercel origins | no | shell environment |

The deployed API uses the Supabase IPv4 session pooler because the direct database host has no IPv4 route. Use port 5432, username `postgres.<project-ref>` and `sslmode=verify-full`. Render runs `npm run start:prod --workspace apps/api` with `apps/api` as the working directory, so the deployed value is `sslrootcert=../../certs/supabase-root-2021.crt`. A command started at the repository root uses `sslrootcert=certs/supabase-root-2021.crt`. The committed certificate is the public Supabase Root 2021 CA. It is not a secret and expires on 2031-04-26. The pooler chain verifies fully with this root.

Public browser variables must never contain server secrets. `APP_BASE_URL` is checked at startup by `assertStartupConfig` in `apps/api/src/app.setup.ts`: a value that is not an absolute `http` or `https` URL stops the boot before Nest starts, and the error names the variable and never repeats the value, because a mistaken paste can hold a credential. An unset or blank value is allowed and only omits `redirect_to`. Other variables are not checked at boot; a missing `SUPABASE_URL` or `SUPABASE_SERVICE_ROLE_KEY` answers 503 on the routes that need them. Verify: `apps/api/src/app.setup.spec.ts` refuses a pasted connection string, a host without a scheme and a non-http scheme, accepts an unset value, and a boot with a pasted connection string exited 1 before Nest started (2026-12-07).

## 5. Modules
Each section remains a setup plan, not a verified instruction, until the provider and repository exist.

### 5.1 Local services (containers, init scripts)
1. Configure Docker Compose for PostgreSQL with pgvector and Redis after selecting image versions.
2. Add health checks and persistent local-only volumes; do not expose ports beyond development needs.
3. Start services using the committed Compose file.
4. **Verify:** Not configured; service health checks must pass and API connection checks must succeed.
5. Common failure: port conflict or incompatible extension image; check container logs and pinned versions.

### 5.2 Database platform (project, region, roles, connection strings, backups)
1. Select provider/region and least-privilege roles before staging/production setup.
2. Use separate database/project and credentials for each environment.
3. Configure encrypted connections and backups; define RPO/RTO and retention with the owner.
4. **Verify:** Not configured; confirm connection, backup completion and successful restore drill before production.

### 5.3 Database workflow (migrations, seed, isolation checks)
1. Generate Prisma migrations from reviewed schema changes; do not edit production schema manually.
2. Apply migrations to an empty local database and seed synthetic data.
3. Run tenant A/B isolation and permission-denial tests.
4. **Verify:** Not configured; `npx prisma validate` is a proposed command only and has not been run.

### 5.4 Cache/queue, file storage
1. Configure Redis/BullMQ with bounded retries, timeouts, dead-letter/replay strategy and tenant/correlation metadata.
2. Configure storage paths with tenant scope, upload limits and source lifecycle cleanup.
3. Keep credentials in secret stores and verify workers re-check tenant status at execution time.
4. **Verify:** Not configured; a duplicate job must not create duplicate side effects, and a deleted source must no longer be retrievable.

### 5.5 Supabase Auth and NestJS authorization
1. Configure Supabase Auth for development/test first; record project URL, allowed redirect URLs, email verification and recovery settings. Keep staging and production settings separate.
2. Configure the Next.js client with only the public project URL and publishable key. Keep service-role credentials server-only and use them only for explicitly justified administrative operations.
3. Configure NestJS access-token verification using a maintained supported Supabase/JWT verification approach. Validate issuer, signature, expiry and expected claims; handle key rotation and verifier outages safely.
4. After authentication, NestJS resolves the application user, active status, tenant membership and permission set from trusted application data. Do not grant roles from user-editable metadata or a client-supplied tenant ID.
5. **Verify:** Not configured; valid login/token succeeds; missing/invalid/expired token returns 401; authenticated user without permission returns 403; disabled user and cross-tenant access are denied; recovery/verification redirects are constrained to approved URLs.
6. Recovery, invitation and confirmation links return to `/auth/callback`. The page reads the fragment, stores the session, removes the fragment from the address bar, and offers a new-password form for `type=recovery` and `type=invite`. A tenant admin invitation uses the same URL, so keep `/auth/callback` in the Supabase Auth redirect allowlist. GoTrue reads `redirect_to` for `/invite` from the query string, not the JSON body; the API sends it there so the link lands on `/auth/callback`. Product signup creates a confirmed account through the server admin API, so `/auth/signup` does not send a confirmation email; the confirmation page handles links created by Supabase Auth directly.
7. Hosted verification on 2026-11-10: real recovery and confirmation emails arrived at a disposable inbox. Both links carried the approved `/auth/callback` redirect. Recovery removed the fragment, updated the password, and a new-password login returned 200; confirmation showed `Email confirmed` and its login returned 200. A signed-in synthetic tenant saved `KNOWLEDGE 365` and `MEMORY 30`, and the History panel showed two `retention.policy_changed` rows. Cleanup left zero synthetic tenants and Auth accounts. See `.agents/evidence-t6.07.md`.
8. The built-in Supabase mailer allows 2 Auth emails per hour project-wide and cannot be raised without custom SMTP or a Send Email hook. Configure one before relying on invitations in production; a live invitation check hit that limit after two delivered emails on 2026-11-12.

### 5.6 AI provider and embeddings
1. Select provider/model, data processing terms, region and cost limits before production data use.
2. Configure provider adapter and model names through environment/config; never hard-code keys or assume fallback parity.
3. Use synthetic evaluation cases; verify timeout, rate-limit, outage, retrieval and citation behavior.
4. **Verify:** Not configured; evaluation suite passes and critical guardrail failures block publishing.
5. The evaluation runner is a code-level port, not an environment variable: `EVALUATION_SUBJECT` in `apps/api/src/domains/ai/evaluation/evaluation.service.ts` has no default provider. Until a runner is registered, the evaluation route answers 503 `Evaluation runner is not configured for this deployment` and records no run. The publish gate reads recorded runs only, so publishing stays blocked for that dataset. This fail-closed behaviour is deliberate (ARCHITECTURE D-23); do not bypass the gate.
   - **Verify:** `evaluation.service.spec.ts` case "answers 503 when no runner is configured instead of faking a run".

### 5.7 Other third-party services
N/A — no specific email, chat channel, CRM or external integration provider is confirmed for the first release. Add provider-specific setup only after the integration priority is approved.

### 5.8 Owner inputs for blocked security decisions (D-58–D-63)
These steps need an owner, legal or vendor action. None has run from this repository. `docs/IMPLEMENTATION_PLAN.md` section 9A is the single source: it holds the missing value, its source, its owner, its evidence artifact and the recommended answer for each record. Do not copy that table here.

Read the project's auth settings without printing a secret:

```bash
# Not run from this repository. Keep the token in the shell or a secret store.
curl -fsS -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" \
  "https://api.supabase.com/v1/projects/$SUPABASE_PROJECT_REF/config/auth" \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const c=JSON.parse(s);console.log(JSON.stringify({password_min_length:c.password_min_length,password_required_characters:c.password_required_characters,password_hibp_enabled:c.password_hibp_enabled,mfa_totp_enroll_enabled:c.mfa_totp_enroll_enabled,mfa_totp_verify_enabled:c.mfa_totp_verify_enabled,mfa_max_enrolled_factors:c.mfa_max_enrolled_factors},null,2))})'
```

Expected result: the six settings print as JSON. A 401 means the token is absent or lacks `auth_config_read`. Do not paste the token or the response into a document.

### 5.9 Sealed platform-owner account (D-59, T6.09)

The sealed account is the last-resort platform owner used when no privileged approver can sign in. D-59 owns it and D-63 creates no second one. This section documents the runbook; the names, safe identifiers and dates are owner evidence in `.agents/evidence-d59-sealed-account.md` and are never recorded in this repository.

1. **Parts and custody.** Split the TOTP enrollment secret into two sealed parts. One named custodian holds each part in a separate physical safe with separate access control. No single person, and no repository, deployment or password manager, holds both parts. The platform security owner is not a custodian.
2. **Successor.** Each custodian names one successor and one alternate in the evidence file, with the same conflict-of-interest rule. A custodian change is a custody event: reseal or rotate the parts and record it.
3. **Provisioning.** Two custodians and the platform security owner, together, create the account, enroll the first TOTP factor, verify it, seal the parts and record the provisioning date. The account is a platform owner with no tenant membership and no standing step-up grant.
4. **Use.** Recovery of the sealed account needs the two custodian approvals plus the security-owner approval that the recovery policy requires; the first use never bypasses the approval table. Every use is audited with the request id and ends with a fresh factor enrolled for the real owner.
5. **Annual test.** Rehearse the whole runbook once a year in the development project: open both parts, sign in, verify `aal2`, exercise one privileged action and a refused action, reseal, and record the date, participants, duration and any defect in the evidence file. The first test is November 2027, owned by Operations. A missed or failed test is an open incident, not a pass.
6. **Incident record and retirement.** Record lost, exposed or compromised parts in the incident record named in the evidence file and reseal or rotate immediately. Retire the account only through the approval table, with the retirement audited.
7. **Verify:** the evidence file names both custodians, both successors, the safes, the provisioning date and the last test; the repository contains no custody name, secret or safe identifier.

### 5.10 Signed audit export activation (D-60, D-107, T6.10)

The signed export exists in code and stays closed. `POST /audit/exports`, `GET /audit/exports/:exportId` and `GET /audit/signing-keys` answer 403 for every caller, because no canonical role holds `audit.export` (D-65). This runbook opens them.

Nothing in this runbook has run. Migration `0034_audit_export` is not applied to the development project, no signing key exists, and T6.10 stays unchecked. Run the steps in order on the development project first. A production run repeats steps 1 to 4 and step 6, with a separate key, a separate key id and the production database.

**Before you start**
- [ ] The owner recorded D-60 with the decision, the name and the date. Without that record, step 5 grants a capability that the policy has not approved.
- [ ] `DATABASE_URL`, the owner credential that applies migrations, is in `.env`.
- [ ] `APP_DATABASE_URL`, the `velaris_app` credential the API uses, is in `.env` (D-103). Without it the API falls back to the owner credential, and the least-privilege boundary is lost.
- [ ] Render access to the `velaris-api` service (`srv-dbpe5arrjlhs73fm2or0`) and to its environment page.
- [ ] A backup or snapshot of the development database, because migrations are forward-only.

#### Step 1: generate the key

Run this on an operator workstation, not in the repository directory, and never with the key path inside the working tree.

```bash
umask 077
openssl genpkey -algorithm ed25519 -out "$HOME/audit-signing-2026-12.pem"
openssl pkey -in "$HOME/audit-signing-2026-12.pem" -pubout -out "$HOME/audit-signing-2026-12.pub"
```

1. Choose the key id. It is 1 to 64 characters from the set `A-Z`, `a-z`, `0-9`, `.`, `_` and `-`, and it names the period, for example `audit-2026-12`.
2. Keep the private key in the deployment secret store. Never commit it, paste it into a document, ticket or chat, or print it in a log line.
3. Keep one offline copy of the private key until the last artifact it signed expires. The rotation section below sets that date.
4. Do not add the public key to the repository. The API publishes it from the private key when the first export runs.

#### Step 2: apply migration 0034

Run this from the repository root with the owner credential. The migration adds `audit_signing_keys`, `audit_export_artifacts`, their triggers, the seven-day CHECK and the `velaris_app` grants.

```bash
node --env-file=.env ./node_modules/prisma/build/index.js migrate deploy
node --env-file=.env ./node_modules/prisma/build/index.js migrate status
```

1. `migrate status` reports `0034_audit_export` applied and no pending migration.
2. Confirm that both tables exist and that the key table refuses a rewrite. Expect `audit_signing_keys is append-only` from the second statement, and roll it back:

```sql
BEGIN;
UPDATE "audit_signing_keys" SET "algorithm" = 'ed25519';
ROLLBACK;
```

3. Confirm that `velaris_app` holds SELECT and INSERT on both tables and no UPDATE or DELETE. The grants come from this migration; do not add more.
4. A migration that is not applied surfaces as an error on the first export, because the artifact row references a key table that does not exist. Apply the migration before step 4, and before any export.

#### Step 3: set the Render variables

Add both names to Render -> `velaris-api` -> Environment. A saved variable redeploys the service.

| Variable | Value | Secret |
| --- | --- | --- |
| `AUDIT_SIGNING_KEY` | The PKCS#8 Ed25519 private key. Paste the PEM as it is, or as one line with `\n` escapes when the field rejects line breaks; `loadSigningKey` accepts both forms | yes |
| `AUDIT_SIGNING_KEY_ID` | The id from step 1, for example `audit-2026-12` | no, it is published with every artifact |

1. Wait for the deploy to report live, then read the service log for a startup failure. A key that is not PKCS#8 Ed25519 or an id outside the pattern does not stop the boot; it makes the export answer 503.
2. Do not add either name to Vercel or to the web build. The browser never signs and never needs the key.
3. Do not add either name to a `.env` file that is tracked, and do not write the private key into `apps/api/.env` on a shared machine.

#### Step 4: GitHub variables

No new GitHub secret or variable is needed to activate the export.

1. The nightly audit workflow (`.github/workflows/audit-jobs.yml`) keeps its existing `DATABASE_URL` repository secret. That job runs `npm run audit:partitions` and `npm run audit:verify`, which read the chain tables and never sign an export, so this change does not touch it.
2. Do not add `AUDIT_SIGNING_KEY` as a repository secret, an Actions variable or an environment variable. No workflow signs an export, and a second copy only widens the exposure.
3. Do not add `AUDIT_SIGNING_KEY_ID` either. It is not a secret, but no workflow publishes it, so a copy in Actions would have no reader.
4. If a future workflow must create an export, record a decision first, scope the secret to an environment with required reviewers, and rotate the key after that job is retired.

#### Step 5: assign `audit.export` after D-60 is recorded

The role map is code, not data: `apps/api/src/domains/permissions/role-permissions.ts`.

1. **Recommended: `R-enterprise-admin` only.** An export is a copy of the retained history that leaves the platform, and D-60 keeps `audit.export` separate from `audit.read` for that reason. The enterprise administrator already holds `audit.read`; the tenant administrator keeps it without `audit.export`, so a tenant cannot take its own history out before the owner decides that it may. The route still limits every read to the caller's tenant membership, so the platform grant does not widen the data any single caller can read.
2. **Alternative: also `R-tenant-admin`.** Add it only when the owner records that a tenant administrator may export its own tenant without a platform operator. The tenant scope check already refuses another tenant, so the change is one list entry.
3. Change the map: add `P.AUDIT_EXPORT` to the chosen list and update the comment above those lists, which still says the code stays unassigned.
4. Update the permission spec so the enterprise-administrator count moves by one, the tenant-administrator denial of `audit.export` stays asserted when step 1 is the only change, and the route case for a caller without the code still answers 403.
5. Run the focused permission and export specs, then `npm run test`, `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm run build:api` and `npm run inventory:check`. Merge through a branch and let CI pass before step 6.
6. Record the assignment as a decision row: which role, which date, who approved it and the alternative that was not taken.

#### Step 6: verify the activation

Use a synthetic tenant with at least one sealed audit row, and the account that holds the new code. Set `$TOKEN` and `$TENANT_ID` in the shell; never paste a token into a document.

```bash
# 1. Create an export. Expect 201 with verified true and a signature.
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"limit":100}' \
  "https://velaris-api-aral.onrender.com/audit/exports?tenantId=$TENANT_ID"

# 2. Read it back. Expect 200, the same signature and the published key id.
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://velaris-api-aral.onrender.com/audit/exports/<exportId>?tenantId=$TENANT_ID"

# 3. Read the published keys. Expect the key id and its SPKI public key.
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://velaris-api-aral.onrender.com/audit/signing-keys?tenantId=$TENANT_ID"

# 4. Repeat step 1 as a tenant administrator. Expect 403.
```

Then verify the signature outside the API. The 201 answer carries the signed `document`, the `signature` and the `keyId`, and no public key. Save the `document` as `export.json` and the `signature` as `export.sig`. Find the `keyId` in the answer of step 3 and save its `publicKey` as `export.pub`. Run `npm run build:api`, then use the compiled helper from the repository root:

```bash
node --input-type=module -e 'import {verifyAuditExport} from "./apps/api/dist/domains/audit/audit-signing.js";import {readFileSync} from "node:fs";const doc=JSON.parse(readFileSync("export.json","utf8"));console.log(verifyAuditExport(doc,readFileSync("export.sig","utf8").trim(),readFileSync("export.pub","utf8")));'
```

Expect `true`. A `false` means the body, the signature or the key changed after signing; do not treat the artifact as evidence.

Record the key id, the deploy id, the migration status line, the four HTTP answers, the offline result and the time in `docs/TESTING.md` and the run-log row. The exports created here expire seven days later, and no cleanup step is needed.

#### Rotation and key compromise

1. Generate a new key and a new id (`umask 077`, step 1).
2. Replace `AUDIT_SIGNING_KEY` and `AUDIT_SIGNING_KEY_ID` in Render and let the service redeploy.
3. Create one export and confirm that its `keyId` is the new id and its `verified` is `true`.
4. Leave the old row in `audit_signing_keys`. It is append-only and earlier artifacts still verify against it.
5. Keep the retired private key offline only until the last artifact it signed expires, at most seven days after the rotation. Then destroy the copy and record the date. Do not delete a row from either export table to retire a key.
6. On suspected compromise, rotate at once, record an incident, and treat every artifact signed by the retired id as suspect. The signature still proves the bytes, but not who held the key.

#### Refusals and what each one means

| Symptom (exact answer) | Likely cause | Fix |
| --- | --- | --- |
| 403 for every role, including the enterprise administrator | `audit.export` is not in the role map | Step 5 |
| 503 `Audit signing key is not configured` | `AUDIT_SIGNING_KEY` or `AUDIT_SIGNING_KEY_ID` is absent, blank, not PKCS#8 Ed25519, or the id breaks the 1 to 64 character pattern | Set both variables; check the id characters |
| 500 with a foreign-key error naming `audit_export_artifacts_key_id` | Migration `0034_audit_export` is not applied | Step 2 |
| 500 with `audit_export_artifacts_ttl` | The stored expiry is later than seven days after creation | Keep the seven-day period; a longer one needs a migration and a decision |
| 410 `Audit export has expired` | The artifact is older than seven days | Expected; create a new export |
| 403 `Audit export belongs to another tenant` | The artifact id belongs to another tenant | Expected; the tenant check runs before the expiry check on purpose |
| `P0001 audit_signing_keys is append-only` | An UPDATE, DELETE or TRUNCATE was attempted on the key table | Rotate by adding a key; never rewrite one |

#### Rollback

Remove both Render variables and redeploy. New exports then answer 503 and write nothing. Stored artifacts still download and verify, because a download reads the stored public key and never the private key, and every artifact expires within seven days of its creation. Do not delete rows from either table and do not reverse the migration to roll back.

This runbook does not approve the retention period, does not run a purge, does not set `APP_DATABASE_URL` and does not tick T6.10. Those stay with the owner and with D-60.

## 6. CI, hosting, domains
- CI jobs (all verified): .github/workflows/ci.yml runs docs check, lint, type-check, unit tests, build and the npm audit gate on every push and PR; .github/workflows/e2e.yml runs the Playwright landing journeys; .github/workflows/merge-gate.yml blocks direct commits to master and pull requests without owner approval.
- Hosting: Vercel hosts `apps/web` and Render hosts `apps/api` in Singapore. The current Supabase project is in `ap-northeast-1` (Tokyo), so the API crosses regions. A free-plan candidate project in `ap-southeast-1` (Singapore) was built from the nine tracked migrations on 2026-11-10 and measured over the 200 ms budget (section 6.4); the previous `DATABASE_URL` was restored. The current deployment is the single environment (D-37). Section 6.3 records the origins, settings and manual steps. Vercel Hobby and the Render free instance are development plans, not production commitments.
- Migrations must be reviewed and run as a controlled deploy step with a rollback/forward-fix strategy; destructive migrations require owner review.
- Environment: one deployment only until production (D-37). No staging project exists, so a live check targets the current environment with the current keys.
- Verify: 2026-11-10, the deployed API root returned 200, the protected retention route returned 401 without a token, the deployed web root returned 200, and the hosted smoke passed signup 201, login 200, own read 200, cross-tenant 403, retention save 200 and audit read 200. The authenticated retention p95 was 1350.52 ms at concurrency 8 with zero errors, over the 200 ms budget. The synthetic data cleanup returned zero remaining rows. The web and API rollback rehearsals passed. `npm run e2e:live` is the live registration check; it skips without `E2E_LIVE_API_URL`.

### 6.1 Single-environment deployment checklist (T6.03, D-37)
The first deployment ran on 2026-11-10. The deployment rows, the hosted smoke, cleanup, p95 measurement and rollback rehearsal are recorded. Unchecked items remain open.

**Owner inputs before deployment**
- [x] Hosting target: Vercel for `apps/web` and Render for `apps/api`, both with TLS.
- [x] Public web origin in `CORS_ORIGIN` and `APP_BASE_URL`; see section 6.3. The CORS preflight from the short alias returned 204.
- [x] `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` and `SUPABASE_SERVICE_ROLE_KEY` entered in the Render dashboard for the single environment. Values are not in this repository.
- [ ] Enter `APP_DATABASE_URL` in the Render dashboard (D-103). The hosted database already has the role and all 33 migrations; both audit probes passed against it on 2026-12-06. Until the variable exists, the API falls back to the owner credential.
- [x] `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `NEXT_PUBLIC_API_URL` entered in the Vercel project for the web build.
- [ ] Approval to spend on a paid hosting plan. The current deployment uses Vercel Hobby and a Render free instance.

**Before the deploy**
- [ ] `npm run test`, `npm run build`, `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm run inventory:check` and `python scripts/check_docs.py --draft` pass on the commit to deploy. CI passed on `78e4327`; the full suite was not rerun for this deployment.
- [ ] `npx prisma migrate status` reports no pending migration against the deployment database. Not run against the development database. The repository now holds nine tracked migrations (`0001` to `0009`), and all nine applied cleanly to an empty candidate project on 2026-11-10 (section 6.4). Reconcile the development database before production.
- [ ] A database backup or snapshot exists, because migrations are forward-only. Not taken for this development deployment.
- [x] N/A: this is the first deployment, so no previous web or API artifact exists for rollback.

**Deploy**
- [x] N/A for this deployment: no schema change was applied. The repository now holds nine tracked migrations, and all nine applied cleanly to an empty candidate project on 2026-11-10 (section 6.4). Reconcile the development database before production.
- [x] Deploy the API to Render, then the web app to Vercel.
- [x] Record the deployment ids and commit SHA. First deploy: Render `dep-dbpedj942hec73cdnl6g` (first deploy `dep-dbpe5bbrjlhs73fm2qa0`), Vercel `dpl_3HqWrmxcy11cQyZnFhnhZK1YFxeK`, commit `78e4327`. Follow-up deploy: Render `dep-dbpepu3bc2fs73a0i8a0` then `dep-dbpert2jnfac73985n0g`, Vercel `dpl_32vtLnQUS1vW5nq1fpnioXGxdXSq`, commit `a725bdd`. T6.07 deploy: Vercel `dpl_DgWjALjWD12Y6aasX8moiRJK31U2` for commit `ea086f3`; `/auth/callback` returned 200 on the production alias.

**Smoke tests against the deployed origin**
```bash
# 1. Liveness: the API root answers 200 (no separate /health route exists)
curl -fsS -o /dev/null -w "%{http_code}\n" https://velaris-api-aral.onrender.com/

# 2. Protected route without a credential: expect 401
curl -s -o /dev/null -w "%{http_code}\n" "https://velaris-api-aral.onrender.com/settings/retention?tenantId=00000000-0000-0000-0000-000000000000"

# 3. Authorized tenant read: expect 200 and three categories
curl -s -H "Authorization: Bearer $TOKEN" "https://velaris-api-aral.onrender.com/settings/retention?tenantId=$TENANT_ID"

# 4. Cross-tenant denial: expect 403
curl -s -o /dev/null -w "%{http_code}\n" -H "Authorization: Bearer $TOKEN" "https://velaris-api-aral.onrender.com/settings/retention?tenantId=$OTHER_TENANT_ID"

# 5. Hosted smoke: web icon, session display name, avatar URL and fallback,
#    cross-tenant 403, retention save and audit read-back
npm run smoke:hosted
# 5a. Hosted administrator smoke: enterprise and tenant sign-in, platform
#     directory, tenant Dashboards, AI Governance CRUD and deployed UI.
#     The synthetic provider is removed in a finally block and verified absent.
npm run smoke:admin
# Custom origins or API-only mode:
# node --env-file=.env.livecheck scripts/hosted-admin-smoke.mjs \
#   --url <api-origin> --web-url <web-origin> --skip-ui
# Custom origins:
# node --env-file=.env scripts/deployment-smoke.mjs \
#   --url <api-origin> --web-url <web-origin>

# 6. Authenticated load: creates one synthetic tenant and fills {tenantId}
#    SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY must be in the shell.
node scripts/load-profile.mjs --url https://velaris-api-aral.onrender.com \
  --path "/settings/retention?tenantId={tenantId}" --auth-signup \
  --concurrency 8 --duration 10 --out retention-load.json

# 7. Remove synthetic load and smoke accounts. The first command is a dry run.
node --env-file=.env scripts/cleanup-load-tenants.mjs
node --env-file=.env scripts/cleanup-load-tenants.mjs --delete

# 8. Registration in a real browser (J-01): expect the admin view
E2E_LIVE_API_URL=https://velaris-api-aral.onrender.com E2E_BASE_URL=https://velaris-web-bice.vercel.app npm run e2e:live
```
- [x] Liveness returned 200 and the protected route returned 401 on 2026-11-10.
- [x] Hosted smoke passed on `a725bdd`: signup 201, login 200, own read 200, cross-tenant 403, retention save 200 and audit read 200. The audit row matched category `TRACES` and 45 days.
- [x] Post-deploy smoke passed on 2026-11-13: `/icon.svg` returned 200 with `image/svg+xml`, `GET /auth/session` returned 200 and its display name matched the synthetic account, and the existing retention checks passed. A bad icon path returned 404 with `text/html` and exit 1, so the icon check fails closed. The smoke also set `avatar_url`, received it in a fresh session, cleared it, and received no `avatarUrl` (initials fallback). Cleanup left zero synthetic tenants and accounts.
- [x] Hosted administrator smoke passed on 2026-11-15 for deployed commit `78a27ab`: `npm run smoke:admin` checked enterprise and tenant-admin sign-in, the platform directory, the three-card tenant dashboard and provider CRUD. Enterprise sign-in returned 200 with `R-enterprise-admin`; the directory returned 200 with 18 rows across 13 tenants. Provider list/create/update/delete returned 200/201/200/200, and cleanup reported `1 removed, 0 remaining`. Tenant sign-in returned 200 with `R-tenant-admin`; `GET /analytics/tenant-dashboard` returned 200 with 0 tokens, 0 active agents and 2 tickets. The deployed UI check passed. The check needs existing hosted accounts from `.env.livecheck` and is not a CI job.
- [x] Hosted administrator smoke passed on 2026-11-16 against the live origins. It now checks the directory profile photo, the Groq default provider, audit actor/role/resource labels in the stream and Audit Trail, sign-out without the modal, and one inbox attachment. The attachment check sends one customer-visible `hosted-smoke.txt` message on the first run. Later runs find that message and do not send another. The API has no message-delete route. The check needs existing hosted accounts from `.env.livecheck` and is not a CI job. Earlier 2026-11-15 for deployed commit `78a27ab`: the smoke checked enterprise and tenant-admin sign-in, the platform directory, the three-card tenant dashboard and provider CRUD; provider cleanup reported `1 removed, 0 remaining` and the deployed UI check passed.

**Manual hosted administrator workflow (2026-11-15).** `.github/workflows/hosted-admin-smoke.yml` runs only from Actions -> Hosted admin smoke -> Run workflow. It runs the same script against the selected API and web origins and uploads `hosted-admin-smoke.json`. Add these repository secrets before dispatch:

| Secret | Required | Purpose |
| --- | --- | --- |
| `SUPABASE_URL` | yes | Supabase project URL used for password sign-in |
| `SUPABASE_PUBLISHABLE_KEY` | yes | Public Supabase key used for password sign-in |
| `SMOKE_ADMIN_PASSWORD` | yes | Existing enterprise administrator password |
| `SMOKE_TENANT_ADMIN_EMAIL` | yes | Existing tenant administrator email |
| `SMOKE_TENANT_ADMIN_PASSWORD` | yes | Existing tenant administrator password |
| `SMOKE_ADMIN_EMAIL` | no | Enterprise email; the script defaults to `admin1@velaris.test` |

The workflow stops before any hosted action when a required secret is missing and names the missing secret in the log. It never prints a value. On 2026-11-15 the repository reported zero Actions secrets, so the workflow has not run yet; add the secrets before the first dispatch. The workflow is manual, not a push or pull-request check.
**Scheduled audit jobs (2026-11-28).** `.github/workflows/audit-jobs.yml` runs `npm run audit:partitions` and `npm run audit:verify` every day at 03:17 UTC (`17 3 * * *`), and on demand from Actions -> Audit jobs -> Run workflow. D-60 needs integrity verification on a schedule, and the partition horizon falls behind the calendar without one. The workflow needs one repository secret:

| Secret | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | yes | Deployed database connection string, read by both jobs |

The host must be an IPv4 endpoint. GitHub-hosted runners have no IPv6 route, and `db.<project-ref>.supabase.co` publishes only an IPv6 address, so a direct URL fails with `connect ENETUNREACH 2406:...` even though it works locally. Use the Supabase session-mode pooler for this secret (`aws-0-<region>.pooler.supabase.com:5432`, user `postgres.<project-ref>`); the transaction pooler on 6543 needs different settings (D-94). After the secret exists, dispatch the workflow once with `init_anchor` set to record the first `audit-chain-anchor` artifact; later runs restore it and fail with `::error::the chain anchor is missing` when it is absent (D-93). Use the repository-root form of the connection string, because the runner checks out the repository at the workspace root: add `?sslmode=verify-full&sslrootcert=certs/supabase-root-2021.crt`. The Render start command runs in `apps/api`, so its deployed copy uses `../../certs/supabase-root-2021.crt`; do not copy that path into the secret. The workflow stops before the install and before any database read when the secret is missing, and names the secret in the log. It never prints a value. Both commands exit non-zero on any fault and neither writes an audit row, so a red run is an operator action: the partition job creates only the missing months, and the verification job only reads. The verification job also reads and writes the external chain anchor through `AUDIT_ANCHOR_FILE`, which defaults to `.audit/audit-chain-anchor.json`. The workflow restores the newest `audit-chain-anchor` artifact into it before the run and uploads it only after a clean run (`if: success()`), so the anchor is kept outside both the database and the repository. For a manual run, point `AUDIT_ANCHOR_FILE` at a directory the database role cannot write; a malformed or unreadable file fails the run instead of being replaced (D-89), and a missing file also fails the run, because an absent witness cannot be told apart from a deleted one: set `AUDIT_ANCHOR_INIT=1` for a first run only, and the job refuses that while an anchor already exists; in GitHub, dispatch the workflow with `init_anchor` set to record the first artifact (D-93). Retention drops whole partitions, so the job also keeps each scope's retention floor: the head row records the lowest retained sequence, the anchor stores the same floor, and the walk starts there. A floor now rises only with the purge ledger row (`0029_audit_purge_ledger`) that `audit_purge_expired_partitions` writes in the same transaction as the drop, so the head guard refuses a hand-made floor rise; `problem=floor` means the retained rows and the floor disagree, either because rows left without a recorded purge or because a retained row still sits below the floor, and a floor above 1 with no ledger row at all fails as `problem=floor_ledger`, because the guard sees the ledger only when a floor moves, and a ledger row that names a partition the catalog still holds fails as `problem=floor_partition`, and a ledger row with no partition name, or a name outside `audit_events_YYYY_MM`, is refused by the table CHECK (`0030_audit_purge_ledger_partitions`; D-90). The workflow is not a push or pull-request check, so the database is not part of the build gate.
- [x] The retention panel has a ten-change recent history and links to the full filtered audit trail. Seven local retention journeys pass; the hosted panel was inspected on 2026-11-10 with a signed-in synthetic tenant, and `KNOWLEDGE 365` and `MEMORY 30` produced two history rows.
- [x] `node scripts/load-profile.mjs --auth-signup` recorded a warm p95 of 1350.52 ms at concurrency 8 with 90/90 responses, zero errors and 9 req/s. The budget is 200 ms, so NFR-04 is not met. Report: `.agents/evidence-t6.03-load-hosted.json`.
- [x] The same-region candidate run on 2026-11-10 measured p95 1094.14 ms and 994.47 ms at concurrency 8 with zero errors. Both are over the budget, so NFR-04 is still not met (section 6.4).
- [x] Cleanup removed seven synthetic tenants and seven Auth accounts across the initial and final runs; the final dry run reported zero.

**Rollback rehearsal**
- [x] Vercel rollback to immediate predecessor `dpl_CbaTyj8hZZ5mxP3ri3y152TrRFGD` answered 200 in about 20 s and was restored to `dpl_32vtLnQUS1vW5nq1fpnioXGxdXSq`. Hobby rejected a rollback to older `dpl_3HqWrmxcy11cQyZnFhnhZK1YFxeK` with HTTP 402, so only one step back was exercised.
- [x] Render rollback from `dep-dbpert2jnfac73985n0g` to `dep-dbpepu3bc2fs73a0i8a0` created `dep-dbpet2s9v7es73bn764g` live in 53 s; `/` answered 200 and the protected route 401. Roll-forward to `dep-dbpetitbedkc738i7plg` went live in 34 s and passed the full smoke.
- [x] No schema migration was needed for the rollback. The repository now holds nine tracked migrations, and all nine applied cleanly to an empty candidate project on 2026-11-10 (section 6.4).
- [x] No rollback attempt failed three times and no database restore ran. A rollback target must contain `certs/supabase-root-2021.crt`; both tested API builds did.

**After the smoke**
- [x] Recorded the evidence in `docs/TESTING.md` section 9 and `.agents/evidence-t6.03-hosted.md`.
- [ ] Ask the owner for release approval. No automated production deployment exists.

### 6.2 Production cutover checklist (D-37, T6.04)
The single development environment becomes production only through this controlled cutover. Do not copy development data into production.

**Preconditions**
- [x] T6.03 smoke tests and the rollback rehearsal passed on the deployed single environment.
- [x] `docs/TESTING.md` section 9 records the hosted Auth and retention results (2026-11-10).
- [ ] The owner approves the cutover. On 2026-11-11 the owner held the release: T6.04 is not approved and GATE-6 stays open (D-41). The conditions below remain open.
- [ ] The production Supabase project exists in the approved region and plan, with backups or PITR confirmed and one restore drill recorded.
- [ ] The hosting provider, domains and TLS are approved, and the spend is authorised.

**Clear development data**
- [ ] Export nothing that contains real or customer data. Development holds synthetic data only.
- [ ] Delete the synthetic Supabase auth accounts created by checks and journeys.
- [ ] Delete the tenant rows and their children through the controlled SQL path, in foreign-key order, or recreate the project if the owner prefers a clean start.
- [ ] Verify every application table returns zero rows: tenants, users, memberships, customers, conversations, messages, tickets, knowledge, agents, audit, traces, memory, retention and integrations.
- [ ] Keep the migration history (`_prisma_migrations`) and the seeded system roles; they are schema, not data.

**Provision production**
- [ ] Run `npx prisma migrate deploy` against the production connection string as a controlled step. Confirm the same migration names as the verified commit. Rehearsed on the Singapore candidate on 2026-11-10: all nine tracked migrations applied to an empty project (section 6.4).
- [ ] Confirm the system roles and permission codes from migration `0002` exist.
- [ ] Confirm the `vector` extension, indexes, CHECK constraints and row-level security policies exist.
- [ ] Set the production Auth redirect URLs and the allowed origins. Remove every development URL.
- [ ] Provision Redis and object storage if the release uses them; otherwise confirm the app starts without them.

**Rotate keys**
- [ ] Create the production publishable key, service-role key and JWT secret. Do not reuse a development key.
- [ ] Put the values only in the host secret store. Never in a repository file or a browser bundle.
- [ ] Update `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `CORS_ORIGIN`, `APP_BASE_URL`, `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`.
- [ ] Rebuild the web app with the production public values, because `NEXT_PUBLIC_*` is baked into the bundle.
- [ ] Search the built web assets for the old project host and confirm no match.
- [ ] Revoke the development service-role key after the cutover, so an old copy cannot reach production.

**Verify isolation before release**
- [ ] Register one synthetic production workspace and confirm it sees only its own tenant.
- [ ] Confirm a cross-tenant read returns 403 and a missing credential returns 401.
- [ ] Confirm the retention panel shows the seeded TRACES window and one save writes `retention.policy_changed`.
- [ ] Confirm no development row, account or trace is visible.
- [ ] Run `npm run e2e:live` against the production origin and record the result.

**Release and observation**
- [ ] Run the smoke tests in section 6.1 against the production origin.
- [ ] Record the deployment id, commit SHA, migration names, key rotation time and smoke results.
- [ ] Watch error rate, p95 latency, queue depth and audit/trace presence for the agreed observation window.
- [ ] Keep the previous artifacts until the owner signs the release. Roll back by redeploying them; migrations are additive.

### 6.3 Current hosted deployment (2026-11-15)
The single environment runs on two providers. Section 6.1 records the smoke checks, including the authorized tenant read, and the checks that remain open.

| Component | Provider | Public origin | Identifier |
| --- | --- | --- | --- |
| Next.js web | Vercel | `https://velaris-web-bice.vercel.app` | project `velaris-web`, `prj_ap7V5JjX0ux88ZNwloN4uVdnuPI8` |
| NestJS API | Render | `https://velaris-api-aral.onrender.com` | service `velaris-api`, `srv-dbpe5arrjlhs73fm2or0`, Singapore, free plan |
| Auth and PostgreSQL | Supabase | current project | project `lygekvhwmhbonsdeiaot`, region `ap-northeast-1` (Tokyo), D-37 single environment |

**Vercel settings**
- Repository `Pxn5322/velaris`, production branch `master`, root directory `apps/web`.
- Framework `nextjs`. Vercel selected Node `26.x`; CI uses Node 24. The build passed on Node 26.
- Install command `cd ../.. && npm ci`; build command `cd ../.. && npm run build:web`.
- Build variables: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `NEXT_PUBLIC_API_URL=https://velaris-api-aral.onrender.com`.
- Aliases: `velaris-web-bice.vercel.app`, `velaris-web-pxn5322s-projects.vercel.app` and `velaris-web-git-master-pxn5322s-projects.vercel.app`.
- Git auto-deploy is enabled. A push to `master` creates a production deployment. Vercel can stage a deployment without assigning the short alias, so check `aliasAssigned` and the production alias after each push.

**Render settings**
- Repository `Pxn5322/velaris`, branch `master`, root directory empty.
- Runtime Node, region Singapore, one instance, free plan.
- The API reaches PostgreSQL through the Supabase session pooler at `aws-0-ap-northeast-1.pooler.supabase.com:5432`. The direct `db.<ref>.supabase.co` host is IPv6-only and fails on Render with `ENETUNREACH`.
- The API verifies the pooler chain with the committed Supabase Root 2021 CA and `sslmode=verify-full`. The certificate is public, not a secret.
- Build command `npm ci --include=dev && npx prisma generate && npm run build:api`; start command `npm run start:prod --workspace apps/api`. The `--include=dev` flag is required because `NODE_ENV=production` makes `npm ci` omit `nest` and `prisma`, and the build then fails with `sh: 1: nest: not found`.
- Health check path `/`; the API has no separate `/health` route.
- Environment names: `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `NODE_ENV=production`, `CORS_ORIGIN` and `APP_BASE_URL`.
- `APP_DATABASE_URL` is not set (2026-12-06), so the API uses the owner `DATABASE_URL`. Add it in Render -> `velaris-api` -> Environment with the session pooler `aws-0-ap-northeast-1.pooler.supabase.com:5432`, user `velaris_app.lygekvhwmhbonsdeiaot`, the role's password from the ignored `.env` `APP_DATABASE_URL`, `?sslmode=verify-full` and `sslrootcert=../../certs/supabase-root-2021.crt`. A saved variable redeploys the service.
- `CORS_ORIGIN` lists the three Vercel aliases. `APP_BASE_URL` is the short alias. The API refuses to start when this value is not an absolute `http` or `https` URL; a saved value redeploys the service.
- Auto-deploy is on for branch `master`; a push to `master` creates a production deploy. There is no path build filter, so web and documentation commits rebuild the API too. Enabling the setting does not backfill the live build: use Manual Deploy once if `master` is ahead of the running API.

**Manual recreation or change**
1. Vercel: import `Pxn5322/velaris`, set root `apps/web`, set the install and build commands above, add the three public variables, then deploy `master`.
2. Render: create a Web Service from `Pxn5322/velaris` on branch `master`, then set the runtime, region, plan, build, start and health values above.
3. Enter the secret values in the provider dashboards. Never add them to this repository.
4. Supabase Auth is configured: Site URL `https://velaris-web-bice.vercel.app`; allowlist `https://velaris-web-bice.vercel.app`, `https://velaris-web-bice.vercel.app/**`, both other Vercel aliases with `/**`, and `http://localhost:3000` / `http://localhost:3001` with `/**`. A configuration read verified these values. Real recovery and confirmation emails were delivered on 2026-11-10; both links used the approved callback, and the password update and confirmed login passed.
5. Redeploy the API after a `CORS_ORIGIN` change. Redeploy the web app after a `NEXT_PUBLIC_*` change, because Next.js bakes public values into the build.
6. For a custom domain, add it in Vercel, then replace the aliases in `CORS_ORIGIN` and `APP_BASE_URL`, and add it to the Supabase Auth allowlist.

**Known limits**
- The Vercel account is on the Hobby plan. Vercel does not allow commercial use on Hobby; upgrade to Pro before production. Hobby rolls back only one production deployment and rejects older targets with HTTP 402.
- The Render service uses a free instance. It sleeps after idle, so the first request is slow. Use a paid always-on instance for the T6.03 p95 run and production.
- No custom domain exists yet.
- The development database still has no recorded application of the tracked migrations. The repository holds nine migrations (`0001` to `0009`), and all nine applied cleanly to an empty candidate project on 2026-11-10. Reconcile the development database or create production from the migration chain (T6.04).
- `DATABASE_URL` uses the Supabase session pooler `aws-0-ap-northeast-1.pooler.supabase.com:5432`, username `postgres.lygekvhwmhbonsdeiaot`, `?sslmode=verify-full` and `sslrootcert=../../certs/supabase-root-2021.crt` on Render. The Render start command runs in `apps/api`, so the path goes up two levels to the repository root. The direct host is IPv6-only.
- The committed CA expires on 2031-04-26. Replace it before then, or enable the Supabase IPv4 add-on and use the direct host.
- Render Singapore and Supabase Tokyo are different regions. On 2026-11-10 the warm authenticated read measured p95 1350.52 ms at concurrency 8 (90 requests, 9 req/s, zero errors), over the 200 ms budget. A same-region candidate then measured p95 994.47 ms, also over the budget (section 6.4), so the free instance remains a likely constraint. NFR-04 is not met.

**Deployment evidence**
| Check | Result |
| --- | --- |
| API root | 200 on `dep-dbpetitbedkc738i7plg` |
| Protected retention route without a token | 401 |
| Web root | 200 on `dpl_DgWjALjWD12Y6aasX8moiRJK31U2` (commit `ea086f3`) |
| `/auth/callback` | 200 on the production alias; recovery and confirmation links accepted |
| Hosted Auth email | Real recovery and confirmation delivered; callback redirect; password update and confirmed login returned 200 |
| Hosted retention history | Two `retention.policy_changed` rows from `KNOWLEDGE 365` and `MEMORY 30`; cleanup zero |
| Hosted smoke | signup 201, login 200, own read 200, cross-tenant 403, save 200, audit 200 |
| Session display name | 200; display name matched the synthetic account |
| Session avatar URL | 200 after metadata set; URL matched the synthetic account |
| Initials fallback | Cleared metadata returned no `avatarUrl` in a fresh session |
| Web icon route | `/icon.svg` 200 with `image/svg+xml`; body is SVG |
| Vercel deployment | `dpl_32vtLnQUS1vW5nq1fpnioXGxdXSq` READY; aliases assigned; rollback to `dpl_CbaTyj8hZZ5mxP3ri3y152TrRFGD` and forward passed |
| Vercel T6.07 deployment | `dpl_DgWjALjWD12Y6aasX8moiRJK31U2` READY for `ea086f3`; aliases assigned |
| Render deployment | `dep-dbpetitbedkc738i7plg` live; rollback to `dep-dbpet2s9v7es73bn764g` and forward passed |
| Vercel administrator follow-up | `dpl_8nryBidzt3M3M7YNNFXL6a11pqcA` READY and promoted for `763fb0d`; production alias assigned |
| Render administrator follow-up | `dep-dbso14qjnfac73cg4k10` live at 2026-11-15T09:53:14Z for `763fb0d`; previous deploy deactivated |
| Vercel dashboard/assignment follow-up | `dpl_3pckPzvZACRog7gXrEAarJZ18UKb` READY, promoted and assigned the production alias for `78a27ab` |
| Render dashboard/assignment follow-up | `dep-dbstl167bikc73ffs95g` live at 2026-11-15T16:16:51Z for `78a27ab`; previous deploy deactivated |
| Hosted enterprise smoke | Sign-in 200 with `R-enterprise-admin`; platform directory 200 with 18 rows across 13 tenants; every row carried `tenantName`; deployed Tenant column and icon actions rendered; Add System User absent |
| Hosted AI provider CRUD | List 200, create 201, update 200, delete 200; the synthetic provider was removed and no provider credentials were stored |
| Hosted tenant dashboard | Tenant-admin sign-in 200 with `R-tenant-admin`; `GET /analytics/summary` 200 with six metrics and state `STALE`; deployed Dashboards tab rendered and AI Governance tab absent |
| Hosted tenant dashboard follow-up | Tenant-admin sign-in 200 with `R-tenant-admin`; `GET /analytics/tenant-dashboard` 200 with 0 tokens, 0 active agents and 2 tickets; the three cards rendered with no link cards and no AI Governance tab |
| Hosted migration status | 13 migrations applied; database schema up to date |
| CORS allowlist | Preflight from `https://velaris-web-bice.vercel.app` returned 204 with `access-control-allow-origin` |
| Authorized retention read | 90/90 200, zero errors, p95 1350.52 ms at concurrency 8; over the 200 ms budget |
| Database TLS | `verify-full` with Supabase Root 2021 CA; hosted smoke passed |
| Supabase Auth | Site URL and redirect allowlist set and read back; real recovery and confirmation delivery verified |

Open: NFR-04 remains unmet on the free instance even with both services in Singapore. The owner held the release on 2026-11-11: T6.04 is not approved and GATE-6 stays open (D-41). Production cutover remains.

### 6.4 Same-region performance candidate (T6.04 preparation)
The owner approved this preparation on 2026-11-10. The test used a separate free-plan Supabase project and did not change the production target.

| Item | Value |
| --- | --- |
| Candidate project | `velaris-singapore-candidate`, ref `wibajihrywsdxgcxikfl` |
| Region and engine | `ap-southeast-1` (Singapore), PostgreSQL 15.19, free plan |
| Schema | Nine tracked migrations, `0001_init` through `0009_retention_policy_defaults`, applied to an empty database |
| Seed | Six system roles and the `vector` extension verified |
| Connection | Session pooler `aws-1-ap-southeast-1.pooler.supabase.com:5432` |
| API | Render Singapore `srv-dbpe5arrjlhs73fm2or0`, free instance |

**Run**
1. Save the current Render `DATABASE_URL` outside the repository.
2. Set `DATABASE_URL` to the candidate pooler and deploy. Deploy `dep-dbpfs33bc2fs73a33f7g` was live at `2026-11-10T11:22:39Z`.
3. Confirm the candidate holds the schema and the seeded roles. A direct query reported zero tenants before the run.
4. Run the profile:
   `node --env-file=.env scripts/load-profile.mjs --url https://velaris-api-aral.onrender.com --path "/settings/retention?tenantId={tenantId}" --auth-signup --concurrency 8 --duration 10 --warmup 2 --budget-ms 200`
5. Repeat with `--warmup 5` for a warm run.
6. Delete the two synthetic tenants and two Auth accounts. The candidate tenant count returned to 0.
7. Restore the previous `DATABASE_URL` and deploy. Deploy `dep-dbpfudegekts739rjpt0` finished live at `2026-11-10T11:27:42Z`; API `/` returned 200 and the protected retention route returned 401.

**Results**
| Run | Warmup | Requests | HTTP 200 | p95 | Budget | Errors |
| --- | --- | --- | --- | --- | --- | --- |
| First | 2 s | 165 (16.5 req/s) | 165 | 1094.14 ms | 200 ms | 0 |
| Warm | 5 s | 195 (19.5 req/s) | 195 | 994.47 ms | 200 ms | 0 |

Both runs exceed the 200 ms budget. The API and database were in the same region, so cross-region database distance is not the only constraint. The free Render instance remains a likely limit; its CPU, memory and cold-start behaviour were not isolated by this test. The candidate is a free-plan test project with no backups or PITR. Do not treat it as production or claim NFR-04 is met. Reports: `.agents/evidence-t6.04-load-singapore.json` and `.agents/evidence-t6.04-load-singapore-warm.json`; `.agents/evidence-t6.04-inregion.md` holds the full sequence.

## 7. Operations
- T6.03 smoke and rollback steps live in section 6.1. Run them against the single environment; do not create a staging project (D-37).
- Monitoring: API error rate and p50/p95/p99 latency, queue depth/failures, provider availability, ingestion failures, AI evaluation/grounding/citation failures, cost, audit completeness and deployment health.
- Release: run all gates, deploy to the single environment, smoke test, review telemetry, obtain human production approval, then use the provider's verified process.
- Rollback: restore previous app artifact/config where safe; use forward fixes or tested restore for incompatible migrations. Agent rollback selects a prior immutable published version and preserves history.
- Smoke tests: health endpoint; protected endpoint returns 401 without credentials; one allowed tenant-scoped read; cross-tenant read denied; session display name and avatar URL; initials fallback after avatar clear; hosted administrator directory, Dashboards and provider CRUD; AI provider/queue health; audit/trace sample present.
- Verify: T6.03 evidence is in `.agents/evidence-t6.03-hosted.md` and `docs/TESTING.md`; record the deployment ID, test outputs, owner approval and rollback rehearsal result. The same-region candidate evidence is in section 6.4 and `.agents/evidence-t6.04-inregion.md`.

## 8. Checklists and troubleshooting
- [ ] Local: services healthy, migrations apply, app runs, tests pass, tenant isolation tests pass.
- [ ] Staging/production: keys separate per environment, least-privilege roles, backups/restore confirmed, secrets only in secret stores, MFA on every account.
- [ ] Before production AI use: provider data terms reviewed, retention policy approved, evaluation thresholds established, no compliance claim without evidence.

| Symptom (exact error) | Likely cause | Fix |
| --- | --- | --- |
| `Evaluation runner is not configured for this deployment` (503) | No `EVALUATION_SUBJECT` provider is registered in this environment | Register the evaluation runner; do not bypass the publish gate (ARCHITECTURE D-23) |
| Not yet observed | Application has not been scaffolded or run | Record exact error, command, environment and recovery after reproducing |
