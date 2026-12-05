import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { 
  ScanJob, 
  EvidenceItem, 
  RiskReport, 
  ReScanComparison, 
  UserAccount,
  SubscriptionRecord,
  WebhookEventRecord,
  AuthSessionRecord,
  ChannelContextProfile,
  PasswordResetRecord,
  JobQueueRecord,
  OperationalMetrics,
  FencingError,
  CreditTransactionRecord,
  ChannelIntelligenceRecord,
  PlanDetails,
  StripePaymentRecord,
  StripeRefundRecord,
  AnalyticsEventName,
  AnalyticsEventRecord,
  AnalyticsQueryOptions,
  AnalyticsEventsPage,
  AnalyticsFunnelSummary,
  AnalyticsFunnelDailyEntry,
  FingerprintRecord,
  FingerprintInput,
  FingerprintQueryOptions,
  PersistedEvidenceRecord,
  EvidenceQueryOptions,
  DetectionHistoryEvent,
  DetectionHistoryInput,
  DetectionHistoryQueryOptions,
  PolicyVersionRecord,
  PolicyVersionCreateInput,
  OutcomeFeedbackCategory,
  OutcomeFeedbackValue,
  OutcomeFeedbackRecord,
  OutcomeFeedbackCreateInput,
  OutcomeFeedbackQueryOptions
} from '../../types';
import { OFFICIAL_PRICING_PLANS } from './pricingCatalogue';
import { isProductionEnvironment } from '../config/environment';
import {
  ANALYTICS_EVENT_NAMES,
  buildFunnelConversionRates,
  createEmptyDailyEntry,
  createEmptyFunnelStages,
  isValidAnalyticsEventName,
  sanitizeAnalyticsProperties
} from '../services/analyticsSanitizer';
import { isVerifiedOwnerUser } from '../services/ownerAuth';
import {
  EVIDENCE_INTEGRITY_HASH_VERSION,
  buildCanonicalEvidenceMetadataJson,
  computeEvidenceIntegritySha256,
  computeEvidenceIntegritySha256V2,
  deriveEvidenceStage,
  evaluateEvidenceIntegrity,
  resolvePolicyStatus,
  verifyFingerprintPayloadIntegrity
} from '../services/intelligenceRepositoryService';
import {
  POLICY_SCHEMA_VERSION,
  PolicyVersionImmutabilityError,
  PolicyVersionValidationError,
  buildBaselinePolicyVersionRecord,
  buildCanonicalBaselinePolicyManifest,
  computePolicySnapshotChecksum,
  validatePolicyManifestStructure,
  validatePolicyVersionId,
  verifyPolicyVersionIntegrity
} from '../intelligence/policyRegistry';

export interface RateLimitStatus {
  allowed: boolean;
  retryAfter: number;
  count: number;
  limit: number;
}

export interface RateLimitSpec {
  key: string;
  action: string;
  limit: number;
  windowSeconds: number;
}

export interface MultiRateLimitStatus {
  allowed: boolean;
  retryAfter: number;
  rejectedSpec?: RateLimitSpec;
  results: Array<{ key: string; action: string; allowed: boolean; retryAfter: number; count: number; limit: number }>;
}

export interface IRateLimitRepository {
  checkRateLimit(key: string, action: string, limit: number, windowSeconds: number): Promise<boolean>;
  consumeRateLimit(key: string, action: string, limit: number, windowSeconds: number): Promise<RateLimitStatus>;
  consumeRateLimits(specs: RateLimitSpec[]): Promise<MultiRateLimitStatus>;
  clearRateLimits?(filter?: { keyPrefix?: string; key?: string }): Promise<void>;
  clearTestRateLimits?(prefix?: string): Promise<void>;
}

export interface IPasswordResetRepository {
  createResetToken(userId: string, tokenHash: string, expiresAt: string): Promise<void>;
  getResetToken(tokenHash: string): Promise<PasswordResetRecord | null>;
  markTokenUsed(tokenHash: string): Promise<boolean>;
  revokeAllUserSessions(userId: string): Promise<void>;
  checkRateLimit(key: string, action: string, limit: number, windowSeconds: number): Promise<boolean>;
}

export interface IJobQueueRepository {
  enqueueJob(scanId: string, runAt?: string): Promise<JobQueueRecord>;
  claimNextJob(workerId: string, leaseDurationMs?: number): Promise<JobQueueRecord | null>;
  completeJob(id: string, workerId?: string, leaseToken?: string): Promise<void>;
  failJob(id: string, error: string, retryable: boolean, backoffMs?: number, workerId?: string, leaseToken?: string): Promise<void>;
  recoverStaleJobs(leaseTimeoutMs?: number): Promise<number>;
  renewLease(id: string, workerId: string, leaseToken?: string, leaseDurationMs?: number): Promise<boolean>;
  retryJob(scanId: string): Promise<JobQueueRecord>;
  getJobByScanId(scanId: string): Promise<JobQueueRecord | null>;
}

export interface IChannelProfileRepository {
  getProfile(userId: string): Promise<ChannelContextProfile | null>;
  saveProfile(userId: string, data: Partial<ChannelContextProfile>): Promise<ChannelContextProfile>;
  deleteProfile(userId: string): Promise<boolean>;
}

export interface IChannelIntelligenceRepository {
  getLatest(userId: string): Promise<ChannelIntelligenceRecord | null>;
  save(record: ChannelIntelligenceRecord): Promise<ChannelIntelligenceRecord>;
  invalidate(userId: string): Promise<void>;
  deleteByUserId(userId: string): Promise<void>;
  removeScanReferences(scanId: string): Promise<void>;
}

export interface BillingAuditArchiveRecord {
  id: string;
  anonymizedSubjectId: string;
  recordType: 'stripe_payment' | 'stripe_refund' | 'credit_transaction' | 'subscription';
  sourceRecordId: string;
  payloadJson: string;
  archivedAt: string;
}

export interface AccountDeletionResult {
  deleted: boolean;
  anonymizedSubjectId: string;
  archivedBillingRecords: number;
}

export interface IUserRepository {
  getUser(id: string): Promise<UserAccount | null>;
  getUserByEmail(email: string): Promise<UserAccount | null>;
  listUsers(): Promise<UserAccount[]>;
  createUser(email: string, passwordHash?: string, salt?: string, initialCredits?: number, initialPlan?: 'free' | 'creator' | 'pro' | 'agency'): Promise<UserAccount>;
  getOrCreateDefaultUser(): Promise<UserAccount>;
  deductCredits(userId: string, amount: number): Promise<boolean>;
  addCredits(userId: string, amount: number): Promise<UserAccount>;
  updatePlan(userId: string, plan: 'free' | 'creator' | 'pro' | 'agency', credits: number): Promise<UserAccount>;
  claimFreeTrial(userId: string): Promise<{ user: UserAccount; alreadyClaimed: boolean }>;
  updateUser(userId: string, updates: Partial<UserAccount>): Promise<UserAccount | null>;
  deleteAccount(userId: string): Promise<AccountDeletionResult>;
  createSession(userId: string): Promise<string>;
  getUserBySession(token: string): Promise<UserAccount | null>;
  deleteSession(token: string): Promise<void>;
}

export type LeaseFencingToken = string | { systemBypass: true };

export interface IScanRepository {
  createScan(scan: ScanJob): Promise<ScanJob>;
  getScan(id: string): Promise<ScanJob | null>;
  getAllScans(userId?: string): Promise<ScanJob[]>;
  updateScan(id: string, updates: Partial<ScanJob>, leaseToken?: LeaseFencingToken): Promise<ScanJob | null>;
  saveReport(scanId: string, report: RiskReport, leaseToken?: LeaseFencingToken): Promise<void>;
  getReport(scanId: string): Promise<RiskReport | null>;
  saveComparison(comparison: ReScanComparison, leaseToken?: LeaseFencingToken): Promise<void>;
  getComparison(revisedScanId: string): Promise<ReScanComparison | null>;
  deductScanCredits(scanId: string, userId: string, amount: number, leaseToken?: LeaseFencingToken): Promise<boolean>;
  refundScanCredits(scanId: string, hintAmount?: number, leaseToken?: LeaseFencingToken): Promise<{ refunded: boolean; amount: number }>;
  deleteScan(id: string): Promise<boolean>;
  isMediaShared(filePath: string, excludeScanId: string): Promise<boolean>;
}

export interface IFingerprintRepository {
  saveFingerprints(scanId: string, inputs: FingerprintInput[], leaseToken?: LeaseFencingToken): Promise<FingerprintRecord[]>;
  getFingerprintsByScan(scanId: string, userId: string): Promise<FingerprintRecord[]>;
  queryFingerprints(userId: string, options?: FingerprintQueryOptions): Promise<FingerprintRecord[]>;
  deleteFingerprintsByScan(scanId: string, userId: string): Promise<number>;
}

export interface IEvidenceRepository {
  saveEvidence(scanId: string, items: EvidenceItem[], leaseToken?: LeaseFencingToken): Promise<void>;
  getEvidence(scanId: string): Promise<PersistedEvidenceRecord[]>;
  getEvidenceForUser(scanId: string, userId: string): Promise<PersistedEvidenceRecord[]>;
  queryEvidence(userId: string, options?: EvidenceQueryOptions): Promise<PersistedEvidenceRecord[]>;
}

export interface IDetectionHistoryRepository {
  appendEvents(
    scanId: string,
    events: DetectionHistoryInput[],
    leaseToken?: LeaseFencingToken
  ): Promise<{ appended: number; deduplicated: number; events: DetectionHistoryEvent[] }>;
  getHistoryByScan(
    scanId: string,
    userId: string,
    options?: DetectionHistoryQueryOptions
  ): Promise<DetectionHistoryEvent[]>;
  getHistoryByUser(
    userId: string,
    options?: DetectionHistoryQueryOptions
  ): Promise<DetectionHistoryEvent[]>;
}

export interface IUsageRepository {
  recordUsage(userId: string, scanId: string, durationMinutes: number, creditsDeducted: number, mode: string, leaseToken?: LeaseFencingToken): Promise<void>;
  getUsageStats(userId: string): Promise<{ totalMinutes: number; totalCredits: number; scanCount: number }>;
}

export interface UploadRecord {
  fileId: string;
  userId: string;
  filename: string;
  filePath: string;
  fileSize: number;
  type: 'video' | 'thumbnail';
  createdAt: string;
}

export interface IUploadRepository {
  recordUpload(upload: UploadRecord): Promise<UploadRecord>;
  getUpload(fileId: string): Promise<UploadRecord | null>;
  getUploadByPath(filePath: string): Promise<UploadRecord | null>;
  listUploads?(): Promise<UploadRecord[]>;
  deleteUpload(fileId: string): Promise<boolean>;
}

export interface IBillingRepository {
  getPlans(): Promise<PlanDetails[]>;
  isEventProcessed(eventId: string): Promise<boolean>;
  markEventProcessed(record: WebhookEventRecord): Promise<void>;
  saveSubscription(sub: SubscriptionRecord): Promise<void>;
  getSubscription(id: string): Promise<SubscriptionRecord | null>;
  getSubscriptionsByUserId(userId: string): Promise<SubscriptionRecord[]>;
  recordCreditTransaction(transaction: CreditTransactionRecord): Promise<void>;
  getCreditTransactions(userId: string): Promise<CreditTransactionRecord[]>;
}

export interface AnalyticsEventInput {
  id: string;
  eventName: AnalyticsEventName;
  userId: string | null;
  anonymousId: string | null;
  eventVersion: number;
  occurredAt: string;
  properties: Record<string, unknown>;
  idempotencyKey?: string | null;
}

export interface IAnalyticsRepository {
  recordEvent(event: AnalyticsEventInput): Promise<{ recorded: boolean; deduplicated: boolean; event: AnalyticsEventRecord | null }>;
  queryEvents(options?: AnalyticsQueryOptions): Promise<AnalyticsEventsPage>;
  getFunnelSummary(options?: { startDate?: string; endDate?: string }): Promise<AnalyticsFunnelSummary>;
}

export interface IPolicyVersionRepository {
  getActivePolicyVersion(): Promise<PolicyVersionRecord | null>;
  getPolicyVersion(versionId: string): Promise<PolicyVersionRecord | null>;
  listPolicyVersions(): Promise<PolicyVersionRecord[]>;
  createPolicyVersion(input: PolicyVersionCreateInput): Promise<PolicyVersionRecord>;
  activatePolicyVersion(versionId: string): Promise<PolicyVersionRecord>;
}

export interface IOutcomeFeedbackRepository {
  createFeedback(
    input: OutcomeFeedbackCreateInput
  ): Promise<{ created: boolean; deduplicated: boolean; feedback: OutcomeFeedbackRecord }>;
  getFeedbackById(id: string, userId: string): Promise<OutcomeFeedbackRecord | null>;
  getFeedbackByScan(
    scanId: string,
    userId: string,
    options?: OutcomeFeedbackQueryOptions
  ): Promise<OutcomeFeedbackRecord[]>;
  queryFeedbackByUser(
    userId: string,
    options?: OutcomeFeedbackQueryOptions
  ): Promise<OutcomeFeedbackRecord[]>;
  deleteFeedbackByScan(scanId: string, userId: string): Promise<number>;
}

