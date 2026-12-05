# VideoRisk v2.0 — External Integration Test Plan (Staging)

> **Honest Reporting Rule:** Every test case in this plan that requires a real **Stripe Test Mode account**, **Stripe CLI / Dashboard**, **Staging SMTP server**, or **deployed HTTPS Staging host** MUST remain marked **`NOT VERIFIED`** until actually executed against those external services with captured evidence.
> Offline preflight checks (`--preflight-only`) and local synthetic HMAC unit tests (`stripe.webhooks.generateTestHeaderString`) verify internal code wiring only and **NEVER** satisfy Category 2 `REAL STRIPE DELIVERY VERIFIED` or real SMTP inbox delivery.

---

## 1. Status Taxonomy (Aligned with `docs/STRIPE_TEST_MODE_RUNBOOK.md`)

- **`PASS`** — Deterministic offline/workspace guard, schema, or preflight check passed (`--preflight-only`).
- **`SYNTHETIC TEST PASS`** — Category 1 local/CI test passed using simulated/locally signed HMAC events (`generateTestHeaderString`). Does **not** prove external delivery.
- **`REAL STRIPE DELIVERY VERIFIED`** — Category 2 end-to-end test executed on Staging with real Stripe Checkout completion (`4242...`) + genuine Stripe-delivered webhook (`evt_...`, `livemode: false`) + full SQLite correlation.
- **`VERIFIED`** — Live Staging test executed end-to-end with required external evidence attached.
- **`BLOCKED`** — Cannot execute because required external credentials (`sk_test_`, `whsec_`, `SMTP_*`) or deployed Staging host are absent (`exitCode=2`).
- **`NOT VERIFIED`** — Live Staging execution pending.

---

## 2. Stripe Test Mode Test Cases

### ST-01: Preflight & Fail-Closed Configuration Guard (`--mode=staging`)
- **Preconditions:** Staging checkout (`npm ci`) with real `/etc/videorisk/staging.env` sourced (or negative tests in isolated shell); never run inside `Dockerfile` `runner` container (`tsx` absent).
- **Steps:**
  1. Run `npm run validate:env -- --mode=staging`.
  2. Run `env -u DATABASE_PATH npm run verify:stripe:e2e -- --preflight-only --json`.
  3. Verify negative guard behavior: confirm `DEPLOYMENT_ENV=staging` rejects `sk_live_...`, `PAYMENT_MODE=live`, `PAYMENT_MODE=simulation`, and platform prod vars (`VERCEL_ENV=production`).
  4. Probe live Staging `GET https://staging.<domain>/api/health/readiness`.
- **Expected Result:** Both CLI checks exit `0`; Staging readiness returns `200` with `checks.billing.status === "healthy"`, `isStagingMode: true`, `requiresLivePayments: false`, `checkoutAvailable: true`, `webhooksAvailable: true`.
- **Evidence Required:** Redacted CLI stdout/exit codes + `readiness` JSON output.
- **Current Status:** `NOT VERIFIED` for real Staging ENV (script `--preflight-only` offline logic verified separately on isolated temp DB; real Staging ENV check pending).

### ST-02: Negative Security Guards (Invalid Signature & Blocked Simulation Mode)
- **Preconditions:** Deployed Staging container running with `DEPLOYMENT_ENV=staging` and real `STRIPE_WEBHOOK_SECRET=whsec_...`.
- **Steps:**
  1. Send `POST https://staging.<domain>/api/billing/webhook` with invalid `Stripe-Signature: t=1700000000,v1=invalid_sig`.
  2. Authenticated as User B, call `GET /api/billing/session-status?sessionId=<userA_cs_test>&...` and `GET /api/billing/session-status?sessionId=cs_test_sim&mode=simulation`.
- **Expected Result:**
  - Invalid signature returns HTTP `400` and inserts zero rows into `webhook_events` or `credit_transactions`.
  - Cross-user `session-status` returns HTTP `403`.
  - `mode=simulation` returns HTTP `403` in Staging.
