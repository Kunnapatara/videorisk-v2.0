import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  enforceTestDatabaseIsolation,
  getDefaultTestDatabasePath,
} from '../src/server/storage/testIsolation';

process.env.VIDEORISK_TEST_RUN = 'true';
if (!process.env.DATABASE_PATH && !process.env.TEST_DATABASE_PATH) {
  process.env.TEST_DATABASE_PATH = getDefaultTestDatabasePath();
}
enforceTestDatabaseIsolation();

import { SqliteStorageRepository } from '../src/server/storage/sqliteStorage';
import {
  MIN_COMPATIBLE_MIGRATION_VERSION,
  parseBackupFilename,
  verifyBackupIntegrity,
  verifyRecoveryFromBackup,
} from '../src/server/services/backupManagerService';

interface BundleManifest {
  backupVersion: string;
  createdAtUtc: string;
  environment: string;
  quiescedWriter: boolean;
  schemaMigrationVersion: number;
  databaseFilename: string;
  uploadsArchiveFilename: string;
  uploadsSha256Filename: string;
  includesUploadsTree: boolean;
  includesHiddenFiles: boolean;
  uploadsFileCount: number;
  recordSummary: Record<string, number>;
}

interface ParityReport {
  referencedCount: number;
  diskFileCount: number;
  missingFromDisk: string[];
  orphanedOnDisk: string[];
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function collectFilesRecursively(rootDir: string): string[] {
  const results: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.uploads_restore_stage_')) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        results.push(path.relative(rootDir, fullPath).split(path.sep).join('/'));
      }
    }
  };
  walk(rootDir);
  results.sort();
  return results;
}

function writeChecksumsFile(baseDir: string, relPaths: string[], outPath: string): void {
  const lines = relPaths
    .slice()
    .sort()
    .map((rel) => `${sha256File(path.join(baseDir, rel))}  ${rel}`);
  fs.writeFileSync(outPath, lines.join('\n') + '\n', { mode: 0o600 });
}

function verifyChecksumsFile(baseDir: string, checksumsPath: string): { ok: boolean; error?: string; checkedCount: number } {
  if (!fs.existsSync(checksumsPath)) {
    return { ok: false, error: `Missing checksum file: ${path.basename(checksumsPath)}`, checkedCount: 0 };
  }
  const raw = fs.readFileSync(checksumsPath, 'utf8').trim();
  if (!raw) {
    return { ok: false, error: `Empty checksum file: ${path.basename(checksumsPath)}`, checkedCount: 0 };
  }

  let checkedCount = 0;
  for (const line of raw.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64}) {2}(.+)$/.exec(line);
    if (!match) {
      return { ok: false, error: `Malformed checksum entry: ${line}`, checkedCount };
    }
    const [, expectedHash, relPath] = match;
    if (path.isAbsolute(relPath) || relPath.split('/').includes('..')) {
      return { ok: false, error: `Unsafe relative path in checksum file: ${relPath}`, checkedCount };
    }
    const targetPath = path.resolve(baseDir, relPath);
    if (!fs.existsSync(targetPath)) {
      return { ok: false, error: `Missing artifact listed in checksum file: ${relPath}`, checkedCount };
    }
    const actualHash = sha256File(targetPath);
    if (actualHash !== expectedHash) {
      return {
        ok: false,
        error: `SHA-256 mismatch for ${relPath}: expected ${expectedHash}, actual ${actualHash}`,
        checkedCount,
      };
    }
    checkedCount++;
  }
  return { ok: true, checkedCount };
}

