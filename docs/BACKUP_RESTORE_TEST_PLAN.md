# VideoRisk v2.0 — Backup & Restore Test Plan (Staging)

> **Honest Reporting Rule:** Isolated offline tests in `tests/backup_rotation_and_recovery_verification.test.ts` validate `SqliteStorageRepository.createBackup`, `restoreBackup`, and `BackupManagerService` logic inside temporary directories only.
> Full host-volume backup, `uploads/` archive recovery, container restart, and media playback drills on the **Staging Cloud Host** remain **`NOT VERIFIED`** until actually executed against `/var/lib/videorisk-staging/data` and `/var/lib/videorisk-staging/uploads` with captured evidence.

---

## 1. Backup Pairing & Consistency Contract

VideoRisk v2.0 splits persistent state across two host volumes:
1. **SQLite Database (`/var/lib/videorisk-staging/data` -> `/app/data`)**: `videorisk.db`, plus active WAL/SHM sidecars (`videorisk.db-wal`, `videorisk.db-shm`).
2. **Uploaded & Derived Media (`/var/lib/videorisk-staging/uploads` -> `/app/uploads`)**: original uploaded videos (`videorisk_*.mp4`), thumbnails (`thumb_*.jpg`), `proxies/`, `frames/`, and `ocr_frames/`.

**Mandatory Invariants:**
- Never claim `uploads/` are protected by a database-only snapshot.
- Every backup bundle MUST record a UTC timestamp, identifiable `BACKUP_VERSION`, schema migration version (`>= 16`), container image reference, non-secret config reference, and `SHA256SUMS`.
- Before overwriting host volumes during a restore, ALWAYS capture a full pre-restore safety snapshot of **both** `data/videorisk.db*` and `uploads/`.
- Host backup files and directories must enforce restricted permissions (`chmod 700` on backup dirs, `chmod 600` on `.db`, `uploads.tar.gz`, `manifest.json`, and `SHA256SUMS`) because SQLite stores `sessions.token` and user records.

---

## 2. Backup & Restore Test Cases

### BR-01: Consistent Database Backup (SQLite `.db` + WAL/SHM Handling + Metadata)
- **Objective:** Verify backup creates a self-consistent SQLite snapshot without corrupting live WAL transactions and captures cold WAL/SHM files when quiesced.
- **Preconditions:** Staging container running with at least 1 registered user, 1 completed scan, 1 billing/credit row, and non-empty WAL activity.
- **Execution (on Cloud Host — see `docs/STAGING_DEPLOYMENT_RUNBOOK.md` Section 10A):**
  1. Run online backup:
     ```bash
     TS=$(date -u +%Y%m%dT%H%M%SZ)
     BACKUP_VERSION="staging_${TS}_drill"
     BACKUP_DIR="/var/backups/videorisk-staging/${BACKUP_VERSION}"
     mkdir -p "${BACKUP_DIR}/db_raw_copy" && chmod 700 "${BACKUP_DIR}"
     sqlite3 /var/lib/videorisk-staging/data/videorisk.db ".backup '${BACKUP_DIR}/videorisk.db'"
     chmod 600 "${BACKUP_DIR}/videorisk.db"
     ```
  2. For a cold/quiesced backup test window (`docker stop -t 15 videorisk-staging`), verify `cp -a /var/lib/videorisk-staging/data/videorisk.db* "${BACKUP_DIR}/db_raw_copy/"` preserves `.db`, `.db-wal`, and `.db-shm` if present.
  3. Generate `manifest.json` containing `backupVersion`, `createdAtUtc`, `environment`, `containerImage`, `schemaMigrationVersion`, `envFileReference` (path only, zero secrets), and `includesWalShmColdCopy`.
- **Expected Result:** `${BACKUP_DIR}/videorisk.db` and `manifest.json` created with mode `600`; zero lock errors or truncation against active Staging DB.
- **Evidence Required:** `ls -la "${BACKUP_DIR}"` output + redacted `manifest.json` contents.
- **Current Status:** `NOT VERIFIED` (Host drill pending; `SqliteStorageRepository.createBackup` unit test verified offline).