- **Evidence Required:** HTTP status codes, response JSON excerpts (redacted), and SQLite `webhook_events` non-mutation confirmation.
- **Current Status:** `NOT VERIFIED`

### ST-03: Checkout Session Creation Across Plans (`audit_once`, `creator`, `pro`, `agency`)
- **Preconditions:** Authenticated test user on Staging; Stripe Test Mode Price IDs (`STRIPE_PRICE_*`) configured in `staging.env`.
- **Steps:**
  1. Call `POST /api/billing/checkout` as an authenticated user for `{ "planId": "audit_once" }` (one-time $29 / 60 credits) and `{ "planId": "pro" }` (recurring $19 / 75 credits).
  2. Verify unauthenticated call to `POST /api/billing/checkout` fails (`401`).
  3. Inspect created Stripe Checkout Session URLs (`https://checkout.stripe.com/c/pay/cs_test_...`).
- **Expected Result:** Returns HTTP `200` with `cs_test_...` session URL anchored to `https://staging.<domain>` return URLs (`APP_BASE_URL`); unauthenticated returns `401`.
- **Evidence Required:** Recorded `cs_test_...` IDs and HTTP `200` responses (no secret keys).
- **Current Status:** `NOT VERIFIED`

### ST-04: Category 2 Checkout Payment & Webhook Fulfillment (`checkout.session.completed`)
- **Preconditions:** Stripe Webhook endpoint `https://staging.<domain>/api/billing/webhook` (or `stripe listen`) configured in Stripe Test Mode Dashboard with matching `whsec_...`.
- **Steps:**
  1. Complete Checkout Session for `pro` (and separately `audit_once`) in browser using Stripe test card `4242 4242 4242 4242`.
  2. Observe real `checkout.session.completed` webhook delivery to `POST /api/billing/webhook` (`200`).
  3. Call `GET /api/billing/session-status?sessionId=<cs_test_...>` as the owning user.
  4. Replay the exact `evt_...` from Stripe Dashboard and run `npm run verify:stripe:e2e -- --mode=real-checkout --session-id=<cs_test_...> --db-path=/tmp/staging_verify_copy.db` against a read-only snapshot copy.
- **Expected Result:**
  - `session-status` returns `status: "complete"`, `paymentStatus: "paid"`, `entitlementActive: true`, `livemode: false`.
  - SQLite rows updated consistently across `users` (`plan`, `credits_remaining`, `subscription_id`), `subscriptions`, `stripe_payments`, `credit_transactions`, and `webhook_events` (`signatureVerified: true`, `livemode: false`).
  - Replaying duplicate `evt_...` returns HTTP `200` with zero duplicate credits added.
- **Evidence Required:** `evt_...`, `cs_test_...`, `cus_...`, `sub_...` IDs; SQLite query dumps before/after and after replay (`REAL STRIPE DELIVERY VERIFIED`).
- **Current Status:** `NOT VERIFIED`

---

## 3. Subscription Lifecycle & Refund Test Cases

### SL-01: Subscription Renewal (`invoice.paid`) & Duplicate Invoice Idempotency
- **Preconditions:** Active Test Mode `pro` subscription (`sub_...`) from `ST-04`.
- **Steps:**
  1. Advance/trigger a subscription billing cycle via Stripe Test Clock or Stripe CLI (`invoice.paid` with `billing_reason=subscription_cycle`).
  2. Re-deliver the exact same `invoice.paid` event (`evt_...`).
- **Expected Result:**
  - User `credits_remaining` increments by the plan allowance (`75` for `pro`) **exactly once**.
  - `credit_transactions` records a single `SUBSCRIPTION_RENEWAL` entry tied to the `in_...` invoice ID.
  - `subscriptions.last_event_created` updates monotonically.
- **Evidence Required:** `in_...` and `evt_...` IDs + SQLite `users`, `subscriptions`, and `credit_transactions` snapshots.
- **Current Status:** `NOT VERIFIED`