function mapToUploadsRelative(rawPath: unknown): string | null {
  if (!rawPath || typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const norm = trimmed.replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/uploads/');
  if (idx !== -1) return norm.slice(idx + '/uploads/'.length).replace(/^\/+/, '');
  if (norm.startsWith('uploads/')) return norm.slice('uploads/'.length).replace(/^\/+/, '');
  return path.basename(norm);
}

/**
 * Strictly read-only DB-to-uploads parity verification matching docs/BACKUP_RESTORE_TEST_PLAN.md Section 2B.
 * Never modifies or deletes any files on disk.
 */
function verifyDbToUploadsParityReadOnly(dbPath: string, uploadsRoot: string): ParityReport {
  const resolvedUploadsRoot = path.resolve(uploadsRoot);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const referencedRelPaths = new Set<string>();
    for (const row of db.prepare('SELECT file_path FROM uploads').all() as Array<{ file_path?: string }>) {
      const rel = mapToUploadsRelative(row.file_path);
      if (rel) referencedRelPaths.add(rel);
    }

    for (const row of db
      .prepare('SELECT video_path, thumbnail_path, proxy_path, metadata_json FROM scans')
      .all() as Array<{
      video_path?: string;
      thumbnail_path?: string;
      proxy_path?: string;
      metadata_json?: string;
    }>) {
      let mediaExpired = false;
      try {
        if (row.metadata_json) {
          mediaExpired = JSON.parse(row.metadata_json)?.mediaExpired === true;
        }
      } catch {
        // ignore invalid metadata_json
      }
      if (mediaExpired) continue;
      for (const col of [row.video_path, row.thumbnail_path, row.proxy_path]) {
        const rel = mapToUploadsRelative(col);
        if (rel) referencedRelPaths.add(rel);
      }
    }

    const diskFiles = new Set(collectFilesRecursively(resolvedUploadsRoot));
    const missingFromDisk = [...referencedRelPaths].filter((rel) => !diskFiles.has(rel)).sort();
    const orphanedOnDisk = [...diskFiles].filter((rel) => !referencedRelPaths.has(rel)).sort();

    return {
      referencedCount: referencedRelPaths.size,
      diskFileCount: diskFiles.size,
      missingFromDisk,
      orphanedOnDisk,
    };
  } finally {
    db.close();
  }
}

function verifyBackupBundleBeforeRestore(
  bundleDir: string,
  activeDbPath: string,
  env: NodeJS.ProcessEnv
): { valid: boolean; reason?: string; manifest?: BundleManifest; dbPath?: string; archivePath?: string } {
  const shaSumsPath = path.join(bundleDir, 'SHA256SUMS');
  const shaResult = verifyChecksumsFile(bundleDir, shaSumsPath);
  if (!shaResult.ok) {
    return { valid: false, reason: shaResult.error || 'SHA256SUMS verification failed' };
  }

  const manifestPath = path.join(bundleDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { valid: false, reason: 'Missing manifest.json' };
  }

  let manifest: BundleManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return { valid: false, reason: 'Invalid JSON in manifest.json' };
  }

  if (
    !manifest.backupVersion ||
    !manifest.databaseFilename ||
    !manifest.uploadsArchiveFilename ||
    !manifest.uploadsSha256Filename ||
    typeof manifest.schemaMigrationVersion !== 'number' ||
    manifest.schemaMigrationVersion < MIN_COMPATIBLE_MIGRATION_VERSION
  ) {
    return { valid: false, reason: 'Incomplete or incompatible manifest.json metadata' };
  }

  const dbPath = path.join(bundleDir, manifest.databaseFilename);
  const archivePath = path.join(bundleDir, manifest.uploadsArchiveFilename);
  const expectedUploadsPath = path.join(bundleDir, manifest.uploadsSha256Filename);

  if (!fs.existsSync(dbPath) || !fs.existsSync(archivePath) || !fs.existsSync(expectedUploadsPath)) {
    return { valid: false, reason: 'Bundle is missing required database, archive, or EXPECTED_UPLOADS.sha256 artifact' };
  }

  const dbVerification = verifyBackupIntegrity(dbPath, {
    expectedBaseDir: bundleDir,
    requireNamingConvention: true,
    activeDbPath,
    env,
  });
  if (!dbVerification.valid) {
    return { valid: false, reason: `SQLite backup integrity failed: ${dbVerification.errorCode}` };
  }

  try {
    execFileSync('gzip', ['-t', archivePath], { stdio: 'pipe' });
    execFileSync('tar', ['-tzf', archivePath], { stdio: 'pipe' });
  } catch (err: any) {
    return { valid: false, reason: `Archive verification failed: ${err?.message || 'corrupt tar.gz'}` };
  }

  return { valid: true, manifest, dbPath, archivePath };
}

