import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  enforceTestDatabaseIsolation,
  getDefaultTestDatabasePath,
} from '../src/server/storage/testIsolation';

process.env.VIDEORISK_TEST_RUN = 'true';
if (!process.env.DATABASE_PATH && !process.env.TEST_DATABASE_PATH) {
  process.env.TEST_DATABASE_PATH = getDefaultTestDatabasePath();
}
enforceTestDatabaseIsolation();

import { createStorage, IStorageRepository } from '../src/server/storage';
import { RetentionService } from '../src/server/services/retentionService';

export async function runRetentionQueueLookupFailsafeTests(): Promise<void> {
  console.log('\n================================================================');
  console.log('--- REGRESSION: RETENTION QUEUE LOOKUP FAIL-SAFE (TESTS A-F) ---');
  console.log('================================================================\n');

  const suffix = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `vrisk_ret_qfail_${suffix}_`));
  const baseNow = Date.now();
  const tenDaysAgo = new Date(baseNow - 10 * 24 * 3600 * 1000).toISOString();
  const staleMtime = new Date(baseNow - 48 * 3600 * 1000);

  const retentionEnv: NodeJS.ProcessEnv = {
    ...process.env,
    RETENTION_CLEANUP_ENABLED: 'true',
    MEDIA_RETENTION_HOURS: '168',
    TEMP_ARTIFACT_RETENTION_HOURS: '24',
  };

  let passed = 0;
  const check = (cond: boolean, label: string) => {
    assert.ok(cond, label);
    passed++;
    console.log(`  ✅ PASS: ${label}`);
  };

  try {
    // =========================================================================
    // TEST A & B & C & F:
    //   - CLEANUP_PENDING protection on queue lookup failure
    //   - Expired COMPLETED & FAILED terminal scans protection
    //   - Linked Temporary Artifacts protection (while unlinked stale temp removed)
    //   - Error count increment & log redaction (zero secrets/tokens/PII)
    // =========================================================================
    const dbPath1 = path.join(tempRoot, 'test_abc.db');
    const uploadDir1 = path.join(tempRoot, 'uploads_abc');
    const proxiesDir1 = path.join(uploadDir1, 'proxies');
    const framesDir1 = path.join(uploadDir1, 'frames');
    const ocrDir1 = path.join(uploadDir1, 'ocr_frames');
    fs.mkdirSync(proxiesDir1, { recursive: true });
    fs.mkdirSync(framesDir1, { recursive: true });
    fs.mkdirSync(ocrDir1, { recursive: true });

    const baseStorage = createStorage(dbPath1, { ...process.env, STORAGE_ENGINE: 'sqlite' });
    const user = await baseStorage.users.createUser(`ret_qfail_${suffix}@example.com`, 'h', 's', 20, 'creator');

    // Test A: CLEANUP_PENDING scan
    const pendingScanId = `scan_pending_qfail_${suffix}`;
    const pendingVideo = path.join(uploadDir1, `pending_vid_${suffix}.mp4`);
    const pendingProxy = path.join(proxiesDir1, `proxy_pending_vid_${suffix}.mp4`);
    const pendingThumb = path.join(uploadDir1, `pending_thumb_${suffix}.jpg`);
    const pendingFrameSubdir = path.join(framesDir1, `${pendingScanId}_1`);
    const pendingFrameFile = path.join(pendingFrameSubdir, 'frame_001.jpg');
    fs.mkdirSync(pendingFrameSubdir, { recursive: true });
    fs.writeFileSync(pendingVideo, 'pending-video');
    fs.writeFileSync(pendingProxy, 'pending-proxy');
    fs.writeFileSync(pendingThumb, 'pending-thumb');
    fs.writeFileSync(pendingFrameFile, 'pending-frame');

    await baseStorage.scans.createScan({
      id: pendingScanId,
      userId: user.id,
      videoTitle: 'Pending Queue Fail Scan',
      videoFilename: path.basename(pendingVideo),
      videoPath: pendingVideo,
      proxyPath: pendingProxy,
      thumbnailPath: pendingThumb,
      scanMode: 'standard',
      status: 'CLEANUP_PENDING',
      currentStage: 'Risk report',
      completedStages: ['Upload'],
      creditsUsed: 1,
      createdAt: tenDaysAgo,
    });

    // Test B1: Aged COMPLETED scan
    const expiredCompletedId = `scan_exp_comp_qfail_${suffix}`;
    const compVideo = path.join(uploadDir1, `comp_vid_${suffix}.mp4`);
    const compProxy = path.join(proxiesDir1, `proxy_comp_vid_${suffix}.mp4`);
    const compThumb = path.join(uploadDir1, `comp_thumb_${suffix}.jpg`);
    fs.writeFileSync(compVideo, 'comp-video');
    fs.writeFileSync(compProxy, 'comp-proxy');
    fs.writeFileSync(compThumb, 'comp-thumb');

    await baseStorage.scans.createScan({
      id: expiredCompletedId,
      userId: user.id,
      videoTitle: 'Expired Completed Queue Fail',
      videoFilename: path.basename(compVideo),
      videoPath: compVideo,
      proxyPath: compProxy,
      thumbnailPath: compThumb,
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Risk report'],
      creditsUsed: 1,
      createdAt: tenDaysAgo,
      completedAt: tenDaysAgo,
    });

    // Test B2: Aged FAILED scan
    const expiredFailedId = `scan_exp_fail_qfail_${suffix}`;
    const failVideo = path.join(uploadDir1, `fail_vid_${suffix}.mp4`);
    const failProxy = path.join(proxiesDir1, `proxy_fail_vid_${suffix}.mp4`);
    const failThumb = path.join(uploadDir1, `fail_thumb_${suffix}.jpg`);
    fs.writeFileSync(failVideo, 'fail-video');
    fs.writeFileSync(failProxy, 'fail-proxy');
    fs.writeFileSync(failThumb, 'fail-thumb');

    await baseStorage.scans.createScan({
      id: expiredFailedId,
      userId: user.id,
      videoTitle: 'Expired Failed Queue Fail',
      videoFilename: path.basename(failVideo),
      videoPath: failVideo,
      proxyPath: failProxy,
      thumbnailPath: failThumb,
      scanMode: 'standard',
      status: 'FAILED',
      currentStage: 'Audio & transcript',
      completedStages: ['Upload'],
      creditsUsed: 1,
      createdAt: tenDaysAgo,
      completedAt: tenDaysAgo,
    });

    // Test C: Stale Temporary Artifacts linked to protected scan vs unrelated stale tmp
    const linkedFrameSubdir = path.join(framesDir1, `${expiredCompletedId}_frames`);
    const linkedFrameImg = path.join(linkedFrameSubdir, 'f_001.jpg');
    const linkedOcrSubdir = path.join(ocrDir1, `${expiredCompletedId}_ocr`);
    const linkedOcrImg = path.join(linkedOcrSubdir, 'o_001.png');
    const linkedOcrTopFile = path.join(ocrDir1, `${expiredCompletedId}_frame.png`);
    const linkedTmpFile = path.join(uploadDir1, `${expiredCompletedId}_chunk.tmp`);
    const linkedProxyProbeTmp = path.join(proxiesDir1, `.probe_${expiredFailedId}.tmp`);
    const unrelatedStaleTmp = path.join(uploadDir1, '.probe_unrelated_orphan.tmp');

    fs.mkdirSync(linkedFrameSubdir, { recursive: true });
    fs.mkdirSync(linkedOcrSubdir, { recursive: true });
    fs.writeFileSync(linkedFrameImg, 'linked-frame');
    fs.writeFileSync(linkedOcrImg, 'linked-ocr');
    fs.writeFileSync(linkedOcrTopFile, 'linked-ocr-top');
    fs.writeFileSync(linkedTmpFile, 'linked-tmp');
    fs.writeFileSync(linkedProxyProbeTmp, 'linked-probe');
    fs.writeFileSync(unrelatedStaleTmp, 'unrelated-stale');

    for (const f of [
      pendingFrameFile,
      linkedFrameImg,
      linkedOcrImg,
      linkedOcrTopFile,
      linkedTmpFile,
      linkedProxyProbeTmp,
      unrelatedStaleTmp,
    ]) {
      fs.utimesSync(f, staleMtime, staleMtime);
    }

    const secretToken = 'tok_live_secret_do_not_log_98765';
    const resetTok = 'reset_token_secret_xyz_111';
    const victimEmail = 'sensitive_creator@private-domain.com';

    const failingQueueStorage: IStorageRepository = {
      ...baseStorage,
      queue: {
        ...baseStorage.queue,
        getJobByScanId: async (_scanId: string) => {
          const err: any = new Error(
            `SQLITE_BUSY auth=Bearer ${secretToken} resetToken=${resetTok} user=${victimEmail}`
          );
          err.code = 'SQLITE_BUSY';
          throw err;
        },
      },
    };

    const capturedLogs: string[] = [];
    const origError = console.error;
    const origLog = console.log;
    console.error = (...args: any[]) => capturedLogs.push(args.map(String).join(' '));
    console.log = (...args: any[]) => capturedLogs.push(args.map(String).join(' '));

    let summary1;
    try {
      const retSvc = new RetentionService({
        storage: failingQueueStorage,
        uploadDir: uploadDir1,
        env: retentionEnv,
        nowFn: () => baseNow,
      });
      summary1 = await retSvc.runCleanupSweep();
    } finally {
      console.error = origError;
      console.log = origLog;
    }

    // Assertions for Test A
    check(
      fs.existsSync(pendingVideo) &&
        fs.existsSync(pendingProxy) &&
        fs.existsSync(pendingThumb) &&
        fs.existsSync(pendingFrameFile),
      'Test A: CLEANUP_PENDING media files and frames preserved when getJobByScanId throws'
    );
    const pendingAfter = await baseStorage.scans.getScan(pendingScanId);
    check(
      pendingAfter !== null &&
        pendingAfter.status === 'CLEANUP_PENDING' &&
        (pendingAfter.metadata as any)?.mediaExpired !== true,
      'Test A: CLEANUP_PENDING scan record not purged and not marked deleted/expired'
    );
    check(
      summary1.pendingScansReconciled === 0 && summary1.pendingScansPurged === 0,
      'Test A: RetentionSummary pendingScansReconciled & pendingScansPurged remain 0'
    );

    // Assertions for Test B
    check(
      fs.existsSync(compVideo) &&
        fs.existsSync(compProxy) &&
        fs.existsSync(compThumb) &&
        fs.existsSync(failVideo) &&
        fs.existsSync(failProxy) &&
        fs.existsSync(failThumb),
      'Test B: Aged COMPLETED and FAILED scan media (video, proxy, thumbnail) preserved when queue lookup throws'
    );
    const compAfter = await baseStorage.scans.getScan(expiredCompletedId);
    const failAfter = await baseStorage.scans.getScan(expiredFailedId);
    check(
      compAfter?.videoPath === compVideo &&
        (compAfter?.metadata as any)?.mediaExpired !== true &&
        failAfter?.videoPath === failVideo &&
        (failAfter?.metadata as any)?.mediaExpired !== true &&
        summary1.expiredScansMediaCleaned === 0,
      'Test B: Terminal scans keep paths & do not mark metadata mediaExpired=true'
    );

    // Assertions for Test C
    check(
      fs.existsSync(linkedFrameImg) &&
        fs.existsSync(linkedOcrImg) &&
        fs.existsSync(linkedOcrTopFile) &&
        fs.existsSync(linkedTmpFile) &&
        fs.existsSync(linkedProxyProbeTmp),
      'Test C: Temporary artifacts linked to protected scans survive sweep'
    );
    check(
      !fs.existsSync(unrelatedStaleTmp) && summary1.tempArtifactsRemoved === 1,
      'Test C: Unrelated stale temporary artifact still cleaned normally'
    );

    // Assertions for Test F
    const joinedLogText = capturedLogs.join('\n');
    check(summary1.errors === 3, `Test F: RetentionSummary errors incremented per failed queue lookup (got ${summary1.errors})`);
    check(
      !joinedLogText.includes(secretToken) &&
        !joinedLogText.includes(resetTok) &&
        !joinedLogText.includes(victimEmail),
      'Test F: Error logs omit raw exception secrets, tokens, and PII'
    );

    await baseStorage.close?.();

    // =========================================================================
    // TEST D & E:
    //   - Partial queue failure: Scan 1 protected, Scan 2 & Scan 3 continue cleanup normally
    //   - Recovery on next sweep once getJobByScanId recovers
    // =========================================================================
    const dbPath2 = path.join(tempRoot, 'test_de.db');
    const uploadDir2 = path.join(tempRoot, 'uploads_de');
    const framesDir2 = path.join(uploadDir2, 'frames');
    fs.mkdirSync(framesDir2, { recursive: true });

    const recStorage = createStorage(dbPath2, { ...process.env, STORAGE_ENGINE: 'sqlite' });
    const recUser = await recStorage.users.createUser(`ret_rec_${suffix}@example.com`, 'h', 's', 20, 'creator');

    const scan1Id = `scan_d_fail_${suffix}`;
    const scan1Vid = path.join(uploadDir2, `scan1_${suffix}.mp4`);
    const scan1FrameDir = path.join(framesDir2, `${scan1Id}_1`);
    const scan1Frame = path.join(scan1FrameDir, 'frame_1.jpg');
    fs.mkdirSync(scan1FrameDir, { recursive: true });
    fs.writeFileSync(scan1Vid, 'scan1-video');
    fs.writeFileSync(scan1Frame, 'scan1-frame');
    fs.utimesSync(scan1Frame, staleMtime, staleMtime);

    await recStorage.scans.createScan({
      id: scan1Id,
      userId: recUser.id,
      videoTitle: 'Scan 1 Fails First Sweep',
      videoFilename: path.basename(scan1Vid),
      videoPath: scan1Vid,
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Risk report'],
      creditsUsed: 1,
      createdAt: tenDaysAgo,
      completedAt: tenDaysAgo,
    });

    const scan2Id = `scan_d_ok_expired_${suffix}`;
    const scan2Vid = path.join(uploadDir2, `scan2_${suffix}.mp4`);
    fs.writeFileSync(scan2Vid, 'scan2-video');
    await recStorage.scans.createScan({
      id: scan2Id,
      userId: recUser.id,
      videoTitle: 'Scan 2 Succeeds Immediately',
      videoFilename: path.basename(scan2Vid),
      videoPath: scan2Vid,
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Risk report'],
      creditsUsed: 1,
      createdAt: tenDaysAgo,
      completedAt: tenDaysAgo,
    });

    const scan3Id = `scan_d_ok_pending_${suffix}`;
    const scan3Vid = path.join(uploadDir2, `scan3_${suffix}.mp4`);
    fs.writeFileSync(scan3Vid, 'scan3-video');
    await recStorage.scans.createScan({
      id: scan3Id,
      userId: recUser.id,
      videoTitle: 'Scan 3 Pending Purged',
      videoFilename: path.basename(scan3Vid),
      videoPath: scan3Vid,
      scanMode: 'standard',
      status: 'CLEANUP_PENDING',
      currentStage: 'Risk report',
      completedStages: ['Upload'],
      creditsUsed: 1,
      createdAt: tenDaysAgo,
    });

    let failScan1Lookup = true;
    const partialStorage: IStorageRepository = {
      ...recStorage,
      queue: {
        ...recStorage.queue,
        getJobByScanId: async (id: string) => {
          if (failScan1Lookup && id === scan1Id) {
            throw new Error('TRANSIENT_QUEUE_OUTAGE');
          }
          return recStorage.queue.getJobByScanId(id);
        },
      },
    };

    const recoverySvc = new RetentionService({
      storage: partialStorage,
      uploadDir: uploadDir2,
      env: retentionEnv,
      nowFn: () => baseNow,
    });

    // Sweep 1: Scan 1 fails lookup -> protected; Scan 2 & Scan 3 succeed
    const origErr2 = console.error;
    console.error = () => {};
    let sweepOne;
    try {
      sweepOne = await recoverySvc.runCleanupSweep();
    } finally {
      console.error = origErr2;
    }

    check(
      sweepOne.errors === 1 &&
        fs.existsSync(scan1Vid) &&
        fs.existsSync(scan1Frame) &&
        (await recStorage.scans.getScan(scan1Id))?.videoPath === scan1Vid &&
        ((await recStorage.scans.getScan(scan1Id))?.metadata as any)?.mediaExpired !== true,
      'Test D: Failing Scan 1 media & temp frame remain protected on Sweep 1'
    );
    check(
      !fs.existsSync(scan2Vid) &&
        ((await recStorage.scans.getScan(scan2Id))?.metadata as any)?.mediaExpired === true &&
        !fs.existsSync(scan3Vid) &&
        (await recStorage.scans.getScan(scan3Id)) === null,
      'Test D: Unrelated Scan 2 (expired) and Scan 3 (CLEANUP_PENDING) continue cleanup normally'
    );

    // Sweep 2: Queue lookup recovers -> Scan 1 is cleaned up normally
    failScan1Lookup = false;
    const sweepTwo = await recoverySvc.runCleanupSweep();

    const scan1AfterRecovery = await recStorage.scans.getScan(scan1Id);
    check(
      sweepTwo.errors === 0 &&
        !fs.existsSync(scan1Vid) &&
        !fs.existsSync(scan1Frame) &&
        scan1AfterRecovery?.videoPath === '' &&
        (scan1AfterRecovery?.metadata as any)?.mediaExpired === true &&
        sweepTwo.expiredScansMediaCleaned === 1,
      'Test E: Next sweep recovers cleanly and expires Scan 1 media & temp frames once queue lookup succeeds'
    );

    await recStorage.close?.();
    console.log(`\n🎉 RETENTION QUEUE FAIL-SAFE REGRESSION PASSED: ${passed}/${passed} assertions passed!`);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith(path.join('tests', 'retention_queue_lookup_failsafe.test.ts'));
if (isDirectExecution) {
  runRetentionQueueLookupFailsafeTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ RETENTION QUEUE FAIL-SAFE REGRESSION FAILED:', err);
      process.exit(1);
    });
}
