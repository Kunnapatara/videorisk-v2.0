import assert from 'assert';
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { enforceTestDatabaseIsolation } from '../src/server/storage/testIsolation';
import type { FingerprintRecord, ReScanComparison, RiskReport, ScanJob } from '../src/types';

process.env.VIDEORISK_TEST_RUN = 'true';
enforceTestDatabaseIsolation();

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function runFfmpeg(args: string[]): void {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    stdio: 'pipe',
    timeout: 60000,
  });
}

function generateSegmentClip(
  outPath: string,
  videoFilter: string,
  audioExpr: string,
  durationSeconds: number
): void {
  runFfmpeg([
    '-f', 'lavfi',
    '-i', videoFilter,
    '-f', 'lavfi',
    '-i', `aevalsrc=${audioExpr}:s=44100:d=${durationSeconds}`,
    '-t', String(durationSeconds),
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', '44100',
    '-ac', '1',
    '-movflags', '+faststart',
    outPath,
  ]);
}

function concatSegments(segmentPaths: string[], outPath: string): void {
  const args: string[] = [];
  for (const p of segmentPaths) {
    args.push('-i', p);
  }
  const n = segmentPaths.length;
  const filterInputs = segmentPaths.map((_, idx) => `[${idx}:v][${idx}:a]`).join('');
  args.push(
    '-filter_complex',
    `${filterInputs}concat=n=${n}:v=1:a=1[v][a]`,
    '-map', '[v]',
    '-map', '[a]',
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', '44100',
    '-ac', '1',
    '-movflags', '+faststart',
    outPath
  );
  runFfmpeg(args);
}

export interface RealMediaScenarioObservation {
  scenario: string;
  scanId: string;
  fileSha256: string;
  durationSeconds: number;
  fingerprintRecords: number;
  allFingerprintsVerified: boolean;
  fingerprintStatus: string;
  visualMatchedRatio: number | null;
  audioMatchedRatio: number | null;
  detectedOffsetSeconds: number | undefined;
  topIssuesCount: number;
  resolvedIssues: string[];
  remainingIssues: string[];
  newIssues: string[];
  notVerifiedIssues: string[];
  detectionHistoryStatuses: string[];
}

