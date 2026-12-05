import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import { enforceTestDatabaseIsolation } from '../src/server/storage/testIsolation';
import type {
  EvidenceItem,
  PolicyManifest,
  RiskReport,
  ScanJob,
  StoredAudioSignature,
  StoredVisualSignature,
} from '../src/types';

process.env.VIDEORISK_TEST_RUN = 'true';
const testDbResolution = enforceTestDatabaseIsolation();

function createVisualSignatures(seed: number = 1): StoredVisualSignature[] {
  return [
    {
      timestamp: 0,
      hGrad: seed % 2 === 0 ? 'ffffffffffffff' : '0123456789abcd',
      vGrad: 'fedcba98765432',
      meanY: 120 + seed,
      stdDevY: 22.5,
      meanR: 110,
      meanG: 125,
      meanB: 130,
    },
    {
      timestamp: 2,
      hGrad: 'abcdef01234567',
      vGrad: '76543210fedcba',
      meanY: 135 + seed,
      stdDevY: 18.2,
      meanR: 120,
      meanG: 130,
      meanB: 140,
    },
  ];
}

function createAudioSignatures(seed: number = 1): StoredAudioSignature[] {
  return [
    {
      sec: 0,
      duration: 2,
      rms: 450 + seed * 10,
      zcr: 0.08,
      spectralProfile: Array.from({ length: 16 }, (_, idx) => parseFloat(((idx + seed) / 20).toFixed(4))),
    },
  ];
}

function makeEvidenceItem(scanId: string, id: string, details: string): EvidenceItem {
  return {
    id,
    scanId,
    timestampStart: 10,
    timestampEnd: 18,
    timestampLabel: '00:10–00:18',
    domain: 'video_audio',
    category: 'reused_content',
    type: 'repeated_visual_footage',
    label: 'Repeated visual montage',
    severity: 'warning',
    details,
    recommendedAction: 'Add commentary over the repeated montage.',
    source: 'perceptual_hash_comparator',
    evidenceStatus: 'OBSERVED',
    confidenceLevel: 'HIGH',
    provenance: 'analyzer:video_repeated_footage',
  };
}

function makeTestReport(scanId: string, policyVersion: string | null, policyChecksum: string | null): RiskReport {
  return {
    scanId,
    overallRisk: 'NEEDS_REVIEW',
    riskSummary: 'Detected potential reused visual montage.',
    disclaimer: 'Advisory analysis only.',
    policyVersion,
    policySchemaVersion: policyVersion ? '1.0.0' : null,
    policySnapshotChecksum: policyChecksum,
    policyStatus: policyVersion ? 'VERSIONED' : 'LEGACY_UNVERSIONED',
    domainReports: {
      video_audio: {
        domain: 'video_audio',
        domainLabel: 'Video & Audio',
        status: 'POTENTIAL_RISK_DETECTED',
        summary: 'Repeated montage detected.',
        findingsCount: 1,
        confidence: 'HIGH',
        limitations: 'None',
      },
      title: {
        domain: 'title',
        domainLabel: 'Title',
        status: 'NO_MAJOR_RISK_SIGNALS_DETECTED',
        summary: 'Clean title',
        findingsCount: 0,
        confidence: 'MEDIUM',
        limitations: 'None',
      },
      description_tags: {
        domain: 'description_tags',
        domainLabel: 'Description & Tags',
        status: 'NO_MAJOR_RISK_SIGNALS_DETECTED',
        summary: 'Clean description',
        findingsCount: 0,
        confidence: 'MEDIUM',
        limitations: 'None',
      },
      thumbnail: {
        domain: 'thumbnail',
        domainLabel: 'Thumbnail',
        status: 'NOT_PROVIDED',
        summary: 'No thumbnail',
        findingsCount: 0,
        confidence: 'UNKNOWN',
        limitations: 'Not provided',
      },
      channel_context: {
        domain: 'channel_context',
        domainLabel: 'Channel Context',
        status: 'NOT_PROVIDED',
        summary: 'No channel profile',
        findingsCount: 0,
        confidence: 'UNKNOWN',
        limitations: 'Not provided',
      },
    },
    riskCategories: {
      yppMonetization: { status: 'NEEDS_REVIEW', score: 52, label: 'YPP', explanation: 'Test explanation' },
      videoMonetization: { status: 'LOW_RISK', score: 18, label: 'Monetization', explanation: 'Test explanation' },
      advertiserFriendly: { status: 'LOW_RISK', score: 12, label: 'Ad', explanation: 'Test explanation' },
      copyrightSignals: { status: 'LOW_RISK', score: 10, label: 'Copyright', explanation: 'Test explanation' },
    },
    topIssues: [
      {
        id: `issue_${scanId}_1`,
        domain: 'video_audio',
        category: 'reused_content',
        policyArea: 'Reused Content',
        severity: 'warning',
        type: 'repeated_visual_footage',
        what: 'Repeated visual montage without commentary',
        where: '00:10–00:18',
        why: 'Frame similarity crossed threshold',
        fix: 'Add original voice commentary',
        evidence: 'dHash delta below threshold',
        context: 'No narration overlap',
        recommendedAction: 'Record commentary',
        confidence: 'HIGH',
        limitations: 'Advisory only',
        timestampSeconds: 10,
      },
    ],
    timeline: [makeEvidenceItem(scanId, `ev_${scanId}_1`, 'Repeated segment at 00:10–00:18')],
    policyConnections: [],
    reusedContentRatio: 35,
    metadataScore: 85,
    benchmarkMetrics: {
      totalProcessingSeconds: 0.5,
      inspectionMs: 20,
      audioProcessingMs: 30,
      videoAnalysisMs: 40,
      evidenceBuildingMs: 10,
      policyReasoningMs: 15,
      framesSampled: 4,
      scenesDetected: 2,
    },
  };
}