### BR-02: Complete Uploads Directory Backup
- **Objective:** Verify every subdirectory and media artifact under `/var/lib/videorisk-staging/uploads` is archived cleanly alongside the DB snapshot.
- **Steps:**
  1. Record pre-backup upload file inventory and checksums:
     ```bash
     (cd /var/lib/videorisk-staging && find uploads -type f | sort | xargs sha256sum > "${BACKUP_DIR}/EXPECTED_UPLOADS.sha256" && chmod 600 "${BACKUP_DIR}/EXPECTED_UPLOADS.sha256")
     ```
  2. Archive the entire uploads tree:
     ```bash
     tar -czf "${BACKUP_DIR}/uploads.tar.gz" -C /var/lib/videorisk-staging uploads
     chmod 600 "${BACKUP_DIR}/uploads.tar.gz"
     ```
  3. Confirm archive listing (`tar -tzf "${BACKUP_DIR}/uploads.tar.gz"`) includes source video (`videorisk_*.mp4`), thumbnail (`thumb_*.jpg`), `proxies/`, `frames/`, and `ocr_frames/` matching `scans` rows.
- **Expected Result:** Archive succeeds with exit `0`, mode `600`, and 100% file parity against `EXPECTED_UPLOADS.sha256`.
- **Evidence Required:** File count parity (`tar -tzf` vs `find uploads -type f | wc -l`) and archive size.
- **Current Status:** `NOT VERIFIED`

### BR-03: Backup Integrity & Schema Verification
- **Objective:** Confirm all integrity, foreign key, archive, and SHA-256 verification checks pass read-only before relying on a backup.
- **Steps (on Cloud Host):**
  1. Generate and check manifest checksums:
     ```bash
     (cd "${BACKUP_DIR}" && sha256sum videorisk.db uploads.tar.gz manifest.json > SHA256SUMS && chmod 600 SHA256SUMS && sha256sum -c SHA256SUMS)
     ```
  2. Run read-only SQLite verification:
     ```bash
     test "$(sqlite3 -readonly "${BACKUP_DIR}/videorisk.db" "PRAGMA integrity_check;")" = "ok"
     test -z "$(sqlite3 -readonly "${BACKUP_DIR}/videorisk.db" "PRAGMA foreign_key_check;")"
     test "$(sqlite3 -readonly "${BACKUP_DIR}/videorisk.db" "SELECT COALESCE(MAX(version), 0) FROM schema_migrations;")" -ge 16
     ```
  3. Confirm presence of all 25 core tables required by `REQUIRED_BACKUP_SCHEMA_TABLES` (`src/server/services/backupManagerService.ts`) and verify `gzip -t "${BACKUP_DIR}/uploads.tar.gz"`.
