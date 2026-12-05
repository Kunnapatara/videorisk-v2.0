# VideoRisk v2.0 — Deployment, Operations, Backup & Commercial Release Guide

> **Deployment Boundary Notice:** This guide documents how to build, configure, operate, back up, and verify VideoRisk v2.0 on a single Node 22 host or Docker container. Executing builds, automated tests, or local startup checks in a development/build environment does NOT claim or verify deployment to an external cloud hosting platform unless explicitly provisioned and tested there.
>
> **Staging Runbook:** For step-by-step Staging setup (single-replica rollout, `/app/data` & `/app/uploads` mounts, HTTPS reverse proxy headers, smoke tests, and rollback), see `docs/STAGING_DEPLOYMENT_RUNBOOK.md`.

---

## 1. Architecture Overview & Runtime Requirements

VideoRisk v2.0 is a full-stack TypeScript application bundling a React/Vite frontend (`dist/`) and an Express + SQLite ESM backend (`dist-server/server.mjs`):

- **Node.js**: `>= 22.0.0` (required for built-in `node:sqlite` `DatabaseSync` and native ESM runtime).
- **Required Native Media & OCR Binaries**:
  - `ffmpeg` and `ffprobe` (frame extraction, audio WAV resampling, metadata probing, proxy transcoding)
  - `tesseract` with `eng` and `tha` language packs (`tesseract --list-langs` must include both `eng` and `tha`)
  - Fontconfig + DejaVu (`fonts-dejavu-core`) + Thai fonts (`fonts-thai-tlwg`)
- **Optional Local Whisper STT**:
  - `whisper` / `whisper-cli` binary + GGML model (`WHISPER_PATH`, `WHISPER_MODEL_PATH`, optional `WHISPER_REQUIRE_MODEL_SHA256`, `WHISPER_STRICT_PROVENANCE`, `WHISPER_TRUSTED_PUBLIC_KEYS`). See `docs/WHISPER_REAL_VERIFICATION_RUNBOOK.md`.
- **Deterministic Local Analysis Engine**:
  - Policy, channel, and context intelligence (`policyIntelligence.ts`, `channelIntelligence.ts`, `contextAnalyzer.ts`) and media processors (`mediaInspector.ts`, `audioProcessor.ts`, `videoProcessor.ts`, `thumbnailInspector.ts`) run deterministically locally without external LLM API calls.

---

## 2. Docker Build & Container Startup

The repository provides a hardened multi-stage `Dockerfile` and `.dockerignore`:
- **Builder stage (`node:22-bookworm-slim`)**: Installs dependencies with `npm ci` and runs `npm run build` (`dist/` + `dist-server/server.mjs`).
- **Runner stage (`node:22-bookworm-slim`)**: Installs `ffmpeg`, `tesseract-ocr`, `tesseract-ocr-eng`, `tesseract-ocr-tha`, `fontconfig`, `fonts-dejavu-core`, `fonts-thai-tlwg`, and `ca-certificates`; installs runtime-only dependencies via `npm ci --omit=dev`; runs as non-root `node` user (`USER node`) on `PORT=3000`.
- **`.dockerignore` safety**: Excludes `.env*`, `data/`, `uploads/`, `node_modules/`, `dist/`, `dist-server/`, `.git/`, `.github/`, and temporary backups from the Docker build context.

### Build & Run Commands
```bash
# Build container image
docker build -t videorisk:2.0 .

# Run container with durable persistent volumes mounted to /app/data and /app/uploads
docker run -d \
  --name videorisk-staging \
  --restart unless-stopped \
  -p 3000:3000 \
  --env-file /etc/videorisk/staging.env \
  -v /var/lib/videorisk-staging/data:/app/data \
  -v /var/lib/videorisk-staging/uploads:/app/uploads \
  videorisk:2.0
```

> **Volume Permissions:** Container execution runs as non-root UID/GID for `node` (typically `1000:1000` in `node:22-bookworm-slim`). Ensure host directories `/var/lib/videorisk-*/data` and `/var/lib/videorisk-*/uploads` are writable by UID `1000` prior to container startup.

---

## 3. Direct Node.js Production Build & Startup (No `tsx` in Runtime)

```bash
# Build frontend (dist/) + Node 22 server ESM bundle (dist-server/server.mjs)
npm ci
npm run build

# Runtime-only host installation
npm ci --omit=dev
npm start   # runs: node dist-server/server.mjs
```

