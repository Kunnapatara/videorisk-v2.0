# VideoRisk v2.0 — Backup & Restore Test Plan (Staging)

> **Canonical Technical Source:** This document is the **single canonical source** for VideoRisk v2.0 backup creation, integrity verification, synchronized restoration, and failure rollback procedures. `docs/STAGING_DEPLOYMENT_RUNBOOK.md` (Section 10) and `docs/DEPLOYMENT_AND_HOSTING.md` (Section 6) reference these procedures directly rather than maintaining duplicate command sequences.
>
> **Honest Reporting Rule:**
> - **VERIFIED (Offline / Isolated Temp Directories Only):** Automated SQLite backup/recovery and rotation tests (`tests/backup_rotation_and_recovery_verification.test.ts`), automated uploads archive + manifest + `SHA256SUMS` bundle integration tests, and isolated database-to-uploads parity + tamper-rejection tests (`tests/backup_bundle_integration.test.ts`).
> - **NOT VERIFIED (Requires Provisioned Cloud Host):** Real Cloud Host backup and restore drills against `/var/lib/videorisk-staging/data` and `/var/lib/videorisk-staging/uploads`, real persistent-volume recovery and `docker restart -t 15` durability, and real authenticated media playback (`/api/media/token` -> `/uploads/...`) after a Cloud restore.

---

## 1. Backup Pairing, Consistency & Filesystem Contract

VideoRisk v2.0 splits persistent state across two host storage paths:
1. **SQLite Database (`/var/lib/videorisk-staging/data` -> `/app/data`)**: `videorisk.db`, plus active WAL/SHM sidecars (`videorisk.db-wal`, `videorisk.db-shm`).
2. **Uploaded & Derived Media (`/var/lib/videorisk-staging/uploads` -> `/app/uploads`)**: original uploaded videos (`videorisk_*.mp4`), thumbnails (`thumb_*.jpg`), `proxies/`, `frames/`, `ocr_frames/`, and any hidden/dotfile entries created inside the uploads tree.

### A. Cross-Store Consistency Requirements (Database + `uploads/`)
- **Why Live Online `.backup` Is NOT Pair-Consistent:** SQLite `sqlite3 .backup` / `SqliteStorageRepository.createBackup` (`VACUUM INTO`) produces an internally consistent SQLite file, but it does **not** lock or snapshot `/app/uploads`. While the container is running, HTTP uploads (`POST /api/uploads`), `JobOrchestrator` (`proxies/`, `frames/`, `ocr_frames/`), scan/account deletions (`DELETE /api/scans/:id`, `DELETE /api/auth/account`), or `RetentionService` cleanups can mutate `uploads/` and SQLite rows between the DB backup and the `tar` archive.
- **Checksums Do Not Prove Cross-Store Consistency:** Matching `SHA256SUMS` and `EXPECTED_UPLOADS.sha256` proves only bit-level integrity of each archived artifact individually—it does **not** prove the DB snapshot and `uploads.tar.gz` represent the same point in time.
- **Mandatory Quiescence Rule:** To guarantee a consistent database-and-uploads backup pair, **quiesce all application writes and file mutations** (`docker stop -t 15 videorisk-staging`) before taking the DB snapshot and keep the writer stopped until `uploads/` archiving completes. *(Platform assumption: the only live alternative without stopping the container is an atomic, crash-consistent multi-volume/subvolume snapshot provided by the Cloud Host storage layer capturing both volumes at the exact same instant; if that capability is unavailable or unverified, stopping the container is mandatory.)*

### B. Operating Conditions & Filesystem Assumptions
- **Execution Host:** Commands run on the **Cloud Host** (`sqlite3`, `tar`, `gzip`, `sha256sum`, `find`, `mountpoint`), **not** inside the slim `runner` container.
- **Single-Writer Constraint:** Deploy and restore strictly as `replicas: 1` on durable POSIX block storage (never NFS/SMB, which breaks SQLite WAL locking).
- **Same-Filesystem Atomicity (`rename(2)`):** POSIX `mv` is atomic **only within the same filesystem / mountpoint** and cannot `rename(2)` an active mountpoint directory (`EBUSY`). Before running a restore, verify whether `/var/lib/videorisk-staging/data` and `/var/lib/videorisk-staging/uploads` are on a shared host filesystem or separate block-volume mountpoints. When `${UPLOADS_HOST_DIR}` is a dedicated mountpoint:
  - Temporary extraction must be staged inside `${UPLOADS_HOST_DIR}/.uploads_restore_stage_${TS}` (on the same mount so final `mv` does not copy across filesystems).
  - The mount must have **minimum free space `>=` the uncompressed `uploads` archive footprint (plus >=10% headroom, i.e., `>= 2x` live usage during an in-place replacement)** because live files and staged extracted files temporarily coexist before cutover.
  - Because `rename(2)` cannot swap a mountpoint root atomically, replacing `${UPLOADS_HOST_DIR}` has a **non-atomic replacement window** after clearing existing entries and before moving staged entries into place; therefore **Rollback Case 2** relies strictly on a verified, intact `${SAFETY_DIR}/uploads.tar.gz` + `${SAFETY_DIR}/SHA256SUMS` outside the mountpoint.
