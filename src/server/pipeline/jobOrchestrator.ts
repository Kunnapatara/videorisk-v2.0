import crypto from 'crypto';
import { storage, IStorageRepository } from '../storage';
import { mediaInspector, MediaInspectionError } from './mediaInspector';
import { proxyGenerator, ProxyGenerationError } from './proxyGenerator';
import { audioProcessor, AudioProcessingError } from './audioProcessor';
import { videoProcessor, VideoProcessingError, sanitizeOcrDiagnostic } from './videoProcessor';
import { thumbnailInspector } from './thumbnailInspector';
import { policyIntelligenceEngine } from '../intelligence/policyIntelligence';
import {
  PolicyManifestIntegrityError,
  validatePolicyManifestStructure,
  verifyPolicyVersionIntegrity,
} from '../intelligence/policyIntegrity';
import { creditService } from '../services/creditService';
import { analyticsService } from '../services/analyticsService';
import { isVerifiedOwnerUser } from '../services/ownerAuth';
import {
  buildDetectionHistoryEventsForScan,
  buildFailedScanDetectionHistoryEvent,
  extractAudioSpectralFingerprint,
  extractMediaSha256Fingerprint,
  extractVisualDhashFingerprint,
  resolvePolicyStatus,
} from '../services/intelligenceRepositoryService';
import {
  FingerprintRecord,
  PolicyManifest,
  PolicyStatus,
  ScanJob,
  ScanStage,
  JobStatus,
  ThumbnailMetadata,
  JobQueueRecord,
  FencingError,
  ReScanComparison,
  RiskReport,
  VideoOcrResult,
} from '../../types';

export interface JobOrchestratorPipelineDeps {
  mediaInspector?: Pick<typeof mediaInspector, 'inspect'>;
  proxyGenerator?: Pick<typeof proxyGenerator, 'generateProxyIfNeeded'>;
  audioProcessor?: Pick<typeof audioProcessor, 'analyzeAudio'>;
  videoProcessor?: Pick<typeof videoProcessor, 'analyzeVideo' | 'performVideoOcr' | 'cleanupFrames'>;
  thumbnailInspector?: Pick<typeof thumbnailInspector, 'inspect'>;
  policyIntelligenceEngine?: Pick<typeof policyIntelligenceEngine, 'generateEvidenceTimeline' | 'buildReport' | 'generateComparison'>;
}