- `npm run dev` remains `tsx server.ts` for local development with Vite middleware.
- `dist-server/server.mjs` externalizes Node dependencies (`--packages=external`) and never loads `vite` or `tsx` when `NODE_ENV=production` or `DEPLOYMENT_ENV=staging`.

---

## 4. Environment Tiers & Separate Configuration Checklists

VideoRisk separates runtime build hardening (`NODE_ENV`) from deployment tier and billing mode via `DEPLOYMENT_ENV` and `PAYMENT_MODE`:

| Tier | `DEPLOYMENT_ENV` | `NODE_ENV` | `PAYMENT_MODE` | Stripe Keys Allowed | Dev / Simulation / Demo Features |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Development | `development` | `development` | `test` / `simulation` | `sk_test_...` or unset (`sk_live_` rejected) | Allowed locally |
| Automated Test | `test` | `test` | `test` / `simulation` | `sk_test_...` or unset (`sk_live_` rejected) | Allowed in test suite |
| Staging | `staging` | `production` | `test` | `sk_test_...` / `rk_test_...` (`sk_live_` & `simulation` rejected) | Strictly disabled; HTTPS `APP_BASE_URL` & `MEDIA_TOKEN_SECRET` required |
| Production | `production` | `production` | `live` | `sk_live_...` / `rk_live_...` (`sk_test_` & `simulation` rejected) | Strictly disabled; HTTPS `APP_BASE_URL`, `MEDIA_TOKEN_SECRET` & price IDs required |

### A. Development Environment Checklist
- [ ] `NODE_ENV=development` and `DEPLOYMENT_ENV=development` (or unset locally).
- [ ] `MEDIA_TOKEN_SECRET` set (local fallback secret allowed only outside staging/production).
- [ ] `FFMPEG_PATH` / `FFPROBE_PATH` / `TESSERACT_PATH` discoverable via `PATH` or explicit env vars.
- [ ] Optional test keys (`STRIPE_SECRET_KEY=sk_test_...`, `STRIPE_WEBHOOK_SECRET=whsec_...`) — never place `sk_live_` in `.env`.

### B. Staging Environment Checklist (`DEPLOYMENT_ENV=staging`)
- [ ] `NODE_ENV=production` and `DEPLOYMENT_ENV=staging`.
- [ ] `APP_BASE_URL=https://staging.<your-domain>` (non-localhost HTTPS URL; `ALLOWED_ORIGINS` optional comma-separated HTTPS list).
- [ ] `TRUST_PROXY=1` (or explicit reverse-proxy hop/CIDR when behind Nginx / ALB / Cloud Run / Cloudflare).
- [ ] `MEDIA_TOKEN_SECRET` = strong random secret (`>= 32` characters, distinct from Production).
- [ ] `PAYMENT_PROVIDER=stripe` and `PAYMENT_MODE=test` (`ALLOW_SIMULATION_WEBHOOK` unset or `false`).
- [ ] `STRIPE_SECRET_KEY=sk_test_...` (or `rk_test_...`) and Staging `STRIPE_WEBHOOK_SECRET=whsec_...`.
- [ ] Staging Test Mode `STRIPE_PRICE_CREATOR`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_AGENCY`, `STRIPE_PRICE_AUDIT_ONCE`.
- [ ] Staging SMTP configured (`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` / `EMAIL_FROM`) for password reset verification.
- [ ] `DATABASE_PATH=/app/data/videorisk.db` on dedicated Staging persistent volume + `uploads/` mount (`MEDIA_RETENTION_HOURS=168`, `TEMP_ARTIFACT_RETENTION_HOURS=24`, `RETENTION_CLEANUP_ENABLED=true` after sign-off).
- [ ] Run fail-closed preflight validator on Build/Dev Workspace or CI (requires `tsx` + source tree, not runtime container): `npm run validate:env -- --mode=staging`.

### C. Production Environment Checklist (`DEPLOYMENT_ENV=production`)
- [ ] Distinct isolated domain `APP_BASE_URL=https://<your-production-domain>` and HTTPS reverse proxy with `TRUST_PROXY` configured.
- [ ] `NODE_ENV=production`, `DEPLOYMENT_ENV=production`, `PAYMENT_PROVIDER=stripe`, `PAYMENT_MODE=live`.
- [ ] Distinct `MEDIA_TOKEN_SECRET` (`>= 32` chars, never shared with Staging).
- [ ] Live Stripe credentials (`STRIPE_SECRET_KEY=sk_live_...`, Production `STRIPE_WEBHOOK_SECRET=whsec_...`) and all 4 Live `STRIPE_PRICE_*` env vars configured (never activate prior to passing Production Release Gates).
- [ ] Production SMTP credentials verified end-to-end (`POST /api/auth/forgot-password` real delivery).
- [ ] Dedicated persistent Production volume for `/app/data` and `/app/uploads` + automated off-host encrypted backups configured.
- [ ] Run fail-closed preflight validator on Build/Dev Workspace or CI (requires `tsx` + source tree, not runtime container): `npm run validate:env -- --mode=production`.

