# VideoRisk v2.0 — Staging Deployment Runbook

> **Baseline Reference:** Prepared from repository `Kunnapatara/videorisk-v2.0` (`main` @ `c1900b29d736f5966ad455c3b67592f9463f0a49`, CI Run #3 `47491301671`).
> **Deployment Boundary Notice:** Preparing this runbook, `.env.example`, and local builds does NOT deploy VideoRisk to Staging. Never report Staging as deployed or verified until the application is actually running on the target Staging host and passes every smoke test below.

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

## 6. Step-by-Step Staging Deployment Procedure

1. **Provision Host Environment File** (never inside repo):
   Create `/etc/videorisk/staging.env` (`chmod 600`) populated with Section 5A + 5B variables and real Staging Test Mode credentials.
2. **Validate Staging Configuration Fail-Closed**:
   ```bash
   set -a && source /etc/videorisk/staging.env && set +a
   npm run validate:env -- --mode=staging
   npm run verify:stripe:e2e -- --preflight-only
   ```
   Confirm exit code `0` with zero `ERROR` issues.
3. **Prepare Durable Storage Mounts**:
   Verify `/var/lib/videorisk-staging/data` and `/var/lib/videorisk-staging/uploads` sit on durable POSIX disk storage owned by `1000:1000`.
4. **Build (or Pull CI-Verified) Container Image**:
   ```bash
   docker build -t videorisk:staging-$(git rev-parse --short HEAD) .
   ```
5. **Recreate Single-Replica Container**:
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
6. **Verify Reverse Proxy + TLS + Smoke Test Checklist** (Section 7).

---

## 7. Staging Deployment Smoke Test Checklist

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

## 8. Staging Rollback Procedure

If a Staging release fails readiness, smoke tests, or introduces a regression:

1. **Quiesce New Container**:
   ```bash
   docker stop -t 15 videorisk-staging
   ```
2. **Capture Pre-Rollback Safety Snapshot** (preserve `/app/data` and `/app/uploads` before touching anything):
   ```bash
   TS=$(date -u +%Y%m%dT%H%M%SZ)
   mkdir -p "/var/backups/videorisk-staging/pre_rollback_${TS}"
   cp -a /var/lib/videorisk-staging/data/videorisk.db* "/var/backups/videorisk-staging/pre_rollback_${TS}/" || true
   ```
3. **Determine Path**:
   - **Code-only rollback (no incompatible DB state)**: Remove failed container (`docker rm videorisk-staging`) and start previous known-good image tag (`videorisk:staging-<previous-sha>`) against the existing volumes (`--replicas 1`).
   - **State + uploads rollback (if schema/data corruption occurred)**: Restore the pre-deploy paired SQLite snapshot (`.db` verified with `PRAGMA integrity_check` === `ok`, removing stale `.db-wal`/`.db-shm` sidecars only from the replaced DB) and extract matching `uploads.tar.gz` (`chown -R 1000:1000`), per `docs/DEPLOYMENT_AND_HOSTING.md` Section 6B.
4. **Verify Recovery**: Run Section 7 Liveness, Readiness (`200`), and login/history checks. If Stripe webhooks fired during downtime, replay missed events from Stripe Test Mode Dashboard after readiness is restored.