- **Permissions:** Backup directories use mode `700`; `.db`, `uploads.tar.gz`, `manifest.json`, and `SHA256SUMS` use mode `600` (because SQLite stores `sessions.token` and user data). Runtime host data/upload volumes require UID/GID `1000:1000` (`node`).

---

## 2. Canonical Backup, Verification, Atomic Restore & Rollback Procedures

### 2A. Coordinated Backup Creation (Quiesced Maintenance Window)

Execute on the **Cloud Host** before Staging upgrades, schema migrations, or scheduled maintenance backups:

```bash
set -euo pipefail
TS=$(date -u +%Y%m%dT%H%M%SZ)
IMAGE_TAG=$(docker inspect -f '{{.Config.Image}}' videorisk-staging 2>/dev/null || echo 'stopped_or_unknown')
BACKUP_VERSION="staging_${TS}_$(printf '%s' "${IMAGE_TAG}" | tr '/:' '_')"
BACKUP_DIR="/var/backups/videorisk-staging/${BACKUP_VERSION}"
DATA_HOST_DIR="/var/lib/videorisk-staging/data"
UPLOADS_HOST_DIR="/var/lib/videorisk-staging/uploads"

mkdir -p "${BACKUP_DIR}/db_raw_copy"
chmod 700 "${BACKUP_DIR}" "${BACKUP_DIR}/db_raw_copy"

# 1. MANDATORY QUIESCENCE: Stop container cleanly (>=15s grace for SIGTERM drain) so
#    SQLite writes, JobOrchestrator, HTTP uploads, and RetentionService are all halted.
docker stop -t 15 videorisk-staging
if docker ps -q -f "name=^videorisk-staging$" | grep -q .; then
  echo "ERROR: videorisk-staging is still running; aborting to prevent skewed backup." >&2
  exit 1
fi

# 2. Capture cold SQLite .db + -wal + -shm sidecars as a raw fallback copy while stopped
cp -a "${DATA_HOST_DIR}/videorisk.db"* "${BACKUP_DIR}/db_raw_copy/"
chmod 600 "${BACKUP_DIR}/db_raw_copy/"* 2>/dev/null || true

# 3. Create standalone checkpointed SQLite snapshot from the quiesced database
sqlite3 "${DATA_HOST_DIR}/videorisk.db" ".backup '${BACKUP_DIR}/videorisk.db'"
chmod 600 "${BACKUP_DIR}/videorisk.db"

# 4. Record uploads inventory & archive ENTIRE uploads directory while container remains stopped
#    (tar archives subdirectories and hidden dotfiles inside uploads/ together)
(cd /var/lib/videorisk-staging && find uploads -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum > "${BACKUP_DIR}/EXPECTED_UPLOADS.sha256")
chmod 600 "${BACKUP_DIR}/EXPECTED_UPLOADS.sha256"
tar -czf "${BACKUP_DIR}/uploads.tar.gz" -C /var/lib/videorisk-staging uploads
chmod 600 "${BACKUP_DIR}/uploads.tar.gz"

# 5. Query schema version read-only & write metadata (no secrets)
SCHEMA_VERSION=$(sqlite3 -readonly "${BACKUP_DIR}/videorisk.db" "SELECT COALESCE(MAX(version), 0) FROM schema_migrations;")
cat > "${BACKUP_DIR}/manifest.json" <<EOF
{
  "backupVersion": "${BACKUP_VERSION}",
  "createdAtUtc": "${TS}",
  "environment": "staging",
  "quiescedWriter": true,
  "containerImage": "${IMAGE_TAG}",
  "schemaMigrationVersion": ${SCHEMA_VERSION},
  "envFileReference": "/etc/videorisk/staging.env (stored separately; secrets omitted)",
  "databaseSource": "${DATA_HOST_DIR}/videorisk.db",
  "uploadsSource": "${UPLOADS_HOST_DIR}",
  "includesWalShmColdCopy": true
}
EOF
chmod 600 "${BACKUP_DIR}/manifest.json"

# 6. Generate SHA-256 manifest over backup artifacts
(cd "${BACKUP_DIR}" && sha256sum videorisk.db uploads.tar.gz manifest.json EXPECTED_UPLOADS.sha256 > SHA256SUMS && chmod 600 SHA256SUMS)

# 7. Run full Section 2B integrity verification before restarting container (or after restarting if minimizing downtime)
# Restart container once archiving is complete: docker start videorisk-staging
```

### 2B. Integrity Verification (Read-Only Checks Before Any Restore)

Run against `${BACKUP_DIR}` before trusting a backup or modifying host volumes:

