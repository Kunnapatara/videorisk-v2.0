import assert from 'node:assert';
import crypto from 'node:crypto';
import http from 'node:http';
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

import { createGracefulShutdownHandler } from '../server';
import { JobOrchestrator } from '../src/server/pipeline/jobOrchestrator';
import { SqliteStorageRepository } from '../src/server/storage/sqliteStorage';

export async function runGracefulShutdownLifecycleTests(): Promise<void> {
  console.log('\n=====================================================================');
  console.log('--- GRACEFUL SHUTDOWN, ORCHESTRATOR DRAIN & SQLITE WAL CLOSE TESTS ---');
  console.log('=====================================================================\n');

  const suffix = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `vrisk_shutdown_test_${suffix}_`));
  let passed = 0;

  const check = (cond: boolean, label: string) => {
    assert.ok(cond, label);
    passed++;
    console.log(`  ✅ PASS: ${label}`);
  };

  try {
    // -----------------------------------------------------------------
    // 1. Idempotent SIGTERM/SIGINT + in-flight HTTP + active JobOrchestrator drain + WAL checkpoint
    // -----------------------------------------------------------------
    const dbPath = path.join(tempRoot, 'shutdown_drain.db');
    const videoFile = path.join(tempRoot, 'sample.mp4');
    fs.writeFileSync(videoFile, 'synthetic-video-bytes');

    const isolatedStorage = new SqliteStorageRepository(dbPath, {
      ...process.env,
      VIDEORISK_TEST_RUN: 'true',
      DATABASE_PATH: dbPath,
      TEST_DATABASE_PATH: dbPath,
    });

    let jobStartedResolve!: () => void;
    const jobStartedPromise = new Promise<void>((r) => {
      jobStartedResolve = r;
    });
    let allowJobFinishResolve!: () => void;
    const allowJobFinishPromise = new Promise<void>((r) => {
      allowJobFinishResolve = r;
    });

    const events: string[] = [];

    const orchestrator = new JobOrchestrator(
      isolatedStorage,
      false,
      {
        mediaInspector: {
          inspect: async () => {
            events.push('job:started');
            jobStartedResolve();
            await allowJobFinishPromise;
            events.push('job:finished_inspect');
            return {
              durationSeconds: 10,
              width: 1280,
              height: 720,
              fps: 30,
              hasAudio: true,
              isProxyUsed: false,
              fileSizeBytes: 1024,
              formatName: 'mp4',
              codecName: 'h264',
            } as any;
          },
        },
        proxyGenerator: {
          generateProxyIfNeeded: async (vPath: string) => vPath,
        },
        audioProcessor: {
          analyzeAudio: async () =>
            ({
              transcript: 'clean spoken narration',
              segments: [],
              language: 'en',
              speechDetected: true,
              audioStatus: 'TRANSCRIBED',
              musicAnalysis: { hasBackgroundMusic: false, segments: [], riskFlags: [] },
            }) as any,
        },
        videoProcessor: {
          analyzeVideo: async () =>
            ({
              framesAnalyzed: 0,
              sceneChanges: [],
              motionScores: [],
              ocrDetections: [],
              visualFlags: [],
              tempFramesDir: '',
            }) as any,
          performVideoOcr: async () =>
            ({
              status: 'NO_SIGNAL_DETECTED',
              executionStatus: 'SUCCESS',
              framesInspected: 0,
              totalCandidateFrames: 0,
              coverageRatio: 1,
              ocrExecutionSuccessRatio: 1,
              timelineCoverageStatus: 'VERIFIED',
              timelineCoverageRatio: 1,
              isPartial: false,
              executionDurationMs: 1,
              detectedFrames: [],
              allExtractedText: [],
            }) as any,
          cleanupFrames: async () => {},
        },
        thumbnailInspector: {
          inspect: async () => ({}) as any,
        },
        policyIntelligenceEngine: {
          generateEvidenceTimeline: () => [],
          buildReport: () =>
            ({
              scanId: 'placeholder',
              overallRisk: 'LOW',
              overallScore: 10,
              monetizationReadiness: 'READY',
              policySummary: 'Low risk',
              categoryScores: {},
              timeline: [],
              recommendations: [],
              benchmarkTimings: { totalProcessingSeconds: 0.1 },
            }) as any,
          generateComparison: () => ({}) as any,
        },
      },
      {
        ...process.env,
        NODE_ENV: 'test',
      }
    );

    const user = await isolatedStorage.users.getOrCreateDefaultUser();
    const scan = await isolatedStorage.scans.createScan({
      id: `scan_shutdown_${suffix}`,
      userId: user.id,
      videoFilename: 'sample.mp4',
      videoPath: videoFile,
      scanMode: 'standard',
      videoTitle: 'Shutdown Drain Verification',
      status: 'QUEUED',
      currentStage: 'Upload',
      completedStages: ['Upload'],
      creditsUsed: 0,
      createdAt: new Date().toISOString(),
    });

    // Ensure WAL contains writes prior to shutdown
    const walPath = `${dbPath}-wal`;
    assert.ok(fs.existsSync(walPath), 'Precondition: SQLite WAL file exists during active session');

    let inFlightReqResResolve!: () => void;
    const inFlightReqReceived = new Promise<void>((r) => {
      inFlightReqResResolve = r;
    });
    let allowHttpFinishResolve!: () => void;
    const allowHttpFinish = new Promise<void>((r) => {
      allowHttpFinishResolve = r;
    });

    const httpServer = http.createServer(async (_req, res) => {
      inFlightReqResResolve();
      await allowHttpFinish;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = (httpServer.address() as any).port;

    let retentionStopCalls = 0;
    let viteCloseCalls = 0;
    const exitCodes: number[] = [];

    const origStorageClose = isolatedStorage.close.bind(isolatedStorage);
    const wrappedStorageRepo = {
      close: async () => {
        events.push('storage:close_start');
        await origStorageClose();
        events.push('storage:close_done');
      },
    };

    const shutdown = createGracefulShutdownHandler({
      server: httpServer,
      closeViteServer: async () => {
        viteCloseCalls++;
        events.push('vite:closed');
      },
      stopRetentionScheduler: () => {
        retentionStopCalls++;
        events.push('retention:stopped');
      },
      orchestrator,
      storageRepo: wrappedStorageRepo,
      shutdownTimeoutMs: 5000,
      jobDrainTimeoutMs: 4000,
      onExit: (code) => {
        exitCodes.push(code);
        events.push(`exit:${code}`);
      },
    });

    // Start worker and trigger active job + in-flight HTTP request
    orchestrator.startWorker();
    orchestrator.triggerPoll();
    await jobStartedPromise;

    const inFlightFetch = fetch(`http://127.0.0.1:${port}/slow-request`);
    await inFlightReqReceived;

    // Trigger repeated concurrent SIGTERM + SIGINT while both HTTP request and job are active
    const p1 = shutdown('SIGTERM');
    const p2 = shutdown('SIGINT');
    const p3 = shutdown('SIGTERM');

    check(p1 === p2 && p2 === p3, '1.1 Repeated SIGTERM/SIGINT signals share single idempotent shutdown promise');
    check(orchestrator.isShutdownRequested() === true, '1.2 Shutdown marks JobOrchestrator shutting down immediately');

    // Attempt to start a new job during shutdown — must be ignored cleanly
    const secondScan = await isolatedStorage.scans.createScan({
      id: `scan_blocked_${suffix}`,
      userId: user.id,
      videoFilename: 'sample.mp4',
      videoPath: videoFile,
      scanMode: 'standard',
      videoTitle: 'Should Not Start During Shutdown',
      status: 'QUEUED',
      currentStage: 'Upload',
      completedStages: ['Upload'],
      creditsUsed: 0,
      createdAt: new Date().toISOString(),
    });
    orchestrator.startJob(secondScan.id);

    // Wait one tick to confirm storage.close has NOT run while HTTP request and active job are still in progress
    await new Promise((r) => setTimeout(r, 80));
    check(
      !events.includes('storage:close_start') && exitCodes.length === 0,
      '1.3 Process does not close SQLite or exit before in-flight HTTP request and active job finish'
    );

    // Let in-flight HTTP request and active job finish
    allowHttpFinishResolve();
    const httpRes = await inFlightFetch;
    assert.strictEqual(httpRes.status, 200, 'In-flight HTTP request received full 200 response');
    allowJobFinishResolve();

    await p1;

    check(retentionStopCalls === 1, '1.4 Retention scheduler stopped exactly once');
    check(viteCloseCalls === 1, '1.5 Vite close hook executed exactly once');
    check(exitCodes.length === 1 && exitCodes[0] === 0, '1.6 Shutdown completed cleanly with single exit code 0');

    const finishIdx = events.indexOf('job:finished_inspect');
    const closeStartIdx = events.indexOf('storage:close_start');
    check(
      finishIdx !== -1 && closeStartIdx !== -1 && finishIdx < closeStartIdx,
      '1.7 Active job drained completely BEFORE SQLite storage.close() ran'
    );

    // Calling close() a second time is a safe idempotent no-op
    await isolatedStorage.close();
    const walAfterCloseExists = fs.existsSync(walPath);
    const walSizeAfterClose = walAfterCloseExists ? fs.statSync(walPath).size : 0;
    check(
      !walAfterCloseExists || walSizeAfterClose === 0,
      `1.8 SQLite WAL checkpointed and truncated cleanly on close (walExists=${walAfterCloseExists}, size=${walSizeAfterClose})`
    );

    // Verify completed first scan and queued second scan persisted cleanly in closed/reopened DB
    const reopenedStorage = new SqliteStorageRepository(dbPath, {
      ...process.env,
      VIDEORISK_TEST_RUN: 'true',
      DATABASE_PATH: dbPath,
      TEST_DATABASE_PATH: dbPath,
    });
    try {
      const persistedFirst = await reopenedStorage.scans.getScan(scan.id);
      const persistedSecond = await reopenedStorage.scans.getScan(secondScan.id);
      check(
        persistedFirst?.status === 'COMPLETED' && persistedSecond?.status === 'QUEUED',
        '1.9 Reopened SQLite DB preserves completed drained scan and queued unstarted scan cleanly'
      );
    } finally {
      await reopenedStorage.close();
    }

    // -----------------------------------------------------------------
    // 2. Bounded shutdown timeout when a job/socket refuses to drain
    // -----------------------------------------------------------------
    const dbPathTimeout = path.join(tempRoot, 'shutdown_timeout.db');
    const timeoutStorage = new SqliteStorageRepository(dbPathTimeout, {
      ...process.env,
      VIDEORISK_TEST_RUN: 'true',
      DATABASE_PATH: dbPathTimeout,
      TEST_DATABASE_PATH: dbPathTimeout,
    });

    const timeoutServer = http.createServer((_req, _res) => {
      // Intentionally keep socket open briefly
    });
    await new Promise<void>((resolve) => timeoutServer.listen(0, '127.0.0.1', resolve));

    const hangingOrchestrator = {
      beginShutdown: () => {},
      stopWorker: () => {},
      drainActiveJobs: async (timeoutMs = 100) => {
        await new Promise((r) => setTimeout(r, timeoutMs));
        return { drained: false, remainingJobs: 1 };
      },
    };

    const timeoutExits: number[] = [];
    const timeoutShutdown = createGracefulShutdownHandler({
      server: timeoutServer,
      stopRetentionScheduler: () => {},
      orchestrator: hangingOrchestrator,
      storageRepo: timeoutStorage,
      shutdownTimeoutMs: 400,
      jobDrainTimeoutMs: 80,
      onExit: (code) => {
        timeoutExits.push(code);
      },
    });

    await timeoutShutdown('SIGTERM');
    check(
      timeoutExits.length === 1 && timeoutExits[0] === 1,
      '2.1 Bounded drain timeout completes without hanging and reports non-zero exit code 1'
    );

    // -----------------------------------------------------------------
    // 3. JobOrchestrator claim-versus-shutdown race condition regression
    // -----------------------------------------------------------------
    const raceDbPath = path.join(tempRoot, 'claim_shutdown_race.db');
    const raceStorage = new SqliteStorageRepository(raceDbPath, {
      ...process.env,
      VIDEORISK_TEST_RUN: 'true',
      DATABASE_PATH: raceDbPath,
      TEST_DATABASE_PATH: raceDbPath,
    });
    try {
      const raceUser = await raceStorage.users.getOrCreateDefaultUser();
      const raceScan = await raceStorage.scans.createScan({
        id: `scan_claim_race_${suffix}`,
        userId: raceUser.id,
        videoFilename: 'sample.mp4',
        videoPath: videoFile,
        scanMode: 'standard',
        videoTitle: 'Claim vs Shutdown Race',
        status: 'QUEUED',
        currentStage: 'Upload',
        completedStages: ['Upload'],
        creditsUsed: 0,
        createdAt: new Date().toISOString(),
      });
      const initialJob = await raceStorage.queue.getJobByScanId(raceScan.id);
      assert.strictEqual(initialJob?.status, 'QUEUED', 'Precondition: queued job exists before race test');

      let inspectCallCount = 0;
      const racePipelineDeps = {
        mediaInspector: {
          inspect: async () => {
            inspectCallCount++;
            return {
              durationSeconds: 10,
              width: 1280,
              height: 720,
              fps: 30,
              hasAudio: true,
              isProxyUsed: false,
              fileSizeBytes: 1024,
              formatName: 'mp4',
              codecName: 'h264',
            } as any;
          },
        },
        proxyGenerator: {
          generateProxyIfNeeded: async (vPath: string) => vPath,
        },
        audioProcessor: {
          analyzeAudio: async () =>
            ({
              transcript: 'clean spoken narration',
              segments: [],
              language: 'en',
              speechDetected: true,
              audioStatus: 'TRANSCRIBED',
              musicAnalysis: { hasBackgroundMusic: false, segments: [], riskFlags: [] },
            }) as any,
        },
        videoProcessor: {
          analyzeVideo: async () =>
            ({
              framesAnalyzed: 0,
              sceneChanges: [],
              motionScores: [],
              ocrDetections: [],
              visualFlags: [],
              tempFramesDir: '',
            }) as any,
          performVideoOcr: async () =>
            ({
              status: 'NO_SIGNAL_DETECTED',
              executionStatus: 'SUCCESS',
              framesInspected: 0,
              totalCandidateFrames: 0,
              coverageRatio: 1,
              ocrExecutionSuccessRatio: 1,
              timelineCoverageStatus: 'VERIFIED',
              timelineCoverageRatio: 1,
              isPartial: false,
              executionDurationMs: 1,
              detectedFrames: [],
              allExtractedText: [],
            }) as any,
          cleanupFrames: async () => {},
        },
        thumbnailInspector: {
          inspect: async () => ({}) as any,
        },
        policyIntelligenceEngine: {
          generateEvidenceTimeline: () => [],
          buildReport: () =>
            ({
              scanId: 'placeholder',
              overallRisk: 'LOW',
              overallScore: 10,
              monetizationReadiness: 'READY',
              policySummary: 'Low risk',
              categoryScores: {},
              timeline: [],
              recommendations: [],
              benchmarkTimings: { totalProcessingSeconds: 0.1 },
            }) as any,
          generateComparison: () => ({}) as any,
        },
      };

      const origClaimNextJob = raceStorage.queue.claimNextJob.bind(raceStorage.queue);
      let claimEnteredResolve!: () => void;
      const claimEnteredPromise = new Promise<void>((r) => {
        claimEnteredResolve = r;
      });
      let allowClaimResolve!: () => void;
      const allowClaimPromise = new Promise<void>((r) => {
        allowClaimResolve = r;
      });

      let claimedDuringRace: any = null;
      let pauseOnce = true;
      raceStorage.queue.claimNextJob = async (workerId: string, leaseDurationMs?: number) => {
        const claimed = await origClaimNextJob(workerId, leaseDurationMs);
        if (pauseOnce && claimed) {
          pauseOnce = false;
          claimedDuringRace = claimed;
          claimEnteredResolve();
          await allowClaimPromise;
        }
        return claimed;
      };

      const raceOrchestrator = new JobOrchestrator(
        raceStorage,
        false,
        racePipelineDeps,
        {
          ...process.env,
          NODE_ENV: 'test',
        }
      );

      raceOrchestrator.startWorker();
      raceOrchestrator.triggerPoll();
      await claimEnteredPromise;

      check(
        claimedDuringRace?.status === 'RUNNING' && Boolean(claimedDuringRace?.leaseToken),
        '3.1 claimNextJob acquired RUNNING lease while poll was in flight'
      );

      let drainResolvedBeforeClaim = false;
      const raceDrainPromise = raceOrchestrator.drainActiveJobs(2000).then((res) => {
        drainResolvedBeforeClaim = true;
        return res;
      });

      // Attempt additional poll triggers while shutdown is active — must remain blocked
      raceOrchestrator.triggerPoll();
      raceOrchestrator.startJob(raceScan.id);

      await new Promise((r) => setTimeout(r, 40));
      check(
        drainResolvedBeforeClaim === false && raceOrchestrator.isShutdownRequested() === true,
        '3.2 drainActiveJobs waits for in-flight pollQueue claim to finish before returning'
      );

      // Now let claimNextJob resolve after shutdown began
      allowClaimResolve();
      const raceDrainResult = await raceDrainPromise;

      check(
        inspectCallCount === 0,
        '3.3 executeJob never started when shutdown was requested during claimNextJob'
      );
      check(
        raceDrainResult.drained === true &&
          raceDrainResult.remainingJobs === 0 &&
          raceOrchestrator.getActiveJobCount() === 0 &&
          (raceOrchestrator as any).activeJobs.size === 0 &&
          (raceOrchestrator as any).activeExecutions.size === 0,
        '3.4 drainActiveJobs completed cleanly with zero active jobs or lingering executions'
      );

      const jobAfterRace = await raceStorage.queue.getJobByScanId(raceScan.id);
      const scanAfterRace = await raceStorage.scans.getScan(raceScan.id);
      check(
        jobAfterRace?.status === 'RETRYABLE' &&
          jobAfterRace.lockedBy === null &&
          jobAfterRace.leaseToken === null &&
          jobAfterRace.lockedAt === null &&
          jobAfterRace.leaseExpiresAt === null &&
          typeof jobAfterRace.lastError === 'string' &&
          jobAfterRace.lastError.includes('shutdown') &&
          scanAfterRace?.status === 'QUEUED',
        '3.5 Claimed job was cleanly released back to RETRYABLE using worker lease token and scan remained QUEUED'
      );

      // Verify the released job is genuinely picked up and completed on a restarted worker
      raceStorage.queue.claimNextJob = origClaimNextJob;
      const recoveryOrchestrator = new JobOrchestrator(
        raceStorage,
        false,
        racePipelineDeps,
        {
          ...process.env,
          NODE_ENV: 'test',
        }
      );
      recoveryOrchestrator.startWorker();
      recoveryOrchestrator.triggerPoll();

      const recoveryDeadline = Date.now() + 3000;
      let recoveredScan = await raceStorage.scans.getScan(raceScan.id);
      while (recoveredScan?.status !== 'COMPLETED' && Date.now() < recoveryDeadline) {
        await new Promise((r) => setTimeout(r, 25));
        recoveredScan = await raceStorage.scans.getScan(raceScan.id);
      }
      const recoveryDrain = await recoveryOrchestrator.drainActiveJobs(2000);
      const recoveredJob = await raceStorage.queue.getJobByScanId(raceScan.id);
      check(
        recoveredScan?.status === 'COMPLETED' &&
          recoveredJob?.status === 'COMPLETED' &&
          inspectCallCount === 1 &&
          recoveryDrain.drained === true,
        '3.6 Restarted worker cleanly reclaimed and completed the released job without loss'
      );
    } finally {
      await raceStorage.close();
    }

    // -----------------------------------------------------------------
    // 4. SQLite transaction queue & close() safety regression
    // -----------------------------------------------------------------
    const txDbPath = path.join(tempRoot, 'tx_queue_shutdown_safety.db');
    const txStorage = new SqliteStorageRepository(txDbPath, {
      ...process.env,
      VIDEORISK_TEST_RUN: 'true',
      DATABASE_PATH: txDbPath,
      TEST_DATABASE_PATH: txDbPath,
    });
    let allowTxFinishResolve!: () => void;
    const allowTxFinishPromise = new Promise<void>((r) => {
      allowTxFinishResolve = r;
    });
    try {
      const txUser = await txStorage.users.getOrCreateDefaultUser();

      let txEnteredResolve!: () => void;
      const txEnteredPromise = new Promise<void>((r) => {
        txEnteredResolve = r;
      });

      const parentScanId = `scan_tx_parent_${suffix}`;
      const nestedScanId = `scan_tx_nested_${suffix}`;

      const pendingTxPromise = txStorage.runTransaction(async (tx) => {
        tx.prepare(
          `INSERT INTO scans (id, user_id, video_filename, video_path, scan_mode, video_title, status, current_stage, completed_stages_json, credits_used, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          parentScanId,
          txUser.id,
          'tx.mp4',
          videoFile,
          'standard',
          'Pending Parent Tx',
          'QUEUED',
          'Upload',
          JSON.stringify(['Upload']),
          0,
          new Date().toISOString()
        );
        txEnteredResolve();
        await allowTxFinishPromise;

        // Nested savepoint inside an already-accepted active transaction must still work while close() waits
        await txStorage.runTransaction(async (nestedTx) => {
          nestedTx.prepare(
            `INSERT INTO scans (id, user_id, video_filename, video_path, scan_mode, video_title, status, current_stage, completed_stages_json, credits_used, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            nestedScanId,
            txUser.id,
            'tx_nested.mp4',
            videoFile,
            'standard',
            'Nested Savepoint Tx',
            'QUEUED',
            'Upload',
            JSON.stringify(['Upload']),
            0,
            new Date().toISOString()
          );
        });

        return 'tx-committed';
      });

      await txEnteredPromise;

      // Concurrent close() with short bounded timeout must share a promise and fail explicitly without closing DB
      const closeAttempt1 = txStorage.close({ timeoutMs: 120 });
      const closeAttempt2 = txStorage.close({ timeoutMs: 120 });
      check(
        closeAttempt1 === closeAttempt2,
        '4.1 Concurrent close() calls share a single idempotent close promise'
      );

      // New top-level transactions must reject immediately once closing begins
      const rejectStart = Date.now();
      let newTxErr: any = null;
      try {
        await txStorage.runTransaction(async () => 'should-never-run');
      } catch (err) {
        newTxErr = err;
      }
      check(
        Boolean(newTxErr) &&
          String(newTxErr?.message || '').toLowerCase().includes('closing') &&
          Date.now() - rejectStart < 100,
        '4.2 New top-level runTransaction() is rejected immediately once close() begins'
      );

      // Short bounded drain timeout must fail explicitly and NOT close DB while tx is active
      let closeTimeoutErr: any = null;
      try {
        await closeAttempt1;
      } catch (err) {
        closeTimeoutErr = err;
      }
      check(
        Boolean(closeTimeoutErr) &&
          String(closeTimeoutErr?.message || '').includes('did not settle') &&
          (txStorage as any).isClosed === false,
        '4.3 close() rejects explicitly on unsettled transaction timeout and leaves DB open'
      );

      // Now release the pending transaction (which also executes a nested SAVEPOINT after close began)
      allowTxFinishResolve();
      const pendingTxResult = await pendingTxPromise;
      check(
        pendingTxResult === 'tx-committed',
        '4.4 Accepted parent transaction and nested savepoint completed safely without closed-DB error'
      );

      // Retry close() now that active transactions have settled, and confirm idempotency
      await txStorage.close();
      await txStorage.close();
      const txWalPath = `${txDbPath}-wal`;
      const txWalExists = fs.existsSync(txWalPath);
      const txWalSize = txWalExists ? fs.statSync(txWalPath).size : 0;
      check(
        (txStorage as any).isClosed === true && (!txWalExists || txWalSize === 0),
        `4.5 Subsequent close() after settlement is idempotent and cleanly checkpoints WAL (walExists=${txWalExists}, size=${txWalSize})`
      );

      const reopenedTxStorage = new SqliteStorageRepository(txDbPath, {
        ...process.env,
        VIDEORISK_TEST_RUN: 'true',
        DATABASE_PATH: txDbPath,
        TEST_DATABASE_PATH: txDbPath,
      });
      try {
        const parentPersisted = await reopenedTxStorage.scans.getScan(parentScanId);
        const nestedPersisted = await reopenedTxStorage.scans.getScan(nestedScanId);
        check(
          parentPersisted?.id === parentScanId && nestedPersisted?.id === nestedScanId,
          '4.6 Reopened DB preserves both parent and nested-savepoint writes committed prior to close'
        );
      } finally {
        await reopenedTxStorage.close();
      }
    } finally {
      allowTxFinishResolve();
      await txStorage.close().catch(() => {});
    }

    // 4B: Transaction longer than old 2s Promise.race timeout must settle cleanly under default close()
    const longWaitDbPath = path.join(tempRoot, 'tx_long_wait_default_close.db');
    const longWaitStorage = new SqliteStorageRepository(longWaitDbPath, {
      ...process.env,
      VIDEORISK_TEST_RUN: 'true',
      DATABASE_PATH: longWaitDbPath,
      TEST_DATABASE_PATH: longWaitDbPath,
    });
    try {
      const longWaitUser = await longWaitStorage.users.getOrCreateDefaultUser();
      const longWaitScanId = `scan_long_wait_${suffix}`;

      let longTxEnteredResolve!: () => void;
      const longTxEntered = new Promise<void>((r) => {
        longTxEnteredResolve = r;
      });
      let longTxSettledAt = 0;

      const longTxPromise = longWaitStorage.runTransaction(async (tx) => {
        longTxEnteredResolve();
        await new Promise((r) => setTimeout(r, 2250));
        tx.prepare(
          `INSERT INTO scans (id, user_id, video_filename, video_path, scan_mode, video_title, status, current_stage, completed_stages_json, credits_used, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          longWaitScanId,
          longWaitUser.id,
          'long_wait.mp4',
          videoFile,
          'standard',
          'Long Wait > 2s Tx',
          'QUEUED',
          'Upload',
          JSON.stringify(['Upload']),
          0,
          new Date().toISOString()
        );
        longTxSettledAt = Date.now();
        return true;
      });

      await longTxEntered;
      const defaultClosePromise = longWaitStorage.close();
      await Promise.all([longTxPromise, defaultClosePromise]);
      const defaultCloseFinishedAt = Date.now();

      check(
        longTxSettledAt > 0 && defaultCloseFinishedAt >= longTxSettledAt && (longWaitStorage as any).isClosed === true,
        '4.7 Default close() waits past legacy 2s window until accepted transaction commits before checkpointing and closing'
      );

      const reopenedLongWait = new SqliteStorageRepository(longWaitDbPath, {
        ...process.env,
        VIDEORISK_TEST_RUN: 'true',
        DATABASE_PATH: longWaitDbPath,
        TEST_DATABASE_PATH: longWaitDbPath,
      });
      try {
        const longPersisted = await reopenedLongWait.scans.getScan(longWaitScanId);
        check(
          longPersisted?.id === longWaitScanId,
          '4.8 Transaction exceeding 2s persisted cleanly and survived default close + WAL checkpoint'
        );
      } finally {
        await reopenedLongWait.close();
      }
    } finally {
      await longWaitStorage.close().catch(() => {});
    }

    // 4C: Busy WAL checkpoint error propagation prevents pretending safe closure
    const busyDbPath = path.join(tempRoot, 'tx_wal_busy.db');
    const busyStorage = new SqliteStorageRepository(busyDbPath, {
      ...process.env,
      VIDEORISK_TEST_RUN: 'true',
      DATABASE_PATH: busyDbPath,
      TEST_DATABASE_PATH: busyDbPath,
    });
    const externalReader = new DatabaseSync(busyDbPath);
    try {
      externalReader.exec('BEGIN; SELECT COUNT(*) AS c FROM users;');
      const busyUser = await busyStorage.users.getOrCreateDefaultUser();
      await busyStorage.scans.createScan({
        id: `scan_wal_busy_${suffix}`,
        userId: busyUser.id,
        videoFilename: 'busy.mp4',
        videoPath: videoFile,
        scanMode: 'standard',
        videoTitle: 'WAL Busy Test',
        status: 'QUEUED',
        currentStage: 'Upload',
        completedStages: ['Upload'],
        creditsUsed: 0,
        createdAt: new Date().toISOString(),
      });

      let busyErr: any = null;
      try {
        await busyStorage.close();
      } catch (err) {
        busyErr = err;
      }
      check(
        Boolean(busyErr) &&
          String(busyErr?.message || '').includes('busy') &&
          (busyStorage as any).isClosed === false,
        '4.9 Busy WAL checkpoint propagates clear error instead of silently truncating/closing unsafely'
      );
    } finally {
      try {
        externalReader.exec('COMMIT;');
      } catch {
        // ignore if already ended
      }
      externalReader.close();
      await busyStorage.close();
    }

    console.log(`\n🎉 GRACEFUL SHUTDOWN LIFECYCLE TESTS PASSED: ${passed}/${passed} assertions passed!`);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    assert.strictEqual(fs.existsSync(tempRoot), false, 'Temporary shutdown test directory cleaned up');
  }
}

const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith(path.join('tests', 'graceful_shutdown_lifecycle.test.ts'));
if (isDirectExecution) {
  runGracefulShutdownLifecycleTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ GRACEFUL SHUTDOWN LIFECYCLE TEST FAILED:', err);
      process.exit(1);
    });
}