- **Expected Result:** `SHA256SUMS` prints `OK` for every file; `PRAGMA integrity_check` returns `ok`; `PRAGMA foreign_key_check` is empty; migration version `>= 16`; `gzip -t` exits `0`.
- **Evidence Required:** Full CLI output of `sha256sum -c`, `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, `schema_migrations`, and `gzip -t`.
- **Current Status:** `NOT VERIFIED`

### BR-04: Negative / Corruption & Safety Rejection Checks
- **Objective:** Verify corrupted, truncated, or schema-incomplete backups fail closed before overwriting live volumes.
- **Steps (on temporary copy in `/tmp` — NEVER against live Staging volumes):**
  1. Copy `${BACKUP_DIR}` to `/tmp/vr_corrupt_test` and corrupt a byte in `videorisk.db` and `uploads.tar.gz`.
  2. Verify `sha256sum -c SHA256SUMS`, `PRAGMA integrity_check`, and `gzip -t` reject the tampered copy with non-zero exit codes.
  3. Verify `SqliteStorageRepository.restoreBackup` / `backupManagerService.verifyRecoveryFromBackup` refuses symlinks, non-regular files, missing required tables (`25` core tables), migration `< 16`, and live `videorisk.db` overwrite targets during automated checks.
- **Expected Result:** Every integrity gate fails closed cleanly; zero mutations occur on live data.
- **Evidence Required:** Non-zero exit codes / explicit rejection error logs from `/tmp` test run (plus offline unit verification in `tests/backup_rotation_and_recovery_verification.test.ts`).
- **Current Status:** Application unit logic **`PASS`** (offline isolated test); host CLI negative check on Staging backup **`NOT VERIFIED`**.

### BR-05: Synchronized Restore Procedure (Simulated Data Loss Drill)
- **Objective:** Prove synchronized recovery restores both SQLite state and matching `uploads/` files cleanly after simulated state mutation/loss.
- **Preconditions:** Verified backup bundle from `BR-01`–`BR-03` (`BACKUP_DIR`). Staging drill window authorized (never run on Production).
- **Steps (on Cloud Host — `docs/STAGING_DEPLOYMENT_RUNBOOK.md` Section 10B):**
  1. Record row counts (`users`, `scans`, `reports`, `uploads`, `credit_transactions`, `webhook_events`) and uploaded media filenames prior to mutation.
  2. Stop container cleanly: `docker stop -t 15 videorisk-staging`.
  3. Simulate post-backup loss/mutation (e.g., move current files aside or insert a disposable post-backup marker row + delete a test upload file in Staging volume **only after backup verification**).
  4. Re-verify target `${BACKUP_DIR}` checksums, SQLite `PRAGMA integrity_check`, and `gzip -t uploads.tar.gz` **before** modifying target volumes.
  5. Capture mandatory pre-restore safety snapshot of current state (BOTH `data/videorisk.db*` and `uploads.tar.gz` + `SHA256SUMS`).
  6. Remove stale target DB and its `-wal`/`-shm` sidecars (`rm -f videorisk.db videorisk.db-wal videorisk.db-shm`).
  7. Copy verified `${BACKUP_DIR}/videorisk.db` (`chmod 600`), clear `/var/lib/videorisk-staging/uploads/*`, extract `${BACKUP_DIR}/uploads.tar.gz` into `/var/lib/videorisk-staging`, and enforce `chown -R 1000:1000`.
- **Expected Result:** Restored DB + `uploads/` match pre-drill backup checksums (`EXPECTED_UPLOADS.sha256`) 100%; stale WAL pages are NOT replayed onto restored DB; pre-restore safety copy exists intact.
- **Evidence Required:** Pre-restore safety snapshot `SHA256SUMS` + post-restore `sha256sum -c EXPECTED_UPLOADS.sha256` output.
- **Current Status:** `NOT VERIFIED`

### BR-06: Restart, Health & End-to-End Media Persistence Verification
- **Objective:** Verify VideoRisk starts cleanly on the restored volumes, survives another graceful restart, and serves restored reports and media via authenticated tokens.
- **Steps:**
  1. Start Staging container (`docker run -d ...`) mounting restored `/var/lib/videorisk-staging/data` and `/var/lib/videorisk-staging/uploads`.
  2. Probe `GET /api/health/liveness` (`200`) and `GET /api/health/readiness` (`200`: `database`, `storage`, `mediaSecurity`, `billing` all `"healthy"`).
  3. Log in (`POST /api/auth/login`) with restored test user -> verify credit balance and scan history (`GET /api/scans`, `GET /api/scans/:id`).
  4. Request signed media access (`POST /api/media/token`) for a restored scan's video and thumbnail -> confirm HTTP `200`/`206` stream delivery (`nosniff` present) and unauthenticated `/uploads/...` rejection (`401`/`403`).
  5. Execute `docker restart -t 15 videorisk-staging` -> confirm readiness returns `200` again and restored scan + uploads remain intact.
- **Expected Result:** Application recovers seamlessly with zero missing files, zero DB corruption/lock errors, and unbroken media token playback across restarts.
- **Evidence Required:** Health JSON (`200`), login/scan summary check, signed media `HTTP 200`/`206` proof, and post-restart `readiness` `200`.
- **Current Status:** `NOT VERIFIED`

---

## 3. Recovery Sign-Off & Evidence Log

| Test ID | Scope | Offline Component Status | Live Staging Host Drill Status | Evidence Recorded |
| :--- | :--- | :--- | :--- | :--- |
| `BR-01` | SQLite `.db` + WAL/SHM + `manifest.json` Backup | `SqliteStorageRepository.createBackup` (`VACUUM INTO`, `0600`) verified in unit tests | **`NOT VERIFIED`** | Pending host backup run |
| `BR-02` | Full `uploads/` Directory Archive | Not applicable (requires live uploads tree) | **`NOT VERIFIED`** | Pending host `tar -tzf` parity |
| `BR-03` | `SHA256SUMS` + Integrity + FK + Schema `>= 16` | `verifyRecoveryFromBackup` verified in unit tests | **`NOT VERIFIED`** | Pending host verification log |
| `BR-04` | Tamper / Missing-Table Rejection | Corrupted DB & schema fail-closed verified in isolated unit tests | **`NOT VERIFIED`** | Pending host `/tmp` tamper check |
| `BR-05` | Synchronized DB + `uploads/` Restore | `SqliteStorageRepository.restoreBackup` verified in unit tests | **`NOT VERIFIED`** | Pending host restore drill |
| `BR-06` | Container Restart & Media Playback | Not applicable (requires running Staging container) | **`NOT VERIFIED`** | Pending post-restore HTTP/media proof |

> **Drill Sign-Off Criterion:** Staging backup and restore readiness may only be marked **`VERIFIED`** once `BR-01` through `BR-06` have all passed on the target Staging host and all six evidence rows above are populated with timestamped operator logs.