```bash
set -euo pipefail
# Requires BACKUP_DIR=/var/backups/videorisk-staging/<chosen_backup_version>
(cd "${BACKUP_DIR}" && sha256sum -c SHA256SUMS)
gzip -t "${BACKUP_DIR}/uploads.tar.gz"
tar -tzf "${BACKUP_DIR}/uploads.tar.gz" >/dev/null

test "$(sqlite3 -readonly "${BACKUP_DIR}/videorisk.db" "PRAGMA integrity_check;")" = "ok"
FK_VIOLATIONS=$(sqlite3 -readonly "${BACKUP_DIR}/videorisk.db" "PRAGMA foreign_key_check;")
test -z "${FK_VIOLATIONS}"

SCHEMA_VERSION=$(sqlite3 -readonly "${BACKUP_DIR}/videorisk.db" "SELECT COALESCE(MAX(version), 0) FROM schema_migrations;")
test "${SCHEMA_VERSION}" -ge 16

# Verify all 25 core tables required by src/server/services/backupManagerService.ts exist
TABLE_COUNT=$(sqlite3 -readonly "${BACKUP_DIR}/videorisk.db" "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('schema_migrations','users','sessions','password_resets','rate_limits','uploads','channel_profiles','scans','job_queue','reports','evidence','comparisons','usage_ledger','webhook_events','subscriptions','credit_transactions','channel_intelligence','stripe_payments','stripe_refunds','analytics_events','billing_audit_archive','video_fingerprints','detection_history','policy_versions','outcome_feedback');")
test "${TABLE_COUNT}" -eq 25
```

> Note: If `sqlite3` CLI is absent on the Cloud Host, run equivalent read-only SQLite checks via host Node 22 (`node:sqlite` `DatabaseSync`), or install `sqlite3` on the host.

#### Read-Only Database-to-`uploads/` Parity Verification (No Mutations)

After extracting `${BACKUP_DIR}/uploads.tar.gz` into a clean verification/staging directory (`UPLOADS_VERIFY_ROOT`, e.g. `${UPLOADS_STAGE_ROOT}/uploads`)—or against a quiesced restored host target—verify cross-store parity **strictly read-only** (zero writes, moves, or deletions to SQLite or `uploads/`):

```bash
# Strictly READ-ONLY parity check using Node 22 built-in node:sqlite (DatabaseSync, readOnly: true)
# Pass paths via args: node -e '...' "<db_path>" "<uploads_root_dir>"
node -e '
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const [dbPath, uploadsRoot] = process.argv.slice(1);
if (!dbPath || !uploadsRoot) {
  console.error("Usage: <db_path> <uploads_root_dir>");
  process.exit(2);
}

const resolvedUploadsRoot = path.resolve(uploadsRoot);
const db = new DatabaseSync(dbPath, { readOnly: true });

// 1. Collect all non-expired file paths referenced by active uploads and scans rows
const referencedRelPaths = new Set();
const mapToUploadsRelative = (rawPath) => {
  if (!rawPath || typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const norm = trimmed.replace(/\\\\/g, "/");
  const idx = norm.lastIndexOf("/uploads/");
  if (idx !== -1) return norm.slice(idx + "/uploads/".length).replace(/^\/+/, "");
  if (norm.startsWith("uploads/")) return norm.slice("uploads/".length).replace(/^\/+/, "");
  return path.basename(norm);
};

for (const row of db.prepare("SELECT file_path FROM uploads").all()) {
  const rel = mapToUploadsRelative(row.file_path);
  if (rel) referencedRelPaths.add(rel);
}

for (const row of db.prepare("SELECT video_path, thumbnail_path, proxy_path, metadata_json FROM scans").all()) {
  let mediaExpired = false;
  try {
    if (row.metadata_json) mediaExpired = JSON.parse(row.metadata_json)?.mediaExpired === true;
  } catch {}
  if (mediaExpired) continue; // Expired media rows intentionally had raw media cleaned by RetentionService
  for (const col of [row.video_path, row.thumbnail_path, row.proxy_path]) {
    const rel = mapToUploadsRelative(col);
    if (rel) referencedRelPaths.add(rel);
  }
}

// 2. Walk restored uploads tree read-only (skipping any temporary .uploads_restore_stage_* dir)
const diskFiles = new Set();
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".uploads_restore_stage_")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.isFile() || entry.isSymbolicLink()) {
      diskFiles.add(path.relative(resolvedUploadsRoot, full).split(path.sep).join("/"));
    }
  }
};
walk(resolvedUploadsRoot);

// 3. Report missing referenced files vs unreferenced/orphaned files separately (no changes made)
const missingFromDisk = [...referencedRelPaths].filter((rel) => !diskFiles.has(rel)).sort();
const orphanedOnDisk = [...diskFiles].filter((rel) => !referencedRelPaths.has(rel)).sort();

console.log(JSON.stringify({
  dbPath,
  uploadsRoot: resolvedUploadsRoot,
  referencedCount: referencedRelPaths.size,
  diskFileCount: diskFiles.size,
  missingFromDiskCount: missingFromDisk.length,
  missingFromDisk,
  orphanedOnDiskCount: orphanedOnDisk.length,
  orphanedOnDisk
}, null, 2));

db.close();
if (missingFromDisk.length > 0) process.exit(1);
' "${DB_STAGE}/videorisk.db" "${UPLOADS_STAGE_ROOT}/uploads"
```

- **Interpretation:**
  - `missingFromDisk` **must be `0`** (`exit 1` aborts before activation if an active `uploads` or non-expired `scans` row points to a missing file).
  - `orphanedOnDisk` is reported separately for operator review (for example, static allowlisted demo fixtures or unpurged temporary frame files in `frames/`/`ocr_frames/` prior to retention sweep) without modifying or deleting any file during verification.

### 2C. Synchronized Atomic Restore Procedure (Temp Stage -> Pre-Activation Verify -> Safe Swap)