export class JobOrchestrator {
  private activeJobs = new Set<string>();
  private activeExecutions = new Set<Promise<void>>();
  private activePolls = new Set<Promise<void>>();
  private workerId = `worker_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
  private isWorkerRunning = false;
  private isShuttingDown = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private staleRecoveryTimer: NodeJS.Timeout | null = null;
  private maxConcurrentJobs = 2;
  private currentRunningCount = 0;
  private storageRepo: IStorageRepository;
  private deps: Required<JobOrchestratorPipelineDeps>;
  private customEnv?: NodeJS.ProcessEnv;

  constructor(
    customStorage?: IStorageRepository,
    autoStart: boolean = true,
    pipelineDeps?: JobOrchestratorPipelineDeps,
    customEnv?: NodeJS.ProcessEnv
  ) {
    this.storageRepo = customStorage || storage;
    this.customEnv = customEnv;
    this.deps = {
      mediaInspector: pipelineDeps?.mediaInspector || mediaInspector,
      proxyGenerator: pipelineDeps?.proxyGenerator || proxyGenerator,
      audioProcessor: pipelineDeps?.audioProcessor || audioProcessor,
      videoProcessor: pipelineDeps?.videoProcessor || videoProcessor,
      thumbnailInspector: pipelineDeps?.thumbnailInspector || thumbnailInspector,
      policyIntelligenceEngine: pipelineDeps?.policyIntelligenceEngine || policyIntelligenceEngine
    };
    if (autoStart) {
      this.startWorker();
    }
  }

  private getEnv(): NodeJS.ProcessEnv {
    return this.customEnv || process.env;
  }

  public startWorker(): void {
    if (this.isWorkerRunning) return;
    this.isShuttingDown = false;
    this.isWorkerRunning = true;

    // Periodic job queue polling
    this.pollTimer = setInterval(() => {
      this.pollQueue();
    }, 500);
    if (this.pollTimer.unref) this.pollTimer.unref();

    // Periodic stale job recovery (every 15s)
    this.staleRecoveryTimer = setInterval(() => {
      this.storageRepo.queue.recoverStaleJobs(60000).catch(err => {
        console.warn('[JobOrchestrator] Error recovering stale jobs:', err);
      });
    }, 15000);
    if (this.staleRecoveryTimer.unref) this.staleRecoveryTimer.unref();

    // Initial check for recovery from server restart
    this.storageRepo.queue.recoverStaleJobs(60000).catch(() => {});
  }

  public stopWorker(): void {
    this.isWorkerRunning = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.staleRecoveryTimer) {
      clearInterval(this.staleRecoveryTimer);
      this.staleRecoveryTimer = null;
    }
  }

  public beginShutdown(): void {
    this.isShuttingDown = true;
    this.stopWorker();
  }

  public isShutdownRequested(): boolean {
    return this.isShuttingDown;
  }

  public getActiveJobCount(): number {
    return Math.max(this.currentRunningCount, this.activeExecutions.size);
  }

  public async drainActiveJobs(timeoutMs: number = 8000): Promise<{ drained: boolean; remainingJobs: number }> {
    this.beginShutdown();

    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.activeExecutions.size > 0 || this.currentRunningCount > 0 || this.activePolls.size > 0) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return {
          drained: false,
          remainingJobs: this.getActiveJobCount() + this.activePolls.size,
        };
      }

      const pending = [...this.activeExecutions, ...this.activePolls];
      if (pending.length === 0) {
        await this.sleep(Math.min(25, remainingMs));
        continue;
      }

      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remainingMs);
        }),
      ]);
      if (timer) clearTimeout(timer);
    }

    return { drained: true, remainingJobs: 0 };
  }

  /**
   * Wakes worker to process scan.
   * createScan() is the authoritative durable queue-job creator.
   * If the job was not already enqueued, enqueues it idempotently.
   */
  public startJob(scanId: string): void {
    if (this.isShuttingDown) {
      console.warn(`[JobOrchestrator] Skipping startJob(${scanId}) because worker shutdown is in progress.`);
      return;
    }
    this.storageRepo.queue.getJobByScanId(scanId).then(existing => {
      if (this.isShuttingDown) return;
      if (existing) {
        this.triggerPoll();
      } else {
        this.storageRepo.queue.enqueueJob(scanId).then(() => {
          if (!this.isShuttingDown) {
            this.triggerPoll();
          }
        }).catch(err => {
          console.error(`[JobOrchestrator] Failed to enqueue fallback job ${scanId}:`, err);
        });
      }
    }).catch(() => {
      if (!this.isShuttingDown) {
        this.triggerPoll();
      }
    });
  }

  public triggerPoll(): void {
    if (!this.isWorkerRunning || this.isShuttingDown) {
      return;
    }
    setImmediate(() => {
      if (!this.isWorkerRunning || this.isShuttingDown) {
        return;
      }
      void this.pollQueue();
    });
  }

  private pollQueue(): Promise<void> {
    if (!this.isWorkerRunning || this.isShuttingDown) {
      return Promise.resolve();
    }

    const pollPromise = this.runPollLoop();
    this.activePolls.add(pollPromise);
    pollPromise.finally(() => {
      this.activePolls.delete(pollPromise);
    });
    return pollPromise;
  }

  private async releaseClaimedJobOnShutdown(job: JobQueueRecord): Promise<void> {
    const leaseToken = job.leaseToken || undefined;
    if (!leaseToken || job.lockedBy !== this.workerId) {
      console.warn(
        `[JobOrchestrator] Shutdown raced with claim for job ${job.id}, but valid worker lease ownership was unavailable (lockedBy=${job.lockedBy ?? 'none'}); leaving lease expiry recovery to recoverStaleJobs.`
      );
      return;
    }

    try {
      await this.storageRepo.queue.failJob(
        job.id,
        'Worker shutdown requested before job execution began',
        true,
        0,
        this.workerId,
        leaseToken
      );
      console.info(
        `[JobOrchestrator] Released claimed job ${job.id} (scan=${job.scanId}) back to RETRYABLE because shutdown started during claim.`
      );
    } catch (err: any) {
      console.warn(
        `[JobOrchestrator] Failed to explicitly release claimed job ${job.id} during shutdown; stale lease recovery will reclaim it:`,
        err?.message || err
      );
    }
  }

  private async runPollLoop(): Promise<void> {
    while (this.isWorkerRunning && !this.isShuttingDown && this.currentRunningCount < this.maxConcurrentJobs) {
      try {
        const job = await this.storageRepo.queue.claimNextJob(this.workerId, 60000);
        if (!job) break;

        if (!this.isWorkerRunning || this.isShuttingDown) {
          await this.releaseClaimedJobOnShutdown(job);
          break;
        }

        this.currentRunningCount++;
        this.activeJobs.add(job.scanId);

        const execPromise = this.executeJob(job)
          .catch(err => {
            console.error(`[JobOrchestrator] Unhandled error executing job ${job.id}:`, err);
          })
          .finally(() => {
            this.currentRunningCount--;
            this.activeJobs.delete(job.scanId);
            // Check if more jobs are waiting (no-op if worker stopped or shutting down)
            this.triggerPoll();
          });
        this.activeExecutions.add(execPromise);
        execPromise.finally(() => {
          this.activeExecutions.delete(execPromise);
        });
      } catch (err) {
        console.warn('[JobOrchestrator] Queue polling error:', err);
        break;
      }
    }
  }

  public async executeJob(job: JobQueueRecord, customHeartbeatIntervalMs?: number): Promise<void> {
    const scanId = job.scanId;
    const leaseToken = job.leaseToken || undefined;
    const leaseDurationMs = job.leaseDurationMs || 60000;
    let leaseLost = false;
    let consecutiveRenewalErrors = 0;
    const maxConsecutiveRenewalErrors = 2;
    let lastSuccessfulHeartbeat = Date.now();
    const abortController = new AbortController();
    let heartbeatTimer: NodeJS.Timeout | null = null;

    // Heartbeat: renew lease periodically while executing to prevent premature reclamation on long scans
    const heartbeatInterval = customHeartbeatIntervalMs || 15000;
    heartbeatTimer = setInterval(async () => {
      try {
        const renewed = await this.storageRepo.queue.renewLease(job.id, this.workerId, leaseToken, leaseDurationMs);
        if (!renewed) {
          // Confirmed loss of ownership (reclaimed or cancelled)
          leaseLost = true;
          abortController.abort();
          if (heartbeatTimer) clearInterval(heartbeatTimer);
          console.warn(`[JobOrchestrator] Heartbeat renewal confirmed lease lost for job ${job.id}`);
          return;
        }
        // Successful renewal
        consecutiveRenewalErrors = 0;
        lastSuccessfulHeartbeat = Date.now();
      } catch (err: any) {
        // Distinguish transient storage error vs confirmed loss
        consecutiveRenewalErrors++;
        const elapsedSinceSuccess = Date.now() - lastSuccessfulHeartbeat;
        console.warn(`[JobOrchestrator] Heartbeat renewal error (${consecutiveRenewalErrors}/${maxConsecutiveRenewalErrors}) for job ${job.id}:`, err?.message || err);

        // Fail-closed if errors accumulate or elapsed time approaches lease expiry
        if (consecutiveRenewalErrors >= maxConsecutiveRenewalErrors || elapsedSinceSuccess >= leaseDurationMs * 0.75) {
          leaseLost = true;
          abortController.abort();
          if (heartbeatTimer) clearInterval(heartbeatTimer);
          console.warn(`[JobOrchestrator] Heartbeat renewal error threshold reached; failing closed for job ${job.id}`);
        }
      }
    }, heartbeatInterval);
    if (heartbeatTimer.unref) heartbeatTimer.unref();

    const jobStartedAt = Date.now();
    try {
      const summary = await this.processJob(scanId, leaseToken, abortController.signal, () => leaseLost);

      if (leaseLost || abortController.signal.aborted) {
        console.warn(`[JobOrchestrator] Stale worker lease lost during processing for job ${job.id}. Skipping completion.`);
        return;
      }

      await this.storageRepo.queue.completeJob(job.id, this.workerId, leaseToken);

      await analyticsService.trackSafe(
        {
          eventName: 'analysis_completed',
          userId: summary.userId,
          idempotencyKey: `analysis_completed:${scanId}`,
          properties: {
            analysisId: scanId,
            analysisMode: summary.scanMode,
            processingStatus: 'COMPLETED',
            processingDurationMs: Math.max(0, Date.now() - summary.startTime),
            isRescan: summary.isRescan,
          },
        },
        this.storageRepo
      );
    } catch (err: any) {
      // If lease was lost or this was a fencing violation, suppress state mutations and credit refunds
      if (leaseLost || abortController.signal.aborted || err instanceof FencingError || err.name === 'FencingError') {
        console.warn(`[JobOrchestrator] Fencing protection: superseded worker halted for job ${job.id} (scan ${scanId}) without side effects: ${err.message}`);
        return;
      }

      console.error(`[JobOrchestrator] Job ${job.id} for scan ${scanId} failed:`, err);

      const isPolicyIntegrityFailure =
        err instanceof PolicyManifestIntegrityError ||
        err?.name === 'PolicyManifestIntegrityError';

      const isTerminal = 
        err instanceof MediaInspectionError || 
        isPolicyIntegrityFailure ||
        err.message?.includes('Insufficient credits') ||
        job.attempts >= job.maxAttempts;

      if (!isTerminal) {
        // Retryable: backoff exponentially and synchronize scan status
        const backoffMs = Math.min(30000, 2000 * Math.pow(2, job.attempts));
        try {
          await this.storageRepo.scans.updateScan(scanId, {
            status: 'QUEUED',
            error: `Transient issue: retrying (attempt ${job.attempts}/${job.maxAttempts})...`
          }, leaseToken);
          await this.storageRepo.queue.failJob(job.id, err.message, true, backoffMs, this.workerId, leaseToken);
        } catch (fencingErr) {
          console.warn(`[JobOrchestrator] Stale worker fenced during retry update for job ${job.id}`);
        }
      } else {
        // Terminal failure: refund credits idempotently and mark scan failed
        let terminalRefundResult = { refunded: false, amount: 0 };
        try {
          terminalRefundResult = await this.storageRepo.scans.refundScanCredits(scanId, undefined, leaseToken);
          if (terminalRefundResult.refunded) {
            console.log(`[JobOrchestrator] Refunded ${terminalRefundResult.amount} credits for failed job ${scanId}`);
          }
        } catch (refundErr) {
          console.error(`[JobOrchestrator] Failed to execute credit refund for job ${scanId}:`, refundErr);
        }

        const preUpdateScan = await this.storageRepo.scans.getScan(scanId).catch(() => null);
        const isOwnerTestingScan = Boolean(
          preUpdateScan &&
          isVerifiedOwnerUser({ id: preUpdateScan.userId }, this.getEnv()) &&
          !terminalRefundResult.refunded
        );

        try {
          await this.storageRepo.scans.updateScan(scanId, {
            status: 'FAILED',
            error: (err instanceof MediaInspectionError || err instanceof VideoProcessingError || err instanceof AudioProcessingError || err instanceof ProxyGenerationError || isPolicyIntegrityFailure)
              ? err.message
              : isOwnerTestingScan
                ? 'We couldn’t complete this scan. Your video was not published or shared. No credits were deducted. Please try again.'
                : 'We couldn’t complete this scan. Your video was not published or shared. Credits have been refunded. Please try again.'
          }, leaseToken);

          if (preUpdateScan && this.storageRepo.detectionHistory) {
            try {
              let scanWithPolicy: ScanJob = {
                ...preUpdateScan,
                policyVersion: preUpdateScan.policyVersion ?? null,
                policySnapshotChecksum: preUpdateScan.policySnapshotChecksum ?? null,
                policyStatus: resolvePolicyStatus(preUpdateScan.policyVersion ?? null),
              };
              if (!isPolicyIntegrityFailure) {
                try {
                  const resolvedPolicy = await this.resolveAndValidateScanPolicy(preUpdateScan);
                  scanWithPolicy = {
                    ...preUpdateScan,
                    policyVersion: resolvedPolicy.policyVersion,
                    policySnapshotChecksum: resolvedPolicy.policySnapshotChecksum,
                    policyStatus: resolvedPolicy.policyStatus,
                  };
                } catch {
                  // Preserve preUpdateScan attribution if policy resolution fails during error reporting
                }
              }
              const failedEvent = buildFailedScanDetectionHistoryEvent(
                scanWithPolicy,
                err?.message || 'Scan processing failed',
                isPolicyIntegrityFailure ? 'policyIntegrity' : undefined
              );
              await this.storageRepo.detectionHistory.appendEvents(scanId, [failedEvent], leaseToken);
            } catch (histErr: any) {
              if (histErr instanceof FencingError || histErr?.name === 'FencingError') {
                throw histErr;
              }
              console.warn(`[JobOrchestrator] Non-fatal detection history failure write warning for ${scanId}:`, histErr?.message || histErr);
            }
          }

          await this.storageRepo.queue.failJob(job.id, err.message, false, 0, this.workerId, leaseToken);

          const failedScan = await this.storageRepo.scans.getScan(scanId).catch(() => null);
          const failureCategory =
            err instanceof MediaInspectionError
              ? 'MEDIA_INSPECTION_ERROR'
              : err?.message?.includes('Insufficient credits')
                ? 'INSUFFICIENT_CREDITS'
                : err instanceof VideoProcessingError
                  ? 'VIDEO_PROCESSING_ERROR'
                  : err instanceof AudioProcessingError
                    ? 'AUDIO_PROCESSING_ERROR'
                    : err instanceof ProxyGenerationError
                      ? 'PROXY_GENERATION_ERROR'
                      : 'PIPELINE_ERROR';

          await analyticsService.trackSafe(
            {
              eventName: 'analysis_failed',
              userId: failedScan?.userId || null,
              idempotencyKey: `analysis_failed:${scanId}`,
              properties: {
                analysisId: scanId,
                analysisMode: failedScan?.scanMode === 'deep' ? 'deep' : 'standard',
                processingStatus: 'FAILED',
                processingDurationMs: Math.max(0, Date.now() - jobStartedAt),
                failureCategory,
                isRescan: Boolean(failedScan?.isRescan),
              },
            },
            this.storageRepo
          );
        } catch (fencingErr) {
          console.warn(`[JobOrchestrator] Stale worker fenced during terminal failure update for job ${job.id}`);
        }
      }
    } finally {
      // Stop and clean up heartbeat resources in all execution paths
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    }
  }

  private async sleep(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private async resolveAndValidateScanPolicy(scan: ScanJob): Promise<{
    policyVersion: string | null;
    policySchemaVersion: string | null;
    policySnapshotChecksum: string | null;
    policyStatus: PolicyStatus;
    manifest: PolicyManifest | null;
  }> {
    const pinnedVersion = typeof scan.policyVersion === 'string' ? scan.policyVersion.trim() : '';

    if (pinnedVersion) {
      if (scan.policyStatus === 'LEGACY_UNVERSIONED') {
        throw new PolicyManifestIntegrityError(
          `Scan '${scan.id}' has pinned policyVersion '${pinnedVersion}' conflicting with LEGACY_UNVERSIONED status.`
        );
      }
      if (!this.storageRepo.policyVersions) {
        throw new PolicyManifestIntegrityError(
          `Scan '${scan.id}' requires policyVersion '${pinnedVersion}', but policyVersions repository is unavailable.`
        );
      }

      // Strictly fetch the pinned policy version ONLY — never fall back to active policy version.
      const pinned = await this.storageRepo.policyVersions.getPolicyVersion(pinnedVersion);
      if (!pinned) {
        throw new PolicyManifestIntegrityError(
          `Pinned policy version '${pinnedVersion}' for scan '${scan.id}' was not found. Refusing silent fallback.`
        );
      }

      const integrity = verifyPolicyVersionIntegrity(pinned);
      if (!integrity.integrityVerified) {
        throw new PolicyManifestIntegrityError(
          `Policy manifest integrity check failed for '${pinned.versionId}': ${integrity.integrityReason || integrity.integrityStatus}`
        );
      }

      const structure = validatePolicyManifestStructure(pinned.manifest);
      if (!structure.valid) {
        throw new PolicyManifestIntegrityError(
          `Policy manifest structure invalid for '${pinned.versionId}': ${structure.reason}`
        );
      }

      if (typeof scan.policySnapshotChecksum === 'string' && scan.policySnapshotChecksum.trim() !== '') {
        const expectedChecksum = scan.policySnapshotChecksum.trim().toLowerCase();
        if (expectedChecksum !== pinned.snapshotChecksum.trim().toLowerCase()) {
          throw new PolicyManifestIntegrityError(
            `Scan '${scan.id}' policySnapshotChecksum mismatch against pinned policy '${pinned.versionId}'.`
          );
        }
      }

      return {
        policyVersion: pinned.versionId,
        policySchemaVersion: pinned.schemaVersion,
        policySnapshotChecksum: pinned.snapshotChecksum,
        policyStatus: 'VERSIONED',
        manifest: pinned.manifest,
      };
    }

    // Scan has no pinned policyVersion: fail if contradictory checksum is present.
    if (typeof scan.policySnapshotChecksum === 'string' && scan.policySnapshotChecksum.trim() !== '') {
      throw new PolicyManifestIntegrityError(
        `Scan '${scan.id}' carries a policySnapshotChecksum without a policyVersion.`
      );
    }

    if (!this.storageRepo.policyVersions) {
      return {
        policyVersion: null,
        policySchemaVersion: null,
        policySnapshotChecksum: null,
        policyStatus: 'LEGACY_UNVERSIONED',
        manifest: null,
      };
    }

    const active = await this.storageRepo.policyVersions.getActivePolicyVersion();
    if (!active) {
      return {
        policyVersion: null,
        policySchemaVersion: null,
        policySnapshotChecksum: null,
        policyStatus: 'LEGACY_UNVERSIONED',
        manifest: null,
      };
    }

    const integrity = verifyPolicyVersionIntegrity(active);
    if (!integrity.integrityVerified) {
      throw new PolicyManifestIntegrityError(
        `Active policy manifest integrity check failed for '${active.versionId}': ${integrity.integrityReason || integrity.integrityStatus}`
      );
    }

    const structure = validatePolicyManifestStructure(active.manifest);
    if (!structure.valid) {
      throw new PolicyManifestIntegrityError(
        `Active policy manifest structure invalid for '${active.versionId}': ${structure.reason}`
      );
    }

    return {
      policyVersion: active.versionId,
      policySchemaVersion: active.schemaVersion,
      policySnapshotChecksum: active.snapshotChecksum,
      policyStatus: 'VERSIONED',
      manifest: active.manifest,
    };
  }

  private async processJob(
    scanId: string, 
    leaseToken?: string, 
    abortSignal?: AbortSignal, 
    isLeaseLost?: () => boolean
  ): Promise<{ userId: string; scanMode: 'standard' | 'deep'; isRescan: boolean; startTime: number }> {
    const checkLease = () => {
      if (abortSignal?.aborted || isLeaseLost?.()) {
        throw new FencingError(`Worker lease lost or superseded during processing of scan ${scanId}`);
      }
    };

    checkLease();
    const scan = await this.storageRepo.scans.getScan(scanId);
    if (!scan) throw new Error('Scan not found');

    const resolvedPolicy = await this.resolveAndValidateScanPolicy(scan);
    const effectivePolicyVersion = resolvedPolicy.policyVersion;
    const effectivePolicyChecksum = resolvedPolicy.policySnapshotChecksum;
    const effectivePolicySchemaVersion = resolvedPolicy.policySchemaVersion;
    const effectivePolicyStatus = resolvedPolicy.policyStatus;
    const effectiveScan: ScanJob = {
      ...scan,
      policyVersion: effectivePolicyVersion,
      policySnapshotChecksum: effectivePolicyChecksum,
      policyStatus: effectivePolicyStatus,
    };

    const startTime = Date.now();
    let tempFramesDirToClean: string | null = null;
    let deductedCredits = 0;

    try {
      // 1. Stage: Media inspection
      checkLease();
      await this.storageRepo.scans.updateScan(scanId, {
        status: 'INSPECTING',
        currentStage: 'Media inspection',
        completedStages: ['Upload'],
        ...(scan.policyVersion == null && effectivePolicyVersion
          ? {
              policyVersion: effectivePolicyVersion,
              policySnapshotChecksum: effectivePolicyChecksum,
              policyStatus: effectivePolicyStatus,
            }
          : {}),
      }, leaseToken);

      await analyticsService.trackSafe(
        {
          eventName: 'analysis_started',
          userId: scan.userId,
          idempotencyKey: `analysis_started:${scanId}`,
          properties: {
            analysisId: scanId,
            analysisMode: scan.scanMode,
            isRescan: Boolean(scan.isRescan),
          },
        },
        this.storageRepo
      );

      const inspectionStart = Date.now();
      const metadata = await this.deps.mediaInspector.inspect(scan.videoPath, scan.videoFilename);
      const inspectionMs = Date.now() - inspectionStart;

      // Check proxy requirements for 4K / UHD
      let proxyPath = scan.videoPath;
      if (metadata.isProxyUsed) {
        proxyPath = await this.deps.proxyGenerator.generateProxyIfNeeded(scan.videoPath, metadata);
      }

      checkLease();
      const scanUser = await this.storageRepo.users.getUser(scan.userId);
      const isOwnerTesting = Boolean(scanUser && isVerifiedOwnerUser(scanUser, this.getEnv()));

      let scanCreditsUsed = 0;
      if (isOwnerTesting) {
        await this.storageRepo.usage.recordUsage(
          scan.userId,
          scan.id,
          creditService.formatMinutes(metadata.durationSeconds),
          0,
          scan.scanMode,
          leaseToken
        );
      } else {
        // Deduct credits based on real duration
        const requiredCredits = creditService.calculateRequiredCredits(metadata.durationSeconds, scan.scanMode);
        const deducted = await this.storageRepo.scans.deductScanCredits(scanId, scan.userId, requiredCredits, leaseToken);

        if (!deducted) {
          throw new Error(`Insufficient credits. Required: ${requiredCredits} minute(s), but available balance is lower.`);
        }

        scanCreditsUsed = requiredCredits;
        deductedCredits = requiredCredits;
        await this.storageRepo.usage.recordUsage(
          scan.userId,
          scan.id,
          creditService.formatMinutes(metadata.durationSeconds),
          requiredCredits,
          scan.scanMode,
          leaseToken
        );
      }

      checkLease();
      await this.storageRepo.scans.updateScan(scanId, {
        metadata,
        proxyPath,
        creditsUsed: scanCreditsUsed,
        completedStages: ['Upload', 'Media inspection']
      }, leaseToken);

      const mediaShaFp = extractMediaSha256Fingerprint(scan, metadata);
      if (mediaShaFp && this.storageRepo.fingerprints) {
        checkLease();
        await this.storageRepo.fingerprints.saveFingerprints(scanId, [mediaShaFp], leaseToken);
      }

      await this.sleep(300);

      // 2. Stage: Audio & transcript
      checkLease();
      await this.storageRepo.scans.updateScan(scanId, {
        status: 'PROCESSING_AUDIO',
        currentStage: 'Audio & transcript',
        completedStages: ['Upload', 'Media inspection']
      }, leaseToken);
      const audioStart = Date.now();
      const audioResult = await this.deps.audioProcessor.analyzeAudio(proxyPath, metadata);
      const audioMs = Date.now() - audioStart;

      const audioFp = extractAudioSpectralFingerprint(scan, audioResult);
      if (audioFp && this.storageRepo.fingerprints) {
        checkLease();
        await this.storageRepo.fingerprints.saveFingerprints(scanId, [audioFp], leaseToken);
      }

      await this.sleep(300);

      // 3. Stage: Scene analysis
      checkLease();
      await this.storageRepo.scans.updateScan(scanId, {
        status: 'PROCESSING_VIDEO',
        currentStage: 'Scene analysis',
        completedStages: ['Upload', 'Media inspection', 'Audio & transcript']
      }, leaseToken);
      const videoStart = Date.now();
      const videoResult = await this.deps.videoProcessor.analyzeVideo(proxyPath, metadata, scan.scanMode);
      tempFramesDirToClean = videoResult.tempFramesDir;

      const visualFp = extractVisualDhashFingerprint(scan, videoResult);
      if (visualFp && this.storageRepo.fingerprints) {
        checkLease();
        await this.storageRepo.fingerprints.saveFingerprints(scanId, [visualFp], leaseToken);
      }

      // Execute Full-Video OCR (Phase 4.3) on sampled frames if video stream is present
      try {
        // Timeline-wide sampling: do not pass sampleIntervalSeconds so samples distribute across [0, dur]
        const videoOcr = await this.deps.videoProcessor.performVideoOcr(proxyPath, metadata, {
          maxFrames: scan.scanMode === 'deep' ? 30 : 15
        });
        videoResult.videoOcr = videoOcr;
        if (!videoResult.detectors) {
          videoResult.detectors = {};
        }
        videoResult.detectors.video_ocr = mapVideoOcrDetectorReport(videoOcr, metadata, scan.scanMode);
      } catch (ocrErr: any) {
        const sanitizedFailure = sanitizeOcrDiagnostic(
          String(ocrErr?.message || ocrErr || 'Full-video OCR execution failed'),
          240
        );
        console.warn('[JobOrchestrator] Video OCR execution failed:', sanitizedFailure);
        const failedVideoOcr: VideoOcrResult = {
          status: 'ANALYSIS_UNAVAILABLE',
          executionStatus: 'FAILED',
          failureClassification: 'OCR_ENGINE_FAILURE',
          failureReason: sanitizedFailure,
          framesInspected: 0,
          totalCandidateFrames: 0,
          coverageRatio: 0,
          samplingCoverageRatio: null,
          timelineCoverageStatus: 'NOT_VERIFIED',
          timelineCoverageRatio: null,
          ocrExecutionSuccessRatio: 0,
          plannedTimestamps: [],
          extractedTimestamps: [],
          succeededTimestamps: [],
          framesTargeted: 0,
          framesExtracted: 0,
          framesExtractionFailed: 0,
          framesAttempted: 0,
          framesSucceeded: 0,
          framesFailed: 0,
          framesOcrFailed: 0,
          framesSkipped: 0,
          isPartial: false,
          limitations: 'Full-video OCR execution raised an error and could not assess on-screen visual text. Manual review recommended.',
          executionDurationMs: 0,
          detectedFrames: [],
          allExtractedText: []
        };
        videoResult.videoOcr = failedVideoOcr;
        if (!videoResult.detectors) {
          videoResult.detectors = {};
        }
        videoResult.detectors.video_ocr = mapVideoOcrDetectorReport(failedVideoOcr, metadata, scan.scanMode);
      }

      const videoMs = Date.now() - videoStart;

      await this.sleep(300);

      // 4. Stage: Visual evidence
      checkLease();
      await this.storageRepo.scans.updateScan(scanId, {
        status: 'BUILDING_EVIDENCE',
        currentStage: 'Visual evidence',
        completedStages: ['Upload', 'Media inspection', 'Audio & transcript', 'Scene analysis']
      }, leaseToken);

      // Thumbnail Inspection if provided
      let thumbnailMetadata: ThumbnailMetadata | null = null;
      let thumbnailInspectionError: string | null = null;
      const thumbnailProvided = Boolean(scan.thumbnailPath && scan.thumbnailFilename);

      if (thumbnailProvided) {
        try {
          thumbnailMetadata = await this.deps.thumbnailInspector.inspect(scan.thumbnailPath!, scan.thumbnailFilename!);
        } catch (thumbErr: any) {
          thumbnailInspectionError = thumbErr?.message || 'Failed to inspect thumbnail image.';
          console.warn('[JobOrchestrator] Thumbnail inspection error:', thumbErr);
        }
      }

      // Fetch Channel Context Profile snapshot if exists for user
      const channelProfile = await this.storageRepo.channelProfiles.getProfile(scan.userId);

      const evidenceStart = Date.now();
      const policyContext = {
        policyVersion: effectivePolicyVersion,
        policySchemaVersion: effectivePolicySchemaVersion,
        policySnapshotChecksum: effectivePolicyChecksum,
        policyStatus: effectivePolicyStatus,
        manifest: resolvedPolicy.manifest,
      };
      const evidenceInput = {
        scanId,
        metadata,
        scanMode: scan.scanMode,
        audioResult,
        videoResult,
        videoTitle: scan.videoTitle,
        videoDescription: scan.videoDescription,
        videoTags: scan.videoTags,
        thumbnailMetadata,
        thumbnailProvided,
        thumbnailInspectionError,
        channelProfile,
        isRescan: scan.isRescan,
        policyContext,
      };
      const timeline = this.deps.policyIntelligenceEngine.generateEvidenceTimeline(evidenceInput);
      const evidenceMs = Date.now() - evidenceStart;

      await this.sleep(300);

      // 5. Stage: Policy analysis & Risk report
      checkLease();
      await this.storageRepo.scans.updateScan(scanId, {
        status: 'MAPPING_POLICY',
        currentStage: 'Policy analysis',
        completedStages: ['Upload', 'Media inspection', 'Audio & transcript', 'Scene analysis', 'Visual evidence']
      }, leaseToken);

      await this.sleep(300);

      checkLease();
      await this.storageRepo.scans.updateScan(scanId, {
        status: 'BUILDING_REPORT',
        currentStage: 'Risk report',
        completedStages: ['Upload', 'Media inspection', 'Audio & transcript', 'Scene analysis', 'Visual evidence', 'Policy analysis']
      }, leaseToken);
      const policyStart = Date.now();
      const report = this.deps.policyIntelligenceEngine.buildReport({
        ...evidenceInput,
        policyContext,
        benchmarkTimings: {
          totalProcessingSeconds: parseFloat(((Date.now() - startTime) / 1000).toFixed(2)),
          inspectionMs,
          audioProcessingMs: audioMs,
          videoAnalysisMs: videoMs,
          evidenceBuildingMs: evidenceMs,
          policyReasoningMs: Date.now() - policyStart,
        }
      }, timeline);

      const persistedEvidence = (Array.isArray(report.timeline) && report.timeline.length > 0)
        ? report.timeline
        : timeline;

      checkLease();
      await this.storageRepo.evidence.saveEvidence(scanId, persistedEvidence, leaseToken);

      checkLease();
      await this.storageRepo.scans.saveReport(scanId, report, leaseToken);

      // Save thumbnail metadata and channel profile snapshot on scan job record
      await this.storageRepo.scans.updateScan(scanId, {
        thumbnailMetadata: thumbnailMetadata || undefined,
        channelProfileSnapshot: channelProfile || undefined,
      }, leaseToken);

      const completedAt = new Date().toISOString();

      const persistedFingerprints: FingerprintRecord[] = this.storageRepo.fingerprints
        ? await this.storageRepo.fingerprints.getFingerprintsByScan(scanId, scan.userId)
        : [];

      // If this is a re-scan, generate and save the comparison with parent scan
      let generatedComparison: ReScanComparison | null = null;
      let parentReport: RiskReport | null = null;
      let parentScan: ScanJob | null = null;
      let parentFingerprints: FingerprintRecord[] | undefined;
      if (scan.parentScanId) {
        parentReport = await this.storageRepo.scans.getReport(scan.parentScanId);
        parentScan = await this.storageRepo.scans.getScan(scan.parentScanId);
        if (parentReport) {
          if (parentScan && parentScan.userId === scan.userId && this.storageRepo.fingerprints) {
            parentFingerprints = await this.storageRepo.fingerprints.getFingerprintsByScan(parentScan.id, scan.userId);
          }
          const comparison = this.deps.policyIntelligenceEngine.generateComparison(parentReport, report, {
            originalScanRecord: parentScan || undefined,
            revisedScanRecord: { ...effectiveScan, metadata, status: 'COMPLETED' },
            originalFingerprints: parentFingerprints,
            revisedFingerprints: persistedFingerprints,
            policyManifest: resolvedPolicy.manifest,
          });
          generatedComparison = comparison;
          checkLease();
          await this.storageRepo.scans.saveComparison(comparison, leaseToken);
        }
      }

      // Persist structured detection history linked to scan, fingerprints, and evidence
      if (this.storageRepo.detectionHistory) {
        const historyEvents = buildDetectionHistoryEventsForScan({
          scan: { ...effectiveScan, metadata, status: 'COMPLETED', completedAt },
          report,
          evidence: persistedEvidence,
          fingerprints: persistedFingerprints,
          comparison: generatedComparison,
          parentReport,
          parentScan,
          parentFingerprints,
          policyManifest: resolvedPolicy.manifest,
        });
        if (historyEvents.length > 0) {
          checkLease();
          await this.storageRepo.detectionHistory.appendEvents(scanId, historyEvents, leaseToken);
        }
      }

      // 6. Complete
      checkLease();
      await this.storageRepo.scans.updateScan(scanId, {
        status: 'COMPLETED',
        currentStage: 'Risk report',
        completedStages: [
          'Upload', 
          'Media inspection', 
          'Audio & transcript', 
          'Scene analysis', 
          'Visual evidence', 
          'Policy analysis', 
          'Risk report'
        ],
        completedAt
      }, leaseToken);

      return {
        userId: scan.userId,
        scanMode: scan.scanMode,
        isRescan: Boolean(scan.isRescan),
        startTime,
      };
    } finally {
      // Clean up temporary extracted frames to prevent disk exhaustion
      if (tempFramesDirToClean) {
        await this.deps.videoProcessor.cleanupFrames(tempFramesDirToClean);
      }
    }
  }
}

/**
 * Authoritative production mapping function for Video OCR DetectorReport.
 * Maps VideoOcrResult into a standardized DetectorReport without fabricating
 * confidence defaults when detection or genuine confidence evidence is missing.
 */
export function mapVideoOcrDetectorReport(
  videoOcr: import('../../types').VideoOcrResult,
  metadata: import('../../types').MediaMetadata,
  scanMode: import('../../types').ScanMode = 'standard'
): import('../../types').DetectorReport {
  // 3-state confidence handling:
  // 1) genuine 0 preserved strictly as 0
  // 2) genuine > 0 preserved (mean across frames with valid confidence)
  // 3) missing/empty/null confidence preserved as undefined (never fabricated or coerced to 0)
  const validConfidences = videoOcr.detectedFrames
    .map(f => f?.confidence)
    .filter((c): c is number => typeof c === 'number' && Number.isFinite(c));

  const confidence: number | undefined = validConfidences.length > 0
    ? parseFloat((validConfidences.reduce((sum, c) => sum + c, 0) / validConfidences.length).toFixed(3))
    : undefined;

  const framesTargeted = videoOcr.framesTargeted ?? videoOcr.totalCandidateFrames;
  const framesExtracted = videoOcr.framesExtracted ?? videoOcr.framesInspected;
  const framesAttempted = videoOcr.framesAttempted ?? videoOcr.framesInspected;
  const framesSucceeded = videoOcr.framesSucceeded ?? videoOcr.framesInspected;
  const framesFailed = videoOcr.framesFailed ?? 0;
  const framesSkipped = videoOcr.framesSkipped ?? 0;
  const samplingCoverageRatio = videoOcr.samplingCoverageRatio !== undefined
    ? videoOcr.samplingCoverageRatio
    : (videoOcr.coverageRatio ?? null);
  const ocrExecutionSuccessRatio = videoOcr.ocrExecutionSuccessRatio !== undefined
    ? videoOcr.ocrExecutionSuccessRatio
    : null;
  const timelineCoverageStatus = videoOcr.timelineCoverageStatus ?? 'NOT_VERIFIED';
  const timelineCoverageRatio = videoOcr.timelineCoverageRatio !== undefined
    ? videoOcr.timelineCoverageRatio
    : null;

  return {
    detectorName: 'full_video_ocr_adapter',
    version: '1.0.0',
    status: videoOcr.status,
    executionStatus: videoOcr.executionStatus ?? (videoOcr.status === 'DETECTED' ? 'SUCCESS' : (videoOcr.status === 'NO_SIGNAL_DETECTED' ? 'SUCCESS' : (videoOcr.isPartial ? 'PARTIAL' : 'FAILED'))),
    executionDurationMs: videoOcr.executionDurationMs,
    confidence,
    provenance: {
      detectorName: 'full_video_ocr_adapter',
      engine: 'Tesseract OCR 5.3.0',
      version: '1.0.0',
      sourceFile: 'videoProcessor.ts',
      method: 'deterministic_timeline_sampling_and_tsv_parser'
    },
    coverage: {
      expectedScope: `Full video timeline (${Math.round(metadata.durationSeconds)}s, up to ${scanMode === 'deep' ? 30 : 15} discrete samples)`,
      inspectedScope: `${videoOcr.framesInspected} discrete timestamps assessed (temporal interval coverage: ${timelineCoverageStatus})`,
      coverageRatio: typeof samplingCoverageRatio === 'number' ? samplingCoverageRatio : videoOcr.coverageRatio,
      partialReason: videoOcr.isPartial ? (videoOcr.failureReason ?? 'Partial sampling bounds reached') : undefined,
      limitsReached: videoOcr.isPartial ? ['FRAME_BUDGET_OR_TIMEOUT'] : []
    },
    limitations: videoOcr.limitations,
    failureReason: videoOcr.failureReason,
    details: {
      framesTargeted,
      framesExtracted,
      framesExtractionFailed: videoOcr.framesExtractionFailed ?? 0,
      framesAttempted,
      framesSucceeded,
      framesFailed,
      framesOcrFailed: videoOcr.framesOcrFailed ?? framesFailed,
      framesSkipped,
      plannedTimestamps: videoOcr.plannedTimestamps ?? [],
      extractedTimestamps: videoOcr.extractedTimestamps ?? [],
      succeededTimestamps: videoOcr.succeededTimestamps ?? [],
      extractionErrors: videoOcr.extractionErrors ?? [],
      timelineCoverageStatus,
      timelineCoverageRatio,
      samplingCoverageRatio,
      ocrExecutionSuccessRatio,
      framesInspected: videoOcr.framesInspected,
      totalCandidateFrames: videoOcr.totalCandidateFrames,
      coverageRatio: videoOcr.coverageRatio,
      detectedFramesCount: videoOcr.detectedFrames.length
    }
  };
}

export const jobOrchestrator = new JobOrchestrator();