export interface IStorageRepository {
  users: IUserRepository;
  uploads: IUploadRepository;
  channelProfiles: IChannelProfileRepository;
  channelIntelligence: IChannelIntelligenceRepository;
  scans: IScanRepository;
  evidence: IEvidenceRepository;
  fingerprints: IFingerprintRepository;
  detectionHistory: IDetectionHistoryRepository;
  policyVersions: IPolicyVersionRepository;
  outcomeFeedback: IOutcomeFeedbackRepository;
  usage: IUsageRepository;
  billing: IBillingRepository;
  passwordReset: IPasswordResetRepository;
  rateLimits: IRateLimitRepository;
  queue: IJobQueueRepository;
  analytics: IAnalyticsRepository;
  checkRateLimit(key: string, action: string, limit: number, windowSeconds: number): Promise<boolean>;
  consumeRateLimit(key: string, action: string, limit: number, windowSeconds: number): Promise<RateLimitStatus>;
  consumeRateLimits(specs: RateLimitSpec[]): Promise<MultiRateLimitStatus>;
  getOperationalMetrics?: () => Promise<OperationalMetrics>;
  getBillingAuditArchive?: (anonymizedSubjectId?: string) => Promise<BillingAuditArchiveRecord[]>;
  close?: () => Promise<void>;
  runTransaction<T>(operation: (state: any) => Promise<T> | T): Promise<T>;
  createBackup?(targetDir?: string): Promise<{ backupPath: string; timestamp: string; sizeBytes: number }>;
  restoreBackup?(backupPath: string, targetPath?: string): Promise<{ restored: boolean; recordCounts: Record<string, number> }>;
}

// In-Memory Storage with pure JSON file persistence (for fast test isolation and fallback)
export class InMemoryStorageRepository implements IStorageRepository {
  private dataFile: string;
  private env: NodeJS.ProcessEnv;
  private writeLock: Promise<void> = Promise.resolve();
  private state: {
    users: Record<string, UserAccount>;
    sessions: Record<string, AuthSessionRecord>;
    passwordResets: Record<string, PasswordResetRecord>;
    rateLimits: Array<{ key: string; action: string; timestamp: number }>;
    uploads: Record<string, UploadRecord>;
    channelProfiles: Record<string, ChannelContextProfile>;
    channelIntelligence: Record<string, ChannelIntelligenceRecord>;
    scans: Record<string, ScanJob>;
    jobQueue: Record<string, JobQueueRecord>;
    reports: Record<string, RiskReport>;
    evidence: Record<string, EvidenceItem[]>;
    evidenceMeta: Record<string, { userId: string; stage: string; integritySha256: string | null; integrityHashVersion?: number | null; metadataJson?: Record<string, unknown>; createdAt: string; updatedAt: string }>;
    fingerprints: Record<string, FingerprintRecord>;
    detectionHistory: DetectionHistoryEvent[];
    policyVersions: Record<string, PolicyVersionRecord>;
    outcomeFeedback: OutcomeFeedbackRecord[];
    comparisons: Record<string, ReScanComparison>;
    usage: Array<{ userId: string; scanId: string; durationMinutes: number; creditsDeducted: number; mode: string; timestamp: string }>;
    webhookEvents: Record<string, WebhookEventRecord>;
    subscriptions: Record<string, SubscriptionRecord>;
    creditTransactions: CreditTransactionRecord[];
    stripePayments: Record<string, StripePaymentRecord>;
    stripeRefunds: Record<string, StripeRefundRecord>;
    analyticsEvents: AnalyticsEventRecord[];
    billingAuditArchive: BillingAuditArchiveRecord[];
  };

  constructor(customDataFile?: string, env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
    this.dataFile = resolveLegacyStorePath(customDataFile, env);

    this.state = {
      users: {},
      sessions: {},
      passwordResets: {},
      rateLimits: [],
      uploads: {},
      channelProfiles: {},
      channelIntelligence: {},
      scans: {},
      jobQueue: {},
      reports: {},
      evidence: {},
      evidenceMeta: {},
      fingerprints: {},
      detectionHistory: [],
      policyVersions: {},
      outcomeFeedback: [],
      comparisons: {},
      usage: [],
      webhookEvents: {},
      subscriptions: {},
      creditTransactions: [],
      stripePayments: {},
      stripeRefunds: {},
      analyticsEvents: [],
      billingAuditArchive: [],
    };
    this.load();
    this.seedBaselinePolicyIfNeeded();
    this.seedDefaultUserIfNeeded();
  }

  private seedBaselinePolicyIfNeeded() {
    if (!this.state.policyVersions) {
      this.state.policyVersions = {};
    }
    if (Object.keys(this.state.policyVersions).length > 0) {
      return;
    }
    const baseline = buildBaselinePolicyVersionRecord();
    this.state.policyVersions[baseline.versionId] = baseline;
    this.save();
  }

  private seedDefaultUserIfNeeded() {
    // SECURITY: Do NOT seed default or demo credentials in production mode!
    if (isProductionEnvironment(this.env)) {
      return;
    }

    let modified = false;
    const defaultId = 'user_default';
    if (!this.state.users[defaultId]) {
      const salt = crypto.randomBytes(16).toString('hex');
      const passwordHash = crypto.scryptSync('creator123', salt, 64).toString('hex');
      this.state.users[defaultId] = {
        id: defaultId,
        email: 'creator@videorisk.com',
        plan: 'creator',
        creditsRemaining: 30, // Starter evaluation credits
        creditsUsedTotal: 0,
        totalScansCount: 0,
        createdAt: new Date().toISOString(),
        passwordHash,
        salt,
        freeTrialClaimed: true,
      };
      modified = true;
    } else if (!this.state.users[defaultId].passwordHash) {
      const salt = crypto.randomBytes(16).toString('hex');
      const passwordHash = crypto.scryptSync('creator123', salt, 64).toString('hex');
      this.state.users[defaultId].passwordHash = passwordHash;
      this.state.users[defaultId].salt = salt;
      modified = true;
    }

    const proId = 'user_pro';
    if (!this.state.users[proId]) {
      const salt = crypto.randomBytes(16).toString('hex');
      const passwordHash = crypto.scryptSync('pro123', salt, 64).toString('hex');
      this.state.users[proId] = {
        id: proId,
        email: 'pro@videorisk.com',
        plan: 'pro',
        creditsRemaining: 75,
        creditsUsedTotal: 0,
        totalScansCount: 0,
        createdAt: new Date().toISOString(),
        passwordHash,
        salt,
        freeTrialClaimed: true,
      };
      modified = true;
    }

    const freeId = 'user_free';
    if (!this.state.users[freeId]) {
      const salt = crypto.randomBytes(16).toString('hex');
      const passwordHash = crypto.scryptSync('free123', salt, 64).toString('hex');
      this.state.users[freeId] = {
        id: freeId,
        email: 'free@videorisk.com',
        plan: 'free',
        creditsRemaining: 10,
        creditsUsedTotal: 0,
        totalScansCount: 0,
        createdAt: new Date().toISOString(),
        passwordHash,
        salt,
        freeTrialClaimed: true,
      };
      modified = true;
    }

    if (modified) {
      this.save();
    }
  }

  private load() {
    if (!fs.existsSync(this.dataFile)) {
      // Normal first startup: file does not exist yet
      return;
    }

    let raw: string;
    try {
      raw = fs.readFileSync(this.dataFile, 'utf-8');
    } catch (readErr: any) {
      const message = `[Storage] Failed to read existing storage file '${this.dataFile}': ${readErr.message || readErr}`;
      console.error(message);
      throw new Error(message);
    }

    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch (jsonErr: any) {
      const message = `[Storage] Existing storage file '${this.dataFile}' contains malformed JSON: ${jsonErr.message || jsonErr}`;
      console.error(message);
      throw new Error(message);
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const message = `[Storage] Existing storage file '${this.dataFile}' has invalid root structure (expected a non-null object, got ${Array.isArray(parsed) ? 'array' : typeof parsed})`;
      console.error(message);
      throw new Error(message);
    }

    this.state = {
      users: parsed.users || {},
      sessions: parsed.sessions || {},
      passwordResets: parsed.passwordResets || {},
      rateLimits: parsed.rateLimits || [],
      uploads: parsed.uploads || {},
      channelProfiles: parsed.channelProfiles || {},
      channelIntelligence: parsed.channelIntelligence || {},
      scans: parsed.scans || {},
      jobQueue: parsed.jobQueue || {},
      reports: parsed.reports || {},
      evidence: parsed.evidence || {},
      evidenceMeta: parsed.evidenceMeta || {},
      fingerprints: parsed.fingerprints || {},
      detectionHistory: Array.isArray(parsed.detectionHistory) ? parsed.detectionHistory : [],
      policyVersions: parsed.policyVersions || {},
      outcomeFeedback: Array.isArray(parsed.outcomeFeedback) ? parsed.outcomeFeedback : [],
      comparisons: parsed.comparisons || {},
      usage: parsed.usage || [],
      webhookEvents: parsed.webhookEvents || {},
      subscriptions: parsed.subscriptions || {},
      creditTransactions: Array.isArray(parsed.creditTransactions) ? parsed.creditTransactions : [],
      stripePayments: parsed.stripePayments || {},
      stripeRefunds: parsed.stripeRefunds || {},
      analyticsEvents: Array.isArray(parsed.analyticsEvents) ? parsed.analyticsEvents : [],
      billingAuditArchive: Array.isArray(parsed.billingAuditArchive) ? parsed.billingAuditArchive : [],
    };

    let migratedLegacyFreeTrialFlags = false;

    for (const user of Object.values(this.state.users)) {
      if (typeof user.freeTrialClaimed !== 'boolean') {
        // Fail closed: legacy entitlement history cannot be proven.
        // Do not grant another trial to an existing account.
        user.freeTrialClaimed = true;
        migratedLegacyFreeTrialFlags = true;
      }
    }

    if (migratedLegacyFreeTrialFlags) {
      // Persist the migration immediately so it survives restarts.
      this.saveAtomic();
    }
  }

  public save() {
    this.saveAtomic();
  }