Execute strictly in order on the **Cloud Host** during an authorized Staging recovery:

1. **Quiesce Running Container**:
   ```bash
   docker stop -t 15 videorisk-staging || true
   if docker ps -q -f "name=^videorisk-staging$" | grep -q .; then
     echo "ERROR: Stop videorisk-staging completely before restore." >&2
     exit 1
   fi
   ```
2. **Verify Target Backup Bundle Before Touching Host Volumes**:
   Run **all checks in Section 2B** against `${BACKUP_DIR}` cleanly before continuing.
3. **Preserve Previous Working State First (`SAFETY_DIR`)**:
   Keep the existing database, WAL/SHM sidecars, and full `uploads/` (including hidden files) intact in `${SAFETY_DIR}` until post-restore verification passes. Explicitly verify source database existence and **never** suppress real `cp` failures (`|| true` is forbidden because disk-full, permission, or I/O errors must abort before any live storage changes occur):
   ```bash
   set -euo pipefail
   TS=$(date -u +%Y%m%dT%H%M%SZ)
   DATA_HOST_DIR="/var/lib/videorisk-staging/data"
   UPLOADS_HOST_DIR="/var/lib/videorisk-staging/uploads"
   SAFETY_DIR="/var/backups/videorisk-staging/pre_restore_${TS}"

   # Verify source DB exists cleanly BEFORE creating/trusting SAFETY_DIR
   # (If recovering into a brand-new empty volume with zero pre-existing DB, set ALLOW_EMPTY_PRE_RESTORE_DB=true intentionally.)
   if [ ! -f "${DATA_HOST_DIR}/videorisk.db" ] && [ "${ALLOW_EMPTY_PRE_RESTORE_DB:-false}" != "true" ]; then
     echo "ERROR: Expected active database missing at ${DATA_HOST_DIR}/videorisk.db; aborting before modifying live volumes." >&2
     exit 1
   fi
   test -d "${UPLOADS_HOST_DIR}"

   mkdir -p "${SAFETY_DIR}/data"
   chmod 700 "${SAFETY_DIR}" "${SAFETY_DIR}/data"

   if [ -f "${DATA_HOST_DIR}/videorisk.db" ]; then
     cp -a "${DATA_HOST_DIR}/videorisk.db" "${SAFETY_DIR}/data/videorisk.db"
     for sidecar in "${DATA_HOST_DIR}/videorisk.db-wal" "${DATA_HOST_DIR}/videorisk.db-shm"; do
       if [ -e "${sidecar}" ]; then
         cp -a "${sidecar}" "${SAFETY_DIR}/data/"
       fi
     done
     chmod 600 "${SAFETY_DIR}/data/"*
     test -f "${SAFETY_DIR}/data/videorisk.db"
   fi

   tar -czf "${SAFETY_DIR}/uploads.tar.gz" -C /var/lib/videorisk-staging uploads
   chmod 600 "${SAFETY_DIR}/uploads.tar.gz"
   gzip -t "${SAFETY_DIR}/uploads.tar.gz"
   (cd "${SAFETY_DIR}" && find data uploads.tar.gz -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum > SHA256SUMS && chmod 600 SHA256SUMS)
   ```
