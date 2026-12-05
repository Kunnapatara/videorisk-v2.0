import assert from 'node:assert';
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
  executeBackupRotation,
  getBackupInventory,
  parseBackupFilename,
  planBackupRotation,
  verifyBackupIntegrity,
  verifyRecoveryFromBackup,
} from '../src/server/services/backupManagerService';

export async function runBackupRotationAndRecoveryVerificationTests(): Promise<void> {
  console.log('\n=====================================================================');
  console.log('--- BACKUP INVENTORY, ROTATION PLANNER & RECOVERY VERIFICATION    ---');
  console.log('=====================================================================\n');

  const suffix = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `vrisk_backup_rot_${suffix}_`));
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
    const sourceDbPath = path.join(tempRoot, `sim_source_${suffix}.db`);
    const backupDir = path.join(tempRoot, 'backups');
    const nowIso = new Date().toISOString();

    // -----------------------------------------------------------------
    // 1. SIMULATED DATABASE POPULATION (ALL CRITICAL & BILLING TABLES)
    // -----------------------------------------------------------------
    sourceStorage = new SqliteStorageRepository(sourceDbPath, testEnv);
    const journalModeRow = sourceStorage.db.prepare('PRAGMA journal_mode;').get() as {
      journal_mode?: string;
    };
    check(
      String(journalModeRow?.journal_mode || '').toLowerCase() === 'wal',
      'Source simulated SQLite DB operates in WAL journal mode'
    );

    const userA = await sourceStorage.users.createUser(
      `recovery_creator_${suffix}@example.com`,
      'hash_a',
      'salt_a',
      50,
      'creator'
    );
    const userB = await sourceStorage.users.createUser(
      `recovery_deleted_${suffix}@example.com`,
      'hash_b',
      'salt_b',
      30,
      'pro'
    );

    // Populate billing records for userB and execute account deletion to populate billing_audit_archive
    await sourceStorage.billing.saveSubscription({
      id: `sub_rot_${suffix}`,
      userId: userB.id,
      planId: 'pro',
      status: 'active',
      currentPeriodEnd: new Date(Date.now() + 86400_000).toISOString(),
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await sourceStorage.billing.recordCreditTransaction({
      id: `ctx_manual_${suffix}`,
      userId: userB.id,
      delta: 15,
      balanceAfter: 45,
      type: 'MANUAL_GRANT',
      referenceId: `ref_${suffix}`,
      createdAt: nowIso,
    });
    const delRes = await sourceStorage.users.deleteAccount(userB.id);
    check(
      delRes.deleted === true && delRes.archivedBillingRecords >= 2,
      'Simulated DB populated billing_audit_archive via account deletion'
    );

    // Populate userA subscription, webhook event, scan, report, evidence, fingerprints, detection history, outcome feedback
    await sourceStorage.billing.saveSubscription({
      id: `sub_active_a_${suffix}`,
      userId: userA.id,
      planId: 'creator',
      status: 'active',
      currentPeriodEnd: new Date(Date.now() + 86400_000).toISOString(),
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await sourceStorage.billing.markEventProcessed({
      eventId: `evt_rot_${suffix}`,
      provider: 'stripe',
      eventType: 'checkout.session.completed',
      processedAt: nowIso,
      userId: userA.id,
      creditsGranted: 30,
      planGranted: 'creator',
    });

    const activePolicy = await sourceStorage.policyVersions.getActivePolicyVersion();
    const scanId = `scan_rot_${suffix}`;
    await sourceStorage.scans.createScan({
      id: scanId,
      userId: userA.id,
      videoTitle: 'Recovery Verification Cut',
      videoFilename: 'recovery_cut.mp4',
      videoPath: path.join(tempRoot, 'recovery_cut.mp4'),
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
        riskSummary: 'Verified recovery test summary',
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
          id: `ev_rot_${suffix}`,
          scanId,
          domain: 'video_audio',
          timestampStart: 1,
          timestampEnd: 5,
          timestampLabel: '00:01',
          type: 'narration',
          category: 'original_contribution',
          severity: 'info',
          confidenceLevel: 'HIGH',
          provenance: 'measured_audio',
          source: 'audio_processor',
          label: 'Recovery Evidence Item',
          details: 'Verified narration segment',
        },
      ],
      { systemBypass: true }
    );

    await sourceStorage.fingerprints.saveFingerprints(
      scanId,
      [
        {
          id: `fp_rot_${suffix}`,
          scanId,
          userId: userA.id,
          fingerprintType: 'media_sha256',
          algorithm: 'sha256',
          algorithmVersion: 'sha256-v1',
          fingerprintHash: 'deadbeef1234567890',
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
          id: `dh_rot_${suffix}`,
          scanId,
          userId: userA.id,
          detectionType: 'original_contribution',
          detectionKey: `det_key_${suffix}`,
          resultStatus: 'New',
          processingVersion: '1.0.0',
          idempotencyKey: `dh_idem_${suffix}`,
        },
      ],
      { systemBypass: true }
    );

    await sourceStorage.outcomeFeedback.createFeedback({
      scanId,
      userId: userA.id,
      category: 'remediation_outcome',
      outcomeValue: 'published_no_issue',
      idempotencyKey: `fb_idem_${suffix}`,
    });

    // Perform an extra WAL write right before backup without manual checkpointing
    await sourceStorage.users.addCredits(userA.id, 12);

    // -----------------------------------------------------------------
    // 2. BACKUP CREATION, NAMING, INVENTORY & RECOVERY VERIFICATION
    // -----------------------------------------------------------------
    const backup1 = await sourceStorage.createBackup(backupDir);
    const parsed1 = parseBackupFilename(path.basename(backup1.backupPath));
    check(
      parsed1.isValidVideoRiskBackup &&
        parsed1.backupType === 'sqlite_vacuum_into' &&
        parsed1.source === 'videorisk_sqlite' &&
        parsed1.parsedTimestampIso !== null,
      'Backup filename matches canonical VideoRisk naming convention'
    );

    const standaloneCheck = verifyBackupIntegrity(backup1.backupPath, {
      expectedBaseDir: backupDir,
      activeDbPath: sourceDbPath,
      env: testEnv,
    });
    check(
      standaloneCheck.valid &&
        standaloneCheck.integrityStatus === 'VERIFIED' &&
        standaloneCheck.maxMigrationVersion !== null &&
        standaloneCheck.maxMigrationVersion >= 16,
      'Standalone read-only verifyBackupIntegrity passes on WAL backup'
    );

    const sourceCounts = {
      users: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM users').get() as any).c),
      scans: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM scans').get() as any).c),
      reports: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM reports').get() as any).c),
      evidence: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM evidence').get() as any).c),
      fingerprints: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM video_fingerprints').get() as any).c),
      detectionHistory: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM detection_history').get() as any).c),
      outcomeFeedback: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM outcome_feedback').get() as any).c),
      billingAuditArchive: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM billing_audit_archive').get() as any).c),
      subscriptions: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM subscriptions').get() as any).c),
      creditTransactions: Number((sourceStorage.db.prepare('SELECT COUNT(*) as c FROM credit_transactions').get() as any).c),
    };

    const recoveryRes = await verifyRecoveryFromBackup({
      backupPath: backup1.backupPath,
      sourceStorage,
      expectedRecordCounts: sourceCounts,
      activeDbPath: sourceDbPath,
      env: testEnv,
      verifyRestoredRepo: async (restoredRepo) => {
        const rUser = await restoredRepo.users.getUser(userA.id);
        assert.strictEqual(rUser?.email, userA.email, 'Restored user email matches');
        assert.strictEqual(rUser?.creditsRemaining, 62, 'Restored WAL credit balance (50 + 12 = 62) matches');

        const rScan = await restoredRepo.scans.getScan(scanId);
        assert.strictEqual(rScan?.videoTitle, 'Recovery Verification Cut', 'Restored scan title matches');
        assert.strictEqual(rScan?.policyVersion, activePolicy?.versionId, 'Restored scan policyVersion matches');

        const rReport = await restoredRepo.scans.getReport(scanId);
        assert.strictEqual(rReport?.riskSummary, 'Verified recovery test summary', 'Restored report matches');

        const rEvidence = await restoredRepo.evidence.getEvidenceForUser(scanId, userA.id);
        assert.strictEqual(rEvidence.length, 1, 'Restored evidence count matches');
        assert.strictEqual(rEvidence[0].label, 'Recovery Evidence Item', 'Restored evidence item matches');

        const rFingerprints = await restoredRepo.fingerprints.getFingerprintsByScan(scanId, userA.id);
        assert.strictEqual(rFingerprints.length, 1, 'Restored fingerprint count matches');
        assert.strictEqual(rFingerprints[0].fingerprintHash, 'deadbeef1234567890', 'Restored fingerprint hash matches');

        const rHistory = await restoredRepo.detectionHistory.getHistoryByScan(scanId, userA.id);
        assert.strictEqual(rHistory.length, 1, 'Restored detection history count matches');
        assert.strictEqual(rHistory[0].resultStatus, 'New', 'Restored detection history status matches');

        const rFeedback = await restoredRepo.outcomeFeedback.getFeedbackByScan(scanId, userA.id);
        assert.strictEqual(rFeedback.length, 1, 'Restored outcome feedback count matches');
        assert.strictEqual(rFeedback[0].outcomeValue, 'published_no_issue', 'Restored outcome feedback value matches');

        const rAudit = await restoredRepo.getBillingAuditArchive?.();
        assert.ok(Array.isArray(rAudit) && rAudit.length >= 2, 'Restored billing audit archive records preserved');
      },
    });

    check(
      recoveryRes.verified &&
        recoveryRes.integrityCheckPassed &&
        recoveryRes.foreignKeyCheckPassed &&
        recoveryRes.requiredTablesPresent &&
        recoveryRes.migrationCompatible &&
        recoveryRes.cleanedUpIsolatedArtifacts &&
        recoveryRes.recordCountComparisons.every((c) => c.matched),
      'Full isolated Recovery Verification passed across all core, Moat, WAL, and billing audit tables'
    );

    // -----------------------------------------------------------------
    // 3. BACKUP INVENTORY & ROTATION PLANNER (DRY-RUN DEFAULT & SAFETY)
    // -----------------------------------------------------------------
    // Create 4 more dated valid backups in backupDir to test count & age rotation
    const baseMs = Date.UTC(2026, 11, 3, 12, 0, 0, 0);
    const makeTsName = (offsetHours: number, hex: string) => {
      const iso = new Date(baseMs - offsetHours * 3600_000).toISOString().replace(/[:.]/g, '-');
      return `videorisk_backup_${iso}_${hex}.db`;
    };

    const syntheticDir = path.join(tempRoot, 'rotation_pool');
    fs.mkdirSync(syntheticDir, { recursive: true });

    const bNewest = path.join(syntheticDir, makeTsName(1, 'aaaa1111'));
    const bMid1 = path.join(syntheticDir, makeTsName(12, 'bbbb2222'));
    const bMid2 = path.join(syntheticDir, makeTsName(48, 'cccc3333'));
    const bOld1 = path.join(syntheticDir, makeTsName(200, 'dddd4444'));
    const bOld2 = path.join(syntheticDir, makeTsName(400, 'eeee5555'));

    for (const target of [bNewest, bMid1, bMid2, bOld1, bOld2]) {
      fs.copyFileSync(backup1.backupPath, target);
    }

    // Add hazardous / non-backup / corrupt / symlink artifacts to rotation_pool
    const corruptNamedBackup = path.join(syntheticDir, makeTsName(500, 'ffff6666'));
    fs.writeFileSync(corruptNamedBackup, 'NOT_A_VALID_SQLITE_FILE');

    const emptyNamedBackup = path.join(syntheticDir, makeTsName(600, '00007777'));
    fs.writeFileSync(emptyNamedBackup, '');

    const nonBackupTxt = path.join(syntheticDir, 'operator_notes.txt');
    fs.writeFileSync(nonBackupTxt, 'do not touch');

    const decoyProdName = path.join(syntheticDir, 'videorisk.db');
    fs.copyFileSync(backup1.backupPath, decoyProdName);

    const externalTarget = path.join(tempRoot, 'outside_important_file.db');
    fs.writeFileSync(externalTarget, 'SENSITIVE_EXTERNAL_TARGET');
    const symlinkInBackupDir = path.join(syntheticDir, makeTsName(700, '99998888'));
    fs.symlinkSync(externalTarget, symlinkInBackupDir);

    const capturedInventoryLogs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args: any[]) => capturedInventoryLogs.push(args.map(String).join(' '));
    console.error = (...args: any[]) => capturedInventoryLogs.push(args.map(String).join(' '));

    let invResult;
    try {
      invResult = getBackupInventory(syntheticDir, { activeDbPath: sourceDbPath, env: testEnv });
    } finally {
      console.log = origLog;
      console.error = origErr;
    }

    check(
      invResult.exists &&
        invResult.isSafeDirectory &&
        invResult.summary.verifiedCount === 5 &&
        invResult.summary.failedCount === 2 &&
        invResult.summary.rejectedSymlinkCount === 1 &&
        invResult.summary.skippedNonBackupCount === 2,
      'Backup inventory accurately classifies verified, corrupt/empty failed, symlink, and non-backup entries'
    );

    const serializedInv = JSON.stringify(invResult) + capturedInventoryLogs.join('\n');
    check(
      !serializedInv.includes(userA.email) && !serializedInv.includes('Recovery Verification Cut'),
      'Backup inventory and logs never expose PII or database row contents'
    );

    // Dry-run rotation plan: keep max 2, max age 72h (now = baseMs)
    const plan = planBackupRotation({
      backupDir: syntheticDir,
      maxBackupsToKeep: 2,
      maxAgeHours: 72,
      nowMs: baseMs,
      activeDbPath: sourceDbPath,
      env: testEnv,
    });

    check(
      plan.dryRun === true && plan.executionDisabled === true && plan.deletedCount === 0,
      'Rotation planner defaults to dry-run with execution disabled and 0 deletions'
    );
    check(
      plan.retainedBackups.length === 2 &&
        plan.retainedBackups[0].filename === path.basename(bNewest) &&
        plan.retainedBackups[0].reasonCode === 'LATEST_VERIFIED_RECOVERY_POINT' &&
        plan.retainedBackups[1].filename === path.basename(bMid1),
      'Rotation planner retains latest verified backup and newest keep-count backups'
    );
    check(
      plan.candidatesToRotate.length === 3 &&
        plan.candidatesToRotate.some((c) => c.filename === path.basename(bMid2) && c.reasonCode === 'EXCEEDS_MAX_BACKUP_COUNT') &&
        plan.candidatesToRotate.some((c) => c.filename === path.basename(bOld1) && c.reasonCode === 'EXCEEDS_COUNT_AND_AGE') &&
        plan.candidatesToRotate.some((c) => c.filename === path.basename(bOld2) && c.reasonCode === 'EXCEEDS_COUNT_AND_AGE'),
      'Rotation planner identifies count- and age-eligible candidates with accurate reason codes'
    );

    const expectedReclaim =
      fs.statSync(bMid2).size + fs.statSync(bOld1).size + fs.statSync(bOld2).size;
    check(
      plan.estimatedReclaimBytes === expectedReclaim && plan.estimatedReclaimBytes > 0,
      'Rotation planner computes exact estimatedReclaimBytes'
    );

    // Verify hazardous items were protected and NEVER placed in candidatesToRotate
    const candidateNames = new Set(plan.candidatesToRotate.map((c) => c.filename));
    check(
      !candidateNames.has(path.basename(corruptNamedBackup)) &&
        !candidateNames.has(path.basename(emptyNamedBackup)) &&
        !candidateNames.has(path.basename(nonBackupTxt)) &&
        !candidateNames.has(path.basename(decoyProdName)) &&
        !candidateNames.has(path.basename(symlinkInBackupDir)),
      'Rotation planner never selects corrupt/empty backups, symlinks, non-backup files, or production DB names'
    );

    // Verify zero files were deleted on disk (including all backups and external symlink target)
    check(
      fs.existsSync(bNewest) &&
        fs.existsSync(bMid1) &&
        fs.existsSync(bMid2) &&
        fs.existsSync(bOld1) &&
        fs.existsSync(bOld2) &&
        fs.existsSync(corruptNamedBackup) &&
        fs.existsSync(emptyNamedBackup) &&
        fs.existsSync(nonBackupTxt) &&
        fs.existsSync(decoyProdName) &&
        fs.existsSync(externalTarget),
      'Dry-run rotation leaves every file on disk and external symlink target intact'
    );

    // Verify minimum 1 recovery point guard even when maxBackupsToKeep = 0 and maxAgeMs = 1
    const strictKeepZeroPlan = planBackupRotation({
      backupDir: syntheticDir,
      maxBackupsToKeep: 0,
      maxAgeMs: 1,
      nowMs: baseMs,
      activeDbPath: sourceDbPath,
      env: testEnv,
    });
    check(
      strictKeepZeroPlan.retainedBackups.length === 1 &&
        strictKeepZeroPlan.retainedBackups[0].filename === path.basename(bNewest) &&
        strictKeepZeroPlan.retainedBackups[0].reasonCode === 'LATEST_VERIFIED_RECOVERY_POINT',
      'Rotation guard refuses to leave 0 recovery points even when maxBackupsToKeep=0 and maxAgeMs=1'
    );

    // Verify dryRun: false & executeBackupRotation fail closed
    let nonDryRunBlocked = false;
    try {
      planBackupRotation({
        backupDir: syntheticDir,
        maxBackupsToKeep: 1,
        dryRun: false,
      });
    } catch (err: any) {
      nonDryRunBlocked = String(err?.message || '').includes('ROTATION_EXECUTION_DISABLED');
    }
    check(nonDryRunBlocked, 'Rotation planner blocks dryRun=false fail-closed');

    let execBlocked = false;
    try {
      executeBackupRotation({ backupDir: syntheticDir, allowDestructiveExecution: true, confirmDeletion: 'CONFIRM' });
    } catch (err: any) {
      execBlocked = String(err?.message || '').includes('ROTATION_EXECUTION_DISABLED');
    }
    check(execBlocked, 'executeBackupRotation remains disabled and fails closed');

    // -----------------------------------------------------------------
    // 4. FAILURE HANDLING REGRESSION MATRIX (10 CASES)
    // -----------------------------------------------------------------
    // Case 1: Missing backup directory
    const missingDirPath = path.join(tempRoot, 'does_not_exist_backups');
    const missingInv = getBackupInventory(missingDirPath);
    const missingPlan = planBackupRotation({ backupDir: missingDirPath, maxBackupsToKeep: 2 });
    check(
      !missingInv.exists &&
        missingInv.errorCode === 'BACKUP_DIR_MISSING' &&
        !missingPlan.directorySafe &&
        missingPlan.errorCode === 'BACKUP_DIR_MISSING',
      'Failure Case 1: Missing backup directory returns BACKUP_DIR_MISSING safely'
    );

    // Case 2: Corrupted backup file
    const corruptRes = verifyBackupIntegrity(corruptNamedBackup, { expectedBaseDir: syntheticDir });
    check(
      !corruptRes.valid && corruptRes.integrityStatus === 'FAILED' && corruptRes.errorCode === 'CORRUPT_SQLITE',
      'Failure Case 2: Corrupted backup file fails verification with CORRUPT_SQLITE'
    );

    // Case 3: Backup verification fails (incompatible migration / missing tables / integrity check fail)
    const oldSchemaBackup = path.join(tempRoot, `videorisk_backup_2026-12-01T00-00-00-000Z_1234abcd.db`);
    const oldDb = new DatabaseSync(oldSchemaBackup);
    oldDb.exec('CREATE TABLE users (id TEXT PRIMARY KEY); CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY); INSERT INTO schema_migrations VALUES (1);');
    oldDb.close();
    const missingTableCheck = verifyBackupIntegrity(oldSchemaBackup);
    check(
      !missingTableCheck.valid && missingTableCheck.errorCode === 'MISSING_REQUIRED_TABLES',
      'Failure Case 3: Incomplete schema backup rejected with MISSING_REQUIRED_TABLES'
    );

    // Case 4: Restore destination already exists
    const existingTarget = path.join(tempRoot, `existing_restore_${suffix}.db`);
    fs.writeFileSync(existingTarget, 'PREEXISTING_DATA');
    let existingBlocked = false;
    try {
      await sourceStorage.restoreBackup(backup1.backupPath, existingTarget);
    } catch (err: any) {
      existingBlocked = String(err?.message || '').includes('Refusing to overwrite');
    }
    check(
      existingBlocked && fs.readFileSync(existingTarget, 'utf8') === 'PREEXISTING_DATA',
      'Failure Case 4: Restore refuses existing destination without modifying preexisting file'
    );

    // Case 5: Invalid backup path (empty, null byte, missing file, directory)
    const emptyPathCheck = verifyBackupIntegrity('');
    const nullPathCheck = verifyBackupIntegrity(`${backup1.backupPath}\0bad`);
    const missingFileCheck = verifyBackupIntegrity(path.join(tempRoot, 'missing_file.db'));
    const dirAsFileCheck = verifyBackupIntegrity(syntheticDir);
    let restoreInvalidBlocked = false;
    try {
      await sourceStorage.restoreBackup(syntheticDir, path.join(tempRoot, `dir_target_${suffix}.db`));
    } catch {
      restoreInvalidBlocked = true;
    }
    check(
      !emptyPathCheck.valid &&
        emptyPathCheck.errorCode === 'INVALID_BACKUP_PATH' &&
        !nullPathCheck.valid &&
        nullPathCheck.errorCode === 'INVALID_BACKUP_PATH' &&
        !missingFileCheck.valid &&
        missingFileCheck.errorCode === 'BACKUP_FILE_MISSING' &&
        !dirAsFileCheck.valid &&
        dirAsFileCheck.errorCode === 'NON_REGULAR_FILE' &&
        restoreInvalidBlocked,
      'Failure Case 5: Invalid backup paths (empty, null-byte, missing, directory) rejected safely'
    );

    // Case 6: Rotation encounters symlinked backup directory AND file symlink inside backup dir
    const symlinkBackupDir = path.join(tempRoot, 'symlink_backups_dir');
    fs.symlinkSync(syntheticDir, symlinkBackupDir);
    const symlinkDirPlan = planBackupRotation({ backupDir: symlinkBackupDir, maxBackupsToKeep: 1 });
    let createBackupSymlinkDirBlocked = false;
    try {
      await sourceStorage.createBackup(symlinkBackupDir);
    } catch {
      createBackupSymlinkDirBlocked = true;
    }
    check(
      !symlinkDirPlan.directorySafe &&
        symlinkDirPlan.errorCode === 'BACKUP_DIR_SYMLINK' &&
        symlinkDirPlan.candidatesToRotate.length === 0 &&
        createBackupSymlinkDirBlocked,
      'Failure Case 6: Symlinked backup directory & entry symlinks rejected and never followed'
    );

    // Case 7: Rotation encounters non-backup file
    const nonBackupPlanItem = plan.protectedEntries.find(
      (p) => p.filename === path.basename(nonBackupTxt)
    );
    check(
      nonBackupPlanItem !== undefined && nonBackupPlanItem.reasonCode === 'PROTECTED_NON_BACKUP_FILE',
      'Failure Case 7: Non-backup file excluded with PROTECTED_NON_BACKUP_FILE'
    );

    // Case 8: Rotation encounters failed/unverified backup
    const failedPlanItem = plan.protectedEntries.find(
      (p) => p.filename === path.basename(corruptNamedBackup)
    );
    check(
      failedPlanItem !== undefined && failedPlanItem.reasonCode === 'PROTECTED_UNVERIFIED_OR_FAILED',
      'Failure Case 8: Unverified/failed backup protected with PROTECTED_UNVERIFIED_OR_FAILED'
    );

    // Case 9: Rotation encounters latest verified backup with only 1 backup present
    const singleDir = path.join(tempRoot, 'single_backup_dir');
    fs.mkdirSync(singleDir, { recursive: true });
    const singleBackup = path.join(singleDir, makeTsName(240, '11223344'));
    fs.copyFileSync(backup1.backupPath, singleBackup);
    const singlePlan = planBackupRotation({
      backupDir: singleDir,
      maxBackupsToKeep: 1,
      maxAgeHours: 1,
      nowMs: baseMs,
    });
    check(
      singlePlan.retainedBackups.length === 1 &&
        singlePlan.candidatesToRotate.length === 0 &&
        singlePlan.retainedBackups[0].reasonCode === 'LATEST_VERIFIED_RECOVERY_POINT',
      'Failure Case 9: Single aged verified backup is retained as LATEST_VERIFIED_RECOVERY_POINT'
    );

    // Case 10: Recovery fails mid-process -> temp artifacts cleaned up & original backup intact
    const fkBrokenBackup = path.join(tempRoot, `fk_midfail_${suffix}.db`);
    fs.copyFileSync(backup1.backupPath, fkBrokenBackup);
    const fkDb = new DatabaseSync(fkBrokenBackup);
    fkDb.exec('PRAGMA foreign_keys = OFF;');
    fkDb.exec(
      `INSERT INTO detection_history (id, scan_id, user_id, detection_type, detection_key, result_status, processing_version, idempotency_key, detected_at, created_at) VALUES ('dh_bad', 'no_scan', 'no_user', 'original_contribution', 'k', 'New', '1.0', 'idem_bad', '${nowIso}', '${nowIso}');`
    );
    fkDb.close();

    const fkRestoreTarget = path.join(tempRoot, `fk_midfail_dest_${suffix}.db`);
    const origBackupBytes = fs.readFileSync(fkBrokenBackup);
    let midRecoveryFailed = false;
    try {
      await sourceStorage.restoreBackup(fkBrokenBackup, fkRestoreTarget);
    } catch {
      midRecoveryFailed = true;
    }

    let verifyRecoveryMidFailed = false;
    try {
      await verifyRecoveryFromBackup({
        backupPath: fkBrokenBackup,
        sourceStorage,
        activeDbPath: sourceDbPath,
        env: testEnv,
      });
    } catch {
      verifyRecoveryMidFailed = true;
    }

    check(
      midRecoveryFailed &&
        verifyRecoveryMidFailed &&
        !fs.existsSync(fkRestoreTarget) &&
        !fs.existsSync(`${fkRestoreTarget}-wal`) &&
        !fs.existsSync(`${fkRestoreTarget}-shm`) &&
        fs.readFileSync(fkBrokenBackup).equals(origBackupBytes),
      'Failure Case 10: Mid-recovery failure cleans up destination artifacts and preserves original backup'
    );

    console.log(
      `\n🎉 BACKUP ROTATION & RECOVERY VERIFICATION PASSED: ${passed}/${passed} assertions passed!`
    );
  } finally {
    if (sourceStorage) {
      await sourceStorage.close();
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

const isDirectExecution =
  process.argv[1] &&
  path
    .resolve(process.argv[1])
    .endsWith(path.join('tests', 'backup_rotation_and_recovery_verification.test.ts'));
if (isDirectExecution) {
  runBackupRotationAndRecoveryVerificationTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ BACKUP ROTATION & RECOVERY VERIFICATION FAILED:', err);
      process.exit(1);
    });
}
