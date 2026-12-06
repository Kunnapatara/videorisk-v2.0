# VideoRisk v2.0 — DigitalOcean Staging Provisioning Preparation

> **OPERATION BOUNDARY — PREPARE ONLY (NO PAID RESOURCE CREATION):**
> This document prepares the architecture specification, host templates, mount-guard design, security controls, backup/restore procedures, cost worksheet, and real-host verification checklist for deploying **VideoRisk v2.0 Staging** on **DigitalOcean (`SGP1` — Singapore)**.
>
> **Strict Prohibition Notice:** Creating this document does **NOT** authorize or execute Droplet creation, Block Volume provisioning, Spaces bucket creation, Snapshot creation, Reserved IPv4 reservation, domain registration, payment, secret generation, or application deployment. All real-host checks remain **`NOT VERIFIED`** until a separately approved provisioning operation is completed and verified on the live host.

---

## 0. Baseline Verification & Repository Alignment

### Verified GitHub & CI Baseline
| Item | Verified Value | Status |
| :--- | :--- | :--- |
| **Repository** | `https://github.com/Kunnapatara/videorisk-v2.0` | `VERIFIED FROM REPOSITORY` |
| **Branch** | `main` | `VERIFIED FROM REPOSITORY` |
| **Latest Verified Commit SHA** | `def26e48f23fd8c810b8072e6fdd0b1f10883c2d` (`2026-12-05T15:07:33Z`, `"docs: update staging baseline and enhance preflight tooling"`) | `VERIFIED FROM OFFICIAL PROVIDER DOCUMENTATION` (Live GitHub API) |
| **CI Run #11** | Workflow `.github/workflows/ci.yml` (Run ID `47534372003`) — `status: completed`, `conclusion: success` on `head_sha: def26e48f23fd8c810b8072e6fdd0b1f10883c2d` (`2026-12-05T15:13:46Z`) | `VERIFIED FROM OFFICIAL PROVIDER DOCUMENTATION` (Live GitHub API) |

### Inspected Repository Files & Identified Gaps vs. Approved DigitalOcean Architecture
Inspected read-only: `Dockerfile`, `.dockerignore`, `package.json`, `.env.example`, `.github/workflows/ci.yml`, `server.ts`, `src/server/routes/api.ts`, `src/server/storage/sqliteStorage.ts`, `src/server/services/retentionService.ts`, `src/server/config/environment.ts`, `scripts/staging-preflight.ts`, `scripts/validate-env.ts`, `docs/STAGING_DEPLOYMENT_RUNBOOK.md`, `docs/STAGING_READINESS_CHECKLIST.md`, `docs/BACKUP_RESTORE_TEST_PLAN.md`, and `docs/DEPLOYMENT_AND_HOSTING.md`.

Differences identified between the current repository and the approved DigitalOcean Staging target (documented here without altering existing files under the ADD-ONLY rule):

