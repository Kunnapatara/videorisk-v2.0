import assert from 'assert';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import express from 'express';
import { videoProcessor } from '../src/server/pipeline/videoProcessor';
import { mediaInspector } from '../src/server/pipeline/mediaInspector';
import { policyIntelligenceEngine } from '../src/server/intelligence/policyIntelligence';
import {
  assessIssueResolutionWithFingerprints,
  evaluateFingerprintPair,
} from '../src/server/intelligence/fingerprintMatcher';
import {
  EVIDENCE_INTEGRITY_HASH_VERSION,
  buildCanonicalEvidenceMetadataJson,
  computeCanonicalFingerprintHash,
  computeEvidenceIntegritySha256V1,
  computeEvidenceIntegritySha256V2,
  computeSha256Hex,
  deriveEvidenceStage,
  evaluateEvidenceIntegrity,
  verifyFingerprintPayloadIntegrity,
} from '../src/server/services/intelligenceRepositoryService';
import { SqliteStorageRepository } from '../src/server/storage/sqliteStorage';
import { storage } from '../src/server/storage';
import { apiRouter } from '../src/server/routes/api';
import { MediaMetadata, RiskReport, TopIssue, ScanJob, FingerprintRecord, StoredAudioSignature, StoredVisualSignature, EvidenceItem } from '../src/types';

const execFileAsync = promisify(execFile);