---

## 5. Persistent Storage, SQLite WAL & Single-Writer Constraints

VideoRisk uses local **SQLite with WAL mode** (`DATABASE_PATH`, default `data/videorisk.db`) alongside filesystem media storage (`uploads/`, including extracted frames and proxies):

1. **Durable POSIX Storage Required**: Mount persistent block storage to `/app/data` (or `dirname(DATABASE_PATH)`) and `/app/uploads`. Ephemeral container filesystems lose user accounts, credits, billing history, scan reports, and media files on redeploy/restart.
2. **WAL Sidecar Integrity**: Keep `.db`, `.db-wal`, and `.db-shm` together on the same local POSIX filesystem (do not run SQLite WAL over NFS/SMB network mounts).
3. **Single-Writer Instance Architecture**: Deploy strictly as **1 replica / 1 writer instance** (`replicas: 1`). Scaling horizontally across multiple concurrent writers on local SQLite + local `uploads/` causes SQLite lock contention and split media storage. Horizontal multi-instance scaling would require migrating to an external client-server database and shared object storage.
4. **Graceful Shutdown**: `server.ts` handles `SIGTERM` and `SIGINT` to stop retention timers and close the HTTP server cleanly. Set orchestrator termination grace period `>= 15s`.

---

## 6. Backup & Restore Runbook

### A. Online SQLite Backup (`createBackup` / `VACUUM INTO`)
VideoRisk provides transactional online SQLite backups via `SqliteStorageRepository.createBackup(backupFilePath)` (using SQLite `VACUUM INTO` inside `writeLock`, setting mode `0o600`, and validating `PRAGMA integrity_check` read-only on the generated snapshot) as well as inventory/rotation planning in `backupManagerService.ts`.

For host/operator scheduled backups of **both database state and uploaded media** (executed on the **Cloud Host**, not inside the `runner` container, as `sqlite3` CLI is not bundled in the image):
```bash
TS=$(date -u +%Y%m%dT%H%M%SZ)
BACKUP_DIR="/var/backups/videorisk/${TS}"
mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

# 1. Consistent online SQLite snapshot (checkpoints/serializes cleanly without copying raw live WAL)
sqlite3 /var/lib/videorisk/data/videorisk.db ".backup '${BACKUP_DIR}/videorisk.db'"
chmod 600 "${BACKUP_DIR}/videorisk.db"

# 2. Verify snapshot integrity immediately
sqlite3 -readonly "${BACKUP_DIR}/videorisk.db" "PRAGMA integrity_check;"   # must output: ok
sqlite3 -readonly "${BACKUP_DIR}/videorisk.db" "PRAGMA foreign_key_check;" # must output nothing
SCHEMA_VERSION=$(sqlite3 -readonly "${BACKUP_DIR}/videorisk.db" "SELECT COALESCE(MAX(version), 0) FROM schema_migrations;")

# 3. Synchronize uploaded media & thumbnails (point-in-time archive paired with DB snapshot)
tar -czf "${BACKUP_DIR}/uploads.tar.gz" -C /var/lib/videorisk uploads
chmod 600 "${BACKUP_DIR}/uploads.tar.gz"
printf '{"backupVersion":"%s","createdAtUtc":"%s","schemaMigrationVersion":%s}\n' "${TS}" "${TS}" "${SCHEMA_VERSION}" > "${BACKUP_DIR}/manifest.json"
chmod 600 "${BACKUP_DIR}/manifest.json"
(cd "${BACKUP_DIR}" && sha256sum videorisk.db uploads.tar.gz manifest.json > SHA256SUMS && chmod 600 SHA256SUMS)
```

