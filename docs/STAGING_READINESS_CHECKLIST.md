# VideoRisk v2.0 — Staging Readiness Checklist

> **Offline Preparation Boundary:** This checklist separates **offline codebase/documentation verification** (which can be completed in a build/CI workspace) from **Cloud Provider, real ENV/secrets, Stripe Test Mode, and SMTP verification** (which remain **`NOT VERIFIED`** until executed against provisioned Staging infrastructure).
>
> **Reference Baseline:** `Kunnapatara/videorisk-v2.0` (`main` @ `bdbd6c4f680baadbfe19febad2103a753b4b9838`; prior Run #9 on `bdb079bf13d8058d2a62c18844f1a48b4c99e3cd` — SUCCESS).
> **Companion Documents:** `docs/STAGING_DEPLOYMENT_RUNBOOK.md`, `docs/DEPLOYMENT_AND_HOSTING.md`, `docs/EXTERNAL_INTEGRATION_TEST_PLAN.md`, `docs/BACKUP_RESTORE_TEST_PLAN.md`.

---

## 1. Pre-Deployment Checklist

### A. Offline Codebase, Build & Config Tooling (`[OFFLINE-READY]`)
- [ ] **Clean Build & TypeScript Check**: `npm run lint` (`tsc --noEmit`) and `npm run build` (`dist/` + `dist-server/server.mjs`) succeed cleanly.
- [ ] **Environment Template Reviewed**: `.env.example` documents all required Staging variables (`NODE_ENV`, `DEPLOYMENT_ENV`, `PORT`, `APP_BASE_URL`, `MEDIA_TOKEN_SECRET`, `PAYMENT_PROVIDER`, `PAYMENT_MODE`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_*`, `DATABASE_PATH`, `TRUST_PROXY`, `SMTP_*`, `OWNER_USER_ID`, `ADMIN_USER_IDS`, `RETENTION_*`) without containing real secrets.
- [ ] **Stripe Harness Preflight**: `env -u DATABASE_PATH npm run verify:stripe:e2e -- --preflight-only --json` exits `0` (`PASS`) in Build/Dev Workspace or CI (never claim real Stripe Checkout or webhook delivery from preflight).
- [ ] **Container Build Spec Reviewed**: `Dockerfile` (`node:22-bookworm-slim`, `USER node` UID `1000`, `ffmpeg`, `ffprobe`, `tesseract-ocr` `eng`/`tha`, `PORT=3000`) and `.dockerignore` verified against `docs/STAGING_DEPLOYMENT_RUNBOOK.md`.
- [ ] **Staging Deployment Preflight & Safety Gate (`[OFFLINE-READY]`)**: `npm run test:preflight` and `npm run preflight:staging -- --mode=offline` pass cleanly (`VERIFIED` offline: env/tier separation, `.env.example`, disposable `os.tmpdir()` storage R/W probe, Dockerfile non-root & readiness checks, TLS/proxy consistency, and Backup Bundle plan alignment). On the provisioned Cloud Host, run `npm run preflight:staging -- --mode=staging-env --data-dir=/var/lib/videorisk-staging/data --uploads-dir=/var/lib/videorisk-staging/uploads --expected-uid=1000` (`--mode=staging-env` fails closed if either host directory is omitted or fails validation).
- [ ] **Command Environment Separation Documented**: Operators understand `npm run validate:env -- --mode=staging`, `npm run preflight:staging -- --mode=staging-env --data-dir=... --uploads-dir=... --expected-uid=1000`, `npm run verify:stripe:e2e -- --preflight-only`, `sqlite3`, `jq`, and `stripe` CLI execute in the Build/Dev Workspace, CI, or Cloud Host—NOT inside the slim `runner` container.

> **Explicit Verification Classification (`Offline` vs `Real Host Storage` vs `Cloud Host / External Services`):**
> - **VERIFIED (Offline):** Offline environment configuration & tier-separation checks, disposable `os.tmpdir()` storage path/permission probe, `Dockerfile` non-root/health/readiness checks, automated preflight tests (`tests/staging_preflight_verification.test.ts` including missing/relative/symlink/`0777`/UID-mismatch storage checks on temp dirs), and isolated SQLite + `uploads/` backup bundle tests (`tests/backup_bundle_integration.test.ts`).
> - **VERIFIED (Real Host Storage — Pending Host Execution until run on Cloud Host):** Only achieved once `npm run preflight:staging -- --mode=staging-env --data-dir=/var/lib/videorisk-staging/data --uploads-dir=/var/lib/videorisk-staging/uploads --expected-uid=1000` exits `0` on the actual Cloud Host (proving real non-symlink directory types, non-world-writable `0750` permissions, UID `1000` ownership, and R/W/X accessibility without writing probes into host storage). Currently **`NOT VERIFIED`** offline.
> - **NOT VERIFIED (Cloud Host / External Services):** Real Cloud Host container provisioning (`replicas: 1`), underlying POSIX block-volume filesystem type (non-NFS), real TLS certificate & reverse-proxy operation, real Stripe Test Mode checkout/webhooks, real SMTP email delivery, real authenticated `/api/media/token` playback after deployment, and live Cloud backup & restore drills (`BR-01`–`BR-06`).

### B. Cloud Provider, Network & Storage Prerequisites (`[REQUIRES CLOUD PROVIDER]`)
- [ ] **Step 1 — Cloud Provider Selected**: Single-replica container host selected (must support durable POSIX block volumes and `>= 15s` `SIGTERM` stop grace period; multi-replica horizontal overlap is unsupported). — **Status:** `NOT VERIFIED`
- [ ] **Step 2 — Persistent Storage Provisioned**: Durable POSIX block volumes mounted at `/var/lib/videorisk-staging/data` (`/app/data`) and `/var/lib/videorisk-staging/uploads` (`/app/uploads`), owned by UID/GID `1000:1000` (`chmod 750`). No NFS/SMB for SQLite WAL, no ephemeral storage. — **Status:** `NOT VERIFIED`
- [ ] **Step 3 — Network & TLS Configured**: DNS (`staging.<domain>`), valid TLS certificate, HTTPS reverse proxy forwarding `X-Forwarded-For` and `X-Forwarded-Proto: https`, upload body limit `>= 520M`, timeouts `>= 300s`, and raw `POST /api/billing/webhook` JSON passthrough (`Stripe-Signature` intact). — **Status:** `NOT VERIFIED`

### C. Staging Secrets & External Service Prerequisites (`[REQUIRES EXTERNAL SERVICE & REAL CREDENTIALS]`)
- [ ] **Step 4 — Staging Environment File Provisioned**: `/etc/videorisk/staging.env` (`chmod 600`) created on the Cloud Host outside Git with:
  - `NODE_ENV=production` and `DEPLOYMENT_ENV=staging`
  - `APP_BASE_URL=https://staging.<domain>` (non-localhost HTTPS URL)
  - Strong unique `MEDIA_TOKEN_SECRET` (`>= 32` chars; distinct from Production)
  - `PAYMENT_PROVIDER=stripe`, `PAYMENT_MODE=test`, real Test Mode `STRIPE_SECRET_KEY=sk_test_...`, `STRIPE_WEBHOOK_SECRET=whsec_...`, and `STRIPE_PRICE_{CREATOR,PRO,AGENCY,AUDIT_ONCE}`
  - Real Staging SMTP configuration (`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` / `EMAIL_FROM`)
  - `DATABASE_PATH=/app/data/videorisk.db` and explicit `TRUST_PROXY` (`1`, `loopback`, or proxy CIDR)
  - Zero production platform indicators (`VERCEL_ENV=production`, `RAILWAY_ENVIRONMENT=production`, `RENDER_ENV=production`, etc.) and zero `sk_live_` keys. — **Status:** `NOT VERIFIED`
- [ ] **Step 5 — Real Staging ENV & Host Storage Validated**: From the Cloud Host checkout with `npm ci` and `/etc/videorisk/staging.env` sourced, `npm run validate:env -- --mode=staging`, `npm run preflight:staging -- --mode=staging-env --data-dir=/var/lib/videorisk-staging/data --uploads-dir=/var/lib/videorisk-staging/uploads --expected-uid=1000`, and `env -u DATABASE_PATH npm run verify:stripe:e2e -- --preflight-only --json` all exit `0` with zero errors. — **Status:** `NOT VERIFIED`

---

## 2. Deployment Checklist (`[REQUIRES CLOUD PROVIDER]`)

Follow the exact **Recreate (`replicas: 1`)** rollout sequence from `docs/STAGING_DEPLOYMENT_RUNBOOK.md` Section 7 & Section 8:

- [ ] **Pre-Deploy Snapshot (if existing Staging data exists)**: Execute Section 10A paired backup (`videorisk.db` + `uploads.tar.gz` + `manifest.json` + `SHA256SUMS`) before stopping or upgrading the container. — **Status:** `NOT VERIFIED`
- [ ] **Image Built & Tagged**: `docker build -t videorisk:staging-<git-sha> .` completes cleanly from verified commit SHA (`--no-cache` when verifying fresh dependency builds). — **Status:** `NOT VERIFIED`
- [ ] **Old Writer Quiesced**: Any running `videorisk-staging` instance is stopped cleanly with `docker stop -t 15 videorisk-staging` so SQLite WAL closes cleanly before replacement starts. — **Status:** `NOT VERIFIED`
- [ ] **Step 6 — Single-Replica Container Started**: Container launched with `--env-file /etc/videorisk/staging.env`, `-p 127.0.0.1:3000:3000`, `-v /var/lib/videorisk-staging/data:/app/data`, `-v /var/lib/videorisk-staging/uploads:/app/uploads`, and pinned image tag `videorisk:staging-<git-sha>`. — **Status:** `NOT VERIFIED`
- [ ] **Runtime Identity Confirmed**: `docker ps` shows 1 replica (`Up`, `(healthy)`); `docker exec videorisk-staging id -u` returns `1000`. — **Status:** `NOT VERIFIED`

---

## 3. Post-Deployment Verification (`[REQUIRES DEPLOYED STAGING HOST & EXTERNAL SERVICES]`)

Execute all checks in order against the live `https://staging.<domain>` endpoint:

- [ ] **Step 7A — Liveness & Readiness Probes**:
  - `GET /api/health/liveness` returns `200` (`{ status: "ok", uptimeSeconds, timestamp }`).
  - `GET /api/health/readiness` returns `200` with `status === "ready"`, `checks.database.status === "healthy"`, `checks.storage.status === "healthy"`, `checks.mediaSecurity.status === "healthy"`, `checks.billing.status === "healthy"`, `checks.billing.details.isStagingMode === true`. — **Status:** `NOT VERIFIED`
- [ ] **Step 7B — Frontend, Security Headers & Secret Absence**:
  - `GET /` returns `200` SPA HTML; `Strict-Transport-Security` header present over HTTPS; zero `sk_test_`, `whsec_`, `SMTP_PASS`, or `MEDIA_TOKEN_SECRET` substrings in built client assets. — **Status:** `NOT VERIFIED`
- [ ] **Step 7C — Fail-Closed Staging Security Guards**:
  - `GET /api/auth/accounts` and `POST /api/auth/switch-account` return `403`.
  - `POST /api/billing/webhook` without valid `Stripe-Signature` returns `400`.
  - `GET /api/billing/session-status?...&mode=simulation` returns `403`.
  - `POST /api/auth/forgot-password` returns neutral `200` without `devResetToken`. — **Status:** `NOT VERIFIED`
- [ ] **Step 8 — Database, Media Pipeline & Restart Persistence**:
  - Register a fresh Staging user -> upload a real short `.mp4` (and optional thumbnail) -> wait for worker pipeline (`COMPLETED`) -> confirm signed `/api/media/token` stream loads (`200`) and unauthenticated `/uploads/...` access returns `401`/`403` -> restart container (`docker restart -t 15 videorisk-staging`) -> confirm user, scan report, credit ledger, and restored/uploaded files remain readable. — **Status:** `NOT VERIFIED`
- [ ] **Step 9 — Stripe Test Mode Integration (`docs/EXTERNAL_INTEGRATION_TEST_PLAN.md`)**:
  - Checkout (`4242...`), webhook signature & idempotency, renewal (`invoice.paid`), SCA/failure handling, portal cancellation, and partial/100% refund reconciliation recorded with real `evt_`/`cs_test_` evidence (`REAL STRIPE DELIVERY VERIFIED`). — **Status:** `NOT VERIFIED`
- [ ] **Step 10 — Real SMTP Password Reset (`docs/EXTERNAL_INTEGRATION_TEST_PLAN.md`)**:
  - Inbox arrival confirmed via configured Staging SMTP, HTTPS `?resetToken=...` link opens correctly, password updated via `POST /api/auth/reset-password`, old sessions invalidated. — **Status:** `NOT VERIFIED`
- [ ] **Step 11 — Backup & Restore Drill (`docs/BACKUP_RESTORE_TEST_PLAN.md`)**:
  - Full paired backup (`videorisk.db` + `uploads.tar.gz` + `manifest.json` + `SHA256SUMS`), integrity verification, simulated data change/loss, synchronized restore, container restart, and media playback check passed on Staging volumes. — **Status:** `NOT VERIFIED`

---

## 4. Rollback Readiness Checklist

Verify before any Staging release or upgrade that fast, paired recovery is possible:

- [ ] **Previous Known-Good Image Tag Retained**: Host retains `videorisk:staging-<previous-sha>` locally or in private container registry for immediate `docker run` rollback. — **Status:** `NOT VERIFIED`
- [ ] **Verified Pre-Deploy Paired Backup Present**: Pre-deploy backup directory contains `videorisk.db`, `uploads.tar.gz`, `manifest.json`, and passing `SHA256SUMS` (never rely on a DB-only backup without `uploads.tar.gz`). — **Status:** `NOT VERIFIED`
- [ ] **Rollback Procedure Tested**: Operator has confirmed Section 10B commands in `docs/STAGING_DEPLOYMENT_RUNBOOK.md` (stop container `-t 15` -> capture `pre_rollback_*` DB+uploads safety snapshot -> verify backup checksums & SQLite integrity -> clear stale `-wal`/`-shm` on replaced DB -> restore DB + `uploads/` -> `chown -R 1000:1000` -> start single replica -> verify readiness & Stripe webhook replay). — **Status:** `NOT VERIFIED`
- [ ] **Host Backup Permissions Locked**: `/var/backups/videorisk-staging` uses directory mode `700` and archive/DB/checksum files use mode `600` (protects SQLite `sessions.token` and user records at rest). — **Status:** `NOT VERIFIED`

---

## 5. Sign-Off Requirements

Do **not** declare Staging Verified or authorize Production cutover (`sk_live_`) until every gate below reaches `VERIFIED` with attached evidence:

| Gate | Scope | Required Evidence | Current Status | Sign-Off Owner |
| :--- | :--- | :--- | :--- | :--- |
| **G1. Offline Code & Docs Prep** | Baseline commit build, lint, offline isolated unit/harness checks, Staging docs (`STAGING_DEPLOYMENT_RUNBOOK.md`, checklists, test plans) | Command logs & diff verification | **Prepared Offline** (full CI on target SHA required) | Engineering |
| **G2. Staging Infra & TLS** | Cloud host, POSIX persistent volumes (`1000:1000`), Nginx/TLS proxy (`520M`, `300s`, raw webhook), Staging `.env` validation (`exit 0`) | `validate:env -- --mode=staging` output + `readiness` JSON `200` + `curl -I` TLS check | `NOT VERIFIED` (Requires Cloud Provider & ENV) | Infra / Ops |
| **G3. Persistence & Media Isolation** | Real upload -> `COMPLETED` scan -> `/api/media/token` playback -> unauth `401`/`403` -> `docker restart -t 15` persistence | HTTP logs + post-restart query & playback proof | `NOT VERIFIED` (Requires Deployed Staging Host) | QA / Engineering |
| **G4. Stripe Test Mode E2E** | Category 2 real Checkout, signed webhook fulfillment, renewal, failed/3DS payment, portal cancel, 50%+100% refund reconciliation | `evt_` / `cs_test_` / `sub_` / `in_` / `re_` IDs + SQLite table snapshots (`REAL STRIPE DELIVERY VERIFIED`) | `NOT VERIFIED` (Requires Stripe Test Account) | Billing / QA |
| **G5. Staging SMTP Reset E2E** | Real inbox password reset email delivery (`devResetToken` suppressed) + token reset + old session invalidation | SMTP logs (redacted) + inbox screenshot/Message-ID + HTTP `401` on revoked session | `NOT VERIFIED` (Requires SMTP Credentials) | Platform / QA |
| **G6. Paired Backup & Restore Drill** | Host backup (`videorisk.db` + `uploads.tar.gz` + `manifest.json` + `SHA256SUMS`), restore onto clean/modified target, restart & playback check | Checksum log + integrity checks + post-restore media playback proof | `NOT VERIFIED` (Requires Cloud Host Volumes) | Infra / Ops |
| **G7. Commercial Legal Gate (Before Prod)** | Replace `[PENDING LEGAL REVIEW]` placeholders in `src/components/TermsOfServiceView.tsx` and `src/components/PrivacyPolicyView.tsx` + finalize retention window approval (`MEDIA_RETENTION_HOURS`, `RETENTION_CLEANUP_ENABLED`) | Legal/Owner written approval & updated UI commit | `NOT VERIFIED` / **BLOCKED FOR PROD** | Product / Legal Owner |