export async function runEvidenceIntegrityRegressionTests() {
  console.log('\n======================================================');
  console.log('--- SUITE 19: EVIDENCE INTEGRITY & REGRESSION VERIFICATION ---');
  console.log('Adaptive Sampling, Channel Coverage & Re-Scan Integrity');
  console.log('======================================================\n');

  const fixtureDir = path.resolve(process.cwd(), 'uploads', 'test_fixtures_suite19');
  if (!fs.existsSync(fixtureDir)) {
    fs.mkdirSync(fixtureDir, { recursive: true });
  }

  const generatedFiles: string[] = [];
  const createdScanIds: string[] = [];

  const cleanupScans = async () => {
    for (const id of createdScanIds) {
      try {
        await storage.scans.deleteScan(id);
      } catch {
        // ignore
      }
    }
    for (const f of generatedFiles) {
      try {
        if (fs.existsSync(f)) {
          fs.unlinkSync(f);
        }
      } catch {
        // ignore
      }
    }
    try {
      if (fs.existsSync(fixtureDir)) {
        fs.rmSync(fixtureDir, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  };

  // Express test app for HTTP endpoints
  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter);
  const server = app.listen(0);
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  try {
    // -------------------------------------------------------------------------
    // SECTION 1: ADAPTIVE SAMPLING & BENCHMARK METRIC INTEGRITY
    // -------------------------------------------------------------------------
    console.log('[1. Adaptive Sampling Extraction & Metric Integrity]');

    // 1.1 Generate Synthetic Multi-Cut Video for Adaptive Sampling
    const multiCutVideo = path.resolve(fixtureDir, 'adaptive_multi_cut.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-filter_complex', 'testsrc=size=320x240:rate=10:duration=2[s1];color=c=red:size=320x240:rate=10:duration=1.5[s2];testsrc2=size=320x240:rate=10:duration=2[s3];color=c=blue:size=320x240:rate=10:duration=1.5[s4];testsrc=size=320x240:rate=10:duration=2[s5];[s1][s2][s3][s4][s5]concat=n=5:v=1:a=0[outv]',
      '-map', '[outv]',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      multiCutVideo
    ]);
    generatedFiles.push(multiCutVideo);

    const metaMultiCut = await mediaInspector.inspect(multiCutVideo, 'adaptive_multi_cut.mp4');

    // 1.2 Baseline comparison
    const baseline = await videoProcessor.analyzeVideo(multiCutVideo, metaMultiCut, 'standard');
    await videoProcessor.cleanupFrames(baseline.tempFramesDir);
    assert(baseline.framesSampled > 0, '1.2 Baseline frames sampled > 0');
    assert((baseline.cutTimestamps || []).length >= 3, '1.2 Scene cuts detected in synthetic multi-cut fixture');

    // 1.3 Full actual adaptive extraction (SUCCESS)
    const adaptiveFull = await videoProcessor.analyzeVideoAdaptiveCandidate(multiCutVideo, metaMultiCut, 'standard', {
      windowSeconds: 0.5,
      maxAdditionalFrames: 10
    });
    await videoProcessor.cleanupFrames(adaptiveFull.tempFramesDir);

    assert(adaptiveFull.requestedFramesCount > 0, '1.3 Requested frames count > 0');
    assert(adaptiveFull.actualExtractedFramesCount === adaptiveFull.requestedFramesCount, '1.3 All requested frames extracted on disk');
    assert(adaptiveFull.framesValidatedReadable === adaptiveFull.requestedFramesCount, '1.3 All extracted frames validated readable');
    assert.strictEqual(adaptiveFull.actualAnalyzedFramesCount, 0, '1.3 actualAnalyzedFramesCount is strictly 0 since no perceptual algorithm is implemented');
    assert.strictEqual(adaptiveFull.additionalFramesExtracted, adaptiveFull.framesValidatedReadable, '1.3 additionalFramesExtracted matches framesValidatedReadable');
    assert.strictEqual(adaptiveFull.framesSampled, baseline.framesSampled + adaptiveFull.additionalFramesExtracted, '1.3 framesSampled strictly equals baseline + verified additional frames');
    assert.strictEqual(adaptiveFull.adaptiveExtractionStatus, 'SUCCESS', '1.3 Adaptive extraction status is SUCCESS');
    assert(adaptiveFull.sceneCutCoverageRatio >= 0.80, '1.3 sceneCutCoverageRatio calculated from validated frames achieves >= 80%');
    assert(adaptiveFull.candidateOverheadMs >= 0, '1.3 candidateOverheadMs is non-negative and isolated');
    console.log('  ✅ PASS: 1.1 Full actual adaptive frame extraction, readability validation, and coverage verified');

    // 1.4 Simulated extraction failure (FAILED)
    const adaptiveFailed = await videoProcessor.analyzeVideoAdaptiveCandidate(multiCutVideo, metaMultiCut, 'standard', {
      windowSeconds: 0.5,
      maxAdditionalFrames: 10,
      simulateExtractionFailure: true
    });
    await videoProcessor.cleanupFrames(adaptiveFailed.tempFramesDir);

    assert(adaptiveFailed.requestedFramesCount > 0, '1.4 Candidate timestamps identified');
    assert.strictEqual(adaptiveFailed.actualExtractedFramesCount, 0, '1.4 Zero frames extracted on failure');
    assert.strictEqual(adaptiveFailed.framesValidatedReadable, 0, '1.4 Zero frames validated on failure');
    assert.strictEqual(adaptiveFailed.actualAnalyzedFramesCount, 0, '1.4 Zero frames analyzed on failure');
    assert.strictEqual(adaptiveFailed.additionalFramesExtracted, 0, '1.4 additionalFramesExtracted is 0 on extraction failure');
    assert.strictEqual(adaptiveFailed.framesSampled, baseline.framesSampled, '1.4 framesSampled does NOT increment when extraction fails');
    assert.strictEqual(adaptiveFailed.adaptiveExtractionStatus, 'FAILED', '1.4 Adaptive extraction status is FAILED');
    console.log('  ✅ PASS: 1.2 Extraction failure safely caught: 0 frames counted, status FAILED');

    // 1.5 Simulated corrupt / truncated RGB bytes (<192 bytes)
    const adaptiveCorruptRgb = await videoProcessor.analyzeVideoAdaptiveCandidate(multiCutVideo, metaMultiCut, 'standard', {
      windowSeconds: 0.5,
      maxAdditionalFrames: 10,
      simulateCorruptRgbBytes: true
    });
    await videoProcessor.cleanupFrames(adaptiveCorruptRgb.tempFramesDir);

    assert(adaptiveCorruptRgb.actualExtractedFramesCount > 0, '1.5 Frames extracted on disk');
    assert.strictEqual(adaptiveCorruptRgb.framesValidatedReadable, 0, '1.5 Zero frames validated readable when RGB bytes are corrupt');
    assert.strictEqual(adaptiveCorruptRgb.actualAnalyzedFramesCount, 0, '1.5 Zero frames analyzed');
    assert.strictEqual(adaptiveCorruptRgb.additionalFramesExtracted, 0, '1.5 additionalFramesExtracted is 0 when validation fails');
    assert.strictEqual(adaptiveCorruptRgb.framesSampled, baseline.framesSampled, '1.5 framesSampled does NOT increment for unreadable frames');
    assert.strictEqual(adaptiveCorruptRgb.adaptiveExtractionStatus, 'FAILED', '1.5 Status is FAILED when all extractions fail readability');
    console.log('  ✅ PASS: 1.3 Corrupt RGB bytes (<192 bytes) rejected from sampled frames, status FAILED');

    // 1.6 Simulated partial extraction (PARTIAL)
    const adaptivePartial = await videoProcessor.analyzeVideoAdaptiveCandidate(multiCutVideo, metaMultiCut, 'standard', {
      windowSeconds: 0.5,
      maxAdditionalFrames: 10,
      simulatePartialExtractionCount: 2
    });
    await videoProcessor.cleanupFrames(adaptivePartial.tempFramesDir);

    assert(adaptivePartial.requestedFramesCount > 2, '1.6 Requested frames count > 2');
    assert.strictEqual(adaptivePartial.actualExtractedFramesCount, 2, '1.6 Exactly 2 frames extracted');
    assert.strictEqual(adaptivePartial.framesValidatedReadable, 2, '1.6 Exactly 2 frames validated readable');
    assert.strictEqual(adaptivePartial.actualAnalyzedFramesCount, 0, '1.6 actualAnalyzedFramesCount remains 0');
    assert.strictEqual(adaptivePartial.additionalFramesExtracted, 2, '1.6 additionalFramesExtracted is exactly 2');
    assert.strictEqual(adaptivePartial.framesSampled, baseline.framesSampled + 2, '1.6 framesSampled increments only by verified 2 frames');
    assert.strictEqual(adaptivePartial.adaptiveExtractionStatus, 'PARTIAL', '1.6 Adaptive extraction status is PARTIAL');
    console.log('  ✅ PASS: 1.4 Partial extraction accurately counts only extracted frames, status PARTIAL');

    // 1.6 Continuous video without cuts (SKIPPED_NO_CANDIDATES)
    const continuousVideo = path.resolve(fixtureDir, 'adaptive_continuous.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f', 'lavfi',
      '-i', 'testsrc=size=320x240:rate=10:duration=4',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      continuousVideo
    ]);
    generatedFiles.push(continuousVideo);
    const metaContinuous = await mediaInspector.inspect(continuousVideo, 'adaptive_continuous.mp4');

    const adaptiveNoCuts = await videoProcessor.analyzeVideoAdaptiveCandidate(continuousVideo, metaContinuous, 'standard');
    await videoProcessor.cleanupFrames(adaptiveNoCuts.tempFramesDir);

    assert.strictEqual(adaptiveNoCuts.requestedFramesCount, 0, '1.7 Zero candidate timestamps for continuous video');
    assert.strictEqual(adaptiveNoCuts.additionalFramesExtracted, 0, '1.7 Zero additional frames for continuous video');
    assert.strictEqual(adaptiveNoCuts.adaptiveExtractionStatus, 'SKIPPED_NO_CANDIDATES', '1.7 Status is SKIPPED_NO_CANDIDATES');
    console.log('  ✅ PASS: 1.5 Continuous video with 0 cuts reports SKIPPED_NO_CANDIDATES without redundant extraction');

    // 1.8 Non-video input (audio-only container)
    const audioOnlyMeta: MediaMetadata = {
      filename: 'audio_only.mp3',
      durationSeconds: 15,
      width: 0,
      height: 0,
      resolutionLabel: 'audio',
      fps: 0,
      hasAudio: true,
      audioCodec: 'mp3',
      isProxyUsed: false,
      originalSize: 10000
    };
    const adaptiveAudio = await videoProcessor.analyzeVideoAdaptiveCandidate(continuousVideo, audioOnlyMeta, 'standard');
    assert.strictEqual(adaptiveAudio.additionalFramesExtracted, 0, '1.8 Zero frames extracted for audio-only container');
    assert.strictEqual(adaptiveAudio.adaptiveExtractionStatus, 'SKIPPED_NO_CANDIDATES', '1.8 Status is SKIPPED_NO_CANDIDATES');
    console.log('  ✅ PASS: 1.6 Audio-only container safely handled with 0 frames added');

    // -------------------------------------------------------------------------
    // SECTION 2: CHANNEL INTELLIGENCE & TENANT ISOLATION REGRESSION
    // -------------------------------------------------------------------------
    console.log('\n[2. Channel Intelligence & Tenant Isolation Regression]');

    // Helper to register users
    const registerUser = async (tag: string) => {
      const email = `reg_${tag}_${Date.now()}@videorisk.com`;
      const res = await fetch(`${baseUrl}/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'password123' })
      });
      assert.strictEqual(res.status, 201);
      const data = await res.json();
      return { user: data.user, token: data.token };
    };

    const { user: u1, token: t1 } = await registerUser('tenant1');
    const { user: u2, token: t2 } = await registerUser('tenant2');

    // 2.1 Seed scans for User 1
    const s1Id = `scan_reg_u1_1_${Date.now()}`;
    const s2Id = `scan_reg_u1_2_${Date.now()}`;
    createdScanIds.push(s1Id, s2Id);

    const baseScan: Omit<ScanJob, 'id' | 'userId' | 'videoTitle' | 'videoDescription'> = {
      videoFilename: 'demo.mp4',
      videoPath: 'uploads/demo.mp4',
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Media inspection', 'Scene analysis', 'Risk report'],
      creditsUsed: 1,
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString()
    };

    await storage.scans.createScan({
      ...baseScan,
      id: s1Id,
      userId: u1.id,
      videoTitle: 'Episode 1: Tech Review',
      videoDescription: 'Standard description with channel links and social media information.'
    });
    await storage.scans.saveReport(s1Id, {
      scanId: s1Id,
      overallRisk: 'LOW_RISK',
      originalContributionRatio: null,
      topIssues: []
    } as any, { systemBypass: true } as any);

    await storage.scans.createScan({
      ...baseScan,
      id: s2Id,
      userId: u1.id,
      videoTitle: 'Episode 2: Tech Review',
      videoDescription: 'Standard description with channel links and social media information.'
    });
    await storage.scans.saveReport(s2Id, {
      scanId: s2Id,
      overallRisk: 'LOW_RISK',
      originalContributionRatio: null,
      topIssues: []
    } as any, { systemBypass: true } as any);

    // Seed scan for User 2 (different tenant)
    const s3Id = `scan_reg_u2_1_${Date.now()}`;
    createdScanIds.push(s3Id);
    await storage.scans.createScan({
      ...baseScan,
      id: s3Id,
      userId: u2.id,
      videoTitle: 'Unrelated Solo Video',
      videoDescription: 'Unique user 2 description.'
    });
    await storage.scans.saveReport(s3Id, {
      scanId: s3Id,
      overallRisk: 'LOW_RISK',
      originalContributionRatio: null,
      topIssues: []
    } as any, { systemBypass: true } as any);

    // Fetch patterns for User 1
    const resU1 = await fetch(`${baseUrl}/channel/patterns`, {
      headers: { Authorization: `Bearer ${t1}` }
    });
    assert.strictEqual(resU1.status, 200, '2.1 User 1 patterns endpoint succeeds');
    const dataU1 = await resU1.json();

    assert.strictEqual(dataU1.sampleSize, 2, '2.1 User 1 sample size strictly includes only User 1 completed scans');
    assert(dataU1.patterns.every((p: any) => !p.evidenceReferences.includes(s3Id)), '2.1 User 2 scans never appear in User 1 patterns');

    // Fetch patterns for User 2
    const resU2 = await fetch(`${baseUrl}/channel/patterns`, {
      headers: { Authorization: `Bearer ${t2}` }
    });
    const dataU2 = await resU2.json();
    assert.strictEqual(dataU2.sampleSize, 1, '2.1 User 2 sample size reflects only User 2 scan');
    assert.strictEqual(dataU2.patterns.length, 0, '2.1 User 2 with sampleSize < 2 returns empty patterns');
    console.log('  ✅ PASS: 2.1 Strict tenant isolation between User 1 and User 2 verified');

    // 2.2 Verify Series Title Template is info severity and not flagged as a violation
    const seriesPattern = dataU1.patterns.find((p: any) => p.patternType === 'series_title_template');
    assert(seriesPattern, '2.2 Series title template detected for Episode 1 / Episode 2');
    assert.strictEqual(seriesPattern.severity, 'info', '2.2 Series title pattern is info severity, NOT a violation');
    assert(seriesPattern.explanation.includes('standard episodic series format'), '2.2 Explanation notes standard episodic series format');
    console.log('  ✅ PASS: 2.2 Series title formatting treated as informational without policy violation');

    // 2.3 Verify Repeated Description is info severity
    const descPattern = dataU1.patterns.find((p: any) => p.patternType === 'repeated_description');
    assert(descPattern, '2.3 Repeated description pattern detected');
    assert.strictEqual(descPattern.severity, 'info', '2.3 Repeated description pattern is info severity');
    console.log('  ✅ PASS: 2.3 Repeated description detected as informational observation');

    // 2.4 Verify Coverage Matrix reports NOT_AVAILABLE and INSUFFICIENT_EVIDENCE
    assert.strictEqual(dataU1.coverage.introOutro, 'NOT_AVAILABLE', '2.4 introOutro is NOT_AVAILABLE');
    assert.strictEqual(dataU1.coverage.crossVideoFootage, 'NOT_AVAILABLE', '2.4 crossVideoFootage is NOT_AVAILABLE');
    assert.strictEqual(dataU1.coverage.audioPatterns, 'NOT_AVAILABLE', '2.4 audioPatterns is NOT_AVAILABLE');
    assert.strictEqual(dataU1.coverage.originalContribution, 'INSUFFICIENT_EVIDENCE', '2.4 originalContribution is INSUFFICIENT_EVIDENCE');
    assert(dataU1.mandatoryCoverageStatement.includes('Channel insights are based only on videos uploaded'), '2.4 Mandatory statement present');
    console.log('  ✅ PASS: 2.4 Coverage matrix accurately declares non-persisted capabilities and mandatory disclaimer');

    // -------------------------------------------------------------------------
    // SECTION 3: REPORT GENERATOR & RE-SCAN INTEGRITY
    // -------------------------------------------------------------------------
    console.log('\n[3. Report Generator & Re-Scan Evidence Integrity]');

    const dummyMeta: MediaMetadata = {
      filename: 'sample.mp4',
      durationSeconds: 30,
      width: 1920,
      height: 1080,
      resolutionLabel: '1080p',
      fps: 30,
      hasAudio: true,
      videoCodec: 'h264',
      audioCodec: 'aac',
      isProxyUsed: false,
      originalSize: 5000000,
      sha256: 'a'.repeat(64)
    };

    const baseReport: RiskReport = {
      scanId: 'scan_orig_base',
      overallRisk: 'NEEDS_REVIEW',
      originalContributionRatio: null,
      topIssues: [
        {
          id: 'issue_orig_rep',
          domain: 'video_audio',
          type: 'repeated_visual_footage',
          what: '🟡 Repeated Visual Footage (95% match)',
          where: '00:10–00:18',
          why: 'Visual frames repeat earlier section.',
          fix: 'Trim redundant footage.',
          evidence: 'video:frame_repeat',
          context: 'Repetitive content review',
          recommendedAction: 'Trim or vary repeated visual segments.',
          limitations: 'Detects within-video repetition.',
          confidence: 'HIGH',
          severity: 'warning',
          policyArea: 'REUSED CONTENT',
          category: 'reused_content',
          timestampSeconds: 10
        },
        {
          id: 'issue_orig_sil',
          domain: 'video_audio',
          type: 'extended_silence',
          what: '🟡 Extended Silence / Unedited Gap',
          where: '00:20–00:27',
          why: 'Audio drops below -30dB.',
          fix: 'Check pacing.',
          evidence: 'audio:silencedetect:gap',
          context: 'Dead air review',
          recommendedAction: 'Check audio track pacing.',
          limitations: 'Measures decibel energy.',
          confidence: 'HIGH',
          severity: 'warning',
          policyArea: 'ORIGINAL CONTRIBUTION',
          category: 'original_contribution',
          timestampSeconds: 20
        }
      ],
      domainReports: {
        video_audio: {
          domain: 'video_audio',
          domainLabel: 'Video & Audio',
          status: 'REVIEW_RECOMMENDED',
          summary: 'Issues detected',
          findingsCount: 2,
          confidence: 'HIGH',
          limitations: 'Local media inspection.'
        },
        title: { domain: 'title', domainLabel: 'Title', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Lexicon check.' },
        description_tags: { domain: 'description_tags', domainLabel: 'Desc', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Text check.' },
        thumbnail: { domain: 'thumbnail', domainLabel: 'Thumb', status: 'NOT_PROVIDED', summary: 'None', findingsCount: 0, confidence: 'UNKNOWN', limitations: 'Format check.' },
        channel_context: { domain: 'channel_context', domainLabel: 'Profile', status: 'NOT_PROVIDED', summary: 'None', findingsCount: 0, confidence: 'UNKNOWN', limitations: 'Self-reported.' }
      },
      detectors: {
        video_repeated_footage: {
          detectorName: 'video_repeated_footage',
          domain: 'video_audio',
          status: 'SIGNAL_DETECTED',
          findingsCount: 1,
          confidence: 'HIGH',
          executionTimeMs: 120,
          evidenceSummary: 'Repeated visual footage detected'
        },
        audio_silence_volume: {
          detectorName: 'audio_silence_volume',
          domain: 'video_audio',
          status: 'SIGNAL_DETECTED',
          findingsCount: 1,
          confidence: 'HIGH',
          executionTimeMs: 80,
          evidenceSummary: 'Extended silence detected'
        }
      }
    } as any;

    // 3.1 Still Present: matching issue persists when present in revised scan
    const revReportPersisting: RiskReport = {
      ...baseReport,
      scanId: 'scan_rev_persist',
      topIssues: [
        {
          ...baseReport.topIssues[0],
          id: 'issue_rev_newid_same_issue' // ID changed, but same issue!
        }
      ]
    };

    const compPersist = policyIntelligenceEngine.generateComparison(baseReport, revReportPersisting, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });

    assert(compPersist.remainingIssues.length === 1, '3.1 Issue with changed ID but identical type/location correctly matched as remaining');
    assert(compPersist.remainingIssues[0].includes('Repeated Visual Footage'), '3.1 Persisting issue identified');
    console.log('  ✅ PASS: 3.1 Still Present: Finding ID change matches original issue without false New Issue');

    // 3.2 Genuine New Issue
    const revReportWithNew: RiskReport = {
      ...baseReport,
      scanId: 'scan_rev_new',
      topIssues: [
        ...baseReport.topIssues,
        {
          id: 'issue_brand_new',
          domain: 'title',
          type: 'sensitive_title_term',
          what: '🟡 Title Phrase Scrutiny: "Cure"',
          where: 'Title',
          why: 'Sensational claim term',
          fix: 'Revise title',
          evidence: 'nlp:lexicon',
          context: 'Misleading metadata',
          recommendedAction: 'Revise title',
          limitations: 'Lexicon match',
          confidence: 'HIGH',
          severity: 'warning',
          policyArea: 'METADATA COHERENCE',
          category: 'metadata_coherence',
          timestampSeconds: 0
        }
      ]
    };

    const compNew = policyIntelligenceEngine.generateComparison(baseReport, revReportWithNew);
    assert(compNew.newIssues!.length === 1, '3.2 Brand new issue recognized as new issue');
    assert(compNew.newIssues![0].includes('Title Phrase Scrutiny'), '3.2 New issue matches added finding');
    console.log('  ✅ PASS: 3.2 Genuine New Issue identified and separated from existing issues');

    // 3.3 Detector Unassessed / Incomplete -> NOT VERIFIED (Never falsely Resolved)
    const revReportUnassessed: RiskReport = {
      ...baseReport,
      scanId: 'scan_rev_unassessed',
      topIssues: [], // Report has 0 issues, BUT domain is NOT_ASSESSED!
      domainReports: {
        ...baseReport.domainReports,
        video_audio: {
          domain: 'video_audio',
          domainLabel: 'Video & Audio',
          status: 'NOT_ASSESSED',
          summary: 'Detector not evaluated',
          findingsCount: 0,
          confidence: 'LOW',
          limitations: 'Not evaluated.'
        }
      }
    };

    const compUnassessed = policyIntelligenceEngine.generateComparison(baseReport, revReportUnassessed);
    assert.strictEqual(compUnassessed.resolvedIssues.length, 0, '3.3 Zero issues resolved when detector was NOT_ASSESSED');
    assert(compUnassessed.notVerifiedIssues!.length >= 2, '3.3 Prior issues marked NOT VERIFIED');
    assert(compUnassessed.notVerifiedIssues![0].includes('NOT VERIFIED'), '3.3 NOT VERIFIED reason noted');
    console.log('  ✅ PASS: 3.3 Missing findings on unassessed detector marked NOT VERIFIED (never Resolved)');

    // 3.4 Revised Scan Failed -> NOT VERIFIED
    const compFailed = policyIntelligenceEngine.generateComparison(baseReport, { ...baseReport, topIssues: [] }, {
      isRevisedFailed: true
    });
    assert.strictEqual(compFailed.resolvedIssues.length, 0, '3.4 Failed revised scan cannot resolve any issues');
    assert(compFailed.notVerifiedIssues!.length >= 2, '3.4 All baseline issues marked NOT VERIFIED on failed scan');
    console.log('  ✅ PASS: 3.4 Failed revised scan marks all issues NOT VERIFIED');

    // 3.5 Incomparable media: truncated revised duration shorter than baseline issue timestamp
    const compTruncated = policyIntelligenceEngine.generateComparison(baseReport, {
      ...baseReport,
      topIssues: [],
      domainReports: {
        ...baseReport.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean.' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: {
        status: 'COMPLETED',
        metadata: {
          ...dummyMeta,
          durationSeconds: 15, // Shorter than second baseline issue at 20s!
          sha256: 'b'.repeat(64)
        }
      }
    });

    const silenceNotVerified = compTruncated.notVerifiedIssues!.find(i => i.includes('Extended Silence'));
    assert(Boolean(silenceNotVerified), '3.5 Issue at 20s marked NOT VERIFIED when revised video is only 15s');
    assert(silenceNotVerified?.includes('shorter than baseline issue timestamp'), '3.5 Clear reason explaining duration truncation');
    console.log('  ✅ PASS: 3.5 Truncated revised duration prevents false resolution of later issue');

    // 3.6 Revised video has no audio stream when verifying audio issue
    const compNoAudio = policyIntelligenceEngine.generateComparison(baseReport, {
      ...baseReport,
      topIssues: [],
      domainReports: {
        ...baseReport.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean.' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: {
        status: 'COMPLETED',
        metadata: {
          ...dummyMeta,
          hasAudio: false,
          audioCodec: undefined,
          sha256: 'c'.repeat(64)
        }
      }
    });

    const audioUnverified = compNoAudio.notVerifiedIssues!.find(i => i.includes('Extended Silence'));
    assert(Boolean(audioUnverified), '3.6 Audio issue cannot be verified as resolved without audio stream');
    assert(audioUnverified?.includes('contains no audio track'), '3.6 Clear reason noting missing audio track');
    console.log('  ✅ PASS: 3.6 Missing audio track in revised scan marks audio issues NOT VERIFIED');

    // 3.7 Byte-for-byte identical media (matching SHA-256) cannot resolve media issues
    const compIdenticalSha = policyIntelligenceEngine.generateComparison(baseReport, {
      ...baseReport,
      topIssues: [], // Falsely cleared issues
      domainReports: {
        ...baseReport.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean.' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'f'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'f'.repeat(64) } } // EXACT SAME SHA!
    });

    assert.strictEqual(compIdenticalSha.resolvedIssues.length, 0, '3.7 Media issues cannot be resolved on identical SHA-256 file');
    assert(compIdenticalSha.notVerifiedIssues!.length >= 2, '3.7 Both media issues marked NOT VERIFIED on identical file');
    assert(compIdenticalSha.notVerifiedIssues![0].includes('matching SHA-256'), '3.7 Reason mentions identical SHA-256');
    console.log('  ✅ PASS: 3.7 Byte-for-byte identical media (matching SHA-256) forbids claiming media resolution');

    // 3.8 Verifiable Resolution: Different media file, active detector, clean result
    const compVerifiable = policyIntelligenceEngine.generateComparison(baseReport, {
      ...baseReport,
      topIssues: [], // Clean revision
      domainReports: {
        ...baseReport.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean audio/video verified', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean.' }
      },
      detectors: {
        video_repeated_footage: {
          detectorName: 'video_repeated_footage',
          domain: 'video_audio',
          status: 'NO_SIGNAL_DETECTED',
          findingsCount: 0,
          confidence: 'HIGH',
          executionTimeMs: 110,
          evidenceSummary: 'No repeated footage detected'
        },
        audio_silence_volume: {
          detectorName: 'audio_silence_volume',
          domain: 'video_audio',
          status: 'NO_SIGNAL_DETECTED',
          findingsCount: 0,
          confidence: 'HIGH',
          executionTimeMs: 75,
          evidenceSummary: 'No silence detected'
        }
      } as any
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, durationSeconds: 30, sha256: 'e'.repeat(64) } }
    });

    assert.strictEqual(compVerifiable.resolvedIssues.length, 2, '3.8 Both issues verifiably resolved with genuine evidence');
    assert.strictEqual(compVerifiable.remainingIssues.length, 0, '3.8 Zero remaining issues');
    assert.strictEqual(compVerifiable.notVerifiedIssues?.length || 0, 0, '3.8 Zero unverified issues');
    assert(compVerifiable.comparisonSummary.includes('Re-scan verified. Resolved 2 prior risk signal(s) with evidence'), '3.8 Verified summary generated');
    console.log('  ✅ PASS: 3.8 Verifiable Resolution confirmed with evidence and updated media version');

    // 3.9 Missing and Invalid SHA-256 Hash Handling (Never falsely claims DIFFERENT or IDENTICAL)
    const compMissingSha = policyIntelligenceEngine.generateComparison(baseReport, {
      ...baseReport,
      topIssues: [],
      domainReports: {
        ...baseReport.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean.' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: undefined } }, // Missing hash!
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'e'.repeat(64) } }
    });
    assert.strictEqual(compMissingSha.mediaIdentity?.comparisonStatus, 'UNVERIFIED', '3.9 Missing hash marked UNVERIFIED');
    assert.strictEqual(compMissingSha.mediaIdentity?.isIdenticalMedia, false, '3.9 Missing hash is not identical');

    const compInvalidSha = policyIntelligenceEngine.generateComparison(baseReport, {
      ...baseReport,
      topIssues: [],
      domainReports: {
        ...baseReport.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean.' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'short_invalid_hash' } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'not_a_valid_sha256' } }
    });
    assert.strictEqual(compInvalidSha.mediaIdentity?.comparisonStatus, 'UNVERIFIED', '3.9 Invalid format hash marked UNVERIFIED');
    console.log('  ✅ PASS: 3.9 Missing and invalid SHA-256 hashes safely declared UNVERIFIED without false claims');

    // 3.10 Timestamp = 0 and Near-Boundary Duration Verification
    const reportWithZeroAndBoundary: RiskReport = {
      ...baseReport,
      topIssues: [
        {
          id: 'issue_intro_zero',
          domain: 'video_audio',
          type: 'repeated_visual_footage',
          what: '🟡 Intro Repetition',
          where: '00:00–00:08',
          why: 'Repeats intro.',
          fix: 'Vary opening.',
          evidence: 'video:frame_repeat',
          context: 'Intro review',
          recommendedAction: 'Trim intro.',
          limitations: 'Local check.',
          confidence: 'HIGH',
          severity: 'warning',
          policyArea: 'REUSED CONTENT',
          category: 'reused_content',
          timestampSeconds: 0 // Timestamp is 0, but span extends to 8s
        },
        {
          id: 'issue_outro_boundary',
          domain: 'video_audio',
          type: 'extended_silence',
          what: '🟡 Outro Dead Air',
          where: '00:27–00:30',
          why: 'Silence at end of 30s video.',
          fix: 'Trim outro.',
          evidence: 'audio:silencedetect:gap',
          context: 'Outro review',
          recommendedAction: 'Trim outro.',
          limitations: 'Decibel check.',
          confidence: 'HIGH',
          severity: 'warning',
          policyArea: 'ORIGINAL CONTRIBUTION',
          category: 'original_contribution',
          timestampSeconds: 27 // Timestamp near duration boundary
        }
      ]
    };

    // Revised video is only 5s: shorter than intro span (8s)
    const compIntroTruncated = policyIntelligenceEngine.generateComparison(reportWithZeroAndBoundary, {
      ...reportWithZeroAndBoundary,
      topIssues: [],
      domainReports: {
        ...reportWithZeroAndBoundary.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean.' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, durationSeconds: 5, sha256: 'b'.repeat(64) } }
    });
    const introNotVerified = compIntroTruncated.notVerifiedIssues!.find(i => i.includes('Intro Repetition'));
    assert(Boolean(introNotVerified), '3.10 Finding with timestamp=0 spanning to 8s rejected when revised video is 5s');
    assert(introNotVerified?.includes('shorter than baseline issue timestamp'), '3.10 Reason notes duration truncation for timestamp=0 range');

    // Revised video has 0 duration
    const compZeroDuration = policyIntelligenceEngine.generateComparison(reportWithZeroAndBoundary, {
      ...reportWithZeroAndBoundary,
      topIssues: [],
      domainReports: {
        ...reportWithZeroAndBoundary.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean.' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, durationSeconds: 0, sha256: 'b'.repeat(64) } }
    });
    assert(compZeroDuration.notVerifiedIssues!.every(i => i.includes('zero or invalid duration')), '3.10 Zero duration rejected with clear reason');
    console.log('  ✅ PASS: 3.10 Timestamp=0 ranges, near-boundary timestamps, and zero duration strictly verified');

    // 3.11 Audio Finding Formats & Visual Stream Verification
    const reportDiverseFindings: RiskReport = {
      ...baseReport,
      topIssues: [
        {
          id: 'issue_audio_pcm',
          domain: 'video_audio',
          type: 'repeated_audio_segment',
          what: 'ℹ️ Repeated Acoustic Pattern',
          where: '00:05–00:12',
          why: 'Acoustic energy repeats.',
          fix: 'Vary audio.',
          evidence: 'Direct measured observation via audio_processor:pcm_energy_zcr', // Doesn't start with 'audio:'
          context: 'Acoustic review',
          recommendedAction: 'Check licensing.',
          limitations: 'Local check.',
          confidence: 'HIGH',
          severity: 'warning',
          policyArea: 'REUSED CONTENT',
          category: 'reused_content',
          timestampSeconds: 5
        },
        {
          id: 'issue_audio_category',
          domain: 'video_audio',
          what: '🟡 Audio Clarity Anomaly',
          where: '00:10',
          why: 'Unusual audio mix.',
          fix: 'Adjust mix.',
          evidence: 'dsp_filter:bandpass', // No 'audio' in evidence string
          context: 'Mix review',
          recommendedAction: 'Adjust mix.',
          limitations: 'Frequency filter.',
          confidence: 'HIGH',
          severity: 'warning',
          policyArea: 'AUDIO QUALITY',
          category: 'audio_clarity' as any, // Testing fallback category handling
          timestampSeconds: 10
        },
        {
          id: 'issue_visual_slideshow',
          domain: 'video_audio',
          type: 'slideshow_pattern_detected',
          what: '🟡 Slideshow Presentation Pattern Detected',
          where: '00:00–00:30',
          why: 'Static stills.',
          fix: 'Add motion.',
          evidence: 'video_processor:intra_scene_invariance_heuristic',
          context: 'Slideshow review',
          recommendedAction: 'Add commentary.',
          limitations: 'Pacing check.',
          confidence: 'HIGH',
          severity: 'warning',
          policyArea: 'INAUTHENTIC PATTERN',
          category: 'inauthentic_pattern',
          timestampSeconds: 0
        }
      ]
    };

    // When revised media has no audio, both audio findings must be NOT VERIFIED
    const compAudioDiverse = policyIntelligenceEngine.generateComparison(reportDiverseFindings, {
      ...reportDiverseFindings,
      topIssues: [],
      domainReports: {
        ...reportDiverseFindings.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean.' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, hasAudio: false, audioCodec: undefined, sha256: 'b'.repeat(64) } }
    });
    const pcmNotVerified = compAudioDiverse.notVerifiedIssues!.find(i => i.includes('Repeated Acoustic Pattern'));
    const catNotVerified = compAudioDiverse.notVerifiedIssues!.find(i => i.includes('Audio Clarity Anomaly'));
    assert(Boolean(pcmNotVerified), '3.11 PCM audio repetition marked NOT VERIFIED without audio stream');
    assert(Boolean(catNotVerified), '3.11 audio_clarity category marked NOT VERIFIED without audio stream');

    // When revised media has no video codec, visual finding must be NOT VERIFIED
    const compVisualNoStream = policyIntelligenceEngine.generateComparison(reportDiverseFindings, {
      ...reportDiverseFindings,
      topIssues: [],
      domainReports: {
        ...reportDiverseFindings.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean.' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, videoCodec: undefined, width: 0, sha256: 'b'.repeat(64) } }
    });
    const slideNotVerified = compVisualNoStream.notVerifiedIssues!.find(i => i.includes('Slideshow Presentation'));
    assert(Boolean(slideNotVerified), '3.11 Visual issue marked NOT VERIFIED when video stream is absent');
    assert(slideNotVerified?.includes('contains no video stream'), '3.11 Reason mentions no video stream');
    console.log('  ✅ PASS: 3.11 Audio finding patterns and visual stream prerequisites comprehensively verified');

    // 3.12 Non-Completed and In-Progress Scan State Verification
    const compProcessing = policyIntelligenceEngine.generateComparison(baseReport, {
      ...baseReport,
      topIssues: []
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'PROCESSING', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } } // In progress!
    });
    assert.strictEqual(compProcessing.resolvedIssues.length, 0, '3.12 In-progress revised scan cannot resolve issues');
    assert(compProcessing.notVerifiedIssues!.every(i => i.includes('not completed')), '3.12 Mentions not completed');

    const compZeroSize = policyIntelligenceEngine.generateComparison(baseReport, {
      ...baseReport,
      topIssues: []
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, originalSize: 0, sha256: 'b'.repeat(64) } } // 0 bytes file
    });
    assert.strictEqual(compZeroSize.resolvedIssues.length, 0, '3.12 Empty (0 byte) file cannot resolve issues');
    assert(compZeroSize.notVerifiedIssues!.every(i => i.includes('empty (0 bytes)')), '3.12 Mentions empty (0 bytes)');
    console.log('  ✅ PASS: 3.12 Incomplete scan states and empty media fail-closed to NOT VERIFIED');

    // =========================================================================
    // [4. Phase 5: 20 Detector-Level Verification & Re-Scan Classification Tests]
    // =========================================================================
    console.log('\n[4. Phase 5: 20 Detector-Level Verification & Re-Scan Classification Tests]');

    // Case 1: Visual type with audio in evidence text (classifies as Visual, not Audio)
    const issueCase1: TopIssue = {
      id: 'issue_case1',
      domain: 'video_audio',
      type: 'repeated_visual_footage',
      what: 'Visual Repetition with audio keyword in evidence',
      where: '00:00–00:10',
      why: 'Repeated frame sequence',
      fix: 'Trim redundant video frames',
      evidence: 'video_processor:frame_repeat with background audio track',
      confidence: 'HIGH',
      severity: 'warning',
      policyArea: 'REUSED CONTENT'
    } as any;
    assert.strictEqual(policyIntelligenceEngine.classifyMediaFindingDomain(issueCase1), 'visual', 'Case 1: Visual finding with audio text in evidence classifies as visual');
    assert.strictEqual(policyIntelligenceEngine.isVisualFinding(issueCase1), true, 'Case 1: isVisualFinding is true');
    assert.strictEqual(policyIntelligenceEngine.isAudioFinding(issueCase1), false, 'Case 1: isAudioFinding is false');

    // Case 2: Audio type with no audio keyword in evidence text (classifies as Audio)
    const issueCase2: TopIssue = {
      id: 'issue_case2',
      domain: 'video_audio',
      type: 'extended_silence',
      what: 'Dead Air',
      where: '00:05–00:15',
      why: 'Decibel level drop',
      fix: 'Check pacing',
      evidence: 'dsp_filter:decibel_drop_below_threshold', // no 'audio' keyword
      confidence: 'HIGH',
      severity: 'warning',
      policyArea: 'ORIGINAL CONTRIBUTION'
    } as any;
    assert.strictEqual(policyIntelligenceEngine.classifyMediaFindingDomain(issueCase2), 'audio', 'Case 2: Audio type with no audio keyword in evidence classifies as audio');
    assert.strictEqual(policyIntelligenceEngine.isAudioFinding(issueCase2), true, 'Case 2: isAudioFinding is true');
    assert.strictEqual(policyIntelligenceEngine.isVisualFinding(issueCase2), false, 'Case 2: isVisualFinding is false');

    // Case 3: Visual type with audio keywords mixed in provenance (Visual precedence preserved)
    const issueCase3: TopIssue = {
      id: 'issue_case3',
      domain: 'video_audio',
      type: 'slideshow_pattern_detected',
      what: 'Slideshow presentation',
      where: '00:00–00:20',
      why: 'Static stills',
      fix: 'Add motion',
      evidence: 'video_processor:intra_scene; audio_crossfeed:true',
      confidence: 'HIGH',
      severity: 'warning',
      policyArea: 'INAUTHENTIC PATTERN'
    } as any;
    assert.strictEqual(policyIntelligenceEngine.classifyMediaFindingDomain(issueCase3), 'visual', 'Case 3: Visual type with mixed provenance preserves visual precedence');
    assert.strictEqual(policyIntelligenceEngine.isVisualFinding(issueCase3), true, 'Case 3: isVisualFinding is true');
    assert.strictEqual(policyIntelligenceEngine.isAudioFinding(issueCase3), false, 'Case 3: isAudioFinding is false');

    // Case 4: Unknown Finding type with ambiguous evidence (NOT VERIFIED, cannot map to detector)
    const issueCase4: TopIssue = {
      id: 'issue_case4',
      domain: 'video_audio',
      type: 'unrecognized_custom_anomaly' as any,
      what: 'Unknown Custom Anomaly',
      where: '00:01–00:05',
      why: 'Ambiguous heuristic',
      fix: 'Review media',
      evidence: 'ambiguous_raw_signal',
      confidence: 'LOW',
      severity: 'warning',
      policyArea: 'UNKNOWN'
    } as any;
    assert.strictEqual(policyIntelligenceEngine.classifyMediaFindingDomain(issueCase4), 'unknown', 'Case 4: Ambiguous issue domain classification is unknown');
    assert.strictEqual(policyIntelligenceEngine.getResponsibleDetectorKey(issueCase4), null, 'Case 4: Responsible detector cannot be safely determined (returns null)');
    const reportCase4: RiskReport = {
      ...baseReport,
      topIssues: [issueCase4]
    };
    const compCase4 = policyIntelligenceEngine.generateComparison(reportCase4, {
      ...reportCase4,
      topIssues: [],
      domainReports: {
        ...reportCase4.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      },
      detectors: {
        video_repeated_footage: { detectorName: 'video_repeated_footage', domain: 'video_audio', status: 'NO_SIGNAL_DETECTED', findingsCount: 0, confidence: 'HIGH', executionTimeMs: 10, evidenceSummary: 'Clean' }
      } as any
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(compCase4.resolvedIssues.length, 0, 'Case 4: Unknown issue cannot be resolved without identifiable detector');
    assert(compCase4.notVerifiedIssues!.some(i => i.includes('unable to safely determine responsible detector')), 'Case 4: NOT VERIFIED due to undetermined responsible detector');

    // Case 5: Category conflicting with finding type (finding type precedence preserved)
    const issueCase5: TopIssue = {
      id: 'issue_case5',
      domain: 'video_audio',
      type: 'repeated_visual_footage',
      what: 'Visual Footprint Anomaly',
      where: '00:00–00:10',
      why: 'Frame hash repetition',
      fix: 'Trim redundant video',
      evidence: 'video_processor:frame_repeat',
      confidence: 'HIGH',
      severity: 'warning',
      policyArea: 'ORIGINAL CONTRIBUTION',
      category: 'audio_clarity' as any // Conflicting category!
    } as any;
    assert.strictEqual(policyIntelligenceEngine.classifyMediaFindingDomain(issueCase5), 'visual', 'Case 5: Finding type overrides conflicting category');
    assert.strictEqual(policyIntelligenceEngine.getResponsibleDetectorKey(issueCase5), 'video_repeated_footage', 'Case 5: Maps to video_repeated_footage despite conflicting category');

    // Case 6: Domain clean (NO_MAJOR_RISK_SIGNALS_DETECTED), but responsible detector is NOT_ASSESSED -> NOT VERIFIED
    const reportCase6: RiskReport = {
      ...baseReport,
      topIssues: [issueCase1]
    };
    const compCase6 = policyIntelligenceEngine.generateComparison(reportCase6, {
      ...reportCase6,
      topIssues: [],
      domainReports: {
        ...reportCase6.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      },
      detectors: {
        video_repeated_footage: { detectorName: 'video_repeated_footage', domain: 'video_audio', status: 'NOT_ASSESSED', findingsCount: 0, confidence: 'UNKNOWN', executionTimeMs: 0, evidenceSummary: 'Not run' }
      } as any
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(compCase6.resolvedIssues.length, 0, 'Case 6: NOT_ASSESSED detector cannot resolve issue');
    assert(compCase6.notVerifiedIssues!.some(i => i.includes('NOT_ASSESSED')), 'Case 6: Mentions NOT_ASSESSED');

    // Case 7: Domain clean, but responsible detector is ANALYSIS_UNAVAILABLE -> NOT VERIFIED
    const compCase7 = policyIntelligenceEngine.generateComparison(reportCase6, {
      ...reportCase6,
      topIssues: [],
      domainReports: {
        ...reportCase6.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      },
      detectors: {
        video_repeated_footage: { detectorName: 'video_repeated_footage', domain: 'video_audio', status: 'ANALYSIS_UNAVAILABLE', findingsCount: 0, confidence: 'LOW', executionTimeMs: 5, evidenceSummary: 'Unavailable' }
      } as any
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(compCase7.resolvedIssues.length, 0, 'Case 7: ANALYSIS_UNAVAILABLE detector cannot resolve issue');
    assert(compCase7.notVerifiedIssues!.some(i => i.includes('ANALYSIS_UNAVAILABLE')), 'Case 7: Mentions ANALYSIS_UNAVAILABLE');

    // Case 8: Domain clean, but responsible detector is ERROR -> NOT VERIFIED
    const compCase8 = policyIntelligenceEngine.generateComparison(reportCase6, {
      ...reportCase6,
      topIssues: [],
      domainReports: {
        ...reportCase6.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      },
      detectors: {
        video_repeated_footage: { detectorName: 'video_repeated_footage', domain: 'video_audio', status: 'ERROR', findingsCount: 0, confidence: 'LOW', executionTimeMs: 12, evidenceSummary: 'Fatal error in detector' }
      } as any
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(compCase8.resolvedIssues.length, 0, 'Case 8: ERROR detector cannot resolve issue');
    assert(compCase8.notVerifiedIssues!.some(i => i.includes('ERROR')), 'Case 8: Mentions ERROR');

    // Case 9: Domain clean, but responsible detector report is missing -> NOT VERIFIED
    const compCase9 = policyIntelligenceEngine.generateComparison(reportCase6, {
      ...reportCase6,
      topIssues: [],
      domainReports: {
        ...reportCase6.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      },
      detectors: {
        // video_repeated_footage is omitted/missing!
        audio_silence_volume: { detectorName: 'audio_silence_volume', domain: 'video_audio', status: 'NO_SIGNAL_DETECTED', findingsCount: 0, confidence: 'HIGH', executionTimeMs: 10, evidenceSummary: 'Clean' }
      } as any
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(compCase9.resolvedIssues.length, 0, 'Case 9: Missing responsible detector record cannot resolve issue');
    assert(compCase9.notVerifiedIssues!.some(i => i.includes('is missing from revised scan')), 'Case 9: Mentions missing detector execution record');

    // Case 10: Responsible detector completed successfully (status: NO_SIGNAL_DETECTED) -> Resolved
    const compCase10 = policyIntelligenceEngine.generateComparison(reportCase6, {
      ...reportCase6,
      topIssues: [],
      domainReports: {
        ...reportCase6.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      },
      detectors: {
        video_repeated_footage: { detectorName: 'video_repeated_footage', domain: 'video_audio', status: 'NO_SIGNAL_DETECTED', findingsCount: 0, confidence: 'HIGH', executionTimeMs: 85, evidenceSummary: 'Clean' }
      } as any
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(compCase10.resolvedIssues.length, 1, 'Case 10: Successful detector resolves finding');
    assert.strictEqual(compCase10.notVerifiedIssues?.length || 0, 0, 'Case 10: Zero unverified issues');

    // Case 11: Unrelated detector is NOT_ASSESSED, but responsible detector completed successfully -> Resolved
    const compCase11 = policyIntelligenceEngine.generateComparison(reportCase6, {
      ...reportCase6,
      topIssues: [],
      domainReports: {
        ...reportCase6.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      },
      detectors: {
        video_repeated_footage: { detectorName: 'video_repeated_footage', domain: 'video_audio', status: 'NO_SIGNAL_DETECTED', findingsCount: 0, confidence: 'HIGH', executionTimeMs: 85, evidenceSummary: 'Clean' },
        audio_silence_volume: { detectorName: 'audio_silence_volume', domain: 'video_audio', status: 'NOT_ASSESSED', findingsCount: 0, confidence: 'UNKNOWN', executionTimeMs: 0, evidenceSummary: 'Not run' }
      } as any
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(compCase11.resolvedIssues.length, 1, 'Case 11: Responsible detector success resolves issue even if unrelated detector is NOT_ASSESSED');

    // Case 12: Responsible detector has INSUFFICIENT_EVIDENCE -> NOT VERIFIED
    const compCase12 = policyIntelligenceEngine.generateComparison(reportCase6, {
      ...reportCase6,
      topIssues: [],
      domainReports: {
        ...reportCase6.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      },
      detectors: {
        video_repeated_footage: { detectorName: 'video_repeated_footage', domain: 'video_audio', status: 'INSUFFICIENT_EVIDENCE', findingsCount: 0, confidence: 'LOW', executionTimeMs: 30, evidenceSummary: 'Insufficient frames' }
      } as any
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(compCase12.resolvedIssues.length, 0, 'Case 12: INSUFFICIENT_EVIDENCE detector cannot resolve issue');
    assert(compCase12.notVerifiedIssues!.some(i => i.includes('INSUFFICIENT_EVIDENCE')), 'Case 12: Mentions INSUFFICIENT_EVIDENCE');

    // Case 13: Revised scan record missing (options.revisedScanRecord omitted) -> NOT VERIFIED
    const compCase13 = policyIntelligenceEngine.generateComparison(reportCase6, {
      ...reportCase6,
      topIssues: [],
      domainReports: {
        ...reportCase6.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } }
      // revisedScanRecord intentionally missing!
    });
    assert.strictEqual(compCase13.resolvedIssues.length, 0, 'Case 13: Missing revisedScanRecord cannot resolve issue');
    assert(compCase13.notVerifiedIssues!.some(i => i.includes('revised scan record unavailable')), 'Case 13: Mentions revised scan record unavailable');

    // Case 14: Revised media metadata missing (options.revisedScanRecord.metadata undefined) -> NOT VERIFIED
    const compCase14 = policyIntelligenceEngine.generateComparison(reportCase6, {
      ...reportCase6,
      topIssues: [],
      domainReports: {
        ...reportCase6.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: undefined } as any // metadata undefined!
    });
    assert.strictEqual(compCase14.resolvedIssues.length, 0, 'Case 14: Missing revised media metadata cannot resolve issue');
    assert(compCase14.notVerifiedIssues!.some(i => i.includes('revised media metadata unavailable')), 'Case 14: Mentions revised media metadata unavailable');

    // Case 15: Revised scan SHA-256 missing -> comparisonStatus: UNVERIFIED
    const compCase15 = policyIntelligenceEngine.generateComparison(reportCase6, {
      ...reportCase6,
      topIssues: [],
      domainReports: {
        ...reportCase6.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: undefined } } // SHA-256 missing!
    });
    assert.strictEqual(compCase15.mediaIdentity?.comparisonStatus, 'UNVERIFIED', 'Case 15: Missing SHA-256 sets comparisonStatus to UNVERIFIED');
    assert.strictEqual(compCase15.mediaIdentity?.isIdenticalMedia, false, 'Case 15: isIdenticalMedia is false');

    // Case 16: Revised scan SHA-256 invalid format (non-64-hex) -> comparisonStatus: UNVERIFIED
    const compCase16 = policyIntelligenceEngine.generateComparison(reportCase6, {
      ...reportCase6,
      topIssues: [],
      domainReports: {
        ...reportCase6.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'not-a-valid-sha256-string' } } // Invalid SHA!
    });
    assert.strictEqual(compCase16.mediaIdentity?.comparisonStatus, 'UNVERIFIED', 'Case 16: Invalid format SHA-256 sets comparisonStatus to UNVERIFIED');

    // Case 17: Identical SHA-256 between original and revised -> NOT VERIFIED
    const compCase17 = policyIntelligenceEngine.generateComparison(reportCase6, {
      ...reportCase6,
      topIssues: [],
      domainReports: {
        ...reportCase6.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      },
      detectors: {
        video_repeated_footage: { detectorName: 'video_repeated_footage', domain: 'video_audio', status: 'NO_SIGNAL_DETECTED', findingsCount: 0, confidence: 'HIGH', executionTimeMs: 85, evidenceSummary: 'Clean' }
      } as any
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'c'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'c'.repeat(64) } } // EXACT IDENTICAL SHA!
    });
    assert.strictEqual(compCase17.resolvedIssues.length, 0, 'Case 17: Identical SHA-256 cannot resolve media-level issues');
    assert(compCase17.notVerifiedIssues!.some(i => i.includes('byte-for-byte identical to baseline')), 'Case 17: Mentions byte-for-byte identical');

    // Case 18: Revised scan status is PROCESSING (not COMPLETED) -> NOT VERIFIED
    const compCase18 = policyIntelligenceEngine.generateComparison(reportCase6, {
      ...reportCase6,
      topIssues: []
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'PROCESSING', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(compCase18.resolvedIssues.length, 0, 'Case 18: PROCESSING revised scan cannot resolve issue');
    assert(compCase18.notVerifiedIssues!.some(i => i.includes('not completed')), 'Case 18: Mentions not completed');

    // Case 19: Revised scan status is FAILED -> NOT VERIFIED
    const compCase19 = policyIntelligenceEngine.generateComparison(reportCase6, {
      ...reportCase6,
      topIssues: []
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'FAILED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(compCase19.resolvedIssues.length, 0, 'Case 19: FAILED revised scan cannot resolve issue');
    assert(compCase19.notVerifiedIssues!.some(i => i.includes('status is FAILED')), 'Case 19: Mentions status is FAILED');

    // Case 20: Revised scan COMPLETED, but responsible detector failed/unavailable -> NOT VERIFIED
    const compCase20 = policyIntelligenceEngine.generateComparison(reportCase6, {
      ...reportCase6,
      topIssues: [],
      domainReports: {
        ...reportCase6.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      },
      detectors: {
        video_repeated_footage: { detectorName: 'video_repeated_footage', domain: 'video_audio', status: 'ANALYSIS_UNAVAILABLE', findingsCount: 0, confidence: 'LOW', executionTimeMs: 15, evidenceSummary: 'Decoder crashed' }
      } as any
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(compCase20.resolvedIssues.length, 0, 'Case 20: COMPLETED scan with unavailable detector cannot resolve issue');
    assert(compCase20.notVerifiedIssues!.some(i => i.includes('ANALYSIS_UNAVAILABLE')), 'Case 20: Mentions detector failure/unavailability');

    console.log('  ✅ PASS: All 20 Phase 5 Detector-Level Verification & Re-Scan Classification test cases passed successfully!');

    // =========================================================================
    // [5. Fail-Closed Detector Verification Hardening Regression Suite]
    // =========================================================================
    console.log('\n[5. Fail-Closed Detector Verification Hardening Regression Suite]');

    const baselineRepVisual: RiskReport = {
      ...baseReport,
      topIssues: [
        {
          id: 'issue_rep_footage_base',
          domain: 'video_audio',
          type: 'repeated_visual_footage',
          what: '🟡 Repeated Visual Footage (95% match)',
          where: '00:02–00:08',
          why: 'Repeats frames from earlier segment.',
          fix: 'Trim redundant video frames.',
          evidence: 'video_processor:perceptual_hash_comparator',
          context: 'Frame redundancy detected',
          recommendedAction: 'Trim redundant video frames',
          limitations: 'Local analysis only',
          confidence: 'HIGH',
          severity: 'warning',
          policyArea: 'REUSED CONTENT',
          category: 'reused_content',
          timestampSeconds: 2
        }
      ]
    };

    // 5.1 Revised report has NO detector records (detectors undefined or empty) -> NOT VERIFIED
    const comp5_1_undefined = policyIntelligenceEngine.generateComparison(baselineRepVisual, {
      ...baselineRepVisual,
      topIssues: [],
      detectors: undefined,
      domainReports: {
        ...baselineRepVisual.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(comp5_1_undefined.resolvedIssues.length, 0, '5.1 Revised report with detectors: undefined cannot resolve finding');
    assert(comp5_1_undefined.notVerifiedIssues!.some(i => i.includes('responsible detector (video_repeated_footage) execution record is missing from revised scan')), '5.1 notVerifiedIssues notes missing detector execution record when detectors is undefined');

    const comp5_1_empty = policyIntelligenceEngine.generateComparison(baselineRepVisual, {
      ...baselineRepVisual,
      topIssues: [],
      detectors: {},
      domainReports: {
        ...baselineRepVisual.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(comp5_1_empty.resolvedIssues.length, 0, '5.1 Revised report with detectors: {} cannot resolve finding');
    assert(comp5_1_empty.notVerifiedIssues!.some(i => i.includes('responsible detector (video_repeated_footage) execution record is missing from revised scan')), '5.1 notVerifiedIssues notes missing detector execution record when detectors is empty');
    console.log('  ✅ PASS: 5.1 Revised report with no detector records fails closed to NOT VERIFIED');

    // 5.2 Revised report has detector record under unexpected key but with unrelated detector name, or mismatched detectorName under key
    const comp5_2_unrelated = policyIntelligenceEngine.generateComparison(baselineRepVisual, {
      ...baselineRepVisual,
      topIssues: [],
      detectors: {
        unexpected_custom_key: {
          detectorName: 'unrelated_audio_detector',
          version: '1.0.0',
          status: 'NO_SIGNAL_DETECTED',
          executionDurationMs: 50,
          confidence: 0.95,
          limitations: 'Unrelated detector'
        } as any
      },
      domainReports: {
        ...baselineRepVisual.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(comp5_2_unrelated.resolvedIssues.length, 0, '5.2 Unrelated detector record under unexpected key cannot resolve finding');
    assert(comp5_2_unrelated.notVerifiedIssues!.some(i => i.includes('responsible detector (video_repeated_footage) execution record is missing from revised scan')), '5.2 notVerifiedIssues notes missing detector execution record for unrelated detector');

    const comp5_2_mismatchedName = policyIntelligenceEngine.generateComparison(baselineRepVisual, {
      ...baselineRepVisual,
      topIssues: [],
      detectors: {
        video_repeated_footage: {
          detectorName: 'audio_silence_volume', // Mismatched detector name under key!
          version: '1.0.0',
          status: 'NO_SIGNAL_DETECTED',
          executionDurationMs: 50,
          confidence: 0.95,
          limitations: 'Mismatched detector'
        } as any
      },
      domainReports: {
        ...baselineRepVisual.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(comp5_2_mismatchedName.resolvedIssues.length, 0, '5.2 Mismatched detectorName under responsibleKey cannot resolve finding');
    assert(comp5_2_mismatchedName.notVerifiedIssues!.some(i => i.includes('responsible detector (video_repeated_footage) execution record is missing from revised scan')), '5.2 notVerifiedIssues notes missing detector execution record for mismatched name');

    // Positive case: Valid alias detectorName ('perceptual_hash_comparator') under alternate key resolves correctly
    const comp5_2_alias = policyIntelligenceEngine.generateComparison(baselineRepVisual, {
      ...baselineRepVisual,
      topIssues: [],
      detectors: {
        custom_key_detector: {
          detectorName: 'perceptual_hash_comparator', // Valid alias name for video_repeated_footage!
          version: '1.0.0',
          status: 'NO_SIGNAL_DETECTED',
          executionDurationMs: 65,
          confidence: 0.95,
          limitations: 'Clean'
        } as any
      },
      domainReports: {
        ...baselineRepVisual.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(comp5_2_alias.resolvedIssues.length, 1, '5.2 Valid alias detectorName correctly verifies resolution');
    console.log('  ✅ PASS: 5.2 Unrelated detector names rejected and valid aliases safely accepted');

    // 5.3 Responsible detector is missing while SHA-256 metadata is missing or invalid
    const comp5_3_missingSha = policyIntelligenceEngine.generateComparison(baselineRepVisual, {
      ...baselineRepVisual,
      topIssues: [],
      detectors: {},
      domainReports: {
        ...baselineRepVisual.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: undefined } } // SHA missing!
    });
    assert.strictEqual(comp5_3_missingSha.resolvedIssues.length, 0, '5.3 Missing responsible detector with missing SHA cannot resolve finding');
    assert(comp5_3_missingSha.notVerifiedIssues!.some(i => i.includes('responsible detector (video_repeated_footage) execution record is missing from revised scan')), '5.3 Missing detector rejected even when SHA is missing');

    const comp5_3_invalidSha = policyIntelligenceEngine.generateComparison(baselineRepVisual, {
      ...baselineRepVisual,
      topIssues: [],
      detectors: {},
      domainReports: {
        ...baselineRepVisual.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'invalid_non_hex_sha' } } // SHA invalid!
    });
    assert.strictEqual(comp5_3_invalidSha.resolvedIssues.length, 0, '5.3 Missing responsible detector with invalid SHA cannot resolve finding');
    assert(comp5_3_invalidSha.notVerifiedIssues!.some(i => i.includes('responsible detector (video_repeated_footage) execution record is missing from revised scan')), '5.3 Missing detector rejected when SHA is invalid');
    console.log('  ✅ PASS: 5.3 Missing responsible detector fails closed regardless of missing or invalid SHA-256 metadata');

    // 5.4 Responsible detector is missing while revised domain report claims no major risk signals
    const comp5_4 = policyIntelligenceEngine.generateComparison(baselineRepVisual, {
      ...baselineRepVisual,
      topIssues: [],
      detectors: {
        // audio_silence_volume is provided, but video_repeated_footage is MISSING!
        audio_silence_volume: {
          detectorName: 'audio_silence_volume',
          version: '1.0.0',
          status: 'NO_SIGNAL_DETECTED',
          executionDurationMs: 40,
          confidence: 0.95
        } as any
      },
      domainReports: {
        ...baselineRepVisual.domainReports,
        // video_audio domain status claims NO_MAJOR_RISK_SIGNALS_DETECTED
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Claims clean signals', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(comp5_4.resolvedIssues.length, 0, '5.4 Missing responsible detector cannot resolve even if domain report claims NO_MAJOR_RISK_SIGNALS_DETECTED');
    assert(comp5_4.notVerifiedIssues!.some(i => i.includes('responsible detector (video_repeated_footage) execution record is missing from revised scan')), '5.4 Missing detector explicitly reported as NOT VERIFIED');
    console.log('  ✅ PASS: 5.4 Missing responsible detector is not excused by clean domain status claim');

    // 5.5 Responsible detector reports each unavailable or incomplete status
    const statusesToTest: Array<{ status: any; failureReason?: string; expectedFragment: string }> = [
      { status: 'NOT_PROVIDED', expectedFragment: 'NOT_PROVIDED' },
      { status: 'NOT_ASSESSED', expectedFragment: 'NOT_ASSESSED' },
      { status: 'ANALYSIS_UNAVAILABLE', expectedFragment: 'ANALYSIS_UNAVAILABLE' },
      { status: 'INSUFFICIENT_EVIDENCE', expectedFragment: 'INSUFFICIENT_EVIDENCE' },
      { status: 'ERROR', failureReason: 'Process crashed with SIGSEGV', expectedFragment: 'ERROR' },
      { status: 'DETECTED', expectedFragment: 'detected active risk signals' }
    ];

    for (const st of statusesToTest) {
      const compStatus = policyIntelligenceEngine.generateComparison(baselineRepVisual, {
        ...baselineRepVisual,
        topIssues: [], // Finding omitted from topIssues!
        detectors: {
          video_repeated_footage: {
            detectorName: 'video_repeated_footage',
            version: '1.0.0',
            status: st.status,
            failureReason: st.failureReason,
            executionDurationMs: 30,
            confidence: 0.5
          } as any
        },
        domainReports: {
          ...baselineRepVisual.domainReports,
          video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Claimed clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
        }
      }, {
        originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
        revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
      });
      assert.strictEqual(compStatus.resolvedIssues.length, 0, `5.5 Status ${st.status} cannot resolve finding`);
      assert(compStatus.notVerifiedIssues!.some(i => i.includes(st.expectedFragment)), `5.5 Status ${st.status} documents ${st.expectedFragment} in reason`);
    }
    console.log('  ✅ PASS: 5.5 All unavailable/incomplete statuses (NOT_PROVIDED, NOT_ASSESSED, ANALYSIS_UNAVAILABLE, INSUFFICIENT_EVIDENCE, ERROR, DETECTED) fail closed');

    // 5.6 Responsible detector reports a completed NO_SIGNAL_DETECTED result (verifiably resolved)
    const comp5_6_video = policyIntelligenceEngine.generateComparison(baselineRepVisual, {
      ...baselineRepVisual,
      topIssues: [],
      detectors: {
        video_repeated_footage: {
          detectorName: 'video_repeated_footage',
          version: '1.0.0',
          status: 'NO_SIGNAL_DETECTED',
          executionDurationMs: 95,
          confidence: 0.95,
          evidenceSummary: 'No repeated footage detected.'
        } as any
      },
      domainReports: {
        ...baselineRepVisual.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(comp5_6_video.resolvedIssues.length, 1, '5.6 Completed NO_SIGNAL_DETECTED detector verifiably resolves finding');
    assert.strictEqual(comp5_6_video.notVerifiedIssues?.length || 0, 0, '5.6 Zero unverified issues on completed clean detector');

    // Also test thumbnail domain completed NO_SIGNAL_DETECTED resolution
    const baselineThumbOcr: RiskReport = {
      ...baseReport,
      topIssues: [
        {
          id: 'issue_thumb_ocr_base',
          domain: 'thumbnail',
          type: 'thumbnail_ocr_claim',
          what: '🟡 Sensational Text Claim Detected',
          where: 'Thumbnail overlay',
          why: 'Clickbait text cue found in image.',
          fix: 'Remove sensational text.',
          evidence: 'thumbnail_inspector:ocr text="CURE GUARANTEED"',
          context: 'Overlay text',
          recommendedAction: 'Remove sensational text',
          limitations: 'OCR confidence bound',
          confidence: 'HIGH',
          severity: 'warning',
          policyArea: 'THUMBNAIL INTEGRITY',
          category: 'thumbnail_integrity',
          timestampSeconds: 0
        }
      ]
    };
    const comp5_6_thumb = policyIntelligenceEngine.generateComparison(baselineThumbOcr, {
      ...baselineThumbOcr,
      topIssues: [],
      detectors: {
        thumbnail_ocr: {
          detectorName: 'local_ocr_adapter',
          version: '1.0.0',
          status: 'NO_SIGNAL_DETECTED',
          executionDurationMs: 40,
          confidence: 0.90
        } as any
      },
      domainReports: {
        ...baselineThumbOcr.domainReports,
        thumbnail: { domain: 'thumbnail', domainLabel: 'Thumb', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean text', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      }
    });
    assert.strictEqual(comp5_6_thumb.resolvedIssues.length, 1, '5.6 Completed NO_SIGNAL_DETECTED thumbnail OCR detector verifiably resolves finding');
    console.log('  ✅ PASS: 5.6 Completed NO_SIGNAL_DETECTED detector runs verifiably resolve findings with evidence');

    // 5.7 Visual and audio Findings are correctly mapped despite misleading evidence strings
    const issueVisualWithAudioWord: TopIssue = {
      id: 'issue_vis_misleading',
      domain: 'video_audio',
      type: 'repeated_visual_footage',
      what: '🟡 Visual Scene Repetition',
      where: '00:00–00:10',
      why: 'Visual frames repeat.',
      fix: 'Trim redundant video frames.',
      evidence: 'video_processor:perceptual_hash_comparator while audio silence was also measured', // Mentions audio & silence!
      context: 'Video frame match',
      recommendedAction: 'Trim redundant video frames',
      limitations: 'Keyframe hash match',
      confidence: 'HIGH',
      severity: 'warning',
      policyArea: 'REUSED CONTENT',
      category: 'reused_content',
      timestampSeconds: 0
    };
    assert.strictEqual(policyIntelligenceEngine.classifyMediaFindingDomain(issueVisualWithAudioWord), 'visual', '5.7 Visual finding with audio word in evidence classifies as visual');
    assert.strictEqual(policyIntelligenceEngine.getResponsibleDetectorKey(issueVisualWithAudioWord), 'video_repeated_footage', '5.7 Visual finding maps strictly to video_repeated_footage');

    const issueAudioWithVisualWord: TopIssue = {
      id: 'issue_aud_misleading',
      domain: 'video_audio',
      type: 'extended_silence',
      what: '🟡 Extended Silence / Unedited Gap',
      where: '00:10–00:20',
      why: 'Decibel volume dropped.',
      fix: 'Trim dead air.',
      evidence: 'ffmpeg:silencedetect across video scene transition frame', // Mentions video & scene!
      context: 'Silence threshold exceeded',
      recommendedAction: 'Trim dead air',
      limitations: 'Audio silence filter',
      confidence: 'HIGH',
      severity: 'warning',
      policyArea: 'ORIGINAL CONTRIBUTION',
      category: 'original_contribution',
      timestampSeconds: 10
    };
    assert.strictEqual(policyIntelligenceEngine.classifyMediaFindingDomain(issueAudioWithVisualWord), 'audio', '5.7 Audio finding with video words in evidence classifies as audio');
    assert.strictEqual(policyIntelligenceEngine.getResponsibleDetectorKey(issueAudioWithVisualWord), 'audio_silence_volume', '5.7 Audio finding maps strictly to audio_silence_volume');

    const issueDeclaredNarration: TopIssue = {
      id: 'issue_declared_narr',
      domain: 'video_audio',
      type: 'declared_narration_unverified',
      what: 'ℹ️ Declared Narration Unverified',
      where: '00:00–00:30',
      why: 'Voice declared in profile but speech unverified.',
      fix: 'Verify spoken audio.',
      evidence: 'channel_profile:self_reported + ffmpeg:volumedetect',
      context: 'Channel profile mismatch',
      recommendedAction: 'Add verified voiceover',
      limitations: 'Channel profile self report',
      confidence: 'LOW',
      severity: 'warning',
      policyArea: 'ORIGINAL CONTRIBUTION',
      category: 'original_contribution',
      timestampSeconds: 0
    };
    assert.strictEqual(policyIntelligenceEngine.classifyMediaFindingDomain(issueDeclaredNarration), 'audio', '5.7 declared_narration_unverified classifies as audio');
    assert.strictEqual(policyIntelligenceEngine.getResponsibleDetectorKey(issueDeclaredNarration), 'audio_silence_volume', '5.7 declared_narration_unverified maps to audio_silence_volume');

    const issueThumbFileSize: TopIssue = {
      id: 'issue_thumb_size',
      domain: 'thumbnail',
      type: 'thumbnail_file_size',
      what: '🟡 Thumbnail Size Exceeds Limit',
      where: 'Thumbnail file size',
      why: 'File exceeds 2 MB.',
      fix: 'Compress image.',
      evidence: 'fs:stat_file_size',
      context: 'File size exceeded',
      recommendedAction: 'Compress thumbnail',
      limitations: 'Filesystem stat',
      confidence: 'HIGH',
      severity: 'warning',
      policyArea: 'THUMBNAIL INTEGRITY',
      category: 'thumbnail_integrity',
      timestampSeconds: 0
    };
    assert.strictEqual(policyIntelligenceEngine.getResponsibleDetectorKey(issueThumbFileSize), 'thumbnail_geometry', '5.7 thumbnail_file_size maps to thumbnail_geometry');
    console.log('  ✅ PASS: 5.7 Visual, audio, and thumbnail findings correctly mapped despite misleading evidence text');

    // 5.8 An unknown Finding type cannot be resolved by guessing its detector
    const issueUnknownType: TopIssue = {
      id: 'issue_unknown_signal',
      domain: 'video_audio',
      type: 'unrecognized_custom_anomaly_type' as any,
      what: '🟡 Unknown Anomaly Flag',
      where: '00:05–00:10',
      why: 'Unrecognized anomaly.',
      fix: 'Manual inspection.',
      evidence: 'custom_heuristic_unknown_engine',
      context: 'Custom heuristic',
      recommendedAction: 'Manual inspection',
      limitations: 'Unknown detector',
      confidence: 'LOW',
      severity: 'warning',
      policyArea: 'UNKNOWN' as any,
      category: 'original_contribution',
      timestampSeconds: 5
    };
    assert.strictEqual(policyIntelligenceEngine.classifyMediaFindingDomain(issueUnknownType), 'unknown', '5.8 Unknown finding type domain classifies as unknown');
    assert.strictEqual(policyIntelligenceEngine.getResponsibleDetectorKey(issueUnknownType), null, '5.8 getResponsibleDetectorKey returns null for unknown finding');

    const comp5_8 = policyIntelligenceEngine.generateComparison({
      ...baseReport,
      topIssues: [issueUnknownType]
    }, {
      ...baseReport,
      topIssues: [],
      domainReports: {
        ...baseReport.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      },
      detectors: {
        video_repeated_footage: { detectorName: 'video_repeated_footage', version: '1.0.0', status: 'NO_SIGNAL_DETECTED', executionDurationMs: 40 } as any,
        audio_silence_volume: { detectorName: 'audio_silence_volume', version: '1.0.0', status: 'NO_SIGNAL_DETECTED', executionDurationMs: 40 } as any
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(comp5_8.resolvedIssues.length, 0, '5.8 Unknown finding type cannot be resolved by guessing detector');
    assert(comp5_8.notVerifiedIssues!.some(i => i.includes('unable to safely determine responsible detector')), '5.8 Reason clearly states undetermined responsible detector');
    console.log('  ✅ PASS: 5.8 Unknown finding types fail closed without guessing responsible detector');

    // 5.9 Existing valid resolution, persistent Finding, new Finding, identical-media, failed-scan, and truncated-media cases continue to behave correctly
    // 5.9a Valid resolution
    const comp5_9_valid = policyIntelligenceEngine.generateComparison(baselineRepVisual, {
      ...baselineRepVisual,
      topIssues: [],
      detectors: {
        video_repeated_footage: { detectorName: 'video_repeated_footage', version: '1.0.0', status: 'NO_SIGNAL_DETECTED', executionDurationMs: 90, confidence: 0.95 } as any
      },
      domainReports: {
        ...baselineRepVisual.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(comp5_9_valid.resolvedIssues.length, 1, '5.9a Valid resolution correctly recorded');

    // 5.9b Persistent Finding
    const comp5_9_persist = policyIntelligenceEngine.generateComparison(baselineRepVisual, {
      ...baselineRepVisual,
      topIssues: [{ ...baselineRepVisual.topIssues[0], id: 'new_id_same_issue' }]
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'b'.repeat(64) } }
    });
    assert.strictEqual(comp5_9_persist.remainingIssues.length, 1, '5.9b Persistent finding correctly tracked');
    assert.strictEqual(comp5_9_persist.resolvedIssues.length, 0, '5.9b Persistent finding is not marked resolved');

    // 5.9c New Finding
    const comp5_9_new = policyIntelligenceEngine.generateComparison(baselineRepVisual, {
      ...baselineRepVisual,
      topIssues: [
        ...baselineRepVisual.topIssues,
        {
          id: 'brand_new_issue',
          domain: 'title',
          type: 'sensitive_title_term',
          what: '🟡 Title Phrase Scrutiny: "Secret"',
          where: 'Title',
          why: 'Sensationalism',
          fix: 'Revise title',
          evidence: 'nlp:lexicon',
          context: 'Metadata',
          recommendedAction: 'Revise',
          limitations: 'Lexicon lookup',
          confidence: 'HIGH',
          severity: 'warning',
          policyArea: 'METADATA COHERENCE',
          category: 'metadata_coherence',
          timestampSeconds: 0
        }
      ]
    });
    assert.strictEqual(comp5_9_new.newIssues!.length, 1, '5.9c New finding recognized');

    // 5.9d Identical media
    const comp5_9_identical = policyIntelligenceEngine.generateComparison(baselineRepVisual, {
      ...baselineRepVisual,
      topIssues: [],
      detectors: {
        video_repeated_footage: { detectorName: 'video_repeated_footage', version: '1.0.0', status: 'NO_SIGNAL_DETECTED', executionDurationMs: 90, confidence: 0.95 } as any
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'c'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'c'.repeat(64) } } // Matching SHA!
    });
    assert.strictEqual(comp5_9_identical.resolvedIssues.length, 0, '5.9d Identical media cannot resolve finding');
    assert(comp5_9_identical.notVerifiedIssues!.some(i => i.includes('byte-for-byte identical')), '5.9d Documents identical media reason');

    // 5.9e Failed scan
    const comp5_9_failed = policyIntelligenceEngine.generateComparison(baselineRepVisual, {
      ...baselineRepVisual,
      topIssues: []
    }, {
      isRevisedFailed: true
    });
    assert.strictEqual(comp5_9_failed.resolvedIssues.length, 0, '5.9e Failed scan cannot resolve finding');
    assert(comp5_9_failed.notVerifiedIssues!.some(i => i.includes('revised scan job failed')), '5.9e Documents failed job reason');

    // 5.9f Truncated media
    const comp5_9_truncated = policyIntelligenceEngine.generateComparison(baselineRepVisual, {
      ...baselineRepVisual,
      topIssues: [],
      detectors: {
        video_repeated_footage: { detectorName: 'video_repeated_footage', version: '1.0.0', status: 'NO_SIGNAL_DETECTED', executionDurationMs: 90, confidence: 0.95 } as any
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, durationSeconds: 5, sha256: 'b'.repeat(64) } } // Finding spans to 8s!
    });
    assert.strictEqual(comp5_9_truncated.resolvedIssues.length, 0, '5.9f Truncated media cannot resolve finding');
    assert(comp5_9_truncated.notVerifiedIssues!.some(i => i.includes('shorter than baseline issue timestamp')), '5.9f Documents truncated duration reason');
    // =========================================================================
    // [6. RE-SCAN INTEGRITY & DETECTOR REGISTRY SUITE: 18 HARDENING REGRESSION CASES]
    // =========================================================================
    console.log('\n[6. Re-scan Integrity & Detector Registry Hardening Suite (18 Cases)]');

    const baselineRepVideo: RiskReport = {
      ...baseReport,
      topIssues: [
        {
          id: 'issue_case_rep_vid',
          domain: 'video_audio',
          type: 'repeated_visual_footage',
          what: '🟡 Repeated Visual Footage (95% match)',
          where: '00:02–00:08',
          why: 'Repeats frames from earlier segment.',
          fix: 'Trim redundant video frames.',
          evidence: 'video_processor:perceptual_hash_comparator',
          context: 'Frame redundancy detected',
          recommendedAction: 'Trim redundant video frames',
          limitations: 'Local analysis only',
          confidence: 'HIGH',
          severity: 'warning',
          policyArea: 'REUSED CONTENT',
          category: 'reused_content',
          timestampSeconds: 2
        }
      ]
    };

    const dummyMetaRev: MediaMetadata = {
      ...dummyMeta,
      sha256: 'f'.repeat(64),
      durationSeconds: 30
    };

    const cleanDomainVA = {
      video_audio: {
        domain: 'video_audio' as const,
        domainLabel: 'Video & Audio Evidence',
        status: 'NO_MAJOR_RISK_SIGNALS_DETECTED' as const,
        summary: 'Clean media stream',
        findingsCount: 0,
        confidence: 'HIGH' as const,
        limitations: 'Clean'
      }
    };

    // Case 1: Valid detector with sufficient evidence -> RESOLVED
    const s6CompCase1 = policyIntelligenceEngine.generateComparison(baselineRepVideo, {
      ...baselineRepVideo,
      topIssues: [],
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {
        video_repeated_footage: {
          detectorName: 'perceptual_hash_comparator',
          version: '1.0.0',
          status: 'NO_SIGNAL_DETECTED',
          executionDurationMs: 65,
          confidence: 0.95
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase1.resolvedIssues.length, 1, 'Case 1: Valid detector with sufficient evidence resolves issue');
    assert.strictEqual(s6CompCase1.notVerifiedIssues?.length || 0, 0, 'Case 1: Zero unverified issues on valid resolution');
    console.log('  ✅ PASS: Case 1: Detector with valid identity and clean evidence verifiably resolves');

    // Case 2: Missing Detector record -> NOT VERIFIED
    const s6CompCase2 = policyIntelligenceEngine.generateComparison(baselineRepVideo, {
      ...baselineRepVideo,
      topIssues: [],
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {}
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase2.resolvedIssues.length, 0, 'Case 2: Missing detector record cannot resolve');
    assert(s6CompCase2.notVerifiedIssues!.some(i => i.includes('execution record is missing from revised scan')), 'Case 2: Reason states execution record missing');
    console.log('  ✅ PASS: Case 2: Missing detector record fails closed to NOT VERIFIED');

    // Case 3: Missing detectorName -> NOT VERIFIED
    const s6CompCase3 = policyIntelligenceEngine.generateComparison(baselineRepVideo, {
      ...baselineRepVideo,
      topIssues: [],
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {
        video_repeated_footage: {
          detectorName: '' as any, // Missing/empty detectorName
          version: '1.0.0',
          status: 'NO_SIGNAL_DETECTED',
          executionDurationMs: 50
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase3.resolvedIssues.length, 0, 'Case 3: Missing detectorName cannot resolve');
    assert(s6CompCase3.notVerifiedIssues!.some(i => i.includes('missing detectorName') || i.includes('execution record is missing')), 'Case 3: Reason states missing detectorName');
    console.log('  ✅ PASS: Case 3: Missing detectorName in record fails closed to NOT VERIFIED');

    // Case 4: Detector identity does not match Registry -> NOT VERIFIED
    const s6CompCase4_mismatch = policyIntelligenceEngine.generateComparison(baselineRepVideo, {
      ...baselineRepVideo,
      topIssues: [],
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {
        video_repeated_footage: {
          detectorName: 'unregistered_external_matcher', // Not in registry!
          version: '1.0.0',
          status: 'NO_SIGNAL_DETECTED',
          executionDurationMs: 50
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase4_mismatch.resolvedIssues.length, 0, 'Case 4: Unmatched detector identity cannot resolve');
    assert(s6CompCase4_mismatch.notVerifiedIssues!.some(i => i.includes('unapproved detector identity') || i.includes('execution record is missing')), 'Case 4: Reason states unapproved identity');
    console.log('  ✅ PASS: Case 4: Detector identity not matching Registry fails closed to NOT VERIFIED');

    // Case 5: Detector using an allowed alias -> RESOLVED
    const s6CompCase5_alias = policyIntelligenceEngine.generateComparison(baselineRepVideo, {
      ...baselineRepVideo,
      topIssues: [],
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {
        custom_detector_key: {
          detectorName: 'perceptual_hash_comparator', // Canonical alias for video_repeated_footage
          version: '1.0.0',
          status: 'NO_SIGNAL_DETECTED',
          executionDurationMs: 50
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase5_alias.resolvedIssues.length, 1, 'Case 5: Allowed alias verifies resolution');
    assert.strictEqual(s6CompCase5_alias.notVerifiedIssues?.length || 0, 0, 'Case 5: Zero unverified issues on allowed alias');
    console.log('  ✅ PASS: Case 5: Detector using allowed Registry alias resolves correctly');

    // Case 6: Unapproved alias -> NOT VERIFIED
    const s6CompCase6_unapproved = policyIntelligenceEngine.generateComparison(baselineRepVideo, {
      ...baselineRepVideo,
      topIssues: [],
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {
        custom_key: {
          detectorName: 'unapproved_frame_differencing_tool',
          version: '1.0.0',
          status: 'NO_SIGNAL_DETECTED',
          executionDurationMs: 50
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase6_unapproved.resolvedIssues.length, 0, 'Case 6: Unapproved alias cannot resolve');
    assert(s6CompCase6_unapproved.notVerifiedIssues!.some(i => i.includes('execution record is missing from revised scan')), 'Case 6: Unapproved alias rejected');
    console.log('  ✅ PASS: Case 6: Unapproved alias rejected and fails closed to NOT VERIFIED');

    // Case 7: Valid success statuses for both Risk Signal and Measurement detectors -> RESOLVED
    // 7a: Risk signal detector with NO_SIGNAL_DETECTED
    const s6CompCase7a = policyIntelligenceEngine.generateComparison(baselineRepVideo, {
      ...baselineRepVideo,
      topIssues: [],
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {
        video_repeated_footage: {
          detectorName: 'video_repeated_footage',
          version: '1.0.0',
          status: 'NO_SIGNAL_DETECTED',
          executionDurationMs: 40
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase7a.resolvedIssues.length, 1, 'Case 7a: Risk detector with NO_SIGNAL_DETECTED resolves');

    // 7b: Measurement detector (thumbnail_geometry) with DETECTED
    const baselineThumbGeo: RiskReport = {
      ...baseReport,
      topIssues: [
        {
          id: 'issue_thumb_aspect',
          domain: 'thumbnail',
          type: 'thumbnail_aspect_ratio',
          what: '🟡 Non-Standard Thumbnail Aspect Ratio (1:1)',
          where: 'Thumbnail dimensions',
          why: 'Non-16:9 layout',
          fix: 'Resize to 16:9',
          evidence: 'ffprobe:dimensions',
          context: 'Display',
          recommendedAction: 'Fix aspect ratio',
          confidence: 'HIGH',
          severity: 'warning',
          policyArea: 'THUMBNAIL INTEGRITY',
          category: 'thumbnail_integrity',
          timestampSeconds: 0,
          limitations: 'Dimensions verified'
        }
      ]
    };
    const s6CompCase7b = policyIntelligenceEngine.generateComparison(baselineThumbGeo, {
      ...baselineThumbGeo,
      topIssues: [],
      domainReports: {
        ...baselineThumbGeo.domainReports,
        thumbnail: {
          domain: 'thumbnail',
          domainLabel: 'Thumbnail Analysis',
          status: 'NO_MAJOR_RISK_SIGNALS_DETECTED',
          summary: '16:9 layout verified',
          findingsCount: 0,
          confidence: 'HIGH',
          limitations: 'Clean'
        }
      },
      detectors: {
        thumbnail_geometry: {
          detectorName: 'ffprobe_stream_geometry',
          version: '1.0.0',
          status: 'DETECTED',
          executionDurationMs: 20
        }
      }
    });
    assert.strictEqual(s6CompCase7b.resolvedIssues.length, 1, 'Case 7b: Measurement detector with DETECTED resolves');
    console.log('  ✅ PASS: Case 7: Valid success statuses for both Risk and Measurement detectors resolve');

    // Case 8: Detector status NOT_ASSESSED -> NOT VERIFIED
    const s6CompCase8_na = policyIntelligenceEngine.generateComparison(baselineRepVideo, {
      ...baselineRepVideo,
      topIssues: [],
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {
        video_repeated_footage: {
          detectorName: 'video_repeated_footage',
          version: '1.0.0',
          status: 'NOT_ASSESSED',
          executionDurationMs: 0
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase8_na.resolvedIssues.length, 0, 'Case 8: NOT_ASSESSED cannot resolve');
    assert(s6CompCase8_na.notVerifiedIssues!.some(i => i.includes('NOT_ASSESSED')), 'Case 8: Documents NOT_ASSESSED');
    console.log('  ✅ PASS: Case 8: Detector status NOT_ASSESSED fails closed to NOT VERIFIED');

    // Case 9: Detector status ANALYSIS_UNAVAILABLE -> NOT VERIFIED
    const s6CompCase9_au = policyIntelligenceEngine.generateComparison(baselineRepVideo, {
      ...baselineRepVideo,
      topIssues: [],
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {
        video_repeated_footage: {
          detectorName: 'video_repeated_footage',
          version: '1.0.0',
          status: 'ANALYSIS_UNAVAILABLE',
          executionDurationMs: 5
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase9_au.resolvedIssues.length, 0, 'Case 9: ANALYSIS_UNAVAILABLE cannot resolve');
    assert(s6CompCase9_au.notVerifiedIssues!.some(i => i.includes('ANALYSIS_UNAVAILABLE')), 'Case 9: Documents ANALYSIS_UNAVAILABLE');
    console.log('  ✅ PASS: Case 9: Detector status ANALYSIS_UNAVAILABLE fails closed to NOT VERIFIED');

    // Case 10: Detector status NOT_PROVIDED -> NOT VERIFIED
    const s6CompCase10_np = policyIntelligenceEngine.generateComparison(baselineRepVideo, {
      ...baselineRepVideo,
      topIssues: [],
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {
        video_repeated_footage: {
          detectorName: 'video_repeated_footage',
          version: '1.0.0',
          status: 'NOT_PROVIDED',
          executionDurationMs: 0
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase10_np.resolvedIssues.length, 0, 'Case 10: NOT_PROVIDED cannot resolve');
    assert(s6CompCase10_np.notVerifiedIssues!.some(i => i.includes('NOT_PROVIDED')), 'Case 10: Documents NOT_PROVIDED');
    console.log('  ✅ PASS: Case 10: Detector status NOT_PROVIDED fails closed to NOT VERIFIED');

    // Case 11: Detector status INSUFFICIENT_EVIDENCE -> NOT VERIFIED
    const s6CompCase11_ie = policyIntelligenceEngine.generateComparison(baselineRepVideo, {
      ...baselineRepVideo,
      topIssues: [],
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {
        video_repeated_footage: {
          detectorName: 'video_repeated_footage',
          version: '1.0.0',
          status: 'INSUFFICIENT_EVIDENCE',
          executionDurationMs: 15
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase11_ie.resolvedIssues.length, 0, 'Case 11: INSUFFICIENT_EVIDENCE cannot resolve');
    assert(s6CompCase11_ie.notVerifiedIssues!.some(i => i.includes('INSUFFICIENT_EVIDENCE')), 'Case 11: Documents INSUFFICIENT_EVIDENCE');
    console.log('  ✅ PASS: Case 11: Detector status INSUFFICIENT_EVIDENCE fails closed to NOT VERIFIED');

    // Case 12: Detector status ERROR -> NOT VERIFIED
    const s6CompCase12_err = policyIntelligenceEngine.generateComparison(baselineRepVideo, {
      ...baselineRepVideo,
      topIssues: [],
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {
        video_repeated_footage: {
          detectorName: 'video_repeated_footage',
          version: '1.0.0',
          status: 'ERROR' as any,
          failureReason: 'GPU execution crashed with code 139',
          executionDurationMs: 12
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase12_err.resolvedIssues.length, 0, 'Case 12: ERROR status cannot resolve');
    assert(s6CompCase12_err.notVerifiedIssues!.some(i => i.includes('ERROR')), 'Case 12: Documents ERROR');
    console.log('  ✅ PASS: Case 12: Detector status ERROR fails closed to NOT VERIFIED');

    // Case 13: Risk Signal Detector still reporting DETECTED -> NOT VERIFIED
    const s6CompCase13_det = policyIntelligenceEngine.generateComparison(baselineRepVideo, {
      ...baselineRepVideo,
      topIssues: [], // Finding omitted from topIssues, but detector still reports DETECTED
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {
        video_repeated_footage: {
          detectorName: 'video_repeated_footage',
          version: '1.0.0',
          status: 'DETECTED',
          executionDurationMs: 40
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase13_det.resolvedIssues.length, 0, 'Case 13: Risk detector reporting DETECTED cannot resolve');
    assert(s6CompCase13_det.notVerifiedIssues!.some(i => i.includes('detected active risk signals (DETECTED)')), 'Case 13: Documents detected active risk signals');
    console.log('  ✅ PASS: Case 13: Risk Signal Detector reporting DETECTED fails closed to NOT VERIFIED');

    // Case 14: Detector status is unknown -> NOT VERIFIED
    const s6CompCase14_unk = policyIntelligenceEngine.generateComparison(baselineRepVideo, {
      ...baselineRepVideo,
      topIssues: [],
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {
        video_repeated_footage: {
          detectorName: 'video_repeated_footage',
          version: '1.0.0',
          status: 'UNREGISTERED_SUCCESS_STATUS' as any, // Not in allowlist!
          executionDurationMs: 40
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase14_unk.resolvedIssues.length, 0, 'Case 14: Unknown status cannot resolve');
    assert(s6CompCase14_unk.notVerifiedIssues!.some(i => i.includes('non-verifiable or unknown status')), 'Case 14: Documents non-verifiable or unknown status');
    console.log('  ✅ PASS: Case 14: Unknown detector status fails closed to NOT VERIFIED');

    // Case 15: Detector status is missing or empty -> NOT VERIFIED
    const s6CompCase15_missing = policyIntelligenceEngine.generateComparison(baselineRepVideo, {
      ...baselineRepVideo,
      topIssues: [],
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {
        video_repeated_footage: {
          detectorName: 'video_repeated_footage',
          version: '1.0.0',
          status: '' as any, // Empty status
          executionDurationMs: 40
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase15_missing.resolvedIssues.length, 0, 'Case 15: Missing status cannot resolve');
    assert(s6CompCase15_missing.notVerifiedIssues!.some(i => i.includes('execution status is missing or undefined')), 'Case 15: Documents missing status');
    console.log('  ✅ PASS: Case 15: Missing/empty detector status fails closed to NOT VERIFIED');

    // Case 16: Legacy Report with evaluatedPoliciesCount -> MUST NOT BYPASS VERIFICATION
    const baselineWithEvalPolicies: any = {
      ...baselineRepVideo,
      evaluatedPoliciesCount: 5
    };
    const revisedWithEvalPolicies: any = {
      ...baselineRepVideo,
      topIssues: [],
      evaluatedPoliciesCount: 5,
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {} // Detectors omitted!
    };
    const s6CompCase16 = policyIntelligenceEngine.generateComparison(
      baselineWithEvalPolicies,
      revisedWithEvalPolicies,
      {
        originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
        revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
      }
    );
    assert.strictEqual(s6CompCase16.resolvedIssues.length, 0, 'Case 16: evaluatedPoliciesCount in report does NOT bypass verification');
    assert(s6CompCase16.notVerifiedIssues!.some(i => i.includes('execution record is missing from revised scan')), 'Case 16: Missing detectors fail closed even with evaluatedPoliciesCount');
    console.log('  ✅ PASS: Case 16: Legacy report with evaluatedPoliciesCount does NOT bypass detector verification');

    // Case 17: Production Verification must not be bypassed by report fields -> NOT VERIFIED
    const baselineInjectedFields: any = {
      ...baselineRepVideo,
      evaluatedPoliciesCount: 10,
      isLegacyTestFixture: true,
      bypassDetectorChecks: true
    };
    const revisedInjectedFields: any = {
      ...baselineRepVideo,
      topIssues: [],
      evaluatedPoliciesCount: 10,
      isLegacyTestFixture: true,
      bypassDetectorChecks: true,
      domainReports: { ...baselineRepVideo.domainReports, ...cleanDomainVA },
      detectors: {} // No real detector evidence
    };
    // Standard production options (JobOrchestrator never passes test-only options)
    const s6CompCase17_prod = policyIntelligenceEngine.generateComparison(
      baselineInjectedFields,
      revisedInjectedFields,
      {
        originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
        revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
      }
    );
    assert.strictEqual(s6CompCase17_prod.resolvedIssues.length, 0, 'Case 17: Production path cannot be bypassed by injected report fields');
    assert(s6CompCase17_prod.notVerifiedIssues!.some(i => i.includes('execution record is missing from revised scan')), 'Case 17: Production path strictly fails closed');
    console.log('  ✅ PASS: Case 17: Production verification cannot be bypassed by report fields');

    // Case 18: Audio Transcription passes Registry Verification with matching Canonical Identity
    const baselineAudioTrans: RiskReport = {
      ...baseReport,
      topIssues: [
        {
          id: 'issue_audio_untranscribed',
          domain: 'video_audio',
          type: 'untranscribed_speech',
          what: '🟡 Untranscribed Spoken Commentary',
          where: '00:00–00:30',
          why: 'Audio contains speech but local transcript is missing.',
          fix: 'Run STT model to produce verified transcript.',
          evidence: 'audio_processor:transcription_unavailable',
          context: 'Speech transcription check',
          recommendedAction: 'Transcribe spoken audio',
          limitations: 'STT model required',
          confidence: 'HIGH',
          severity: 'warning',
          policyArea: 'ORIGINAL CONTRIBUTION',
          category: 'original_contribution',
          timestampSeconds: 0
        }
      ]
    };

    // 18a: Canonical identity 'local_speech_to_text_adapter' -> RESOLVED
    const s6CompCase18_canonical = policyIntelligenceEngine.generateComparison(baselineAudioTrans, {
      ...baselineAudioTrans,
      topIssues: [],
      domainReports: { ...baselineAudioTrans.domainReports, ...cleanDomainVA },
      detectors: {
        audio_transcription: {
          detectorName: 'local_speech_to_text_adapter', // Canonical identity from audioProcessor
          version: '1.0.0',
          status: 'DETECTED', // Speech transcribed successfully
          executionDurationMs: 120,
          confidence: 0.90
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase18_canonical.resolvedIssues.length, 1, 'Case 18a: Canonical STT identity verifies resolution');
    assert.strictEqual(s6CompCase18_canonical.notVerifiedIssues?.length || 0, 0, 'Case 18a: Zero unverified issues on canonical identity');

    // 18b: Allowed alias 'local_whisper_stt' -> RESOLVED
    const s6CompCase18_alias = policyIntelligenceEngine.generateComparison(baselineAudioTrans, {
      ...baselineAudioTrans,
      topIssues: [],
      domainReports: { ...baselineAudioTrans.domainReports, ...cleanDomainVA },
      detectors: {
        audio_transcription: {
          detectorName: 'local_whisper_stt', // Allowed alias
          version: '1.0.0',
          status: 'DETECTED',
          executionDurationMs: 120,
          confidence: 0.90
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase18_alias.resolvedIssues.length, 1, 'Case 18b: Allowed STT alias verifies resolution');

    // 18c: Unregistered STT detector name -> NOT VERIFIED
    const s6CompCase18_unapproved = policyIntelligenceEngine.generateComparison(baselineAudioTrans, {
      ...baselineAudioTrans,
      topIssues: [],
      domainReports: { ...baselineAudioTrans.domainReports, ...cleanDomainVA },
      detectors: {
        audio_transcription: {
          detectorName: 'unregistered_external_stt_tool', // Unregistered name!
          version: '1.0.0',
          status: 'DETECTED',
          executionDurationMs: 120,
          confidence: 0.90
        }
      }
    }, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, sha256: 'a'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: dummyMetaRev }
    });
    assert.strictEqual(s6CompCase18_unapproved.resolvedIssues.length, 0, 'Case 18c: Unregistered STT detector cannot resolve');
    assert(s6CompCase18_unapproved.notVerifiedIssues!.some(i => i.includes('unapproved detector identity') || i.includes('execution record is missing')), 'Case 18c: Documents unapproved identity');
    console.log('  ✅ PASS: Case 18: Audio Transcription verified via canonical identity & allowed alias; unapproved fails closed');



    // =========================================================================
    // CASE 19 (PHASE 2B): THUMBNAIL OCR HONESTY & FINGERPRINT RE-SCAN MATCHING
    // =========================================================================
    console.log('\n[Case 19: Thumbnail OCR Honesty & Fingerprint-Backed Re-scan Matching]');

    const emptyAudioStub: any = {
      hasVoiceover: false,
      voiceoverRatio: 0,
      silenceRatio: 0.2,
      averageVolumeDb: -18,
      isAudible: true,
      meanVolumeDb: -18,
      hasMusicDetected: false,
      repeatedAudioSegments: [],
      segments: [],
      speechAnalysisStatus: 'NOT_ASSESSED',
      musicAnalysisStatus: 'NOT_ASSESSED',
      repeatedAudioStatus: 'NO_SIGNAL_DETECTED',
      detectors: {
        audio_silence_volume: { detectorName: 'ffmpeg_silence_and_volume', version: '1.0.0', status: 'NO_SIGNAL_DETECTED', executionDurationMs: 10 },
        audio_repeated_segments: { detectorName: 'subband_spectral_audio_fingerprint', version: '1.0.0', status: 'NO_SIGNAL_DETECTED', executionDurationMs: 10 },
      },
    };
    const emptyVideoStub: any = {
      scenesCount: 2,
      framesSampled: 3,
      hasSlideshowPattern: false,
      repeatedFootageSegments: [],
      templateRepetitions: [],
      averagePacingSeconds: 10,
      tempFramesDir: '',
      slideshowAnalysisStatus: 'NO_SIGNAL_DETECTED',
      repeatedFootageStatus: 'NO_SIGNAL_DETECTED',
      templateAnalysisStatus: 'NO_SIGNAL_DETECTED',
      detectors: {
        video_scene_cut: { detectorName: 'ffmpeg_scene_select', version: '1.0.0', status: 'DETECTED', executionDurationMs: 10 },
        video_repeated_footage: { detectorName: 'perceptual_hash_comparator', version: '1.0.0', status: 'NO_SIGNAL_DETECTED', executionDurationMs: 10 },
      },
    };

    // 19.1 Thumbnail OCR UNAVAILABLE -> ANALYSIS_UNAVAILABLE & non-LOW_RISK
    const thumbOcrFailMeta: any = {
      filename: 'thumb.jpg',
      originalSize: 120000,
      width: 1280,
      height: 720,
      aspectRatio: '16:9',
      isStandardAspect: true,
      format: 'mjpeg',
      meanLuminance: 120,
      visualAnalysisStatus: 'NOT_ASSESSED',
      ocrAnalysisStatus: 'ANALYSIS_UNAVAILABLE',
      extractedText: null,
      textDensityRatio: null,
      detectors: {
        thumbnail_ocr: {
          detectorName: 'local_ocr_adapter',
          version: '1.0.0',
          status: 'ANALYSIS_UNAVAILABLE',
          executionStatus: 'UNAVAILABLE',
          executionDurationMs: 5,
          failureReason: 'Configured TESSERACT_PATH not found',
        },
      },
    };
    const tlThumbFail = policyIntelligenceEngine.generateEvidenceTimeline({
      scanId: 'scan_thumb_ocr_fail',
      metadata: dummyMeta,
      scanMode: 'standard',
      audioResult: emptyAudioStub,
      videoResult: emptyVideoStub,
      thumbnailMetadata: thumbOcrFailMeta,
    });
    const repThumbFail = policyIntelligenceEngine.buildReport({
      scanId: 'scan_thumb_ocr_fail',
      metadata: dummyMeta,
      scanMode: 'standard',
      audioResult: emptyAudioStub,
      videoResult: emptyVideoStub,
      thumbnailMetadata: thumbOcrFailMeta,
    }, tlThumbFail);
    assert.strictEqual(repThumbFail.domainReports.thumbnail.status, 'ANALYSIS_UNAVAILABLE', '19.1a Thumbnail OCR failure yields ANALYSIS_UNAVAILABLE');
    assert.strictEqual(repThumbFail.domainReports.thumbnail.details?.visualOcrAssessed, false, '19.1b Thumbnail visualOcrAssessed is false on failure');
    assert(repThumbFail.overallRisk !== 'LOW_RISK', '19.1c Thumbnail OCR failure prevents misleading LOW_RISK');
    assert(tlThumbFail.some(t => t.type === 'thumbnail_ocr_unavailable'), '19.1d Timeline documents thumbnail_ocr_unavailable');

    // 19.2 Thumbnail OCR NO_SIGNAL_DETECTED & DETECTED honesty
    const thumbOcrCleanMeta: any = { ...thumbOcrFailMeta, ocrAnalysisStatus: 'NO_SIGNAL_DETECTED', detectors: { thumbnail_ocr: { detectorName: 'local_ocr_adapter', version: '1.0.0', status: 'NO_SIGNAL_DETECTED', executionDurationMs: 25 } } };
    const tlThumbClean = policyIntelligenceEngine.generateEvidenceTimeline({ scanId: 's_tc', metadata: dummyMeta, scanMode: 'standard', audioResult: emptyAudioStub, videoResult: emptyVideoStub, thumbnailMetadata: thumbOcrCleanMeta });
    const repThumbClean = policyIntelligenceEngine.buildReport({ scanId: 's_tc', metadata: dummyMeta, scanMode: 'standard', audioResult: emptyAudioStub, videoResult: emptyVideoStub, thumbnailMetadata: thumbOcrCleanMeta }, tlThumbClean);
    assert.strictEqual(repThumbClean.domainReports.thumbnail.status, 'NOT_ASSESSED', '19.2a NO_SIGNAL_DETECTED keeps thumbnail clickbait domain as NOT_ASSESSED');
    assert.strictEqual(repThumbClean.domainReports.thumbnail.details?.visualOcrAssessed, true, '19.2b NO_SIGNAL_DETECTED truthfully records visualOcrAssessed=true');

    const thumbOcrDetectedMeta: any = { ...thumbOcrFailMeta, ocrAnalysisStatus: 'DETECTED', extractedText: 'TUTORIAL GUIDE', textDensityRatio: 0.15, visualAnalysisStatus: 'REVIEW_RECOMMENDED', detectors: { thumbnail_ocr: { detectorName: 'local_ocr_adapter', version: '1.0.0', status: 'DETECTED', executionDurationMs: 25, confidence: 0.91 } } };
    const tlThumbDet = policyIntelligenceEngine.generateEvidenceTimeline({ scanId: 's_td', metadata: dummyMeta, scanMode: 'standard', audioResult: emptyAudioStub, videoResult: emptyVideoStub, thumbnailMetadata: thumbOcrDetectedMeta });
    const repThumbDet = policyIntelligenceEngine.buildReport({ scanId: 's_td', metadata: dummyMeta, scanMode: 'standard', audioResult: emptyAudioStub, videoResult: emptyVideoStub, thumbnailMetadata: thumbOcrDetectedMeta }, tlThumbDet);
    assert.strictEqual(repThumbDet.domainReports.thumbnail.details?.visualOcrAssessed, true, '19.2c DETECTED sets visualOcrAssessed=true');
    assert.strictEqual(repThumbDet.domainReports.thumbnail.details?.ocrAnalysisStatus, 'DETECTED', '19.2d DETECTED records ocrAnalysisStatus=DETECTED');

    // Helpers for deterministic perceptual fingerprints
    const makeVisualSig = (t: number, patternIdx: number): StoredVisualSignature => {
      const patterns = [
        ['00000000000000', 'ffffffffffffff'],
        ['f0f0f0f0f0f0f0', '0f0f0f0f0f0f0f'],
        ['aaaa5555aaaa55', '5555aaaa5555aa'],
        ['cccc3333cccc33', '3333cccc3333cc'],
        ['123456789abcde', 'edcba987654321'],
        ['89abcdef012345', '543210fedcba98'],
      ];
      const [hGrad, vGrad] = patterns[patternIdx % patterns.length];
      return {
        timestamp: t,
        hGrad,
        vGrad,
        meanY: 110 + (patternIdx * 17) % 100,
        stdDevY: 24,
        meanR: 90 + (patternIdx * 19) % 120,
        meanG: 100 + (patternIdx * 23) % 110,
        meanB: 120 + (patternIdx * 29) % 100,
      };
    };
    const makeAudioSig = (sec: number, seed: number): StoredAudioSignature => ({
      sec,
      duration: 2,
      rms: 500,
      zcr: 0.09,
      spectralProfile: Array.from({ length: 16 }, (_, i) =>
        parseFloat(Math.max(0.01, Math.sin((i + 1) * (seed + 1) * 0.7) + 1.1).toFixed(4))
      ),
    });
    const makeFpPair = (scanId: string, vis: StoredVisualSignature[], aud: StoredAudioSignature[], visVer = '1.0.0'): FingerprintRecord[] => [
      {
        id: `fp_vis_${scanId}`,
        scanId,
        userId: 'u_fp_test',
        fingerprintType: 'visual_dhash_sequence',
        algorithm: 'perceptual_hash_comparator',
        algorithmVersion: visVer,
        fingerprintHash: computeSha256Hex({
          type: 'visual_dhash_sequence',
          algorithm: 'perceptual_hash_comparator',
          algorithmVersion: visVer,
          signatures: vis,
        }),
        signatureCount: vis.length,
        payload: vis,
        provenance: 'test',
        sourceStage: 'Scene analysis',
        createdAt: '2026-06-05T10:00:00.000Z',
        updatedAt: '2026-06-05T10:00:00.000Z',
      },
      {
        id: `fp_aud_${scanId}`,
        scanId,
        userId: 'u_fp_test',
        fingerprintType: 'audio_spectral_sequence',
        algorithm: 'subband_spectral_audio_fingerprint',
        algorithmVersion: '1.0.0',
        fingerprintHash: computeSha256Hex({
          type: 'audio_spectral_sequence',
          algorithm: 'subband_spectral_audio_fingerprint',
          algorithmVersion: '1.0.0',
          signatures: aud,
        }),
        signatureCount: aud.length,
        payload: aud,
        provenance: 'test',
        sourceStage: 'Audio & transcript',
        createdAt: '2026-06-05T10:00:00.000Z',
        updatedAt: '2026-06-05T10:00:00.000Z',
      },
    ];

    const baseVisSeq = [makeVisualSig(0, 0), makeVisualSig(6, 1), makeVisualSig(12, 2), makeVisualSig(16, 3), makeVisualSig(22, 4), makeVisualSig(28, 5)];
    const baseAudSeq = [makeAudioSig(0, 1), makeAudioSig(6, 2), makeAudioSig(12, 3), makeAudioSig(16, 4), makeAudioSig(22, 5), makeAudioSig(28, 6)];
    const origFpBase = makeFpPair('base_fp', baseVisSeq, baseAudSeq);

    const fpBaselineReport: RiskReport = {
      ...baselineRepVisual,
      scanId: 'base_fp',
      topIssues: [
        {
          ...baselineRepVisual.topIssues[0],
          id: 'issue_fp_1',
          domain: 'video_audio',
          type: 'repeated_visual_footage',
          what: '🟡 Repeated Visual Footage (96% match)',
          where: '00:12–00:18',
          timestampSeconds: 12,
          policyArea: 'REUSED CONTENT',
          category: 'reused_content',
        },
      ],
    };
    const fpCleanRevReport: RiskReport = {
      ...fpBaselineReport,
      scanId: 'rev_fp',
      topIssues: [],
      detectors: {
        video_repeated_footage: { detectorName: 'perceptual_hash_comparator', version: '1.0.0', status: 'NO_SIGNAL_DETECTED', executionDurationMs: 80, confidence: 0.95 } as any,
      },
      domainReports: {
        ...fpBaselineReport.domainReports,
        video_audio: { domain: 'video_audio', domainLabel: 'V&A', status: 'NO_MAJOR_RISK_SIGNALS_DETECTED', summary: 'Clean', findingsCount: 0, confidence: 'HIGH', limitations: 'Clean' },
      },
    };
    const fpOrigScan = { status: 'COMPLETED', metadata: { ...dummyMeta, durationSeconds: 30, sha256: '1'.repeat(64) } };
    const fpRevScan30 = { status: 'COMPLETED', metadata: { ...dummyMeta, durationSeconds: 30, sha256: '2'.repeat(64) } };

    // 19.3 Re-encoded Identical (different SHA-256, identical visual/audio fingerprints) -> REJECTED
    const compReencoded = policyIntelligenceEngine.generateComparison(fpBaselineReport, fpCleanRevReport, {
      originalScanRecord: fpOrigScan,
      revisedScanRecord: fpRevScan30,
      originalFingerprints: origFpBase,
      revisedFingerprints: makeFpPair('rev_reenc', baseVisSeq, baseAudSeq),
    });
    assert.strictEqual(compReencoded.mediaIdentity?.fingerprintVerificationStatus, 'REENCODED_IDENTICAL', '19.3a Classifies re-encoded match as REENCODED_IDENTICAL');
    assert.strictEqual(compReencoded.resolvedIssues.length, 0, '19.3b Re-encoded identical media cannot verify resolution');
    assert(compReencoded.notVerifiedIssues!.some(i => i.includes('re-encoded identical')), '19.3c Explains re-encoded identical content');

    // 19.4a Shifted Timeline (+12s intro prepended): Persisting issue at 00:24–00:30 still matches baseline 00:12–00:18
    const shiftedVisPersist = [
      makeVisualSig(0, 5), // new intro frame
      ...baseVisSeq.map(v => ({ ...v, timestamp: v.timestamp + 12 })),
    ];
    const shiftedAudPersist = [
      makeAudioSig(0, 12),
      ...baseAudSeq.map(a => ({ ...a, sec: a.sec + 12 })),
    ];
    const compShiftPersist = policyIntelligenceEngine.generateComparison(
      fpBaselineReport,
      {
        ...fpBaselineReport,
        scanId: 'rev_shift_persist',
        topIssues: [
          {
            ...fpBaselineReport.topIssues[0],
            id: 'issue_shifted_persist',
            where: '00:24–00:30',
            timestampSeconds: 24,
          },
        ],
      },
      {
        originalScanRecord: fpOrigScan,
        revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, durationSeconds: 42, sha256: '3'.repeat(64) } },
        originalFingerprints: origFpBase,
        revisedFingerprints: makeFpPair('rev_shift_persist', shiftedVisPersist, shiftedAudPersist),
      }
    );
    assert.strictEqual(compShiftPersist.mediaIdentity?.detectedOffsetSeconds, 12, '19.4a Detects +12s temporal offset');
    assert.strictEqual(compShiftPersist.mediaIdentity?.fingerprintVerificationStatus, 'SHIFTED_ALIGNED', '19.4b Status is SHIFTED_ALIGNED');
    assert.strictEqual(compShiftPersist.remainingIssues.length, 1, '19.4c Persisting issue shifted by +12s matches baseline accurately');
    assert.strictEqual(compShiftPersist.resolvedIssues.length, 0, '19.4d Persisting shifted issue is not marked Resolved');

    // 19.4b Shifted Timeline (+12s intro) WITH localized fix in [24s..30s] -> RESOLVED
    const shiftedVisFixed = shiftedVisPersist.map(v =>
      v.timestamp >= 22 && v.timestamp <= 30
        ? { ...makeVisualSig(v.timestamp, 99), hGrad: '99998888777766', vGrad: '66777788889999', meanR: 250, meanG: 10, meanB: 10, meanY: 20 }
        : v
    );
    const compShiftFixed = policyIntelligenceEngine.generateComparison(fpBaselineReport, fpCleanRevReport, {
      originalScanRecord: fpOrigScan,
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, durationSeconds: 42, sha256: '4'.repeat(64) } },
      originalFingerprints: origFpBase,
      revisedFingerprints: makeFpPair('rev_shift_fixed', shiftedVisFixed, shiftedAudPersist),
    });
    assert.strictEqual(compShiftFixed.mediaIdentity?.detectedOffsetSeconds, 12, '19.4e Detects +12s offset on edited video');
    assert.strictEqual(compShiftFixed.resolvedIssues.length, 1, '19.4f Shifted media with localized edit inside defect window confirms Resolved');

    // 19.5 Targeted Excision (trimmed 12s-18s defect out of 30s -> 24s video where tail matches at 16s & 22s -> Wait: defect ends at 18s; test defect 14s-22s excised leaving 22s video where 24s & 28s tail aligns at 16s & 20s)
    const excisionBaseline: RiskReport = {
      ...fpBaselineReport,
      topIssues: [{ ...fpBaselineReport.topIssues[0], where: '00:14–00:22', timestampSeconds: 14 }],
    };
    const excusedRevVis = [
      makeVisualSig(0, 0),
      makeVisualSig(6, 1),
      makeVisualSig(12, 2),
      // suffix from 22s and 28s shifted earlier by 8s -> 14s and 20s
      makeVisualSig(14, 4),
      makeVisualSig(20, 5),
    ];
    const excusedRevAud = [
      makeAudioSig(0, 1),
      makeAudioSig(6, 2),
      makeAudioSig(12, 3),
      makeAudioSig(14, 5),
      makeAudioSig(20, 6),
    ];
    const compExcision = policyIntelligenceEngine.generateComparison(excisionBaseline, fpCleanRevReport, {
      originalScanRecord: fpOrigScan,
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, durationSeconds: 21, sha256: '5'.repeat(64) } },
      originalFingerprints: origFpBase,
      revisedFingerprints: makeFpPair('rev_excision', excusedRevVis, excusedRevAud),
    });
    assert.strictEqual(compExcision.resolvedIssues.length, 1, '19.5a Targeted excision confirmed when post-defect suffix aligns');

    // 19.6 Unrelated Revised Upload -> REJECTED
    const unrelatedVis = [0, 6, 12, 18, 24].map((t, idx) => ({
      timestamp: t,
      hGrad: 'ffffffffffffff',
      vGrad: '00000000000000',
      meanY: 10 + idx,
      stdDevY: 30,
      meanR: 10,
      meanG: 20,
      meanB: 200,
    }));
    const unrelatedAud = [0, 6, 12, 18, 24].map((sec) => ({
      sec,
      duration: 2,
      rms: 600,
      zcr: 0.25,
      spectralProfile: Array.from({ length: 16 }, (_, i) => (i === 0 ? 5.0 : 0.05)),
    }));
    const compUnrelated = policyIntelligenceEngine.generateComparison(fpBaselineReport, fpCleanRevReport, {
      originalScanRecord: fpOrigScan,
      revisedScanRecord: fpRevScan30,
      originalFingerprints: origFpBase,
      revisedFingerprints: makeFpPair('rev_unrel', unrelatedVis, unrelatedAud),
    });
    assert.strictEqual(compUnrelated.mediaIdentity?.fingerprintVerificationStatus, 'UNRELATED_MEDIA', '19.6a Unrelated upload classified as UNRELATED_MEDIA');
    assert.strictEqual(compUnrelated.resolvedIssues.length, 0, '19.6b Unrelated upload cannot resolve issue');
    assert(compUnrelated.notVerifiedIssues!.some(i => i.includes('unrelated')), '19.6c Reason identifies unrelated upload');

    // 19.7 Incompatible Fingerprint Version & Cross-Modal Divergence -> FAIL CLOSED
    const compIncompat = policyIntelligenceEngine.generateComparison(fpBaselineReport, fpCleanRevReport, {
      originalScanRecord: fpOrigScan,
      revisedScanRecord: fpRevScan30,
      originalFingerprints: origFpBase,
      revisedFingerprints: makeFpPair('rev_v2', baseVisSeq, baseAudSeq, '2.0.0'),
    });
    assert.strictEqual(compIncompat.mediaIdentity?.fingerprintVerificationStatus, 'INCOMPATIBLE_VERSION', '19.7a Detects INCOMPATIBLE_VERSION');
    assert.strictEqual(compIncompat.resolvedIssues.length, 0, '19.7b Incompatible fingerprint version blocks resolution');

    const compCrossModal = policyIntelligenceEngine.generateComparison(fpBaselineReport, fpCleanRevReport, {
      originalScanRecord: fpOrigScan,
      revisedScanRecord: fpRevScan30,
      originalFingerprints: origFpBase,
      revisedFingerprints: makeFpPair('rev_xmodal', unrelatedVis, baseAudSeq),
    });
    assert.strictEqual(compCrossModal.mediaIdentity?.fingerprintVerificationStatus, 'CROSS_MODAL_DIVERGENCE', '19.7c Detects CROSS_MODAL_DIVERGENCE');
    assert.strictEqual(compCrossModal.mediaIdentity?.crossModalDisagreement, true, '19.7d Sets crossModalDisagreement=true');
    assert.strictEqual(compCrossModal.resolvedIssues.length, 0, '19.7e Cross-modal divergence blocks automated resolution');

    // 19.8 Phase 1: Fingerprint Payload Cryptographic Integrity Hardening
    const validShaHex = 'a'.repeat(64);
    const validMediaFp: FingerprintRecord = {
      id: 'fp_sha_valid',
      scanId: 's_fp_int',
      userId: 'u_fp_test',
      fingerprintType: 'media_sha256',
      algorithm: 'sha256_container_digest',
      algorithmVersion: '1.0.0',
      fingerprintHash: validShaHex,
      signatureCount: 1,
      payload: { sha256: validShaHex },
      provenance: 'mediaInspector.ts:sha256',
      sourceStage: 'Media inspection',
      createdAt: '2026-06-05T10:00:00.000Z',
      updatedAt: '2026-06-05T10:00:00.000Z',
    };
    assert.strictEqual(verifyFingerprintPayloadIntegrity(validMediaFp).status, 'VERIFIED', '19.8a Valid media_sha256 passes integrity verification');
    assert.strictEqual(verifyFingerprintPayloadIntegrity(origFpBase[0]).status, 'VERIFIED', '19.8b Valid visual_dhash_sequence passes integrity verification');
    assert.strictEqual(verifyFingerprintPayloadIntegrity(origFpBase[1]).status, 'VERIFIED', '19.8c Valid audio_spectral_sequence passes integrity verification');

    // Single-field mutation inside visual payload -> HASH_MISMATCH + blocks resolution
    const tamperedVisFp: FingerprintRecord = {
      ...origFpBase[0],
      payload: (origFpBase[0].payload as StoredVisualSignature[]).map((s, idx) =>
        idx === 2 ? { ...s, meanY: s.meanY + 1 } : s
      ),
    };
    assert.strictEqual(verifyFingerprintPayloadIntegrity(tamperedVisFp).status, 'HASH_MISMATCH', '19.8d Single-field mutation in visual payload produces HASH_MISMATCH');

    const compTampered = policyIntelligenceEngine.generateComparison(excisionBaseline, fpCleanRevReport, {
      originalScanRecord: fpOrigScan,
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, durationSeconds: 21, sha256: '6'.repeat(64) } },
      originalFingerprints: [tamperedVisFp, origFpBase[1]],
      revisedFingerprints: makeFpPair('rev_excision_tamper', excusedRevVis, excusedRevAud),
    });
    assert.strictEqual(compTampered.mediaIdentity?.fingerprintVerificationStatus, 'MISSING_OR_CORRUPTED', '19.8e Tampered baseline visual fingerprint fails closed in evaluateFingerprintPair');
    assert.strictEqual(compTampered.resolvedIssues.length, 0, '19.8f Tampered fingerprint blocks issue resolution');

    // Single-field mutation inside audio payload -> HASH_MISMATCH
    const tamperedAudFp: FingerprintRecord = {
      ...origFpBase[1],
      payload: (origFpBase[1].payload as StoredAudioSignature[]).map((s, idx) =>
        idx === 0 ? { ...s, spectralProfile: [s.spectralProfile[0] + 0.01, ...s.spectralProfile.slice(1)] } : s
      ),
    };
    assert.strictEqual(verifyFingerprintPayloadIntegrity(tamperedAudFp).status, 'HASH_MISMATCH', '19.8g Single-field mutation in audio payload produces HASH_MISMATCH');

    // Missing hash -> UNVERIFIED_MISSING_HASH
    const missingHashFp: FingerprintRecord = { ...origFpBase[0], fingerprintHash: '' };
    assert.strictEqual(verifyFingerprintPayloadIntegrity(missingHashFp).status, 'UNVERIFIED_MISSING_HASH', '19.8h Missing hash produces UNVERIFIED_MISSING_HASH');
    const evalMissingHash = evaluateFingerprintPair([missingHashFp, origFpBase[1]], makeFpPair('rev_m', baseVisSeq, baseAudSeq));
    assert.strictEqual(evalMissingHash.status, 'MISSING_OR_CORRUPTED', '19.8i Missing hash fails closed in matching');
    assert.strictEqual(evalMissingHash.payloadIntegrityVerified, false, '19.8j payloadIntegrityVerified=false on missing hash');

    // Malformed / unhashed legacy hash -> HASH_MISMATCH (never trusted as verified)
    const malformedHashFp: FingerprintRecord = { ...origFpBase[0], fingerprintHash: 'legacy_vis_unhashed' };
    assert.strictEqual(verifyFingerprintPayloadIntegrity(malformedHashFp).status, 'HASH_MISMATCH', '19.8k Malformed non-SHA256 hash produces HASH_MISMATCH');

    // Unsupported version -> UNSUPPORTED_VERSION + INCOMPATIBLE_VERSION
    const unsupportedVerFp: FingerprintRecord = {
      ...origFpBase[0],
      algorithmVersion: '99.0.0',
      fingerprintHash: computeSha256Hex({
        type: 'visual_dhash_sequence',
        algorithm: origFpBase[0].algorithm,
        algorithmVersion: '99.0.0',
        signatures: origFpBase[0].payload,
      }),
    };
    assert.strictEqual(verifyFingerprintPayloadIntegrity(unsupportedVerFp).status, 'UNSUPPORTED_VERSION', '19.8l Unsupported version produces UNSUPPORTED_VERSION');

    // Null / corrupted payload / wrong count / extra injected property -> INVALID_PAYLOAD or HASH_MISMATCH
    assert.strictEqual(verifyFingerprintPayloadIntegrity({ ...origFpBase[0], payload: undefined }).status, 'INVALID_PAYLOAD', '19.8m Missing/null visual payload produces INVALID_PAYLOAD');
    assert.strictEqual(verifyFingerprintPayloadIntegrity({ ...validMediaFp, payload: undefined }).status, 'INVALID_PAYLOAD', '19.8n Missing media_sha256 payload produces INVALID_PAYLOAD');
    assert.strictEqual(
      verifyFingerprintPayloadIntegrity({ ...origFpBase[0], signatureCount: origFpBase[0].signatureCount + 1 }).status,
      'INVALID_PAYLOAD',
      '19.8o Mismatched signatureCount produces INVALID_PAYLOAD'
    );
    assert.strictEqual(
      verifyFingerprintPayloadIntegrity({
        ...origFpBase[0],
        payload: (origFpBase[0].payload as any[]).map((s, i) => (i === 0 ? { ...s, extraKey: 1 } : s)),
      }).status,
      'INVALID_PAYLOAD',
      '19.8p Unexpected key in signature payload fails schema validation cleanly'
    );

    // Deterministic SQLite canonical round-trip & direct SQL tamper test (isolated temp DB)
    const fpTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vr_fp_integrity_'));
    const fpDbPath = path.join(fpTempDir, 'fp_integrity_test.db');
    const prevTestRun = process.env.VIDEORISK_TEST_RUN;
    process.env.VIDEORISK_TEST_RUN = 'true';
    const fpRepo = new SqliteStorageRepository(fpDbPath, { ...process.env, VIDEORISK_TEST_RUN: 'true', TEST_DATABASE_PATH: fpDbPath });
    try {
      const fpUser = await fpRepo.users.createUser(`fp_int_${Date.now()}@test.com`, 'h', 's', 10, 'creator');
      await fpRepo.scans.createScan({
        id: 'scan_fp_sqlite_1',
        userId: fpUser.id,
        videoTitle: 'FP Integrity SQLite',
        videoFilename: 'fp.mp4',
        videoPath: '/tmp/fp.mp4',
        scanMode: 'standard',
        status: 'COMPLETED',
        currentStage: 'Risk report',
        completedStages: ['Upload'],
        creditsUsed: 0,
        createdAt: new Date().toISOString(),
      });
      await fpRepo.fingerprints.saveFingerprints(
        'scan_fp_sqlite_1',
        [
          {
            scanId: 'scan_fp_sqlite_1',
            userId: fpUser.id,
            fingerprintType: 'visual_dhash_sequence',
            algorithm: 'perceptual_hash_comparator',
            algorithmVersion: '1.0.0',
            fingerprintHash: computeCanonicalFingerprintHash({
              fingerprintType: 'visual_dhash_sequence',
              algorithm: 'perceptual_hash_comparator',
              algorithmVersion: '1.0.0',
              payload: baseVisSeq,
            })!,
            signatureCount: baseVisSeq.length,
            payload: baseVisSeq,
            provenance: 'test',
            sourceStage: 'Scene analysis',
          },
          {
            scanId: 'scan_fp_sqlite_1',
            userId: fpUser.id,
            fingerprintType: 'audio_spectral_sequence',
            algorithm: 'subband_spectral_audio_fingerprint',
            algorithmVersion: '1.0.0',
            fingerprintHash: computeCanonicalFingerprintHash({
              fingerprintType: 'audio_spectral_sequence',
              algorithm: 'subband_spectral_audio_fingerprint',
              algorithmVersion: '1.0.0',
              payload: baseAudSeq,
            })!,
            signatureCount: baseAudSeq.length,
            payload: baseAudSeq,
            provenance: 'test',
            sourceStage: 'Audio & transcript',
          },
        ],
        { systemBypass: true }
      );
      const roundTripped = await fpRepo.fingerprints.getFingerprintsByScan('scan_fp_sqlite_1', fpUser.id);
      assert.strictEqual(roundTripped.length, 2, '19.8q SQLite round-trip returns both fingerprints');
      assert(roundTripped.every((r) => r.integrityVerified === true && r.integrityStatus === 'VERIFIED'), '19.8r SQLite round-trip verifies canonical fingerprint hashes');

      // Simulate silent DB payload tampering
      const mutatedPayload = JSON.stringify(baseVisSeq.map((v, i) => (i === 0 ? { ...v, meanR: v.meanR + 2 } : v)));
      fpRepo.db.prepare("UPDATE video_fingerprints SET payload_json = ? WHERE scan_id = ? AND fingerprint_type = 'visual_dhash_sequence'").run(mutatedPayload, 'scan_fp_sqlite_1');
      const tamperedRead = await fpRepo.fingerprints.getFingerprintsByScan('scan_fp_sqlite_1', fpUser.id);
      const visRead = tamperedRead.find((r) => r.fingerprintType === 'visual_dhash_sequence')!;
      assert.strictEqual(visRead.integrityVerified, false, '19.8s Direct SQL payload mutation flips integrityVerified=false');
      assert.strictEqual(visRead.integrityStatus, 'HASH_MISMATCH', '19.8t Direct SQL payload mutation reports HASH_MISMATCH');

      const postDbTamperEval = evaluateFingerprintPair(tamperedRead, roundTripped);
      assert.strictEqual(postDbTamperEval.status, 'MISSING_OR_CORRUPTED', '19.8u SQL-tampered fingerprint is rejected by matcher');
    } finally {
      await fpRepo.close();
      fs.rmSync(fpTempDir, { recursive: true, force: true });
      if (prevTestRun === undefined) delete process.env.VIDEORISK_TEST_RUN;
      else process.env.VIDEORISK_TEST_RUN = prevTestRun;
    }

    // 19.9 Phase 4: Matching Edge-Case Hardening Regression Tests
    // 19.9a Partial Defect Removal (retains >=35% and >=2 core frames inside [12..20]) -> refuses Resolved
    const denseOrigVis: StoredVisualSignature[] = Array.from({ length: 16 }, (_, sec) => makeVisualSig(sec * 2, sec + 10));
    const denseOrigAud: StoredAudioSignature[] = Array.from({ length: 16 }, (_, sec) => makeAudioSig(sec * 2, sec + 10));
    const denseDefectBaseline: RiskReport = {
      ...fpBaselineReport,
      topIssues: [{ ...fpBaselineReport.topIssues[0], where: '00:12–00:20', timestampSeconds: 12 }],
    };
    // Keep 3 of 5 core frames in [12..20] (12, 14, 16) and replace 18, 20 with new content
    const partialEditVis = denseOrigVis.map((v) =>
      v.timestamp === 18 || v.timestamp === 20
        ? { ...v, hGrad: '00112233445566', vGrad: '66554433221100', meanR: 240, meanG: 15, meanB: 15 }
        : v
    );
    const compPartialEdge = policyIntelligenceEngine.generateComparison(denseDefectBaseline, fpCleanRevReport, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, durationSeconds: 32, sha256: '7'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, durationSeconds: 32, sha256: '8'.repeat(64) } },
      originalFingerprints: makeFpPair('orig_dense', denseOrigVis, denseOrigAud),
      revisedFingerprints: makeFpPair('rev_partial_edge', partialEditVis, denseOrigAud),
    });
    assert.strictEqual(compPartialEdge.resolvedIssues.length, 0, '19.9a Partial defect removal refuses Resolved');

    // 19.9b Flat/Black Fade Frame Inflation & All-Flat + Silent Fail-Closed
    const blackFade = (t: number): StoredVisualSignature => ({
      timestamp: t,
      hGrad: '00000000000000',
      vGrad: '00000000000000',
      meanY: 2,
      stdDevY: 0.4,
      meanR: 2,
      meanG: 2,
      meanB: 2,
    });
    const flatFadeOrigVis = [blackFade(0), blackFade(2), makeVisualSig(4, 1), makeVisualSig(6, 2), makeVisualSig(8, 3)];
    const flatFadeRevVis = [
      blackFade(0),
      blackFade(2),
      { ...makeVisualSig(4, 1), hGrad: 'ffffffffffffff', vGrad: '00000000000000', meanR: 250, meanG: 5, meanB: 5 },
      { ...makeVisualSig(6, 2), hGrad: 'ffffffffffffff', vGrad: '00000000000000', meanR: 250, meanG: 5, meanB: 5 },
      { ...makeVisualSig(8, 3), hGrad: 'ffffffffffffff', vGrad: '00000000000000', meanR: 250, meanG: 5, meanB: 5 },
    ];
    const evalFlatInflation = evaluateFingerprintPair(
      makeFpPair('flat_o', flatFadeOrigVis, denseOrigAud.slice(0, 5)),
      makeFpPair('flat_r', flatFadeRevVis, unrelatedVis.slice(0, 5).map((_, idx) => ({ sec: idx * 2, duration: 2, rms: 600, zcr: 0.25, spectralProfile: Array.from({ length: 16 }, (__, k) => (k === 0 ? 5 : 0.05)) })))
    );
    assert(
      evalFlatInflation.status === 'UNRELATED_MEDIA' && (evalFlatInflation.visualMatchedRatio ?? 0) <= 0.15,
      `19.9b Flat black fade frames do not inflate unrelated upload (status=${evalFlatInflation.status}, vis=${evalFlatInflation.visualMatchedRatio})`
    );
    const silentAud = [0, 2, 4].map((sec) => ({ sec, duration: 2, rms: 10, zcr: 0.01, spectralProfile: Array(16).fill(0) }));
    const evalAllFlatSilent = evaluateFingerprintPair(
      makeFpPair('allflat_o', [0, 2, 4].map(blackFade), silentAud),
      makeFpPair('allflat_r', [0, 2, 4].map(blackFade), silentAud)
    );
    assert.strictEqual(evalAllFlatSilent.status, 'MISSING_OR_CORRUPTED', '19.9c All-flat + silent upload fails closed as MISSING_OR_CORRUPTED');

    // 19.9d Short-Clip Math.min Coverage Guard (20 baseline frames vs 4 matching frames = 20% coverage -> NOT REENCODED_IDENTICAL)
    const longVis20 = Array.from({ length: 20 }, (_, i) => makeVisualSig(i * 2, i + 20));
    const longAud20 = Array.from({ length: 20 }, (_, i) => makeAudioSig(i * 2, i + 20));
    const shortSnippetVis4 = longVis20.slice(0, 4);
    const shortSnippetAud4 = longAud20.slice(0, 4);
    const evalShortSnippet = evaluateFingerprintPair(
      makeFpPair('long_o', longVis20, longAud20),
      makeFpPair('short_r', shortSnippetVis4, shortSnippetAud4)
    );
    assert.notStrictEqual(
      evalShortSnippet.status,
      'REENCODED_IDENTICAL',
      `19.9d Short-clip snippet with 20% timeline coverage cannot be classified REENCODED_IDENTICAL (got ${evalShortSnippet.status})`
    );

    // 19.9e Insufficient Sample Coverage (<2 visual frames and <2 active audio chunks) -> fails closed
    const evalSingleFrame = evaluateFingerprintPair(
      makeFpPair('one_o', [makeVisualSig(0, 1)], [silentAud[0], silentAud[1]]),
      makeFpPair('one_r', [makeVisualSig(0, 1)], [silentAud[0], silentAud[1]])
    );
    assert.strictEqual(evalSingleFrame.status, 'MISSING_OR_CORRUPTED', '19.9e Single-frame + silent audio fails closed due to insufficient coverage');

    // 19.9f Audio Branch Surrounding Context Mismatch -> refuses Resolved
    const mockFpForAudioContext = evaluateFingerprintPair(
      makeFpPair('aud_ctx_o', denseOrigVis.slice(0, 8), denseOrigAud.slice(0, 8)),
      makeFpPair('aud_ctx_r', denseOrigVis.slice(0, 8), denseOrigAud.slice(0, 8))
    );
    const audioContextMismatchAssess = assessIssueResolutionWithFingerprints({
      fpResult: {
        ...mockFpForAudioContext,
        status: 'VERIFIED_EDIT_ALIGNED',
        visualMatchedRatio: 0.3,
        audioMatchedRatio: 0.25,
        revAudioSigs: denseOrigAud.slice(0, 8).map((a) => ({
          ...a,
          spectralProfile: Array.from({ length: 16 }, (_, k) => (k === 15 ? 4.5 : 0.02)),
        })),
      },
      findingModality: 'audio',
      findingStart: 6,
      findingEnd: 10,
      origDuration: 16,
      revDuration: 16,
    });
    assert.strictEqual(audioContextMismatchAssess.verifiable, false, '19.9f Audio branch refuses resolution when surrounding audio and visual context mismatch');

    // 19.9g Speed-Warped / Split-Edited Residual Defect Cluster -> refuses Resolved
    const warpOrigVis: StoredVisualSignature[] = [
      makeVisualSig(0, 1),
      makeVisualSig(2, 2),
      makeVisualSig(4, 3),
      makeVisualSig(10, 10),
      makeVisualSig(12, 11),
      makeVisualSig(14, 12),
      makeVisualSig(16, 13),
      makeVisualSig(22, 20),
      makeVisualSig(24, 21),
    ];
    // Prefix [0..4] stays at [0..4], suffix [22..24] moves after partial compression, defect cluster [10..16] compressed to [26, 28, 30, 32] (shifted outside window!)
    const warpRevVis: StoredVisualSignature[] = [
      makeVisualSig(0, 1),
      makeVisualSig(2, 2),
      makeVisualSig(4, 3),
      { ...makeVisualSig(10, 90), hGrad: 'abcdef01234567', vGrad: '76543210fedcba', meanR: 120, meanG: 120, meanB: 10 },
      { ...makeVisualSig(12, 91), hGrad: '123456789abcde', vGrad: 'edcba987654321', meanR: 110, meanG: 130, meanB: 10 },
      makeVisualSig(22, 20),
      makeVisualSig(24, 21),
      makeVisualSig(27, 10),
      makeVisualSig(29, 11),
      makeVisualSig(31, 12),
      makeVisualSig(33, 13),
    ];
    const warpBaselineReport: RiskReport = {
      ...fpBaselineReport,
      topIssues: [{ ...fpBaselineReport.topIssues[0], where: '00:10–00:16', timestampSeconds: 10 }],
    };
    const compWarpedCluster = policyIntelligenceEngine.generateComparison(warpBaselineReport, fpCleanRevReport, {
      originalScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, durationSeconds: 26, sha256: '9'.repeat(64) } },
      revisedScanRecord: { status: 'COMPLETED', metadata: { ...dummyMeta, durationSeconds: 34, sha256: 'a'.repeat(64) } },
      originalFingerprints: makeFpPair('warp_o', warpOrigVis, denseOrigAud.slice(0, 9)),
      revisedFingerprints: makeFpPair('warp_r', warpRevVis, denseOrigAud.slice(0, 11)),
    });
    assert.strictEqual(compWarpedCluster.resolvedIssues.length, 0, '19.9g Shifted/split-edited defect cluster is detected and blocks false resolution');

    // 19.10 Phase 5: Evidence Integrity V2 Coverage + V1 Backward Compatibility
    const evTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vr_ev_v2_'));
    const evDbPath = path.join(evTempDir, 'ev_v2_test.db');
    const prevTestRunEv = process.env.VIDEORISK_TEST_RUN;
    process.env.VIDEORISK_TEST_RUN = 'true';
    const evRepo = new SqliteStorageRepository(evDbPath, {
      ...process.env,
      VIDEORISK_TEST_RUN: 'true',
      TEST_DATABASE_PATH: evDbPath,
    });
    try {
      assert.strictEqual(EVIDENCE_INTEGRITY_HASH_VERSION, 2, '19.10a Default evidence integrity hash version is 2');
      const evUser = await evRepo.users.createUser(`ev_v2_${Date.now()}@test.com`, 'h', 's', 10, 'creator');
      await evRepo.scans.createScan({
        id: 'scan_ev_v2_1',
        userId: evUser.id,
        videoTitle: 'EV V2 SQLite',
        videoFilename: 'ev2.mp4',
        videoPath: '/tmp/ev2.mp4',
        scanMode: 'standard',
        status: 'COMPLETED',
        currentStage: 'Risk report',
        completedStages: ['Upload'],
        creditsUsed: 0,
        createdAt: new Date().toISOString(),
      });

      const v2Item: EvidenceItem = {
        id: 'ev_v2_item_1',
        scanId: 'scan_ev_v2_1',
        domain: 'video_audio',
        timestampStart: 5,
        timestampEnd: 11,
        timestampLabel: '00:05–00:11',
        assetLocation: '/uploads/ev2.mp4',
        frameThumbnailUrl: '/uploads/frames/scan_ev_v2_1/frame_05.png',
        type: 'repeated_visual_footage',
        category: 'reused_content',
        severity: 'warning',
        confidence: 0.88,
        confidenceLevel: 'HIGH',
        uncertaintyReason: 'NONE',
        evidenceStatus: 'VERIFIED',
        provenance: 'videoProcessor.ts:perceptual_hash_comparator',
        source: 'video_analyzer',
        label: 'Repeated segment',
        details: 'Repeated visual segment detected between 00:05 and 00:11.',
        contextualInterpretation: 'Verify transformative commentary overlays.',
        limitations: 'Standard sampling interval 1s.',
        recommendedAction: 'Replace repeated segment with original b-roll.',
      };

      await evRepo.evidence.saveEvidence('scan_ev_v2_1', [v2Item], { systemBypass: true });
      const cleanV2Rows = await evRepo.evidence.getEvidenceForUser('scan_ev_v2_1', evUser.id);
      assert.strictEqual(cleanV2Rows.length, 1, '19.10b SQLite persists V2 evidence row');
      assert.strictEqual(cleanV2Rows[0].integrityVerified, true, '19.10c V2 evidence passes integrity verification');
      assert.strictEqual(cleanV2Rows[0].integrityHashVersion, 2, '19.10d Persisted V2 evidence reports version 2');

      // Test V1 backward compatibility (null metadata version and explicit integrityHashVersion = 1)
      const v1LegacyItem: EvidenceItem = {
        ...v2Item,
        id: 'ev_v1_legacy_item',
      };
      const v1LegacyRecord = {
        ...v1LegacyItem,
        stage: deriveEvidenceStage(v1LegacyItem),
        integritySha256: computeEvidenceIntegritySha256V1(v1LegacyItem),
        integrityHashVersion: null,
        metadataJson: undefined,
      };
      const v1NullEval = evaluateEvidenceIntegrity(v1LegacyRecord, { expectedScanId: 'scan_ev_v2_1' });
      assert(v1NullEval.integrityVerified === true && v1NullEval.integrityHashVersion === 1, '19.10e Legacy V1 evidence with null metadata version verifies cleanly');

      const v1ExplicitEval = evaluateEvidenceIntegrity({
        ...v1LegacyRecord,
        metadataJson: buildCanonicalEvidenceMetadataJson(v2Item, 1),
      });
      assert(v1ExplicitEval.integrityVerified === true && v1ExplicitEval.integrityHashVersion === 1, '19.10f Legacy V1 evidence with integrityHashVersion=1 verifies cleanly');

      const unsupportedVerEval = evaluateEvidenceIntegrity({
        ...cleanV2Rows[0],
        metadataJson: { ...(cleanV2Rows[0].metadataJson || {}), integrityHashVersion: 3 },
      });
      assert(unsupportedVerEval.integrityVerified === false && unsupportedVerEval.integrityStatus === 'TAMPERED_OR_HASH_MISMATCH', '19.10g Unsupported integrityHashVersion=3 fails closed');

      // Test tampering each V2-protected field in SQLite triggers TAMPERED_OR_HASH_MISMATCH
      const origRow = evRepo.db
        .prepare('SELECT stage, data_json, metadata_json, integrity_sha256 FROM evidence WHERE id = ?')
        .get('ev_v2_item_1') as { stage: string; data_json: string; metadata_json: string; integrity_sha256: string };
      const origData = JSON.parse(origRow.data_json);
      const origMeta = JSON.parse(origRow.metadata_json);

      const v2TamperMutations: Array<{ label: string; col: 'data_json' | 'stage' | 'metadata_json'; val: string }> = [
        { label: 'assetLocation', col: 'data_json', val: JSON.stringify({ ...origData, assetLocation: '/uploads/other.mp4' }) },
        { label: 'frameThumbnailUrl', col: 'data_json', val: JSON.stringify({ ...origData, frameThumbnailUrl: '/uploads/frames/spoof.png' }) },
        { label: 'limitations', col: 'data_json', val: JSON.stringify({ ...origData, limitations: 'TAMPERED LIMITATIONS' }) },
        { label: 'contextualInterpretation', col: 'data_json', val: JSON.stringify({ ...origData, contextualInterpretation: 'TAMPERED CONTEXT' }) },
        { label: 'recommendedAction', col: 'data_json', val: JSON.stringify({ ...origData, recommendedAction: 'TAMPERED ACTION' }) },
        { label: 'stage', col: 'stage', val: 'Audio & transcript' },
        { label: 'metadataJson', col: 'metadata_json', val: JSON.stringify({ ...origMeta, severity: 'high' }) },
        { label: 'downgradeVersion1', col: 'metadata_json', val: JSON.stringify({ ...origMeta, integrityHashVersion: 1 }) },
      ];

      for (const mut of v2TamperMutations) {
        evRepo.db.prepare(`UPDATE evidence SET ${mut.col} = ? WHERE id = ?`).run(mut.val, 'ev_v2_item_1');
        const readAfterMut = (await evRepo.evidence.getEvidenceForUser('scan_ev_v2_1', evUser.id))[0];
        assert(
          readAfterMut.integrityVerified === false && readAfterMut.integrityStatus === 'TAMPERED_OR_HASH_MISMATCH',
          `19.10h V2 detects tampering of ${mut.label} (status=${readAfterMut.integrityStatus})`
        );
        // Restore baseline row before next mutation assertion
        evRepo.db
          .prepare('UPDATE evidence SET stage = ?, data_json = ?, metadata_json = ?, integrity_sha256 = ? WHERE id = ?')
          .run(origRow.stage, origRow.data_json, origRow.metadata_json, origRow.integrity_sha256, 'ev_v2_item_1');
      }
      // Also test explicit V2 direct hash helper sanity
      assert.strictEqual(
        computeEvidenceIntegritySha256V2(v2Item, { stage: origRow.stage, metadataJson: origMeta }),
        origRow.integrity_sha256,
        '19.10i computeEvidenceIntegritySha256V2 matches persisted SQLite V2 hash'
      );
    } finally {
      await evRepo.close();
      fs.rmSync(evTempDir, { recursive: true, force: true });
      if (prevTestRunEv === undefined) delete process.env.VIDEORISK_TEST_RUN;
      else process.env.VIDEORISK_TEST_RUN = prevTestRunEv;
    }

    console.log('  ✅ PASS: Case 19: Thumbnail OCR domain honesty, fingerprint edge cases & Evidence Integrity V1/V2 verified');

    console.log('\n======================================================');
    console.log('✅ ALL EVIDENCE INTEGRITY & REGRESSION TESTS PASSED');
    console.log('======================================================');
  } finally {
    server.close();
    await cleanupScans();
  }
}

// Auto-run if executed directly via tsx
if (import.meta.url === `file://${process.argv[1]}`) {
  runEvidenceIntegrityRegressionTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Evidence integrity regression tests failed:', err);
      process.exit(1);
    });
}