export async function runRealMediaRescanE2ETests(): Promise<RealMediaScenarioObservation[]> {
  console.log('\n======================================================');
  console.log('--- REAL-MEDIA FFMPEG RE-SCAN E2E VERIFICATION ---');
  console.log('Full JobOrchestrator + SQLite + /usr/bin/ffmpeg + /usr/bin/ffprobe');
  console.log('======================================================');

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vr_real_rescan_e2e_'));
  const isolatedDbPath = path.join(workDir, 'e2e_rescan.db');
  const prevStorePath = process.env.STORE_PATH;
  process.env.STORE_PATH = path.join(workDir, 'nonexistent_store.json');
  let repo: any = null;

  try {
    const { SqliteStorageRepository } = await import('../src/server/storage/sqliteStorage');
    const { JobOrchestrator } = await import('../src/server/pipeline/jobOrchestrator');
    const { verifyFingerprintPayloadIntegrity } = await import('../src/server/services/intelligenceRepositoryService');
    const { compareFrameSignatures } = await import('../src/server/intelligence/fingerprintMatcher');

    repo = new SqliteStorageRepository(isolatedDbPath, {
      ...process.env,
      VIDEORISK_TEST_RUN: 'true',
      TEST_DATABASE_PATH: isolatedDbPath,
      DATABASE_PATH: isolatedDbPath,
    });
    const orchestrator = new JobOrchestrator(repo, false);

    // 1. Generate genuine H.264 + AAC building-block clips via FFmpeg
    const segA = path.join(workDir, 'segA.mp4');
    const segB = path.join(workDir, 'segB.mp4');
    const segC = path.join(workDir, 'segC.mp4');
    const segX = path.join(workDir, 'segX.mp4');
    const segU = path.join(workDir, 'segU.mp4');
    const segPartial = path.join(workDir, 'segPartial.mp4');

    console.log('[1. Generating genuine FFmpeg MP4 fixtures...]');
    // Distinct dynamic textured visual scenes + multi-harmonic amplitude-modulated audio
    // Using dynamic motion/zoom prevents intra-clip self-matches within a single 6s segment
    generateSegmentClip(
      segA,
      'mandelbrot=size=640x360:rate=25:maxiter=45:start_scale=2.2:end_scale=1.9:end_pts=6,trim=duration=6,format=yuv420p',
      '0.35*(sin(2*PI*320*t)+0.8*sin(2*PI*1600*t))*(0.7+0.3*sin(2*PI*2*t))',
      6
    );
    generateSegmentClip(
      segB,
      'life=s=640x360:rate=25:mold=8:ratio=0.25:seed=101:life_color=cyan:death_color=blue,trim=duration=6,format=yuv420p',
      '0.35*(sin(2*PI*620*t)+0.8*sin(2*PI*2600*t))*(0.7+0.3*sin(2*PI*3*t))',
      6
    );
    generateSegmentClip(
      segC,
      'cellauto=s=640x360:rate=25:rule=30:seed=303:scroll=1,trim=duration=6,format=yuv420p',
      '0.35*(sin(2*PI*180*t)+0.8*sin(2*PI*950*t)+0.5*sin(2*PI*3200*t))*(0.7+0.3*sin(2*PI*5*t))',
      6
    );
    generateSegmentClip(
      segX,
      'cellauto=s=640x360:rate=25:rule=126:seed=777:scroll=1,hue=h=90,trim=duration=6,format=yuv420p',
      '0.35*(sin(2*PI*510*t)+0.8*sin(2*PI*2100*t))*(0.7+0.3*sin(2*PI*7*t))',
      6
    );
    generateSegmentClip(
      segU,
      'cellauto=s=640x360:rate=25:rule=110:seed=999:scroll=1,hue=h=140,trim=duration=24,format=yuv420p',
      '0.35*(sin(2*PI*840*t)+0.8*sin(2*PI*3450*t))*(0.6+0.4*sin(2*PI*6*t))',
      24
    );

    const baselinePath = path.join(workDir, 'baseline_original.mp4');
    concatSegments([segA, segB, segA, segC], baselinePath); // 24s; [12..18s] repeats [0..6s]

    const scenarioAPath = path.join(workDir, 'scenario_a_reencoded.mp4');
    runFfmpeg([
      '-i', baselinePath,
      '-vf', 'scale=640:360',
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '28',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '96k',
      '-ar', '44100',
      '-ac', '1',
      '-movflags', '+faststart',
      scenarioAPath,
    ]);

    const scenarioBPath = path.join(workDir, 'scenario_b_intro_prepend.mp4');
    concatSegments([segX, segA, segB, segA, segC], scenarioBPath); // 30s (+6s shift)

    const scenarioCPath = path.join(workDir, 'scenario_c_excised.mp4');
    concatSegments([segA, segB, segC], scenarioCPath); // 18s (repeated [12..18s] removed)

    // Partial removal fixture: shorten repeated [12..18s] slightly (e.g. cut 2s, keep 4s of repeated clip)
    runFfmpeg([
      '-i', segA,
      '-t', '4',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '20',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '128k',
      segPartial,
    ]);

    const scenarioDPath = segU;

    const scenarioEPath = path.join(workDir, 'scenario_e_partial.mp4');
    concatSegments([segA, segB, segPartial, segC], scenarioEPath); // 22s (only 2s trimmed from 6s repeated segment)

    const scenarioFPath = path.join(workDir, 'scenario_f_speed_1_2x.mp4');
    runFfmpeg([
      '-i', baselinePath,
      '-vf', 'setpts=PTS/1.2',
      '-af', 'atempo=1.2',
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '22',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-ar', '44100',
      '-ac', '1',
      '-movflags', '+faststart',
      scenarioFPath,
    ]);

    const user = await repo.users.createUser(
      `e2e_rescan_${Date.now()}@videorisk.test`,
      'hash',
      'salt',
      100,
      'pro'
    );

    const runPipelineScan = async (params: {
      scanId: string;
      videoPath: string;
      title: string;
      parentScanId?: string;
    }): Promise<{
      scan: ScanJob;
      report: RiskReport;
      fingerprints: FingerprintRecord[];
      comparison: ReScanComparison | null;
      history: any[];
    }> => {
      const scanJob: ScanJob = {
        id: params.scanId,
        userId: user.id,
        videoTitle: params.title,
        videoFilename: path.basename(params.videoPath),
        videoPath: params.videoPath,
        scanMode: 'standard',
        status: 'QUEUED',
        currentStage: 'Upload',
        completedStages: ['Upload'],
        creditsUsed: 0,
        createdAt: new Date().toISOString(),
        parentScanId: params.parentScanId,
        isRescan: Boolean(params.parentScanId),
      };
      await repo.scans.createScan(scanJob);
      const claimed = await repo.queue.claimNextJob((orchestrator as any).workerId, 60000);
      assert(claimed && claimed.scanId === params.scanId, `Claimed queue job for ${params.scanId}`);
      await orchestrator.executeJob(claimed!);

      const completedScan = await repo.scans.getScan(params.scanId);
      assert(completedScan && completedScan.status === 'COMPLETED', `Scan ${params.scanId} must reach COMPLETED (got ${completedScan?.status}: ${completedScan?.error})`);
      const report = await repo.scans.getReport(params.scanId);
      assert(report !== null, `Report persisted for ${params.scanId}`);
      const fingerprints = await repo.fingerprints.getFingerprintsByScan(params.scanId, user.id);
      const comparison = params.parentScanId ? await repo.scans.getComparison(params.scanId) : null;
      const history = await repo.detectionHistory.getHistoryByScan(params.scanId, user.id);

      // Verify persisted fingerprint cryptographic integrity on every scan
      assert(fingerprints.length === 3, `${params.scanId} must persist all 3 fingerprint records (got ${fingerprints.length})`);
      for (const fp of fingerprints) {
        const check = verifyFingerprintPayloadIntegrity(fp);
        assert(check.verified && fp.integrityStatus === 'VERIFIED', `${params.scanId} fingerprint ${fp.fingerprintType} must be VERIFIED (got ${fp.integrityStatus}: ${check.reason})`);
      }

      // Verify persisted evidence items have valid SHA-256 verification status
      const evItems = await repo.evidence.getEvidenceForUser(params.scanId, user.id);
      assert(evItems.length > 0, `${params.scanId} persisted evidence items`);
      for (const ev of evItems) {
        assert(ev.integrityVerified === true, `${params.scanId} evidence ${ev.id} must be integrityVerified=true (got ${ev.integrityStatus})`);
      }

      return { scan: completedScan!, report: report!, fingerprints, comparison, history };
    };

    const observations: RealMediaScenarioObservation[] = [];

    // 2. Run Baseline Scan
    console.log('[2. Executing Baseline scan via real JobOrchestrator...]');
    const baseSha = sha256File(baselinePath);
    const baseline = await runPipelineScan({
      scanId: 'scan_e2e_baseline',
      videoPath: baselinePath,
      title: 'E2E Baseline Video With Repeated Segment',
    });

    const baselineRepeatIssue = baseline.report.topIssues.find((i) => i.type === 'repeated_visual_footage');
    assert(
      Boolean(baselineRepeatIssue),
      `Baseline real FFmpeg scan MUST detect genuine repeated_visual_footage (topIssues: ${JSON.stringify(baseline.report.topIssues.map((t) => `${t.type}@${t.where}`))})`
    );

    // Verify frame diversity inside segA ([0..6s]) and authentic match to repeated segA ([12..18s])
    const baseVisFp = baseline.fingerprints.find((f) => f.fingerprintType === 'visual_dhash_sequence');
    assert(Boolean(baseVisFp && Array.isArray(baseVisFp.payload)), 'Baseline visual fingerprint payload present');
    const visPayload = (baseVisFp!.payload || []) as import('../src/types').StoredVisualSignature[];
    const segASigs = visPayload.filter((s) => s.timestamp >= 0 && s.timestamp < 5.5);
    assert(segASigs.length >= 5, `segA must yield >= 5 visual signature samples (got ${segASigs.length})`);
    assert(segASigs.every((s) => s.stdDevY >= 2.5), 'Every segA sample must be genuinely textured (stdDevY >= 2.5)');
    const distinctSegAHashes = new Set(segASigs.map((s) => s.hGrad));
    assert(distinctSegAHashes.size >= 4, `segA frames must be perceptually diverse (got ${distinctSegAHashes.size} distinct hashes across ${segASigs.length} frames)`);
    for (let i = 0; i < segASigs.length; i++) {
      for (let j = i + 2; j < segASigs.length; j++) {
        const selfCmp = compareFrameSignatures(segASigs[i], segASigs[j]);
        assert(!selfCmp.isMatch, `segA non-adjacent frames t=${segASigs[i].timestamp}s and t=${segASigs[j].timestamp}s must not collapse into identical clones (sim=${selfCmp.similarity})`);
      }
    }

    // Verify baseline issue spans repeated [00:12-00:18] and references anchor [00:00-00:06]
    const spanMatches = Array.from(String(baselineRepeatIssue!.where || '').matchAll(/(\d{1,2}):(\d{2})/g));
    assert(spanMatches.length >= 2, `Baseline repeated_visual_footage issue must include start/end span (got "${baselineRepeatIssue!.where}")`);
    const repStartSec = parseInt(spanMatches[0][1], 10) * 60 + parseInt(spanMatches[0][2], 10);
    const repEndSec = parseInt(spanMatches[1][1], 10) * 60 + parseInt(spanMatches[1][2], 10);
    assert(repStartSec <= 15 && repEndSec >= 15, `Baseline repeated_visual_footage span [${repStartSec}..${repEndSec}] must overlap [12..18s]`);
    const issueCombinedEvidence = `${baselineRepeatIssue!.where} ${baselineRepeatIssue!.evidence || ''} ${baselineRepeatIssue!.why || ''}`;
    assert(/00:0[0-5]/.test(issueCombinedEvidence), `Baseline repeated_visual_footage evidence must reference anchor [00:00-00:06] (got "${issueCombinedEvidence}")`);

    const baselineRepeatIssueWhat = baselineRepeatIssue!.what;
    const baselineRepeatHistory = baseline.history.find((h) => h.detectionType === 'reused_content');
    assert(Boolean(baselineRepeatHistory), 'Baseline detection history records reused_content event');

    console.log(
      `  ✓ Baseline: sha256=${baseSha.slice(0, 16)}..., duration=${baseline.scan.metadata?.durationSeconds}s, ` +
      `segADiverse=${distinctSegAHashes.size}/${segASigs.length}, ` +
      `fingerprints=${baseline.fingerprints.length}, issues=${JSON.stringify(baseline.report.topIssues.map((t) => `${t.type}@${t.where}`))}`
    );

    // 3. Scenario A — Re-encoded Unchanged Video
    console.log('[3. Executing Scenario A (Re-encoded Unchanged Video)...]');
    const shaA = sha256File(scenarioAPath);
    assert(shaA !== baseSha, 'Scenario A file SHA-256 must differ from baseline after FFmpeg re-encode');
    const scenA = await runPipelineScan({
      scanId: 'scan_e2e_scen_a',
      videoPath: scenarioAPath,
      title: 'Scenario A Re-encoded Unchanged',
      parentScanId: baseline.scan.id,
    });
    assert(scenA.comparison !== null, 'Scenario A comparison persisted');
    console.log(
      `  Scenario A: fpStatus=${scenA.comparison!.mediaIdentity?.fingerprintVerificationStatus}, ` +
      `visMatch=${scenA.comparison!.mediaIdentity?.visualMatchedRatio}, audMatch=${scenA.comparison!.mediaIdentity?.audioMatchedRatio}, ` +
      `issues=${JSON.stringify(scenA.report.topIssues.map((t) => `${t.type}@${t.where}`))}, ` +
      `remaining=${scenA.comparison!.remainingIssues.length}, resolved=${scenA.comparison!.resolvedIssues.length}, notVerified=${JSON.stringify(scenA.comparison!.notVerifiedIssues)}`
    );
    assert(
      scenA.comparison!.mediaIdentity?.comparisonStatus === 'DIFFERENT' &&
      scenA.comparison!.mediaIdentity?.isIdenticalMedia === false,
      'Scenario A SHA-256 comparison reflects different re-encoded file'
    );
    assert(
      scenA.comparison!.mediaIdentity?.fingerprintVerificationStatus === 'REENCODED_IDENTICAL',
      `Scenario A must classify REENCODED_IDENTICAL (got ${scenA.comparison!.mediaIdentity?.fingerprintVerificationStatus})`
    );
    assert(scenA.comparison!.resolvedIssues.length === 0, 'Scenario A MUST NOT mark re-encoded unchanged video as resolved');
    assert(
      scenA.comparison!.remainingIssues.some((item) => item.includes(baselineRepeatIssueWhat)),
      `Scenario A MUST trace exact baseline issue "${baselineRepeatIssueWhat}" in remainingIssues (got ${JSON.stringify(scenA.comparison!.remainingIssues)})`
    );
    assert(!scenA.history.some((h) => h.resultStatus === 'Resolved'), 'Scenario A detection history MUST NOT contain Resolved');
    assert(
      scenA.history.some((h) => h.detectionKey === baselineRepeatHistory!.detectionKey && h.resultStatus === 'Still Present'),
      'Scenario A detection history traces baseline detectionKey as Still Present'
    );

    observations.push({
      scenario: 'A: Re-encoded Unchanged',
      scanId: scenA.scan.id,
      fileSha256: shaA,
      durationSeconds: scenA.scan.metadata?.durationSeconds || 0,
      fingerprintRecords: scenA.fingerprints.length,
      allFingerprintsVerified: scenA.fingerprints.every((f) => f.integrityStatus === 'VERIFIED'),
      fingerprintStatus: String(scenA.comparison!.mediaIdentity?.fingerprintVerificationStatus),
      visualMatchedRatio: scenA.comparison!.mediaIdentity?.visualMatchedRatio ?? null,
      audioMatchedRatio: scenA.comparison!.mediaIdentity?.audioMatchedRatio ?? null,
      detectedOffsetSeconds: scenA.comparison!.mediaIdentity?.detectedOffsetSeconds,
      topIssuesCount: scenA.report.topIssues.length,
      resolvedIssues: scenA.comparison!.resolvedIssues,
      remainingIssues: scenA.comparison!.remainingIssues,
      newIssues: scenA.comparison!.newIssues ?? [],
      notVerifiedIssues: scenA.comparison!.notVerifiedIssues ?? [],
      detectionHistoryStatuses: scenA.history.map((h) => h.resultStatus),
    });

    // 4. Scenario B — +6s Intro Prepended
    console.log('[4. Executing Scenario B (+6s Intro Prepended)...]');
    const shaB = sha256File(scenarioBPath);
    const scenB = await runPipelineScan({
      scanId: 'scan_e2e_scen_b',
      videoPath: scenarioBPath,
      title: 'Scenario B +6s Intro Prepended',
      parentScanId: baseline.scan.id,
    });
    assert(scenB.comparison !== null, 'Scenario B comparison persisted');
    assert(
      Math.abs((scenB.comparison!.mediaIdentity?.detectedOffsetSeconds ?? 0) - 6) <= 1.5,
      `Scenario B must detect ~+6s temporal offset (got ${scenB.comparison!.mediaIdentity?.detectedOffsetSeconds}s)`
    );
    assert(
      scenB.comparison!.mediaIdentity?.fingerprintVerificationStatus === 'SHIFTED_ALIGNED' ||
      scenB.comparison!.mediaIdentity?.fingerprintVerificationStatus === 'VERIFIED_EDIT_ALIGNED',
      `Scenario B verification status should align shifted timeline (got ${scenB.comparison!.mediaIdentity?.fingerprintVerificationStatus})`
    );
    assert(scenB.comparison!.resolvedIssues.length === 0, 'Scenario B MUST NOT resolve shifted defect');
    assert(
      scenB.comparison!.remainingIssues.some((item) => item.includes(baselineRepeatIssueWhat)),
      `Scenario B MUST trace exact baseline issue "${baselineRepeatIssueWhat}" in remainingIssues (got ${JSON.stringify(scenB.comparison!.remainingIssues)})`
    );
    assert(!scenB.history.some((h) => h.resultStatus === 'Resolved'), 'Scenario B detection history MUST NOT contain Resolved');
    assert(
      scenB.history.some((h) => h.detectionType === 'reused_content' && h.resultStatus === 'Still Present'),
      'Scenario B detection history records Still Present for shifted reused_content'
    );

    observations.push({
      scenario: 'B: +6s Intro Prepended',
      scanId: scenB.scan.id,
      fileSha256: shaB,
      durationSeconds: scenB.scan.metadata?.durationSeconds || 0,
      fingerprintRecords: scenB.fingerprints.length,
      allFingerprintsVerified: scenB.fingerprints.every((f) => f.integrityStatus === 'VERIFIED'),
      fingerprintStatus: String(scenB.comparison!.mediaIdentity?.fingerprintVerificationStatus),
      visualMatchedRatio: scenB.comparison!.mediaIdentity?.visualMatchedRatio ?? null,
      audioMatchedRatio: scenB.comparison!.mediaIdentity?.audioMatchedRatio ?? null,
      detectedOffsetSeconds: scenB.comparison!.mediaIdentity?.detectedOffsetSeconds,
      topIssuesCount: scenB.report.topIssues.length,
      resolvedIssues: scenB.comparison!.resolvedIssues,
      remainingIssues: scenB.comparison!.remainingIssues,
      newIssues: scenB.comparison!.newIssues ?? [],
      notVerifiedIssues: scenB.comparison!.notVerifiedIssues ?? [],
      detectionHistoryStatuses: scenB.history.map((h) => h.resultStatus),
    });

    // 5. Scenario C — Complete Excision / Removal of Flagged Segment
    console.log('[5. Executing Scenario C (Complete Excision of Flagged Segment)...]');
    const shaC = sha256File(scenarioCPath);
    const scenC = await runPipelineScan({
      scanId: 'scan_e2e_scen_c',
      videoPath: scenarioCPath,
      title: 'Scenario C Flagged Segment Excised',
      parentScanId: baseline.scan.id,
    });
    assert(scenC.comparison !== null, 'Scenario C comparison persisted');
    assert(
      scenC.comparison!.resolvedIssues.includes(baselineRepeatIssueWhat),
      `Scenario C MUST trace exact baseline issue "${baselineRepeatIssueWhat}" in resolvedIssues (got ${JSON.stringify(scenC.comparison!.resolvedIssues)}, notVerified=${JSON.stringify(scenC.comparison!.notVerifiedIssues)})`
    );
    assert(scenC.comparison!.remainingIssues.length === 0, 'Scenario C must have 0 remaining issues');
    assert(
      scenC.history.some((h) => h.detectionKey === baselineRepeatHistory!.detectionKey && h.resultStatus === 'Resolved'),
      'Scenario C detection history traces baseline detectionKey as Resolved'
    );

    observations.push({
      scenario: 'C: Complete Excision',
      scanId: scenC.scan.id,
      fileSha256: shaC,
      durationSeconds: scenC.scan.metadata?.durationSeconds || 0,
      fingerprintRecords: scenC.fingerprints.length,
      allFingerprintsVerified: scenC.fingerprints.every((f) => f.integrityStatus === 'VERIFIED'),
      fingerprintStatus: String(scenC.comparison!.mediaIdentity?.fingerprintVerificationStatus),
      visualMatchedRatio: scenC.comparison!.mediaIdentity?.visualMatchedRatio ?? null,
      audioMatchedRatio: scenC.comparison!.mediaIdentity?.audioMatchedRatio ?? null,
      detectedOffsetSeconds: scenC.comparison!.mediaIdentity?.detectedOffsetSeconds,
      topIssuesCount: scenC.report.topIssues.length,
      resolvedIssues: scenC.comparison!.resolvedIssues,
      remainingIssues: scenC.comparison!.remainingIssues,
      newIssues: scenC.comparison!.newIssues ?? [],
      notVerifiedIssues: scenC.comparison!.notVerifiedIssues ?? [],
      detectionHistoryStatuses: scenC.history.map((h) => h.resultStatus),
    });

    // 6. Scenario D — Completely Unrelated Video
    console.log('[6. Executing Scenario D (Completely Unrelated Video)...]');
    const shaD = sha256File(scenarioDPath);
    const scenD = await runPipelineScan({
      scanId: 'scan_e2e_scen_d',
      videoPath: scenarioDPath,
      title: 'Scenario D Completely Unrelated Video',
      parentScanId: baseline.scan.id,
    });
    assert(scenD.comparison !== null, 'Scenario D comparison persisted');
    assert(
      scenD.comparison!.mediaIdentity?.fingerprintVerificationStatus === 'UNRELATED_MEDIA',
      `Scenario D MUST classify as UNRELATED_MEDIA (got ${scenD.comparison!.mediaIdentity?.fingerprintVerificationStatus})`
    );
    assert(scenD.comparison!.resolvedIssues.length === 0, 'Scenario D MUST NOT resolve unrelated upload');
    assert(
      (scenD.comparison!.notVerifiedIssues ?? []).some((item) => item.includes(baselineRepeatIssueWhat)),
      `Scenario D MUST trace exact baseline issue "${baselineRepeatIssueWhat}" in notVerifiedIssues`
    );
    assert(!scenD.history.some((h) => h.resultStatus === 'Resolved'), 'Scenario D detection history MUST NOT contain Resolved');
    assert(
      scenD.history.some(
        (h) =>
          h.resultStatus === 'NOT VERIFIED' &&
          String(h.verificationReason || '').includes(baselineRepeatIssueWhat)
      ),
      'Scenario D detection history traces baseline issue as NOT VERIFIED'
    );

    observations.push({
      scenario: 'D: Unrelated Upload',
      scanId: scenD.scan.id,
      fileSha256: shaD,
      durationSeconds: scenD.scan.metadata?.durationSeconds || 0,
      fingerprintRecords: scenD.fingerprints.length,
      allFingerprintsVerified: scenD.fingerprints.every((f) => f.integrityStatus === 'VERIFIED'),
      fingerprintStatus: String(scenD.comparison!.mediaIdentity?.fingerprintVerificationStatus),
      visualMatchedRatio: scenD.comparison!.mediaIdentity?.visualMatchedRatio ?? null,
      audioMatchedRatio: scenD.comparison!.mediaIdentity?.audioMatchedRatio ?? null,
      detectedOffsetSeconds: scenD.comparison!.mediaIdentity?.detectedOffsetSeconds,
      topIssuesCount: scenD.report.topIssues.length,
      resolvedIssues: scenD.comparison!.resolvedIssues,
      remainingIssues: scenD.comparison!.remainingIssues,
      newIssues: scenD.comparison!.newIssues ?? [],
      notVerifiedIssues: scenD.comparison!.notVerifiedIssues ?? [],
      detectionHistoryStatuses: scenD.history.map((h) => h.resultStatus),
    });

    // 7. Scenario E — Partial Removal (2s trimmed, 4s of repeated defect still present)
    console.log('[7. Executing Scenario E (Partial Defect Removal: 4s of 6s retained)...]');
    const shaE = sha256File(scenarioEPath);
    const scenE = await runPipelineScan({
      scanId: 'scan_e2e_scen_e',
      videoPath: scenarioEPath,
      title: 'Scenario E Partial Removal',
      parentScanId: baseline.scan.id,
    });
    assert(scenE.comparison !== null, 'Scenario E comparison persisted');
    assert(
      scenE.comparison!.resolvedIssues.length === 0,
      `Scenario E MUST NOT falsely resolve when 4s of 6s repeated segment remains (resolved=${JSON.stringify(scenE.comparison!.resolvedIssues)})`
    );
    assert(
      scenE.comparison!.remainingIssues.some((item) => item.includes(baselineRepeatIssueWhat)) ||
        (scenE.comparison!.notVerifiedIssues ?? []).some((item) => item.includes(baselineRepeatIssueWhat)),
      'Scenario E MUST trace exact baseline issue in remainingIssues or notVerifiedIssues'
    );
    assert(
      !scenE.history.some((h) => h.resultStatus === 'Resolved'),
      'Scenario E detection history MUST NOT contain Resolved'
    );

    observations.push({
      scenario: 'E: Partial Removal',
      scanId: scenE.scan.id,
      fileSha256: shaE,
      durationSeconds: scenE.scan.metadata?.durationSeconds || 0,
      fingerprintRecords: scenE.fingerprints.length,
      allFingerprintsVerified: scenE.fingerprints.every((f) => f.integrityStatus === 'VERIFIED'),
      fingerprintStatus: String(scenE.comparison!.mediaIdentity?.fingerprintVerificationStatus),
      visualMatchedRatio: scenE.comparison!.mediaIdentity?.visualMatchedRatio ?? null,
      audioMatchedRatio: scenE.comparison!.mediaIdentity?.audioMatchedRatio ?? null,
      detectedOffsetSeconds: scenE.comparison!.mediaIdentity?.detectedOffsetSeconds,
      topIssuesCount: scenE.report.topIssues.length,
      resolvedIssues: scenE.comparison!.resolvedIssues,
      remainingIssues: scenE.comparison!.remainingIssues,
      newIssues: scenE.comparison!.newIssues ?? [],
      notVerifiedIssues: scenE.comparison!.notVerifiedIssues ?? [],
      detectionHistoryStatuses: scenE.history.map((h) => h.resultStatus),
    });

    // 8. Scenario F — Speed Change (1.2x time-compressed defect still present)
    console.log('[8. Executing Scenario F (1.2x Speed-Warped Video)...]');
    const shaF = sha256File(scenarioFPath);
    const scenF = await runPipelineScan({
      scanId: 'scan_e2e_scen_f',
      videoPath: scenarioFPath,
      title: 'Scenario F Speed 1.2x',
      parentScanId: baseline.scan.id,
    });
    assert(scenF.comparison !== null, 'Scenario F comparison persisted');
    assert(
      scenF.comparison!.resolvedIssues.length === 0,
      `Scenario F MUST NOT falsely resolve defect compressed at 1.2x speed (resolved=${JSON.stringify(scenF.comparison!.resolvedIssues)})`
    );
    assert(
      scenF.comparison!.remainingIssues.some((item) => item.includes(baselineRepeatIssueWhat)) ||
        (scenF.comparison!.notVerifiedIssues ?? []).some((item) => item.includes(baselineRepeatIssueWhat)),
      'Scenario F MUST trace exact baseline issue in remainingIssues or notVerifiedIssues'
    );
    assert(
      !scenF.history.some((h) => h.resultStatus === 'Resolved'),
      'Scenario F detection history MUST NOT contain Resolved'
    );

    observations.push({
      scenario: 'F: Speed Change 1.2x',
      scanId: scenF.scan.id,
      fileSha256: shaF,
      durationSeconds: scenF.scan.metadata?.durationSeconds || 0,
      fingerprintRecords: scenF.fingerprints.length,
      allFingerprintsVerified: scenF.fingerprints.every((f) => f.integrityStatus === 'VERIFIED'),
      fingerprintStatus: String(scenF.comparison!.mediaIdentity?.fingerprintVerificationStatus),
      visualMatchedRatio: scenF.comparison!.mediaIdentity?.visualMatchedRatio ?? null,
      audioMatchedRatio: scenF.comparison!.mediaIdentity?.audioMatchedRatio ?? null,
      detectedOffsetSeconds: scenF.comparison!.mediaIdentity?.detectedOffsetSeconds,
      topIssuesCount: scenF.report.topIssues.length,
      resolvedIssues: scenF.comparison!.resolvedIssues,
      remainingIssues: scenF.comparison!.remainingIssues,
      newIssues: scenF.comparison!.newIssues ?? [],
      notVerifiedIssues: scenF.comparison!.notVerifiedIssues ?? [],
      detectionHistoryStatuses: scenF.history.map((h) => h.resultStatus),
    });

    console.log('\n--- E2E Observed Results Summary ---');
    for (const obs of observations) {
      console.log(
        `  [${obs.scenario}] status=${obs.fingerprintStatus}, offset=${obs.detectedOffsetSeconds}s, ` +
        `visMatch=${obs.visualMatchedRatio}, audMatch=${obs.audioMatchedRatio}, ` +
        `resolved=${obs.resolvedIssues.length}, remaining=${obs.remainingIssues.length}, ` +
        `notVerified=${obs.notVerifiedIssues.length}, history=[${obs.detectionHistoryStatuses.join(',')}]`
      );
    }

    console.log('======================================================');
    console.log('✅ REAL-MEDIA RE-SCAN E2E VERIFICATION PASSED');
    console.log('======================================================');

    return observations;
  } finally {
    if (repo) {
      try {
        repo.close();
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    if (prevStorePath === undefined) delete process.env.STORE_PATH;
    else process.env.STORE_PATH = prevStorePath;
  }
}

const invokedDirectly =
  process.argv[1] &&
  path.basename(process.argv[1]).includes('rescan_real_media_e2e.test');

if (invokedDirectly) {
  runRealMediaRescanE2ETests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ Real-Media Re-scan E2E verification failed:', err);
      process.exit(1);
    });
}
