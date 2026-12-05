# VideoRisk v2.0 — Moat Foundation Lifecycle, Versioning & Retention

This document defines the authoritative lifecycle, retention, tenant-isolation, and versioning model for all six components of the VideoRisk Moat Foundation and surrounding platform records.

---

## 1. Version Separation Model

VideoRisk maintains strict separation across four independent version dimensions so upgrades in any single dimension remain auditable and never silently alter historical records:

1. **Policy Version (`policyVersion` + `policySnapshotChecksum`)**
   - Stored in `policy_versions` (Migration 015).
   - Captures the canonical `PolicyManifest` (`schemaVersion`, scoring model, domain statuses, YPP/monetization weights, baseline vs. threshold rules, re-scan resolution rules, and disclaimer semantics) hashed deterministically with SHA-256 (`snapshotChecksum`).
   - Baseline seeded version: `policy_v1.0.0` (schema `1.0.0`).
   - Stamped onto newly created scans (`scans.policy_version`, `scans.policy_snapshot_checksum`), newly built reports (`RiskReport.policyVersion`, `policySchemaVersion`, `policySnapshotChecksum`), newly recorded detection history events (`detection_history.policy_version`, `detection_history.policy_snapshot_checksum`), and outcome feedback submissions (`outcome_feedback`).
   - Legacy scans/reports/events created prior to Policy Versioning remain readable with `policyVersion: null`, `policySnapshotChecksum: null`, and `policyStatus: 'LEGACY_UNVERSIONED'`.

2. **Detector Version (`detector.version` / `provenance.version`)**
   - Reported per signal detector (e.g., `full_video_ocr_adapter` v1.0.0, audio spectral signature, visual perceptual dHash, speech transcription).
   - Stored in detector reports and evidence provenance.

3. **Processing Version (`processingVersion`)**
   - Tracks the intelligence repository normalization & comparison pipeline version recorded on `detection_history` events and fingerprint extractors.

4. **Evidence Integrity Hash Version (`hashVersion`)**
   - Version `1`: legacy `evidence` rows hashed using canonical evidence item fields.
   - Version `2`: structured canonical `metadata_json` + item fields SHA-256 verification.
   - Both v1 and v2 hashes remain readable and verifiable without silently rewriting historical records.

**Immutability Guarantee:** Activating a new `policyVersion` (e.g. `policy_v1.1.0`) applies only to subsequent scans, reports, and detection events. Existing historical scans, reports, evidence records, detection history rows, and feedback entries remain untouched and traceable to their original policy snapshot.

---

## 2. Data Classes, Lifecycle & Retention Matrix

| # | Data Class | Table / Store | Scope | Raw Media Expiry (`RetentionService`) | Explicit Scan Deletion (`DELETE /api/scans/:id`) | Permanent Account Deletion (`DELETE /api/auth/account`) |
|---|---|---|---|---|---|---|
| 1 | **Raw Uploaded Media, Proxies & Thumbnails** | Filesystem (`uploads/*`, `frames/*`, `ocr_frames/*`) & `uploads` table | Tenant-scoped (`user_id`) | **Purged** once terminal scan exceeds `MEDIA_RETENTION_HOURS` (unless shared with another active scan or trusted demo fixture); clears paths and marks `metadata.mediaExpired = true` | **Purged** if not referenced by another scan; active `RUNNING` scans blocked (`409`); partial failure marks `CLEANUP_PENDING` | **Purged** across all user scans/uploads (preserving assets shared with another user or trusted public demo) |
| 2 | **Scans, Reports & Re-scan Comparisons** | `scans`, `reports`, `comparisons` | Tenant-scoped (`user_id`) | **Preserved** cleanly with original `policyVersion` and `policySnapshotChecksum` | **Purged** (detaches child `parent_scan_id` links and deletes matching `comparisons`) | **Purged** atomically inside SQLite/InMemory transaction |
| 3 | **Video Fingerprints** | `video_fingerprints` (Migration 012) | Tenant-scoped (`user_id`, bound to `scan_id`) | **Preserved** (metadata-only SHA-256, spectral, and perceptual signatures) | **Purged** (`ON DELETE CASCADE` on `scan_id`) | **Purged** (`ON DELETE CASCADE` via `users`/`scans`) |
| 4 | **Structured Evidence** | `evidence` (Migration 013) | Tenant-scoped (`user_id`, bound to `scan_id`) | **Preserved** with original v1/v2 `integrity_sha256` intact | **Purged** (`ON DELETE CASCADE` on `scan_id`) | **Purged** (`ON DELETE CASCADE` via `users`/`scans`) |
| 5 | **Detection History** | `detection_history` (Migration 014) | Tenant-scoped (`user_id`, append-oriented) | **Preserved** with original `result_status` and `policy_version` attribution | **Purged** for deleted scan (surviving child/parent pointer columns set `NULL`) | **Purged** (`ON DELETE CASCADE` via `users`/`scans`) |
| 6 | **Outcome Feedback** | `outcome_feedback` (Migration 016) | Tenant-scoped (`user_id`, bound to `scan_id`) | **Preserved** for ongoing creator auditability | **Purged** (explicit delete + `ON DELETE CASCADE` on `scan_id`) | **Purged** (explicit delete + `ON DELETE CASCADE` on `users`) |
| 7 | **Channel Profiles & Channel Intelligence** | `channel_profiles`, `channel_intelligence` | Tenant-scoped (`user_id`) | **Preserved** | `channel_intelligence` marks affected rollup `STALE` and strips deleted `scan_id` from `source_scan_ids_json` | **Purged** (`ON DELETE CASCADE` on `users`) |
| 8 | **Immutable Policy Versions** | `policy_versions` (Migration 015) | Global system registry (authenticated read-only) | **NEVER DELETED** | **NEVER DELETED** | **NEVER DELETED** (protected by DB triggers and repository immutability checks) |
| 9 | **Billing, Credits & Operational Telemetry** | `stripe_payments`, `stripe_refunds`, `credit_transactions`, `subscriptions`, `usage_ledger`, `webhook_events`, `analytics_events`, `billing_audit_archive` | User/System auditability | **Preserved** | **Preserved** | Personal billing/usage rows purged or scrubbed; financial records archived under anonymized `anonymized_subject_id` in `billing_audit_archive` with email/userId redacted |

---

## 3. Tenant Isolation & Boundary Guarantees

- Every tenant-owned Moat query (`video_fingerprints`, `evidence`, `detection_history`, `outcome_feedback`, `scans`, `reports`, `comparisons`, `channel_profiles`, `channel_intelligence`) requires an authenticated session (`requireAuth`) and validates ownership against the authoritative `scan.userId`.
- Cross-tenant `POST /api/scans/:id/feedback`, `GET /api/scans/:id/feedback`, `GET /api/feedback?scanId=...`, `GET /api/scans/:id/fingerprints`, `GET /api/scans/:id/evidence`, and `GET /api/scans/:id/history` fail closed with `403 Forbidden`.
- `outcome_feedback` links to optional `findingId` (verified against that scan's `RiskReport.topIssues`) and optional `evidenceId` (verified against that scan and user via `evidence.getEvidenceForUser`), preventing cross-scan or cross-tenant reference injection.
- Re-scan comparison and repeat detection remain strictly per-user (`user_id` scoped); no cross-customer fingerprint matching is performed.
- Neither local perceptual fingerprints nor `outcome_feedback` provide copyright database matching (such as YouTube Content ID) or automatically alter automated risk scores, policy weights, or detector thresholds.