  public saveAtomic() {
    try {
      const dir = path.dirname(this.dataFile);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmpFile = `${this.dataFile}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(this.state, null, 2), 'utf-8');
      fs.renameSync(tmpFile, this.dataFile);
    } catch (err) {
      console.warn('[Storage] Failed to atomically write store.json:', err);
      throw err;
    }
  }

  public async runTransaction<T>(operation: (state: typeof this.state) => Promise<T> | T): Promise<T> {
    const previousLock = this.writeLock;
    let releaseLock: () => void;
    this.writeLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    await previousLock;

    const stateSnapshot = JSON.stringify(this.state);
    try {
      const result = await operation(this.state);
      this.saveAtomic();
      return result;
    } catch (err) {
      this.state = JSON.parse(stateSnapshot);
      throw err;
    } finally {
      releaseLock!();
    }
  }

  public users: IUserRepository = {
    getUser: async (id: string) => {
      return this.state.users[id] || null;
    },
    getUserByEmail: async (email: string) => {
      const normalized = email.toLowerCase().trim();
      return Object.values(this.state.users).find(u => u.email.toLowerCase() === normalized) || null;
    },
    listUsers: async () => {
      return Object.values(this.state.users);
    },
    createUser: async (
      email: string, 
      passwordHash?: string, 
      salt?: string, 
      initialCredits: number = 10,
      initialPlan: 'free' | 'creator' | 'pro' | 'agency' = 'free'
    ) => {
      const id = `user_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const newUser: UserAccount = {
        id,
        email: email.toLowerCase().trim(),
        plan: initialPlan,
        creditsRemaining: initialCredits,
        creditsUsedTotal: 0,
        totalScansCount: 0,
        createdAt: new Date().toISOString(),
        passwordHash,
        salt,
        freeTrialClaimed: true,
      };
      this.state.users[id] = newUser;
      this.save();
      return newUser;
    },
    getOrCreateDefaultUser: async () => {
      if (isProductionEnvironment(this.env)) {
        throw new Error('Default demo user is disabled in production.');
      }
      const defaultId = 'user_default';
      if (!this.state.users[defaultId]) {
        this.seedDefaultUserIfNeeded();
      }
      return this.state.users[defaultId];
    },
    createSession: async (userId: string) => {
      const token = `vr_sess_${crypto.randomBytes(32).toString('hex')}`;
      const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(); // 30 days
      this.state.sessions[token] = {
        token,
        userId,
        createdAt: new Date().toISOString(),
        expiresAt,
      };
      this.save();
      return token;
    },
    getUserBySession: async (token: string) => {
      const session = this.state.sessions[token];
      if (!session) return null;
      if (new Date(session.expiresAt).getTime() < Date.now()) {
        delete this.state.sessions[token];
        this.save();
        return null;
      }
      return this.state.users[session.userId] || null;
    },
    deleteSession: async (token: string) => {
      if (this.state.sessions[token]) {
        delete this.state.sessions[token];
        this.save();
      }
    },
    deductCredits: async (userId: string, amount: number) => {
      const user = this.state.users[userId];
      if (!user) return false;
      const cleanAmount = Math.max(0, Math.round(amount));
      if (cleanAmount <= 0) return true;
      if (user.creditsRemaining < cleanAmount) return false;
      user.creditsRemaining -= cleanAmount;
      user.creditsUsedTotal += cleanAmount;
      this.save();
      return true;
    },
    addCredits: async (userId: string, amount: number) => {
      const user = this.state.users[userId];
      if (!user) {
        throw new Error(`User not found: ${userId}`);
      }
      const cleanAmount = Math.max(0, Math.round(amount));
      user.creditsRemaining += cleanAmount;
      this.save();
      return user;
    },
    updatePlan: async (userId: string, plan: 'free' | 'creator' | 'pro' | 'agency', credits: number) => {
      const user = this.state.users[userId];
      if (!user) {
        throw new Error(`User not found: ${userId}`);
      }
      user.plan = plan;
      const cleanCredits = Math.max(0, Math.round(credits));
      user.creditsRemaining = Math.max(0, user.creditsRemaining) + cleanCredits;
      this.save();
      return user;
    },
    claimFreeTrial: async (userId: string) => {
      return await this.runTransaction(async (state) => {
        const user = state.users[userId];
        if (!user) {
          throw new Error(`User not found: ${userId}`);
        }
        if (user.freeTrialClaimed) {
          return { user, alreadyClaimed: true };
        }
        user.freeTrialClaimed = true;
        user.plan = 'free';
        user.creditsRemaining = Math.max(0, user.creditsRemaining) + 10;
        return { user, alreadyClaimed: false };
      });
    },
    updateUser: async (userId: string, updates: Partial<UserAccount>) => {
      const user = this.state.users[userId];
      if (!user) return null;
      Object.assign(user, updates);
      this.save();
      return user;
    },
    deleteAccount: async (userId: string): Promise<AccountDeletionResult> => {
      return await this.runTransaction(async (state) => {
        const user = state.users[userId];
        if (!user) {
          return { deleted: false, anonymizedSubjectId: '', archivedBillingRecords: 0 };
        }

        const anonymizedSubjectId = `deleted_${crypto.createHash('sha256').update(userId).digest('hex').slice(0, 24)}`;
        const archivedAt = new Date().toISOString();
        let archivedBillingRecords = 0;

        if (!Array.isArray(state.billingAuditArchive)) {
          state.billingAuditArchive = [];
        }

        const normalizedUserEmail = (user.email || '').trim();
        const scrubArchivedValue = (val: unknown): unknown => {
          if (typeof val === 'string') {
            let next = val;
            if (userId && next.includes(userId)) {
              next = next.split(userId).join(anonymizedSubjectId);
            }
            if (normalizedUserEmail) {
              const escapedEmail = normalizedUserEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              next = next.replace(new RegExp(escapedEmail, 'gi'), '[REDACTED_EMAIL]');
            }
            return next;
          }
          if (Array.isArray(val)) {
            return val.map(scrubArchivedValue);
          }
          if (val && typeof val === 'object') {
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
              if (k === 'user_id' || k === 'userId' || k === 'email') continue;
              out[k] = scrubArchivedValue(v);
            }
            return out;
          }
          return val;
        };

        // Archive billing/accounting records under irreversible pseudonym (strip userId & PII)
        for (const [paymentId, payment] of Object.entries(state.stripePayments || {})) {
          if (payment.userId === userId) {
            const sanitized = scrubArchivedValue(payment) as Record<string, unknown>;
            state.billingAuditArchive.push({
              id: `ba_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
              anonymizedSubjectId,
              recordType: 'stripe_payment',
              sourceRecordId: String(scrubArchivedValue(paymentId)),
              payloadJson: JSON.stringify({ ...sanitized, anonymizedSubjectId }),
              archivedAt,
            });
            archivedBillingRecords++;
            delete state.stripePayments[paymentId];
          }
        }

        for (const [refundId, refund] of Object.entries(state.stripeRefunds || {})) {
          if (refund.userId === userId) {
            const sanitized = scrubArchivedValue(refund) as Record<string, unknown>;
            state.billingAuditArchive.push({
              id: `ba_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
              anonymizedSubjectId,
              recordType: 'stripe_refund',
              sourceRecordId: String(scrubArchivedValue(refundId)),
              payloadJson: JSON.stringify({ ...sanitized, anonymizedSubjectId }),
              archivedAt,
            });
            archivedBillingRecords++;
            refund.userId = anonymizedSubjectId;
          }
        }

        const remainingCredits: CreditTransactionRecord[] = [];
        for (const tx of state.creditTransactions || []) {
          if (tx.userId === userId) {
            const sanitized = scrubArchivedValue(tx) as Record<string, unknown>;
            state.billingAuditArchive.push({
              id: `ba_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
              anonymizedSubjectId,
              recordType: 'credit_transaction',
              sourceRecordId: String(scrubArchivedValue(tx.id)),
              payloadJson: JSON.stringify({ ...sanitized, anonymizedSubjectId }),
              archivedAt,
            });
            archivedBillingRecords++;
          } else {
            remainingCredits.push(tx);
          }
        }
        state.creditTransactions = remainingCredits;

        for (const [subId, sub] of Object.entries(state.subscriptions || {})) {
          if (sub.userId === userId) {
            const sanitized = scrubArchivedValue(sub) as Record<string, unknown>;
            state.billingAuditArchive.push({
              id: `ba_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
              anonymizedSubjectId,
              recordType: 'subscription',
              sourceRecordId: String(scrubArchivedValue(subId)),
              payloadJson: JSON.stringify({ ...sanitized, anonymizedSubjectId }),
              archivedAt,
            });
            archivedBillingRecords++;
            delete state.subscriptions[subId];
          }
        }

        // Scrub nullable user references in webhook & analytics audit logs
        for (const ev of Object.values(state.webhookEvents || {})) {
          if (ev.userId === userId) {
            ev.userId = anonymizedSubjectId;
          }
        }
        for (const ev of state.analyticsEvents || []) {
          if (ev.userId === userId) {
            ev.userId = anonymizedSubjectId;
          }
        }

        // Purge account-scoped rate limits (user ID and hashed email keys)
        const normalizedEmail = (user.email || '').toLowerCase().trim().slice(0, 255);
        const acctKey = `acct_${crypto.createHash('sha256').update(normalizedEmail).digest('hex').slice(0, 32)}`;
        const userRateKey = `user_${userId}`;
        state.rateLimits = (state.rateLimits || []).filter(
          (r) => r.key !== userRateKey && r.key !== acctKey
        );

        // Revoke all sessions and password reset tokens
        for (const [token, sess] of Object.entries(state.sessions || {})) {
          if (sess.userId === userId) {
            delete state.sessions[token];
          }
        }
        for (const [hash, pr] of Object.entries(state.passwordResets || {})) {
          if (pr.userId === userId) {
            delete state.passwordResets[hash];
          }
        }

        // Remove uploads, channel profiles, channel intelligence, scans, reports, evidence, comparisons, queue, usage
        for (const [fileId, up] of Object.entries(state.uploads || {})) {
          if (up.userId === userId) {
            delete state.uploads[fileId];
          }
        }
        delete state.channelProfiles[userId];
        for (const [ciId, ci] of Object.entries(state.channelIntelligence || {})) {
          if (ci.userId === userId) {
            delete state.channelIntelligence[ciId];
          }
        }

        const userScanIds = new Set<string>();
        for (const [scanId, scan] of Object.entries(state.scans || {})) {
          if (scan.userId === userId) {
            userScanIds.add(scanId);
            const evItems = state.evidence[scanId] || [];
            for (const evItem of evItems) {
              if (state.evidenceMeta) {
                delete state.evidenceMeta[evItem.id];
              }
            }
            delete state.scans[scanId];
            delete state.reports[scanId];
            delete state.evidence[scanId];
            delete state.comparisons[scanId];
            delete state.jobQueue[scanId];
          }
        }
        // Clean up fingerprints, detectionHistory & outcomeFeedback belonging to user or user scans
        // Note: policyVersions is a global immutable registry and is NEVER deleted during account deletion.
        for (const [fpId, fp] of Object.entries(state.fingerprints || {})) {
          if (fp.userId === userId || userScanIds.has(fp.scanId)) {
            delete state.fingerprints[fpId];
          }
        }
        state.detectionHistory = (state.detectionHistory || [])
          .filter((dh) => dh.userId !== userId && !userScanIds.has(dh.scanId))
          .map((dh) => ({
            ...dh,
            parentScanId: dh.parentScanId && userScanIds.has(dh.parentScanId) ? null : dh.parentScanId,
            comparisonScanId: dh.comparisonScanId && userScanIds.has(dh.comparisonScanId) ? null : dh.comparisonScanId,
          }));
        state.outcomeFeedback = (state.outcomeFeedback || []).filter(
          (fb) => fb.userId !== userId && !userScanIds.has(fb.scanId)
        );
        for (const s of Object.values(state.scans || {})) {
          if (s.parentScanId && userScanIds.has(s.parentScanId)) {
            s.parentScanId = undefined;
          }
        }
        // Clean up any comparisons where deleted scans appeared as originalScanId
        for (const [revId, comp] of Object.entries(state.comparisons || {})) {
          if (userScanIds.has(comp.originalScanId) || userScanIds.has(comp.revisedScanId)) {
            delete state.comparisons[revId];
          }
        }

        state.usage = (state.usage || []).filter((u) => u.userId !== userId && !userScanIds.has(u.scanId));

        delete state.users[userId];
        return {
          deleted: true,
          anonymizedSubjectId,
          archivedBillingRecords,
        };
      });
    }
  };

  private validateLeaseFence(scanId: string, leaseToken?: LeaseFencingToken): void {
    if (typeof leaseToken === 'object' && leaseToken !== null && 'systemBypass' in leaseToken && leaseToken.systemBypass === true) {
      return; // Legitimate explicit system/administrative operation
    }
    if (!leaseToken || typeof leaseToken !== 'string' || leaseToken.trim() === '') {
      throw new FencingError(`Fencing violation for scan ${scanId}: worker lease token is required`);
    }
    const job = this.state.jobQueue[scanId];
    if (!job) {
      throw new FencingError(`Fencing violation for scan ${scanId}: no job queue record found`);
    }
    if (job.status !== 'RUNNING') {
      throw new FencingError(`Fencing violation for scan ${scanId}: job is not in RUNNING state (current: ${job.status})`);
    }
    if (job.leaseToken !== leaseToken) {
      throw new FencingError(`Fencing violation for scan ${scanId}: worker lease token is invalid or superseded`);
    }
    const nowIso = new Date().toISOString();
    if (job.leaseExpiresAt) {
      if (job.leaseExpiresAt <= nowIso) {
        throw new FencingError(`Fencing violation for scan ${scanId}: worker lease expired at ${job.leaseExpiresAt}`);
      }
    } else if (job.lockedAt) {
      const lockedTime = new Date(job.lockedAt).getTime();
      const duration = job.leaseDurationMs || 60000;
      if (lockedTime + duration <= Date.now()) {
        throw new FencingError(`Fencing violation for scan ${scanId}: worker lease expired by lockedAt threshold`);
      }
    }
  }

  public scans: IScanRepository = {
    createScan: async (scan: ScanJob) => {
      const normalizedScan: ScanJob = {
        ...scan,
        policyVersion: scan.policyVersion ?? null,
        policySnapshotChecksum: scan.policySnapshotChecksum ?? null,
        policyStatus: scan.policyStatus || resolvePolicyStatus(scan.policyVersion),
      };
      this.state.scans[scan.id] = normalizedScan;
      const user = this.state.users[scan.userId];
      if (user) {
        user.totalScansCount += 1;
      }
      this.save();
      if (normalizedScan.status === 'QUEUED') {
        await this.queue.enqueueJob(normalizedScan.id);
      } else {
        const id = `job_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        const now = new Date().toISOString();
        this.state.jobQueue[normalizedScan.id] = {
          id,
          scanId: normalizedScan.id,
          status: normalizedScan.status as any,
          attempts: 0,
          maxAttempts: 3,
          runAt: now,
          createdAt: now,
          updatedAt: now,
        };
      }
      return normalizedScan;
    },
    getScan: async (id: string) => {
      const scan = this.state.scans[id];
      if (!scan) return null;
      const policyVersion = scan.policyVersion ?? null;
      return {
        ...scan,
        policyVersion,
        policySnapshotChecksum: scan.policySnapshotChecksum ?? null,
        policyStatus: scan.policyStatus || resolvePolicyStatus(policyVersion),
      };
    },
    getAllScans: async (userId?: string) => {
      const list = Object.values(this.state.scans).map((scan) => {
        const policyVersion = scan.policyVersion ?? null;
        return {
          ...scan,
          policyVersion,
          policySnapshotChecksum: scan.policySnapshotChecksum ?? null,
          policyStatus: scan.policyStatus || resolvePolicyStatus(policyVersion),
        };
      });
      if (userId) {
        return list.filter(s => s.userId === userId).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      }
      return list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    },
    updateScan: async (id: string, updates: Partial<ScanJob>, leaseToken?: LeaseFencingToken) => {
      this.validateLeaseFence(id, leaseToken);
      const scan = this.state.scans[id];
      if (!scan) return null;
      Object.assign(scan, updates);
      if (updates.policyVersion !== undefined && updates.policyStatus === undefined) {
        scan.policyStatus = resolvePolicyStatus(scan.policyVersion);
      }
      this.save();
      return scan;
    },
    saveReport: async (scanId: string, report: RiskReport, leaseToken?: LeaseFencingToken) => {
      this.validateLeaseFence(scanId, leaseToken);
      this.state.reports[scanId] = report;
      this.save();
    },
    getReport: async (scanId: string) => {
      return this.state.reports[scanId] || null;
    },
    saveComparison: async (comparison: ReScanComparison, leaseToken?: LeaseFencingToken) => {
      this.validateLeaseFence(comparison.revisedScanId, leaseToken);
      this.state.comparisons[comparison.revisedScanId] = comparison;
      this.save();
    },
    getComparison: async (revisedScanId: string) => {
      return this.state.comparisons[revisedScanId] || null;
    },
    deductScanCredits: async (scanId: string, userId: string, amount: number, leaseToken?: LeaseFencingToken) => {
      return await this.runTransaction(async (state) => {
        this.validateLeaseFence(scanId, leaseToken);
        const user = state.users[userId];
        if (!user) throw new Error(`User not found: ${userId}`);
        const scan = state.scans[scanId];
        if (!scan) throw new Error(`Scan not found: ${scanId}`);

        const cleanAmount = Math.max(0, Math.round(amount));
        if (cleanAmount <= 0) return true;

        // Idempotency: if already deducted for this scan, do not deduct again
        if (scan.creditsDeducted && scan.creditsDeducted > 0) {
          return true;
        }

        if (isVerifiedOwnerUser({ id: userId }, this.env)) {
          return true;
        }

        if (user.creditsRemaining < cleanAmount) return false;

        user.creditsRemaining -= cleanAmount;
        user.creditsUsedTotal += cleanAmount;
        scan.creditsDeducted = cleanAmount;
        scan.creditsUsed = cleanAmount;
        scan.creditsRefunded = false;
        return true;
      });
    },
    refundScanCredits: async (scanId: string, hintAmount?: number, leaseToken?: LeaseFencingToken) => {
      return await this.runTransaction(async (state) => {
        this.validateLeaseFence(scanId, leaseToken);
        const scan = state.scans[scanId];
        if (!scan) {
          return { refunded: false, amount: 0 };
        }

        // Prevent double refunds
        if (scan.creditsRefunded) {
          return { refunded: false, amount: 0 };
        }

        if (isVerifiedOwnerUser({ id: scan.userId }, this.env) && !(scan.creditsDeducted && scan.creditsDeducted > 0)) {
          return { refunded: false, amount: 0 };
        }

        const amountToRefund = Math.max(
          0,
          scan.creditsDeducted || 0,
          scan.creditsUsed || 0,
          hintAmount || 0
        );

        if (amountToRefund <= 0) {
          return { refunded: false, amount: 0 };
        }

        const user = state.users[scan.userId];
        if (!user) {
          throw new Error(`User not found: ${scan.userId} during refund`);
        }

        user.creditsRemaining += amountToRefund;
        user.creditsUsedTotal = Math.max(0, user.creditsUsedTotal - amountToRefund);
        scan.creditsRefunded = true;
        scan.creditsRefundedAmount = amountToRefund;
        scan.creditsUsed = 0;

        return { refunded: true, amount: amountToRefund };
      });
    },
    deleteScan: async (id: string): Promise<boolean> => {
      return await this.runTransaction(async (state) => {
        if (!state.scans[id]) return false;
        const evItems = state.evidence[id] || [];
        for (const evItem of evItems) {
          if (state.evidenceMeta) {
            delete state.evidenceMeta[evItem.id];
          }
        }
        delete state.scans[id];
        delete state.reports[id];
        delete state.evidence[id];
        delete state.jobQueue[id];
        for (const [revId, comp] of Object.entries(state.comparisons || {})) {
          if (revId === id || comp.originalScanId === id || comp.revisedScanId === id) {
            delete state.comparisons[revId];
          }
        }
        for (const childScan of Object.values(state.scans || {})) {
          if (childScan.parentScanId === id) {
            childScan.parentScanId = undefined;
          }
        }
        for (const [fpId, fp] of Object.entries(state.fingerprints || {})) {
          if (fp.scanId === id) {
            delete state.fingerprints[fpId];
          }
        }
        state.detectionHistory = (state.detectionHistory || [])
          .filter((dh) => dh.scanId !== id)
          .map((dh) => ({
            ...dh,
            parentScanId: dh.parentScanId === id ? null : dh.parentScanId,
            comparisonScanId: dh.comparisonScanId === id ? null : dh.comparisonScanId,
          }));
        state.outcomeFeedback = (state.outcomeFeedback || []).filter((fb) => fb.scanId !== id);
        // Clean up or invalidate derived channel intelligence records
        for (const [recId, rec] of Object.entries(state.channelIntelligence || {})) {
          if (rec.sourceScanIds && rec.sourceScanIds.includes(id)) {
            rec.sourceScanIds = rec.sourceScanIds.filter(sId => sId !== id);
            rec.sourceVideoIdentities = (rec.sourceVideoIdentities || []).filter(v => v.scanId !== id);
            rec.sampleSize = rec.sourceScanIds.length;
            rec.status = 'STALE';
          }
        }
        return true;
      });
    },
    isMediaShared: async (filePath: string, excludeScanId: string): Promise<boolean> => {
      if (!filePath) return false;
      const resolved = path.resolve(filePath);
      return Object.values(this.state.scans).some(s => {
        if (s.id === excludeScanId) return false;
        const v = s.videoPath ? path.resolve(s.videoPath) : '';
        const p = s.proxyPath ? path.resolve(s.proxyPath) : '';
        const t = s.thumbnailPath ? path.resolve(s.thumbnailPath) : '';
        return v === resolved || p === resolved || t === resolved;
      });
    }
  };

  private buildVerifiedInMemoryEvidenceRecord(
    item: EvidenceItem,
    scanId: string,
    ownerUserId: string,
    fallbackCreatedAt: string
  ): PersistedEvidenceRecord {
    const meta = this.state.evidenceMeta?.[item.id];
    const storedHash =
      typeof meta?.integritySha256 === 'string' && meta.integritySha256.trim().length > 0
        ? meta.integritySha256.trim()
        : null;
    const baseRecord: PersistedEvidenceRecord = {
      ...item,
      scanId: item.scanId || scanId,
      userId: meta?.userId || ownerUserId,
      stage: meta?.stage || deriveEvidenceStage(item),
      integritySha256: storedHash,
      integrityHashVersion: meta?.integrityHashVersion ?? (storedHash ? EVIDENCE_INTEGRITY_HASH_VERSION : null),
      metadataJson: meta?.metadataJson,
      createdAt: meta?.createdAt || fallbackCreatedAt,
      updatedAt: meta?.updatedAt || fallbackCreatedAt,
    };
    const integrity = evaluateEvidenceIntegrity(baseRecord, { expectedScanId: scanId });
    return {
      ...baseRecord,
      integrityHashVersion: integrity.integrityHashVersion,
      integrityVerified: integrity.integrityVerified,
      integrityStatus: integrity.integrityStatus,
      ...(integrity.integrityReason ? { integrityReason: integrity.integrityReason } : {}),
    };
  }

  public evidence: IEvidenceRepository = {
    saveEvidence: async (scanId: string, items: EvidenceItem[], leaseToken?: LeaseFencingToken) => {
      await this.runTransaction(async (state) => {
        this.validateLeaseFence(scanId, leaseToken);
        const scan = state.scans[scanId];
        if (!scan) {
          throw new Error(`Cannot save evidence: scan ${scanId} not found`);
        }
        const prevItems = state.evidence[scanId] || [];
        if (!state.evidenceMeta) state.evidenceMeta = {};
        for (const prev of prevItems) {
          delete state.evidenceMeta[prev.id];
        }
        const now = new Date().toISOString();
        const normalizedItems: EvidenceItem[] = [];
        for (const item of items) {
          if (item.scanId && item.scanId !== scanId) {
            throw new Error(`Tenant/scan boundary violation: evidence item ${item.id} scanId ${item.scanId} does not match ${scanId}`);
          }
          for (const [otherScanId, otherItems] of Object.entries(state.evidence)) {
            if (otherScanId !== scanId && otherItems.some((e) => e.id === item.id)) {
              throw new Error(`Tenant/scan boundary violation: evidence item ${item.id} already belongs to another scan`);
            }
          }
          const normalized = { ...item, scanId };
          const stage = deriveEvidenceStage(normalized);
          const metadataJson = buildCanonicalEvidenceMetadataJson(
            normalized,
            EVIDENCE_INTEGRITY_HASH_VERSION
          );
          const integritySha256 = computeEvidenceIntegritySha256V2(normalized, {
            stage,
            metadataJson,
          });
          normalizedItems.push(normalized);
          state.evidenceMeta[normalized.id] = {
            userId: scan.userId,
            stage,
            integritySha256,
            integrityHashVersion: EVIDENCE_INTEGRITY_HASH_VERSION,
            metadataJson,
            createdAt: state.evidenceMeta[normalized.id]?.createdAt || now,
            updatedAt: now,
          };
        }
        state.evidence[scanId] = normalizedItems;
      });
    },
    getEvidence: async (scanId: string): Promise<PersistedEvidenceRecord[]> => {
      const scan = this.state.scans[scanId];
      const items = this.state.evidence[scanId] || [];
      return items.map((item) =>
        this.buildVerifiedInMemoryEvidenceRecord(
          item,
          scanId,
          scan?.userId || '',
          scan?.createdAt || new Date().toISOString()
        )
      );
    },
    getEvidenceForUser: async (scanId: string, userId: string): Promise<PersistedEvidenceRecord[]> => {
      if (!userId || !userId.trim()) return [];
      const scan = this.state.scans[scanId];
      if (!scan || scan.userId !== userId) return [];
      const items = this.state.evidence[scanId] || [];
      return items.map((item) =>
        this.buildVerifiedInMemoryEvidenceRecord(item, scanId, scan.userId, scan.createdAt)
      );
    },
    queryEvidence: async (userId: string, options: EvidenceQueryOptions = {}): Promise<PersistedEvidenceRecord[]> => {
      if (!userId || !userId.trim()) return [];
      const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 100)));
      const offset = Math.max(0, Math.trunc(options.offset ?? 0));
      const records: PersistedEvidenceRecord[] = [];
      for (const scan of Object.values(this.state.scans)) {
        if (scan.userId !== userId) continue;
        if (options.scanId && scan.id !== options.scanId) continue;
        const items = this.state.evidence[scan.id] || [];
        for (const item of items) {
          const verifiedRecord = this.buildVerifiedInMemoryEvidenceRecord(
            item,
            scan.id,
            scan.userId,
            scan.createdAt
          );
          const status = item.evidenceStatus || 'OBSERVED';
          if (options.domain && item.domain !== options.domain) continue;
          if (options.evidenceStatus && status !== options.evidenceStatus) continue;
          if (options.stage && verifiedRecord.stage !== options.stage) continue;
          records.push(verifiedRecord);
        }
      }
      return records.slice(offset, offset + limit);
    }
  };

  private buildVerifiedInMemoryFingerprintRecord(fp: FingerprintRecord): FingerprintRecord {
    const cloned: FingerprintRecord = {
      ...fp,
      payload: fp.payload !== undefined ? JSON.parse(JSON.stringify(fp.payload)) : undefined,
    };
    const integrity = verifyFingerprintPayloadIntegrity(cloned);
    return {
      ...cloned,
      integrityStatus: integrity.status,
      integrityVerified: integrity.verified,
      ...(integrity.reason ? { integrityReason: integrity.reason } : {}),
    };
  }

  public fingerprints: IFingerprintRepository = {
    saveFingerprints: async (
      scanId: string,
      inputs: FingerprintInput[],
      leaseToken?: LeaseFencingToken
    ): Promise<FingerprintRecord[]> => {
      return await this.runTransaction(async (state) => {
        this.validateLeaseFence(scanId, leaseToken);
        const scan = state.scans[scanId];
        if (!scan) {
          throw new Error(`Cannot save fingerprints: scan ${scanId} not found`);
        }
        if (!state.fingerprints) state.fingerprints = {};
        const now = new Date().toISOString();
        const saved: FingerprintRecord[] = [];

        for (const input of inputs) {
          if (input.scanId !== scanId) {
            throw new Error(`Scan boundary violation: fingerprint scanId ${input.scanId} does not match ${scanId}`);
          }
          if (input.userId !== scan.userId) {
            throw new Error(`Tenant boundary violation: fingerprint userId ${input.userId} does not match scan owner ${scan.userId}`);
          }
          if (!input.fingerprintHash || !input.fingerprintHash.trim()) {
            throw new Error(`Invalid fingerprint: empty fingerprintHash for ${input.fingerprintType}`);
          }

          const existing = Object.values(state.fingerprints).find(
            (fp) =>
              fp.scanId === scanId &&
              fp.fingerprintType === input.fingerprintType &&
              fp.algorithm === input.algorithm &&
              fp.algorithmVersion === input.algorithmVersion
          );

          const id = existing?.id || input.id || `fp_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
          const record: FingerprintRecord = {
            id,
            scanId,
            userId: scan.userId,
            fingerprintType: input.fingerprintType,
            algorithm: input.algorithm,
            algorithmVersion: input.algorithmVersion,
            fingerprintHash: input.fingerprintHash.trim(),
            signatureCount: Math.max(0, Math.trunc(input.signatureCount)),
            payload: input.payload !== undefined ? JSON.parse(JSON.stringify(input.payload)) : undefined,
            provenance: input.provenance,
            sourceStage: input.sourceStage,
            createdAt: existing?.createdAt || now,
            updatedAt: now,
          };
          state.fingerprints[id] = record;
          saved.push(this.buildVerifiedInMemoryFingerprintRecord(record));
        }
        return saved;
      });
    },
    getFingerprintsByScan: async (scanId: string, userId: string): Promise<FingerprintRecord[]> => {
      if (!userId || !userId.trim()) return [];
      const scan = this.state.scans[scanId];
      if (!scan || scan.userId !== userId) return [];
      return Object.values(this.state.fingerprints || {})
        .filter((fp) => fp.scanId === scanId && fp.userId === userId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((fp) => this.buildVerifiedInMemoryFingerprintRecord(fp));
    },
    queryFingerprints: async (userId: string, options: FingerprintQueryOptions = {}): Promise<FingerprintRecord[]> => {
      if (!userId || !userId.trim()) return [];
      const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 50)));
      const offset = Math.max(0, Math.trunc(options.offset ?? 0));
      const matched = Object.values(this.state.fingerprints || {})
        .filter((fp) => {
          if (fp.userId !== userId) return false;
          if (options.scanId && fp.scanId !== options.scanId) return false;
          if (options.fingerprintType && fp.fingerprintType !== options.fingerprintType) return false;
          if (options.algorithm && fp.algorithm !== options.algorithm) return false;
          if (options.fingerprintHash && fp.fingerprintHash !== options.fingerprintHash) return false;
          return true;
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((fp) => this.buildVerifiedInMemoryFingerprintRecord(fp));
      return matched.slice(offset, offset + limit);
    },
    deleteFingerprintsByScan: async (scanId: string, userId: string): Promise<number> => {
      if (!userId || !userId.trim()) return 0;
      return await this.runTransaction(async (state) => {
        let deleted = 0;
        for (const [fpId, fp] of Object.entries(state.fingerprints || {})) {
          if (fp.scanId === scanId && fp.userId === userId) {
            delete state.fingerprints[fpId];
            deleted++;
          }
        }
        return deleted;
      });
    }
  };

  public detectionHistory: IDetectionHistoryRepository = {
    appendEvents: async (
      scanId: string,
      inputs: DetectionHistoryInput[],
      leaseToken?: LeaseFencingToken
    ) => {
      return await this.runTransaction(async (state) => {
        this.validateLeaseFence(scanId, leaseToken);
        const scan = state.scans[scanId];
        if (!scan) {
          throw new Error(`Cannot append detection history: scan ${scanId} not found`);
        }
        if (!Array.isArray(state.detectionHistory)) {
          state.detectionHistory = [];
        }
        const allowedStatuses = new Set(['New', 'Still Present', 'Resolved', 'NOT VERIFIED']);
        const now = new Date().toISOString();
        let appended = 0;
        let deduplicated = 0;
        const addedEvents: DetectionHistoryEvent[] = [];

        for (const input of inputs) {
          if (input.scanId !== scanId) {
            throw new Error(`Scan boundary violation: detection history scanId ${input.scanId} does not match ${scanId}`);
          }
          if (input.userId !== scan.userId) {
            throw new Error(`Tenant boundary violation: detection history userId ${input.userId} does not match scan owner ${scan.userId}`);
          }
          if (!allowedStatuses.has(input.resultStatus)) {
            throw new Error(`Invalid detection history resultStatus: ${input.resultStatus}`);
          }
          if (!input.idempotencyKey || !input.idempotencyKey.trim()) {
            throw new Error('Detection history event requires non-empty idempotencyKey');
          }

          const dup = state.detectionHistory.find((e) => e.idempotencyKey === input.idempotencyKey);
          if (dup) {
            deduplicated++;
            continue;
          }

          const resolvedPolicyVersion = input.policyVersion !== undefined
            ? input.policyVersion
            : (scan.policyVersion ?? null);
          const resolvedPolicyChecksum = input.policySnapshotChecksum !== undefined
            ? input.policySnapshotChecksum
            : (scan.policySnapshotChecksum ?? null);

          const event: DetectionHistoryEvent = {
            id: input.id || `dh_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
            scanId,
            userId: scan.userId,
            parentScanId: input.parentScanId ?? null,
            comparisonScanId: input.comparisonScanId ?? null,
            fingerprintId: input.fingerprintId ?? null,
            evidenceId: input.evidenceId ?? null,
            evidenceIds: input.evidenceIds ? [...input.evidenceIds] : [],
            detectionType: input.detectionType,
            detectionKey: input.detectionKey,
            detectorName: input.detectorName ?? null,
            detectorStatus: input.detectorStatus ?? null,
            resultStatus: input.resultStatus,
            processingVersion: input.processingVersion,
            policyVersion: resolvedPolicyVersion,
            policySnapshotChecksum: resolvedPolicyChecksum,
            policyStatus: resolvePolicyStatus(resolvedPolicyVersion),
            verificationReason: input.verificationReason ?? null,
            idempotencyKey: input.idempotencyKey.trim(),
            details: input.details,
            detectedAt: input.detectedAt || now,
            createdAt: now,
          };
          state.detectionHistory.push(event);
          addedEvents.push(event);
          appended++;
        }

        return { appended, deduplicated, events: addedEvents };
      });
    },
    getHistoryByScan: async (
      scanId: string,
      userId: string,
      options: DetectionHistoryQueryOptions = {}
    ): Promise<DetectionHistoryEvent[]> => {
      if (!userId || !userId.trim()) return [];
      const scan = this.state.scans[scanId];
      if (!scan || scan.userId !== userId) return [];
      return this.detectionHistory.getHistoryByUser(userId, { ...options, scanId });
    },
    getHistoryByUser: async (
      userId: string,
      options: DetectionHistoryQueryOptions = {}
    ): Promise<DetectionHistoryEvent[]> => {
      if (!userId || !userId.trim()) return [];
      const limit = Math.min(500, Math.max(1, Math.trunc(options.limit ?? 100)));
      const offset = Math.max(0, Math.trunc(options.offset ?? 0));
      const order = options.order === 'desc' ? 'desc' : 'asc';

      const filtered = (this.state.detectionHistory || []).filter((ev) => {
        if (ev.userId !== userId) return false;
        if (options.scanId && ev.scanId !== options.scanId) return false;
        if (options.detectionType && ev.detectionType !== options.detectionType) return false;
        if (options.detectionKey && ev.detectionKey !== options.detectionKey) return false;
        if (options.resultStatus && ev.resultStatus !== options.resultStatus) return false;
        if (options.startDate && ev.detectedAt < options.startDate) return false;
        if (options.endDate && ev.detectedAt > options.endDate) return false;
        return true;
      });

      filtered.sort((a, b) => {
        const cmp = a.detectedAt.localeCompare(b.detectedAt) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
        return order === 'asc' ? cmp : -cmp;
      });

      const mapped = filtered.slice(offset, offset + limit).map((ev) => ({
        ...ev,
        policyVersion: ev.policyVersion ?? null,
        policySnapshotChecksum: ev.policySnapshotChecksum ?? null,
        policyStatus: ev.policyStatus || resolvePolicyStatus(ev.policyVersion),
      }));

      return mapped;
    }
  };

  private buildVerifiedInMemoryPolicyRecord(record: PolicyVersionRecord): PolicyVersionRecord {
    const cloned: PolicyVersionRecord = {
      ...record,
      manifest: JSON.parse(JSON.stringify(record.manifest)),
    };
    const integrity = verifyPolicyVersionIntegrity(cloned);
    return {
      ...cloned,
      integrityVerified: integrity.integrityVerified,
      integrityStatus: integrity.integrityStatus,
      ...(integrity.integrityReason ? { integrityReason: integrity.integrityReason } : {}),
    };
  }

  public policyVersions: IPolicyVersionRepository = {
    getActivePolicyVersion: async (): Promise<PolicyVersionRecord | null> => {
      const active = Object.values(this.state.policyVersions || {}).find((p) => p.isActive);
      return active ? this.buildVerifiedInMemoryPolicyRecord(active) : null;
    },
    getPolicyVersion: async (versionId: string): Promise<PolicyVersionRecord | null> => {
      if (!versionId || !versionId.trim()) return null;
      const found = this.state.policyVersions?.[versionId.trim()];
      return found ? this.buildVerifiedInMemoryPolicyRecord(found) : null;
    },
    listPolicyVersions: async (): Promise<PolicyVersionRecord[]> => {
      return Object.values(this.state.policyVersions || {})
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.versionId.localeCompare(a.versionId))
        .map((p) => this.buildVerifiedInMemoryPolicyRecord(p));
    },
    createPolicyVersion: async (input: PolicyVersionCreateInput): Promise<PolicyVersionRecord> => {
      const versionId = validatePolicyVersionId(input.versionId);
      const schemaVersion = input.schemaVersion?.trim() || POLICY_SCHEMA_VERSION;
      const manifest = input.manifest
        ? JSON.parse(JSON.stringify(input.manifest))
        : buildCanonicalBaselinePolicyManifest({ policyVersion: versionId, schemaVersion });

      if (manifest.policyVersion !== versionId || manifest.policySchemaVersion !== schemaVersion) {
        throw new PolicyVersionValidationError(
          `Policy manifest metadata (${manifest.policyVersion}/${manifest.policySchemaVersion}) must match (${versionId}/${schemaVersion}).`
        );
      }

      const structureCheck = validatePolicyManifestStructure(manifest);
      if (!structureCheck.valid) {
        throw new PolicyVersionValidationError(
          `Invalid policy manifest structure for '${versionId}': ${structureCheck.reason}`
        );
      }

      const snapshotChecksum = computePolicySnapshotChecksum(manifest);
      const now = new Date().toISOString();
      const effectiveAt = input.effectiveAt?.trim() || now;

      return await this.runTransaction(async (state) => {
        if (!state.policyVersions) state.policyVersions = {};
        if (state.policyVersions[versionId]) {
          throw new PolicyVersionImmutabilityError(
            `Policy version '${versionId}' already exists and is immutable.`
          );
        }

        const shouldActivate = Boolean(input.activate);
        if (shouldActivate) {
          for (const existing of Object.values(state.policyVersions as Record<string, PolicyVersionRecord>)) {
            existing.isActive = false;
          }
        }

        const record: PolicyVersionRecord = {
          versionId,
          schemaVersion,
          manifest,
          snapshotChecksum,
          isActive: shouldActivate,
          createdAt: now,
          effectiveAt,
          notes: input.notes ?? null,
        };
        state.policyVersions[versionId] = record;
        return this.buildVerifiedInMemoryPolicyRecord(record);
      });
    },
    activatePolicyVersion: async (versionId: string): Promise<PolicyVersionRecord> => {
      const cleanId = validatePolicyVersionId(versionId);
      return await this.runTransaction(async (state) => {
        if (!state.policyVersions || !state.policyVersions[cleanId]) {
          throw new PolicyVersionValidationError(`Policy version '${cleanId}' not found.`);
        }
        for (const rec of Object.values(state.policyVersions as Record<string, PolicyVersionRecord>)) {
          rec.isActive = rec.versionId === cleanId;
        }
        return this.buildVerifiedInMemoryPolicyRecord(state.policyVersions[cleanId]);
      });
    },
  };

  public outcomeFeedback: IOutcomeFeedbackRepository = {
    createFeedback: async (
      input: OutcomeFeedbackCreateInput
    ): Promise<{ created: boolean; deduplicated: boolean; feedback: OutcomeFeedbackRecord }> => {
      return await this.runTransaction(async (state) => {
        const scan = state.scans[input.scanId];
        if (!scan) {
          throw new Error(`Cannot save feedback: scan ${input.scanId} not found`);
        }
        if (scan.userId !== input.userId) {
          throw new Error(`Tenant boundary violation: feedback userId ${input.userId} does not match scan owner ${scan.userId}`);
        }
        if (!Array.isArray(state.outcomeFeedback)) {
          state.outcomeFeedback = [];
        }

        const cleanIdem = input.idempotencyKey.trim();
        const existing = state.outcomeFeedback.find(
          (fb) => fb.userId === input.userId && fb.idempotencyKey === cleanIdem
        );
        if (existing) {
          return {
            created: false,
            deduplicated: true,
            feedback: {
              ...existing,
              policyStatus: existing.policyStatus || resolvePolicyStatus(existing.policyVersion),
            },
          };
        }

        const now = new Date().toISOString();
        const policyVersion = input.policyVersion !== undefined
          ? input.policyVersion
          : (scan.policyVersion ?? null);
        const policySnapshotChecksum = input.policySnapshotChecksum !== undefined
          ? input.policySnapshotChecksum
          : (scan.policySnapshotChecksum ?? null);

        const record: OutcomeFeedbackRecord = {
          id: input.id || `fb_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
          userId: scan.userId,
          scanId: scan.id,
          evidenceId: input.evidenceId ?? null,
          findingId: input.findingId ?? null,
          category: input.category,
          outcomeValue: input.outcomeValue,
          comment: input.comment ?? null,
          policyVersion,
          policySnapshotChecksum,
          policyStatus: resolvePolicyStatus(policyVersion),
          idempotencyKey: cleanIdem,
          createdAt: now,
          updatedAt: now,
        };
        state.outcomeFeedback.push(record);
        return { created: true, deduplicated: false, feedback: record };
      });
    },
    getFeedbackById: async (id: string, userId: string): Promise<OutcomeFeedbackRecord | null> => {
      if (!userId || !userId.trim()) return null;
      const found = (this.state.outcomeFeedback || []).find(
        (fb) => fb.id === id && fb.userId === userId
      );
      if (!found) return null;
      return {
        ...found,
        policyVersion: found.policyVersion ?? null,
        policySnapshotChecksum: found.policySnapshotChecksum ?? null,
        policyStatus: found.policyStatus || resolvePolicyStatus(found.policyVersion),
      };
    },
    getFeedbackByScan: async (
      scanId: string,
      userId: string,
      options: OutcomeFeedbackQueryOptions = {}
    ): Promise<OutcomeFeedbackRecord[]> => {
      if (!userId || !userId.trim()) return [];
      const scan = this.state.scans[scanId];
      if (!scan || scan.userId !== userId) return [];
      return this.outcomeFeedback.queryFeedbackByUser(userId, { ...options, scanId });
    },
    queryFeedbackByUser: async (
      userId: string,
      options: OutcomeFeedbackQueryOptions = {}
    ): Promise<OutcomeFeedbackRecord[]> => {
      if (!userId || !userId.trim()) return [];
      const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 100)));
      const offset = Math.max(0, Math.trunc(options.offset ?? 0));
      const order = options.order === 'asc' ? 'asc' : 'desc';

      const filtered = (this.state.outcomeFeedback || []).filter((fb) => {
        if (fb.userId !== userId) return false;
        if (options.scanId && fb.scanId !== options.scanId) return false;
        if (options.category && fb.category !== options.category) return false;
        if (options.outcomeValue && fb.outcomeValue !== options.outcomeValue) return false;
        return true;
      });

      filtered.sort((a, b) => {
        const cmp = a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
        return order === 'asc' ? cmp : -cmp;
      });

      return filtered.slice(offset, offset + limit).map((fb) => ({
        ...fb,
        policyVersion: fb.policyVersion ?? null,
        policySnapshotChecksum: fb.policySnapshotChecksum ?? null,
        policyStatus: fb.policyStatus || resolvePolicyStatus(fb.policyVersion),
      }));
    },
    deleteFeedbackByScan: async (scanId: string, userId: string): Promise<number> => {
      if (!userId || !userId.trim()) return 0;
      return await this.runTransaction(async (state) => {
        const before = (state.outcomeFeedback || []).length;
        state.outcomeFeedback = (state.outcomeFeedback || []).filter(
          (fb) => !(fb.scanId === scanId && fb.userId === userId)
        );
        return before - state.outcomeFeedback.length;
      });
    },
  };

  public usage: IUsageRepository = {
    recordUsage: async (userId: string, scanId: string, durationMinutes: number, creditsDeducted: number, mode: string, leaseToken?: LeaseFencingToken) => {
      this.validateLeaseFence(scanId, leaseToken);
      const exists = this.state.usage.some(u => u.scanId === scanId);
      if (exists) {
        return;
      }
      this.state.usage.push({
        userId,
        scanId,
        durationMinutes,
        creditsDeducted,
        mode,
        timestamp: new Date().toISOString()
      });
      this.save();
    },
    getUsageStats: async (userId: string) => {
      const records = this.state.usage.filter(u => u.userId === userId);
      const totalMinutes = records.reduce((acc, curr) => acc + curr.durationMinutes, 0);
      const totalCredits = records.reduce((acc, curr) => acc + curr.creditsDeducted, 0);
      return { totalMinutes, totalCredits, scanCount: records.length };
    }
  };

  public billing: IBillingRepository = {
    getPlans: async (): Promise<PlanDetails[]> => {
      return [...OFFICIAL_PRICING_PLANS];
    },

    isEventProcessed: async (eventId: string) => {
      return !!this.state.webhookEvents[eventId];
    },

    markEventProcessed: async (record: WebhookEventRecord) => {
      this.state.webhookEvents[record.eventId] = record;
      this.save();
    },

    saveSubscription: async (sub: SubscriptionRecord) => {
      const existing = this.state.subscriptions[sub.id];
      const maxCreated = Math.max(
        typeof existing?.lastEventCreated === 'number' ? existing.lastEventCreated : 0,
        typeof sub.lastEventCreated === 'number' ? sub.lastEventCreated : 0
      );
      this.state.subscriptions[sub.id] = {
        ...sub,
        ...(maxCreated > 0 ? { lastEventCreated: maxCreated } : {}),
      };
      this.save();
    },

    getSubscription: async (id: string) => {
      return this.state.subscriptions[id] || null;
    },

    getSubscriptionsByUserId: async (userId: string) => {
      return Object.values(this.state.subscriptions).filter(s => s.userId === userId);
    },

    recordCreditTransaction: async (transaction: CreditTransactionRecord) => {
      if (!this.state.creditTransactions) {
        this.state.creditTransactions = [];
      }
      this.state.creditTransactions.push(transaction);
      this.save();
    },

    getCreditTransactions: async (userId: string) => {
      return (this.state.creditTransactions || [])
        .filter(t => t.userId === userId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }
  };

  public channelProfiles: IChannelProfileRepository = {
    getProfile: async (userId: string) => {
      return this.state.channelProfiles[userId] || null;
    },
    saveProfile: async (userId: string, data: Partial<ChannelContextProfile>) => {
      const existing = this.state.channelProfiles[userId];
      const version = existing ? existing.version + 1 : 1;
      const profile: ChannelContextProfile = {
        id: existing?.id || `cp_${userId}_${Date.now()}`,
        userId,
        version,
        channelTopic: data.channelTopic ?? existing?.channelTopic ?? 'General Video Analysis',
        contentType: data.contentType ?? existing?.contentType ?? 'commentary',
        productionWorkflow: data.productionWorkflow ?? existing?.productionWorkflow ?? 'Creator scripted commentary with original voice narration.',
        thirdPartyFootageUsage: data.thirdPartyFootageUsage ?? existing?.thirdPartyFootageUsage ?? 'fair_use_commentary',
        originalVoiceNarration: data.originalVoiceNarration ?? existing?.originalVoiceNarration ?? 'always',
        aiAssistedContent: data.aiAssistedContent ?? existing?.aiAssistedContent ?? false,
        aiDisclosureDetails: data.aiDisclosureDetails ?? existing?.aiDisclosureDetails ?? '',
        typicalSources: data.typicalSources ?? existing?.typicalSources ?? 'Original screen recordings and licensed stock clips.',
        updatedAt: new Date().toISOString()
      };
      this.state.channelProfiles[userId] = profile;
      this.save();
      return profile;
    },
    deleteProfile: async (userId: string) => {
      if (this.state.channelProfiles[userId]) {
        delete this.state.channelProfiles[userId];
        this.save();
        return true;
      }
      return false;
    }
  };

  public channelIntelligence: IChannelIntelligenceRepository = {
    getLatest: async (userId: string): Promise<ChannelIntelligenceRecord | null> => {
      const records = Object.values(this.state.channelIntelligence || {})
        .filter(c => c.userId === userId && c.status !== 'STALE')
        .sort((a, b) => (b.version - a.version) || (new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()));
      return records[0] || null;
    },
    save: async (record: ChannelIntelligenceRecord): Promise<ChannelIntelligenceRecord> => {
      return await this.runTransaction(async (state) => {
        if (!state.channelIntelligence) state.channelIntelligence = {};

        const existingRecords = Object.values(state.channelIntelligence)
          .filter(c => c.userId === record.userId && c.status !== 'STALE')
          .sort((a, b) => (b.version - a.version) || (new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()));
        const current = existingRecords[0] || null;

        // Reject stale version overwrite
        if (current && current.version > record.version) {
          return current;
        }

        // Monotonic version increment if collision
        if (current && current.version === record.version && current.id !== record.id) {
          record.version = current.version + 1;
          record.id = `ch_intel_${record.userId}_v${record.version}`;
        }

        // Check if all sourceScanIds still exist, belong to user, and are completed
        if (record.sourceScanIds && record.sourceScanIds.length > 0) {
          const validScans = record.sourceScanIds.every(sId => {
            const scan = state.scans[sId];
            return scan && scan.userId === record.userId && scan.status === 'COMPLETED';
          });
          if (!validScans) {
            record.status = 'STALE';
          }
        }

        state.channelIntelligence[record.id] = record;
        return record;
      });
    },
    invalidate: async (userId: string): Promise<void> => {
      for (const rec of Object.values(this.state.channelIntelligence || {})) {
        if (rec.userId === userId) {
          rec.status = 'STALE';
        }
      }
      this.save();
    },
    deleteByUserId: async (userId: string): Promise<void> => {
      for (const [id, rec] of Object.entries(this.state.channelIntelligence || {})) {
        if (rec.userId === userId) {
          delete this.state.channelIntelligence[id];
        }
      }
      this.save();
    },
    removeScanReferences: async (scanId: string): Promise<void> => {
      for (const rec of Object.values(this.state.channelIntelligence || {})) {
        if (rec.sourceScanIds && rec.sourceScanIds.includes(scanId)) {
          rec.sourceScanIds = rec.sourceScanIds.filter(sId => sId !== scanId);
          rec.sourceVideoIdentities = (rec.sourceVideoIdentities || []).filter(v => v.scanId !== scanId);
          rec.sampleSize = rec.sourceScanIds.length;
          rec.status = 'STALE';
        }
      }
      this.save();
    }
  };

  public uploads: IUploadRepository = {
    recordUpload: async (upload: UploadRecord) => {
      this.state.uploads[upload.fileId] = upload;
      this.save();
      return upload;
    },
    getUpload: async (fileId: string) => {
      return this.state.uploads[fileId] || null;
    },
    getUploadByPath: async (filePath: string) => {
      const resolved = path.resolve(filePath);
      return Object.values(this.state.uploads).find(u => path.resolve(u.filePath) === resolved) || null;
    },
    listUploads: async () => {
      return Object.values(this.state.uploads);
    },
    deleteUpload: async (fileId: string) => {
      if (this.state.uploads[fileId]) {
        delete this.state.uploads[fileId];
        this.save();
        return true;
      }
      return false;
    }
  };

  public passwordReset: IPasswordResetRepository = {
    createResetToken: async (userId: string, tokenHash: string, expiresAt: string): Promise<void> => {
      this.state.passwordResets[tokenHash] = {
        tokenHash,
        userId,
        expiresAt,
        usedAt: null,
        createdAt: new Date().toISOString()
      };
      this.save();
    },

    getResetToken: async (tokenHash: string): Promise<PasswordResetRecord | null> => {
      return this.state.passwordResets[tokenHash] || null;
    },

    markTokenUsed: async (tokenHash: string): Promise<boolean> => {
      const rec = this.state.passwordResets[tokenHash];
      if (rec && !rec.usedAt) {
        rec.usedAt = new Date().toISOString();
        this.save();
        return true;
      }
      return false;
    },

    revokeAllUserSessions: async (userId: string): Promise<void> => {
      for (const [token, sess] of Object.entries(this.state.sessions)) {
        if (sess.userId === userId) {
          delete this.state.sessions[token];
        }
      }
      this.save();
    },

    checkRateLimit: async (key: string, action: string, limit: number, windowSeconds: number): Promise<boolean> => {
      return this.checkRateLimit(key, action, limit, windowSeconds);
    }
  };

  public rateLimits: IRateLimitRepository = {
    checkRateLimit: async (key: string, action: string, limit: number, windowSeconds: number): Promise<boolean> => {
      return this.checkRateLimit(key, action, limit, windowSeconds);
    },
    consumeRateLimit: async (key: string, action: string, limit: number, windowSeconds: number): Promise<RateLimitStatus> => {
      return this.consumeRateLimit(key, action, limit, windowSeconds);
    },
    consumeRateLimits: async (specs: RateLimitSpec[]): Promise<MultiRateLimitStatus> => {
      return this.consumeRateLimits(specs);
    },
    clearRateLimits: async (filter?: { keyPrefix?: string; key?: string }): Promise<void> => {
      if (isProductionEnvironment(this.env) && !filter?.keyPrefix && !filter?.key) {
        throw new Error('Refusing to clear all rate limits in production environment without a target key or prefix filter.');
      }

      if (filter?.key) {
        this.state.rateLimits = this.state.rateLimits.filter(r => r.key !== filter.key);
      } else if (filter?.keyPrefix) {
        if (filter.keyPrefix.length === 0) {
          throw new Error('A non-empty literal prefix is required when keyPrefix filter is specified.');
        }
        this.state.rateLimits = this.state.rateLimits.filter(r => !r.key.startsWith(filter.keyPrefix!));
      } else if (!isProductionEnvironment(this.env)) {
        // In non-prod default cleanup, only remove test-scoped entries
        this.state.rateLimits = this.state.rateLimits.filter(r =>
          !r.key.startsWith('test_') &&
          !r.key.startsWith('concurrent_') &&
          !r.key.startsWith('uploader_') &&
          !r.key.startsWith('198.51.100.') &&
          !r.key.startsWith('203.0.113.') &&
          !r.key.startsWith('192.0.2.') &&
          r.key !== '127.0.0.1'
        );
      }
      this.save();
    },
    clearTestRateLimits: async (prefix: string = 'test_'): Promise<void> => {
      if (isProductionEnvironment(this.env)) {
        throw new Error('Refusing to run clearTestRateLimits in production environment.');
      }
      if (!prefix || prefix.length === 0) {
        throw new Error('A non-empty literal prefix is required for clearTestRateLimits.');
      }
      this.state.rateLimits = this.state.rateLimits.filter(r => !r.key.startsWith(prefix));
      this.save();
    }
  };

  public consumeRateLimits = async (specs: RateLimitSpec[]): Promise<MultiRateLimitStatus> => {
    const now = Math.floor(Date.now() / 1000);
    const maxWindow = specs.length > 0 ? Math.max(...specs.map(s => s.windowSeconds)) : 900;
    this.state.rateLimits = this.state.rateLimits.filter(e => e.timestamp >= now - maxWindow);

    let anyBlocked = false;
    let maxRetryAfter = 0;
    let firstRejectedSpec: RateLimitSpec | undefined;
    const evaluations: any[] = [];

    // Phase 1: Evaluate all specs without committing
    for (const spec of specs) {
      const windowStart = now - spec.windowSeconds;
      const matching = this.state.rateLimits.filter(
        e => e.key === spec.key && e.action === spec.action && e.timestamp >= windowStart
      );
      if (matching.length >= spec.limit) {
        anyBlocked = true;
        const oldest = Math.min(...matching.map(m => m.timestamp));
        const retryAfter = Math.max(1, Math.ceil((oldest + spec.windowSeconds) - now));
        if (retryAfter > maxRetryAfter) maxRetryAfter = retryAfter;
        if (!firstRejectedSpec) firstRejectedSpec = spec;
        evaluations.push({ key: spec.key, action: spec.action, allowed: false, retryAfter, count: matching.length, limit: spec.limit });
      } else {
        evaluations.push({ key: spec.key, action: spec.action, allowed: true, retryAfter: 0, count: matching.length, limit: spec.limit });
      }
    }

    // Phase 2: If ANY quota exceeded, do NOT consume any quota!
    if (anyBlocked) {
      return {
        allowed: false,
        retryAfter: maxRetryAfter,
        rejectedSpec: firstRejectedSpec,
        results: evaluations
      };
    }

    // Phase 3: Only when ALL quotas passed, atomically consume all dimensions
    for (const spec of specs) {
      this.state.rateLimits.push({ key: spec.key, action: spec.action, timestamp: now });
    }
    this.save();

    for (const ev of evaluations) {
      ev.count += 1;
    }

    return {
      allowed: true,
      retryAfter: 0,
      results: evaluations
    };
  };

  public consumeRateLimit = async (key: string, action: string, limit: number, windowSeconds: number): Promise<RateLimitStatus> => {
    const multi = await this.consumeRateLimits([{ key, action, limit, windowSeconds }]);
    const first = multi.results[0];
    return {
      allowed: multi.allowed,
      retryAfter: multi.retryAfter,
      count: first ? first.count : 0,
      limit
    };
  };

  public checkRateLimit = async (key: string, action: string, limit: number, windowSeconds: number): Promise<boolean> => {
    const status = await this.consumeRateLimit(key, action, limit, windowSeconds);
    return status.allowed;
  };

  public queue: IJobQueueRepository = {
    enqueueJob: async (scanId: string, runAt?: string): Promise<JobQueueRecord> => {
      const now = new Date().toISOString();
      const existing = this.state.jobQueue[scanId];
      if (existing) {
        // Idempotent: repeated enqueue requests must NOT reset RUNNING or terminal jobs to QUEUED
        return existing;
      }

      const rec: JobQueueRecord = {
        id: `job_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        scanId,
        status: 'QUEUED',
        attempts: 0,
        maxAttempts: 3,
        runAt: runAt || now,
        createdAt: now,
        updatedAt: now
      };
      this.state.jobQueue[scanId] = rec;
      this.save();
      return rec;
    },

    claimNextJob: async (workerId: string, leaseDurationMs: number = 60000): Promise<JobQueueRecord | null> => {
      const now = new Date();
      const nowIso = now.toISOString();

      const candidate = Object.values(this.state.jobQueue).find(
        j => (j.status === 'QUEUED' || j.status === 'RETRYABLE') && j.runAt <= nowIso
      );

      if (!candidate) return null;

      const leaseToken = `lease_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
      const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs).toISOString();
      candidate.status = 'RUNNING';
      candidate.attempts += 1;
      candidate.lockedAt = nowIso;
      candidate.lockedBy = workerId;
      candidate.leaseToken = leaseToken;
      candidate.leaseDurationMs = leaseDurationMs;
      candidate.leaseExpiresAt = leaseExpiresAt;
      candidate.updatedAt = nowIso;
      this.save();
      return candidate;
    },

    completeJob: async (id: string, workerId?: string, leaseToken?: string): Promise<void> => {
      if (!leaseToken || typeof leaseToken !== 'string' || leaseToken.trim() === '') {
        throw new FencingError(`Cannot complete job ${id}: worker lease token is required`);
      }
      const job = Object.values(this.state.jobQueue).find(j => j.id === id);
      if (!job || job.status !== 'RUNNING' || job.leaseToken !== leaseToken || (workerId && job.lockedBy !== workerId)) {
        throw new FencingError(`Failed to complete job ${id}: lease token expired or superseded`);
      }
      job.status = 'COMPLETED';
      job.lockedAt = null;
      job.lockedBy = null;
      job.leaseToken = null;
      job.leaseExpiresAt = null;
      job.updatedAt = new Date().toISOString();
      this.save();
    },

    failJob: async (id: string, error: string, retryable: boolean, backoffMs: number = 5000, workerId?: string, leaseToken?: string): Promise<void> => {
      if (!leaseToken || typeof leaseToken !== 'string' || leaseToken.trim() === '') {
        throw new FencingError(`Cannot fail job ${id}: worker lease token is required`);
      }
      const job = Object.values(this.state.jobQueue).find(j => j.id === id);
      if (!job || job.status !== 'RUNNING' || job.leaseToken !== leaseToken || (workerId && job.lockedBy !== workerId)) {
        throw new FencingError(`Failed to fail job ${id}: lease token expired or superseded`);
      }
      const now = new Date();
      job.status = retryable ? 'RETRYABLE' : 'FAILED';
      job.runAt = new Date(now.getTime() + backoffMs).toISOString();
      job.lockedAt = null;
      job.lockedBy = null;
      job.leaseToken = null;
      job.leaseExpiresAt = null;
      job.lastError = error;
      job.updatedAt = now.toISOString();
      this.save();
    },

    recoverStaleJobs: async (leaseTimeoutMs: number = 60000): Promise<number> => {
      if (leaseTimeoutMs === undefined || leaseTimeoutMs === null) {
        leaseTimeoutMs = 60000;
      }
      if (typeof leaseTimeoutMs !== 'number' || !Number.isFinite(leaseTimeoutMs) || leaseTimeoutMs <= 0) {
        throw new Error(`Invalid leaseTimeoutMs: must be a positive finite number (received: ${leaseTimeoutMs})`);
      }
      const cutoff = new Date(Date.now() - leaseTimeoutMs).toISOString();
      const now = new Date().toISOString();
      let recovered = 0;
      for (const job of Object.values(this.state.jobQueue)) {
        if (job.status === 'RUNNING' && ((job.leaseExpiresAt && job.leaseExpiresAt <= now) || (job.lockedAt && job.lockedAt <= cutoff))) {
          job.status = 'RETRYABLE';
          job.lockedAt = null;
          job.lockedBy = null;
          job.leaseToken = null;
          job.leaseExpiresAt = null;
          job.updatedAt = now;
          recovered++;
        }
      }
      if (recovered > 0) this.save();
      return recovered;
    },

    renewLease: async (id: string, workerId: string, leaseToken?: string, leaseDurationMs: number = 60000): Promise<boolean> => {
      if (!leaseToken || typeof leaseToken !== 'string' || leaseToken.trim() === '') {
        throw new FencingError(`Cannot renew lease for job ${id}: worker lease token is required`);
      }
      const job = Object.values(this.state.jobQueue).find(j => j.id === id);
      if (job && job.status === 'RUNNING' && job.lockedBy === workerId && job.leaseToken === leaseToken) {
        const now = new Date().toISOString();
        const duration = Math.min(Math.max(leaseDurationMs || 60000, 1000), 24 * 60 * 60 * 1000);
        job.lockedAt = now;
        job.leaseDurationMs = duration;
        job.leaseExpiresAt = new Date(Date.now() + duration).toISOString();
        job.updatedAt = now;
        this.save();
        return true;
      }
      return false;
    },

    retryJob: async (scanId: string): Promise<JobQueueRecord> => {
      const job = this.state.jobQueue[scanId];
      if (!job) {
        throw new Error(`Job for scan ${scanId} not found`);
      }
      if (job.status === 'RUNNING' || job.status === 'QUEUED') {
        throw new Error(`Cannot retry active or queued job for scan ${scanId} (status: ${job.status})`);
      }
      if (job.status === 'COMPLETED') {
        throw new Error(`Cannot retry completed job for scan ${scanId}; please initiate an explicit re-scan instead`);
      }
      const now = new Date().toISOString();
      job.status = 'QUEUED';
      job.attempts = 0;
      job.runAt = now;
      job.lockedAt = null;
      job.lockedBy = null;
      job.leaseToken = null;
      job.lastError = null;
      job.updatedAt = now;

      const scan = this.state.scans[scanId];
      if (scan) {
        scan.status = 'QUEUED';
        scan.error = undefined;
      }

      this.save();
      return job;
    },

    getJobByScanId: async (scanId: string): Promise<JobQueueRecord | null> => {
      return this.state.jobQueue[scanId] || null;
    }
  };

  public async getOperationalMetrics(): Promise<OperationalMetrics> {
    const totalScans = Object.keys(this.state.scans).length;
    const completedScans = Object.values(this.state.scans).filter(s => s.status === 'COMPLETED').length;
    const failedScans = Object.values(this.state.scans).filter(s => s.status === 'FAILED').length;

    const reports = Object.values(this.state.reports);
    let totalProcSec = 0;
    let inspMs = 0;
    let audioMs = 0;
    let videoMs = 0;
    let policyMs = 0;
    let reportCount = 0;

    for (const r of reports) {
      if (r.benchmarkMetrics) {
        totalProcSec += r.benchmarkMetrics.totalProcessingSeconds || 0;
        inspMs += r.benchmarkMetrics.inspectionMs || 0;
        audioMs += r.benchmarkMetrics.audioProcessingMs || 0;
        videoMs += r.benchmarkMetrics.videoAnalysisMs || 0;
        policyMs += r.benchmarkMetrics.policyReasoningMs || 0;
        reportCount++;
      }
    }

    const totalMin = this.state.usage.reduce((sum, u) => sum + u.durationMinutes, 0);

    return {
      totalScans,
      completedScans,
      failedScans,
      averageProcessingSeconds: reportCount > 0 ? parseFloat((totalProcSec / reportCount).toFixed(2)) : 0,
      totalDurationSecondsScanned: Math.round(totalMin * 60),
      estimatedComputeCostUsd: parseFloat((totalMin * 0.005).toFixed(4)),
      estimatedStorageCostUsd: parseFloat((reportCount * 0.001).toFixed(4)),
      measuredStageAveragesMs: {
        inspection: reportCount > 0 ? Math.round(inspMs / reportCount) : 0,
        audio: reportCount > 0 ? Math.round(audioMs / reportCount) : 0,
        video: reportCount > 0 ? Math.round(videoMs / reportCount) : 0,
        policy: reportCount > 0 ? Math.round(policyMs / reportCount) : 0
      }
    };
  }

  public async getBillingAuditArchive(anonymizedSubjectId?: string): Promise<BillingAuditArchiveRecord[]> {
    const records = this.state.billingAuditArchive || [];
    if (anonymizedSubjectId) {
      return records.filter((r) => r.anonymizedSubjectId === anonymizedSubjectId);
    }
    return [...records];
  }

  public async close(): Promise<void> {
    // In-memory does not require socket cleanup
  }

  public async createBackup(targetDir?: string): Promise<{ backupPath: string; timestamp: string; sizeBytes: number }> {
    if (targetDir !== undefined) {
      if (typeof targetDir !== 'string' || targetDir.trim() === '') {
        throw new Error('Invalid backup directory: targetDir must be a non-empty string.');
      }
      if (/[\0\r\n]/.test(targetDir)) {
        throw new Error('Invalid backup directory: contains unsafe control characters.');
      }
    }
    const backupDir = targetDir ? path.resolve(targetDir.trim()) : path.resolve(process.cwd(), 'backups');
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    }
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const uniqueSuffix = crypto.randomBytes(4).toString('hex');
    const backupFilename = `videorisk_mem_backup_${timestamp}_${uniqueSuffix}.json`;
    const backupPath = path.resolve(backupDir, backupFilename);
    if (fs.existsSync(backupPath)) {
      throw new Error(`Refusing to overwrite existing backup file at: ${backupPath}`);
    }
    const content = JSON.stringify(this.state, null, 2);
    try {
      fs.writeFileSync(backupPath, content, { encoding: 'utf-8', mode: 0o600 });
      return {
        backupPath,
        timestamp,
        sizeBytes: Buffer.byteLength(content)
      };
    } catch (err) {
      if (fs.existsSync(backupPath)) {
        try { fs.unlinkSync(backupPath); } catch { /* ignore */ }
      }
      throw err;
    }
  }

  public async restoreBackup(backupPath: string, targetPath?: string): Promise<{ restored: boolean; recordCounts: Record<string, number> }> {
    if (!backupPath || typeof backupPath !== 'string' || backupPath.trim() === '') {
      throw new Error('Invalid backupPath: must be a non-empty string.');
    }
    if (/[\0\r\n]/.test(backupPath)) {
      throw new Error('Invalid backupPath: contains unsafe control characters.');
    }
    const resolvedBackupPath = path.resolve(backupPath.trim());
    if (!fs.existsSync(resolvedBackupPath)) {
      throw new Error(`Backup file does not exist at: ${resolvedBackupPath}`);
    }
    if (!fs.statSync(resolvedBackupPath).isFile()) {
      throw new Error(`Backup path is not a regular file: ${resolvedBackupPath}`);
    }

    if (targetPath !== undefined) {
      if (typeof targetPath !== 'string' || targetPath.trim() === '') {
        throw new Error('Invalid targetPath: must be a non-empty string.');
      }
      if (/[\0\r\n]/.test(targetPath)) {
        throw new Error('Invalid targetPath: contains unsafe control characters.');
      }
      const resolvedDest = path.resolve(targetPath.trim());
      if (fs.existsSync(resolvedDest)) {
        throw new Error(`Refusing to overwrite existing file at restore target: ${resolvedDest}`);
      }
      if (this.dataFile && path.resolve(this.dataFile) === resolvedDest) {
        throw new Error(`Refusing restore: destination path targets active store file: ${resolvedDest}`);
      }
      if (path.basename(resolvedDest) === 'videorisk.db') {
        throw new Error(`Refusing restore: destination path targets production database filename: ${resolvedDest}`);
      }
    }

    const raw = fs.readFileSync(resolvedBackupPath, 'utf-8');
    const data = JSON.parse(raw);
    if (
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      !data.users ||
      typeof data.users !== 'object' ||
      !data.scans ||
      typeof data.scans !== 'object'
    ) {
      throw new Error('Invalid memory store backup schema: missing required users or scans object.');
    }

    if (targetPath) {
      const resolvedDest = path.resolve(targetPath.trim());
      const destDir = path.dirname(resolvedDest);
      if (!fs.existsSync(destDir)) {
        fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
      }
      fs.writeFileSync(resolvedDest, raw, { encoding: 'utf-8', mode: 0o600 });
    }

    const evidenceCount = Object.values(data.evidence || {}).reduce<number>(
      (sum, arr) => sum + (Array.isArray(arr) ? arr.length : 0),
      0
    );

    return {
      restored: true,
      recordCounts: {
        users: Object.keys(data.users || {}).length,
        scans: Object.keys(data.scans || {}).length,
        reports: Object.keys(data.reports || {}).length,
        subscriptions: Object.keys(data.subscriptions || {}).length,
        webhookEvents: Object.keys(data.webhookEvents || {}).length,
        creditTransactions: Array.isArray(data.creditTransactions) ? data.creditTransactions.length : 0,
        analyticsEvents: Array.isArray(data.analyticsEvents) ? data.analyticsEvents.length : 0,
        evidence: evidenceCount,
        fingerprints: Object.keys(data.fingerprints || {}).length,
        detectionHistory: Array.isArray(data.detectionHistory) ? data.detectionHistory.length : 0,
        policyVersions: Object.keys(data.policyVersions || {}).length,
        outcomeFeedback: Array.isArray(data.outcomeFeedback) ? data.outcomeFeedback.length : 0,
        channelProfiles: Object.keys(data.channelProfiles || {}).length,
        channelIntelligence: Object.keys(data.channelIntelligence || {}).length,
        billingAuditArchive: Array.isArray(data.billingAuditArchive) ? data.billingAuditArchive.length : 0,
      }
    };
  }

  public analytics: IAnalyticsRepository = {
    recordEvent: async (input: AnalyticsEventInput) => {
      if (input.idempotencyKey) {
        const dup = this.state.analyticsEvents.find(e => e.idempotencyKey === input.idempotencyKey);
        if (dup) {
          return { recorded: false, deduplicated: true, event: null };
        }
      }
      if (this.state.analyticsEvents.some(e => e.id === input.id)) {
        return { recorded: false, deduplicated: true, event: null };
      }

      const record: AnalyticsEventRecord = {
        id: input.id,
        eventName: input.eventName,
        userId: input.userId || null,
        anonymousId: input.anonymousId || null,
        eventVersion: input.eventVersion,
        occurredAt: input.occurredAt,
        properties: sanitizeAnalyticsProperties(input.properties, input.eventName),
        idempotencyKey: input.idempotencyKey || null,
        createdAt: new Date().toISOString(),
      };
      this.state.analyticsEvents.push(record);
      this.save();
      return { recorded: true, deduplicated: false, event: record };
    },

    queryEvents: async (options: AnalyticsQueryOptions = {}): Promise<AnalyticsEventsPage> => {
      const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 50)));
      const offset = Math.max(0, Math.trunc(options.offset ?? 0));
      const order = options.order === 'asc' ? 'asc' : 'desc';

      const indexed = this.state.analyticsEvents
        .map((event, index) => ({ event, index }))
        .filter(({ event: e }) => {
          if (options.eventName && e.eventName !== options.eventName) return false;
          if (options.userId && e.userId !== options.userId) return false;
          if (options.anonymousId && e.anonymousId !== options.anonymousId) return false;
          if (options.startDate && e.occurredAt < options.startDate) return false;
          if (options.endDate && e.occurredAt > options.endDate) return false;
          return true;
        });

      indexed.sort((a, b) => {
        const cmp =
          a.event.occurredAt.localeCompare(b.event.occurredAt) ||
          a.event.createdAt.localeCompare(b.event.createdAt) ||
          (a.index - b.index) ||
          a.event.id.localeCompare(b.event.id);
        return order === 'asc' ? cmp : -cmp;
      });

      const page = indexed.slice(offset, offset + limit).map(({ event: e }) => ({
        ...e,
        properties: sanitizeAnalyticsProperties(e.properties, e.eventName),
      }));

      return {
        events: page,
        total: indexed.length,
        limit,
        offset,
        hasMore: offset + page.length < indexed.length,
      };
    },

    getFunnelSummary: async (options: { startDate?: string; endDate?: string } = {}): Promise<AnalyticsFunnelSummary> => {
      const filtered = this.state.analyticsEvents.filter(e => {
        if (options.startDate && e.occurredAt < options.startDate) return false;
        if (options.endDate && e.occurredAt > options.endDate) return false;
        return true;
      });

      const stages = createEmptyFunnelStages();
      const stageUsers: Record<AnalyticsEventName, Set<string>> = {
        user_registered: new Set(),
        trial_activated: new Set(),
        purchase_completed: new Set(),
        analysis_started: new Set(),
        analysis_completed: new Set(),
        analysis_failed: new Set(),
      };

      const dailyMap = new Map<string, { entry: AnalyticsFunnelDailyEntry; users: Record<AnalyticsEventName, Set<string>> }>();

      for (const e of filtered) {
        if (!isValidAnalyticsEventName(e.eventName)) continue;
        stages[e.eventName].eventCount += 1;
        if (e.userId) {
          stageUsers[e.eventName].add(e.userId);
        }

        const day = e.occurredAt.slice(0, 10);
        let bucket = dailyMap.get(day);
        if (!bucket) {
          bucket = {
            entry: createEmptyDailyEntry(day),
            users: {
              user_registered: new Set(),
              trial_activated: new Set(),
              purchase_completed: new Set(),
              analysis_started: new Set(),
              analysis_completed: new Set(),
              analysis_failed: new Set(),
            },
          };
          dailyMap.set(day, bucket);
        }
        bucket.entry[e.eventName].eventCount += 1;
        if (e.userId) {
          bucket.users[e.eventName].add(e.userId);
        }
      }

      for (const name of ANALYTICS_EVENT_NAMES) {
        stages[name].uniqueUsers = stageUsers[name].size;
      }

      const daily = Array.from(dailyMap.values())
        .sort((a, b) => a.entry.date.localeCompare(b.entry.date))
        .map(bucket => {
          for (const name of ANALYTICS_EVENT_NAMES) {
            bucket.entry[name].uniqueUsers = bucket.users[name].size;
          }
          return bucket.entry;
        });

      return {
        stages,
        conversionRates: buildFunnelConversionRates(stages),
        daily,
        metadata: {
          dataSource: 'analytics_events',
          historicalReconstruction: false,
          startDate: options.startDate || null,
          endDate: options.endDate || null,
          generatedAt: new Date().toISOString(),
        },
      };
    },
  };
}