### SL-02: 3DS / SCA Required (`invoice.payment_action_required`) & Failed Renewal (`invoice.payment_failed`)
- **Preconditions:** Active Test Mode customer with payment method switched to Stripe 3DS card (`4000 0025 0000 3155`) and then failing card (`4000 0000 0000 0002`).
- **Steps:**
  1. Trigger renewal / invoice collection on 3DS card -> inspect `invoice.payment_action_required` handling.
  2. Trigger renewal / invoice collection on declining card -> inspect `invoice.payment_failed` handling.
- **Expected Result:**
  - `invoice.payment_action_required` updates `subscriptions.status = 'incomplete'` and revokes active access cleanly when appropriate.
  - `invoice.payment_failed` updates `subscriptions.status = 'past_due'` cleanly.
  - Zero unhandled `500` errors on webhook receiver.
- **Evidence Required:** `evt_...`, `in_...`, `sub_...` IDs + `subscriptions` row state after each event.
- **Current Status:** `NOT VERIFIED`

### SL-03: Customer Portal Cancel at Period End & Immediate Cancellation
- **Preconditions:** Active `pro` subscription (`sub_...`).
- **Steps:**
  1. Call `POST /api/billing/create-portal-session` with `{ "returnUrl": "https://staging.<domain>/?view=pricing" }` (also verify external untrusted `returnUrl` like `https://evil.example` is rejected/sanitized).
  2. Schedule cancellation at period end in Stripe Customer Portal (`customer.subscription.updated`).
  3. Trigger immediate cancellation in Stripe Dashboard (`customer.subscription.deleted`).
- **Expected Result:**
  - Portal URL opens validly on `billing.stripe.com` and returns to Staging HTTPS URL.
  - After step 2: `subscriptions.cancel_at_period_end = 1`, user retains `plan = 'pro'` until period end.
  - After step 3: `subscriptions.status = 'canceled'` and `users.plan = 'free'` (unless another active subscription exists).
- **Evidence Required:** Portal return URL log, `evt_...` IDs, and `users` + `subscriptions` row queries.
- **Current Status:** `NOT VERIFIED`

### SL-04: Partial & Cumulative 100% Refund Reconciliation (`charge.refunded` / `refund.*`)
- **Preconditions:** Completed paid `pro` ($19.00 / 75 credits) or `audit_once` ($29.00 / 60 credits) payment in Staging.
- **Steps:**
  1. Issue a **50% partial refund** in Stripe Dashboard (`ch_...` / `re_...`).
  2. Verify `stripe_payments`, `stripe_refunds`, `credit_transactions`, and `users` state.
  3. Issue the **remaining 50% refund** (100% cumulative).
  4. Verify final clawback, payment status, subscription cancellation, and plan downgrade.
- **Expected Result:**
  - 50% refund: proportional credits deducted via integer-cent math, `stripe_payments.status = 'partially_refunded'`, plan remains active.
  - 100% cumulative refund: remaining granted credits clawed back cleanly, `stripe_payments.status = 'refunded'`, subscription `canceled` (for recurring plans), user downgraded to `free`, `stripe_refunds.reconciled = 1`.
- **Evidence Required:** `re_...` refund IDs, `evt_...` IDs, and `stripe_payments`, `stripe_refunds`, `credit_transactions`, `users` row dumps.
- **Current Status:** `NOT VERIFIED`

---

## 4. SMTP Delivery & Password Reset Test Cases

### EM-01: Staging Password Reset Request Guard (`POST /api/auth/forgot-password`)
- **Preconditions:** Deployed Staging host (`DEPLOYMENT_ENV=staging`, `APP_BASE_URL=https://staging.<domain>`) with real Staging `SMTP_*` env configured.
- **Steps:**
  1. Send `POST /api/auth/forgot-password` for a registered test email AND for a non-existent email (`nobody-unregistered@example.test`).
  2. Inspect HTTP response bodies and container logs.
  3. Repeat > threshold requests within window to confirm rate limiting (`AUTH_FORGOT_PASSWORD_RATE_LIMIT` / `rate_limits`).