### B. Restore Procedure (Database + Uploads Synchronized Recovery)
Always quiesce/stop the VideoRisk writer process before restoring files:
1. Stop VideoRisk service (`docker stop -t 15 videorisk-staging` or `systemctl stop videorisk`) so zero writes occur.
2. Verify backup checksums (`sha256sum -c SHA256SUMS`) and snapshot integrity (`PRAGMA integrity_check` === `ok`, `PRAGMA foreign_key_check` empty, required 25 core tables & migration version `>= 16` verified via `SqliteStorageRepository.restoreBackup` / `backupManagerService.verifyRecoveryFromBackup`).
3. Preserve a full safety copy of the current state (SQLite `.db`/`.db-wal`/`.db-shm` **and** `uploads/`) before replacing anything:
   ```bash
   SAFETY_DIR="/var/backups/videorisk/pre_restore_$(date -u +%Y%m%dT%H%M%SZ)"
   mkdir -p "${SAFETY_DIR}/data"
   chmod 700 "${SAFETY_DIR}"
   cp -a /var/lib/videorisk/data/videorisk.db* "${SAFETY_DIR}/data/" || true
   tar -czf "${SAFETY_DIR}/uploads.tar.gz" -C /var/lib/videorisk uploads
   ```
4. Atomically restore the verified SQLite snapshot to `/var/lib/videorisk/data/videorisk.db` and remove any stale `-wal`/`-shm` sidecars belonging only to the replaced database file (so SQLite does not replay old WAL pages onto the restored snapshot).
5. Clear stale files under `/var/lib/videorisk/uploads` and extract matching `${BACKUP_DIR}/uploads.tar.gz` into `/var/lib/videorisk/` while ensuring UID/GID permissions match runtime (`chown -R 1000:1000`).
6. Start VideoRisk in maintenance/staging verification or single-writer mode and check `GET /api/health/readiness` (`status === "ready"`, `checks.database.status === "healthy"`, `checks.storage.status === "healthy"`).
7. **Failed-Restore Safety**: If verification fails at startup, stop immediately and restore `${SAFETY_DIR}/data/videorisk.db*` and `${SAFETY_DIR}/uploads.tar.gz` — never leave half-restored DB and unmatched `uploads/` active together.

---

## 7. Retention, Deletion & Immutable Records Summary

- **Opt-In Scheduled Media Retention (`RetentionService`)**: Controlled via `RETENTION_CLEANUP_ENABLED=true`, `MEDIA_RETENTION_HOURS` (default `168` = 7 days), `TEMP_ARTIFACT_RETENTION_HOURS` (default `24`), and `RETENTION_CLEANUP_INTERVAL_MS` (default `3600000`). Expired terminal scan raw media/proxies/thumbnails are purged while preserving reports, policy snapshots, fingerprints, structured evidence, detection history, channel intelligence, and billing records.
- **Safety Guards**: Active `RUNNING` scans and shared media referenced by non-expired scans are skipped; queue lookup errors fail closed (`RETENTION_CLEANUP` aborted without deleting assets).
- **Explicit Scan & Account Deletion**: `DELETE /api/scans/:id` (`409` on active `RUNNING` jobs, `403` on non-owners) purges scan media (when unshared) and cascades scan intelligence; `DELETE /api/auth/account` purges user uploads/scans/personal data atomically and anonymizes financial records into `billing_audit_archive`.
- **Immutable Policy Registry**: `policy_versions` cannot be updated or deleted once recorded.
- Full lifecycle matrix: `docs/MOAT_LIFECYCLE_AND_RETENTION.md`.

---

## 8. Tenant Isolation Guarantees

- Protected endpoints require session authentication (`requireAuth`) and enforce authoritative ownership (`scan.userId === user.id`, returning `403` or `404` on mismatch) across `/api/scans*`, `/api/evidence`, `/api/detection-history`, `/api/uploads*`, `/api/media/token`, `/api/channel/*`, `/api/billing/*`, and `/api/scans/:id/feedback`.
- Signed media tokens (`/api/media/token` -> `/uploads/...`) bind `userId`, `scanId`, asset path, and expiry with HMAC-SHA256 using `MEDIA_TOKEN_SECRET`.
- Administrative metrics endpoints (`/api/operational/metrics`, `/api/analytics/*`) require explicit `ADMIN_USER_IDS` / `OWNER_USER_ID` authorization (`requireAdmin`).

---

## 9. Health Checks & Monitoring

- **Liveness**: `GET /api/health/liveness` (HTTP `200` with `{ status: 'ok', uptimeSeconds, timestamp }`, zero external I/O; used by Docker `HEALTHCHECK`).
- **Readiness**: `GET /api/health/readiness` (HTTP `200` when ready, `503` when degraded; inspects `checks.database`, `checks.storage`, `checks.mediaSecurity`, `checks.billing`, `checks.whisperStt`).

