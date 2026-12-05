import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';

import {
  enforceTestDatabaseIsolation,
  getDefaultTestDatabasePath,
} from '../src/server/storage/testIsolation';

// Ensure safe test DB isolation if executed standalone
process.env.VIDEORISK_TEST_RUN = 'true';
if (!process.env.DATABASE_PATH && !process.env.TEST_DATABASE_PATH) {
  process.env.TEST_DATABASE_PATH = getDefaultTestDatabasePath();
}
enforceTestDatabaseIsolation();

import { apiRouter, registerTrustedPublicMedia, unregisterTrustedPublicMedia } from '../src/server/routes/api';
import { storage, InMemoryStorageRepository } from '../src/server/storage';
import { SqliteStorageRepository } from '../src/server/storage/sqliteStorage';
import { resolveRetentionConfiguration } from '../src/server/config/environment';
import { RetentionService } from '../src/server/services/retentionService';
import { executePermanentAccountDeletion } from '../src/server/services/accountDeletionService';
import { EmailService, resolveSmtpConfiguration } from '../src/server/services/emailService';
import { BillingService } from '../src/server/services/billingService';

export async function runCommercialSecurityVerificationTests(): Promise<void> {
  console.log('\n==============================================================');
  console.log('--- SUITE 34: COMMERCIAL & SECURITY VERIFICATION MATRIX     ---');
  console.log('==============================================================\n');

  const suffix = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `vrisk_csv_${suffix}_`));
  const uploadDir = path.resolve(process.cwd(), 'uploads');
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }

  const app = express();
  app.use(express.json({
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    }
  }));
  app.use('/api', apiRouter);

  const server = app.listen(0);
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  const createdUploadFiles: string[] = [];
  const origEnvSnapshot: Record<string, string | undefined> = {
    NODE_ENV: process.env.NODE_ENV,
    APP_BASE_URL: process.env.APP_BASE_URL,
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_PORT: process.env.SMTP_PORT,
    SMTP_SECURE: process.env.SMTP_SECURE,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
    SMTP_FROM: process.env.SMTP_FROM,
    STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY,
  };

  let assertions = 0;
  const check = (cond: boolean, label: string) => {
    assertions++;
    assert.ok(cond, label);
    console.log(`  ✅ PASS: ${label}`);
  };

  try {
    // =========================================================================
    // 1. 13-LAYER TENANT ISOLATION VERIFICATION
    // =========================================================================
    console.log('[1/5] 13-Layer Tenant Isolation Matrix...');

    const regA = await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `tenant_a_${suffix}@example.com`, password: 'PasswordA123!' }),
    });
    assert.strictEqual(regA.status, 201);
    const dataA = await regA.json();
    const tokenA: string = dataA.token;
    const userAId: string = dataA.user.id;

    const regB = await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `tenant_b_${suffix}@example.com`, password: 'PasswordB123!' }),
    });
    assert.strictEqual(regB.status, 201);
    const dataB = await regB.json();
    const tokenB: string = dataB.token;
    const userBId: string = dataB.user.id;

    await storage.users.addCredits(userAId, 50);
    await storage.users.addCredits(userBId, 50);

    // Layer 1: User & Session Isolation + client body.userId spoofing blocked
    const spoofDemoRes = await fetch(`${baseUrl}/scans/demo`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenB}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ userId: userAId, demoType: 'problematic', scanMode: 'standard' }),
    });
    check(spoofDemoRes.status === 403, 'Layer 1: Client-supplied foreign userId on POST /scans/demo rejected with 403');

    // Create private scan & files for Tenant A and Tenant B
    const fileAName = `tenant_a_video_${suffix}.mp4`;
    const fileAPath = path.join(uploadDir, fileAName);
    fs.writeFileSync(fileAPath, 'TENANT_A_SECRET_VIDEO_BYTES');
    createdUploadFiles.push(fileAPath);

    await storage.uploads.recordUpload({
      fileId: fileAName,
      userId: userAId,
      filename: 'tenant_a_original.mp4',
      filePath: fileAPath,
      fileSize: 27,
      type: 'video',
      createdAt: new Date().toISOString(),
    });

    const scanAId = `scan_iso_a_${suffix}`;
    const scanBId = `scan_iso_b_${suffix}`;
    const parentScanAId = `scan_iso_a_parent_${suffix}`;
    const nowIso = new Date().toISOString();

    await storage.scans.createScan({
      id: parentScanAId,
      userId: userAId,
      videoTitle: 'Tenant A Parent Video',
      videoFilename: 'tenant_a_parent.mp4',
      videoPath: fileAPath,
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Risk report'],
      creditsUsed: 1,
      createdAt: nowIso,
      completedAt: nowIso,
    });

    await storage.scans.createScan({
      id: scanAId,
      userId: userAId,
      videoTitle: 'Tenant A Revised Video',
      videoFilename: 'tenant_a_original.mp4',
      videoPath: fileAPath,
      proxyPath: `/app/private/host/uploads/proxy_${fileAName}`,
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Risk report'],
      creditsUsed: 2,
      parentScanId: parentScanAId,
      isRescan: true,
      createdAt: nowIso,
      completedAt: nowIso,
    });

    await storage.scans.createScan({
      id: scanBId,
      userId: userBId,
      videoTitle: 'Tenant B Video',
      videoFilename: 'tenant_b.mp4',
      videoPath: path.join(uploadDir, `tenant_b_${suffix}.mp4`),
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Risk report'],
      creditsUsed: 1,
      createdAt: nowIso,
      completedAt: nowIso,
    });

    // Save Moat data under Tenant A's scanAId
    const sharedEvidenceId = `ev_iso_unique_${suffix}`;
    await storage.scans.saveReport(
      scanAId,
      {
        scanId: scanAId,
        overallRisk: 'NEEDS_REVIEW',
        riskSummary: 'Read from /home/secret_tenant_a/work/clip.mp4',
        disclaimer: 'Advised review',
        domainReports: {} as any,
        riskCategories: {} as any,
        topIssues: [],
        policyConnections: [],
        timeline: [],
        reusedContentRatio: 10,
        metadataScore: 80,
        benchmarkMetrics: {
          totalProcessingSeconds: 1,
          inspectionMs: 100,
          audioProcessingMs: 100,
          videoAnalysisMs: 100,
          evidenceBuildingMs: 100,
          policyReasoningMs: 100,
          framesSampled: 5,
          scenesDetected: 1,
        },
        policyVersion: 'v1.0-baseline',
        policyStatus: 'VERSIONED',
      } as any,
      { systemBypass: true }
    );

    await storage.evidence.saveEvidence(
      scanAId,
      [
        {
          id: sharedEvidenceId,
          scanId: scanAId,
          domain: 'video_audio',
          timestampStart: 0,
          timestampEnd: 5,
          timestampLabel: '00:00',
          type: 'narration',
          category: 'original_contribution',
          severity: 'info',
          confidenceLevel: 'HIGH',
          provenance: 'measured_audio',
          source: 'audio_processor',
          label: 'Tenant A Evidence',
          details: 'Processed /private/tenant_a/audio.wav safely',
        },
      ],
      { systemBypass: true }
    );

    await storage.fingerprints.saveFingerprints(
      scanAId,
      [
        {
          id: `fp_iso_a_${suffix}`,
          scanId: scanAId,
          userId: userAId,
          fingerprintType: 'media_sha256',
          algorithm: 'sha256',
          algorithmVersion: 'sha256-v1',
          fingerprintHash: crypto.createHash('sha256').update(`tenant_a_${suffix}`).digest('hex'),
          signatureCount: 1,
          provenance: 'measured_file',
          sourceStage: 'Media inspection',
        },
      ],
      { systemBypass: true }
    );

    await storage.detectionHistory.appendEvents(
      scanAId,
      [
        {
          id: `dh_iso_a_${suffix}`,
          scanId: scanAId,
          userId: userAId,
          detectionType: 'original_contribution',
          detectionKey: `key_iso_${suffix}`,
          resultStatus: 'New',
          processingVersion: '1.0.0',
          policyVersion: 'v1.0-baseline',
          idempotencyKey: `dh_idem_${suffix}`,
        },
      ],
      { systemBypass: true }
    );

    await storage.outcomeFeedback.createFeedback({
      scanId: scanAId,
      userId: userAId,
      category: 'remediation_outcome',
      outcomeValue: 'published_no_issue',
      comment: 'Tenant A private feedback',
      idempotencyKey: `fb_idem_${suffix}`,
    });

    await storage.channelProfiles.saveProfile(userAId, {
      userId: userAId,
      channelTopic: 'Education & Tutorials',
      contentType: 'educational',
      productionWorkflow: 'Talking Head + Screen Share',
      thirdPartyFootageUsage: 'none',
      originalVoiceNarration: 'always',
      aiAssistedContent: false,
      typicalSources: 'Tenant A only',
      updatedAt: nowIso,
    });

    // Layer 2: Scans & Reports HTTP Isolation + Path Redaction
    const bGetScanARes = await fetch(`${baseUrl}/scans/${scanAId}`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    check(bGetScanARes.status === 403, 'Layer 2: Tenant B blocked from reading Tenant A scan (403)');

    const aGetScanARes = await fetch(`${baseUrl}/scans/${scanAId}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const aGetScanABody = await aGetScanARes.text();
    check(
      aGetScanARes.status === 200 && !aGetScanABody.includes('/app/private/host') && !aGetScanABody.includes('/home/secret_tenant_a'),
      'Layer 13: API scan response redacts internal host paths while preserving authorized access'
    );

    const bListScans = await (await fetch(`${baseUrl}/scans`, { headers: { Authorization: `Bearer ${tokenB}` } })).json();
    check(!bListScans.some((s: any) => s.id === scanAId), 'Layer 2: Tenant B /scans list never contains Tenant A scans');

    // Layer 3: Uploads & Media Token Isolation
    const bTokenForAFile = await fetch(`${baseUrl}/media/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenB}`,
      },
      body: JSON.stringify({ fileId: fileAName }),
    });
    check(bTokenForAFile.status === 403, 'Layer 3: Tenant B cannot mint media token for Tenant A file (403)');

    // Layer 4: Fingerprints Isolation
    const bGetFpA = await fetch(`${baseUrl}/scans/${scanAId}/fingerprints`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    check(bGetFpA.status === 403, 'Layer 4: Tenant B blocked from reading Tenant A scan fingerprints (403)');
    const bQueryFp = await storage.fingerprints.queryFingerprints(userBId);
    check(!bQueryFp.some((fp) => fp.scanId === scanAId), 'Layer 4: Fingerprint query for Tenant B excludes Tenant A fingerprints');

    let crossTenantFpRejected = false;
    try {
      await storage.fingerprints.saveFingerprints(
        scanAId,
        [
          {
            id: `fp_hijack_${suffix}`,
            scanId: scanAId,
            userId: userBId,
            fingerprintType: 'media_sha256',
            algorithm: 'sha256',
            algorithmVersion: 'sha256-v1',
            fingerprintHash: 'deadbeef',
            signatureCount: 1,
            provenance: 'forged',
            sourceStage: 'Media inspection',
          },
        ],
        { systemBypass: true }
      );
    } catch {
      crossTenantFpRejected = true;
    }
    check(crossTenantFpRejected, 'Layer 4: Repository rejects persisting Tenant B fingerprint onto Tenant A scan');

    // Layer 5: Evidence Cross-Tenant Conflict Hijack Rejection (SQLite + InMemory)
    const bGetEvA = await fetch(`${baseUrl}/scans/${scanAId}/evidence`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    check(bGetEvA.status === 403, 'Layer 5: Tenant B blocked from Tenant A scan evidence endpoint (403)');

    let sqliteEvidenceHijackBlocked = false;
    try {
      await storage.evidence.saveEvidence(
        scanBId,
        [
          {
            id: sharedEvidenceId,
            scanId: scanBId,
            domain: 'video_audio',
            timestampStart: 0,
            timestampEnd: 2,
            timestampLabel: '00:00',
            type: 'narration',
            category: 'original_contribution',
            severity: 'info',
            confidenceLevel: 'HIGH',
            provenance: 'measured_audio',
            source: 'audio_processor',
            label: 'Attempted overwrite of Tenant A evidence PK',
            details: 'Must fail',
          },
        ],
        { systemBypass: true }
      );
    } catch (err: any) {
      sqliteEvidenceHijackBlocked = String(err?.message || '').includes('Tenant/scan boundary violation');
    }
    check(sqliteEvidenceHijackBlocked, 'Layer 5: SQLite evidence.saveEvidence blocks cross-tenant primary-key hijack');

    // Verify Tenant A evidence remained untouched after blocked hijack
    const aEvidenceAfterHijack = await storage.evidence.getEvidenceForUser(scanAId, userAId);
    check(
      aEvidenceAfterHijack.length === 1 && aEvidenceAfterHijack[0].scanId === scanAId,
      'Layer 5: Tenant A evidence row remains intact after rejected cross-tenant conflict attempt'
    );

    // Also verify InMemoryStorageRepository blocks cross-tenant evidence ID hijack
    const memEvStore = new InMemoryStorageRepository(path.join(tempRoot, `mem_ev_${suffix}.json`));
    const memUserA = await memEvStore.users.createUser(`ma_${suffix}@example.com`, 'h', 's', 10, 'free');
    const memUserB = await memEvStore.users.createUser(`mb_${suffix}@example.com`, 'h', 's', 10, 'free');
    await memEvStore.scans.createScan({
      id: 'mem_scan_a',
      userId: memUserA.id,
      videoTitle: 'A',
      videoFilename: 'a.mp4',
      videoPath: 'a.mp4',
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Risk report'],
      creditsUsed: 1,
      createdAt: nowIso,
    });
    await memEvStore.scans.createScan({
      id: 'mem_scan_b',
      userId: memUserB.id,
      videoTitle: 'B',
      videoFilename: 'b.mp4',
      videoPath: 'b.mp4',
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Risk report'],
      creditsUsed: 1,
      createdAt: nowIso,
    });
    await memEvStore.evidence.saveEvidence(
      'mem_scan_a',
      [
        {
          id: 'mem_ev_shared_pk',
          scanId: 'mem_scan_a',
          domain: 'video_audio',
          timestampStart: 0,
          timestampEnd: 1,
          timestampLabel: '00:00',
          type: 'narration',
          category: 'original_contribution',
          severity: 'info',
          confidenceLevel: 'HIGH',
          provenance: 'measured_audio',
          source: 'test',
          label: 'Mem A',
          details: 'A',
        },
      ],
      { systemBypass: true }
    );
    let memHijackBlocked = false;
    try {
      await memEvStore.evidence.saveEvidence(
        'mem_scan_b',
        [
          {
            id: 'mem_ev_shared_pk',
            scanId: 'mem_scan_b',
            domain: 'video_audio',
            timestampStart: 0,
            timestampEnd: 1,
            timestampLabel: '00:00',
            type: 'narration',
            category: 'original_contribution',
            severity: 'info',
            confidenceLevel: 'HIGH',
            provenance: 'measured_audio',
            source: 'test',
            label: 'Mem B hijack',
            details: 'B',
          },
        ],
        { systemBypass: true }
      );
    } catch (err: any) {
      memHijackBlocked = String(err?.message || '').includes('Tenant/scan boundary violation');
    }
    check(memHijackBlocked, 'Layer 5: InMemoryStorageRepository evidence.saveEvidence blocks cross-tenant PK hijack');

    // Layer 6: Detection History Isolation
    const bGetDhA = await fetch(`${baseUrl}/scans/${scanAId}/detection-history`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    check(bGetDhA.status === 403, 'Layer 6: Tenant B blocked from Tenant A detection history (403)');
    const bDhRows = await storage.detectionHistory.getHistoryByUser(userBId);
    check(!bDhRows.some((r) => r.scanId === scanAId), 'Layer 6: Detection history query isolates Tenant B from Tenant A');

    // Layer 7: Outcome Feedback Isolation
    const bPostFbA = await fetch(`${baseUrl}/scans/${scanAId}/feedback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category: 'remediation_outcome',
        outcomeValue: 'published_limited_or_demonetized',
        idempotencyKey: `forged_fb_${suffix}`,
      }),
    });
    check(bPostFbA.status === 403, 'Layer 7: Tenant B blocked from submitting feedback on Tenant A scan (403)');
    const bListFb = await (await fetch(`${baseUrl}/feedback`, { headers: { Authorization: `Bearer ${tokenB}` } })).json();
    check(Array.isArray(bListFb.feedback) && !bListFb.feedback.some((f: any) => f.scanId === scanAId), 'Layer 7: Tenant B /feedback excludes Tenant A feedback');

    // Layer 8: Channel Profile & Channel Intelligence Isolation
    const bProfileRes = await (await fetch(`${baseUrl}/channel/profile`, { headers: { Authorization: `Bearer ${tokenB}` } })).json();
    check(bProfileRes?.typicalSources !== 'Tenant A only', 'Layer 8: Tenant B channel profile never exposes Tenant A profile');

    // Layer 9: Comparisons & Re-scan Parent Ownership Isolation
    const bRescanParentA = await fetch(`${baseUrl}/scans/demo`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ demoType: 'revised', parentScanId: scanAId, scanMode: 'standard' }),
    });
    check(bRescanParentA.status === 403, 'Layer 9: Tenant B cannot initiate re-scan against Tenant A parentScanId (403)');

    // Layer 10: Credit Ledger Isolation
    const bTxs = await storage.billing.getCreditTransactions(userBId);
    check(!bTxs.some((tx) => tx.userId === userAId), 'Layer 10: Tenant B credit ledger contains zero Tenant A entries');

    // Layer 11: Subscriptions & Checkout Session Isolation
    await storage.billing.saveSubscription({
      id: `sub_a_${suffix}`,
      userId: userAId,
      planId: 'creator',
      status: 'active',
      currentPeriodEnd: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    const bSubs = await storage.billing.getSubscriptionsByUserId(userBId);
    check(bSubs.every((s) => s.userId === userBId), 'Layer 11: Tenant B subscription lookup never returns Tenant A subscription');

    // Layer 12: Concurrent Demo Scan Collision Isolation
    const [demoRespA, demoRespB] = await Promise.all([
      fetch(`${baseUrl}/scans/demo`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ demoType: 'problematic', scanMode: 'standard' }),
      }),
      fetch(`${baseUrl}/scans/demo`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenB}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ demoType: 'problematic', scanMode: 'standard' }),
      }),
    ]);
    const demoAJson = await demoRespA.json();
    const demoBJson = await demoRespB.json();
    check(
      demoRespA.status === 201 &&
      demoRespB.status === 201 &&
      demoAJson.id !== demoBJson.id &&
      demoAJson.userId === userAId &&
      demoBJson.userId === userBId,
      'Layer 12: Concurrent demo scans create collision-free IDs isolated per tenant'
    );
    for (const scanObj of [demoAJson, demoBJson]) {
      const persisted = await storage.scans.getScan(scanObj.id);
      if (persisted?.videoPath && fs.existsSync(persisted.videoPath)) createdUploadFiles.push(persisted.videoPath);
      if (persisted?.thumbnailPath && fs.existsSync(persisted.thumbnailPath)) createdUploadFiles.push(persisted.thumbnailPath);
    }

    // =========================================================================
    // 2. BACKUP & RESTORE VERIFICATION
    // =========================================================================
    console.log('\n[2/5] Backup & Restore Verification...');

    const isoDbPath = path.join(tempRoot, `backup_src_${suffix}.db`);
    const isoStorage = new SqliteStorageRepository(isoDbPath, { ...process.env, STORAGE_ENGINE: 'sqlite' });

    const bUserA = await isoStorage.users.createUser(`ba_${suffix}@example.com`, 'h', 's', 30, 'creator');
    const bScanA = await isoStorage.scans.createScan({
      id: `b_scan_${suffix}`,
      userId: bUserA.id,
      videoTitle: 'Backup Verification Scan',
      videoFilename: 'b.mp4',
      videoPath: 'uploads/b.mp4',
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Risk report'],
      creditsUsed: 2,
      createdAt: nowIso,
      completedAt: nowIso,
    });
    await isoStorage.scans.saveReport(bScanA.id, { scanId: bScanA.id, overallRisk: 'LOW_RISK', riskSummary: 'OK' } as any, { systemBypass: true });
    await isoStorage.evidence.saveEvidence(
      bScanA.id,
      [
        {
          id: `b_ev_${suffix}`,
          scanId: bScanA.id,
          domain: 'video_audio',
          timestampStart: 0,
          timestampEnd: 3,
          timestampLabel: '00:00',
          type: 'narration',
          category: 'original_contribution',
          severity: 'info',
          confidenceLevel: 'HIGH',
          provenance: 'measured_audio',
          source: 'test',
          label: 'Backup Evidence',
          details: 'Details',
        },
      ],
      { systemBypass: true }
    );
    await isoStorage.fingerprints.saveFingerprints(
      bScanA.id,
      [
        {
          id: `b_fp_${suffix}`,
          scanId: bScanA.id,
          userId: bUserA.id,
          fingerprintType: 'media_sha256',
          algorithm: 'sha256',
          algorithmVersion: 'sha256-v1',
          fingerprintHash: 'abc123',
          signatureCount: 1,
          provenance: 'test',
          sourceStage: 'Media inspection',
        },
      ],
      { systemBypass: true }
    );
    await isoStorage.detectionHistory.appendEvents(
      bScanA.id,
      [
        {
          id: `b_dh_${suffix}`,
          scanId: bScanA.id,
          userId: bUserA.id,
          detectionType: 'original_contribution',
          detectionKey: `b_key_${suffix}`,
          resultStatus: 'New',
          processingVersion: '1.0.0',
          idempotencyKey: `b_dh_idem_${suffix}`,
        },
      ],
      { systemBypass: true }
    );
    await isoStorage.outcomeFeedback.createFeedback({
      scanId: bScanA.id,
      userId: bUserA.id,
      category: 'remediation_outcome',
      outcomeValue: 'published_no_issue',
      idempotencyKey: `b_fb_idem_${suffix}`,
    });
    await isoStorage.channelProfiles.saveProfile(bUserA.id, {
      userId: bUserA.id,
      channelTopic: 'Tech',
      contentType: 'educational',
      productionWorkflow: 'Tutorial',
      thirdPartyFootageUsage: 'none',
      originalVoiceNarration: 'always',
      aiAssistedContent: false,
      typicalSources: 'Original',
      updatedAt: nowIso,
    });

    // Test single-quote path escaping in VACUUM INTO (SQL injection / syntax hardening)
    const quotedBackupDir = path.join(tempRoot, `backup'dir_${suffix}`);
    const backupMeta = await isoStorage.createBackup(quotedBackupDir);
    check(fs.existsSync(backupMeta.backupPath) && backupMeta.sizeBytes > 0, 'Backup: createBackup handles single quotes safely without SQL syntax error');

    // Restore into isolated target DB and verify ALL Moat & billing counts
    const restoreDest = path.join(tempRoot, `restored_isolated_${suffix}.db`);
    const restoreRes = await isoStorage.restoreBackup(backupMeta.backupPath, restoreDest);
    check(restoreRes.restored === true, 'Backup: Isolated restore succeeds cleanly');
    check(
      restoreRes.recordCounts.users >= 1 &&
      restoreRes.recordCounts.scans === 1 &&
      restoreRes.recordCounts.reports === 1 &&
      restoreRes.recordCounts.evidence === 1 &&
      restoreRes.recordCounts.fingerprints === 1 &&
      restoreRes.recordCounts.detectionHistory === 1 &&
      restoreRes.recordCounts.policyVersions >= 1 &&
      restoreRes.recordCounts.outcomeFeedback === 1 &&
      restoreRes.recordCounts.channelProfiles === 1,
      'Backup: Restored counts include all core, billing, and Moat tables'
    );

    // Negative check 1: Refuse overwrite existing target
    let overwriteBlocked = false;
    try {
      await isoStorage.restoreBackup(backupMeta.backupPath, restoreDest);
    } catch (err: any) {
      overwriteBlocked = String(err?.message || '').includes('Refusing to overwrite');
    }
    check(overwriteBlocked, 'Backup: Refuses to overwrite an existing file at restore target');

    // Negative check 2: Refuse restore into active DB or production DB (including symlink)
    let activeTargetBlocked = false;
    try {
      await isoStorage.restoreBackup(backupMeta.backupPath, isoDbPath);
    } catch (err: any) {
      activeTargetBlocked = String(err?.message || '').includes('Refusing to overwrite') || String(err?.message || '').includes('active or production');
    }
    check(activeTargetBlocked, 'Backup: Refuses to restore over live/active database path');

    const symlinkProdDest = path.join(tempRoot, `link_to_prod_${suffix}.db`);
    fs.symlinkSync(path.resolve(process.cwd(), 'data', 'videorisk.db'), symlinkProdDest);
    let prodSymlinkBlocked = false;
    try {
      await isoStorage.restoreBackup(backupMeta.backupPath, symlinkProdDest);
    } catch {
      prodSymlinkBlocked = true;
    }
    check(prodSymlinkBlocked, 'Backup: Refuses to restore into symlink pointing at production videorisk.db');

    // Negative check 3: Reject corrupted backup file and clean up target
    const corruptBackupPath = path.join(tempRoot, `corrupt_${suffix}.db`);
    fs.writeFileSync(corruptBackupPath, 'THIS_IS_NOT_A_SQLITE_DATABASE_FILE');
    const corruptRestoreTarget = path.join(tempRoot, `corrupt_target_${suffix}.db`);
    let corruptRejected = false;
    try {
      await isoStorage.restoreBackup(corruptBackupPath, corruptRestoreTarget);
    } catch {
      corruptRejected = true;
    }
    check(corruptRejected && !fs.existsSync(corruptRestoreTarget), 'Backup: Rejects corrupt backup and cleans up failed restore artifact');

    // Negative check 4: Reject backup missing required Moat tables / incompatible migration version
    const partialDbPath = path.join(tempRoot, `partial_schema_${suffix}.db`);
    const partialDb = new DatabaseSync(partialDbPath);
    partialDb.exec('CREATE TABLE users (id TEXT PRIMARY KEY); CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY); INSERT INTO schema_migrations VALUES (2);');
    partialDb.close();
    const partialRestoreTarget = path.join(tempRoot, `partial_target_${suffix}.db`);
    let missingSchemaRejected = false;
    try {
      await isoStorage.restoreBackup(partialDbPath, partialRestoreTarget);
    } catch (err: any) {
      missingSchemaRejected = String(err?.message || '').includes('missing required schema tables');
    }
    check(missingSchemaRejected && !fs.existsSync(partialRestoreTarget), 'Backup: Rejects partial/unmigrated DB missing Moat tables and cleans up');

    // Negative check 5: Reject FK violations inside backup
    const fkBrokenCopy = path.join(tempRoot, `fk_broken_${suffix}.db`);
    fs.copyFileSync(backupMeta.backupPath, fkBrokenCopy);
    const brokenDb = new DatabaseSync(fkBrokenCopy);
    brokenDb.exec('PRAGMA foreign_keys = OFF;');
    brokenDb.exec(`INSERT INTO detection_history (id, scan_id, user_id, detection_type, detection_key, result_status, processing_version, idempotency_key, detected_at, created_at) VALUES ('dh_orphan', 'missing_scan', 'missing_user', 'original_contribution', 'k', 'New', '1.0', 'k1', '${nowIso}', '${nowIso}');`);
    brokenDb.close();
    const fkRestoreTarget = path.join(tempRoot, `fk_target_${suffix}.db`);
    let fkRejected = false;
    try {
      await isoStorage.restoreBackup(fkBrokenCopy, fkRestoreTarget);
    } catch (err: any) {
      fkRejected = String(err?.message || '').includes('foreign_key_check');
    }
    check(fkRejected && !fs.existsSync(fkRestoreTarget), 'Backup: Rejects backup with orphaned FK rows and cleans up');

    // Negative check 6: Reject unsafe control chars
    let nullByteRejected = false;
    try {
      await isoStorage.createBackup(`${tempRoot}\0evil`);
    } catch {
      nullByteRejected = true;
    }
    check(nullByteRejected, 'Backup: Rejects null bytes / unsafe control characters in targetDir');

    await isoStorage.close();

    // =========================================================================
    // 3. DATA RETENTION & LIFECYCLE VERIFICATION
    // =========================================================================
    console.log('\n[3/5] Data Retention & Lifecycle Verification...');

    const retDbPath = path.join(tempRoot, `ret_${suffix}.db`);
    const retUploadDir = path.join(tempRoot, `ret_uploads_${suffix}`);
    const retProxiesDir = path.join(retUploadDir, 'proxies');
    const retOcrDir = path.join(retUploadDir, 'ocr_frames');
    fs.mkdirSync(retProxiesDir, { recursive: true });
    fs.mkdirSync(retOcrDir, { recursive: true });

    const retStorage = new SqliteStorageRepository(retDbPath, { ...process.env, STORAGE_ENGINE: 'sqlite' });
    const retUser = await retStorage.users.createUser(`ret_user_${suffix}@example.com`, 'h', 's', 40, 'creator');

    // Disabled by default
    const defCfg = resolveRetentionConfiguration({});
    check(!defCfg.enabled && defCfg.mediaRetentionHours === 168 && defCfg.tempArtifactRetentionHours === 24, 'Retention: Disabled by default with documented 168h/24h defaults');

    // Protected trusted demo asset vs expired user media vs running job media vs OCR temp dir
    const trustedDemoFilename = `trusted_fixture_${suffix}.mp4`;
    const trustedDemoPath = path.join(retUploadDir, trustedDemoFilename);
    fs.writeFileSync(trustedDemoPath, 'trusted-demo');
    registerTrustedPublicMedia(trustedDemoFilename);

    const oldDate = new Date(Date.now() - 200 * 3600 * 1000).toISOString();
    const expiredMedia = path.join(retUploadDir, `expired_${suffix}.mp4`);
    const runningMedia = path.join(retUploadDir, `running_${suffix}.mp4`);
    const staleOcrFile = path.join(retOcrDir, 'ocr_frame_001.png');
    fs.writeFileSync(expiredMedia, 'old-video');
    fs.writeFileSync(runningMedia, 'running-video');
    fs.writeFileSync(staleOcrFile, 'ocr-png');
    const oldDateObj = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(staleOcrFile, oldDateObj, oldDateObj);

    await retStorage.scans.createScan({
      id: `scan_ret_trusted_${suffix}`,
      userId: retUser.id,
      videoTitle: 'Trusted Demo Scan',
      videoFilename: trustedDemoFilename,
      videoPath: trustedDemoPath,
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Risk report'],
      creditsUsed: 1,
      createdAt: oldDate,
      completedAt: oldDate,
    });

    await retStorage.scans.createScan({
      id: `scan_ret_old_${suffix}`,
      userId: retUser.id,
      videoTitle: 'Expired Scan',
      videoFilename: 'expired.mp4',
      videoPath: expiredMedia,
      scanMode: 'standard',
      status: 'COMPLETED',
      currentStage: 'Risk report',
      completedStages: ['Upload', 'Risk report'],
      creditsUsed: 1,
      createdAt: oldDate,
      completedAt: oldDate,
    });

    await retStorage.scans.createScan({
      id: `scan_ret_running_${suffix}`,
      userId: retUser.id,
      videoTitle: 'Running Aged Scan',
      videoFilename: 'running.mp4',
      videoPath: runningMedia,
      scanMode: 'standard',
      status: 'PROCESSING_AUDIO',
      currentStage: 'Audio & transcript',
      completedStages: ['Upload'],
      creditsUsed: 1,
      createdAt: oldDate,
    });
    const claimed = await retStorage.queue.claimNextJob('worker_ret_test', 60000);
    assert.ok(claimed && claimed.scanId === `scan_ret_running_${suffix}`);

    const retSvc = new RetentionService({
      storage: retStorage,
      uploadDir: retUploadDir,
      env: { ...process.env, RETENTION_CLEANUP_ENABLED: 'true', MEDIA_RETENTION_HOURS: '168', TEMP_ARTIFACT_RETENTION_HOURS: '24' },
      trustedPublicFilenames: new Set([trustedDemoFilename]),
    });

    retSvc.startScheduler({ initialDelayMs: 60000 });
    retSvc.stopScheduler();

    const sweep = await retSvc.runCleanupSweep();
    unregisterTrustedPublicMedia(trustedDemoFilename);

    check(sweep.executed && !fs.existsSync(expiredMedia), 'Retention: Expired scan raw media cleaned up');
    check(fs.existsSync(runningMedia), 'Retention: Active RUNNING job media protected from expiration');
    check(fs.existsSync(trustedDemoPath), 'Retention: Trusted public fixture asset protected from cleanup');
    check(!fs.existsSync(staleOcrFile), 'Retention: Stale OCR frame temp artifact swept');

    // Account deletion guards RUNNING job (409) then succeeds once completed and preserves billing audit archive
    const runningDeleteOutcome = await executePermanentAccountDeletion(retUser, {
      storage: retStorage,
      uploadDir: retUploadDir,
      env: process.env,
    });
    check(!runningDeleteOutcome.ok && runningDeleteOutcome.statusCode === 409, 'Lifecycle: Account deletion refuses (409) while user has active RUNNING job');

    await retStorage.queue.completeJob(claimed!.id, 'worker_ret_test', claimed!.leaseToken!);
    await retStorage.scans.updateScan(`scan_ret_running_${suffix}`, { status: 'COMPLETED', completedAt: nowIso }, { systemBypass: true });
    const delOutcome = await executePermanentAccountDeletion(retUser, {
      storage: retStorage,
      uploadDir: retUploadDir,
      env: process.env,
    });
    check(
      delOutcome.ok &&
      !!delOutcome.anonymizedSubjectId &&
      (await retStorage.users.getUser(retUser.id)) === null &&
      (await retStorage.getBillingAuditArchive!(delOutcome.anonymizedSubjectId)).length >= 1,
      'Lifecycle: Account deletion purges user & Moat records while preserving anonymized billing archive'
    );
    await retStorage.close();

    // =========================================================================
    // 4. SMTP EMAIL DELIVERY & HEADER / LOG SAFETY (MOCK TRANSPORT)
    // =========================================================================
    console.log('\n[4/5] SMTP Email Delivery & Log Sanitization Verification...');

    check(resolveSmtpConfiguration({ SMTP_USER: 'u@example.com' }).reason === 'SMTP_HOST_MISSING', 'SMTP: Orphan SMTP_USER without SMTP_HOST rejected');
    check(resolveSmtpConfiguration({ SMTP_HOST: 'smtp.example.com', SMTP_USER: 'u@example.com' }).reason === 'SMTP_AUTH_INCOMPLETE', 'SMTP: Missing SMTP_PASS rejected fail-closed');
    check(resolveSmtpConfiguration({ SMTP_HOST: 'smtp.example.com', SMTP_PORT: '99999', SMTP_FROM: 'no-reply@example.com' }).reason === 'INVALID_SMTP_PORT', 'SMTP: Out-of-range SMTP_PORT rejected');
    check(resolveSmtpConfiguration({ SMTP_HOST: 'smtp.example.com', SMTP_SECURE: 'maybe', SMTP_FROM: 'no-reply@example.com' }).reason === 'INVALID_SMTP_SECURE', 'SMTP: Invalid SMTP_SECURE rejected');
    check(resolveSmtpConfiguration({ SMTP_HOST: 'smtp.example.com', SMTP_FROM: 'Bad\r\nBcc:evil@example.com' }).reason === 'INVALID_SMTP_FROM', 'SMTP: CRLF header injection in SMTP_FROM rejected');
    check(resolveSmtpConfiguration({ SMTP_HOST: 'smtp.example.com', SMTP_FROM: 'no-at-symbol' }).reason === 'INVALID_SMTP_FROM', 'SMTP: Malformed SMTP_FROM without @ rejected');
    check(resolveSmtpConfiguration({ SMTP_HOST: 'smtp.example.com', SMTP_FROM: 'ok@example.com\0' }).reason === 'INVALID_SMTP_FROM', 'SMTP: Null byte in SMTP_FROM rejected');

    const mockEmailSvc = new EmailService();
    const secretToken = 'tok_super_secret_reset_value_abcdef1234567890abcdef1234567890';
    const secretPass = 'SmtpSecretPass!987';
    const smtpEnv = {
      ...process.env,
      NODE_ENV: 'production',
      APP_BASE_URL: 'https://videorisk.example.com',
      SMTP_HOST: 'smtp.example.com',
      SMTP_PORT: '587',
      SMTP_SECURE: 'false',
      SMTP_USER: 'mailer@example.com',
      SMTP_PASS: secretPass,
      SMTP_FROM: 'VideoRisk <no-reply@example.com>',
    };

    let capturedResetUrl = '';
    mockEmailSvc.setTransportFactoryForTest(() => ({
      sendMail: async (opts) => {
        capturedResetUrl = opts.text;
        return { messageId: '<msg-ok-1@example.com>', accepted: [opts.to], rejected: [] };
      },
    }));

    const sentRes = await mockEmailSvc.sendPasswordResetEmail(
      { recipientEmail: 'creator@example.com', resetToken: secretToken, expiresInMinutes: 60 },
      smtpEnv
    );
    check(
      sentRes.configured && sentRes.sent && capturedResetUrl.includes(`https://videorisk.example.com/?resetToken=${encodeURIComponent(secretToken)}`),
      'SMTP: Mock transport sends reset email with validated HTTPS reset URL'
    );

    const capturedLogs: string[] = [];
    const origConsoleError = console.error;
    console.error = (...args: any[]) => { capturedLogs.push(args.map(String).join(' ')); };
    try {
      mockEmailSvc.setTransportFactoryForTest(() => ({
        sendMail: async () => {
          throw new Error(`AUTH failed for user=mailer@example.com pass=${secretPass} resetToken=${secretToken}`);
        },
      }));
      const failRes = await mockEmailSvc.sendPasswordResetEmail(
        { recipientEmail: 'creator@example.com', resetToken: secretToken },
        smtpEnv
      );
      const joinedLogs = capturedLogs.join('\n');
      check(
        failRes.configured &&
        !failRes.sent &&
        failRes.reason === 'SMTP_DELIVERY_FAILED' &&
        !joinedLogs.includes(secretPass) &&
        !joinedLogs.includes(secretToken) &&
        !(failRes.error || '').includes(secretPass) &&
        !(failRes.error || '').includes(secretToken),
        'SMTP: Transport error fails safely and redacts credentials and reset tokens'
      );

      mockEmailSvc.setTransportFactoryForTest(() => ({
        sendMail: async (opts) => ({ accepted: [], rejected: [opts.to] }),
      }));
      const rejRes = await mockEmailSvc.sendPasswordResetEmail(
        { recipientEmail: 'bounced@example.com', resetToken: secretToken },
        smtpEnv
      );
      check(!rejRes.sent && rejRes.reason === 'SMTP_RECIPIENT_REJECTED', 'SMTP: Rejected recipient returns { sent: false, reason: SMTP_RECIPIENT_REJECTED }');
    } finally {
      console.error = origConsoleError;
      mockEmailSvc.setTransportFactoryForTest(null);
    }

    // =========================================================================
    // 5. STRIPE BOUNDARY & ACTIVE STORAGE CHECK
    // =========================================================================
    console.log('\n[5/5] Stripe Configuration & Portal Storage Isolation Check...');

    process.env.NODE_ENV = 'production';
    delete process.env.STRIPE_SECRET_KEY;
    const unconfiguredBilling = new BillingService();
    unconfiguredBilling.setStorageForTest(memEvStore);
    let portalMissingStripeStatus = 0;
    try {
      await unconfiguredBilling.createCustomerPortalSession(memUserA.id, 'https://example.com');
    } catch (err: any) {
      portalMissingStripeStatus = err?.statusCode || 500;
    }
    check(portalMissingStripeStatus === 500, 'Stripe: Portal session creation fails safely when Stripe secret is not configured');

    process.env.NODE_ENV = 'test';
    process.env.STRIPE_SECRET_KEY = 'sk_test_fake_isolated_only';
    const isolatedBilling = new BillingService();
    isolatedBilling.setStorageForTest(memEvStore);
    let isolatedUserFound = false;
    try {
      await isolatedBilling.createCustomerPortalSession(memUserA.id, 'http://localhost:3000');
    } catch (err: any) {
      // memUserA exists only in memEvStore (not global sqlite storage), so 400 (no stripeCustomerId) proves activeStorage was used instead of 404 User not found
      isolatedUserFound = err?.statusCode === 400;
    }
    check(isolatedUserFound, 'Stripe: createCustomerPortalSession resolves user via activeStorage override (not global singleton)');

    console.log(`\n🎉 SUITE 34 PASSED: ${assertions}/${assertions} commercial & security assertions passed!`);
  } finally {
    server.close();
    for (const [k, v] of Object.entries(origEnvSnapshot)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const f of createdUploadFiles) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch { /* ignore */ }
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith(path.join('tests', 'commercial_security_verification.test.ts'));
if (isDirectExecution) {
  runCommercialSecurityVerificationTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ COMMERCIAL & SECURITY VERIFICATION FAILED:', err);
      process.exit(1);
    });
}