1. **Documentation Baseline Header Lag (`VERIFIED FROM REPOSITORY`):**
   - `docs/STAGING_DEPLOYMENT_RUNBOOK.md` (L3) and `docs/STAGING_READINESS_CHECKLIST.md` (L5) headers still cite an earlier SHA (`bdbd6c4f680baadbfe19febad2103a753b4b9838` / Run #9), whereas `main` HEAD and CI Run #11 are verified at `def26e48f23fd8c810b8072e6fdd0b1f10883c2d`. Always build/tag Staging from the verified target SHA (`def26e48f23fd8c810b8072e6fdd0b1f10883c2d` or newer CI-passing commit).
2. **Missing Host-Level Operational Assets in Repo (`VERIFIED FROM REPOSITORY`):**
   - The repository contains `Dockerfile`, `docs/`, and `scripts/` but intentionally omits `docker-compose.yml`, `systemd` mount-guard service units, host Nginx/Caddy TLS configurations, and DigitalOcean Spaces encrypted backup sync scripts. Templates for these host-level configurations are provided in Sections **B**, **C**, **D**, and **E** below.
3. **Separate Dedicated Mountpoint Behavior During Restore (`VERIFIED FROM REPOSITORY`):**
   - Because `/var/lib/videorisk-staging/data` (10 GiB Volume) and `/var/lib/videorisk-staging/uploads` (60 GiB Volume) are independent Block Volumes (`mountpoint -q` returns `true`), `docs/BACKUP_RESTORE_TEST_PLAN.md` (Sec. 1B & Sec. 2C Step 4b/5c) enforces two operational constraints:
     - Same-filesystem temporary restore staging (`.uploads_restore_stage_<TS>`) resides inside `/var/lib/videorisk-staging/uploads`, requiring **free space >= uncompressed backup archive + 10% headroom (~2x live uploads usage)**. On a `60 GiB` Uploads Volume, active uploads should remain **`<= 27 GiB`** (or expand the Block Volume before restoring).
     - `SAFETY_DIR` (`/var/backups/videorisk-staging/pre_restore_<TS>`) must sit **off-mount** on the Droplet's `80 GiB` local OS NVMe disk so Rollback Case 2 remains intact during the dedicated-mountpoint replacement window.
4. **DigitalOcean Automated Droplet Backups Exclude Block Volumes (`VERIFIED FROM OFFICIAL PROVIDER DOCUMENTATION`):**
   - DigitalOcean Automated Droplet Backups cover the Droplet's root OS disk **only** and explicitly exclude attached Block Storage Volumes. Therefore, database and upload protection relies on quiesced host-level backups (`BACKUP_RESTORE_TEST_PLAN.md` Sec. 2A) + client-side encryption to DigitalOcean Spaces + quiesced DO Volume Snapshots.
5. **Host Tooling Dependency (`VERIFIED FROM REPOSITORY`):**
   - The `Dockerfile` `runner` stage omits `tsx`, `typescript`, `scripts/`, `src/`, `sqlite3`, and `jq`. The Staging Cloud Host must have Docker Engine, `sqlite3`, `tar`, `gzip`, `sha256sum`, `jq`, and Node.js `>= 22` (for running `npm run validate:env`, `npm run preflight:staging`, and `npm run verify:stripe:e2e -- --preflight-only` from a host checkout before launching the container).

---

## A. DigitalOcean Resource Specification

> **SKU Verification Rule:** Do **not** assume a specific Droplet SKU is in stock in `sgp1` at checkout time without verifying availability in the DigitalOcean Control Panel or read-only catalog (`doctl compute size list`) immediately prior to purchase.

| Component | Proposed Specification | DigitalOcean Slug / Identifier (`VERIFIED FROM OFFICIAL PROVIDER DOCUMENTATION`) | Lifecycle & Role Separation |
| :--- | :--- | :--- | :--- |
| **Region** | Singapore | `sgp1` | Nearest DigitalOcean datacenter to Thailand (~30–50 ms typical RTT; no native DO Thailand region exists). |
| **Operating System** | Ubuntu 24.04 LTS (x64) | `ubuntu-24-04-x64` | Long-term support Linux host OS for Docker Engine, systemd mount guard, and host reverse proxy. |
| **Compute Droplet (Primary Target)** | Basic **Premium AMD**, 2 shared vCPU, 4 GiB RAM, **80 GiB local NVMe SSD**, 4,000 GiB transfer allowance | `s-2vcpu-4gb-amd` (~$28.00/mo) *(Fallback: `s-2vcpu-4gb-intel` ~$28.00/mo, or Regular `s-2vcpu-4gb` ~$24.00/mo if Premium NVMe unavailable in `sgp1`)* | Runs OS, Docker Engine, reverse proxy, single `videorisk-staging` container (`replicas: 1`), host repo checkout, and temporary `/var/backups/videorisk-staging` staging/safety files. **80 GiB local disk is NOT used for persistent app DB or uploads.** |
| **Data Block Volume (Attached)** | **10 GiB** SSD Block Storage Volume (`ext4`) | Network-attached DO Volume (`sgp1`, $0.10/GiB-mo = $1.00/mo) | Mounted at `/var/lib/videorisk-staging/data` -> container `/app/data`. Holds `videorisk.db`, `-wal`, `-shm` exclusively. Independent from Droplet rebuilds and isolated from upload disk exhaustion. |
| **Uploads Block Volume (Attached)** | **60 GiB** SSD Block Storage Volume (`ext4`) | Network-attached DO Volume (`sgp1`, $0.10/GiB-mo = $6.00/mo) | Mounted at `/var/lib/videorisk-staging/uploads` -> container `/app/uploads`. Holds source videos (`<= 500 MB`), thumbnails (`<= 10 MB`), `proxies/`, `frames/`, `ocr_frames/`. |
| **Reserved IPv4** | 1x Static External IPv4 (`sgp1`) | DigitalOcean Reserved IPv4 ($0.00/mo while assigned to active Droplet; $5.00/mo / $0.01/hr if unassigned) | Bound to the Staging Droplet and mapped to DNS `A` record (`staging.<domain>`). |
| **Cloud Firewall** | 1x Stateful Edge Firewall | DigitalOcean Cloud Firewall ($0.00/mo) | Enforces ingress allowlist (`22/tcp` admin CIDR only, `80/tcp`, `443/tcp`) and drops `3000/tcp` before reaching the VM. |
| **Off-Host Backup Storage** | DigitalOcean Spaces (`sgp1`, 250 GiB + 1 TiB transfer base tier) | DO Spaces S3-compatible bucket ($5.00/mo flat base) | **Encrypted off-host backup bundle archive ONLY.** Never mounted or used as live SQLite/Multer storage. |
| **Volume Snapshots** | Manual / scheduled quiesced snapshots of Data (10 GiB) & Uploads (60 GiB) Volumes | DO Volume Snapshots ($0.06/GiB-mo of stored data) | Captured while `videorisk-staging` is stopped (`docker stop -t 15`) so Data and Uploads snapshots represent a consistent point in time. |

### Local Droplet Disk vs. Attached Block Storage Volumes
- **Local Droplet Disk (`80 GiB` NVMe on `s-2vcpu-4gb-amd`):** Tied to the Droplet instance. Holds `/`, Ubuntu 24.04 packages, Docker images/overlay2 (`/var/lib/docker`), `/etc/videorisk/staging.env`, `/etc/nginx` or `/etc/caddy`, host repository checkout (for `validate:env` & `preflight:staging`), and `/var/backups/videorisk-staging` (off-mount `SAFETY_DIR` and local backup staging prior to encryption + Spaces upload).
- **Attached Block Volumes (`10 GiB` Data + `60 GiB` Uploads):** Independent persistent storage objects in `sgp1`. Survive Droplet replacement, OS upgrades, and container recreation, and keep SQLite WAL I/O isolated from `uploads/` capacity pressure.

---

## B. Network and Security Configuration

### 1. Port & Firewall Matrix
| Port / Protocol | DigitalOcean Cloud Firewall (Edge) | Host `ufw` Firewall | Docker Container Bind | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| **`22/tcp` (SSH)** | **ALLOW** strictly from `<ADMIN_PUBLIC_IP>/32` (or VPN CIDR) | **ALLOW** from `<ADMIN_PUBLIC_IP>/32` | Not exposed | Administrative SSH access (Key-based auth only; `PasswordAuthentication no`) |
| **`80/tcp` (HTTP)** | **ALLOW** from `0.0.0.0/0` (and `::/0` if IPv6 enabled) | **ALLOW** | Host reverse proxy (`Nginx`/`Caddy`) | Let's Encrypt ACME HTTP-01 verification & permanent `301` redirect to HTTPS |
| **`443/tcp` (HTTPS)** | **ALLOW** from `0.0.0.0/0` (and `::/0` if IPv6 enabled) | **ALLOW** | Host reverse proxy (`Nginx`/`Caddy`) | Public TLS termination -> local proxy to `127.0.0.1:3000` |
| **`3000/tcp` (App)** | **DENY (Implicit Drop)** | **DENY** on public interface | **`-p 127.0.0.1:3000:3000` ONLY** | Node.js Express server (`server.ts`); **NEVER expose publicly** |
| **All Other Inbound** | **DENY** | **DENY** | None | Fail-closed perimeter |

> **Firewall Responsibility Split:**
> - **DigitalOcean Cloud Firewall** filters unwanted traffic at the hypervisor/network edge *before* packets consume Droplet CPU or bandwidth.
> - **Host `ufw` + Loopback Docker Binding (`127.0.0.1:3000:3000`)** provide defense-in-depth inside the VM. Note that Docker bypasses `ufw` input rules if a port is published on `0.0.0.0:3000`; therefore, binding **`-p 127.0.0.1:3000:3000`** is mandatory alongside `TRUST_PROXY=1` (or `TRUST_PROXY=loopback`).

### 2. Reverse Proxy & TLS Requirements (`VERIFIED FROM REPOSITORY`)
All Staging requests must pass through TLS termination on the host in front of `127.0.0.1:3000`:
- **Upload Size Cap:** `>= 520 MB` (accommodates `500 MB` video upload + `10 MB` thumbnail + multipart framing in `src/server/routes/api.ts`).
- **Request/Response Timeouts:** `>= 300 seconds` (prevents proxy 504 timeouts during large uploads or synchronous steps).
- **Proxy Headers:** Forward `Host`, `X-Real-IP`, `X-Forwarded-For`, and `X-Forwarded-Proto: https` (required so `server.ts` activates `Strict-Transport-Security` and `TRUST_PROXY=1` resolves client IPs accurately for rate limiting).
- **Raw Stripe Webhook Passthrough:** `POST /api/billing/webhook` must pass the raw JSON request body unmodified (`proxy_request_buffering off` in Nginx) and preserve the `Stripe-Signature` header (`server.ts` L106–110 verifies `req.rawBody`).
- **TLS Certificate:** Let's Encrypt automated certificate issuance and renewal via **Certbot (Nginx)** or **native ACME (Caddy)**.

#### Option 1 Reference Template: Nginx (`/etc/nginx/sites-available/videorisk-staging.conf`)
*(Matches `docs/STAGING_DEPLOYMENT_RUNBOOK.md` Section 4 with explicit raw webhook passthrough and buffering controls)*

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name staging.<YOUR_DOMAIN>;

    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }

    location / {
        return 301 https://$host$request_uri;
    }
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name staging.<YOUR_DOMAIN>;

    # Managed by Certbot (Let's Encrypt) during future TLS step
    ssl_certificate /etc/letsencrypt/live/staging.<YOUR_DOMAIN>/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/staging.<YOUR_DOMAIN>/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers on;

    # Required for 500 MB video + 10 MB thumbnail uploads
    client_max_body_size 520m;
    client_body_timeout 300s;
    proxy_connect_timeout 60s;
    proxy_send_timeout 300s;
    proxy_read_timeout 300s;

    # Dedicated raw passthrough for Stripe Webhook signature verification (req.rawBody)
    location = /api/billing/webhook {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_request_buffering off;
        proxy_buffering off;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_request_buffering off;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

#### Option 2 Reference Template: Caddy (`/etc/caddy/Caddyfile`)
*(Alternative with built-in zero-config Let's Encrypt ACME auto-renewal)*

```caddyfile
staging.<YOUR_DOMAIN> {
    request_body {
        max_size 520MB
    }

    reverse_proxy 127.0.0.1:3000 {
        header_up Host {host}
        header_up X-Real-IP {remote_host}
        header_up X-Forwarded-For {remote_host}
        header_up X-Forwarded-Proto {scheme}

        transport http {
            dial_timeout 30s
            read_timeout 300s
            write_timeout 300s
        }
    }
}
```

---

## C. Storage and Mount Configuration

### 1. Target Mount Layout & Permissions (`VERIFIED FROM REPOSITORY`)
| Host Mount Path | Container Mount Path | Block Volume | Filesystem | Required Owner (`UID:GID`) | Required Mode | Contents |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `/var/lib/videorisk-staging/data` | `/app/data` | 10 GiB DO Volume | `ext4` | `1000:1000` (`node`) | `0750` | `videorisk.db`, `videorisk.db-wal`, `videorisk.db-shm` |
| `/var/lib/videorisk-staging/uploads` | `/app/uploads` | 60 GiB DO Volume | `ext4` | `1000:1000` (`node`) | `0750` | `videorisk_*.mp4`, `thumb_*.jpg`, `proxies/`, `frames/`, `ocr_frames/` |

### 2. Persistent `/etc/fstab` Configuration (UUID-Pinned)
Always mount by filesystem `UUID=` (never `/dev/sda` or `/dev/sdb`, which can shift across reboots):

```fstab
# /etc/fstab entries (replace <DATA_VOLUME_UUID> and <UPLOADS_VOLUME_UUID> from blkid after formatting)
UUID=<DATA_VOLUME_UUID>    /var/lib/videorisk-staging/data     ext4  defaults,nofail,noatime  0  2
UUID=<UPLOADS_VOLUME_UUID> /var/lib/videorisk-staging/uploads  ext4  defaults,nofail,noatime  0  2
```

### 3. Fail-Closed Mount Guard Design (Prevents Silent Root-FS Fallback)
**Risk Mitigated:** If `nofail` allows Ubuntu to boot while one or both DO Block Volumes failed to attach/mount, an unguarded Docker service would bind-mount the empty underlying directory on the `80 GiB` OS root disk, causing SQLite to initialize a brand-new empty `videorisk.db` or lose `/uploads` silently.

**Three-Layer Mount Guard Design:**

1. **Layer 1 — Immutable Unmounted Stub Directories (`chattr +i`):**
   - While volumes are **unmounted**, set both mountpoint stubs to `root:root`, mode `0000`, and immutable (`sudo chattr +i /var/lib/videorisk-staging/data /var/lib/videorisk-staging/uploads`).
   - When the real `ext4` Block Volumes mount *over* those directories, the mounted filesystems expose `1000:1000` mode `0750` and operate normally. If a volume fails to mount, Docker and UID `1000` cannot write into the unmounted stub.
2. **Layer 2 — Host Mount-Guard Script (`/usr/local/sbin/videorisk-mount-guard.sh`):**
   - Executed before every container start/deploy; fails closed (`exit 1`) unless both paths are real mounted `ext4` block devices matching their expected UUIDs, non-symlinks, owned by `1000:1000`, and mode `0750` (not world-writable).
3. **Layer 3 — Systemd Unit (`videorisk-staging.service`) Controlling the Single-Replica Container:**
   - Manage `videorisk-staging` via `systemd` (`Restart=on-failure`, `TimeoutStopSec=20`) with explicit `Requires=` and `After=` dependencies on both `.mount` units and `ExecStartPre=/usr/local/sbin/videorisk-mount-guard.sh` (rather than letting `dockerd` auto-start the container blindly with `--restart unless-stopped` before mount verification).

#### Reference Mount-Guard Script Template (`/usr/local/sbin/videorisk-mount-guard.sh`)
```bash
#!/usr/bin/env bash
set -euo pipefail

# Expected UUIDs stored in /etc/videorisk/volume-uuids.conf (root-owned 0600)
# DATA_EXPECTED_UUID="<uuid-from-blkid>"
# UPLOADS_EXPECTED_UUID="<uuid-from-blkid>"
source /etc/videorisk/volume-uuids.conf

verify_mount() {
  local dir="$1"
  local expected_uuid="$2"

  if [ -L "${dir}" ] || [ ! -d "${dir}" ]; then
    echo "MOUNT GUARD FAIL: ${dir} is missing or is a symlink." >&2
    exit 1
  fi

  if ! mountpoint -q "${dir}"; then
    echo "MOUNT GUARD FAIL: ${dir} is NOT an active mountpoint. Refusing to start Docker on root FS." >&2
    exit 1
  fi

  local fstype actual_uuid owner_mode
  fstype=$(findmnt -n -o FSTYPE --target "${dir}")
  if [ "${fstype}" != "ext4" ]; then
    echo "MOUNT GUARD FAIL: ${dir} filesystem is '${fstype}', expected 'ext4'." >&2
    exit 1
  fi

  actual_uuid=$(findmnt -n -o UUID --target "${dir}")
  if [ -z "${expected_uuid}" ] || [ "${actual_uuid}" != "${expected_uuid}" ]; then
    echo "MOUNT GUARD FAIL: ${dir} UUID '${actual_uuid}' does not match expected '${expected_uuid}'." >&2
    exit 1
  fi

  owner_mode=$(stat -c '%u:%g:%a' "${dir}")
  if [ "${owner_mode}" != "1000:1000:750" ] && [ "${owner_mode}" != "1000:1000:700" ]; then
    echo "MOUNT GUARD FAIL: ${dir} ownership/mode is '${owner_mode}', expected '1000:1000:750'." >&2
    exit 1
  fi
}

verify_mount "/var/lib/videorisk-staging/data" "${DATA_EXPECTED_UUID}"
verify_mount "/var/lib/videorisk-staging/uploads" "${UPLOADS_EXPECTED_UUID}"
echo "MOUNT GUARD PASS: Both Staging Block Volumes verified."
```

#### Reference Systemd Unit Template (`/etc/systemd/system/videorisk-staging.service`)
```ini
[Unit]
Description=VideoRisk v2.0 Staging Single-Replica Container
After=docker.service network-online.target var-lib-videorisk\x2dstaging-data.mount var-lib-videorisk\x2dstaging-uploads.mount
Requires=docker.service var-lib-videorisk\x2dstaging-data.mount var-lib-videorisk\x2dstaging-uploads.mount

[Service]
Type=simple
Restart=on-failure
RestartSec=5s
TimeoutStopSec=25s
ExecStartPre=-/usr/bin/docker stop -t 15 videorisk-staging
ExecStartPre=-/usr/bin/docker rm videorisk-staging
ExecStartPre=/usr/local/sbin/videorisk-mount-guard.sh
ExecStart=/usr/bin/docker run --rm \
  --name videorisk-staging \
  --stop-timeout 15 \
  -p 127.0.0.1:3000:3000 \
  --env-file /etc/videorisk/staging.env \
  -v /var/lib/videorisk-staging/data:/app/data \
  -v /var/lib/videorisk-staging/uploads:/app/uploads \
  videorisk:staging-CURRENT
ExecStop=/usr/bin/docker stop -t 15 videorisk-staging

[Install]
WantedBy=multi-user.target
```

---

## D. Deployment Preparation (Future Execution Sequence Only)

> **DO NOT EXECUTE NOW:** The 12-step sequence below is prepared strictly for a future, separately approved provisioning and deployment operation.

1. **Provision Host and Storage (DigitalOcean `sgp1`):**
   - Review final checkout price (Section **F**), verify `s-2vcpu-4gb-amd` availability in `sgp1`, provision Ubuntu 24.04 LTS Droplet, attach `10 GiB` Data Volume and `60 GiB` Uploads Volume, assign 1x Reserved IPv4, and create the `sgp1` Spaces bucket for off-host backups.
2. **Format and Mount Volumes:**
   - Prepare immutable stub mountpoints (`0000`, `chattr +i`), format the two Block Volumes as `ext4` (only on brand-new empty volumes — never format existing data), mount them to `/var/lib/videorisk-staging/data` and `/var/lib/videorisk-staging/uploads`, then set `chown -R 1000:1000` and `chmod 0750` on the mounted directories.
   - Create `/var/backups/videorisk-staging` on the local OS SSD with `chmod 0700`.
3. **Verify Mount UUIDs:**
   - Run `blkid` and `lsblk -f` to capture the exact `UUID` of both `ext4` volumes, write `/etc/fstab` with `UUID=... ... ext4 defaults,nofail,noatime 0 2`, record UUIDs in `/etc/videorisk/volume-uuids.conf` (`chmod 0600`), test `umount`/`mount -a`, and confirm `findmnt`.
4. **Configure Mount Guard:**
   - Install `/usr/local/sbin/videorisk-mount-guard.sh` (`chmod 0700`), test both pass case and simulated missing-mount failure case (`umount` one test mount -> confirm guard exits non-zero and blocks container launch -> remount).
5. **Configure Firewall:**
   - Apply DigitalOcean Cloud Firewall (`22/tcp` restricted to Admin CIDR, `80/tcp`, `443/tcp`, drop `3000/tcp` and all others) and host `ufw` + harden `/etc/ssh/sshd_config` (`PasswordAuthentication no`).
6. **Configure Docker Engine (and Host Tooling):**
   - Install Docker Engine (`docker-ce`), configure `/etc/docker/daemon.json` log rotation (`"log-driver": "json-file"`, `"max-size": "50m"`, `"max-file": "5"`), and install host utilities (`sqlite3`, `tar`, `gzip`, `sha256sum`, `jq`, `age`/`gnupg`, Node.js `>= 22`) required by `STAGING_DEPLOYMENT_RUNBOOK.md` Section 6.
7. **Configure Reverse Proxy:**
   - Point DNS `A` record (`staging.<YOUR_DOMAIN>`) to the Reserved IPv4, install Nginx or Caddy using the Section **B** template (`520 MB` max body, `>= 300s` timeouts, `X-Forwarded-*` headers, raw `/api/billing/webhook` passthrough).
8. **Configure TLS:**
   - Issue Let's Encrypt certificate (`certbot --nginx` or Caddy automatic ACME), confirm HTTPS redirect and auto-renewal timer.
9. **Prepare Protected ENV File Location:**
   - Create `/etc/videorisk/staging.env` (`chmod 0600`, root-owned, outside Git) populated strictly on the host with placeholders replaced by real Staging values (`NODE_ENV=production`, `DEPLOYMENT_ENV=staging`, `PORT=3000`, `APP_BASE_URL=https://staging.<YOUR_DOMAIN>`, `TRUST_PROXY=1`, `MEDIA_TOKEN_SECRET`, `PAYMENT_PROVIDER=stripe`, `PAYMENT_MODE=test`, `STRIPE_SECRET_KEY=sk_test_...`, `STRIPE_WEBHOOK_SECRET=whsec_...`, `STRIPE_PRICE_*`, `DATABASE_PATH=/app/data/videorisk.db`, Staging `SMTP_*`, `OWNER_USER_ID`/`ADMIN_USER_IDS`).
   - Run host checkout preflight (`npm ci` in `/opt/videorisk-src`, never inside container):
     - `npm run validate:env -- --mode=staging`
     - `npm run preflight:staging -- --mode=staging-env --data-dir=/var/lib/videorisk-staging/data --uploads-dir=/var/lib/videorisk-staging/uploads --expected-uid=1000`
     - `env -u DATABASE_PATH npm run verify:stripe:e2e -- --preflight-only --json`
10. **Build Image from Verified Git SHA:**
    - Verify checkout matches `def26e48f23fd8c810b8072e6fdd0b1f10883c2d` (or latest CI-passing commit), build `docker build -t videorisk:staging-<short-sha> .`, tag `videorisk:staging-CURRENT`, and verify `id -u` inside image is `1000`.
11. **Start Exactly One Application Container (`replicas: 1`):**
    - Enable and start `videorisk-staging.service` (`systemd`) after verifying no duplicate container exists (`docker ps`). Confirm single container running on `127.0.0.1:3000` with `stop-timeout 15`.
12. **Execute Health, Readiness & Smoke Checks:**
    - Verify `GET https://staging.<YOUR_DOMAIN>/api/health/liveness` (`200`), `GET https://staging.<YOUR_DOMAIN>/api/health/readiness` (`200` across `database`, `storage`, `mediaSecurity`, `billing`), HSTS header, fail-closed Staging guards, real upload/scan/playback, restart persistence (`docker restart -t 15`), Stripe Test Mode, SMTP password reset, and `BR-01`–`BR-06` backup/restore drill.

---

## E. Backup and Restore Preparation

> **Canonical Reference:** All backup and restore commands remain governed by `docs/BACKUP_RESTORE_TEST_PLAN.md` (Sections 1 & 2A–2D). Do **not** upload any data or backup during this preparation phase.

### 1. Quiesced Paired Backup Design
- **Why Quiescence Is Mandatory:** Running `sqlite3 .backup` (`VACUUM INTO`) online only makes SQLite internally consistent; concurrent `POST /api/uploads`, `JobOrchestrator` frame/proxy writes, or `RetentionService` sweeps would skew `videorisk.db` relative to `/app/uploads`.
- **Host Backup Procedure (aligned with `BACKUP_RESTORE_TEST_PLAN.md` Sec. 2A–2B):**
  1. **Quiesce Single-Replica Writer:** `systemctl stop videorisk-staging` (executes `docker stop -t 15 videorisk-staging`, allowing `server.ts` `SIGTERM` graceful drain) and verify zero running containers.
  2. **Capture Coordinated DB + Uploads Pair into `/var/backups/videorisk-staging/staging_<TS>_<SHA>` (`chmod 0700`):**
     - Cold raw copy (`db_raw_copy/videorisk.db*` including `-wal` and `-shm`, `chmod 0600`).
     - Standalone checkpointed snapshot via `sqlite3 /var/lib/videorisk-staging/data/videorisk.db ".backup '${BACKUP_DIR}/videorisk.db'"`.
     - Deterministic inventory `EXPECTED_UPLOADS.sha256` (`find uploads -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum`) and complete `tar -czf uploads.tar.gz` (preserving subdirectories and hidden dotfiles).
     - Non-secret `manifest.json` (`quiescedWriter: true`, `schemaMigrationVersion`, `containerImage`, `includesWalShmColdCopy: true`) and `SHA256SUMS` (`chmod 0600`).
  3. **Verify Before Restarting or Trusting (Sec. 2B):**
     - `(cd "${BACKUP_DIR}" && sha256sum -c SHA256SUMS)`
     - `gzip -t uploads.tar.gz` and `tar -tzf uploads.tar.gz >/dev/null`
     - `PRAGMA integrity_check;` === `ok`, `PRAGMA foreign_key_check;` empty, `schema_migrations >= 16`, and all `25` core tables present.
  4. **Restart Service:** `systemctl start videorisk-staging` (runs Mount Guard first).

### 2. Encryption & Off-Host DigitalOcean Spaces Policy
- **Spaces Role Restriction:** DigitalOcean Spaces (`sgp1`) is strictly an **off-host encrypted archive target** (`s3://videorisk-staging-backups/...`). Never configure Spaces as live application storage or FUSE mount.
- **Pre-Upload Client-Side Encryption (Mandatory):** Because `videorisk.db` contains `users`, `sessions.token`, `password_resets`, and billing references, bundle directories must be archived and encrypted client-side **before** leaving the Droplet (e.g., `tar -cf - ... | age -r <PUBLIC_KEY> > staging_<TS>.tar.age` or GPG AES-256 symmetric encryption with passphrase stored offline in a password manager — **never** inside `/etc/videorisk/staging.env` or the Spaces bucket).
- **Retention & Cleanup:** Keep e.g. 2–3 recent local verified bundles under `/var/backups/videorisk-staging` (subject to 80 GiB root disk headroom) and prune older off-host archives in Spaces according to Staging retention policy.

### 3. DigitalOcean Volume Snapshot Strategy
- Take DO Volume Snapshots of **both** the `10 GiB` Data Volume and `60 GiB` Uploads Volume **only while `videorisk-staging` is stopped (`docker stop -t 15`)** (e.g., before schema/version upgrades or weekly maintenance), ensuring crash-free point-in-time parity between the two independent volumes.
- Tag/name snapshots symmetrically (e.g., `vr-staging-data-<TS>-<SHA>` and `vr-staging-uploads-<TS>-<SHA>`).

### 4. Restore Safety, Free Space & `BR-01`–`BR-06` Plan
- **Off-Mount `SAFETY_DIR`:** Store pre-restore safety snapshot (`/var/backups/videorisk-staging/pre_restore_<TS>`) on the `80 GiB` local Droplet NVMe disk, **outside** `/var/lib/videorisk-staging/data` and `/var/lib/videorisk-staging/uploads`.
- **Minimum Free Space on Dedicated `60 GiB` Uploads Volume (`BACKUP_RESTORE_TEST_PLAN.md` Sec. 2C Step 4b):**
  - Because `/var/lib/videorisk-staging/uploads` is a dedicated mountpoint (`mountpoint -q` = true), temporary restore staging uses `${UPLOADS_HOST_DIR}/.uploads_restore_stage_<TS>`.
  - Available space on the Uploads Volume prior to restore **must satisfy `>= uncompressed uploads archive size + 10% headroom`** (effectively **`>= 2x` live uploads usage**). If `df -Pk` fails this check, abort before modifying live data and expand the Uploads Volume first.
- **Hidden-File-Safe Swap & Rollback:** Execute `BACKUP_RESTORE_TEST_PLAN.md` Sections **2C** and **2D** strictly (read-only DB-to-uploads parity check before swap, `find -mindepth 1 -maxdepth 1` rather than `rm -rf .../*`, `chown 1000:1000`, and Rollback Case 2 from off-mount `SAFETY_DIR` if activation fails).
- **Planned Drill Gate:** Execute full `BR-01` through `BR-06` on the real Staging host before declaring backup/restore `VERIFIED`.

---

## F. Cost Control & Pre-Purchase Worksheet

### Reference Basis (`VERIFIED FROM OFFICIAL PROVIDER DOCUMENTATION` + `ESTIMATED`)
- **Date of Estimate:** `2026-12-05` / `2026-12-06`
- **Exchange Rate Assumption:** `1 USD = 34.00 THB` *(early December 2026 market range ~33.80–34.07 THB/USD)* — `ESTIMATED`
- **Important Disclaimer:** **This worksheet is an operational estimate only and is NOT a guaranteed final invoice.** Always verify exact live rates, SKU availability, currency conversion, and applicable VAT on the DigitalOcean checkout screen and Billing Settings before provisioning.

| Cost Category | Resource / Specification | Billing Type | Estimated Monthly Cost (USD) | Estimated Monthly Cost (THB @ 34.00) | Provider Billing Rules & Overages (`VERIFIED FROM OFFICIAL PROVIDER DOCUMENTATION`) |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **Compute** | 1x Droplet `s-2vcpu-4gb-amd` (`sgp1`, 2 vCPU, 4 GiB RAM, 80 GiB NVMe, 4,000 GiB transfer) | **Fixed** (prorated hourly/per-second while Droplet exists, **even if powered off**) | **$28.00** *(or $24.00 if Regular `s-2vcpu-4gb`)* | **~952 THB** *(~816 THB)* | Billed per second (60s minimum) from creation until Droplet is destroyed. |
| **Block Volumes** | `10 GiB` Data Volume + `60 GiB` Uploads Volume (`70 GiB` total @ `$0.10/GiB-mo`) | **Fixed** (based on provisioned capacity) | **$7.00** | **~238 THB** | Billed hourly for provisioned size regardless of used space or attachment state. |
| **Volume Snapshots** | Quiesced snapshots of Data + Uploads volumes (~`30 GiB` compressed/used @ `$0.06/GiB-mo`) | **Usage-based** (depends on snapshot count & stored data) | **~$1.80** | **~61 THB** | Pruned regularly to control cost; unpruned historical snapshots increase monthly bill. |
| **DigitalOcean Spaces** | 1x Bucket in `sgp1` (`250 GiB` storage + `1 TiB` outbound transfer included) | **Fixed base + Usage-based overage** | **$5.00** | **~170 THB** | Base `$5.00/mo`; overage `$0.02/GiB-mo` storage and `$0.01/GiB` transfer. |
| **Network Egress (Bandwidth)** | Staging HTTP/TLS + video/proxy delivery (~`50–200 GiB/mo` expected) | **Included allowance + Usage-based overage** | **$0.00** *(within 4,000 GiB/mo)* | **0 THB** | Pooled `4,000 GiB/mo` included with `s-2vcpu-4gb*` Droplet; overage `$0.01/GiB`. |
| **Reserved IPv4** | 1x Static IPv4 assigned to active Droplet | **Conditional ($0 while attached)** | **$0.00** | **0 THB** | **Free while assigned to a running Droplet.** Costs **`$5.00/mo` ($0.01/hr)** if reserved but left unassigned. |
| **Monitoring** | DOAgent Host Metrics & Alerts + local `journald`/Docker log rotation | **Provider-included** | **$0.00** | **0 THB** | Included free; third-party SaaS log aggregation is excluded. |
| **Subtotal (Pre-Tax)** | — | — | **~$41.80 / mo** | **~1,421 THB / mo** | Matches ~$41.80/mo target budget. |
| **Taxes (Thailand VAT 7%)** | Applicable to Thailand-tax-located DO accounts without a valid Thai VAT ID | **Provider/Jurisdiction-dependent** | **$0.00** *(with valid Thai VAT ID)* **or ~$2.93** *(7% on $41.80)* | **0 THB** *or* **~100 THB** | DigitalOcean charges **7% Thailand VAT** on USD invoices for Thailand accounts unless a registered business VAT ID is entered in Billing Settings (`VERIFIED FROM OFFICIAL PROVIDER DOCUMENTATION`). |
| **Domain / TLS** | Existing subdomain `staging.<domain>` + Let's Encrypt TLS | **Conditional** | **$0.00** *(+$1.25 if new domain needed)* | **0 THB** *(+~43 THB)* | Let's Encrypt TLS is free; new `.com` registration (~$12–$15/yr) only applies if no domain exists. |
| **Estimated Gross Total** | — | — | **~$41.80 – $44.73 / mo** | **~1,421 – 1,521 THB / mo** | Assumes no snapshot sprawl, no unattached IP, and egress <= 4,000 GiB/mo. |

### Pre-Purchase Checkout Review Checklist (Mandatory Before Creating Any Resource)
- [ ] Verify `s-2vcpu-4gb-amd` (or approved fallback `s-2vcpu-4gb-intel` / `s-2vcpu-4gb`) is available in **`sgp1`** at the expected ~$28/mo (or $24/mo) rate on the DigitalOcean checkout screen.
- [ ] Verify **Weekly/Daily Automated Droplet Backups** checkbox is **DISABLED** during Droplet creation (to avoid paying an extra 20%–30% for root-only backups that exclude Block Volumes).
- [ ] Confirm total monthly checkout estimate for Droplet (`$28`) + 2 Block Volumes (`$1` + `$6`) + Spaces (`$5`) + Reserved IP (`$0` when attached) matches budget before clicking Create.
- [ ] Check DigitalOcean **Billing -> Settings -> Tax Location / VAT ID** to confirm whether 7% Thailand VAT applies to your account.
- [ ] Configure **DigitalOcean Billing Alerts** at **$45.00/mo** (warning) and **$55.00/mo** (escalation) immediately upon account readiness.

---

## 5. Required Real-Host Verification Checklist

> **Honest Status Rule:** Every item below remains **`NOT VERIFIED`** until executed and evidenced on the provisioned DigitalOcean `sgp1` Staging host.

- [ ] Droplet specification matches approval (`sgp1`, Ubuntu 24.04 LTS, 2 vCPU / 4 GiB RAM / 80 GiB local disk) — **Status:** `NOT VERIFIED`
- [ ] Both Block Volumes attached (`10 GiB` Data + `60 GiB` Uploads) — **Status:** `NOT VERIFIED`
- [ ] Both mounts use the expected UUIDs in `/etc/fstab` and `/etc/videorisk/volume-uuids.conf` — **Status:** `NOT VERIFIED`
- [ ] Filesystem type verified (`ext4` via `findmnt -n -o FSTYPE`) — **Status:** `NOT VERIFIED`
- [ ] UID/GID (`1000:1000`) and permissions (`0750`) verified via `npm run preflight:staging -- --mode=staging-env --data-dir=/var/lib/videorisk-staging/data --uploads-dir=/var/lib/videorisk-staging/uploads --expected-uid=1000` — **Status:** `NOT VERIFIED`
- [ ] Mount guard tested with missing-volume simulation (fails closed non-zero) — **Status:** `NOT VERIFIED`
- [ ] Docker cannot start with missing mounts (`videorisk-staging.service` + `chattr +i` stub blocks startup) — **Status:** `NOT VERIFIED`
- [ ] Firewall blocks public port 3000 (external scan/curl to `http://<RESERVED_IP>:3000` times out/refused; `ss -tulpn` shows `127.0.0.1:3000`) — **Status:** `NOT VERIFIED`
- [ ] SSH access restricted (only Admin IP/CIDR allowed on `22/tcp`; password login rejected) — **Status:** `NOT VERIFIED`
- [ ] TLS works (`https://staging.<domain>` valid Let's Encrypt cert, HTTP->HTTPS 301, `Strict-Transport-Security` header present) — **Status:** `NOT VERIFIED`
- [ ] Large media upload works (MP4 upload up to near `500 MB` via HTTPS proxy passes without `413` or `504`, reaches `COMPLETED` scan) — **Status:** `NOT VERIFIED`
- [ ] Stripe webhook raw payload preserved (`POST /api/billing/webhook` signature verification succeeds in Stripe Test Mode) — **Status:** `NOT VERIFIED`
- [ ] Database persists after restart (`docker restart -t 15 videorisk-staging` retains users, scans, credits in `/app/data/videorisk.db`) — **Status:** `NOT VERIFIED`
- [ ] Uploads persist after restart (signed `/api/media/token` playback works after container restart; unauthenticated `/uploads/...` returns `401`/`403`) — **Status:** `NOT VERIFIED`
- [ ] Host reboot recovery works (`sudo reboot` remounts both UUIDs, passes Mount Guard, and restores `readiness` `200`) — **Status:** `NOT VERIFIED`
- [ ] Backup is encrypted (client-side `age`/`gpg` encryption verified before upload; plaintext DB/sessions never stored in Spaces) — **Status:** `NOT VERIFIED`
- [ ] Off-host backup transfer verified (encrypted paired bundle uploaded to `sgp1` Spaces bucket and re-downloaded/decrypted cleanly) — **Status:** `NOT VERIFIED`
- [ ] Restore drill `BR-01` through `BR-06` passes (per `docs/BACKUP_RESTORE_TEST_PLAN.md` including `SAFETY_DIR`, `2x` space check, dotfile safety, and post-restore playback) — **Status:** `NOT VERIFIED`

---

## 6. Remaining Unresolved Decisions (Before Provisioning Approval)

1. **Reverse Proxy Software:** Choose **Nginx + Certbot** (matches existing `docs/STAGING_DEPLOYMENT_RUNBOOK.md` example) or **Caddy** (simpler automatic TLS).
2. **Droplet SKU Confirmation in `sgp1`:** Confirm at checkout whether `s-2vcpu-4gb-amd` ($28/mo) is available or whether to use `s-2vcpu-4gb-intel` ($28/mo) or Regular `s-2vcpu-4gb` ($24/mo).
3. **Staging Domain & DNS Provider:** Finalize `staging.<domain>` hostname and confirm who controls DNS `A` record propagation.
4. **Admin SSH Allowlist:** Confirm static IP/CIDR (`<ADMIN_PUBLIC_IP>/32`) for DO Cloud Firewall port `22/tcp` and SSH public key to inject at creation.
5. **Backup Encryption Tool & Key Custody:** Choose `age` (recommended) or `gpg`, and designate offline storage location for the decryption private key / passphrase.
6. **Thailand VAT Status:** Confirm whether a registered Thai VAT ID will be added to DigitalOcean Billing Settings or whether 7% VAT applies.
7. **External Staging Credentials (Host-Only):** Prepare Stripe Test Mode keys (`sk_test_...`, `whsec_...`, 4x test `price_...` IDs) and Staging SMTP credentials (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`) strictly out-of-band on the future host.
8. **Automated Retention Policy in Staging:** Confirm whether `RETENTION_CLEANUP_ENABLED` stays `false` initially during QA or is set to `true` (`MEDIA_RETENTION_HOURS=168`, `TEMP_ARTIFACT_RETENTION_HOURS=24`).