---

## 10. External Integrations: Stripe Test Mode & SMTP Email Verification

### A. Stripe Test Mode Checklist (`docs/STRIPE_TEST_MODE_RUNBOOK.md`)
1. On a Build/Dev Workspace or CI checkout (requires `tsx` + source tree, not the `runner` Docker container), confirm `DEPLOYMENT_ENV=staging` and `npm run validate:env -- --mode=staging` exits `0`.
2. Run preflight CLI in an isolated workspace shell (with `DATABASE_PATH` unset so it does not match `videorisk.db`): `env -u DATABASE_PATH npm run verify:stripe:e2e -- --preflight-only --json`.
3. Configure Stripe Webhook endpoint (`https://staging.<domain>/api/billing/webhook`) or `stripe listen --forward-to ...` subscribing to `checkout.session.completed`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, and `charge.refunded`.
4. Complete real Category 2 Checkout in Staging for subscription (`creator`/`pro`/`agency`) and one-time (`audit_once`), verifying signature validation, duplicate webhook idempotency (`webhook_events`), subscription status transitions, portal redirects, payment failures, and partial/full refund credit reconciliation.

### B. SMTP Email Delivery Checklist (`POST /api/auth/forgot-password`)
- `emailService.ts` uses Nodemailer (`10s` connection / `10s` greeting / `15s` socket timeouts), validates `SMTP_FROM`/`EMAIL_FROM` against CRLF injection, enforces HTTPS reset links (`resolvePasswordResetAppBaseUrl`) in staging/production, and redacts credentials/tokens in logs.
- Before Staging sign-off / Production go-live:
  1. Set `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` (`true` for port `465`, `false` + STARTTLS for `587`), `SMTP_USER`, `SMTP_PASS`, and `SMTP_FROM` / `EMAIL_FROM`.
  2. Verify DNS SPF / DKIM / DMARC records for the sending domain.
  3. Trigger `POST /api/auth/forgot-password` from Staging for a real test mailbox, verify email delivery (inbox arrival, non-broken `https://.../resetToken=...` link, `devResetToken` omitted from JSON response), and complete `POST /api/auth/reset-password` end-to-end.

---

## 11. Rollback & Incident Recovery Procedures

1. **Application Code Rollback**:
   - Redeploy the previous known-good container tag (`docker pull/run videorisk:<previous-tag>`) or build commit; verify `GET /api/health/readiness` returns `200`.
   - Note schema migrations are forward-only; if a release ran a destructive schema change (none planned), execute a paired DB + `uploads/` restore from pre-deploy backup (Section 6B).
2. **Billing / Webhook Incident Recovery**:
   - Stripe webhook processing is idempotent on `webhook_events.event_id`. If webhook delivery failed during downtime, replay missed events from the Stripe Dashboard (Events -> Resend webhook) after service recovery.
   - To halt paid checkouts temporarily without taking down scan history, revoke/rotate or remove `STRIPE_SECRET_KEY` and restart; billing routes fail closed cleanly while preserving read access to existing reports.

---

## 12. Production Release Gates (Mandatory Before Commercial Launch)

Do NOT mark VideoRisk v2.0 Production-Ready or activate `sk_live_` keys until ALL gates pass:
1. **CI & Build Gates**: Clean `npm ci`, `npm run lint`, `npm run build`, Docker image build + container runtime verification, and full test suite pass on target release SHA.
2. **Staging Verification Gates**: Real Staging deployment passing `/api/health/readiness`, real Category 2 Stripe Test Mode Checkout + Webhook + Refund verification (`REAL STRIPE DELIVERY VERIFIED`), real Staging SMTP Password Reset email delivery & reset flow, and real Staging Backup + Restore drill.
3. **Legal & Owner Sign-Off Gates**: Legal/operator placeholders resolved in `TermsOfServiceView.tsx` and `PrivacyPolicyView.tsx` (Effective Date, Operator Legal Entity Name, Registered Business Address, Governing Jurisdiction, Legal/Privacy Contact Emails) and retention windows (`MEDIA_RETENTION_HOURS=168`, `TEMP_ARTIFACT_RETENTION_HOURS=24`, `RETENTION_CLEANUP_ENABLED`) approved.
4. **Production Cutover Gate**: `npm run validate:env -- --mode=production` exits `0` with isolated Production domain, secrets, live Stripe credentials, verified SMTP, and automated off-host backups enabled.