- **Expected Result:**
  - Both existing and non-existent emails return identical neutral HTTP `200` JSON.
  - `devResetToken` is strictly **absent** from responses in Staging.
  - Logs contain no raw email addresses (`sanitizeEmailLogText`), no reset tokens, and no `SMTP_PASS`.
  - Excess requests return HTTP `429`.
- **Evidence Required:** Redacted `curl` response bodies (`200` + `429`) and redacted container stdout excerpt.
- **Current Status:** `NOT VERIFIED`

### EM-02: Real SMTP Inbox Delivery & Reset Link Validation
- **Preconditions:** `EM-01` triggered for an accessible test mailbox (`staging-qa@<domain>`).
- **Steps:**
  1. Verify email arrives in inbox (and passes SPF/DKIM/DMARC without spam quarantine).
  2. Inspect email link URL -> confirm scheme and host equal `https://staging.<domain>/?resetToken=<raw_token>` (never `http://`, never `localhost`).
  3. Verify `password_resets` SQLite table stores only SHA-256 `token_hash` (never plaintext token).
- **Expected Result:** Real inbox email delivered cleanly with HTTPS link matching `APP_BASE_URL` and hashed token in SQLite.
- **Evidence Required:** Redacted email headers (`Message-ID`, `Authentication-Results`, `From`, `Subject`), link host verification, and masked SQLite `password_resets` row check.
- **Current Status:** `NOT VERIFIED`

### EM-03: Password Reset Execution, Single-Use & Session Revocation (`POST /api/auth/reset-password`)
- **Preconditions:** User logged in with active session token(s) (`S1`, `S2`) before requesting password reset; valid unused `resetToken` received from `EM-02`.
- **Steps:**
  1. Confirm `GET /api/auth/me` with `S1` returns `200` before reset.
  2. Call `POST /api/auth/reset-password` with `{ "token": "<resetToken>", "newPassword": "<strong_new_pw>" }` -> expect `200`.
  3. Re-submit the exact same `resetToken` a second time -> expect `400` (single-use consumption).
  4. Call `GET /api/auth/me` with prior sessions `S1` and `S2` -> expect `401` (`revokeAllUserSessions`).
  5. Log in (`POST /api/auth/login`) with old password (expect `401`) and new password (expect `200`).
- **Expected Result:** Password updated via `scryptSync` + new random salt, token cannot be reused, all prior sessions revoked, new password authenticates cleanly.
- **Evidence Required:** HTTP status/response log for steps 1–5.
- **Current Status:** `NOT VERIFIED`

---

## 5. Failure, Retry & Resilience Scenarios

### FR-01: Webhook Outage & Stripe Dashboard Retry Replay
- **Steps:**
  1. Briefly stop Staging container (`docker stop -t 15 videorisk-staging`) or block `/api/billing/webhook` at proxy (`502`/`503`), trigger a Test Mode Checkout completion so Stripe fails initial delivery.
  2. Restore container (`docker start` -> verify `/api/health/readiness` returns `200`) and click **Resend** on the pending `evt_...` event in Stripe Dashboard (or wait for Stripe automatic retry).
- **Expected Result:** Replayed webhook returns `200`, grants entitlement once (`webhook_events.event_id` deduplication prevents double credit if retried twice), and reconciles `users`/`subscriptions`/`stripe_payments`.
- **Evidence Required:** Stripe Dashboard failed attempt + successful retry HTTP `200` + single ledger credit verification.
- **Current Status:** `NOT VERIFIED`

### FR-02: Out-of-Order Subscription / Refund Webhook Protection
- **Steps:** Inspect behavior when an older `event.created` timestamp (`customer.subscription.updated` or `refund.updated`) arrives after a newer event for the same subscription/refund ID.
- **Expected Result:** `subscriptions.last_event_created` and `stripe_refunds.last_event_created` monotonic timestamp checks ignore stale status regressions while recording webhook delivery cleanly (`200`).
- **Evidence Required:** Event timestamps + SQLite `subscriptions`/`stripe_refunds` row preserving newer state.
- **Current Status:** `NOT VERIFIED`