export async function runMoatFoundationCompletionTests() {
  console.log('\n======================================================');
  console.log('TEST SUITE 33: Moat Foundation Completion');
  console.log('======================================================');

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'videorisk-moat-test-'));

  try {
    const {
      BASELINE_POLICY_EFFECTIVE_AT,
      BASELINE_POLICY_VERSION_ID,
      POLICY_SCHEMA_VERSION,
      PolicyManifestIntegrityError,
      PolicyVersionImmutabilityError,
      PolicyVersionValidationError,
      buildCanonicalBaselinePolicyManifest,
      computePolicySnapshotChecksum,
      verifyPolicyVersionIntegrity,
    } = await import('../src/server/intelligence/policyRegistry');
    const {
      UnsafePolicyFormulaError,
      evaluateSafeCategoryFormula,
      validateSafeCategoryFormula,
    } = await import('../src/server/intelligence/safeFormulaEvaluator');
    const { PolicyIntelligenceEngine } = await import('../src/server/intelligence/policyIntelligence');
    const { SqliteStorageRepository } = await import('../src/server/storage/sqliteStorage');
    const { InMemoryStorageRepository, storage: activeStorage } = await import('../src/server/storage');
    const { JobOrchestrator } = await import('../src/server/pipeline/jobOrchestrator');
    const { RetentionService } = await import('../src/server/services/retentionService');
    const { executePermanentAccountDeletion } = await import('../src/server/services/accountDeletionService');
    const { computeEvidenceIntegritySha256V1 } = await import('../src/server/services/intelligenceRepositoryService');
    const { apiRouter } = await import('../src/server/routes/api');

    // -------------------------------------------------------------------------
    // 1. Baseline Policy Seeding, Manifest Accuracy & Immutability (SQLite & InMemory)
    // -------------------------------------------------------------------------
    console.log('\n[1. Baseline Policy Seeding, Integrity & Immutability]');
    const sqlitePath = path.join(tempDir, 'moat_core.db');
    const memPath = path.join(tempDir, 'moat_mem.json');
    const sqliteRepo = new SqliteStorageRepository(sqlitePath);
    const memRepo = new InMemoryStorageRepository(memPath);

    const sqBaseline = await sqliteRepo.policyVersions.getActivePolicyVersion();
    const memBaseline = await memRepo.policyVersions.getActivePolicyVersion();
    assert(sqBaseline && sqBaseline.versionId === BASELINE_POLICY_VERSION_ID, 'SQLite seeds baseline active policy_v1.0.0');
    assert(memBaseline && memBaseline.versionId === BASELINE_POLICY_VERSION_ID, 'InMemory seeds baseline active policy_v1.0.0');
    assert(sqBaseline!.schemaVersion === POLICY_SCHEMA_VERSION, 'Baseline schemaVersion matches POLICY_SCHEMA_VERSION');
    assert(/^[a-f0-9]{64}$/.test(sqBaseline!.snapshotChecksum), 'Baseline snapshotChecksum is a valid SHA-256 hex digest');
    assert(sqBaseline!.integrityVerified === true && sqBaseline!.integrityStatus === 'VERIFIED', 'Baseline policy passes integrity verification');
    assert(sqBaseline!.snapshotChecksum === memBaseline!.snapshotChecksum, 'SQLite and InMemory compute identical canonical baseline checksum');
    assert(
      sqBaseline!.manifest.evidenceDomains.length === 5 &&
        sqBaseline!.manifest.versionSeparation.evidenceIntegrityHashVersion === 2 &&
        sqBaseline!.manifest.authoritativeDisclaimer.includes('cannot guarantee YouTube monetization') &&
        sqBaseline!.manifest.rules.rescanVerification.requireSameMediaIdentityForUnmodifiedResolution === true,
      'Policy manifest accurately documents implemented domains, version separation, re-scan contract, and advisory disclaimer'
    );

    // Immutability check 1: duplicate versionId rejected in both stores
    await assert.rejects(
      () => sqliteRepo.policyVersions.createPolicyVersion({ versionId: BASELINE_POLICY_VERSION_ID }),
      (err: any) => err instanceof PolicyVersionImmutabilityError || err?.name === 'PolicyVersionImmutabilityError',
      'SQLite rejects duplicate immutable policy version creation'
    );
    await assert.rejects(
      () => memRepo.policyVersions.createPolicyVersion({ versionId: BASELINE_POLICY_VERSION_ID }),
      (err: any) => err instanceof PolicyVersionImmutabilityError || err?.name === 'PolicyVersionImmutabilityError',
      'InMemory rejects duplicate immutable policy version creation'
    );

    const memUser = await memRepo.users.createUser('mem_moat@videorisk.com', 'h', 's', 10, 'creator');
    const memManifestV11 = buildCanonicalBaselinePolicyManifest({ policyVersion: 'policy_v1.1.0', schemaVersion: '1.0.0' });
    memManifestV11.rules.overallRiskCriteria.warningsHighRiskMinCount = 2;
    const memV11 = await memRepo.policyVersions.createPolicyVersion({
      versionId: 'policy_v1.1.0',
      schemaVersion: '1.0.0',
      manifest: memManifestV11,
      activate: true,
    });
    assert(memV11.isActive === true && (await memRepo.policyVersions.getActivePolicyVersion())?.versionId === 'policy_v1.1.0', 'InMemory activates new policy version exclusively');
    assert((await memRepo.policyVersions.getPolicyVersion(BASELINE_POLICY_VERSION_ID))?.isActive === false, 'InMemory deactivates previous baseline');
    await memRepo.scans.createScan({
      id: 'scan_mem_moat',
      userId: memUser.id,
      videoTitle: 'InMemory Scan',
      videoFilename: 'mem.mp4',
      videoPath: '/tmp/mem.mp4',
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Risk report'],
      creditsUsed: 1,
      policyVersion: memV11.versionId,
      policySnapshotChecksum: memV11.snapshotChecksum,
      createdAt: '2026-07-01T10:00:00.000Z',
    });
    const memFb1 = await memRepo.outcomeFeedback.createFeedback({
      userId: memUser.id,
      scanId: 'scan_mem_moat',
      category: 'finding_accuracy',
      outcomeValue: 'accurate',
      idempotencyKey: 'mem_idem_1',
    });
    const memFbDup = await memRepo.outcomeFeedback.createFeedback({
      userId: memUser.id,
      scanId: 'scan_mem_moat',
      category: 'finding_accuracy',
      outcomeValue: 'accurate',
      idempotencyKey: 'mem_idem_1',
    });
    assert(memFb1.created === true && memFbDup.created === false && memFbDup.deduplicated === true, 'InMemory outcomeFeedback enforces idempotency');
    await memRepo.users.deleteAccount(memUser.id);
    assert((await memRepo.outcomeFeedback.queryFeedbackByUser(memUser.id)).length === 0, 'InMemory deleteAccount purges outcomeFeedback');
    assert((await memRepo.policyVersions.listPolicyVersions()).length === 2, 'InMemory deleteAccount preserves global policyVersions');

    // Immutability check 2: direct SQLite UPDATE of manifest/checksum/notes and DELETE aborted by triggers
    assert.throws(
      () => {
        sqliteRepo.db
          .prepare('UPDATE policy_versions SET snapshot_checksum = ? WHERE version_id = ?')
          .run('0'.repeat(64), BASELINE_POLICY_VERSION_ID);
      },
      /immutable/,
      'SQLite trigger blocks mutating snapshot_checksum on existing policy_versions row'
    );
    assert.throws(
      () => {
        sqliteRepo.db
          .prepare('UPDATE policy_versions SET manifest_json = ? WHERE version_id = ?')
          .run('{}', BASELINE_POLICY_VERSION_ID);
      },
      /immutable/,
      'SQLite trigger blocks mutating manifest_json on existing policy_versions row'
    );
    assert.throws(
      () => {
        sqliteRepo.db
          .prepare('DELETE FROM policy_versions WHERE version_id = ?')
          .run(BASELINE_POLICY_VERSION_ID);
      },
      /immutable/,
      'SQLite trigger prevents deleting policy_versions rows'
    );

    // Tamper detection helper check
    const tamperedCheck = verifyPolicyVersionIntegrity({
      ...sqBaseline!,
      manifest: { ...sqBaseline!.manifest, authoritativeDisclaimer: 'TAMPERED' },
    });
    assert(
      tamperedCheck.integrityVerified === false && tamperedCheck.integrityStatus === 'CHECKSUM_MISMATCH',
      'verifyPolicyVersionIntegrity detects canonical manifest tampering cleanly'
    );

    // -------------------------------------------------------------------------
    // 2. Activating New Policy Version & Preserving Historical Records
    // -------------------------------------------------------------------------
    console.log('\n[2. Policy Activation, Scan Attribution & Historical Preservation]');
    const userA = await sqliteRepo.users.createUser('moat_a@videorisk.com', 'h', 's', 50, 'creator');
    const userB = await sqliteRepo.users.createUser('moat_b@videorisk.com', 'h', 's', 50, 'creator');

    const engine = new PolicyIntelligenceEngine();
    const orch = new JobOrchestrator(
      sqliteRepo,
      false,
      {
        mediaInspector: {
          inspect: async (vp, fn) => ({
            filename: fn,
            originalSize: 4096,
            durationSeconds: 30,
            width: 1280,
            height: 720,
            resolutionLabel: '720p',
            fps: 30,
            hasAudio: true,
            audioCodec: 'aac',
            videoCodec: 'h264',
            isProxyUsed: false,
            sha256: crypto.createHash('sha256').update(vp).digest('hex'),
          }),
        },
        proxyGenerator: { generateProxyIfNeeded: async (v) => v },
        audioProcessor: {
          analyzeAudio: async () => ({
            hasVoiceover: false,
            voiceoverRatio: 0.05,
            silenceRatio: 0.65,
            isAudible: true,
            meanVolumeDb: -18,
            hasMusicDetected: false,
            advertiserSpeechFlags: [],
            transcriptSummary: '',
            repeatedAudioSegments: [{ start: 10, end: 18, matchWithTimestamp: 0, similarity: 0.96 }],
            segments: [],
            speechAnalysisStatus: 'NO_SIGNAL_DETECTED',
            musicAnalysisStatus: 'NO_SIGNAL_DETECTED',
            repeatedAudioStatus: 'DETECTED',
            audioSignatures: createAudioSignatures(1),
            detectors: {
              audio_silence_volume: { detectorName: 'ffmpeg_silence_and_volume', version: '1.0.0', status: 'DETECTED', executionDurationMs: 10 },
              audio_repeated_segments: { detectorName: 'subband_spectral_audio_fingerprint', version: '1.0.0', status: 'DETECTED', executionDurationMs: 10 },
            },
          }),
        },
        videoProcessor: {
          analyzeVideo: async () => ({
            scenesCount: 2,
            framesSampled: 6,
            hasSlideshowPattern: false,
            repeatedFootageSegments: [{ start: 10, end: 18, reason: 'Repeated frames' }],
            templateRepetitions: [],
            averagePacingSeconds: 15,
            tempFramesDir: '',
            slideshowAnalysisStatus: 'NO_SIGNAL_DETECTED',
            repeatedFootageStatus: 'DETECTED',
            templateAnalysisStatus: 'NO_SIGNAL_DETECTED',
            visualSignatures: createVisualSignatures(1),
            detectors: {
              video_scene_cut: { detectorName: 'ffmpeg_scene_select', version: '1.0.0', status: 'DETECTED', executionDurationMs: 10 },
              video_repeated_footage: { detectorName: 'perceptual_hash_comparator', version: '1.0.0', status: 'DETECTED', executionDurationMs: 10 },
            },
          }) as any,
          performVideoOcr: async () => ({
            status: 'NO_SIGNAL_DETECTED',
            executionStatus: 'NO_SIGNAL_DETECTED',
            framesInspected: 4,
            totalCandidateFrames: 4,
            coverageRatio: 1,
            samplingCoverageRatio: 1,
            timelineCoverageStatus: 'VERIFIED',
            timelineCoverageRatio: 1,
            ocrExecutionSuccessRatio: 1,
            plannedTimestamps: [0, 8, 16, 24],
            extractedTimestamps: [0, 8, 16, 24],
            succeededTimestamps: [0, 8, 16, 24],
            framesTargeted: 4,
            framesExtracted: 4,
            framesExtractionFailed: 0,
            framesAttempted: 4,
            framesSucceeded: 4,
            framesFailed: 0,
            framesOcrFailed: 0,
            framesSkipped: 0,
            isPartial: false,
            limitations: 'None',
            executionDurationMs: 15,
            detectedFrames: [],
            allExtractedText: [],
          }),
          cleanupFrames: async () => {},
        },
        thumbnailInspector: { inspect: async () => null as any },
        policyIntelligenceEngine: engine,
      },
      process.env
    );

    // Run scan 1 under policy_v1.0.0
    const scan1File = path.join(tempDir, 'scan1.mp4');
    fs.writeFileSync(scan1File, 'video-bytes-1');
    const scan1: ScanJob = {
      id: 'scan_moat_v1',
      userId: userA.id,
      videoTitle: 'Baseline Policy Video',
      videoFilename: 'scan1.mp4',
      videoPath: scan1File,
      scanMode: 'standard',
      status: 'QUEUED',
      currentStage: 'Upload',
      completedStages: ['Upload'],
      creditsUsed: 0,
      createdAt: '2026-07-01T10:00:00.000Z',
    };
    await sqliteRepo.scans.createScan(scan1);
    const job1 = await sqliteRepo.queue.claimNextJob((orch as any).workerId, 60000);
    assert(job1 && job1.scanId === scan1.id, 'Claimed scan 1 job');
    await orch.executeJob(job1!);

    const scan1Completed = await sqliteRepo.scans.getScan(scan1.id);
    const report1Before = await sqliteRepo.scans.getReport(scan1.id);
    const history1Before = await sqliteRepo.detectionHistory.getHistoryByScan(scan1.id, userA.id);
    const evidence1Before = await sqliteRepo.evidence.getEvidenceForUser(scan1.id, userA.id);

    assert(scan1Completed?.policyVersion === 'policy_v1.0.0', 'Scan 1 stamped with active policy_v1.0.0');
    assert(scan1Completed?.policySnapshotChecksum === sqBaseline!.snapshotChecksum, 'Scan 1 stamped with baseline checksum');
    assert(scan1Completed?.policyStatus === 'VERSIONED', 'Scan 1 policyStatus is VERSIONED');
    assert(report1Before?.policyVersion === 'policy_v1.0.0', 'Report 1 stamped with policy_v1.0.0');
    assert(report1Before?.policySnapshotChecksum === sqBaseline!.snapshotChecksum, 'Report 1 stamped with baseline checksum');
    assert(history1Before.length > 0 && history1Before.every((h) => h.policyVersion === 'policy_v1.0.0' && h.policySnapshotChecksum === sqBaseline!.snapshotChecksum), 'Detection history events stamped with policy_v1.0.0');

    // Create & activate policy_v1.1.0
    const manifestV11: PolicyManifest = buildCanonicalBaselinePolicyManifest({
      policyVersion: 'policy_v1.1.0',
      schemaVersion: '1.0.0',
    });
    manifestV11.rules.overallRiskCriteria.warningsHighRiskMinCount = 2;

    const v11Record = await sqliteRepo.policyVersions.createPolicyVersion({
      versionId: 'policy_v1.1.0',
      schemaVersion: '1.0.0',
      manifest: manifestV11,
      activate: true,
      notes: 'Tuned warningsHighRiskMinCount threshold',
    });
    assert(v11Record.isActive === true, 'New policy_v1.1.0 is active');
    const oldBaselineNow = await sqliteRepo.policyVersions.getPolicyVersion('policy_v1.0.0');
    assert(oldBaselineNow?.isActive === false, 'Old baseline policy_v1.0.0 is deactivated when v1.1.0 activates');
    assert(
      computePolicySnapshotChecksum(manifestV11) === v11Record.snapshotChecksum,
      'New policy checksum matches canonical digest'
    );

    // Historical scan1/report1/evidence1/history1 MUST stay pinned to policy_v1.0.0 unchanged
    const scan1AfterUpgrade = await sqliteRepo.scans.getScan(scan1.id);
    const report1AfterUpgrade = await sqliteRepo.scans.getReport(scan1.id);
    const history1AfterUpgrade = await sqliteRepo.detectionHistory.getHistoryByScan(scan1.id, userA.id);
    const evidence1AfterUpgrade = await sqliteRepo.evidence.getEvidenceForUser(scan1.id, userA.id);
    assert.deepStrictEqual(report1AfterUpgrade, report1Before, 'Historical report stays bit-for-bit identical after activating policy_v1.1.0');
    assert.strictEqual(scan1AfterUpgrade?.policyVersion, 'policy_v1.0.0', 'Historical scan retains policy_v1.0.0');
    assert.deepStrictEqual(history1AfterUpgrade, history1Before, 'Historical detection history stays identical after activating policy_v1.1.0');
    assert.deepStrictEqual(evidence1AfterUpgrade, evidence1Before, 'Historical evidence stays identical after activating policy_v1.1.0');

    // Run scan 2 under policy_v1.1.0
    const scan2File = path.join(tempDir, 'scan2.mp4');
    fs.writeFileSync(scan2File, 'video-bytes-2');
    const scan2: ScanJob = {
      id: 'scan_moat_v11',
      userId: userA.id,
      videoTitle: 'v1.1 Policy Video',
      videoFilename: 'scan2.mp4',
      videoPath: scan2File,
      scanMode: 'standard',
      status: 'QUEUED',
      currentStage: 'Upload',
      completedStages: ['Upload'],
      creditsUsed: 0,
      createdAt: '2026-07-02T10:00:00.000Z',
    };
    await sqliteRepo.scans.createScan(scan2);
    const job2 = await sqliteRepo.queue.claimNextJob((orch as any).workerId, 60000);
    await orch.executeJob(job2!);

    const scan2Completed = await sqliteRepo.scans.getScan(scan2.id);
    const report2 = await sqliteRepo.scans.getReport(scan2.id);
    const history2 = await sqliteRepo.detectionHistory.getHistoryByScan(scan2.id, userA.id);
    assert(scan2Completed?.policyVersion === 'policy_v1.1.0', 'New scan 2 uses active policy_v1.1.0');
    assert(report2?.policyVersion === 'policy_v1.1.0' && report2?.policySnapshotChecksum === v11Record.snapshotChecksum, 'Report 2 stamped with policy_v1.1.0');
    assert(history2.every((h) => h.policyVersion === 'policy_v1.1.0' && h.policySnapshotChecksum === v11Record.snapshotChecksum), 'History 2 stamped with policy_v1.1.0');

    // Legacy unversioned scan compatibility
    const legacyScan: ScanJob = {
      id: 'scan_moat_legacy',
      userId: userA.id,
      videoTitle: 'Legacy Unversioned Video',
      videoFilename: 'legacy.mp4',
      videoPath: scan1File,
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Risk report'],
      creditsUsed: 1,
      policyVersion: null,
      policySnapshotChecksum: null,
      createdAt: '2026-05-01T10:00:00.000Z',
    };
    await sqliteRepo.scans.createScan(legacyScan);
    await sqliteRepo.scans.saveReport(legacyScan.id, makeTestReport(legacyScan.id, null, null), { systemBypass: true });
    const legacyScanLoaded = await sqliteRepo.scans.getScan(legacyScan.id);
    const legacyReportLoaded = await sqliteRepo.scans.getReport(legacyScan.id);
    assert(
      legacyScanLoaded?.policyVersion === null && legacyScanLoaded?.policyStatus === 'LEGACY_UNVERSIONED',
      'Legacy unversioned scan reads cleanly with LEGACY_UNVERSIONED'
    );
    assert(
      legacyReportLoaded?.policyVersion === null && legacyReportLoaded?.policyStatus === 'LEGACY_UNVERSIONED',
      'Legacy unversioned report reads cleanly with LEGACY_UNVERSIONED'
    );

    // -------------------------------------------------------------------------
    // 3. HTTP Endpoints Integration: Policy Versioning & Outcome Feedback + IDOR + Isolation
    // -------------------------------------------------------------------------
    console.log('\n[3. HTTP Integration: Policy Endpoints, Outcome Feedback, Idempotency & Cross-Tenant IDOR]');
    const app = express();
    app.use(express.json());
    app.use('/api', apiRouter);

    const server = await new Promise<import('http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as import('net').AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}/api`;

    const httpOwner = await activeStorage.users.createUser(`moat_http_owner_${Date.now()}@videorisk.com`, 'h', 's', 25, 'creator');
    const httpAttacker = await activeStorage.users.createUser(`moat_http_att_${Date.now()}@videorisk.com`, 'h', 's', 25, 'creator');
    const ownerToken = await activeStorage.users.createSession(httpOwner.id);
    const attackerToken = await activeStorage.users.createSession(httpAttacker.id);

    const httpScanId = `scan_http_moat_${Date.now()}`;
    const httpOtherScanId = `scan_http_moat_other_${Date.now()}`;
    const activeHttpPolicy = await activeStorage.policyVersions.getActivePolicyVersion();
    assert(activeHttpPolicy && activeHttpPolicy.versionId === BASELINE_POLICY_VERSION_ID, 'Active storage has baseline policy seeded');

    const httpScan: ScanJob = {
      id: httpScanId,
      userId: httpOwner.id,
      videoTitle: 'HTTP Feedback Scan',
      videoFilename: 'http_fb.mp4',
      videoPath: path.join(tempDir, 'http_fb.mp4'),
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Risk report'],
      creditsUsed: 1,
      policyVersion: activeHttpPolicy!.versionId,
      policySnapshotChecksum: activeHttpPolicy!.snapshotChecksum,
      createdAt: '2026-07-03T10:00:00.000Z',
    };
    const httpOtherScan: ScanJob = {
      ...httpScan,
      id: httpOtherScanId,
      videoTitle: 'Owner Second Scan',
    };
    await activeStorage.scans.createScan(httpScan);
    await activeStorage.scans.createScan(httpOtherScan);
    const httpReport = makeTestReport(httpScanId, activeHttpPolicy!.versionId, activeHttpPolicy!.snapshotChecksum);
    const httpOtherReport = makeTestReport(httpOtherScanId, activeHttpPolicy!.versionId, activeHttpPolicy!.snapshotChecksum);
    await activeStorage.evidence.saveEvidence(httpScanId, httpReport.timeline, { systemBypass: true });
    await activeStorage.evidence.saveEvidence(httpOtherScanId, httpOtherReport.timeline, { systemBypass: true });
    await activeStorage.scans.saveReport(httpScanId, httpReport, { systemBypass: true });
    await activeStorage.scans.saveReport(httpOtherScanId, httpOtherReport, { systemBypass: true });
    await activeStorage.fingerprints.saveFingerprints(httpScanId, [
      {
        scanId: httpScanId,
        userId: httpOwner.id,
        fingerprintType: 'media_sha256',
        algorithm: 'sha256',
        fingerprintHash: 'a'.repeat(64),
        algorithmVersion: 'sha256:1.0.0',
        signatureCount: 1,
        sourceStage: 'Media inspection',
        provenance: 'test',
      },
    ], { systemBypass: true });

    try {
      // Unauthenticated checks fail closed
      const unauthPolicy = await fetch(`${baseUrl}/policy/active`);
      assert.strictEqual(unauthPolicy.status, 401, 'GET /policy/active rejects unauthenticated request');
      const unauthFb = await fetch(`${baseUrl}/scans/${httpScanId}/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ category: 'finding_accuracy', outcomeValue: 'accurate', idempotencyKey: 'k1' }),
      });
      assert.strictEqual(unauthFb.status, 401, 'POST /scans/:id/feedback rejects unauthenticated request');

      // Policy read endpoints
      const activePolRes = await fetch(`${baseUrl}/policy/active`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.strictEqual(activePolRes.status, 200, 'GET /policy/active succeeds for authenticated user');
      const activePolBody: any = await activePolRes.json();
      assert.strictEqual(activePolBody.policyVersion.versionId, BASELINE_POLICY_VERSION_ID);
      assert.strictEqual(activePolBody.policyVersion.integrityVerified, true);

      const listPolRes = await fetch(`${baseUrl}/policy/versions`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.strictEqual(listPolRes.status, 200, 'GET /policy/versions succeeds');
      const detailPolRes = await fetch(`${baseUrl}/policy/versions/${BASELINE_POLICY_VERSION_ID}`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.strictEqual(detailPolRes.status, 200, 'GET /policy/versions/:versionId succeeds');
      const missingPolRes = await fetch(`${baseUrl}/policy/versions/policy_v9.9.9`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.strictEqual(missingPolRes.status, 404, 'GET /policy/versions/:unknown returns 404');

      // Submit valid feedback for each category (including path redaction & finding/evidence binding & spoofed policyVersion ignored)
      const fb1Payload = {
        category: 'finding_accuracy',
        outcomeValue: 'false_positive',
        findingId: `issue_${httpScanId}_1`,
        evidenceId: `ev_${httpScanId}_1`,
        comment: 'Segment at C:\\Users\\Secret Creator\\Videos\\draft clip.mp4 was commentary overlay.',
        policyVersion: 'spoofed_policy_v999',
        idempotencyKey: 'idem_fb_1',
      };
      const fb1Res = await fetch(`${baseUrl}/scans/${httpScanId}/feedback`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem_fb_1',
        },
        body: JSON.stringify(fb1Payload),
      });
      assert.strictEqual(fb1Res.status, 201, 'POST /scans/:id/feedback creates feedback (201)');
      const fb1Json: any = await fb1Res.json();
      assert.strictEqual(fb1Json.deduplicated, false);
      assert.strictEqual(fb1Json.feedback.policyVersion, activeHttpPolicy!.versionId, 'Authoritative policyVersion ignores client spoof');
      assert.strictEqual(fb1Json.feedback.policySnapshotChecksum, activeHttpPolicy!.snapshotChecksum);
      assert(
        !String(fb1Json.feedback.comment).includes('Secret Creator') && String(fb1Json.feedback.comment).includes('[REDACTED_PATH]'),
        'Feedback comment redacts host filesystem paths'
      );

      // Idempotent replay returns 200 deduplicated
      const fb1ReplayRes = await fetch(`${baseUrl}/scans/${httpScanId}/feedback`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem_fb_1',
        },
        body: JSON.stringify(fb1Payload),
      });
      assert.strictEqual(fb1ReplayRes.status, 200, 'Replay with same Idempotency-Key returns 200');
      const fb1ReplayJson: any = await fb1ReplayRes.json();
      assert.strictEqual(fb1ReplayJson.deduplicated, true);
      assert.strictEqual(fb1ReplayJson.feedback.id, fb1Json.feedback.id);

      // Cross-scan idempotency key collision returns 409 Conflict
      const fbConflictRes = await fetch(`${baseUrl}/scans/${httpOtherScanId}/feedback`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem_fb_1',
        },
        body: JSON.stringify({
          category: 'recommendation_usefulness',
          outcomeValue: 'helpful',
          idempotencyKey: 'idem_fb_1',
        }),
      });
      assert.strictEqual(fbConflictRes.status, 409, 'Reusing same idempotencyKey for another scan returns 409');

      // Other categories: recommendation_usefulness + remediation_outcome
      const fb2Res = await fetch(`${baseUrl}/scans/${httpScanId}/feedback`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem_fb_2',
        },
        body: JSON.stringify({ category: 'recommendation_usefulness', outcomeValue: 'helpful' }),
      });
      assert.strictEqual(fb2Res.status, 201, 'recommendation_usefulness -> helpful succeeds');

      const fb3Res = await fetch(`${baseUrl}/scans/${httpScanId}/feedback`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem_fb_3',
        },
        body: JSON.stringify({ category: 'remediation_outcome', outcomeValue: 'resolved_on_recheck' }),
      });
      assert.strictEqual(fb3Res.status, 201, 'remediation_outcome -> resolved_on_recheck succeeds');

      // Invalid rejections (400)
      const invalidPairRes = await fetch(`${baseUrl}/scans/${httpScanId}/feedback`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ category: 'finding_accuracy', outcomeValue: 'helpful', idempotencyKey: 'bad_pair' }),
      });
      assert.strictEqual(invalidPairRes.status, 400, 'Mismatched category/outcomeValue pair rejected with 400');

      const badFindingRes = await fetch(`${baseUrl}/scans/${httpScanId}/feedback`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          category: 'finding_accuracy',
          outcomeValue: 'accurate',
          findingId: `issue_${httpOtherScanId}_1`,
          idempotencyKey: 'bad_finding',
        }),
      });
      assert.strictEqual(badFindingRes.status, 400, 'findingId belonging to a different scan rejected with 400');

      const badEvidenceRes = await fetch(`${baseUrl}/scans/${httpScanId}/feedback`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          category: 'finding_accuracy',
          outcomeValue: 'accurate',
          evidenceId: `ev_${httpOtherScanId}_1`,
          idempotencyKey: 'bad_ev',
        }),
      });
      assert.strictEqual(badEvidenceRes.status, 400, 'evidenceId belonging to a different scan rejected with 400');

      const longCommentRes = await fetch(`${baseUrl}/scans/${httpScanId}/feedback`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          category: 'finding_accuracy',
          outcomeValue: 'accurate',
          comment: 'x'.repeat(1001),
          idempotencyKey: 'bad_comment_len',
        }),
      });
      assert.strictEqual(longCommentRes.status, 400, 'Oversized comment > 1000 chars rejected with 400');

      // Verify feedback NEVER modified report risk, scores, or evidence integrity
      const reportAfterFeedback = await activeStorage.scans.getReport(httpScanId);
      assert.deepStrictEqual(reportAfterFeedback, httpReport, 'Outcome feedback never alters RiskReport scores, status, or findings');
      const evidenceAfterFeedback = await activeStorage.evidence.getEvidenceForUser(httpScanId, httpOwner.id);
      assert(evidenceAfterFeedback.every((e: any) => e.integrityVerified === true), 'Outcome feedback never invalidates evidence');

      // Query endpoints
      const scanFbRes = await fetch(`${baseUrl}/scans/${httpScanId}/feedback`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.strictEqual(scanFbRes.status, 200);
      const scanFbJson: any = await scanFbRes.json();
      assert.strictEqual(scanFbJson.count, 3, 'GET /scans/:id/feedback returns all 3 submitted feedback items');

      const userFbFilteredRes = await fetch(`${baseUrl}/feedback?category=finding_accuracy&outcomeValue=false_positive`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.strictEqual(userFbFilteredRes.status, 200);
      const userFbFilteredJson: any = await userFbFilteredRes.json();
      assert.strictEqual(userFbFilteredJson.count, 1, 'GET /feedback filters cleanly by category and outcomeValue');

      // Cross-tenant IDOR checks fail closed (403)
      const attPostRes = await fetch(`${baseUrl}/scans/${httpScanId}/feedback`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${attackerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ category: 'finding_accuracy', outcomeValue: 'accurate', idempotencyKey: 'att_post' }),
      });
      assert.strictEqual(attPostRes.status, 403, 'Cross-tenant POST /scans/:id/feedback returns 403');

      const attScanGetRes = await fetch(`${baseUrl}/scans/${httpScanId}/feedback`, {
        headers: { Authorization: `Bearer ${attackerToken}` },
      });
      assert.strictEqual(attScanGetRes.status, 403, 'Cross-tenant GET /scans/:id/feedback returns 403');

      const attQueryScanRes = await fetch(`${baseUrl}/feedback?scanId=${httpScanId}`, {
        headers: { Authorization: `Bearer ${attackerToken}` },
      });
      assert.strictEqual(attQueryScanRes.status, 403, 'Cross-tenant GET /feedback?scanId=... returns 403');

      const attFpRes = await fetch(`${baseUrl}/scans/${httpScanId}/fingerprints`, {
        headers: { Authorization: `Bearer ${attackerToken}` },
      });
      assert.strictEqual(attFpRes.status, 403, 'Cross-tenant GET /scans/:id/fingerprints returns 403');

      const attEvRes = await fetch(`${baseUrl}/scans/${httpScanId}/evidence`, {
        headers: { Authorization: `Bearer ${attackerToken}` },
      });
      assert.strictEqual(attEvRes.status, 403, 'Cross-tenant GET /scans/:id/evidence returns 403');

      const attHistRes = await fetch(`${baseUrl}/scans/${httpScanId}/detection-history`, {
        headers: { Authorization: `Bearer ${attackerToken}` },
      });
      assert.strictEqual(attHistRes.status, 403, 'Cross-tenant GET /scans/:id/detection-history returns 403');

      const attHistQueryRes = await fetch(`${baseUrl}/detection-history?scanId=${httpScanId}`, {
        headers: { Authorization: `Bearer ${attackerToken}` },
      });
      assert.strictEqual(attHistQueryRes.status, 403, 'Cross-tenant GET /detection-history?scanId=... returns 403');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await activeStorage.scans.deleteScan(httpScanId);
      await activeStorage.scans.deleteScan(httpOtherScanId);
      await activeStorage.users.deleteAccount(httpOwner.id);
      await activeStorage.users.deleteAccount(httpAttacker.id);
    }

    // -------------------------------------------------------------------------
    // 4. Retention Expiry, Scan Deletion & Account Deletion Lifecycle
    // -------------------------------------------------------------------------
    console.log('\n[4. Retention Media Expiry, Scan Deletion & Account Deletion Lifecycle]');
    const lifecycleUploadDir = path.join(tempDir, 'lifecycle_uploads');
    fs.mkdirSync(lifecycleUploadDir, { recursive: true });
    const expiredMediaPath = path.join(lifecycleUploadDir, 'aged_media.mp4');
    fs.writeFileSync(expiredMediaPath, 'old-raw-media-payload');

    const agedScanId = 'scan_aged_media_1';
    await sqliteRepo.scans.createScan({
      id: agedScanId,
      userId: userA.id,
      videoTitle: 'Aged Media Scan',
      videoFilename: 'aged_media.mp4',
      videoPath: expiredMediaPath,
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Risk report'],
      creditsUsed: 1,
      policyVersion: 'policy_v1.1.0',
      policySnapshotChecksum: v11Record.snapshotChecksum,
      createdAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:05:00.000Z',
    });
    const agedReport = makeTestReport(agedScanId, 'policy_v1.1.0', v11Record.snapshotChecksum);
    await sqliteRepo.evidence.saveEvidence(agedScanId, agedReport.timeline, { systemBypass: true });
    await sqliteRepo.scans.saveReport(agedScanId, agedReport, { systemBypass: true });
    await sqliteRepo.fingerprints.saveFingerprints(agedScanId, [
      {
        scanId: agedScanId,
        userId: userA.id,
        fingerprintType: 'media_sha256',
        algorithm: 'sha256',
        fingerprintHash: 'b'.repeat(64),
        algorithmVersion: 'sha256:1.0.0',
        signatureCount: 1,
        sourceStage: 'Media inspection',
        provenance: 'test',
      },
    ], { systemBypass: true });
    await sqliteRepo.detectionHistory.appendEvents(agedScanId, [
      {
        scanId: agedScanId,
        userId: userA.id,
        detectionType: 'reused_content',
        detectionKey: 'aged_reused_1',
        resultStatus: 'New',
        processingVersion: '1.0.0',
        policyVersion: 'policy_v1.1.0',
        policySnapshotChecksum: v11Record.snapshotChecksum,
        idempotencyKey: 'aged_hist_1',
        detectedAt: '2026-01-01T00:05:00.000Z',
      },
    ], { systemBypass: true });
    await sqliteRepo.outcomeFeedback.createFeedback({
      userId: userA.id,
      scanId: agedScanId,
      category: 'remediation_outcome',
      outcomeValue: 'resolved_on_recheck',
      policyVersion: 'policy_v1.1.0',
      policySnapshotChecksum: v11Record.snapshotChecksum,
      idempotencyKey: 'aged_fb_1',
    });

    // Run retention sweep with old media expiration enabled
    const retentionSvc = new RetentionService({
      storage: sqliteRepo,
      uploadDir: lifecycleUploadDir,
      env: {
        ...process.env,
        RETENTION_CLEANUP_ENABLED: 'true',
        MEDIA_RETENTION_HOURS: '1',
      },
      nowFn: () => Date.parse('2026-07-10T00:00:00.000Z'),
    });
    const sweepSummary = await retentionSvc.runCleanupSweep();
    assert(sweepSummary.executed === true && sweepSummary.expiredScansMediaCleaned >= 1, 'Retention sweep cleaned expired scan media');
    assert(!fs.existsSync(expiredMediaPath), 'Expired raw video deleted from disk');

    // Verify ALL Moat structures survive raw media expiration
    assert((await sqliteRepo.scans.getReport(agedScanId)) !== null, 'Report preserved after raw media expiry');
    assert((await sqliteRepo.fingerprints.getFingerprintsByScan(agedScanId, userA.id)).length === 1, 'Fingerprints preserved after raw media expiry');
    assert((await sqliteRepo.evidence.getEvidenceForUser(agedScanId, userA.id)).length === 1, 'Evidence preserved after raw media expiry');
    assert((await sqliteRepo.detectionHistory.getHistoryByScan(agedScanId, userA.id)).length === 1, 'Detection history preserved after raw media expiry');
    assert((await sqliteRepo.outcomeFeedback.getFeedbackByScan(agedScanId, userA.id)).length === 1, 'Outcome feedback preserved after raw media expiry');
    assert((await sqliteRepo.policyVersions.listPolicyVersions()).length === 2, 'Global policy versions preserved after raw media expiry');

    // Scan deletion purges fingerprints, evidence, history, feedback while keeping global policy_versions
    const scanDeleted = await sqliteRepo.scans.deleteScan(agedScanId);
    assert(scanDeleted === true, 'deleteScan succeeded for agedScanId');
    assert((await sqliteRepo.fingerprints.getFingerprintsByScan(agedScanId, userA.id)).length === 0, 'Fingerprints removed on scan deletion');
    assert((await sqliteRepo.evidence.getEvidence(agedScanId)).length === 0, 'Evidence removed on scan deletion');
    assert((await sqliteRepo.detectionHistory.getHistoryByScan(agedScanId, userA.id)).length === 0, 'Detection history removed on scan deletion');
    assert((await sqliteRepo.outcomeFeedback.queryFeedbackByUser(userA.id, { scanId: agedScanId })).length === 0, 'Outcome feedback removed on scan deletion');
    assert((await sqliteRepo.policyVersions.listPolicyVersions()).length === 2, 'Global policy versions survive scan deletion');

    // Create feedback on User A's scan1 AND create a scan + feedback for User B before deleting User A's account
    await sqliteRepo.outcomeFeedback.createFeedback({
      userId: userA.id,
      scanId: scan1.id,
      category: 'finding_accuracy',
      outcomeValue: 'accurate',
      idempotencyKey: 'userA_fb_before_del',
    });
    const scanBId = 'scan_userB_survivor';
    await sqliteRepo.scans.createScan({
      id: scanBId,
      userId: userB.id,
      videoTitle: 'User B Survivor Video',
      videoFilename: 'b.mp4',
      videoPath: scan2File,
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Risk report'],
      creditsUsed: 1,
      policyVersion: 'policy_v1.1.0',
      policySnapshotChecksum: v11Record.snapshotChecksum,
      createdAt: '2026-07-04T10:00:00.000Z',
    });
    await sqliteRepo.fingerprints.saveFingerprints(scanBId, [
      {
        scanId: scanBId,
        userId: userB.id,
        fingerprintType: 'media_sha256',
        algorithm: 'sha256',
        fingerprintHash: 'c'.repeat(64),
        algorithmVersion: 'sha256:1.0.0',
        signatureCount: 1,
        sourceStage: 'Media inspection',
        provenance: 'test',
      },
    ], { systemBypass: true });
    await sqliteRepo.outcomeFeedback.createFeedback({
      userId: userB.id,
      scanId: scanBId,
      category: 'recommendation_usefulness',
      outcomeValue: 'helpful',
      idempotencyKey: 'userB_survivor_fb',
    });

    const acctDelResult = await executePermanentAccountDeletion(userA, {
      storage: sqliteRepo,
      uploadDir: tempDir,
      env: process.env,
    });
    assert(acctDelResult.ok === true && acctDelResult.deletedUserId === userA.id, 'Permanent account deletion succeeded for userA');
    assert((await sqliteRepo.scans.getAllScans(userA.id)).length === 0, 'UserA scans purged on account deletion');
    assert((await sqliteRepo.outcomeFeedback.queryFeedbackByUser(userA.id)).length === 0, 'UserA feedback purged on account deletion');
    assert((await sqliteRepo.fingerprints.getFingerprintsByScan(scan1.id, userA.id)).length === 0, 'UserA fingerprints purged on account deletion');
    assert((await sqliteRepo.detectionHistory.getHistoryByUser(userA.id)).length === 0, 'UserA detection history purged on account deletion');
    assert((await sqliteRepo.policyVersions.listPolicyVersions()).length === 2, 'Global policy versions NEVER deleted on account deletion');
    assert((await sqliteRepo.scans.getAllScans(userB.id)).length === 1, 'UserB scans untouched by UserA account deletion');
    assert((await sqliteRepo.outcomeFeedback.queryFeedbackByUser(userB.id)).length === 1, 'UserB feedback untouched by UserA account deletion');
    assert((await sqliteRepo.fingerprints.getFingerprintsByScan(scanBId, userB.id)).length === 1, 'UserB fingerprints untouched by UserA account deletion');

    await sqliteRepo.close();

    // -------------------------------------------------------------------------
    // 5. Real Pre-Migration-15 Upgrade Compatibility Check
    // -------------------------------------------------------------------------
    console.log('\n[5. SQLite Pre-Migration-15 Legacy Upgrade Compatibility]');
    const upgradeDbPath = path.join(tempDir, 'legacy_pre_m15.db');
    const preDb = new DatabaseSync(upgradeDbPath);
    preDb.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      CREATE TABLE users (
        id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, plan TEXT NOT NULL DEFAULT 'free',
        credits_remaining INTEGER NOT NULL DEFAULT 10, credits_used_total INTEGER NOT NULL DEFAULT 0,
        total_scans_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT,
        password_hash TEXT, salt TEXT, free_trial_claimed INTEGER NOT NULL DEFAULT 0,
        stripe_customer_id TEXT, subscription_id TEXT, subscription_status TEXT
      );
      CREATE TABLE auth_sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT);
      CREATE TABLE uploads (file_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, filename TEXT NOT NULL, file_path TEXT NOT NULL, file_size INTEGER NOT NULL, type TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE scans (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        video_title TEXT NOT NULL, video_description TEXT, video_tags_json TEXT,
        video_filename TEXT NOT NULL, video_path TEXT NOT NULL, thumbnail_path TEXT, thumbnail_filename TEXT,
        thumbnail_metadata_json TEXT, proxy_path TEXT, scan_mode TEXT NOT NULL, status TEXT NOT NULL,
        current_stage TEXT NOT NULL, completed_stages_json TEXT NOT NULL, credits_used INTEGER NOT NULL DEFAULT 0,
        credits_deducted INTEGER NOT NULL DEFAULT 0, credits_refunded INTEGER NOT NULL DEFAULT 0,
        credits_refunded_amount INTEGER NOT NULL DEFAULT 0, metadata_json TEXT, benchmark_metrics_json TEXT,
        error TEXT, parent_scan_id TEXT, is_rescan INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, completed_at TEXT, channel_profile_snapshot_json TEXT
      );
      CREATE TABLE reports (scan_id TEXT PRIMARY KEY REFERENCES scans(id) ON DELETE CASCADE, data_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE evidence (
        id TEXT PRIMARY KEY, scan_id TEXT NOT NULL REFERENCES scans(id) ON DELETE CASCADE, data_json TEXT NOT NULL,
        user_id TEXT, domain TEXT, source TEXT, stage TEXT, evidence_status TEXT, confidence_level TEXT,
        timestamp_start REAL, timestamp_end REAL, provenance TEXT, integrity_sha256 TEXT, metadata_json TEXT,
        created_at TEXT, updated_at TEXT
      );
      CREATE TABLE comparisons (revised_scan_id TEXT PRIMARY KEY, original_scan_id TEXT NOT NULL, data_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE usage_ledger (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, scan_id TEXT NOT NULL UNIQUE, duration_minutes REAL NOT NULL, credits_deducted INTEGER NOT NULL, mode TEXT NOT NULL, timestamp TEXT NOT NULL);
      CREATE TABLE subscriptions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, plan_id TEXT NOT NULL, status TEXT NOT NULL, current_period_end TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE webhook_events (event_id TEXT PRIMARY KEY, event_type TEXT NOT NULL, stripe_object_id TEXT, user_id TEXT, status TEXT NOT NULL, payload_json TEXT NOT NULL, processed_at TEXT NOT NULL);
      CREATE TABLE channel_profiles (user_id TEXT PRIMARY KEY, data_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE password_resets (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE job_queue (id TEXT PRIMARY KEY, scan_id TEXT NOT NULL UNIQUE, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3, run_at TEXT NOT NULL, locked_at TEXT, locked_by TEXT, lease_token TEXT, lease_expires_at TEXT, lease_duration_ms INTEGER, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE rate_limits (key TEXT NOT NULL, action TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, window_start TEXT NOT NULL, window_expires_at TEXT NOT NULL, PRIMARY KEY (key, action));
      CREATE TABLE credit_transactions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, delta INTEGER NOT NULL, balance_after INTEGER NOT NULL, type TEXT NOT NULL, reference_id TEXT, metadata_json TEXT, created_at TEXT NOT NULL);
      CREATE TABLE channel_intelligence (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, status TEXT NOT NULL, sample_size INTEGER NOT NULL DEFAULT 0, source_scan_ids_json TEXT NOT NULL, source_video_identities_json TEXT, data_json TEXT NOT NULL, fingerprint TEXT NOT NULL, generated_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE stripe_payments (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, checkout_session_id TEXT UNIQUE, payment_intent_id TEXT, plan_id TEXT, purchase_type TEXT NOT NULL, credits_granted INTEGER NOT NULL DEFAULT 0, amount_total INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'usd', status TEXT NOT NULL, stripe_event_id TEXT UNIQUE, metadata_json TEXT, created_at TEXT NOT NULL);
      CREATE TABLE stripe_refunds (refund_id TEXT PRIMARY KEY, payment_intent_id TEXT, charge_id TEXT, user_id TEXT NOT NULL, amount_refunded INTEGER NOT NULL DEFAULT 0, credits_clawed_back INTEGER NOT NULL DEFAULT 0, reason TEXT, stripe_event_id TEXT UNIQUE, created_at TEXT NOT NULL);
      CREATE TABLE analytics_events (id TEXT PRIMARY KEY, event_name TEXT NOT NULL, user_id TEXT, anonymous_id TEXT, event_version INTEGER NOT NULL DEFAULT 1, occurred_at TEXT NOT NULL, properties TEXT NOT NULL, idempotency_key TEXT, created_at TEXT NOT NULL);
      CREATE TABLE billing_audit_archive (id TEXT PRIMARY KEY, anonymized_subject_id TEXT NOT NULL, record_type TEXT NOT NULL, source_record_id TEXT NOT NULL, payload_json TEXT NOT NULL, archived_at TEXT NOT NULL);
      CREATE TABLE video_fingerprints (
        id TEXT PRIMARY KEY, scan_id TEXT NOT NULL REFERENCES scans(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        fingerprint_type TEXT NOT NULL, fingerprint_hash TEXT NOT NULL, algorithm_version TEXT NOT NULL,
        source_stage TEXT NOT NULL, provenance TEXT, payload_json TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE detection_history (
        id TEXT PRIMARY KEY, scan_id TEXT NOT NULL REFERENCES scans(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        parent_scan_id TEXT, comparison_scan_id TEXT, fingerprint_id TEXT, evidence_id TEXT, evidence_ids_json TEXT,
        detection_type TEXT NOT NULL, detection_key TEXT NOT NULL, detector_name TEXT, detector_status TEXT,
        result_status TEXT NOT NULL, processing_version TEXT NOT NULL, verification_reason TEXT,
        idempotency_key TEXT NOT NULL, details_json TEXT, detected_at TEXT NOT NULL, created_at TEXT NOT NULL
      );
    `);

    for (let v = 1; v <= 14; v++) {
      preDb.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        v,
        `migration_${v}`,
        '2026-01-01T00:00:00.000Z'
      );
    }

    const legacyUserId = 'u_pre15_1';
    const legacyScanId = 'scan_pre15_1';
    preDb.prepare('INSERT INTO users (id, email, plan, credits_remaining, created_at) VALUES (?, ?, ?, ?, ?)').run(
      legacyUserId,
      'pre15@videorisk.com',
      'creator',
      10,
      '2026-01-01T00:00:00.000Z'
    );
    preDb.prepare(`
      INSERT INTO scans (id, user_id, video_title, video_filename, video_path, scan_mode, status, current_stage, completed_stages_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(legacyScanId, legacyUserId, 'Pre-M15 Scan', 'pre15.mp4', '/tmp/pre15.mp4', 'standard', 'COMPLETED', 'Risk report', '["Upload"]', '2026-01-01T00:00:00.000Z');
    const legacyV1Ev = makeEvidenceItem(legacyScanId, 'ev_pre15_1', 'Legacy v1 evidence row');
    const legacyV1Hash = computeEvidenceIntegritySha256V1(legacyV1Ev);
    preDb.prepare(`
      INSERT INTO evidence (id, scan_id, data_json, user_id, domain, source, stage, evidence_status, confidence_level, timestamp_start, timestamp_end, provenance, integrity_sha256, metadata_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `).run(
      legacyV1Ev.id,
      legacyScanId,
      JSON.stringify(legacyV1Ev),
      legacyUserId,
      legacyV1Ev.domain,
      legacyV1Ev.source,
      'Visual evidence',
      'OBSERVED',
      'HIGH',
      10,
      18,
      legacyV1Ev.provenance,
      legacyV1Hash,
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z'
    );
    preDb.prepare(`
      INSERT INTO detection_history (id, scan_id, user_id, evidence_id, detection_type, detection_key, result_status, processing_version, idempotency_key, detected_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'dh_pre15_1',
      legacyScanId,
      legacyUserId,
      legacyV1Ev.id,
      'reused_content',
      'pre15_key',
      'New',
      '1.0.0',
      'pre15_idem_1',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z'
    );
    preDb.close();

    // Open pre-M15 DB with SqliteStorageRepository and verify non-destructive migration
    const upgradedRepo = new SqliteStorageRepository(upgradeDbPath);
    const migRows = upgradedRepo.db.prepare('SELECT version FROM schema_migrations ORDER BY version ASC').all() as Array<{ version: number }>;
    assert(migRows.some((m) => m.version === 15) && migRows.some((m) => m.version === 16), 'Migrations 15 and 16 applied to pre-M15 DB');
    const upgradedBaseline = await upgradedRepo.policyVersions.getActivePolicyVersion();
    assert(upgradedBaseline?.versionId === BASELINE_POLICY_VERSION_ID, 'Upgraded DB seeds baseline policy_v1.0.0 cleanly');

    const preScanAfter = await upgradedRepo.scans.getScan(legacyScanId);
    assert(preScanAfter?.policyVersion === null && preScanAfter?.policyStatus === 'LEGACY_UNVERSIONED', 'Legacy pre-M15 scan preserves NULL policyVersion + LEGACY_UNVERSIONED');
    const preEvAfter = await upgradedRepo.evidence.getEvidenceForUser(legacyScanId, legacyUserId);
    assert(preEvAfter.length === 1 && preEvAfter[0].integrityVerified === true && preEvAfter[0].integrityHashVersion === 1, 'Legacy v1 evidence hash remains intact and VERIFIED after M15/M16 upgrade');
    const preHistAfter = await upgradedRepo.detectionHistory.getHistoryByScan(legacyScanId, legacyUserId);
    assert(preHistAfter.length === 1 && preHistAfter[0].policyVersion === null && preHistAfter[0].policyStatus === 'LEGACY_UNVERSIONED', 'Legacy detection history preserved cleanly');

    // Outcome feedback can also be submitted on a legacy unversioned scan
    const legacyFb = await upgradedRepo.outcomeFeedback.createFeedback({
      userId: legacyUserId,
      scanId: legacyScanId,
      evidenceId: legacyV1Ev.id,
      category: 'finding_accuracy',
      outcomeValue: 'accurate',
      idempotencyKey: 'legacy_fb_1',
    });
    assert(legacyFb.created && legacyFb.feedback.policyVersion === null && legacyFb.feedback.policyStatus === 'LEGACY_UNVERSIONED', 'Outcome feedback on legacy scan records LEGACY_UNVERSIONED');

    await upgradedRepo.close();

    // -------------------------------------------------------------------------
    // 6. Runtime Policy Manifest Enforcement (Every Manifest Rule + Safe Formulas)
    // -------------------------------------------------------------------------
    console.log('\n[6. Runtime Policy Manifest Enforcement Across All Rules]');
    const runtimeEngine = new PolicyIntelligenceEngine();
    const baseManifest = buildCanonicalBaselinePolicyManifest({
      policyVersion: 'policy_v1.0.0',
      schemaVersion: '1.0.0',
    });
    const baseChecksum = computePolicySnapshotChecksum(baseManifest);

    const makeMediaInput = (overrides?: Partial<any>) => ({
      scanId: 'scan_manifest_runtime_1',
      metadata: {
        durationSeconds: 30,
        width: 1280,
        height: 720,
        resolutionLabel: '720p',
        hasAudio: true,
        videoCodec: 'h264',
        audioCodec: 'aac',
        fps: 30,
        bitrateKbps: 1500,
        originalSize: 204800,
        sha256: 'e'.repeat(64),
        isProxyUsed: false,
        ...(overrides?.metadata || {}),
      },
      scanMode: 'standard' as const,
      audioResult: {
        silenceRatio: 0.7,
        hasVoiceover: false,
        voiceoverRatio: 0,
        hasMusicDetected: false,
        musicAnalysisStatus: 'NO_SIGNAL_DETECTED' as const,
        speechAnalysisStatus: 'NOT_ASSESSED' as const,
        repeatedAudioStatus: 'NO_SIGNAL_DETECTED' as const,
        segments: [{ start: 10, end: 14, type: 'silence' as const }],
        repeatedAudioSegments: [],
        detectors: {
          audio_silence_volume: {
            detectorName: 'ffmpeg_silence_and_volume',
            version: '1.0.0',
            status: 'NO_SIGNAL_DETECTED' as const,
            executionDurationMs: 10,
          },
          audio_repeated_segments: {
            detectorName: 'subband_spectral_audio_fingerprint',
            version: '1.0.0',
            status: 'NO_SIGNAL_DETECTED' as const,
            executionDurationMs: 10,
          },
        },
        ...(overrides?.audioResult || {}),
      },
      videoResult: {
        scenesCount: 2,
        averagePacingSeconds: 15,
        framesSampled: 4,
        hasSlideshowPattern: false,
        repeatedFootageSegments: [],
        repeatedFootageStatus: 'NO_SIGNAL_DETECTED' as const,
        templateRepetitions: [],
        tempFramesDir: '',
        detectors: {
          video_scene_cut: {
            detectorName: 'ffmpeg_scene_select',
            version: '1.0.0',
            status: 'DETECTED' as const,
            executionDurationMs: 10,
          },
          video_repeated_footage: {
            detectorName: 'perceptual_hash_comparator',
            version: '1.0.0',
            status: 'NO_SIGNAL_DETECTED' as const,
            executionDurationMs: 10,
          },
        },
        videoOcr: {
          status: 'NO_SIGNAL_DETECTED' as const,
          executionStatus: 'NO_SIGNAL_DETECTED' as const,
          framesInspected: 4,
          totalCandidateFrames: 4,
          coverageRatio: 1,
          samplingCoverageRatio: 1,
          timelineCoverageStatus: 'VERIFIED' as const,
          timelineCoverageRatio: 1,
          ocrExecutionSuccessRatio: 1,
          plannedTimestamps: [0, 8, 16, 24],
          extractedTimestamps: [0, 8, 16, 24],
          succeededTimestamps: [0, 8, 16, 24],
          framesTargeted: 4,
          framesExtracted: 4,
          framesExtractionFailed: 0,
          framesAttempted: 4,
          framesSucceeded: 4,
          framesFailed: 0,
          framesOcrFailed: 0,
          framesSkipped: 0,
          isPartial: false,
          limitations: 'None',
          executionDurationMs: 10,
          detectedFrames: [],
          allExtractedText: [],
        },
        ...(overrides?.videoResult || {}),
      },
      videoTitle: overrides?.videoTitle ?? 'Standard Creator Walkthrough',
      videoDescription: overrides?.videoDescription ?? 'Clean creator notes.',
      thumbnailMetadata: overrides?.thumbnailMetadata ?? null,
      thumbnailProvided: overrides?.thumbnailProvided ?? false,
      channelProfile: overrides?.channelProfile ?? null,
      policyContext: overrides?.policyContext ?? {
        policyVersion: baseManifest.policyVersion,
        policySchemaVersion: baseManifest.policySchemaVersion,
        policySnapshotChecksum: baseChecksum,
        manifest: baseManifest,
      },
    });

    const cloneCustomManifest = (
      versionId: string,
      mutator: (m: PolicyManifest) => void
    ): { manifest: PolicyManifest; checksum: string } => {
      const m = buildCanonicalBaselinePolicyManifest({ policyVersion: versionId, schemaVersion: '1.0.0' });
      mutator(m);
      return { manifest: m, checksum: computePolicySnapshotChecksum(m) };
    };

    // 6a. extendedSilenceThresholdSeconds & silentAudioRatioThreshold & titleClickbaitTriggers
    const baseSilenceInput = makeMediaInput({
      videoTitle: 'Exclusive Alpha Walkthrough',
    });
    const baseTimeline6a = runtimeEngine.generateEvidenceTimeline(baseSilenceInput);
    assert(!baseTimeline6a.some((e) => e.type === 'extended_silence'), '4s silence does not trigger under baseline 6s threshold');
    assert(baseTimeline6a.some((e) => e.type === 'acoustic_activity_unverified'), '0.7 silenceRatio is active under baseline 0.9 threshold');
    assert(!baseTimeline6a.some((e) => e.type === 'title_content_mismatch'), 'Non-baseline title trigger does not fire under baseline manifest');

    const custom6a = cloneCustomManifest('policy_v2.0.0', (m) => {
      m.rules.extendedSilenceThresholdSeconds = 3;
      m.rules.silentAudioRatioThreshold = 0.65;
      m.rules.titleClickbaitTriggers = ['exclusive alpha'];
    });
    const custom6aInput = makeMediaInput({
      videoTitle: 'Exclusive Alpha Walkthrough',
      policyContext: {
        policyVersion: 'policy_v2.0.0',
        policySchemaVersion: '1.0.0',
        policySnapshotChecksum: custom6a.checksum,
        manifest: custom6a.manifest,
      },
    });
    const customTimeline6a = runtimeEngine.generateEvidenceTimeline(custom6aInput);
    const customReport6a = runtimeEngine.buildReport(custom6aInput, customTimeline6a);
    assert(customTimeline6a.some((e) => e.type === 'extended_silence'), 'Custom extendedSilenceThresholdSeconds=3 catches 4s silence segment');
    assert(customTimeline6a.some((e) => e.type === 'silent_audio_track'), 'Custom silentAudioRatioThreshold=0.65 treats 0.7 silenceRatio as silent');
    assert(customTimeline6a.some((e) => e.type === 'title_content_mismatch'), 'Custom titleClickbaitTriggers + silentAudioRatioThreshold triggers title_content_mismatch');
    assert(
      customReport6a.policyConnections.find((p) => p.category === 'original_contribution')?.impact === 'Moderate Concern',
      'policyConnections uses manifest silentAudioRatioThreshold'
    );

    // 6b. commercialKeywords & commercialDisclosureTerms
    const descNoDisclosureInput = makeMediaInput({
      videoDescription: 'Use partner voucher VIP20 for 20% off.',
    });
    assert(
      !runtimeEngine.generateEvidenceTimeline(descNoDisclosureInput).some((e) => e.type === 'commercial_disclosure_missing'),
      'Custom commercial keyword ignored by baseline manifest'
    );
    const custom6b = cloneCustomManifest('policy_v2.0.1', (m) => {
      m.rules.commercialKeywords = ['partner voucher'];
      m.rules.commercialDisclosureTerms = ['paid partnership'];
    });
    const descTriggered = runtimeEngine.generateEvidenceTimeline(
      makeMediaInput({
        videoDescription: 'Use partner voucher VIP20 for 20% off.',
        policyContext: { policyVersion: 'policy_v2.0.1', policySnapshotChecksum: custom6b.checksum, manifest: custom6b.manifest },
      })
    );
    assert(descTriggered.some((e) => e.type === 'commercial_disclosure_missing'), 'Custom commercialKeywords triggers disclosure warning');
    const descDisclosed = runtimeEngine.generateEvidenceTimeline(
      makeMediaInput({
        videoDescription: 'Paid partnership: Use partner voucher VIP20 for 20% off.',
        policyContext: { policyVersion: 'policy_v2.0.1', policySnapshotChecksum: custom6b.checksum, manifest: custom6b.manifest },
      })
    );
    assert(!descDisclosed.some((e) => e.type === 'commercial_disclosure_missing'), 'Custom commercialDisclosureTerms clears disclosure warning');

    // 6c. thumbnailMaxFileSizeBytes & thumbnailStandardAspect & thumbnailScore
    const squareThumb = {
      width: 1000,
      height: 1000,
      aspectRatio: '1:1',
      isStandardAspect: false,
      originalSize: 1.5 * 1024 * 1024,
      ocrAnalysisStatus: 'NO_SIGNAL_DETECTED' as const,
    };
    const baseThumbInput = makeMediaInput({ thumbnailMetadata: squareThumb, thumbnailProvided: true });
    const baseThumbTimeline = runtimeEngine.generateEvidenceTimeline(baseThumbInput);
    const baseThumbReport = runtimeEngine.buildReport(baseThumbInput, baseThumbTimeline);
    assert(baseThumbTimeline.some((e) => e.type === 'thumbnail_aspect_ratio'), '1:1 thumbnail flagged under baseline 16:9 aspect rule');
    assert(!baseThumbTimeline.some((e) => e.type === 'thumbnail_file_size'), '1.5MB thumbnail passes baseline 2MB limit');
    assert(baseThumbReport.thumbnailScore === 60, 'Non-standard thumbnail scores 60 under baseline 16:9');

    const custom6c = cloneCustomManifest('policy_v2.0.2', (m) => {
      m.rules.thumbnailStandardAspect = '1:1';
      m.rules.thumbnailMaxFileSizeBytes = 1024 * 1024;
    });
    const customThumbInput = makeMediaInput({
      thumbnailMetadata: squareThumb,
      thumbnailProvided: true,
      policyContext: { policyVersion: 'policy_v2.0.2', policySnapshotChecksum: custom6c.checksum, manifest: custom6c.manifest },
    });
    const customThumbTimeline = runtimeEngine.generateEvidenceTimeline(customThumbInput);
    const customThumbReport = runtimeEngine.buildReport(customThumbInput, customThumbTimeline);
    assert(!customThumbTimeline.some((e) => e.type === 'thumbnail_aspect_ratio'), '1:1 thumbnail passes when manifest sets thumbnailStandardAspect=1:1');
    assert(customThumbTimeline.some((e) => e.type === 'thumbnail_file_size'), '1.5MB thumbnail flagged when manifest sets thumbnailMaxFileSizeBytes=1MB');
    assert(customThumbReport.thumbnailScore === 90, 'Matching custom thumbnailStandardAspect=1:1 scores 90');

    // 6d. overallRiskCriteria (warningsHighRiskMinCount, highWarningsMinCount, reusedContentHighRiskMinRatio, coreAnalyzerFailurePreventsLowRisk)
    const twoWarnInput = makeMediaInput({
      audioResult: {
        segments: [
          { start: 0, end: 8, type: 'silence' },
          { start: 12, end: 20, type: 'silence' },
        ],
      },
    });
    const twoWarnReportBase = runtimeEngine.buildReport(twoWarnInput, runtimeEngine.generateEvidenceTimeline(twoWarnInput));
    assert(twoWarnReportBase.overallRisk === 'NEEDS_REVIEW', '2 warnings yield NEEDS_REVIEW under baseline warningsHighRiskMinCount=3');

    const customWarn2 = cloneCustomManifest('policy_v2.0.3', (m) => {
      m.rules.overallRiskCriteria.warningsHighRiskMinCount = 2;
    });
    const twoWarnInputCustom = {
      ...twoWarnInput,
      policyContext: { policyVersion: 'policy_v2.0.3', policySnapshotChecksum: customWarn2.checksum, manifest: customWarn2.manifest },
    };
    const twoWarnReportCustom = runtimeEngine.buildReport(twoWarnInputCustom, runtimeEngine.generateEvidenceTimeline(twoWarnInputCustom));
    assert(twoWarnReportCustom.overallRisk === 'HIGH_RISK', '2 warnings yield HIGH_RISK under manifest warningsHighRiskMinCount=2');

    // highWarningsMinCount=2 prevents single high warning from triggering HIGH_RISK
    const customHighMin2 = cloneCustomManifest('policy_v2.0.4', (m) => {
      m.rules.overallRiskCriteria.highWarningsMinCount = 2;
      m.rules.overallRiskCriteria.warningsHighRiskMinCount = 5;
    });
    const oneHighInput = makeMediaInput({
      videoTitle: '100% cure guaranteed magic trick',
      policyContext: { policyVersion: 'policy_v2.0.4', policySnapshotChecksum: customHighMin2.checksum, manifest: customHighMin2.manifest },
    });
    const oneHighTimeline = runtimeEngine.generateEvidenceTimeline(oneHighInput);
    oneHighTimeline.push({
      ...makeEvidenceItem(oneHighInput.scanId, 'ev_high_test', 'High severity finding'),
      domain: 'title',
      category: 'metadata_coherence',
      severity: 'high',
    });
    const oneHighReport = runtimeEngine.buildReport(oneHighInput, oneHighTimeline);
    assert(oneHighReport.overallRisk === 'NEEDS_REVIEW', 'Single high warning yields NEEDS_REVIEW when highWarningsMinCount=2');

    // reusedContentHighRiskMinRatio=20 flips 30% reused content to HIGH_RISK
    const reused9sInputBase = makeMediaInput({
      videoResult: {
        repeatedFootageStatus: 'DETECTED',
        repeatedFootageSegments: [{ start: 2, end: 11, matchWithTimestamp: 15, similarity: 0.96, confidence: 0.95 }],
      },
    });
    const reusedReportBase = runtimeEngine.buildReport(reused9sInputBase, runtimeEngine.generateEvidenceTimeline(reused9sInputBase));
    assert(reusedReportBase.reusedContentRatio === 30 && reusedReportBase.overallRisk === 'NEEDS_REVIEW', '30% reused content is NEEDS_REVIEW under baseline ratio > 40');
    const customReused20 = cloneCustomManifest('policy_v2.0.5', (m) => {
      m.rules.overallRiskCriteria.reusedContentHighRiskMinRatio = 20;
    });
    const reused9sInputCustom = makeMediaInput({
      videoResult: {
        repeatedFootageStatus: 'DETECTED',
        repeatedFootageSegments: [{ start: 2, end: 11, matchWithTimestamp: 15, similarity: 0.96, confidence: 0.95 }],
      },
      policyContext: { policyVersion: 'policy_v2.0.5', policySnapshotChecksum: customReused20.checksum, manifest: customReused20.manifest },
    });
    const reusedReportCustom = runtimeEngine.buildReport(reused9sInputCustom, runtimeEngine.generateEvidenceTimeline(reused9sInputCustom));
    assert(reusedReportCustom.overallRisk === 'HIGH_RISK', '30% reused content is HIGH_RISK when reusedContentHighRiskMinRatio=20');

    // coreAnalyzerFailurePreventsLowRisk=false allows LOW_RISK when only core analyzer failure exists
    const coreFailInputBase = makeMediaInput({
      videoResult: {
        detectors: {
          video_scene_cut: {
            detectorName: 'ffmpeg_scene_select',
            version: '1.0.0',
            status: 'ANALYSIS_UNAVAILABLE',
            failureReason: 'probe failed',
            executionDurationMs: 0,
          },
        },
      },
    });
    const coreFailBaseReport = runtimeEngine.buildReport(coreFailInputBase, runtimeEngine.generateEvidenceTimeline(coreFailInputBase));
    assert(coreFailBaseReport.overallRisk === 'NEEDS_REVIEW', 'Core analyzer failure blocks LOW_RISK under baseline');
    const customCoreAllow = cloneCustomManifest('policy_v2.0.6', (m) => {
      m.rules.overallRiskCriteria.coreAnalyzerFailurePreventsLowRisk = false;
    });
    const coreFailInputCustom = makeMediaInput({
      videoResult: {
        detectors: {
          video_scene_cut: {
            detectorName: 'ffmpeg_scene_select',
            version: '1.0.0',
            status: 'ANALYSIS_UNAVAILABLE',
            failureReason: 'probe failed',
            executionDurationMs: 0,
          },
        },
      },
      policyContext: { policyVersion: 'policy_v2.0.6', policySnapshotChecksum: customCoreAllow.checksum, manifest: customCoreAllow.manifest },
    });
    const coreFailCustomReport = runtimeEngine.buildReport(coreFailInputCustom, runtimeEngine.generateEvidenceTimeline(coreFailInputCustom));
    assert(coreFailCustomReport.overallRisk === 'LOW_RISK', 'Core analyzer failure allows LOW_RISK when coreAnalyzerFailurePreventsLowRisk=false');

    // 6e. categoryScoringFormulas + safe AST evaluator + injection rejection
    const customFormulas = cloneCustomManifest('policy_v2.0.7', (m) => {
      m.authoritativeDisclaimer = 'Custom policy v2.0.7 advisory disclaimer.';
      m.rules.rescanVerification.unassessedOriginalContributionRatio = 42;
      m.rules.rescanVerification.unassessedTransformationScore = 55;
      m.rules.categoryScoringFormulas = {
        yppMonetization: 'min(100, 33 + (yppSignalsCount * 7))',
        videoMonetization: 'min(100, 44 + (videoAudioWarningCount * 5))',
        advertiserFriendly: 'min(100, 27 + (advertiserWarningCount * 9))',
        copyrightSignals: 'min(100, 38 + (repeatedSegmentSignalsCount * 12))',
      };
    });
    const formulaInput = makeMediaInput({
      videoTitle: 'Guaranteed profit review',
      audioResult: { segments: [{ start: 0, end: 8, type: 'silence' }] },
      policyContext: { policyVersion: 'policy_v2.0.7', policySnapshotChecksum: customFormulas.checksum, manifest: customFormulas.manifest },
    });
    const formulaReport = runtimeEngine.buildReport(formulaInput, runtimeEngine.generateEvidenceTimeline(formulaInput));
    assert(formulaReport.disclaimer === 'Custom policy v2.0.7 advisory disclaimer.', 'Custom manifest authoritativeDisclaimer applied');
    assert(formulaReport.originalContributionRatio === 42 && formulaReport.originalContributionStatus === 'OBSERVED', 'Manifest unassessedOriginalContributionRatio applied');
    assert(formulaReport.transformationScore === 55 && formulaReport.transformationStatus === 'OBSERVED', 'Manifest unassessedTransformationScore applied');
    assert(formulaReport.riskCategories.yppMonetization.score === 40, `Expected custom yppScore=40, got ${formulaReport.riskCategories.yppMonetization.score}`);
    assert(formulaReport.riskCategories.videoMonetization.score === 49, `Expected custom videoMonetizationScore=49, got ${formulaReport.riskCategories.videoMonetization.score}`);
    assert(formulaReport.riskCategories.advertiserFriendly.score === 36, `Expected custom advertiserScore=36, got ${formulaReport.riskCategories.advertiserFriendly.score}`);
    assert(formulaReport.riskCategories.copyrightSignals.score === 38, `Expected custom copyrightScore=38, got ${formulaReport.riskCategories.copyrightSignals.score}`);

    const unsafeExpressions = [
      'process.exit(1)',
      'require("fs")',
      'eval("1+1")',
      'this.constructor',
      'unknownVar + 5',
      'reusedContentRatio; 1',
      'reusedContentRatio[0]',
      '10 / 0',
    ];
    for (const badExpr of unsafeExpressions) {
      const check = validateSafeCategoryFormula(badExpr);
      assert(check.valid === false, `Safe formula validator rejects unsafe expression: ${badExpr}`);
      let threwEval = false;
      try {
        evaluateSafeCategoryFormula(badExpr, {
          reusedContentRatio: 0,
          hasSlideshowPattern: false,
          yppSignalsCount: 0,
          videoAudioHighCount: 0,
          videoAudioWarningCount: 0,
          advertiserHighCount: 0,
          advertiserWarningCount: 0,
          repeatedSegmentSignalsCount: 0,
          thirdPartyFootageDeclared: false,
        });
      } catch (e: any) {
        if (e instanceof UnsafePolicyFormulaError) threwEval = true;
      }
      assert(threwEval, `evaluateSafeCategoryFormula throws UnsafePolicyFormulaError for: ${badExpr}`);
    }

    const unsafeManifest = buildCanonicalBaselinePolicyManifest({ policyVersion: 'policy_unsafe_1', schemaVersion: '1.0.0' });
    unsafeManifest.rules.categoryScoringFormulas.yppMonetization = 'process.exit(1)';
    let rejectedSqliteUnsafe = false;
    try {
      await sqliteRepo.policyVersions.createPolicyVersion({ versionId: 'policy_unsafe_1', manifest: unsafeManifest });
    } catch (e: any) {
      if (e instanceof PolicyVersionValidationError) rejectedSqliteUnsafe = true;
    }
    assert(rejectedSqliteUnsafe, 'SQLite createPolicyVersion rejects unsafe scoring formula');

    let rejectedMemUnsafe = false;
    try {
      await memRepo.policyVersions.createPolicyVersion({ versionId: 'policy_unsafe_1', manifest: unsafeManifest });
    } catch (e: any) {
      if (e instanceof PolicyVersionValidationError) rejectedMemUnsafe = true;
    }
    assert(rejectedMemUnsafe, 'InMemory createPolicyVersion rejects unsafe scoring formula');

    // 6f. contextAnalyzer.sensitiveTerms & contextAnalyzer.inferredContexts
    const customCtxManifest = cloneCustomManifest('policy_v2.0.8', (m) => {
      m.rules.contextAnalyzer = {
        sensitiveTerms: [
          { term: 'banhammer', category: 'sensitive_terms', baseSeverity: 'high', contextPermitted: ['gaming'] },
          { term: 'supernova profit', category: 'sensational_claims', baseSeverity: 'high', contextPermitted: [] },
        ],
        inferredContexts: ['gaming', 'mixed'],
      };
    });
    assert(
      !runtimeEngine
        .generateEvidenceTimeline(makeMediaInput({ videoTitle: 'Supernova profit trick' }))
        .some((e) => e.type === 'sensitive_title_term'),
      'Custom term supernova profit ignored by baseline lexicon'
    );
    const customSensational = runtimeEngine.generateEvidenceTimeline(
      makeMediaInput({
        videoTitle: 'Supernova profit breakdown',
        policyContext: { policyVersion: 'policy_v2.0.8', policySnapshotChecksum: customCtxManifest.checksum, manifest: customCtxManifest.manifest },
      })
    );
    const customSensFinding = customSensational.find((e) => e.type === 'sensitive_title_term');
    assert(customSensFinding && customSensFinding.severity === 'warning', 'Custom sensational_claims term flagged with warning scrutiny');

    const banhammerMixed = runtimeEngine.generateEvidenceTimeline(
      makeMediaInput({
        videoTitle: 'How the banhammer works',
        policyContext: { policyVersion: 'policy_v2.0.8', policySnapshotChecksum: customCtxManifest.checksum, manifest: customCtxManifest.manifest },
      })
    );
    const banMixedFinding = banhammerMixed.find((e) => e.type === 'sensitive_title_term');
    assert(
      Boolean(banMixedFinding && banMixedFinding.details.includes('automated advertiser suitability reviews')),
      'Custom sensitive_terms term requires contextual review when context is not permitted'
    );

    const banhammerGaming = runtimeEngine.generateEvidenceTimeline(
      makeMediaInput({
        videoTitle: 'Minecraft gameplay lets play of banhammer mod',
        policyContext: { policyVersion: 'policy_v2.0.8', policySnapshotChecksum: customCtxManifest.checksum, manifest: customCtxManifest.manifest },
      })
    );
    const banGamingFinding = banhammerGaming.find((e) => e.type === 'sensitive_title_term');
    assert(
      Boolean(banGamingFinding && banGamingFinding.details.includes('context appears to be gaming')),
      'Custom sensitive_terms term marked permissible_in_context when gaming is in inferredContexts'
    );

    const customCtxNoGaming = cloneCustomManifest('policy_v2.0.9', (m) => {
      m.rules.contextAnalyzer = {
        sensitiveTerms: [
          { term: 'banhammer', category: 'sensitive_terms', baseSeverity: 'high', contextPermitted: ['gaming'] },
        ],
        inferredContexts: ['mixed'],
      };
    });
    const banNoGaming = runtimeEngine.generateEvidenceTimeline(
      makeMediaInput({
        videoTitle: 'Minecraft gameplay lets play of banhammer mod',
        policyContext: { policyVersion: 'policy_v2.0.9', policySnapshotChecksum: customCtxNoGaming.checksum, manifest: customCtxNoGaming.manifest },
      })
    );
    const banNoGamingFinding = banNoGaming.find((e) => e.type === 'sensitive_title_term');
    assert(
      Boolean(banNoGamingFinding && banNoGamingFinding.details.includes('automated advertiser suitability reviews')),
      'Removing gaming from inferredContexts prevents gaming contextual modulation'
    );

    // 6g. rescanVerification rules & detectorMappings & riskSignalDetectors
    const identicalSha = 'f'.repeat(64);
    const origRescanReport = makeTestReport('scan_rescan_orig_1', 'policy_v1.0.0', baseChecksum);
    origRescanReport.detectors = {
      video_repeated_footage: {
        detectorName: 'perceptual_hash_comparator',
        version: '1.0.0',
        status: 'DETECTED',
        executionDurationMs: 10,
      },
    };
    const revRescanReport = makeTestReport('scan_rescan_rev_1', 'policy_v1.0.0', baseChecksum);
    revRescanReport.topIssues = [];
    revRescanReport.detectors = {
      video_repeated_footage: {
        detectorName: 'custom_repeat_alias_v2',
        version: '1.0.0',
        status: 'DETECTED',
        executionDurationMs: 10,
      },
    };
    const rescanMeta = {
      filename: 'rescan.mp4',
      resolutionLabel: '720p',
      fps: 30,
      hasAudio: true,
      isProxyUsed: false,
      durationSeconds: 30,
      originalSize: 1000,
      width: 1280,
      height: 720,
      videoCodec: 'h264',
      sha256: identicalSha,
    };
    const blockedByBase = runtimeEngine.canVerifyResolution(
      'video_audio',
      origRescanReport,
      revRescanReport,
      {
        originalScanRecord: { status: 'COMPLETED', metadata: rescanMeta },
        revisedScanRecord: { status: 'COMPLETED', metadata: rescanMeta },
        policyManifest: baseManifest,
      },
      origRescanReport.topIssues[0]
    );
    assert(blockedByBase.verifiable === false, 'Baseline rescanVerification rejects identical SHA-256 and unknown detector alias');

    const relaxedRescan = cloneCustomManifest('policy_v2.0.10', (m) => {
      m.detectorMappings.video_repeated_footage = ['perceptual_hash_comparator', 'custom_repeat_alias_v2'];
      m.rules.rescanVerification.requireSameMediaIdentityForUnmodifiedResolution = false;
      m.rules.rescanVerification.requireRiskSignalDetectorsNoSignalDetected = false;
    });
    const allowedByRelaxed = runtimeEngine.canVerifyResolution(
      'video_audio',
      origRescanReport,
      revRescanReport,
      {
        originalScanRecord: { status: 'COMPLETED', metadata: rescanMeta },
        revisedScanRecord: { status: 'COMPLETED', metadata: rescanMeta },
        policyManifest: relaxedRescan.manifest,
      },
      origRescanReport.topIssues[0]
    );
    assert(allowedByRelaxed.verifiable === true, 'Manifest rescanVerification flags + detectorMappings enable verification when relaxed');

    // -------------------------------------------------------------------------
    // 7. Integrity Fail-Closed, Pinned Queued Scan Survival & Effective Date
    // -------------------------------------------------------------------------
    console.log('\n[7. Integrity Fail-Closed, Pinned Queued Scan Survival & Effective Date]');
    const integrityDbPath = path.join(tempDir, 'integrity_fail_closed.db');
    const intRepo = new SqliteStorageRepository(integrityDbPath);
    const seededBase = await intRepo.policyVersions.getActivePolicyVersion();
    assert(seededBase !== null, 'Seeded baseline policy exists');
    assert(
      seededBase!.effectiveAt === BASELINE_POLICY_EFFECTIVE_AT,
      `Baseline effectiveAt must stay ${BASELINE_POLICY_EFFECTIVE_AT}`
    );
    assert(
      seededBase!.createdAt !== BASELINE_POLICY_EFFECTIVE_AT && !Number.isNaN(Date.parse(seededBase!.createdAt)),
      'Baseline createdAt reflects actual runtime creation timestamp separate from effectiveAt'
    );

    const intUser = await intRepo.users.createUser('integrity_owner@videorisk.com', undefined, undefined, 25, 'creator');
    const intMediaFile = path.join(tempDir, 'int_sample.mp4');
    fs.writeFileSync(intMediaFile, 'sample-media-content');

    const intOrch = new JobOrchestrator(
      intRepo,
      false,
      {
        mediaInspector: {
          inspect: async () => ({
            filename: 'int_sample.mp4',
            durationSeconds: 30,
            width: 1280,
            height: 720,
            resolutionLabel: '720p',
            hasAudio: true,
            videoCodec: 'h264',
            audioCodec: 'aac',
            fps: 30,
            bitrateKbps: 1200,
            originalSize: 22,
            sha256: 'd'.repeat(64),
            isProxyUsed: false,
          }),
        },
        proxyGenerator: { generateProxyIfNeeded: async (p) => p },
        audioProcessor: {
          analyzeAudio: async () => ({
            silenceRatio: 0.2,
            hasVoiceover: true,
            voiceoverRatio: 0.8,
            hasMusicDetected: false,
            musicAnalysisStatus: 'NO_SIGNAL_DETECTED',
            speechAnalysisStatus: 'NOT_ASSESSED',
            repeatedAudioStatus: 'NO_SIGNAL_DETECTED',
            advertiserSpeechFlags: [],
            transcriptSummary: '',
            segments: [
              { start: 0, end: 8, type: 'silence' },
              { start: 10, end: 18, type: 'silence' },
            ],
            repeatedAudioSegments: [],
            detectors: {
              audio_silence_volume: { detectorName: 'ffmpeg_silence_and_volume', version: '1.0.0', status: 'NO_SIGNAL_DETECTED', executionDurationMs: 5 },
              audio_repeated_segments: { detectorName: 'subband_spectral_audio_fingerprint', version: '1.0.0', status: 'NO_SIGNAL_DETECTED', executionDurationMs: 5 },
            },
          }),
        },
        videoProcessor: {
          analyzeVideo: async () => ({
            scenesCount: 2,
            averagePacingSeconds: 15,
            framesSampled: 4,
            hasSlideshowPattern: false,
            repeatedFootageSegments: [],
            repeatedFootageStatus: 'NO_SIGNAL_DETECTED',
            templateRepetitions: [],
            tempFramesDir: '',
            detectors: {
              video_scene_cut: { detectorName: 'ffmpeg_scene_select', version: '1.0.0', status: 'DETECTED', executionDurationMs: 5 },
              video_repeated_footage: { detectorName: 'perceptual_hash_comparator', version: '1.0.0', status: 'NO_SIGNAL_DETECTED', executionDurationMs: 5 },
            },
          }),
          performVideoOcr: async () => ({
            status: 'NO_SIGNAL_DETECTED',
            executionStatus: 'NO_SIGNAL_DETECTED',
            framesInspected: 4,
            totalCandidateFrames: 4,
            coverageRatio: 1,
            samplingCoverageRatio: 1,
            timelineCoverageStatus: 'VERIFIED',
            timelineCoverageRatio: 1,
            ocrExecutionSuccessRatio: 1,
            plannedTimestamps: [0, 8, 16, 24],
            extractedTimestamps: [0, 8, 16, 24],
            succeededTimestamps: [0, 8, 16, 24],
            framesTargeted: 4,
            framesExtracted: 4,
            framesExtractionFailed: 0,
            framesAttempted: 4,
            framesSucceeded: 4,
            framesFailed: 0,
            framesOcrFailed: 0,
            framesSkipped: 0,
            isPartial: false,
            limitations: 'None',
            executionDurationMs: 5,
            detectedFrames: [],
            allExtractedText: [],
          }),
          cleanupFrames: async () => {},
        },
        thumbnailInspector: { inspect: async () => null as any },
        policyIntelligenceEngine: runtimeEngine,
      },
      process.env
    );

    // 7a. Direct fail-closed checks on PolicyIntelligenceEngine
    let threwMissingManifest = false;
    try {
      runtimeEngine.buildReport(
        makeMediaInput({
          policyContext: { policyVersion: 'policy_v1.0.0', policySnapshotChecksum: baseChecksum, manifest: null },
        }),
        []
      );
    } catch (e: any) {
      if (e instanceof PolicyManifestIntegrityError) threwMissingManifest = true;
    }
    assert(threwMissingManifest, 'PolicyIntelligenceEngine rejects VERSIONED execution without manifest');

    let threwBadChecksum = false;
    try {
      runtimeEngine.generateEvidenceTimeline(
        makeMediaInput({
          policyContext: { policyVersion: 'policy_v1.0.0', policySnapshotChecksum: '0'.repeat(64), manifest: baseManifest },
        })
      );
    } catch (e: any) {
      if (e instanceof PolicyManifestIntegrityError) threwBadChecksum = true;
    }
    assert(threwBadChecksum, 'PolicyIntelligenceEngine rejects checksum mismatch fail-closed');

    // 7b. Pinned queued scan survives activation of policy_v1.1.0 with different rules
    const pinnedQueuedScan: ScanJob = {
      id: 'scan_pinned_queued_v10',
      userId: intUser.id,
      videoTitle: 'Pinned Queued Scan',
      videoFilename: 'int_sample.mp4',
      videoPath: intMediaFile,
      scanMode: 'standard',
      status: 'QUEUED',
      currentStage: 'Upload',
      completedStages: ['Upload'],
      creditsUsed: 0,
      policyVersion: seededBase!.versionId,
      policySnapshotChecksum: seededBase!.snapshotChecksum,
      createdAt: '2026-08-01T10:00:00.000Z',
    };
    await intRepo.scans.createScan(pinnedQueuedScan);

    const strictV11Manifest = buildCanonicalBaselinePolicyManifest({ policyVersion: 'policy_v1.1.0', schemaVersion: '1.0.0' });
    strictV11Manifest.rules.overallRiskCriteria.warningsHighRiskMinCount = 2;
    await intRepo.policyVersions.createPolicyVersion({
      versionId: 'policy_v1.1.0',
      schemaVersion: '1.0.0',
      manifest: strictV11Manifest,
      activate: true,
      notes: 'Stricter threshold after scan queued',
    });

    const pinnedJob = await intRepo.queue.claimNextJob((intOrch as any).workerId, 60000);
    await intOrch.executeJob(pinnedJob!);
    const pinnedDoneScan = await intRepo.scans.getScan(pinnedQueuedScan.id);
    const pinnedDoneReport = await intRepo.scans.getReport(pinnedQueuedScan.id);
    assert(pinnedDoneScan?.status === 'COMPLETED', 'Pinned queued scan completed cleanly');
    assert(pinnedDoneReport?.policyVersion === 'policy_v1.0.0', 'Pinned queued scan preserved policy_v1.0.0 instead of active policy_v1.1.0');
    assert(pinnedDoneReport?.overallRisk === 'NEEDS_REVIEW', 'Pinned queued scan evaluated using policy_v1.0.0 rules (NEEDS_REVIEW), not policy_v1.1.0 (HIGH_RISK)');

    // 7c. Missing pinned policy version MUST fail closed terminally (no fallback to active policy_v1.1.0)
    const missingPinScan: ScanJob = {
      id: 'scan_missing_pinned_policy',
      userId: intUser.id,
      videoTitle: 'Missing Policy Version Scan',
      videoFilename: 'int_sample.mp4',
      videoPath: intMediaFile,
      scanMode: 'standard',
      status: 'QUEUED',
      currentStage: 'Upload',
      completedStages: ['Upload'],
      creditsUsed: 0,
      policyVersion: 'policy_nonexistent_9.9.9',
      createdAt: '2026-08-01T10:05:00.000Z',
    };
    await intRepo.scans.createScan(missingPinScan);
    const missingPinJob = await intRepo.queue.claimNextJob((intOrch as any).workerId, 60000);
    await intOrch.executeJob(missingPinJob!);
    const missingPinScanAfter = await intRepo.scans.getScan(missingPinScan.id);
    const missingPinJobAfter = await intRepo.queue.getJobByScanId(missingPinScan.id);
    const missingPinHist = await intRepo.detectionHistory.getHistoryByScan(missingPinScan.id, intUser.id);
    assert(missingPinScanAfter?.status === 'FAILED', 'Missing pinned policy fails scan terminally');
    assert(missingPinJobAfter?.status === 'FAILED' && missingPinJobAfter?.attempts === 1, 'Missing pinned policy fails terminally on attempt 1 without retries');
    assert(missingPinHist.some((h) => h.resultStatus === 'NOT VERIFIED'), 'Missing pinned policy logs NOT VERIFIED history event');

    // 7d. Tampered DB policy manifest triggers CHECKSUM_MISMATCH and JobOrchestrator terminal failure
    const tamperedManifest = JSON.parse(JSON.stringify(strictV11Manifest));
    tamperedManifest.rules.extendedSilenceThresholdSeconds = 999;
    // Drop trigger on isolated test DB solely to simulate out-of-band DB corruption
    intRepo.db.exec('DROP TRIGGER IF EXISTS trg_policy_versions_immutable_update;');
    intRepo.db.prepare('UPDATE policy_versions SET manifest_json = ? WHERE version_id = ?').run(
      JSON.stringify(tamperedManifest),
      'policy_v1.1.0'
    );
    const tamperedLoaded = await intRepo.policyVersions.getPolicyVersion('policy_v1.1.0');
    assert(
      tamperedLoaded?.integrityVerified === false && tamperedLoaded?.integrityStatus === 'CHECKSUM_MISMATCH',
      'Tampered SQLite policy_versions row detected as CHECKSUM_MISMATCH'
    );

    const userBeforeTamper = await intRepo.users.getUser(intUser.id);
    const tamperedScan: ScanJob = {
      id: 'scan_tampered_policy_exec',
      userId: intUser.id,
      videoTitle: 'Tampered Policy Execution',
      videoFilename: 'int_sample.mp4',
      videoPath: intMediaFile,
      scanMode: 'standard',
      status: 'QUEUED',
      currentStage: 'Upload',
      completedStages: ['Upload'],
      creditsUsed: 0,
      createdAt: '2026-08-01T10:10:00.000Z',
    };
    await intRepo.scans.createScan(tamperedScan);
    const tamperedJob = await intRepo.queue.claimNextJob((intOrch as any).workerId, 60000);
    await intOrch.executeJob(tamperedJob!);
    const tamperedScanAfter = await intRepo.scans.getScan(tamperedScan.id);
    const tamperedJobAfter = await intRepo.queue.getJobByScanId(tamperedScan.id);
    const tamperedReportAfter = await intRepo.scans.getReport(tamperedScan.id);
    const tamperedUserAfter = await intRepo.users.getUser(intUser.id);
    assert(tamperedScanAfter?.status === 'FAILED', 'Tampered active policy causes terminal scan failure');
    assert(tamperedJobAfter?.status === 'FAILED' && tamperedJobAfter?.attempts === 1, 'Tampered active policy fails terminally on attempt 1 without retries');
    assert(tamperedReportAfter === null, 'Tampered policy produces NO fallback RiskReport');
    assert(tamperedUserAfter?.creditsRemaining === userBeforeTamper?.creditsRemaining && tamperedScanAfter?.creditsUsed === 0, 'Tampered policy failure charges 0 credits');

    // -------------------------------------------------------------------------
    // 8. Explicit LEGACY_UNVERSIONED Execution (No Retroactive Policy Fabrication)
    // -------------------------------------------------------------------------
    console.log('\n[8. Explicit LEGACY_UNVERSIONED Execution]');
    intRepo.db.exec('DROP TRIGGER IF EXISTS trg_policy_versions_prevent_delete;');
    intRepo.db.prepare('DELETE FROM policy_versions').run();
    assert((await intRepo.policyVersions.listPolicyVersions()).length === 0, 'Cleared policy_versions for unversioned test');

    const unversionedExecScan: ScanJob = {
      id: 'scan_unversioned_exec',
      userId: intUser.id,
      videoTitle: 'Unversioned Pipeline Execution',
      videoFilename: 'int_sample.mp4',
      videoPath: intMediaFile,
      scanMode: 'standard',
      status: 'QUEUED',
      currentStage: 'Upload',
      completedStages: ['Upload'],
      creditsUsed: 0,
      policyVersion: null,
      policySnapshotChecksum: null,
      createdAt: '2026-08-01T10:20:00.000Z',
    };
    await intRepo.scans.createScan(unversionedExecScan);
    const unversionedJob = await intRepo.queue.claimNextJob((intOrch as any).workerId, 60000);
    await intOrch.executeJob(unversionedJob!);

    const unvScanDone = await intRepo.scans.getScan(unversionedExecScan.id);
    const unvReportDone = await intRepo.scans.getReport(unversionedExecScan.id);
    assert(unvScanDone?.status === 'COMPLETED', 'Scan without active policy completes explicitly');
    assert(unvScanDone?.policyVersion === null && unvScanDone?.policyStatus === 'LEGACY_UNVERSIONED', 'Scan remains LEGACY_UNVERSIONED without fabricating version');
    assert(unvReportDone?.policyVersion === null && unvReportDone?.policyStatus === 'LEGACY_UNVERSIONED', 'Report explicitly marked LEGACY_UNVERSIONED');
    assert((await intRepo.policyVersions.listPolicyVersions()).length === 0, 'No retroactive policy version inserted during unversioned scan execution');

    let rejectedContradictoryLegacy = false;
    try {
      runtimeEngine.buildReport(
        makeMediaInput({
          policyContext: { policyVersion: null, policyStatus: 'VERSIONED' },
        }),
        []
      );
    } catch (e: any) {
      if (e instanceof PolicyManifestIntegrityError) rejectedContradictoryLegacy = true;
    }
    assert(rejectedContradictoryLegacy, 'Contradictory null policyVersion + VERSIONED policyStatus rejected fail-closed');

    await intRepo.close();

    console.log('\n======================================================');
    console.log(`TEST SUITE 33 COMPLETE: All Moat Foundation assertions passed! (DB=${testDbResolution.resolvedPath})`);
    console.log('======================================================');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

const isDirectEntry = Boolean(process.argv[1] && process.argv[1].includes('moat_foundation_completion.test'));
if (isDirectEntry) {
  runMoatFoundationCompletionTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ TEST SUITE 33 FAILED:', err);
      process.exit(1);
    });
}