4. **Restore Into Same-Filesystem Temporary Locations & Verify Before Activation**:
   - Stage the DB on the **same filesystem** as `${DATA_HOST_DIR}/videorisk.db` so final activation uses an atomic POSIX `rename(2)`.
   - Stage `uploads/` into a clean temporary directory on the **same filesystem** as `${UPLOADS_HOST_DIR}`:
     - When `${UPLOADS_HOST_DIR}` is **not** a dedicated mountpoint (`! mountpoint -q`), stage outside `${UPLOADS_HOST_DIR}` at `/var/lib/videorisk-staging/.uploads_restore_stage_${TS}`.
     - When `${UPLOADS_HOST_DIR}` **is** a dedicated block-volume mountpoint (`mountpoint -q`), stage inside `${UPLOADS_HOST_DIR}/.uploads_restore_stage_${TS}` so final moves stay on the same filesystem. Check free space on `${UPLOADS_HOST_DIR}` beforehand so available space satisfies **`>=` uncompressed archive size + 10% headroom** (effectively **`>= 2x` live uploads usage** while live files and staged files coexist prior to Step 5c).
   - Run the Section 2B SQLite integrity checks AND the **Section 2B Read-Only Database-to-`uploads/` Parity Verification** against `${DB_STAGE}/videorisk.db` and `${UPLOADS_STAGE_ROOT}/uploads` before touching live volumes.
   ```bash
   set -euo pipefail
   # a. Stage & verify SQLite DB inside DATA_HOST_DIR (same filesystem as live videorisk.db)
   DB_STAGE="${DATA_HOST_DIR}/.restore_stage_${TS}"
   mkdir -p "${DB_STAGE}"
   chmod 700 "${DB_STAGE}"
   cp -p "${BACKUP_DIR}/videorisk.db" "${DB_STAGE}/videorisk.db"
   chmod 600 "${DB_STAGE}/videorisk.db"
   chown 1000:1000 "${DB_STAGE}/videorisk.db"

   test "$(sqlite3 -readonly "${DB_STAGE}/videorisk.db" "PRAGMA integrity_check;")" = "ok"
   test -z "$(sqlite3 -readonly "${DB_STAGE}/videorisk.db" "PRAGMA foreign_key_check;")"
   test "$(sqlite3 -readonly "${DB_STAGE}/videorisk.db" "SELECT COALESCE(MAX(version), 0) FROM schema_migrations;")" -ge 16

   # b. Stage & verify uploads archive on the same filesystem as target uploads directory
   if mountpoint -q "${UPLOADS_HOST_DIR}"; then
     UPLOADS_IS_MOUNTPOINT=true
     UPLOADS_STAGE_ROOT="${UPLOADS_HOST_DIR}/.uploads_restore_stage_${TS}"
     ARCHIVE_UNCOMPRESSED_KB=$(gzip -l "${BACKUP_DIR}/uploads.tar.gz" | awk 'NR==2 {printf "%.0f", ($2 + 1023) / 1024}')
     UPLOADS_AVAIL_KB=$(df -Pk "${UPLOADS_HOST_DIR}" | awk 'NR==2 {print $4}')
     REQUIRED_KB=$(( ARCHIVE_UNCOMPRESSED_KB + (ARCHIVE_UNCOMPRESSED_KB / 10) + 1024 ))
     if [ "${UPLOADS_AVAIL_KB}" -lt "${REQUIRED_KB}" ]; then
       echo "ERROR: Insufficient free space on dedicated uploads mount (${UPLOADS_AVAIL_KB} KB available < ${REQUIRED_KB} KB required for coexisting live + staged uploads)." >&2
       exit 1
     fi
   else
     UPLOADS_IS_MOUNTPOINT=false
     UPLOADS_STAGE_ROOT="/var/lib/videorisk-staging/.uploads_restore_stage_${TS}"
   fi
   mkdir -p "${UPLOADS_STAGE_ROOT}"
   chmod 700 "${UPLOADS_STAGE_ROOT}"
   tar -xzf "${BACKUP_DIR}/uploads.tar.gz" -C "${UPLOADS_STAGE_ROOT}"
   test -d "${UPLOADS_STAGE_ROOT}/uploads"
   if [ -f "${BACKUP_DIR}/EXPECTED_UPLOADS.sha256" ]; then
     (cd "${UPLOADS_STAGE_ROOT}" && sha256sum -c "${BACKUP_DIR}/EXPECTED_UPLOADS.sha256")
   fi
   chown -R 1000:1000 "${UPLOADS_STAGE_ROOT}/uploads"

   # c. Run Section 2B Read-Only DB-to-uploads Parity Verification against ${DB_STAGE}/videorisk.db and ${UPLOADS_STAGE_ROOT}/uploads before Step 5!
   ```
