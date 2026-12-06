# VideoRisk v2.0 — Final Staging Launch Handoff

> **Verified Repository Baseline:** `https://github.com/Kunnapatara/videorisk-v2.0` · Branch `main` · SHA `154fb3f181b91c323c907f95f4bec16f87183297` (`fix: improve graceful shutdown and transaction safety`)
>
> **CI Baseline:** GitHub Actions Run #14 (`47653606587`) — **SUCCESS** (`Lint, Test & Build`: **SUCCESS**, `Docker Build & Runtime Verification`: **SUCCESS**)
>
> **Commercial Launch Gate:** **VideoRisk v2.0 is NOT ready to accept paying customers** until (1) all 17 Real Staging Acceptance Tests below pass with captured evidence on the deployed Staging host and (2) a separate Production cutover (`DEPLOYMENT_ENV=production`, `PAYMENT_MODE=live`, `sk_live_...`, live `STRIPE_WEBHOOK_SECRET`, live `STRIPE_PRICE_*` IDs, finalized SMTP, and legal sign-off replacing all UI placeholders) is completed and verified.

---

## Status Classification (CI vs. External Launch Prerequisites)

| Classification | Scope | Current Status |
| :--- | :--- | :--- |
| **Already verified in CI** | TypeScript lint (`npm run lint`), client/server production build (`dist/`, `dist-server/server.mjs`), automated test suites (`tests/runAllTests.ts` + billing/security/shutdown/backup/preflight tests), offline env/Stripe preflights (`--mode=offline`, `--preflight-only`), and CI Docker container build + `0750` `1000:1000` volume smoke check at `154fb3f181b91c323c907f95f4bec16f87183297`. | **VERIFIED IN CI** (Run #14) |
| **Requires actual Staging deployment** | DigitalOcean `sgp1` Droplet + attached `ext4` Block Volumes, Mount Guard & systemd lifecycle, Nginx/Caddy TLS proxy, container boot on real host volumes, live pipeline scan persistence across restarts, and host backup/restore drill (`BR-01`–`BR-06`). | **NOT VERIFIED** |
| **Requires real external credentials** | Non-placeholder `MEDIA_TOKEN_SECRET`, Stripe Test Mode (`sk_test_...`, `whsec_...`, 4x `price_...`), real SMTP account (`SMTP_*`), DigitalOcean Spaces backup bucket + S3 keys, and offline client-side backup encryption key (`age`/`gpg`). | **NOT VERIFIED** |
| **Requires operator-provided business information** | Legal operator entity name, registered business address, privacy & support contact email(s), governing jurisdiction, legal effective date (in UI views), and owner sign-off on automated retention cleanup defaults. | **UNRESOLVED** |

### Existing Authoritative Runbooks (Linked, Not Duplicated)
- **DigitalOcean Host & Storage Provisioning:** [`docs/DIGITALOCEAN_STAGING_PROVISIONING_PREPARATION.md`](./DIGITALOCEAN_STAGING_PROVISIONING_PREPARATION.md)
- **Docker Container, Proxy & Smoke Deployment:** [`docs/STAGING_DEPLOYMENT_RUNBOOK.md`](./STAGING_DEPLOYMENT_RUNBOOK.md)
- **Staging Sign-Off Gates:** [`docs/STAGING_READINESS_CHECKLIST.md`](./STAGING_READINESS_CHECKLIST.md)
- **Stripe Test Mode Execution & Harness:** [`docs/STRIPE_TEST_MODE_RUNBOOK.md`](./docs/STRIPE_TEST_MODE_RUNBOOK.md)
- **External Stripe & SMTP Test Cases (`ST-*`, `SL-*`, `EM-*`, `FR-*`):** [`docs/EXTERNAL_INTEGRATION_TEST_PLAN.md`](./docs/EXTERNAL_INTEGRATION_TEST_PLAN.md)
- **Coordinated Backup & Atomic Restore (`BR-01`–`BR-06`):** [`docs/BACKUP_RESTORE_TEST_PLAN.md`](./BACKUP_RESTORE_TEST_PLAN.md)

---

## A. Hosting and Deployment

### 1. Exact Runtime & Container Requirements (Verified from `Dockerfile`, `server.ts`, `src/server/routes/api.ts`, `scripts/staging-preflight.ts`)
- **Runtime Image:** Two-stage `node:22-bookworm-slim` build (`Dockerfile`). Runs compiled `dist/` SPA + `dist-server/server.mjs` via `CMD ["node", "dist-server/server.mjs"]` as non-root `USER node` (UID `1000`, GID `1000`).
- **System Binaries Packaged in Container:** `ffmpeg`, `ffprobe`, `tesseract-ocr`, `tesseract-ocr-eng`, `tesseract-ocr-tha`, `fontconfig`, `fonts-dejavu-core`, `fonts-thai-tlwg`, `ca-certificates`.
- **Single-Replica Constraint (Mandatory):** Must run as **`replicas: 1`** with a **Recreate** (`stop-old-then-start-new`) strategy and **`--stop-timeout 15`** (`>= 15s` grace period). SQLite WAL locks, `JobOrchestrator` active-job draining (`server.ts`: `10s` shutdown timeout, `8s` job drain), and local Multer `/app/uploads` paths do **not** support concurrent writers or NFS/SMB network mounts.
- **Exact Ports, Storage Paths, Upload Limits & Health Endpoints:**

| Contract Item | Exact Repository Value | Source |
| :--- | :--- | :--- |
| **Application Listen Port** | `PORT=3000` (`0.0.0.0:3000` inside container; bind host Docker to **`127.0.0.1:3000:3000`** behind TLS proxy) | `Dockerfile`, `server.ts` |
| **Persistent Database Path** | Container path `/app/data` (`DATABASE_PATH=/app/data/videorisk.db`, WAL sidecars `-wal`/`-shm`); host dir must be `UID:GID 1000:1000`, mode `0750` or `0700`, non-symlink | `.env.example`, `scripts/staging-preflight.ts` |
| **Persistent Uploads Path** | Container path `/app/uploads` (`path.resolve(process.cwd(), 'uploads')`); stores raw videos, thumbnails, `proxies/`, `frames/`, `ocr_frames/`; host dir must be `UID:GID 1000:1000`, mode `0750` or `0700` | `Dockerfile`, `src/server/routes/api.ts`, `scripts/staging-preflight.ts` |
| **Video Upload Limit & Quotas** | Max `500 MB` (`500 * 1024 * 1024` bytes); `.mp4`, `.mov`, `.webm`, `.mkv`, `.avi`; default quotas: `10`/10m per user, `20`/10m per IP | `src/server/routes/api.ts` |
| **Thumbnail Upload Limit** | Max `10 MB` (`10 * 1024 * 1024` bytes); `.jpg`, `.jpeg`, `.png`, `.webp` | `src/server/routes/api.ts` |
| **Reverse Proxy Body & Timeouts** | Body cap `>= 520m` / `520MB`; read/send timeout `>= 300s`; forward `Host`, `X-Real-IP`, `X-Forwarded-For`, `X-Forwarded-Proto: https`; pass `/api/billing/webhook` raw JSON unbuffered (`req.rawBody`) | `server.ts`, `docs/STAGING_DEPLOYMENT_RUNBOOK.md` |
| **Liveness Probe** | `GET /api/health/liveness` (`200`, `{ status: "ok", uptimeSeconds, timestamp }`; also used by `Dockerfile` `HEALTHCHECK` every `30s`) and `GET /api/health` (`200`) | `Dockerfile`, `src/server/routes/api.ts` |
| **Readiness Probe** | `GET /api/health/readiness` (`200` ready / `503` not ready); checks file-backed SQLite (`database`), live `/app/uploads` write+unlink (`storage`), `MEDIA_TOKEN_SECRET` (`mediaSecurity`), `billing`, and optional `whisperStt` | `src/server/routes/api.ts` |

### 2. Minimum Hosting Resources & Billable vs. Account/Configuration Split
Aligned with [`docs/DIGITALOCEAN_STAGING_PROVISIONING_PREPARATION.md`](./DIGITALOCEAN_STAGING_PROVISIONING_PREPARATION.md):

| Step Category | Actions | Cost / Resource Impact |
| :--- | :--- | :--- |
| **Billable Cloud Resources** | 1. Provision Ubuntu 24.04 LTS x64 Droplet in `sgp1` (`s-2vcpu-4gb-amd`, fallback `s-2vcpu-4gb-intel` or `s-2vcpu-4gb`).<br>2. Attach 2x `ext4` Block Volumes: `10 GiB` Data + `60 GiB` Uploads (disable DO Automated Droplet Backups checkbox because it excludes Block Volumes).<br>3. Create 1x DigitalOcean Spaces bucket in `sgp1` for encrypted off-host backup bundles.<br>4. Capture quiesced DO Volume Snapshots when staging data exists.<br>5. *(If needed)* Register a domain name. | **Creates ongoing cloud charges** (~$41.80/mo base estimate pre-tax / ~7% Thai VAT if applicable; unassigned Reserved IP incurs $5/mo if left detached). |
| **Account & Config-Only Steps** | 1. Assign Reserved IPv4 to the active Droplet ($0 while attached) & configure DNS `A` record (`staging.<domain>`).<br>2. Apply DO Cloud Firewall (`22/tcp` Admin CIDR only, `80/tcp`, `443/tcp`; drop `3000/tcp`) + host `ufw`.<br>3. Configure `/etc/fstab` UUID mounts, `/usr/local/sbin/videorisk-mount-guard.sh`, and `systemd` unit `videorisk-staging.service`.<br>4. Configure Nginx + Certbot or Caddy TLS.<br>5. Install host tools (`docker-ce`, `sqlite3`, `tar`, `gzip`, `sha256sum`, `jq`, `age`/`gpg`, Node `>= 22`).<br>6. Create `/etc/videorisk/staging.env` (`chmod 0600`) and host repo checkout (`/opt/videorisk-src`). | **No new infrastructure charges** (configuration only; Stripe Test Mode and Let's Encrypt TLS are free). |

> **Important Host Tooling Boundary:** The slim `Dockerfile` `runner` stage omits `tsx`, `typescript`, `scripts/`, `sqlite3`, and `jq`. Run `validate:env`, `preflight:staging`, and `verify:stripe:e2e` on the **host repo checkout** (`/opt/videorisk-src` with `npm ci`), never inside `docker exec videorisk-staging`.

### 3. Repository-Supported Deployment Commands (Run on Cloud Host)
Full systemd, Mount Guard, and Nginx/Caddy templates live in [`docs/DIGITALOCEAN_STAGING_PROVISIONING_PREPARATION.md`](./DIGITALOCEAN_STAGING_PROVISIONING_PREPARATION.md) (Sections **B**, **C**, **D**).

```bash
# 1. On Cloud Host checkout (/opt/videorisk-src at SHA 154fb3f181b91c323c907f95f4bec16f87183297)
set -a && source /etc/videorisk/staging.env && set +a
npm run validate:env -- --mode=staging --strict-origin
npm run preflight:staging -- \
  --mode=staging-env \
  --data-dir=/var/lib/videorisk-staging/data \
  --uploads-dir=/var/lib/videorisk-staging/uploads \
  --expected-uid=1000 \
  --expected-gid=1000
env -u DATABASE_PATH npm run verify:stripe:e2e -- --preflight-only --json

# 2. Build pinned Staging image from verified SHA
docker build -t videorisk:staging-154fb3f .
docker tag videorisk:staging-154fb3f videorisk:staging-CURRENT

# 3. Start single-replica container via systemd (runs Mount Guard first) or Recreate docker run
sudo systemctl enable --now videorisk-staging.service
# Direct Recreate fallback (only after verifying both block mounts & permissions):
# docker stop -t 15 videorisk-staging || true && docker rm videorisk-staging || true
# docker run -d --name videorisk-staging --restart unless-stopped --stop-timeout 15 \
#   -p 127.0.0.1:3000:3000 --env-file /etc/videorisk/staging.env \
#   -v /var/lib/videorisk-staging/data:/app/data \
#   -v /var/lib/videorisk-staging/uploads:/app/uploads videorisk:staging-154fb3f
```

---

## B. Environment Variable Handoff

### Startup vs. Feature-Specific Requirements
1. **Required for Staging Startup & Preflight Gate (`REQUIRED_STAGING_ENV_VARS`):** `NODE_ENV`, `DEPLOYMENT_ENV`, `PORT`, `APP_BASE_URL`, `TRUST_PROXY`, `MEDIA_TOKEN_SECRET`, `PAYMENT_PROVIDER`, `PAYMENT_MODE`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `DATABASE_PATH`. Omitting or misconfiguring these causes `npm run preflight:staging -- --mode=staging-env` / `validate:env -- --mode=staging` to fail (`exit 1`) or `server.ts` / `/api/health/readiness` to fail closed.
2. **Feature-Specific (Not Required for Server Boot):**
   - **Stripe Price IDs (`STRIPE_PRICE_*`):** `validate:env -- --mode=staging` logs a `WARNING` (error only in Production) if omitted, and `POST /api/billing/checkout` falls back to inline `price_data`. However, **`customer.subscription.created` and `customer.subscription.updated` webhooks reject unmapped Price IDs (`rejected_unmapped_price`) unless all 4 Test Mode `STRIPE_PRICE_*` vars are set**.
   - **SMTP (`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` / `EMAIL_FROM`):** **NOT required for server startup.** `validate:env -- --mode=staging` emits a `WARNING` if completely absent (and `ERROR` only if half-configured, e.g., `SMTP_USER` without `SMTP_PASS`). In Staging (`DEPLOYMENT_ENV=staging`), `POST /api/auth/forgot-password` returns a neutral HTTP `200` and **always suppresses `devResetToken`**, so password reset emails simply fail silently (`EmailService` `{ configured: false, sent: false }`) until valid `SMTP_*` credentials are configured and live-tested.
   - **Admin/Owner IDs & Retention Cleanup (`OWNER_USER_ID`, `ADMIN_USER_IDS`, `RETENTION_*`):** Optional; admin endpoints (`/api/operational/metrics`, `/api/analytics/*`) fail closed `403` when unset, and retention cleanup defaults to `RETENTION_CLEANUP_ENABLED=false`.

### Complete Staging Environment Variable Table

| Variable name | Purpose | Required or optional | Staging value format | Where the operator obtains the value | Contains secret? | Verification command |
| :--- | :--- | :--- | :--- | :--- | :---: | :--- |
| `NODE_ENV` | Enables built `dist/` SPA, strict CSP, and production server hardening | **Required** (Startup) | `production` | Fixed literal for Staging & Production | No | `npm run validate:env -- --mode=staging` / `preflight:staging -- --mode=staging-env ...` |
| `DEPLOYMENT_ENV` | Separates Staging hardening + Test Mode billing from Production live payments | **Required** (Startup) | `staging` | Fixed literal (never set platform `*_ENV=production` vars) | No | `npm run validate:env -- --mode=staging` / `GET /api/health/readiness` |
| `APP_BASE_URL` | Canonical HTTPS origin for Stripe Checkout/Portal redirects & password reset links | **Required** (Startup) | `https://staging.<domain>` (non-localhost HTTPS) | Operator DNS subdomain + TLS setup (`ALLOWED_ORIGINS` optional comma-list) | No | `npm run validate:env -- --mode=staging --strict-origin` |
| `PORT` | HTTP listen port inside container | **Required** (Startup) | `3000` | Fixed container port contract (`Dockerfile`) | No | `preflight:staging -- --mode=staging-env ...` / `GET /api/health/liveness` |
| `TRUST_PROXY` | Configures Express proxy hop/IP trust for `req.ip` rate limiting & `HSTS` | **Required** (Startup in Staging) | `1` or `loopback` (or trusted CIDR; `false`/unset rejected) | Host proxy topology (`1` behind single Nginx/Caddy hop) | No | `npm run validate:env -- --mode=staging` / `preflight:staging -- --mode=staging-env ...` |
| `MEDIA_TOKEN_SECRET` | HMAC-SHA256 signing key for scoped `/uploads/*?media_token=...` playback URLs | **Required** (Startup) | `>= 32` chars random hex (e.g. `openssl rand -hex 32`), distinct from Prod | Generated locally by operator on host (`openssl rand -hex 32`) | **Yes** | `npm run validate:env -- --mode=staging` / `GET /api/health/readiness` (`mediaSecurity`) |
| `DATABASE_PATH` | Authoritative file-backed SQLite WAL path inside container | **Required** (Startup) | `/app/data/videorisk.db` | Mounted Data Block Volume path inside container | No | `preflight:staging -- --mode=staging-env --data-dir=... --uploads-dir=...` |
| `PAYMENT_PROVIDER` | Selects active billing provider | **Required** (Startup) | `stripe` | Fixed literal (`stripe` only supported) | No | `npm run validate:env -- --mode=staging` |
| `PAYMENT_MODE` | Enforces test keys in Staging (`live`/`simulation` rejected) | **Required** (Startup) | `test` | Fixed literal for Staging | No | `npm run validate:env -- --mode=staging` / `preflight:staging` |
| `STRIPE_SECRET_KEY` | Stripe API secret key (Staging strictly forbids `sk_live_`/`rk_live_`) | **Required** (Startup/Billing) | `sk_test_...` (or `rk_test_...`) | Stripe Dashboard -> **Test Mode** -> Developers -> API keys | **Yes** | `npm run validate:env -- --mode=staging` / `verify:stripe:e2e -- --preflight-only` |
| `STRIPE_WEBHOOK_SECRET` | Cryptographic signing secret for `POST /api/billing/webhook` | **Required** (Startup/Billing) | `whsec_...` (`>= 16` base62 chars after prefix) | Stripe Dashboard Test Mode Webhooks (or `stripe listen` in dev) | **Yes** | `npm run validate:env -- --mode=staging` / `GET /api/health/readiness` |
| `STRIPE_PRICE_CREATOR` | Maps recurring Creator plan ($9/mo, 30 credits) webhooks | Optional for boot; **Recommended** for Staging subs | `price_...` (Test Mode recurring $9 USD/mo) | Stripe Dashboard -> Test Mode -> Product catalog | No | `npm run validate:env -- --mode=staging` |
| `STRIPE_PRICE_PRO` | Maps recurring Pro plan ($19/mo, 75 credits) webhooks | Optional for boot; **Recommended** for Staging subs | `price_...` (Test Mode recurring $19 USD/mo) | Stripe Dashboard -> Test Mode -> Product catalog | No | `npm run validate:env -- --mode=staging` |
| `STRIPE_PRICE_AGENCY` | Maps recurring Agency plan ($99/mo, 600 credits) webhooks | Optional for boot; **Recommended** for Staging subs | `price_...` (Test Mode recurring $99 USD/mo) | Stripe Dashboard -> Test Mode -> Product catalog | No | `npm run validate:env -- --mode=staging` |
| `STRIPE_PRICE_AUDIT_ONCE` | Maps one-time Audit plan ($29 once, 60 credits) | Optional for boot; **Recommended** for Staging | `price_...` (Test Mode one-time $29 USD) | Stripe Dashboard -> Test Mode -> Product catalog | No | `npm run validate:env -- --mode=staging` |
| `SMTP_HOST` | Outbound SMTP relay hostname for password reset email | Optional for boot; **Required for Password Reset** | Hostname (e.g. `smtp.<provider>.com`) | Staging transactional email provider (SES/Postmark/SendGrid/Mailgun) | No | `npm run validate:env -- --mode=staging` (checks syntax; live send required) |
| `SMTP_PORT` | Outbound SMTP TCP port | Optional for boot; **Required with `SMTP_HOST`** | `587` (STARTTLS) or `465` (SMTPS) | Staging SMTP provider connection settings | No | `npm run validate:env -- --mode=staging` |
| `SMTP_SECURE` | Direct TLS (`true` on 465) vs STARTTLS (`false` on 587) | Optional for boot; **Required with `SMTP_HOST`** | `false` (for 587) or `true` (for 465) | Staging SMTP provider TLS specification | No | `npm run validate:env -- --mode=staging` |
| `SMTP_USER` | SMTP authentication username (must pair with `SMTP_PASS`) | Optional for boot; **Required for Auth SMTP** | Provider SMTP username / API user | Staging SMTP provider credentials | **Yes** | `npm run validate:env -- --mode=staging` |
| `SMTP_PASS` | SMTP authentication password / token | Optional for boot; **Required for Auth SMTP** | Provider SMTP password / API token | Staging SMTP provider credentials | **Yes** | `npm run validate:env -- --mode=staging` |
| `SMTP_FROM` *(fallback: `EMAIL_FROM`)* | Verified `From:` header (`emailService.ts` checks `SMTP_FROM \|\| EMAIL_FROM`) | Optional for boot; **Required with `SMTP_HOST`** | `VideoRisk Staging <no-reply@<domain>>` | Verified SPF/DKIM sender address in SMTP provider | No | `npm run validate:env -- --mode=staging` + real inbox test |
| `OWNER_USER_ID` | Internal `usr_...` ID granted credit-free owner testing & admin access | Optional | `usr_...` (never an email address) | Register Staging owner user, inspect `users.id` in SQLite | No | `npm run validate:env -- --mode=staging` |
| `ADMIN_USER_IDS` | Comma-separated internal `usr_...` IDs for `/api/operational/metrics` & `/api/analytics/*` | Optional | `usr_...,usr_...` (never emails) | Inspect `users.id` in SQLite for authorized admins | No | `npm run validate:env -- --mode=staging` |
| `RETENTION_CLEANUP_ENABLED` | Enables scheduled expired-media/temp-artifact purge loop | Optional (default `false`) | `false` or `true` (requires owner approval) | Business owner policy decision | No | Inspect container boot logs / Retention config |
| `MEDIA_RETENTION_HOURS` | Retention window before raw videos/proxies/thumbnails purge | Optional (default `168` = 7d) | Positive integer (e.g. `168`) | Business owner policy decision (if cleanup enabled) | No | `parseStrictPositiveInt` via `resolveRetentionConfiguration` |
| `TEMP_ARTIFACT_RETENTION_HOURS` | Retention window before orphaned `frames/*` & `.tmp` purge | Optional (default `24`) | Positive integer (e.g. `24`) | Business owner policy decision (if cleanup enabled) | No | `parseStrictPositiveInt` via `resolveRetentionConfiguration` |
| `RETENTION_CLEANUP_INTERVAL_MS` | Interval between automated retention sweeps | Optional (default `3600000` = 1h) | Positive integer ms (e.g. `3600000`) | Operational tuning | No | Inspect `RetentionService` behavior |

---

## C. Stripe Test Mode

Canonical runbook & test cases: [`docs/STRIPE_TEST_MODE_RUNBOOK.md`](./STRIPE_TEST_MODE_RUNBOOK.md) and [`docs/EXTERNAL_INTEGRATION_TEST_PLAN.md`](./EXTERNAL_INTEGRATION_TEST_PLAN.md).

### 1. Stripe Test Mode Configuration Steps (Operator)
1. **Create Test Mode Products & Prices** matching `INTENDED_PLANS` (`scripts/validate-env.ts` L56–62 & `src/server/services/billingService.ts` L584–597):
   - **Creator:** `$9.00 USD / month` -> `30` credits -> copy `price_...` to `STRIPE_PRICE_CREATOR`
   - **Pro:** `$19.00 USD / month` -> `75` credits -> copy `price_...` to `STRIPE_PRICE_PRO`
   - **Agency:** `$99.00 USD / month` -> `600` credits -> copy `price_...` to `STRIPE_PRICE_AGENCY`
   - **One-time Audit (`audit_once`):** `$29.00 USD one-time` -> `60` credits -> copy `price_...` to `STRIPE_PRICE_AUDIT_ONCE`
   *(Free plan `$0` / `10` starter credits requires no Stripe Price.)*
2. **Copy Test Mode API Key:** Set `STRIPE_SECRET_KEY=sk_test_...` (never `sk_live_...`), `PAYMENT_PROVIDER=stripe`, and `PAYMENT_MODE=test` in `/etc/videorisk/staging.env`.
3. **Configure Staging Webhook Endpoint:** In Stripe Dashboard (**Test Mode -> Developers -> Webhooks -> Add endpoint**), set URL to `https://staging.<domain>/api/billing/webhook`, copy the signing secret into `STRIPE_WEBHOOK_SECRET=whsec_...`, and subscribe to the exact 12 events handled by `BillingService.processVerifiedEvent()` (`src/server/services/billingService.ts` L2159–3038):
   - `checkout.session.completed`
   - `invoice.paid`
   - `invoice.payment_failed`
   - `invoice.payment_action_required`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `charge.refunded`
   - `charge.refund.updated`
   - `refund.created`
   - `refund.updated`
   - `refund.failed`
4. **Enable Stripe Customer Portal (Test Mode):** Configure & save Customer Portal settings in Stripe Dashboard Test Mode (allowing cancellations/plan management) so `POST /api/billing/create-portal-session` returns a valid `billing.stripe.com` URL.

### 2. Verification & Synthetic vs. Real Separation
- **Synthetic Testing (`SYNTHETIC TEST PASS` Only):** `npm run verify:stripe:e2e -- --mode=synthetic-api` exercises Stripe Test APIs with locally crafted HMAC headers (`stripe.webhooks.generateTestHeaderString()`). It verifies internal route/ledger wiring **and explicitly reports `realStripeWebhookDeliveryVerified=false`**.
- **Real Staging Verification (`REAL STRIPE DELIVERY VERIFIED`):** Complete a real browser Checkout with test card `4242 4242 4242 4242` (`pro` and `audit_once`), verify genuine Stripe-delivered `evt_...` -> HTTP `200` on `/api/billing/webhook`, confirm `GET /api/billing/session-status?sessionId=cs_test_...` (`livemode: false`), test Portal cancellation (`cancel_at_period_end` + `customer.subscription.deleted`), test `invoice.paid` renewal + replay idempotency, test 50% partial + 100% cumulative refund reconciliation (`stripe_refunds`, `credit_transactions`), and verify SQLite correlation on a read-only copy:
  ```bash
  env -u DATABASE_PATH STRIPE_SECRET_KEY=sk_test_... STRIPE_WEBHOOK_SECRET=whsec_... \
    npm run verify:stripe:e2e -- --mode=real-checkout --session-id=<cs_test_...> --db-path=/tmp/staging_verify_copy.db
  ```

---

## D. Email Verification

Aligned with `src/server/services/emailService.ts`, `src/server/routes/api.ts` (L2008–2132), and [`docs/EXTERNAL_INTEGRATION_TEST_PLAN.md`](./EXTERNAL_INTEGRATION_TEST_PLAN.md) (`EM-01`–`EM-03`):

1. **Provision Real Staging SMTP Account:** Configure an authenticated transactional SMTP relay (e.g., Postmark, Amazon SES, SendGrid, Mailgun) with SPF/DKIM aligned to the sender domain.
2. **Set Environment Variables in `/etc/videorisk/staging.env`:** Set `SMTP_HOST`, `SMTP_PORT` (`587` with `SMTP_SECURE=false`, or `465` with `SMTP_SECURE=true`), `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` (or `EMAIL_FROM`), and confirm `APP_BASE_URL=https://staging.<domain>`. Restart `videorisk-staging`.
3. **Trigger Real Reset & Inspect Inbox:** Request `POST /api/auth/forgot-password` for an existing registered Staging test mailbox and for an unregistered address. Confirm:
   - Both return identical neutral HTTP `200` JSON **without `devResetToken`** (`api.ts` L2039).
   - Repeating `>5` times in `15` minutes triggers `429`.
   - Real email arrives in the test inbox (not quarantined), and its link strictly equals `https://staging.<domain>/?resetToken=<raw_token>` (`APP_BASE_URL`, never `http://` or `localhost`).
   - SQLite `password_resets` stores only SHA-256 `token_hash` (never plaintext token).
4. **Verify Single-Use Consumption & Session Revocation:** With two active login sessions (`S1`, `S2`), submit `POST /api/auth/reset-password` with `{ token, newPassword }`:
   - Returns `200`; re-submitting the same token fails `400`.
   - Prior sessions `S1` and `S2` return `401` on `GET /api/auth/me`.
   - Old password fails `401`; new password succeeds `200`.
5. **Strict Rule:** Never mark Email Verification complete until an operator confirms real inbox delivery from Staging.

---

## E. Legal and Customer Support Information

Both UI views contain explicit unresolved placeholders that **MUST** be supplied by the business/legal operator before commercial launch (`STAGING_READINESS_CHECKLIST.md` Gate **G7**):

| Unresolved Placeholder Found in Code | File & Line(s) | Operator Input Required |
| :--- | :--- | :--- |
| `[PENDING LEGAL REVIEW — PLACEHOLDER]` *(Effective Date)* | `src/components/PrivacyPolicyView.tsx` (L42), `src/components/TermsOfServiceView.tsx` (L42) | Approved commercial Effective Date |
| `[OPERATOR LEGAL ENTITY NAME — PENDING LEGAL REVIEW]` | `src/components/PrivacyPolicyView.tsx` (L143), `src/components/TermsOfServiceView.tsx` (L59) | Registered legal company / operator name |
| `[REGISTERED BUSINESS ADDRESS — PENDING]` | `src/components/PrivacyPolicyView.tsx` (L147), `src/components/TermsOfServiceView.tsx` (L62) | Legal registered business address |
| `[PRIVACY & SUPPORT CONTACT EMAIL — PENDING CONFIGURATION]` | `src/components/PrivacyPolicyView.tsx` (L153) | Dedicated privacy / DSAR contact email |
| `[GOVERNING JURISDICTION — PENDING LEGAL REVIEW]` | `src/components/TermsOfServiceView.tsx` (L138) | Applicable governing law jurisdiction |
| `[SUPPORT & LEGAL CONTACT EMAIL — PENDING CONFIGURATION]` | `src/components/TermsOfServiceView.tsx` (L151) | Customer support & legal notice email |
| `approvalStatus: 'CONFIGURABLE_DEFAULT_REQUIRES_OWNER_APPROVAL'` | `src/server/config/environment.ts` (L969–990), `PrivacyPolicyView.tsx` (L97–105) | Owner approval of final `MEDIA_RETENTION_HOURS` (`168h` default) & `TEMP_ARTIFACT_RETENTION_HOURS` (`24h` default) and `RETENTION_CLEANUP_ENABLED` toggle |

> Legal copy placeholders in the Staging build are expected for Staging review only; **Production launch is blocked** until legal counsel / the business owner supplies finalized values and they are committed to those two components.

---

## F. Real Staging Acceptance Tests (17 Ordered Tests)

Execute strictly in order against the deployed `https://staging.<domain>` host. Record real artifacts (`HTTP` status, timestamps, Stripe IDs, redacted logs, SQLite verification output). Do **not** mark any row `PASS` / `VERIFIED` based on CI or synthetic tests.

| # | Acceptance Test | Execution Steps | Expected Result | Required Evidence | Current Status |
| :---: | :--- | :--- | :--- | :--- | :---: |
| **1** | **Public HTTPS Access** | Request `http://staging.<domain>`, `https://staging.<domain>/`, `/api/health/liveness`, `/api/health/readiness`, and `http://<RESERVED_IP>:3000`. | HTTP `301` -> HTTPS; valid Let's Encrypt cert; `Strict-Transport-Security` header present; `readiness` `200` (`database`, `storage`, `mediaSecurity`, `billing` healthy); port `3000` dropped publicly. | `curl -I` headers, `readiness` JSON, external port-3000 timeout/refused proof | **NOT VERIFIED** |
| **2** | **Registration & Login** | Register new test user (`POST /api/auth/register`), log out/in (`POST /api/auth/login`), check `/api/auth/me`, trigger `>5` bad logins on same email, probe `GET /api/auth/accounts`. | Register `201` grants `10` free credits; login `200`; bad login limit returns `429`; `/api/auth/accounts` returns `403`. | Redacted auth HTTP status & response excerpts | **NOT VERIFIED** |
| **3** | **Password Reset** | Execute Section **D** Steps 3–4 (`POST /api/auth/forgot-password` -> real inbox -> `POST /api/auth/reset-password`). | Neutral `200` with no `devResetToken`; inbox email contains `https://staging.<domain>/?resetToken=...`; replay returns `400`; prior sessions return `401`. | Redacted email headers (`Message-ID`, SPF/DKIM), HTTP `400`/`401`/`200` logs | **NOT VERIFIED** |
| **4** | **Upload Real MP4** | Authenticated, upload real `.mp4` via `POST /api/uploads` (and optional `.jpg`/`.png` via `POST /api/uploads/thumbnail`); also test unauthenticated upload & large-file proxy limit (`<= 500 MB`). | Authenticated upload returns `200` with `ffprobe` metadata & credit estimates; unauthenticated returns `401`; files written to `/var/lib/videorisk-staging/uploads`. | Upload response JSON + `ls -la /var/lib/videorisk-staging/uploads` | **NOT VERIFIED** |
| **5** | **Standard Scan** | Submit `POST /api/scans` with `scanMode: "standard"` for the uploaded MP4 and poll `GET /api/scans/:id`. | Required credits = `1 * ceil(duration/60)` (min `1`); job progresses cleanly through pipeline to `COMPLETED`. | Scan job ID + final `COMPLETED` status JSON | **NOT VERIFIED** |
| **6** | **Deep Scan** | Submit `POST /api/scans` with `scanMode: "deep"` (and thumbnail if provided) and poll to completion. | Required credits = `2 * ceil(duration/60)` (min `2`); deep visual/OCR/audio stages execute and reach `COMPLETED`. | Scan job ID + `COMPLETED` status JSON showing deep credit debit | **NOT VERIFIED** |
| **7** | **Review Risk Report & Evidence** | Fetch `GET /api/scans/:id/report`, `GET /api/scans/:id/evidence`, request `POST /api/media/token`, and stream `/uploads/...?media_token=...`. | Report & evidence JSON load `200`; signed media URL streams `200`/`206` (`X-Content-Type-Options: nosniff`); unauthenticated `/uploads/...` returns `401`/`403`. | Redacted report/evidence summary + signed media `206` & unauth `401`/`403` headers | **NOT VERIFIED** |
| **8** | **Re-scan** | Upload revised MP4 cut via `POST /api/scans/:id/rescan`, wait for `COMPLETED`, fetch `GET /api/scans/:id/comparison`. | Re-scan links `parentScanId`, completes cleanly, and comparison returns structured delta (`GET /api/scans/:id/comparison` `200`). | Parent + child scan IDs + comparison response excerpt | **NOT VERIFIED** |
| **9** | **Credit Deduction & Refund Behavior** | Inspect `GET /api/billing/transactions` after Tests 5, 6, 8; trigger a failed scan job (e.g., intentionally corrupt/unreadable upload in test window) and inspect ledger. | Completed scans debit exact duration-based credits once; failed pipeline job triggers `refundScanCredits` returning credits once (`credit_transactions` positive delta); non-owner verified. | `GET /api/billing/transactions` before/after failed scan | **NOT VERIFIED** |
| **10** | **Stripe Test Mode Checkout & Webhook Fulfillment** | Complete Test 1–4 of Section **C** (`4242...` checkout for `pro` & `audit_once`), plus invalid signature & `mode=simulation` negative checks. | `POST /api/billing/webhook` returns `200`, credits & plan updated once (replay idempotent), invalid sig returns `400`, simulation returns `403`, `livemode: false`. | `evt_...`, `cs_test_...`, `pay_...` IDs + `verify:stripe:e2e --mode=real-checkout` output | **NOT VERIFIED** |
| **11** | **Subscription Management** | Execute `POST /api/billing/create-portal-session`, schedule `cancel_at_period_end` in Portal, test `invoice.paid` renewal & replay, trigger immediate cancel, and run 50% + 100% Test Mode refund. | Portal opens `billing.stripe.com` & returns to `APP_BASE_URL`; `cancel_at_period_end=1` keeps plan until period end; immediate delete revokes to `free`; renewal adds credits once; 50%/100% refund claws back proportionally/fully. | `sub_...`, `in_...`, `re_...`, `evt_...` IDs + SQLite `subscriptions`/`stripe_refunds`/`credit_transactions` dumps | **NOT VERIFIED** |
| **12** | **Data Persistence After Restart** | Run `sudo systemctl restart videorisk-staging` (or `docker restart -t 15 videorisk-staging`) **and** test 1x host `sudo reboot`; query `readiness`, login, scans, credits, and `/api/media/token` playback. | Both Block Volumes remount via UUID & pass Mount Guard; `readiness` returns `200`; all prior users, credits, scans, reports, and media files remain readable. | Pre/post-restart & post-reboot `readiness` JSON + `findmnt` + media `200`/`206` proof | **NOT VERIFIED** |
| **13** | **Backup & Restore** | Execute `docs/BACKUP_RESTORE_TEST_PLAN.md` `BR-01` through `BR-06` on Cloud Host, including client-side `age`/`gpg` encryption upload/download with DO Spaces bucket. | Quiesced backup passes `SHA256SUMS` + `PRAGMA integrity_check` + `25`-table check + DB-to-uploads parity; encrypted Spaces round-trip succeeds; simulated loss/restore recovers state cleanly (`SAFETY_DIR` preserved). | Host drill logs (`BR-01`–`BR-06`), `SHA256SUMS` pass, encrypted Spaces object receipt, post-restore playback proof | **NOT VERIFIED** |
| **14** | **User Data Isolation** | Authenticated as **User B**, request **User A**'s `/api/scans/:id`, `/report`, `/evidence`, `/comparison`, `POST /api/media/token`, `/uploads/<userA_file>`, `/api/billing/session-status`, and `DELETE /api/scans/:id`. | Every cross-tenant request fails closed (`403` or `404`), returning zero User A data or media bytes. | HTTP status table for every endpoint across User A vs User B | **NOT VERIFIED** |
| **15** | **Scan Deletion & Account Deletion** | Delete a single completed scan (`DELETE /api/scans/:id`), verify active scan delete returns `409`; then register disposable User C with scan/billing history and execute `DELETE /api/auth/account` (`{ confirm: true, confirmation: "DELETE" }`). | Scan delete removes DB row + unshared upload files; active job delete blocked `409`; account delete revokes sessions (`401`), removes User C PII/scans/media, preserves anonymized billing audit rows. | HTTP responses + disk file absence + masked SQLite post-delete check | **NOT VERIFIED** |
| **16** | **Privacy & Terms Pages** | Navigate in Staging browser UI to Privacy Policy and Terms of Service views and verify links & retention notice text. | Both views render cleanly and cross-link (`Back to VideoRisk`, cross-links); confirm whether `[PENDING LEGAL REVIEW]` placeholders remain flagged for Gate **G7** before Prod. | Staging UI screenshots / DOM check of both views | **NOT VERIFIED** |
| **17** | **Error Handling & Operational Logs** | Trigger malformed JSON (`400`), oversized payload (`413`), and unauthorized admin endpoints (`/api/operational/metrics`, `/api/analytics/funnel` unauth `401` / non-admin `403`, admin `200`); inspect `journalctl -u videorisk-staging` / `docker logs`. | Error responses return safe messages (no stack traces, host paths, `STRIPE_SECRET_KEY`, `SMTP_PASS`, or `MEDIA_TOKEN_SECRET`); admin metrics work strictly for `OWNER_USER_ID`/`ADMIN_USER_IDS`; shutdown drains cleanly (`exit 0`); Docker log rotation configured. | Redacted error JSON + `journalctl`/Docker log excerpts + `/etc/docker/daemon.json` verification | **NOT VERIFIED** |