function copyDirectoryRecursive(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirectoryRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

export async function runBackupBundleIntegrationTests(): Promise<void> {
  console.log('\n=====================================================================');
  console.log('--- OFFLINE BACKUP BUNDLE (SQLITE + UPLOADS) INTEGRATION TESTS    ---');
  console.log('=====================================================================\n');

  const suffix = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `vrisk_bundle_int_${suffix}_`));
  const testEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'test',
    VIDEORISK_TEST_RUN: 'true',
  };

  let passed = 0;
  const check = (cond: boolean, label: string) => {
    assert.ok(cond, label);
    passed++;
    console.log(`  ✅ PASS: ${label}`);
  };

  let sourceStorage: SqliteStorageRepository | null = null;

  try {
    // -----------------------------------------------------------------
    // A. SQLITE BACKUP SETUP & DISPOSABLE RECORD POPULATION
    // -----------------------------------------------------------------
    const sourceDataDir = path.join(tempRoot, 'live_data');
    const sourceUploadsParent = path.join(tempRoot, 'live_host');
    const sourceUploadsDir = path.join(sourceUploadsParent, 'uploads');
    const bundleDir = path.join(tempRoot, 'backup_bundle');

    fs.mkdirSync(sourceDataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(sourceUploadsDir, { recursive: true, mode: 0o750 });
    fs.mkdirSync(bundleDir, { recursive: true, mode: 0o700 });

    const sourceDbPath = path.join(sourceDataDir, `sim_source_${suffix}.db`);
    sourceStorage = new SqliteStorageRepository(sourceDbPath, testEnv);
    const nowIso = new Date().toISOString();

    const userSecretEmail = `bundle_owner_${suffix}@example.com`;
    const userSecretHash = `hash_secret_${suffix}`;
    const userSecretSalt = `salt_secret_${suffix}`;
    const userOwner = await sourceStorage.users.createUser(
      userSecretEmail,
      userSecretHash,
      userSecretSalt,
      75,
      'pro'
    );

    const userArchived = await sourceStorage.users.createUser(
      `bundle_deleted_${suffix}@example.com`,
      'hash_del',
      'salt_del',
      20,
      'creator'
    );
    await sourceStorage.billing.saveSubscription({
      id: `sub_del_${suffix}`,
      userId: userArchived.id,
      planId: 'creator',
      status: 'active',
      currentPeriodEnd: new Date(Date.now() + 86400_000).toISOString(),
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await sourceStorage.billing.recordCreditTransaction({
      id: `ctx_del_${suffix}`,
      userId: userArchived.id,
      delta: 30,
      balanceAfter: 50,
      type: 'MANUAL_GRANT',
      referenceId: `ref_del_${suffix}`,
      createdAt: nowIso,
    });
    const deletedAccountRes = await sourceStorage.users.deleteAccount(userArchived.id);
    assert.ok(deletedAccountRes.deleted && deletedAccountRes.archivedBillingRecords >= 2);

    // Populate billing records for active owner
    await sourceStorage.billing.saveSubscription({
      id: `sub_active_${suffix}`,
      userId: userOwner.id,
      planId: 'pro',
      status: 'active',
      currentPeriodEnd: new Date(Date.now() + 30 * 86400_000).toISOString(),
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await sourceStorage.billing.markEventProcessed({
      eventId: `evt_bundle_${suffix}`,
      provider: 'stripe',
      eventType: 'checkout.session.completed',
      processedAt: nowIso,
      userId: userOwner.id,
      creditsGranted: 75,
      planGranted: 'pro',
    });
    await sourceStorage.billing.recordCreditTransaction({
      id: `ctx_active_${suffix}`,
      userId: userOwner.id,
      delta: 75,
      balanceAfter: 150,
      type: 'PLAN_PURCHASE',
      referenceId: `inv_bundle_${suffix}`,
      createdAt: nowIso,
    });
    await sourceStorage.runTransaction(async (tx) => {
      tx.stripePayments[`pay_bundle_${suffix}`] = {
        id: `pay_bundle_${suffix}`,
        userId: userOwner.id,
        sessionId: `cs_test_bundle_${suffix}`,
        paymentIntentId: `pi_test_bundle_${suffix}`,
        invoiceId: `in_test_bundle_${suffix}`,
        subscriptionId: `sub_active_${suffix}`,
        customerId: `cus_test_bundle_${suffix}`,
        planId: 'pro',
        creditsGranted: 75,
        amountTotal: 1900,
        currency: 'usd',
        status: 'paid',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    });

    // -----------------------------------------------------------------
    // B. UPLOADS TREE FIXTURES (ORIGINAL, THUMB, PROXIES, FRAMES, OCR, HIDDEN, NESTED)
    // -----------------------------------------------------------------
    const fixtureSpecs: Array<{ relPath: string; content: Buffer }> = [
      {
        relPath: `videorisk_original_${suffix}.mp4`,
        content: Buffer.from(`FAKE_MP4_HEADER_BYTES_${suffix}_PRIMARY_VIDEO`),
      },
      {
        relPath: `thumb_${suffix}.jpg`,
        content: Buffer.from(`FAKE_JPEG_THUMBNAIL_BYTES_${suffix}`),
      },
      {
        relPath: `proxies/proxy_${suffix}.mp4`,
        content: Buffer.from(`FAKE_PROXY_VIDEO_BYTES_${suffix}`),
      },
      {
        relPath: `frames/scan_${suffix}/frame_0001.jpg`,
        content: Buffer.from(`DERIVED_FRAME_0001_${suffix}`),
      },
      {
        relPath: `ocr_frames/scan_${suffix}/sub/ocr_0001.png`,
        content: Buffer.from(`DERIVED_OCR_PNG_${suffix}`),
      },
      {
        relPath: `.uploads_marker_${suffix}`,
        content: Buffer.from(`HIDDEN_ROOT_DOTFILE_${suffix}\n`),
      },
      {
        relPath: `.hidden_meta/nested_${suffix}.json`,
        content: Buffer.from(JSON.stringify({ fixture: 'hidden_nested', suffix })),
      },
      {
        relPath: `nested/campaign_a/cut_01/extra_${suffix}.mp4`,
        content: Buffer.from(`NESTED_UPLOAD_ASSET_${suffix}`),
      },
    ];

    const originalUploadHashes = new Map<string, string>();
    for (const spec of fixtureSpecs) {
      const fullPath = path.join(sourceUploadsDir, spec.relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, spec.content);
      originalUploadHashes.set(spec.relPath, sha256File(fullPath));
    }

    const originalVideoPath = path.join(sourceUploadsDir, fixtureSpecs[0].relPath);
    const originalThumbPath = path.join(sourceUploadsDir, fixtureSpecs[1].relPath);
    const originalProxyPath = path.join(sourceUploadsDir, fixtureSpecs[2].relPath);
    const nestedUploadPath = path.join(sourceUploadsDir, fixtureSpecs[7].relPath);

    await sourceStorage.uploads.recordUpload({
      fileId: fixtureSpecs[0].relPath,
      userId: userOwner.id,
      filename: 'original_cut.mp4',
      filePath: originalVideoPath,
      fileSize: fixtureSpecs[0].content.length,
      type: 'video',
      createdAt: nowIso,
    });
    await sourceStorage.uploads.recordUpload({
      fileId: fixtureSpecs[7].relPath,
      userId: userOwner.id,
      filename: 'nested_extra.mp4',
      filePath: nestedUploadPath,
      fileSize: fixtureSpecs[7].content.length,
      type: 'video',
      createdAt: nowIso,
    });

    const activePolicy = await sourceStorage.policyVersions.getActivePolicyVersion();
    const scanTitle = `Bundle Verification Title ${suffix}`;
    const scanId = `scan_bundle_${suffix}`;
    await sourceStorage.scans.createScan({
      id: scanId,
      userId: userOwner.id,
      videoTitle: scanTitle,
      videoFilename: 'original_cut.mp4',
      videoPath: originalVideoPath,
      thumbnailPath: originalThumbPath,
      proxyPath: originalProxyPath,
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Media inspection', 'Risk report'],
      creditsUsed: 2,
      policyVersion: activePolicy?.versionId ?? null,
      policySnapshotChecksum: activePolicy?.snapshotChecksum ?? null,
      createdAt: nowIso,
      completedAt: nowIso,
    });

    await sourceStorage.scans.saveReport(
      scanId,
      {
        scanId,
        overallRisk: 'LOW_RISK',
        riskSummary: 'Bundle offline verification summary',
        disclaimer: 'Informational assessment only',
        domainReports: {} as any,
        riskCategories: {} as any,
        topIssues: [],
        policyConnections: [],
        timeline: [],
      } as any,
      { systemBypass: true }
    );

    await sourceStorage.evidence.saveEvidence(
      scanId,
      [
        {
          id: `ev_bundle_${suffix}`,
          scanId,
          domain: 'video_audio',
          timestampStart: 0,
          timestampEnd: 4,
          timestampLabel: '00:00',
          type: 'narration',
          category: 'original_contribution',
          severity: 'info',
          confidenceLevel: 'HIGH',
          provenance: 'measured_audio',
          source: 'audio_processor',
          label: 'Bundle Evidence Item',
          details: 'Verified narration evidence',
        },
      ],
      { systemBypass: true }
    );

    await sourceStorage.fingerprints.saveFingerprints(
      scanId,
      [
        {
          id: `fp_bundle_${suffix}`,
          scanId,
          userId: userOwner.id,
          fingerprintType: 'media_sha256',
          algorithm: 'sha256',
          algorithmVersion: 'sha256-v1',
          fingerprintHash: 'cafe1234deadbeef',
          signatureCount: 1,
          provenance: 'media_inspector',
          sourceStage: 'Media inspection',
        },
      ],
      { systemBypass: true }
    );

    await sourceStorage.detectionHistory.appendEvents(
      scanId,
      [
        {
          id: `dh_bundle_${suffix}`,
          scanId,
          userId: userOwner.id,
          detectionType: 'original_contribution',
          detectionKey: `det_bundle_${suffix}`,
          resultStatus: 'New',
          processingVersion: '1.0.0',
          idempotencyKey: `dh_idem_bundle_${suffix}`,
        },
      ],
      { systemBypass: true }
    );

    await sourceStorage.outcomeFeedback.createFeedback({
      scanId,
      userId: userOwner.id,
      category: 'remediation_outcome',
      outcomeValue: 'published_no_issue',
      idempotencyKey: `fb_idem_bundle_${suffix}`,
    });

    const sourceTableCounts = {
      users: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM users').get() as any).c),
      uploads: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM uploads').get() as any).c),
      scans: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM scans').get() as any).c),
      reports: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM reports').get() as any).c),
      evidence: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM evidence').get() as any).c),
      fingerprints: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM video_fingerprints').get() as any).c),
      detectionHistory: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM detection_history').get() as any).c),
      policyVersions: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM policy_versions').get() as any).c),
      outcomeFeedback: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM outcome_feedback').get() as any).c),
      subscriptions: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM subscriptions').get() as any).c),
      creditTransactions: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM credit_transactions').get() as any).c),
      webhookEvents: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM webhook_events').get() as any).c),
      stripePayments: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM stripe_payments').get() as any).c),
      billingAuditArchive: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM billing_audit_archive').get() as any).c),
    };

    const preBackupSourceUserCount = sourceTableCounts.users;
    const preBackupSourceScanCount = sourceTableCounts.scans;

    // Generate SQLite backup via existing repository service
    const dbBackupInfo = await sourceStorage.createBackup(bundleDir);
    const dbBackupFilename = path.basename(dbBackupInfo.backupPath);
    const parsedDbBackup = parseBackupFilename(dbBackupFilename);
    const dbCheck = verifyBackupIntegrity(dbBackupInfo.backupPath, {
      expectedBaseDir: bundleDir,
      activeDbPath: sourceDbPath,
      env: testEnv,
    });
    const postBackupSourceUsers = Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM users').get() as any).c);
    const postBackupSourceScans = Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM scans').get() as any).c);
    const sourceIntegrityPost = (sourceStorage.db.prepare('PRAGMA integrity_check;').get() as any)?.integrity_check;

    check(
      parsedDbBackup.isValidVideoRiskBackup &&
        dbCheck.valid &&
        dbCheck.maxMigrationVersion !== null &&
        dbCheck.maxMigrationVersion >= MIN_COMPATIBLE_MIGRATION_VERSION &&
        postBackupSourceUsers === preBackupSourceUserCount &&
        postBackupSourceScans === preBackupSourceScanCount &&
        sourceIntegrityPost === 'ok',
      'A. SQLite backup passes integrity, FK, 25-table schema, and migration checks while source DB stays unchanged'
    );

    // -----------------------------------------------------------------
    // B. ARCHIVE UPLOADS TREE & CHECKSUMS
    // -----------------------------------------------------------------
    const expectedUploadsFilename = 'EXPECTED_UPLOADS.sha256';
    const expectedUploadsPath = path.join(bundleDir, expectedUploadsFilename);
    const uploadsRelPathsForSum = collectFilesRecursively(sourceUploadsDir).map((rel) => `uploads/${rel}`);
    writeChecksumsFile(sourceUploadsParent, uploadsRelPathsForSum, expectedUploadsPath);

    const archiveFilename = 'uploads.tar.gz';
    const archivePath = path.join(bundleDir, archiveFilename);
    execFileSync('tar', ['-czf', archivePath, '-C', sourceUploadsParent, 'uploads'], { stdio: 'pipe' });
    fs.chmodSync(archivePath, 0o600);

    execFileSync('gzip', ['-t', archivePath], { stdio: 'pipe' });
    const archiveListing = execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' })
      .split(/\r?\n/)
      .filter(Boolean);

    check(
      archiveListing.some((entry) => entry === `uploads/.uploads_marker_${suffix}`) &&
        archiveListing.some((entry) => entry === `uploads/.hidden_meta/nested_${suffix}.json`) &&
        archiveListing.some((entry) => entry === `uploads/proxies/proxy_${suffix}.mp4`) &&
        archiveListing.some((entry) => entry === `uploads/frames/scan_${suffix}/frame_0001.jpg`) &&
        archiveListing.some((entry) => entry === `uploads/ocr_frames/scan_${suffix}/sub/ocr_0001.png`) &&
        archiveListing.some((entry) => entry === `uploads/nested/campaign_a/cut_01/extra_${suffix}.mp4`),
      'B. Uploads archive includes media, thumbnails, proxies, frames, ocr_frames, hidden dotfiles, and nested dirs'
    );

    // -----------------------------------------------------------------
    // C. BUNDLE MANIFEST (NO PII / NO SECRETS) & SHA256SUMS VERIFICATION
    // -----------------------------------------------------------------
    const manifest: BundleManifest = {
      backupVersion: `offline_test_${suffix}`,
      createdAtUtc: nowIso,
      environment: 'offline-test',
      quiescedWriter: true,
      schemaMigrationVersion: dbCheck.maxMigrationVersion!,
      databaseFilename: dbBackupFilename,
      uploadsArchiveFilename: archiveFilename,
      uploadsSha256Filename: expectedUploadsFilename,
      includesUploadsTree: true,
      includesHiddenFiles: true,
      uploadsFileCount: fixtureSpecs.length,
      recordSummary: {
        users: sourceTableCounts.users,
        scans: sourceTableCounts.scans,
        uploads: sourceTableCounts.uploads,
      },
    };
    const manifestPath = path.join(bundleDir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });

    const manifestText = fs.readFileSync(manifestPath, 'utf8');
    check(
      !manifestText.includes(userSecretEmail) &&
        !manifestText.includes(userSecretHash) &&
        !manifestText.includes(userSecretSalt) &&
        !manifestText.includes(scanTitle) &&
        !manifestText.includes('sk_live_') &&
        !manifestText.includes('sk_test_'),
      'C.1 Backup manifest.json contains metadata only without user PII, hashes, or secrets'
    );

    const shaSumsPath = path.join(bundleDir, 'SHA256SUMS');
    writeChecksumsFile(
      bundleDir,
      [dbBackupFilename, archiveFilename, 'manifest.json', expectedUploadsFilename],
      shaSumsPath
    );

    const bundlePrecheck = verifyBackupBundleBeforeRestore(bundleDir, sourceDbPath, testEnv);
    check(
      bundlePrecheck.valid && bundlePrecheck.manifest?.backupVersion === manifest.backupVersion,
      'C.2 Complete backup bundle passes SHA256SUMS, manifest, SQLite integrity, and tar.gz precheck'
    );

    // Record exact SHA-256 of original artifacts to prove immutability through restore & failure drills
    const originalBundleArtifactHashes = {
      dbBackup: sha256File(dbBackupInfo.backupPath),
      archive: sha256File(archivePath),
      manifest: sha256File(manifestPath),
      expectedUploads: sha256File(expectedUploadsPath),
      shaSums: sha256File(shaSumsPath),
    };

    // -----------------------------------------------------------------
    // D. ISOLATED RESTORE SIMULATION & READ-ONLY PARITY VERIFICATION
    // -----------------------------------------------------------------
    const isolatedRestoreRoot = path.join(tempRoot, 'isolated_restore');
    const restoredUploadsStage = path.join(isolatedRestoreRoot, 'uploads_stage');
    fs.mkdirSync(restoredUploadsStage, { recursive: true, mode: 0o700 });

    execFileSync('tar', ['-xzf', bundlePrecheck.archivePath!, '-C', restoredUploadsStage], { stdio: 'pipe' });
    const extractedUploadsShaCheck = verifyChecksumsFile(restoredUploadsStage, expectedUploadsPath);
    const restoredUploadsDir = path.join(restoredUploadsStage, 'uploads');

    check(
      extractedUploadsShaCheck.ok && extractedUploadsShaCheck.checkedCount === fixtureSpecs.length,
      'D.1 Extracted uploads directory matches EXPECTED_UPLOADS.sha256 for every file'
    );

    let allRestoredFilesMatch = true;
    for (const [relPath, expectedHash] of originalUploadHashes.entries()) {
      const extractedFile = path.join(restoredUploadsDir, relPath);
      if (!fs.existsSync(extractedFile) || sha256File(extractedFile) !== expectedHash) {
        allRestoredFilesMatch = false;
      }
    }
    check(
      allRestoredFilesMatch &&
        fs.existsSync(path.join(restoredUploadsDir, `.uploads_marker_${suffix}`)) &&
        fs.existsSync(path.join(restoredUploadsDir, `.hidden_meta/nested_${suffix}.json`)),
      'D.2 Restored uploads match original byte-for-byte including hidden dotfiles and nested dirs'
    );

    const dbRecoveryRes = await verifyRecoveryFromBackup({
      backupPath: bundlePrecheck.dbPath!,
      sourceStorage,
      expectedRecordCounts: sourceTableCounts,
      activeDbPath: sourceDbPath,
      env: testEnv,
      verifyRestoredRepo: async (restoredRepo) => {
        const rUser = await restoredRepo.users.getUser(userOwner.id);
        assert.strictEqual(rUser?.email, userSecretEmail);
        const rUpload = await restoredRepo.uploads.getUpload(fixtureSpecs[0].relPath);
        assert.strictEqual(rUpload?.filename, 'original_cut.mp4');
        const rScan = await restoredRepo.scans.getScan(scanId);
        assert.strictEqual(rScan?.videoTitle, scanTitle);
        assert.strictEqual(rScan?.policyVersion, activePolicy?.versionId ?? null);
        const rReport = await restoredRepo.scans.getReport(scanId);
        assert.strictEqual(rReport?.riskSummary, 'Bundle offline verification summary');
        const rEvidence = await restoredRepo.evidence.getEvidenceForUser(scanId, userOwner.id);
        assert.strictEqual(rEvidence.length, 1);
        const rFingerprints = await restoredRepo.fingerprints.getFingerprintsByScan(scanId, userOwner.id);
        assert.strictEqual(rFingerprints.length, 1);
        const rHistory = await restoredRepo.detectionHistory.getHistoryByScan(scanId, userOwner.id);
        assert.strictEqual(rHistory.length, 1);
        const rFeedback = await restoredRepo.outcomeFeedback.getFeedbackByScan(scanId, userOwner.id);
        assert.strictEqual(rFeedback.length, 1);
        const rSub = await restoredRepo.billing.getSubscription(`sub_active_${suffix}`);
        assert.strictEqual(rSub?.planId, 'pro');
        await restoredRepo.runTransaction(async (tx) => {
          const rPayment = tx.stripePayments[`pay_bundle_${suffix}`];
          assert.strictEqual(rPayment?.amountTotal, 1900);
        });
        const rArchive = await restoredRepo.getBillingAuditArchive?.();
        assert.ok(Array.isArray(rArchive) && rArchive.length >= 2);
      },
    });
    check(
      dbRecoveryRes.verified && dbRecoveryRes.recordCountComparisons.every((c) => c.matched),
      'D.3 Isolated SQLite restore verifies all application, Moat, policy, and billing records'
    );

    // Standalone isolated DB restore into a separate temp path for parity testing
    const parityDbPath = path.join(isolatedRestoreRoot, `restored_parity_${suffix}.db`);
    await sourceStorage.restoreBackup(bundlePrecheck.dbPath!, parityDbPath);
    const orphanCountBefore = collectFilesRecursively(restoredUploadsDir).length;
    const parityPass = verifyDbToUploadsParityReadOnly(parityDbPath, restoredUploadsDir);
    const orphanCountAfter = collectFilesRecursively(restoredUploadsDir).length;

    check(
      parityPass.missingFromDisk.length === 0 &&
        parityPass.referencedCount === 4 &&
        parityPass.orphanedOnDisk.includes(`frames/scan_${suffix}/frame_0001.jpg`) &&
        parityPass.orphanedOnDisk.includes(`ocr_frames/scan_${suffix}/sub/ocr_0001.png`) &&
        parityPass.orphanedOnDisk.includes(`.uploads_marker_${suffix}`) &&
        parityPass.orphanedOnDisk.includes(`.hidden_meta/nested_${suffix}.json`) &&
        orphanCountAfter === orphanCountBefore &&
        fs.existsSync(path.join(restoredUploadsDir, `frames/scan_${suffix}/frame_0001.jpg`)),
      'D.4 Read-only DB-to-uploads parity confirms 0 missing refs and reports orphaned/hidden files without deleting them'
    );

    // -----------------------------------------------------------------
    // E. FAILURE SAFETY (TAMPERED/MISSING ARTIFACTS ON CLONED BUNDLES)
    // -----------------------------------------------------------------
    // E.1 Corrupted database backup in cloned bundle
    const corruptDbBundle = path.join(tempRoot, 'fail_corrupt_db_bundle');
    copyDirectoryRecursive(bundleDir, corruptDbBundle);
    fs.writeFileSync(path.join(corruptDbBundle, dbBackupFilename), 'CORRUPTED_SQLITE_BYTES');
    const corruptDbRes = verifyBackupBundleBeforeRestore(corruptDbBundle, sourceDbPath, testEnv);
    check(
      !corruptDbRes.valid && (corruptDbRes.reason || '').includes('SHA-256 mismatch'),
      'E.1 Corrupted SQLite backup in bundle rejected fail-closed before restore'
    );

    // E.2 Corrupted uploads archive in cloned bundle
    const corruptArchiveBundle = path.join(tempRoot, 'fail_corrupt_archive_bundle');
    copyDirectoryRecursive(bundleDir, corruptArchiveBundle);
    fs.writeFileSync(path.join(corruptArchiveBundle, archiveFilename), Buffer.from('NOT_GZIP_TAR'));
    // Even if SHA256SUMS were recomputed for corrupt archive, gzip/tar validation still fails
    writeChecksumsFile(
      corruptArchiveBundle,
      [dbBackupFilename, archiveFilename, 'manifest.json', expectedUploadsFilename],
      path.join(corruptArchiveBundle, 'SHA256SUMS')
    );
    const corruptArchiveRes = verifyBackupBundleBeforeRestore(corruptArchiveBundle, sourceDbPath, testEnv);
    check(
      !corruptArchiveRes.valid && (corruptArchiveRes.reason || '').includes('Archive verification failed'),
      'E.2 Corrupted uploads.tar.gz rejected fail-closed by archive integrity gate before extraction'
    );

    // E.3 Missing manifest.json and missing SHA256SUMS
    const missingManifestBundle = path.join(tempRoot, 'fail_missing_manifest_bundle');
    copyDirectoryRecursive(bundleDir, missingManifestBundle);
    fs.unlinkSync(path.join(missingManifestBundle, 'manifest.json'));
    const missingManifestRes = verifyBackupBundleBeforeRestore(missingManifestBundle, sourceDbPath, testEnv);

    const missingShaBundle = path.join(tempRoot, 'fail_missing_sha_bundle');
    copyDirectoryRecursive(bundleDir, missingShaBundle);
    fs.unlinkSync(path.join(missingShaBundle, 'SHA256SUMS'));
    const missingShaRes = verifyBackupBundleBeforeRestore(missingShaBundle, sourceDbPath, testEnv);

    check(
      !missingManifestRes.valid && !missingShaRes.valid,
      'E.3 Missing manifest.json and missing SHA256SUMS both fail closed before restore'
    );

    // E.4 Missing referenced media triggers parity verification failure without mutating originals
    fs.unlinkSync(path.join(restoredUploadsDir, fixtureSpecs[2].relPath)); // remove restored proxy
    const parityFail = verifyDbToUploadsParityReadOnly(parityDbPath, restoredUploadsDir);
    check(
      parityFail.missingFromDisk.length === 1 &&
        parityFail.missingFromDisk[0] === fixtureSpecs[2].relPath,
      'E.4 Missing referenced media file detected as parity failure'
    );

    // Verify original database, original uploads tree, and original backup bundle remained untouched
    const originalUploadsIntact = fixtureSpecs.every((spec) => {
      const fullPath = path.join(sourceUploadsDir, spec.relPath);
      return fs.existsSync(fullPath) && sha256File(fullPath) === originalUploadHashes.get(spec.relPath);
    });
    const originalBundleIntact =
      sha256File(dbBackupInfo.backupPath) === originalBundleArtifactHashes.dbBackup &&
      sha256File(archivePath) === originalBundleArtifactHashes.archive &&
      sha256File(manifestPath) === originalBundleArtifactHashes.manifest &&
      sha256File(expectedUploadsPath) === originalBundleArtifactHashes.expectedUploads &&
      sha256File(shaSumsPath) === originalBundleArtifactHashes.shaSums;

    check(
      originalUploadsIntact &&
        originalBundleIntact &&
        (sourceStorage.db.prepare('PRAGMA integrity_check;').get() as any)?.integrity_check === 'ok',
      'E.5 Failure drills leave original SQLite DB, original uploads tree, and original backup bundle intact'
    );

    console.log(
      `\n🎉 OFFLINE BACKUP BUNDLE INTEGRATION TESTS PASSED: ${passed}/${passed} assertions passed!`
    );
  } finally {
    if (sourceStorage) {
      await sourceStorage.close();
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
    assert.strictEqual(fs.existsSync(tempRoot), false, 'Temporary backup bundle test root cleaned up cleanly');
  }
}

const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith(path.join('tests', 'backup_bundle_integration.test.ts'));
if (isDirectExecution) {
  runBackupBundleIntegrationTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ OFFLINE BACKUP BUNDLE INTEGRATION TEST FAILED:', err);
      process.exit(1);
    });
}