export { SqliteStorageRepository, migrateJsonToSqlite, resolveSqliteDatabasePath } from './sqliteStorage';
import { SqliteStorageRepository, migrateJsonToSqlite } from './sqliteStorage';

export function resolveLegacyStorePath(
  customDataFile?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const cleanCustom = typeof customDataFile === 'string' ? customDataFile.trim() : '';
  if (cleanCustom) {
    return path.resolve(cleanCustom);
  }
  const cleanStorePath = typeof env.STORE_PATH === 'string' ? env.STORE_PATH.trim() : '';
  if (cleanStorePath) {
    return path.resolve(cleanStorePath);
  }
  const cleanDataDir = typeof env.DATA_DIR === 'string' ? env.DATA_DIR.trim() : '';
  if (cleanDataDir) {
    return path.resolve(cleanDataDir, 'store.json');
  }
  return path.resolve(process.cwd(), 'data', 'store.json');
}

export function createStorage(customPath?: string, env: NodeJS.ProcessEnv = process.env): IStorageRepository {
  if (env.STORAGE_ENGINE?.trim().toLowerCase() === 'memory') {
    return new InMemoryStorageRepository(customPath, env);
  }
  return new SqliteStorageRepository(customPath, env);
}

// Default system-of-record storage instance:
// Uses durable SQLite in production, preserving DATABASE_PATH > DATA_DIR > default precedence,
// with seamless migration from legacy store.json if present.
export function initializeDefaultStorage(env: NodeJS.ProcessEnv = process.env): IStorageRepository {
  if (env.STORAGE_ENGINE?.trim().toLowerCase() === 'memory') {
    return new InMemoryStorageRepository(undefined, env);
  }

  const sqliteRepo = new SqliteStorageRepository(undefined, env);

  // Auto-migrate legacy JSON storage if present and SQLite has 0 users
  const legacyJsonPath = resolveLegacyStorePath(undefined, env);
  if (fs.existsSync(legacyJsonPath)) {
    try {
      const userCount = (sqliteRepo.db.prepare('SELECT COUNT(*) as c FROM users').get() as any).c;
      if (userCount <= 3) { // only seed accounts or empty
        const migrationResult = migrateJsonToSqlite(legacyJsonPath, sqliteRepo);
        if (migrationResult.migratedUsers > 0 || migrationResult.migratedScans > 0) {
          console.log(`[Storage] Safely migrated legacy JSON store to SQLite: ${migrationResult.migratedUsers} users, ${migrationResult.migratedScans} scans, backup created at ${migrationResult.backupPath}`);
        }
      }
    } catch (migErr) {
      console.warn('[Storage] Legacy migration check skipped:', migErr);
    }
  }

  return sqliteRepo;
}

export const storage = initializeDefaultStorage();
