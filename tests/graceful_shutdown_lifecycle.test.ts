import assert from 'node:assert';
import crypto from 'node:crypto';
import http from 'node:http';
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
