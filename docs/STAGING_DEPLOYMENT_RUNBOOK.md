# VideoRisk v2.0 — Staging Deployment Runbook

> **Baseline Reference:** Prepared from repository `Kunnapatara/videorisk-v2.0` (`main` @ `96ee93f755e4a0f115275ca9043c09b0f919b9db`, GitHub Actions CI Run #4 — SUCCESS).
> **Deployment Boundary Notice:** Preparing this runbook, `.env.example`, and local builds does NOT deploy VideoRisk to Staging. Never report Staging as deployed or verified until the application is actually running on the target Staging host and passes every smoke test below.
> **Related Staging Plans:** `docs/STAGING_READINESS_CHECKLIST.md`, `docs/EXTERNAL_INTEGRATION_TEST_PLAN.md`, `docs/BACKUP_RESTORE_TEST_PLAN.md`.

---

## 1. Container & Runtime Contract

- **Dockerfile**: Multi-stage `node:22-bookworm-slim` build (`dist/` Vite client + `dist-server/server.mjs` Node 22 ESM bundle).
- **Runtime User**: Non-root `node` (`USER node`, UID/GID `1000` in `node:22-bookworm-slim`).
- **Port & Startup Command**: `PORT=3000`, `CMD ["node", "dist-server/server.mjs"]`.
- **Native Runtime Dependencies Included in Image**: `ffmpeg`, `ffprobe`, `tesseract-ocr` (`eng`, `tha`), `fontconfig`, `fonts-dejavu-core`, `fonts-thai-tlwg`, `ca-certificates`.
- **Health Endpoints**:
  - **Liveness**: `GET /api/health/liveness` (`200`, `{ status: "ok", uptimeSeconds, timestamp }` — Docker `HEALTHCHECK` probes this endpoint every `30s`).
  - **Readiness**: `GET /api/health/readiness` (`200` when ready, `503` when core fails — verifies persistent SQLite file mode, real write+unlink probe in `/app/uploads`, `MEDIA_TOKEN_SECRET`, billing tier configuration, and optional Whisper STT status).
- **Graceful Shutdown**: `server.ts` handles `SIGTERM` and `SIGINT`, stops `RetentionService`, calls `server.close()`, and forces exit after `10s` if sockets hang. Configure container stop grace period `>= 15s`.

---

## 2. Single-Replica Requirement (Mandatory)

Deploy Staging strictly as a **Single Replica (`replicas: 1`)** using a **Recreate** (stop-old-then-start-new) rollout strategy:

- **Why multi-replica is NOT supported yet**:
  1. SQLite WAL locks (`DATABASE_PATH`) require a single local writer process on the same host filesystem.
  2. Uploaded videos, proxies, extracted frames, and OCR frames (`/app/uploads`) are stored on container-local/volume filesystem paths, not shared object storage.
  3. `JobOrchestrator` and rate-limit/retention background loops assume single-writer coordination against the mounted disk.
- Do **not** run rolling overlap (`maxSurge: 1` with 2 live pods sharing the same volume) against SQLite. Drain `SIGTERM` cleanly (`10s`–`15s`) before starting the replacement container.

---

## 3. Persistent Storage Mount Requirements

VideoRisk stores stateful files in two directories under `WORKDIR /app`:

| Container Path | Env Override | Contents | Storage Requirement |
| :--- | :--- | :--- | :--- |
| `/app/data` | `DATABASE_PATH` or `DATA_DIR` | `videorisk.db`, `videorisk.db-wal`, `videorisk.db-shm` | **Durable POSIX block volume required** (local SSD / EBS / GCP PD). Never use NFS/SMB (breaks SQLite WAL shared-memory locking). Never use ephemeral container storage (`readiness` fails `503` if `:memory:`). |
| `/app/uploads` | Uses `<cwd>/uploads` (`/app/uploads`) | Uploaded source videos (`videorisk_*.mp4`), thumbnails (`thumb_*.jpg`), `proxies/`, `frames/`, `ocr_frames/` | **Durable POSIX writable block volume required**. `/api/health/readiness` performs a real write/unlink probe here and returns `503` if unwritable. |

### Host Directory Permission Setup
Ensure both host volume mount points are writable by UID `1000` (`node` user inside container):
```bash
sudo mkdir -p /var/lib/videorisk-staging/data /var/lib/videorisk-staging/uploads
sudo chown -R 1000:1000 /var/lib/videorisk-staging/data /var/lib/videorisk-staging/uploads
sudo chmod 750 /var/lib/videorisk-staging/data /var/lib/videorisk-staging/uploads
```

---

## 4. HTTPS & Reverse Proxy Requirements

Terminate TLS in front of Node (`0.0.0.0:3000`) using Nginx, Caddy, ALB, Cloudflare, or Cloud Run:

1. **HTTPS Origin Enforcement**: Staging sets `NODE_ENV=production` + `DEPLOYMENT_ENV=staging`, which enforces strict HTTPS URLs (`APP_BASE_URL=https://staging.<your-domain>`). Loopback (`localhost`, `127.0.0.1`), HTTP origins, and untrusted `Host` header origin reflection are rejected.
2. **Proxy Header Trust (`TRUST_PROXY`)**:
   - Set `TRUST_PROXY=1` when behind 1 reverse proxy hop (or comma-separated trusted proxy CIDRs / `loopback` if running Nginx on the same host).
   - Avoid `TRUST_PROXY=true` unless the container port `3000` is firewalled from direct public access.
   - Forward `X-Forwarded-For` and `X-Forwarded-Proto: https` (triggers HSTS in `server.ts` for HTTPS requests).
3. **Upload Limits & Timeouts**:
   - Video uploads allow up to `500 MB` (plus `10 MB` thumbnails) via Multer. Set proxy upload cap `>= 520M` (e.g. Nginx `client_max_body_size 520m;`) and `proxy_read_timeout` / `proxy_send_timeout` `>= 300s`.
4. **Stripe Webhook Passthrough**:
   - Proxy `POST /api/billing/webhook` without modifying the JSON payload or stripping the `Stripe-Signature` header (`server.ts` verifies `req.rawBody`).

Example Nginx server block:
```nginx
server {
    listen 443 ssl http2;
    server_name staging.example.com;

    client_max_body_size 520m;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

---

## 5. Environment Variable Matrix (Staging vs. Production vs. Dev/Test)

See `.env.example` for placeholder syntax and copy-safe defaults. Never commit real secrets to Git or bake `.env` into Docker images.

### A. Required for Staging
| Variable | Staging Value / Placeholder | Purpose & Constraints |
| :--- | :--- | :--- |
| `NODE_ENV` | `production` | Activates built `dist/` SPA serving, CSP, and production hardening. |
| `DEPLOYMENT_ENV` | `staging` | Enables test Stripe keys under `NODE_ENV=production` hardening while rejecting `sk_live_`, demo seeding, `devResetToken`, and `simulation` mode. Must NOT be combined with platform prod vars (`VERCEL_ENV=production`, etc.). |
| `PORT` | `3000` | HTTP listen port inside container. |
| `APP_BASE_URL` | `https://staging.<domain>` | Authoritative HTTPS base URL for Stripe Checkout/Portal redirects and Password Reset links. Precedence over `APP_URL`/`PUBLIC_APP_URL`. |
| `MEDIA_TOKEN_SECRET` | `<32+ char random hex>` | HMAC-SHA256 signing secret for scoped `/uploads/*` tokens (e.g. `openssl rand -hex 32`). Distinct from Production. |
| `PAYMENT_PROVIDER` | `stripe` | Enables Stripe billing integration. |
| `PAYMENT_MODE` | `test` | Strictly requires `sk_test_...`/`rk_test_...` in Staging; `live` and `simulation` fail closed. |
| `STRIPE_SECRET_KEY` | `sk_test_<placeholder>` | Stripe Test Mode secret key (`sk_live_` is rejected in Staging). |
| `STRIPE_WEBHOOK_SECRET` | `whsec_<placeholder>` | Staging Stripe endpoint or `stripe listen` webhook signing secret. |
| `DATABASE_PATH` | `/app/data/videorisk.db` | Authoritative SQLite WAL database path on mounted persistent storage (takes precedence over `DATA_DIR`). |

### B. Strongly Recommended / Optional for Staging
| Variable | Example / Default | Purpose & Constraints |
| :--- | :--- | :--- |
| `TRUST_PROXY` | `1` | Hop count, `loopback`, or trusted proxy CIDR list for rate-limit IP & HTTPS detection. |
| `ALLOWED_ORIGINS` | `https://staging.<domain>` | Optional comma-separated additional allowed HTTPS origins. |
| `STRIPE_PRICE_CREATOR` | `price_<test_id>` | Test-mode recurring Price ID ($9 / 30 credits). Prevents `rejected_unmapped_price` on subscription webhooks. |
| `STRIPE_PRICE_PRO` | `price_<test_id>` | Test-mode recurring Price ID ($19 / 75 credits). |
| `STRIPE_PRICE_AGENCY` | `price_<test_id>` | Test-mode recurring Price ID ($99 / 600 credits). |
| `STRIPE_PRICE_AUDIT_ONCE` | `price_<test_id>` | Test-mode one-time Price ID ($29 / 60 credits). |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` / `EMAIL_FROM` | Optional (needed to test password reset emails) | Required before verifying real Password Reset email delivery because `devResetToken` is suppressed in Staging. |
| `OWNER_USER_ID`, `ADMIN_USER_IDS` | `<internal_user_id>` | Explicit internal user IDs granted admin metrics access (`/api/operational/metrics`, `/api/analytics/*`) and owner testing mode. |
| `RETENTION_CLEANUP_ENABLED` | `false` (or `true` when approved) | Opt-in scheduled purge of expired raw media (`MEDIA_RETENTION_HOURS=168`, `TEMP_ARTIFACT_RETENTION_HOURS=24`, `RETENTION_CLEANUP_INTERVAL_MS=3600000`). |
| `FFMPEG_PATH`, `FFPROBE_PATH`, `TESSERACT_PATH` | Unset (auto-resolved on `PATH`) | Override native binary paths only if installed outside standard `PATH`. |
| `WHISPER_*`, `LOCAL_STT_PATH`, `MUSIC_CLASSIFIER_PATH` | Optional / unset | Optional local Whisper STT binary, GGML model, SHA-256 verification, and signed Ed25519 speech manifest settings. See `docs/WHISPER_REAL_VERIFICATION_RUNBOOK.md`. |
| `AUTH_*_RATE_*`, `UPLOAD_*_RATE_*`, `FEEDBACK_*_RATE_*` | Defaults: login IP `20`/`900s`, login acct `5`/`900s`, register `30`/`900s` | Override per-route rate limit thresholds and windows (`rate_limits` SQLite table). |

### C. Production-Only (Forbidden in Staging)
- `DEPLOYMENT_ENV=production`
- `PAYMENT_MODE=live`
- `STRIPE_SECRET_KEY=sk_live_...` / `rk_live_...` (automatically rejected by `DEPLOYMENT_ENV=staging`)
- Live `STRIPE_WEBHOOK_SECRET`, live `STRIPE_PRICE_*` IDs
- `PRODUCTION_DATABASE_PATH` (live database path protection guard)
- `ALLOW_LIVE_STRIPE_CHECK` (validator `--live-check` safety gate)
- Platform production indicators (`VERCEL_ENV=production`, `RAILWAY_ENVIRONMENT=production`, `RENDER_ENV=production`, `PLATFORM_ENV=production`, `APP_ENV=production`)

### D. Development / Test-Only (Disabled or Unneeded in Staging)
- `ALLOW_SIMULATION_WEBHOOK` (ignored / fails closed in Staging & Production)
- `ENABLE_TEST_ACCOUNT_SWITCH` (`/api/auth/accounts`, `/switch-account`, `/switch-demo-user` fail closed `403` in Staging & Production)
- `STORAGE_ENGINE=memory`, `STORE_PATH`, `TEST_DATABASE_PATH`, `VIDEORISK_TEST_RUN`, `DISABLE_HMR`
- Legacy aliases (prefer primary vars above): `DATA_DIR`, `APP_URL`, `PUBLIC_APP_URL`, `AUTH_LOGIN_RATE_*`, `AUTH_REGISTRATION_RATE_*`, `UPLOAD_RATE_*`

---

## 6. Command Execution Environment Matrix

The `Dockerfile` `runner` stage installs production-only dependencies (`npm ci --omit=dev`) and copies **only** `dist/` and `dist-server/server.mjs`. It intentionally omits `tsx`, `typescript`, `scripts/`, `src/`, `tests/`, `sqlite3`, and `jq`. Run each command strictly in its supported environment:

| Command / Tool | Supported Execution Environment | Runtime Container (`docker exec`)? | Requirements & Operational Notes |
| :--- | :--- | :--- | :--- |
| `npm run validate:env -- --mode=staging` | **Build/Dev Workspace**, **CI Environment**, or **Host Repository Checkout** (with full `npm ci`) | **NO** (`tsx` and `scripts/validate-env.ts` are absent in `runner`) | Requires `tsx` (`devDependencies`), `scripts/`, `src/`, and Staging env vars sourced in the workspace/CI shell (do not copy real secrets into Git). |
| `npm run verify:stripe:e2e -- --preflight-only` | **Build/Dev Workspace**, **CI Environment**, or **Host Repository Checkout** (with full `npm ci`) | **NO** (`tsx` and `scripts/` are absent in `runner`) | Safety Guard 3 in `scripts/verify-stripe-test-mode-e2e.ts` rejects any `DATABASE_PATH` matching `videorisk.db`. If `staging.env` exports `DATABASE_PATH=/app/data/videorisk.db`, run with `env -u DATABASE_PATH npm run verify:stripe:e2e -- --preflight-only` so it uses an isolated `os.tmpdir()` DB. |
| `npm run lint`, `npm test`, `npm run build` | **Build/Dev Workspace** or **CI Environment** | **NO** | Requires `devDependencies` (`tsc`, `tsx`, `vite`, `esbuild`). |
| `docker build -t videorisk:staging-<sha> .` | **Docker Build Environment** (Build/Dev Workspace or CI Runner) | **NO** | Executes `npm ci` + `npm run build` inside `builder` stage, then emits slim `runner` image. |
| `node dist-server/server.mjs` (`npm start`) | **Running Application Container** (`videorisk-staging`) | **YES** (Container `CMD`) | Runs as UID `1000` (`node`) using only `dist/`, `dist-server/`, and `node_modules` (`--omit=dev`). |
| `ffmpeg`, `ffprobe`, `tesseract` (`eng`, `tha`) | **Running Application Container** & **CI Environment** | **YES** | Installed natively via `apt-get` in `Dockerfile` `runner` stage. |
| `sqlite3`, `tar`, `sha256sum`, `curl`, `jq`, `stripe` CLI | **Cloud Host** (or operator workstation) | **NO** (`sqlite3`, `jq`, `stripe` CLI are not installed in `runner`) | Host backup/restore and external verification commands run on the Cloud Host against mounted `/var/lib/videorisk-staging/*` or over HTTPS. If `sqlite3` CLI is absent on the host, invoke `docker run`/`node -e` with Node 22 built-in `node:sqlite` (`DatabaseSync`) or install `sqlite3` on the host. |

---

## 7. Staging Deployment Checklist & Sequence

Follow this 11-step sequence strictly in order before declaring Staging verified:

| Step | Activity | Offline vs. External Requirement | Status / Owner Gate |
| :--- | :--- | :--- | :--- |
| **1. Select Cloud Provider** | Choose target hosting platform supporting single-replica containers, persistent POSIX block volumes, and TLS reverse proxy. | `[REQUIRES CLOUD PROVIDER]` | Operator / Infra |
| **2. Provision persistent storage** | Create durable POSIX block volumes for `/var/lib/videorisk-staging/data` and `/var/lib/videorisk-staging/uploads` (`chown 1000:1000`, `chmod 750`). Never use NFS/SMB or ephemeral storage. | `[REQUIRES CLOUD PROVIDER]` (procedures prepared offline) | Host Volume Ready |
| **3. Configure network and TLS** | Provision staging DNS (`staging.<domain>`), TLS certificates, reverse proxy (`client_max_body_size 520m`, `300s` timeouts, `X-Forwarded-*` headers, raw `/api/billing/webhook` passthrough). | `[REQUIRES CLOUD PROVIDER]` (Nginx template prepared offline) | HTTPS Active |
| **4. Configure staging environment** | Populate `/etc/videorisk/staging.env` (`chmod 600`) with real `MEDIA_TOKEN_SECRET`, `APP_BASE_URL`, `STRIPE_SECRET_KEY=sk_test_...`, `STRIPE_WEBHOOK_SECRET=whsec_...`, `STRIPE_PRICE_*`, and Staging SMTP credentials. | `[REQUIRES EXTERNAL SERVICE & REAL CREDENTIALS]` (`.env.example` template prepared offline) | Host Secret File |
| **5. Validate environment configuration** | Run `npm run validate:env -- --mode=staging` and `env -u DATABASE_PATH npm run verify:stripe:e2e -- --preflight-only` in Build/Dev Workspace or host checkout (script behavior verifiable offline; real staging `.env` validation requires Step 4 values). | `[OFFLINE-READY TOOLING]` / `[REQUIRES STAGING ENV VALUES FOR FINAL RUN]` | Exit `0` Required |
| **6. Deploy** | Build/pull image (`docker build`), stop any prior container (`docker stop -t 15`), and launch single-replica container with `--env-file` and persistent volume mounts. | `[REQUIRES CLOUD PROVIDER]` (`Dockerfile` & CI image build verified offline) | Container Running |
| **7. Verify application health** | Probe `/api/health/liveness` (`200`), `/api/health/readiness` (`200` with `database`, `storage`, `mediaSecurity`, `billing` healthy), security headers, and fail-closed Staging guards. | `[REQUIRES DEPLOYED STAGING HOST]` | Readiness `200` |
| **8. Test database and upload persistence** | Register user, upload short MP4, run scan to `COMPLETED`, verify signed `/api/media/token` stream and `401`/`403` unauthenticated block, restart container (`docker restart -t 15`), and confirm DB + uploads persist. | `[REQUIRES DEPLOYED STAGING HOST]` | Persistence Verified |
| **9. Test payment integration** | Execute real Stripe Test Mode Checkout (`4242...`), webhook signature checks, renewal, portal cancel, and partial/full refund correlation per `docs/EXTERNAL_INTEGRATION_TEST_PLAN.md` & `docs/STRIPE_TEST_MODE_RUNBOOK.md`. | `[REQUIRES EXTERNAL SERVICE & REAL CREDENTIALS]` | `NOT VERIFIED` offline |
| **10. Test email delivery** | Trigger `POST /api/auth/forgot-password` via real Staging SMTP, verify `devResetToken` omission, inbox arrival, and `POST /api/auth/reset-password` session revocation per `docs/EXTERNAL_INTEGRATION_TEST_PLAN.md`. | `[REQUIRES EXTERNAL SERVICE & REAL CREDENTIALS]` | `NOT VERIFIED` offline |
| **11. Test backup and restore** | Execute Section 10 backup (`videorisk.db` + WAL checkpoint + `uploads.tar.gz` + manifest + `SHA256SUMS`), integrity verification, simulated data modification/loss, full restore, and restart check per `docs/BACKUP_RESTORE_TEST_PLAN.md`. | `[REQUIRES CLOUD PROVIDER]` (recovery logic verified offline; host drill pending) | `NOT VERIFIED` offline |

---

## 8. Step-by-Step Staging Deployment Commands

1. **Provision Host Environment File** (on **Cloud Host**, never inside repo):
   Create `/etc/videorisk/staging.env` (`chmod 600`) populated with Section 5A + 5B variables and real Staging Test Mode credentials.
2. **Validate Staging Configuration Fail-Closed** (on **Build/Dev Workspace**, **CI**, or **Host Repo Checkout** with `npm ci` — NOT inside runtime container):
   ```bash
   # Load staging env vars into a temporary subshell on the workspace/host
   set -a && source /etc/videorisk/staging.env && set +a
   npm run validate:env -- --mode=staging

   # Unset DATABASE_PATH=/app/data/videorisk.db so preflight uses an isolated os.tmpdir() SQLite DB
   env -u DATABASE_PATH npm run verify:stripe:e2e -- --preflight-only --json
   ```
   Confirm exit code `0` with zero `ERROR` issues.
3. **Prepare Durable Storage Mounts** (on **Cloud Host**):
   Verify `/var/lib/videorisk-staging/data` and `/var/lib/videorisk-staging/uploads` sit on durable POSIX disk storage owned by `1000:1000`.
4. **Build (or Pull CI-Verified) Container Image** (on **Docker Build Environment**):
   ```bash
   docker build -t videorisk:staging-$(git rev-parse --short HEAD) .
   ```
5. **Recreate Single-Replica Container** (on **Cloud Host**):
   ```bash
   # Drain and remove previous staging container if present (never remove volume mounts)
   docker stop -t 15 videorisk-staging || true
   docker rm videorisk-staging || true

   docker run -d \
     --name videorisk-staging \
     --restart unless-stopped \
     -p 127.0.0.1:3000:3000 \
     --env-file /etc/videorisk/staging.env \
     -v /var/lib/videorisk-staging/data:/app/data \
     -v /var/lib/videorisk-staging/uploads:/app/uploads \
     videorisk:staging-$(git rev-parse --short HEAD)
   ```
6. **Verify Reverse Proxy + TLS + Smoke Test Checklist** (Section 9).

---

## 9. Staging Deployment Smoke Test Checklist

Execute immediately after Staging container boot before declaring Staging verified:

- [ ] **Container & Volume Check**: Single container `videorisk-staging` running (`docker ps`), non-root UID (`docker exec videorisk-staging id -u` === `1000`).
- [ ] **Liveness Probe**: `curl -fsS https://staging.<domain>/api/health/liveness` returns `200` (`status: "ok"`).
- [ ] **Readiness Probe**: `curl -fsS https://staging.<domain>/api/health/readiness` returns `200` (`checks.database.status === "healthy"`, `checks.storage.status === "healthy"`, `checks.mediaSecurity.status === "healthy"`, `checks.billing.status === "healthy"`).
- [ ] **Static Frontend SPA & Security Headers**: `GET https://staging.<domain>/` returns `200` HTML, `Strict-Transport-Security` header present, zero `sk_test_`/`MEDIA_TOKEN_SECRET` strings in served bundle.
- [ ] **Fail-Closed Staging Guards**:
  - `GET /api/auth/accounts` returns `403`.
  - `POST /api/billing/webhook` without valid signature returns `400`.
  - `POST /api/auth/forgot-password` returns neutral `200` and does **not** return `devResetToken`.
- [ ] **Real Media Upload & Scan Pipeline**: Register a test user -> upload a real short MP4 -> verify queued scan reaches `COMPLETED` -> verify signed `/api/media/token` playback works and unauthenticated `/uploads/...` access fails (`401`/`403`).
- [ ] **Stripe Test Mode End-to-End** (`docs/STRIPE_TEST_MODE_RUNBOOK.md`): Complete real Staging Checkout (`4242...`) -> verify `checkout.session.completed`, `invoice.paid`, subscription status, portal redirect, and test refund reconciliation in SQLite.
- [ ] **Real SMTP Password Reset**: Trigger `/api/auth/forgot-password` with configured Staging SMTP -> confirm real inbox arrival with `https://staging.<domain>/?resetToken=...` link -> complete `/api/auth/reset-password`.
- [ ] **Graceful Restart Persistence Check**: Restart `videorisk-staging` (`docker restart -t 15 videorisk-staging`) -> confirm previously registered user, scan report, and credit balance remain intact in `/app/data/videorisk.db`.

---

## 10. Staging Backup, Rollback & Synchronized Restore Procedure

> **Synchronization Principle:** Never restore a SQLite database without its matching `/app/uploads` archive (or restore `/app/uploads` out of sync with `scans`/`uploads` rows). Every backup bundle and pre-rollback snapshot MUST capture **both** SQLite state and `/var/lib/videorisk-staging/uploads`, plus version metadata and checksums.
> **Host Tool Prerequisite:** Commands below run on the **Cloud Host** (not inside the `runner` container) and assume host `sqlite3`, `tar`, and `sha256sum`. If `sqlite3` CLI is unavailable on the host, install `sqlite3` or stop the container so WAL/SHM files can be archived consistently alongside `videorisk.db`.

### A. Paired Backup Procedure (Database + Uploads + Metadata + Verification)

Execute before any Staging upgrade, schema migration, or scheduled backup window:

```bash
# Run on Cloud Host
set -euo pipefail
TS=$(date -u +%Y%m%dT%H%M%SZ)
BACKUP_VERSION="staging_${TS}_$(docker inspect -f '{{.Config.Image}}' videorisk-staging 2>/dev/null | tr '/:' '_' || echo 'manual')"
BACKUP_DIR="/var/backups/videorisk-staging/${BACKUP_VERSION}"
DATA_HOST_DIR="/var/lib/videorisk-staging/data"
UPLOADS_HOST_DIR="/var/lib/videorisk-staging/uploads"

mkdir -p "${BACKUP_DIR}/db_raw_copy"
chmod 700 "${BACKUP_DIR}"

# 1. Consistent online SQLite backup (checkpoints WAL pages into a standalone consistent .db file)
sqlite3 "${DATA_HOST_DIR}/videorisk.db" ".backup '${BACKUP_DIR}/videorisk.db'"
chmod 600 "${BACKUP_DIR}/videorisk.db"

# 2. If container is stopped (quiesced) or WAL/SHM sidecars exist during cold backup, also preserve raw .db/.db-wal/.db-shm
#    Note: Only copy raw -wal/-shm when writer is stopped; .backup above is already standalone when online.
if ! docker ps -q -f "name=^videorisk-staging$" | grep -q .; then
  cp -a "${DATA_HOST_DIR}/videorisk.db"* "${BACKUP_DIR}/db_raw_copy/" 2>/dev/null || true
fi

# 3. Verify SQLite backup integrity, foreign keys, required 25 tables, and migration version >= 16
test "$(sqlite3 -readonly "${BACKUP_DIR}/videorisk.db" "PRAGMA integrity_check;")" = "ok"
FK_VIOLATIONS=$(sqlite3 -readonly "${BACKUP_DIR}/videorisk.db" "PRAGMA foreign_key_check;")
test -z "${FK_VIOLATIONS}"
SCHEMA_VERSION=$(sqlite3 -readonly "${BACKUP_DIR}/videorisk.db" "SELECT COALESCE(MAX(version), 0) FROM schema_migrations;")
test "${SCHEMA_VERSION}" -ge 16

# 4. Archive the ENTIRE uploads directory (videos, thumbnails, proxies/, frames/, ocr_frames/)
tar -czf "${BACKUP_DIR}/uploads.tar.gz" -C /var/lib/videorisk-staging uploads
chmod 600 "${BACKUP_DIR}/uploads.tar.gz"
gzip -t "${BACKUP_DIR}/uploads.tar.gz"

# 5. Record backup metadata & non-secret config references
cat > "${BACKUP_DIR}/manifest.json" <<EOF
{
  "backupVersion": "${BACKUP_VERSION}",
  "createdAtUtc": "${TS}",
  "environment": "staging",
  "containerImage": "$(docker inspect -f '{{.Config.Image}}' videorisk-staging 2>/dev/null || echo 'stopped_or_unknown')",
  "schemaMigrationVersion": ${SCHEMA_VERSION},
  "envFileReference": "/etc/videorisk/staging.env (stored separately; secrets omitted)",
  "databaseSource": "${DATA_HOST_DIR}/videorisk.db",
  "uploadsSource": "${UPLOADS_HOST_DIR}",
  "includesWalShmColdCopy": $(ls "${BACKUP_DIR}/db_raw_copy"/videorisk.db* >/dev/null 2>&1 && echo "true" || echo "false")
}
EOF
chmod 600 "${BACKUP_DIR}/manifest.json"

# 6. Generate SHA-256 integrity manifest
(cd "${BACKUP_DIR}" && sha256sum videorisk.db uploads.tar.gz manifest.json > SHA256SUMS && chmod 600 SHA256SUMS)
```

### B. Staging Rollback & Restore Procedure (Exact Recovery Sequence)

If a Staging release fails readiness, smoke tests, or introduces data/schema issues, execute strictly in this order on the **Cloud Host**:

1. **Quiesce Running Container** (stop all SQLite writes and upload mutations):
   ```bash
   docker stop -t 15 videorisk-staging
   ```
2. **Capture Full Pre-Rollback Safety Snapshot (SQLite `.db`/`.db-wal`/`.db-shm` + entire `uploads/` + manifest)**:
   ```bash
   TS=$(date -u +%Y%m%dT%H%M%SZ)
   SAFETY_DIR="/var/backups/videorisk-staging/pre_rollback_${TS}"
   mkdir -p "${SAFETY_DIR}/data"
   chmod 700 "${SAFETY_DIR}"
   cp -a /var/lib/videorisk-staging/data/videorisk.db* "${SAFETY_DIR}/data/" 2>/dev/null || true
   tar -czf "${SAFETY_DIR}/uploads.tar.gz" -C /var/lib/videorisk-staging uploads
   (cd "${SAFETY_DIR}" && find data uploads.tar.gz -type f | sort | xargs sha256sum > SHA256SUMS && chmod 600 SHA256SUMS)
   ```
3. **Choose Rollback Scope**:
   - **Code-only rollback (no schema or state corruption)**:
     Remove the failed container (`docker rm videorisk-staging`) and start the previous known-good image tag (`videorisk:staging-<previous-sha>`) against the existing persistent volumes (single replica), then skip to Step 6.
   - **Full state + uploads restore (paired DB + `uploads/` recovery)**:
     Proceed cleanly through Steps 4–6 using a verified `BACKUP_DIR` from Section 10A.
4. **Verify Target Backup Bundle Before Modifying Host Volumes**:
   ```bash
   # Set BACKUP_DIR=/var/backups/videorisk-staging/<chosen_backup_version>
   (cd "${BACKUP_DIR}" && sha256sum -c SHA256SUMS)
   test "$(sqlite3 -readonly "${BACKUP_DIR}/videorisk.db" "PRAGMA integrity_check;")" = "ok"
   test -z "$(sqlite3 -readonly "${BACKUP_DIR}/videorisk.db" "PRAGMA foreign_key_check;")"
   gzip -t "${BACKUP_DIR}/uploads.tar.gz"
   ```
5. **Restore Database + Uploads Atomically in Exact Order**:
   ```bash
   # a. Remove stale DB and WAL/SHM sidecars belonging ONLY to the replaced DB file
   rm -f /var/lib/videorisk-staging/data/videorisk.db \
         /var/lib/videorisk-staging/data/videorisk.db-wal \
         /var/lib/videorisk-staging/data/videorisk.db-shm

   # b. Restore verified SQLite snapshot
   cp -p "${BACKUP_DIR}/videorisk.db" /var/lib/videorisk-staging/data/videorisk.db
   chmod 600 /var/lib/videorisk-staging/data/videorisk.db

   # c. Restore matching uploads directory cleanly (replace corrupted uploads contents with archive)
   rm -rf /var/lib/videorisk-staging/uploads/*
   tar -xzf "${BACKUP_DIR}/uploads.tar.gz" -C /var/lib/videorisk-staging

   # d. Enforce UID/GID 1000:1000 ownership matching non-root container user
   chown -R 1000:1000 /var/lib/videorisk-staging/data /var/lib/videorisk-staging/uploads
   ```
6. **Start Target Container & Verify Consistency**:
   ```bash
   docker rm videorisk-staging || true
   docker run -d \
     --name videorisk-staging \
     --restart unless-stopped \
     -p 127.0.0.1:3000:3000 \
     --env-file /etc/videorisk/staging.env \
     -v /var/lib/videorisk-staging/data:/app/data \
     -v /var/lib/videorisk-staging/uploads:/app/uploads \
     videorisk:staging-<previous-sha>
   ```
   - Verify Section 9 Liveness (`200`) and Readiness (`200`, `checks.database.status === "healthy"`, `checks.storage.status === "healthy"`).
   - Verify user login, scan history, credit balance, and playback of restored media via `/api/media/token`.
   - If Stripe webhooks fired during downtime, replay missed events from Stripe Test Mode Dashboard after readiness returns `200`.