### FR-03: SMTP Unreachable / Authentication Failure Handling
- **Preconditions:** Temporary invalid `SMTP_HOST` or invalid `SMTP_PASS` in an isolated Staging fault-injection test window.
- **Steps:**
  1. Trigger `POST /api/auth/forgot-password` for an existing user.
  2. Observe timeout behavior (`10s` connect / `10s` greeting / `15s` socket timeouts in `emailService.ts`) and error handling.
- **Expected Result:** Request fails safely or returns sanitized error without crashing Node process, exposing `SMTP_PASS`, or returning `devResetToken`. Restore valid `SMTP_*` immediately afterward and re-run `EM-01`–`EM-03`.
- **Evidence Required:** HTTP response + redacted log proving timeout/no crash/no credential leak.
- **Current Status:** `NOT VERIFIED`

### FR-04: Container Restart Mid-Session Persistence
- **Steps:** Immediately after `ST-04` and `EM-03`, run `docker restart -t 15 videorisk-staging` -> confirm `/api/health/readiness` `200` -> re-query `GET /api/auth/me`, `GET /api/billing/status`, and `GET /api/scans`.
- **Expected Result:** Plan, credits, subscription status, and new password hash persist on `/app/data/videorisk.db` across restart.
- **Evidence Required:** Pre-restart and post-restart API responses matching identically.
- **Current Status:** `NOT VERIFIED`

---

## 6. Test Execution Evidence Matrix (Staging Sign-Off Log)

| Test ID | Category / System | Target Environment | Evidence Artifact Required | Current Status | Verified By / Date |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `ST-01` | Env & Billing Preflight | Host/CI + Staging | `validate:env` + `verify:stripe:e2e --preflight-only` + `readiness` JSON | **`NOT VERIFIED`** (Live Staging ENV pending) | Pending |
| `ST-02` | Stripe Negative Guards | Staging Host | `400` bad sig, `403` cross-user & simulation block logs | **`NOT VERIFIED`** | Pending |
| `ST-03` | Checkout Creation | Staging + Stripe Test | `cs_test_...` IDs for `audit_once` & `pro` | **`NOT VERIFIED`** | Pending |
| `ST-04` | Real Checkout + Webhook | Staging + Stripe Test | `evt_...` + `cs_test_...` + SQLite row dump + replay proof (`REAL STRIPE DELIVERY VERIFIED`) | **`NOT VERIFIED`** | Pending |
| `SL-01` | Subscription Renewal | Staging + Stripe Test | `in_...` + single `SUBSCRIPTION_RENEWAL` ledger entry | **`NOT VERIFIED`** | Pending |
| `SL-02` | 3DS & Failed Payment | Staging + Stripe Test | `incomplete` / `past_due` SQLite transitions | **`NOT VERIFIED`** | Pending |
| `SL-03` | Portal & Cancellation | Staging + Stripe Test | `cancel_at_period_end=1` -> `canceled` / `free` transition | **`NOT VERIFIED`** | Pending |
| `SL-04` | Partial & Full Refunds | Staging + Stripe Test | `re_...` + `stripe_refunds` + `credit_transactions` clawback | **`NOT VERIFIED`** | Pending |
| `EM-01` | Forgot-Password Guards | Staging + SMTP | Neutral `200` + absent `devResetToken` + `429` rate limit | **`NOT VERIFIED`** | Pending |
| `EM-02` | Real SMTP Delivery | Staging + Real Inbox | Redacted email headers + HTTPS `?resetToken=` + hashed DB token | **`NOT VERIFIED`** | Pending |
| `EM-03` | Reset & Session Revoke | Staging Host | Single-use `400` + old sessions `401` + new login `200` | **`NOT VERIFIED`** | Pending |
| `FR-01`–`FR-04` | Failure, Replay & Restart | Staging + Stripe + SMTP | Outage resend log + monotonic timestamp proof + fault/restart logs | **`NOT VERIFIED`** | Pending |