5. **Activate Verified Database & Uploads (Atomic Same-FS DB Swap + Hidden-File-Safe Uploads Replacement)**:
   > **Dedicated Mount Non-Atomic Window:** On a dedicated mountpoint (`UPLOADS_IS_MOUNTPOINT=true`), Step 5c deletes live entries (`find ... -exec rm -rf -- {} +`) **before** moving staged entries into `${UPLOADS_HOST_DIR}`, because POSIX `rename(2)` cannot swap a mountpoint root. Throughout this window, live data is no longer in `.uploads_prev_${TS}`—keep `${SAFETY_DIR}/uploads.tar.gz` and `${SAFETY_DIR}/SHA256SUMS` intact off-mount for **Rollback Case 2**.
   ```bash
   set -euo pipefail
   # a. Quarantine previous DB + -wal/-shm sidecars inside same volume BEFORE activating staged DB
   DB_PREV="${DATA_HOST_DIR}/.pre_restore_db_${TS}"
   mkdir -p "${DB_PREV}" && chmod 700 "${DB_PREV}"
   for f in "${DATA_HOST_DIR}/videorisk.db" "${DATA_HOST_DIR}/videorisk.db-wal" "${DATA_HOST_DIR}/videorisk.db-shm"; do
     [ -e "${f}" ] && mv "${f}" "${DB_PREV}/"
   done

   # b. Atomic same-filesystem replacement of videorisk.db (no stale -wal/-shm left behind)
   mv -f "${DB_STAGE}/videorisk.db" "${DATA_HOST_DIR}/videorisk.db"
   rmdir "${DB_STAGE}"
   chown 1000:1000 "${DATA_HOST_DIR}/videorisk.db"
   chmod 600 "${DATA_HOST_DIR}/videorisk.db"

   # c. Hidden-file-safe uploads replacement (never use `rm -rf uploads/*`)
   if [ "${UPLOADS_IS_MOUNTPOINT}" = "false" ]; then
     # Single-parent-FS atomic directory swap preserving previous working tree outside /app/uploads
     mv "${UPLOADS_HOST_DIR}" "/var/lib/videorisk-staging/.uploads_prev_${TS}"
     mv "${UPLOADS_STAGE_ROOT}/uploads" "${UPLOADS_HOST_DIR}"
     rmdir "${UPLOADS_STAGE_ROOT}"
   else
     # Dedicated mountpoint (non-atomic window between clear and move; recovery relies on verified SAFETY_DIR/uploads.tar.gz):
     # Remove all entries including hidden dotfiles except our temporary stage dir, then move all staged entries (including hidden files) in.
     find "${UPLOADS_HOST_DIR}" -mindepth 1 -maxdepth 1 ! -name ".uploads_restore_stage_${TS}" -exec rm -rf -- {} +
     find "${UPLOADS_STAGE_ROOT}/uploads" -mindepth 1 -maxdepth 1 -exec mv -t "${UPLOADS_HOST_DIR}" -- {} +
     rmdir "${UPLOADS_STAGE_ROOT}/uploads" "${UPLOADS_STAGE_ROOT}"
   fi
   chown 1000:1000 "${DATA_HOST_DIR}" "${UPLOADS_HOST_DIR}"

   # d. Final pre-boot integrity check on active DB path
   test "$(sqlite3 -readonly "${DATA_HOST_DIR}/videorisk.db" "PRAGMA integrity_check;")" = "ok"
   ```
6. **Start Container, Verify Consistency & Clean Up Temporary Quarantine Only After Pass**:
   - Recreate/start single-replica `videorisk-staging` container mounting `${DATA_HOST_DIR}:/app/data` and `${UPLOADS_HOST_DIR}:/app/uploads`.
   - Verify `/api/health/liveness` (`200`), `/api/health/readiness` (`200`, `checks.database.status === "healthy"`, `checks.storage.status === "healthy"`), user login, scan history, credit balance, and `/api/media/token` playback of restored media.
   - **Only after all checks pass**, remove temporary in-volume quarantine directories (`rm -rf "${DB_PREV}" "/var/lib/videorisk-staging/.uploads_prev_${TS}"`), while keeping `${SAFETY_DIR}` under `/var/backups/videorisk-staging/`.

### 2D. Rollback & Failure Handling

- **Case 1 — Failure Before Activation (Steps 2, 3, or 4 fail):**
  - Abort immediately without touching live `videorisk.db*` or `uploads/`.
  - Remove incomplete temporary directories (`rm -rf "${DB_STAGE:-}" "${UPLOADS_STAGE_ROOT:-}"`).
  - Original working DB and `uploads/` remain completely intact; start previous container if needed (`docker start videorisk-staging`).
- **Case 2 — Failure During Activation or Post-Restore Verification (Step 5 or 6 fails):**
  1. Immediately stop the container: `docker stop -t 15 videorisk-staging || true`.
  2. Never leave a half-restored DB running against unmatched `uploads/`.
  3. **Restore previous DB state:**
     - If `${DB_PREV}` still exists cleanly on the volume: move any failed `videorisk.db*` aside and restore all files (`.db`, and matching `.db-wal`/`.db-shm` as an exact set) from `${DB_PREV}` back to `${DATA_HOST_DIR}/`.
     - Otherwise, verify `${SAFETY_DIR}/SHA256SUMS` (`sha256sum -c`), stage `${SAFETY_DIR}/data/videorisk.db` via a temporary same-FS directory + atomic `mv` (and copy matching cold `-wal`/`-shm` sidecars from `${SAFETY_DIR}/data/` **only** as an exact set if cold-copied together, never mixing WAL/SHM across snapshots).
  4. **Restore previous `uploads/` state:**
     - If `/var/lib/videorisk-staging/.uploads_prev_${TS}` exists (non-mountpoint swap): move broken `uploads` aside cleanly and `mv "/var/lib/videorisk-staging/.uploads_prev_${TS}" "${UPLOADS_HOST_DIR}"`.
     - Otherwise (mandatory for dedicated mountpoints where Step 5c cleared live entries non-atomically): first verify `(cd "${SAFETY_DIR}" && sha256sum -c SHA256SUMS)` and `gzip -t "${SAFETY_DIR}/uploads.tar.gz"`, clear partial/failed entries using `find "${UPLOADS_HOST_DIR}" -mindepth 1 -maxdepth 1 ! -name '.uploads_restore_stage_*' -exec rm -rf -- {} +`, stage/extract `${SAFETY_DIR}/uploads.tar.gz` (confirming sufficient free space on the mountpoint for temporary stage + restored tree if staging inside `${UPLOADS_HOST_DIR}`, or clear first after `sha256sum -c` + `gzip -t` pass before extracting directly into `${UPLOADS_HOST_DIR}` if mount space is tight), and restore permissions cleanly.
  5. Enforce `chown -R 1000:1000 "${DATA_HOST_DIR}" "${UPLOADS_HOST_DIR}"`, verify DB-to-uploads parity read-only, start the previous known-good image tag (`videorisk:staging-<previous-sha>`), confirm `/api/health/readiness` returns `200`, and replay any missed Stripe Test Mode webhooks from Stripe Dashboard.

---

## 3. Backup & Restore Test Cases

### BR-01: Quiesced Consistent Database Backup (SQLite `.db` + WAL/SHM + `manifest.json`)
- **Objective:** Verify backup stops active writers (`docker stop -t 15`), preserves cold WAL/SHM sidecars cleanly, and produces a standalone verified SQLite snapshot aligned with `uploads/` at the exact same stopped point in time.
- **Preconditions:** Staging container running with at least 1 registered user, 1 completed scan, and 1 billing/credit row.
- **Execution:** Run Steps 1–3 and Step 5 of **Section 2A** on the Cloud Host (`docker stop -t 15` -> cold `db_raw_copy` -> `.backup` -> `manifest.json`). Note explicitly that live `sqlite3 .backup` without stopping the container would leave a split-time window against `uploads/` and does **not** satisfy paired DB+uploads consistency.
- **Expected Result:** Container stops cleanly; `${BACKUP_DIR}/db_raw_copy/` captures cold `.db*` files; `${BACKUP_DIR}/videorisk.db` and `manifest.json` (`quiescedWriter: true`) created with mode `600`.
- **Evidence Required:** Stopped container confirmation + `ls -la "${BACKUP_DIR}"` output + redacted `manifest.json` contents.
- **Current Status:** `NOT VERIFIED` (Real Cloud Host drill pending; offline isolated `SqliteStorageRepository.createBackup`, `verifyBackupIntegrity`, and `manifest.json` metadata contract **`VERIFIED`** in `tests/backup_rotation_and_recovery_verification.test.ts` and `tests/backup_bundle_integration.test.ts`).

### BR-02: Complete Uploads Directory Backup (Within Same Quiesced Window)
- **Objective:** Verify every file, subdirectory, and hidden entry under `/var/lib/videorisk-staging/uploads` is archived cleanly while the writer container remains stopped from `BR-01`.
- **Execution:** Run Step 4 of **Section 2A** (`EXPECTED_UPLOADS.sha256` with null-delimited `find -print0 | xargs -0 -r`, `tar -czf uploads.tar.gz`) before restarting the container. Confirm archive listing (`tar -tzf "${BACKUP_DIR}/uploads.tar.gz"`) includes source video (`videorisk_*.mp4`), thumbnail (`thumb_*.jpg`), `proxies/`, `frames/`, `ocr_frames/`, and any hidden dotfiles matching `scans` rows.
- **Expected Result:** Archive succeeds with exit `0`, mode `600`, and 100% file parity against `EXPECTED_UPLOADS.sha256` with zero concurrent file writes during archiving.
- **Evidence Required:** File count parity (`tar -tzf` vs `find uploads -type f | wc -l`) and archive size.
- **Current Status:** `NOT VERIFIED` (Real Cloud Host drill pending; offline isolated `uploads/` `tar.gz` archiving, `EXPECTED_UPLOADS.sha256`, nested directories, and hidden dotfile preservation **`VERIFIED`** in `tests/backup_bundle_integration.test.ts`).

### BR-03: Backup Integrity & Schema Verification
- **Objective:** Confirm all integrity, foreign key, archive, 25-table, migration version, and SHA-256 verification checks pass read-only before relying on a backup.
- **Execution:** Run **Section 2B** on the Cloud Host (`sha256sum -c SHA256SUMS`, `gzip -t`, `tar -tzf >/dev/null`, `PRAGMA integrity_check` === `ok`, `PRAGMA foreign_key_check` empty, `schema_migrations >= 16`, `25` required tables). Note that `SHA256SUMS` passing proves artifact integrity only; pair consistency comes from `BR-01`/`BR-02` quiescence (`quiescedWriter: true`).
- **Expected Result:** `SHA256SUMS` prints `OK` for every file; SQLite integrity and schema checks pass; archive test exits `0`.
- **Evidence Required:** Full CLI output of **Section 2B** checks.
- **Current Status:** `NOT VERIFIED` (Real Cloud Host drill pending; offline SQLite integrity/FK/25-table/migration checks, bundle `SHA256SUMS` + `gzip -t` + `tar -tzf`, and isolated DB-to-uploads parity **`VERIFIED`** in `tests/backup_rotation_and_recovery_verification.test.ts` and `tests/backup_bundle_integration.test.ts`).

### BR-04: Negative / Corruption & Safety Rejection Checks
- **Objective:** Verify corrupted, truncated, or schema-incomplete backups fail closed in temporary staging before overwriting live volumes.
- **Steps (on temporary copy in `/tmp` — NEVER against live Staging volumes):**
  1. Copy `${BACKUP_DIR}` to `/tmp/vr_corrupt_test` and corrupt a byte in `videorisk.db` and `uploads.tar.gz`.
  2. Verify `sha256sum -c SHA256SUMS`, `PRAGMA integrity_check`, and `gzip -t` reject the tampered copy with non-zero exit codes (matching Section `2C` Step 2/4 fail-closed abort before activation).
  3. Verify `SqliteStorageRepository.restoreBackup` / `backupManagerService.verifyRecoveryFromBackup` refuses symlinks, non-regular files, missing required tables (`25` core tables), migration `< 16`, and live `videorisk.db` overwrite targets during automated checks.
- **Expected Result:** Every integrity gate fails closed cleanly; zero mutations occur on live data (Rollback Case 1 leaves active volumes untouched).
- **Evidence Required:** Non-zero exit codes / explicit rejection error logs from `/tmp` test run (plus offline isolated verification in `tests/backup_rotation_and_recovery_verification.test.ts` and `tests/backup_bundle_integration.test.ts`).
- **Current Status:** `NOT VERIFIED` on Cloud Host (Offline isolated corruption, missing `manifest.json`/`SHA256SUMS`, missing referenced media parity failure, and original-artifact safety **`VERIFIED`** in `tests/backup_rotation_and_recovery_verification.test.ts` and `tests/backup_bundle_integration.test.ts`; host CLI negative check on live Staging backup **`NOT VERIFIED`**).

### BR-05: Synchronized Atomic Restore & Hidden-File Safety Drill
- **Objective:** Prove synchronized recovery via temporary-staging verification, same-filesystem atomic DB swap, and hidden-file-safe `uploads/` replacement restores both DB state and `uploads/` cleanly (including a hidden test dotfile inside `uploads/`), and verify Rollback Case 2 if startup fails.
- **Preconditions:** Verified quiesced backup bundle from `BR-01`–`BR-03` (`BACKUP_DIR`). Staging drill window authorized (never run on Production).
- **Execution (follow Section 2C & Section 2D strictly on Cloud Host):**
  1. Record row counts (`users`, `scans`, `reports`, `uploads`, `credit_transactions`, `webhook_events`) and uploaded media filenames prior to mutation.
  2. Stop container (`docker stop -t 15 videorisk-staging`).
  3. Simulate post-backup loss/mutation (e.g., insert a disposable post-backup marker row, add/delete an upload file and a hidden `.drill_marker` dotfile inside `uploads/` **only after backup verification**).
  4. Execute **Section 2C Steps 2–6** strictly in order (verify `BACKUP_DIR` -> capture `SAFETY_DIR` preserving previous DB/WAL/SHM and `uploads/` -> extract & verify inside same-FS temp staging directories -> atomically activate DB via same-FS `mv` -> replace `uploads/` cleanly removing/moving hidden dotfiles without `rm -rf .../*` -> boot & verify -> remove `.uploads_prev_*` / `.pre_restore_db_*` only after pass).
  5. Confirm no stale post-backup marker rows or stray `.drill_marker` hidden files remain, and confirm `SAFETY_DIR` stays intact under `/var/backups/videorisk-staging/`.
- **Expected Result:** Restored DB + `uploads/` match pre-drill backup checksums (`EXPECTED_UPLOADS.sha256`) 100%; stale WAL pages are NOT replayed; hidden files handled cleanly; previous state was preserved throughout verification.
- **Evidence Required:** Pre-restore `SAFETY_DIR` `SHA256SUMS`, Section 2C verification output, and post-restore `sha256sum -c EXPECTED_UPLOADS.sha256` output.
- **Current Status:** `NOT VERIFIED` (Real Cloud Host volume swap, mountpoint non-atomic window, and Rollback Case 2 drill pending; isolated temp-directory SQLite + uploads extraction, hidden dotfile survival, and read-only DB-to-uploads parity **`VERIFIED`** in `tests/backup_bundle_integration.test.ts`).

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

## 4. Recovery Sign-Off & Evidence Log

| Test ID | Scope | Offline Isolated CI Status | Live Cloud Host Drill Status | Evidence Recorded |
| :--- | :--- | :--- | :--- | :--- |
| `BR-01` | Quiesced SQLite `.db` + WAL/SHM + `manifest.json` Backup | **`VERIFIED`** (`tests/backup_rotation_and_recovery_verification.test.ts`, `tests/backup_bundle_integration.test.ts`) | **`NOT VERIFIED`** (Real Cloud Host backup pending) | Pending host quiesced backup run |
| `BR-02` | Full `uploads/` Directory Archive (`proxies/`, `frames/`, `ocr_frames/`, hidden dotfiles) | **`VERIFIED`** (Isolated temp archive + `EXPECTED_UPLOADS.sha256` in `tests/backup_bundle_integration.test.ts`) | **`NOT VERIFIED`** (Real host `uploads/` backup pending) | Pending host `tar -tzf` parity |
| `BR-03` | `SHA256SUMS` + Integrity + FK + Schema `>= 16` (25 tables) + DB-to-Uploads Parity | **`VERIFIED`** (Isolated bundle precheck + read-only DB-to-uploads parity in `tests/backup_bundle_integration.test.ts`) | **`NOT VERIFIED`** (Real host verification log pending) | Pending host verification log |
| `BR-04` | Tamper / Missing-Artifact / Missing-Media Rejection Before Activation | **`VERIFIED`** (Isolated DB, archive, manifest, checksum, and parity failure safety tests) | **`NOT VERIFIED`** (Real host `/tmp` tamper check pending) | Pending host `/tmp` tamper check |
| `BR-05` | Temp-Staged Atomic DB + Hidden-File-Safe `uploads/` Restore & Rollback | **`VERIFIED`** (Isolated temp DB + uploads extraction + hidden dotfile + non-destructive orphan report) | **`NOT VERIFIED`** (Real persistent-volume recovery pending) | Pending host restore drill |
| `BR-06` | Container Restart & Authenticated Media Playback (`/api/media/token`) | **`NOT VERIFIED`** (Requires live container & HTTP media playback) | **`NOT VERIFIED`** (Real container restart & playback pending) | Pending post-restore HTTP/media proof |

> **Drill Sign-Off Criterion:** Staging backup and restore readiness may only be marked **`VERIFIED`** once `BR-01` through `BR-06` have all passed on the target Cloud Staging host (including persistent-volume recovery, `docker restart -t 15`, and authenticated media playback) and all six evidence rows above are populated with timestamped operator logs.
