import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'fs';
import path from 'path';
import os from 'os';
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
import {
  IStorageRepository,
  IUserRepository,
  IScanRepository,
  IEvidenceRepository,
  IFingerprintRepository,
  IDetectionHistoryRepository,
  IPolicyVersionRepository,
  IOutcomeFeedbackRepository,
  IUsageRepository,
  IUploadRepository,
  IBillingRepository,
  IChannelProfileRepository,
  IChannelIntelligenceRepository,
  IPasswordResetRepository,
  IJobQueueRepository,
  IRateLimitRepository,
  IAnalyticsRepository,
  AccountDeletionResult,
  BillingAuditArchiveRecord,
  AnalyticsEventInput,
  RateLimitStatus,
  RateLimitSpec,
  MultiRateLimitStatus,
  LeaseFencingToken,
  UploadRecord
} from './index';
import {
  ANALYTICS_EVENT_NAMES,
  buildFunnelConversionRates,
  createEmptyDailyEntry,
  createEmptyFunnelStages,
  isValidAnalyticsEventName,
  sanitizeAnalyticsProperties
} from '../services/analyticsSanitizer';
import {
  validateTestDatabaseTarget,
  isTargetingProduction,
  canonicalizeDatabaseTarget,
} from './testIsolation';
import { isProductionEnvironment } from '../config/environment';
import { isVerifiedOwnerUser } from '../services/ownerAuth';
import {
  EVIDENCE_INTEGRITY_HASH_VERSION,
  buildCanonicalEvidenceMetadataJson,
  computeEvidenceIntegritySha256,
  computeEvidenceIntegritySha256V1,
  computeEvidenceIntegritySha256V2,
  deriveEvidenceStage,
  evaluateEvidenceIntegrity,
  resolvePolicyStatus,
  stableSerialize,
  verifyFingerprintPayloadIntegrity,
} from '../services/intelligenceRepositoryService';
import {
  POLICY_SCHEMA_VERSION,
  PolicyVersionImmutabilityError,
  PolicyVersionValidationError,
  buildBaselinePolicyVersionRecord,
  buildCanonicalBaselinePolicyManifest,
  computePolicySnapshotChecksum,
  serializeCanonicalPolicyManifest,
  validatePolicyManifestStructure,
  validatePolicyVersionId,
  verifyPolicyVersionIntegrity,
} from '../intelligence/policyRegistry';

export interface MigrationRecord {
  version: number;
  name: string;
  appliedAt: string;
}

export function resolveSqliteDatabasePath(
  customPath?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const cleanCustom = typeof customPath === 'string' ? customPath.trim() : '';
  if (cleanCustom) {
    return path.resolve(cleanCustom);
  }
  const cleanDatabasePath = typeof env.DATABASE_PATH === 'string' ? env.DATABASE_PATH.trim() : '';
  if (cleanDatabasePath) {
    return path.resolve(cleanDatabasePath);
  }
  const cleanDataDir = typeof env.DATA_DIR === 'string' ? env.DATA_DIR.trim() : '';
  if (cleanDataDir) {
    return path.resolve(cleanDataDir, 'videorisk.db');
  }
  return path.resolve(process.cwd(), 'data', 'videorisk.db');
}

export class SqliteStorageRepository implements IStorageRepository {
  public db: DatabaseSync;
  public dbPath: string;
  private env: NodeJS.ProcessEnv;
  private txQueue: Promise<void> = Promise.resolve();
  private closePromise: Promise<void> | null = null;
  private isClosing = false;
  private isClosed = false;
  private activeTopLevelTxCount = 0;
  private static asyncLocalStorage = new AsyncLocalStorage<{ depth: number }>();

  constructor(customPath?: string, env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
    this.dbPath = resolveSqliteDatabasePath(customPath, env);

    // Pre-open validation: Ensure no SQLite connection opens or writes to a production database during test runs
    if (env.VIDEORISK_TEST_RUN === 'true' || env.TEST_DATABASE_PATH || env.NODE_ENV === 'test' || process.env.VIDEORISK_TEST_RUN === 'true' || process.env.TEST_DATABASE_PATH || process.env.NODE_ENV === 'test') {
      validateTestDatabaseTarget(this.dbPath, env);
    }

    const dir = path.dirname(this.dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    this.db = new DatabaseSync(this.dbPath);
    this.initPragmas();
    this.runMigrations();
    this.seedBaselinePolicyVersionIfNeeded();
    this.seedDefaultUsersIfNeeded();
  }

  private initPragmas() {
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  public async runTransaction<T>(operation: (context: any) => T | Promise<T>): Promise<T> {
    const parentTx = SqliteStorageRepository.asyncLocalStorage.getStore();
    if (!parentTx) {
      if (this.isClosed || this.isClosing) {
        throw new Error(
          `Cannot start SQLite transaction on ${this.dbPath}: storage is ${this.isClosed ? 'closed' : 'closing'}`
        );
      }
    } else if (this.isClosed) {
      throw new Error(`Cannot execute nested SQLite transaction on ${this.dbPath}: storage is closed`);
    }

    const mutatedUsers = new Map<string, any>();
    const usersProxy = new Proxy({}, {
      get: (_target, prop: string) => {
        if (typeof prop !== 'string') return undefined;
        if (mutatedUsers.has(prop)) return mutatedUsers.get(prop);
        const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(prop) as any;
        if (!row) return undefined;
        const u = this.mapUser(row);
        mutatedUsers.set(prop, u);
        return u;
      },
      set: (_target, prop: string, value: any) => {
        mutatedUsers.set(prop, value);
        return true;
      },
      ownKeys: () => {
        const rows = this.db.prepare('SELECT id FROM users').all() as any[];
        return rows.map(r => r.id);
      },
      getOwnPropertyDescriptor: (_target, prop: string) => {
        return {
          enumerable: true,
          configurable: true,
        };
      }
    });

    const webhookProxy = new Proxy({}, {
      get: (_target, prop: string) => {
        if (typeof prop !== 'string') return undefined;
        const row = this.db.prepare('SELECT payload_json FROM webhook_events WHERE event_id = ?').get(prop) as any;
        if (!row) return undefined;
        try { return JSON.parse(row.payload_json); } catch { return { eventId: prop }; }
      },
      set: (_target, prop: string, val: any) => {
        this.db.prepare(`
          INSERT INTO webhook_events (event_id, provider, event_type, payload_json, processed_at, user_id, credits_granted, plan_granted)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(event_id) DO UPDATE SET payload_json = excluded.payload_json
        `).run(
          prop,
          val.provider || 'stripe',
          val.eventType || 'unknown',
          JSON.stringify(val),
          val.processedAt || new Date().toISOString(),
          val.userId || null,
          val.creditsGranted || null,
          val.planGranted || null
        );
        return true;
      }
    });

    const subscriptionsProxy = new Proxy({}, {
      get: (_target, prop: string) => {
        if (typeof prop !== 'string') return undefined;
        const row = this.db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(prop) as any;
        if (!row) return undefined;
        return {
          id: row.id,
          userId: row.user_id,
          planId: row.plan_id,
          status: row.status,
          currentPeriodEnd: row.current_period_end || undefined,
          lastEventCreated: row.last_event_created !== null && row.last_event_created !== undefined ? Number(row.last_event_created) : undefined,
          cancelAtPeriodEnd: row.cancel_at_period_end === 1,
          createdAt: row.created_at,
          updatedAt: row.updated_at
        };
      },
      set: (_target, prop: string, sub: any) => {
        this.db.prepare(`
          INSERT INTO subscriptions (id, user_id, plan_id, status, current_period_end, last_event_created, cancel_at_period_end, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET 
            plan_id = excluded.plan_id,
            status = excluded.status,
            current_period_end = excluded.current_period_end,
            last_event_created = CASE
              WHEN excluded.last_event_created IS NULL THEN subscriptions.last_event_created
              WHEN subscriptions.last_event_created IS NULL THEN excluded.last_event_created
              ELSE MAX(subscriptions.last_event_created, excluded.last_event_created)
            END,
            cancel_at_period_end = excluded.cancel_at_period_end,
            updated_at = excluded.updated_at
        `).run(
          prop,
          sub.userId,
          sub.planId,
          sub.status,
          sub.currentPeriodEnd || null,
          typeof sub.lastEventCreated === 'number' && Number.isFinite(sub.lastEventCreated) ? Math.floor(sub.lastEventCreated) : null,
          sub.cancelAtPeriodEnd ? 1 : 0,
          sub.createdAt || new Date().toISOString(),
          sub.updatedAt || new Date().toISOString()
        );
        return true;
      }
    });

    const stripePaymentsProxy = new Proxy({}, {
      get: (_target, prop: string) => {
        if (typeof prop !== 'string') return undefined;
        const row = this.db.prepare('SELECT * FROM stripe_payments WHERE id = ?').get(prop) as any;
        if (!row) return undefined;
        return {
          id: row.id,
          userId: row.user_id,
          sessionId: row.session_id || undefined,
          paymentIntentId: row.payment_intent_id || undefined,
          chargeId: row.charge_id || undefined,
          invoiceId: row.invoice_id || undefined,
          subscriptionId: row.subscription_id || undefined,
          customerId: row.customer_id || undefined,
          planId: row.plan_id || undefined,
          creditsGranted: Number(row.credits_granted || 0),
          amountTotal: row.amount_total !== null && row.amount_total !== undefined ? Number(row.amount_total) : undefined,
          currency: row.currency || undefined,
          status: row.status,
          createdAt: row.created_at,
          updatedAt: row.updated_at
        } as StripePaymentRecord;
      },
      set: (_target, prop: string, val: StripePaymentRecord) => {
        this.db.prepare(`
          INSERT INTO stripe_payments (
            id, user_id, session_id, payment_intent_id, charge_id, invoice_id, subscription_id,
            customer_id, plan_id, credits_granted, amount_total, currency, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            payment_intent_id = COALESCE(excluded.payment_intent_id, stripe_payments.payment_intent_id),
            charge_id = COALESCE(excluded.charge_id, stripe_payments.charge_id),
            invoice_id = COALESCE(excluded.invoice_id, stripe_payments.invoice_id),
            subscription_id = COALESCE(excluded.subscription_id, stripe_payments.subscription_id),
            customer_id = COALESCE(excluded.customer_id, stripe_payments.customer_id),
            plan_id = COALESCE(excluded.plan_id, stripe_payments.plan_id),
            credits_granted = MAX(stripe_payments.credits_granted, excluded.credits_granted),
            amount_total = COALESCE(excluded.amount_total, stripe_payments.amount_total),
            currency = COALESCE(excluded.currency, stripe_payments.currency),
            status = excluded.status,
            updated_at = excluded.updated_at
        `).run(
          prop,
          val.userId,
          val.sessionId || null,
          val.paymentIntentId || null,
          val.chargeId || null,
          val.invoiceId || null,
          val.subscriptionId || null,
          val.customerId || null,
          val.planId || null,
          val.creditsGranted || 0,
          val.amountTotal ?? null,
          val.currency || null,
          val.status || 'paid',
          val.createdAt || new Date().toISOString(),
          val.updatedAt || new Date().toISOString()
        );
        return true;
      },
      ownKeys: () => {
        const rows = this.db.prepare('SELECT id FROM stripe_payments').all() as any[];
        return rows.map(r => r.id);
      },
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true })
    });

    const stripeRefundsProxy = new Proxy({}, {
      get: (_target, prop: string) => {
        if (typeof prop !== 'string') return undefined;
        const row = this.db.prepare('SELECT * FROM stripe_refunds WHERE refund_id = ?').get(prop) as any;
        if (!row) return undefined;
        return {
          refundId: row.refund_id,
          paymentId: row.payment_id || undefined,
          userId: row.user_id || undefined,
          chargeId: row.charge_id || undefined,
          paymentIntentId: row.payment_intent_id || undefined,
          invoiceId: row.invoice_id || undefined,
          subscriptionId: row.subscription_id || undefined,
          planId: row.plan_id || undefined,
          amountRefunded: Number(row.amount_refunded || 0),
          totalAmount: row.total_amount !== null && row.total_amount !== undefined ? Number(row.total_amount) : undefined,
          isFullRefund: Boolean(row.is_full_refund),
          status: row.status,
          rawStatus: row.raw_status || undefined,
          reconciled: Boolean(row.reconciled),
          creditsAdjusted: Number(row.credits_adjusted || 0),
          failureReason: row.failure_reason || undefined,
          eventId: row.event_id,
          lastEventCreated: row.last_event_created !== null && row.last_event_created !== undefined ? Number(row.last_event_created) : undefined,
          createdAt: row.created_at,
          updatedAt: row.updated_at
        } as StripeRefundRecord;
      },
      set: (_target, prop: string, val: StripeRefundRecord) => {
        this.db.prepare(`
          INSERT INTO stripe_refunds (
            refund_id, payment_id, user_id, charge_id, payment_intent_id, invoice_id, subscription_id,
            plan_id, amount_refunded, total_amount, is_full_refund, status, raw_status, reconciled,
            credits_adjusted, failure_reason, event_id, last_event_created, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(refund_id) DO UPDATE SET
            payment_id = COALESCE(excluded.payment_id, stripe_refunds.payment_id),
            user_id = COALESCE(excluded.user_id, stripe_refunds.user_id),
            charge_id = COALESCE(excluded.charge_id, stripe_refunds.charge_id),
            payment_intent_id = COALESCE(excluded.payment_intent_id, stripe_refunds.payment_intent_id),
            invoice_id = COALESCE(excluded.invoice_id, stripe_refunds.invoice_id),
            subscription_id = COALESCE(excluded.subscription_id, stripe_refunds.subscription_id),
            plan_id = COALESCE(excluded.plan_id, stripe_refunds.plan_id),
            amount_refunded = excluded.amount_refunded,
            total_amount = COALESCE(excluded.total_amount, stripe_refunds.total_amount),
            is_full_refund = excluded.is_full_refund,
            status = excluded.status,
            raw_status = COALESCE(excluded.raw_status, stripe_refunds.raw_status),
            reconciled = excluded.reconciled,
            credits_adjusted = excluded.credits_adjusted,
            failure_reason = COALESCE(excluded.failure_reason, stripe_refunds.failure_reason),
            event_id = excluded.event_id,
            last_event_created = CASE
              WHEN excluded.last_event_created IS NULL THEN stripe_refunds.last_event_created
              WHEN stripe_refunds.last_event_created IS NULL THEN excluded.last_event_created
              ELSE MAX(stripe_refunds.last_event_created, excluded.last_event_created)
            END,
            updated_at = excluded.updated_at
        `).run(
          prop,
          val.paymentId || null,
          val.userId || null,
          val.chargeId || null,
          val.paymentIntentId || null,
          val.invoiceId || null,
          val.subscriptionId || null,
          val.planId || null,
          val.amountRefunded || 0,
          val.totalAmount ?? null,
          val.isFullRefund ? 1 : 0,
          val.status,
          val.rawStatus || null,
          val.reconciled ? 1 : 0,
          val.creditsAdjusted || 0,
          val.failureReason || null,
          val.eventId,
          val.lastEventCreated !== undefined && Number.isFinite(val.lastEventCreated) ? Math.trunc(val.lastEventCreated) : null,
          val.createdAt || new Date().toISOString(),
          val.updatedAt || new Date().toISOString()
        );
        return true;
      },
      ownKeys: () => {
        const rows = this.db.prepare('SELECT refund_id FROM stripe_refunds').all() as any[];
        return rows.map(r => r.refund_id);
      },
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true })
    });

    const txContext: any = this.db;
    txContext.users = usersProxy;
    txContext.webhookEvents = webhookProxy;
    txContext.subscriptions = subscriptionsProxy;
    txContext.stripePayments = stripePaymentsProxy;
    txContext.stripeRefunds = stripeRefundsProxy;

    const flushMutations = () => {
      for (const [userId, user] of mutatedUsers.entries()) {
        this.db.prepare(`
          UPDATE users 
          SET email = ?,
              plan = ?,
              credits_remaining = ?,
              credits_used_total = ?,
              total_scans_count = ?,
              password_hash = ?,
              salt = ?,
              free_trial_claimed = ?,
              stripe_customer_id = ?,
              subscription_id = ?,
              subscription_status = ?,
              updated_at = ?
          WHERE id = ?
        `).run(
          user.email,
          user.plan,
          user.creditsRemaining,
          user.creditsUsedTotal,
          user.totalScansCount,
          user.passwordHash || null,
          user.salt || null,
          user.freeTrialClaimed ? 1 : 0,
          user.stripeCustomerId || null,
          user.subscriptionId || null,
          user.subscriptionStatus || null,
          new Date().toISOString(),
          userId
        );
      }
    };

    if (!parentTx) {
      // Top-level transaction: serialize top-level transactions on this single SQLite connection
      let releaseLock!: () => void;
      const nextLock = new Promise<void>(r => { releaseLock = r; });
      const currentQueue = this.txQueue;
      this.txQueue = currentQueue.then(() => nextLock);
      this.activeTopLevelTxCount++;

      try {
        await currentQueue;
        if (this.isClosed) {
          throw new Error(`Cannot begin SQLite transaction on ${this.dbPath}: storage is already closed`);
        }

        return await SqliteStorageRepository.asyncLocalStorage.run({ depth: 1 }, async () => {
          this.db.exec('BEGIN IMMEDIATE;');
          try {
            const result = await operation(txContext);
            flushMutations();
            this.db.exec('COMMIT;');
            return result;
          } catch (err) {
            this.db.exec('ROLLBACK;');
            throw err;
          }
        });
      } finally {
        this.activeTopLevelTxCount--;
        releaseLock();
      }
    } else {
      // Nested transaction within the same async context: use SQLite savepoint
      const savepointName = `sp_${parentTx.depth}`;
      parentTx.depth++;
      this.db.exec(`SAVEPOINT ${savepointName};`);
      try {
        const result = await operation(txContext);
        flushMutations();
        this.db.exec(`RELEASE ${savepointName};`);
        parentTx.depth--;
        return result;
      } catch (err) {
        this.db.exec(`ROLLBACK TO ${savepointName}; RELEASE ${savepointName};`);
        parentTx.depth--;
        throw err;
      }
    }
  }

  private runMigrations() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);

    const applied = this.db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>;
    const appliedVersions = new Set(applied.map(m => m.version));

    // Migration 1: Full production relational schema
    if (!appliedVersions.has(1)) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            email TEXT UNIQUE NOT NULL,
            plan TEXT NOT NULL DEFAULT 'free',
            credits_remaining INTEGER NOT NULL DEFAULT 10,
            credits_used_total INTEGER NOT NULL DEFAULT 0,
            total_scans_count INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            password_hash TEXT,
            salt TEXT,
            free_trial_claimed INTEGER NOT NULL DEFAULT 0,
            stripe_customer_id TEXT,
            subscription_id TEXT,
            subscription_status TEXT,
            updated_at TEXT
          );

          CREATE TABLE IF NOT EXISTS sessions (
            token TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS password_resets (
            token_hash TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires_at TEXT NOT NULL,
            used_at TEXT,
            created_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS rate_limits (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            key TEXT NOT NULL,
            action TEXT NOT NULL,
            timestamp INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_rate_limits ON rate_limits(key, action, timestamp);

          CREATE TABLE IF NOT EXISTS uploads (
            file_id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            filename TEXT NOT NULL,
            file_path TEXT NOT NULL,
            file_size INTEGER NOT NULL,
            type TEXT NOT NULL,
            created_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS channel_profiles (
            user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            data_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS scans (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            video_title TEXT NOT NULL,
            video_description TEXT,
            video_tags_json TEXT,
            video_filename TEXT NOT NULL,
            video_path TEXT NOT NULL,
            thumbnail_path TEXT,
            thumbnail_filename TEXT,
            thumbnail_metadata_json TEXT,
            proxy_path TEXT,
            scan_mode TEXT NOT NULL,
            status TEXT NOT NULL,
            current_stage TEXT NOT NULL,
            completed_stages_json TEXT NOT NULL,
            credits_used INTEGER NOT NULL DEFAULT 0,
            credits_deducted INTEGER NOT NULL DEFAULT 0,
            credits_refunded INTEGER NOT NULL DEFAULT 0,
            credits_refunded_amount INTEGER NOT NULL DEFAULT 0,
            metadata_json TEXT,
            benchmark_metrics_json TEXT,
            error TEXT,
            parent_scan_id TEXT,
            is_rescan INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            completed_at TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_scans_user ON scans(user_id);

          CREATE TABLE IF NOT EXISTS job_queue (
            id TEXT PRIMARY KEY,
            scan_id TEXT UNIQUE NOT NULL REFERENCES scans(id) ON DELETE CASCADE,
            status TEXT NOT NULL DEFAULT 'QUEUED',
            attempts INTEGER NOT NULL DEFAULT 0,
            max_attempts INTEGER NOT NULL DEFAULT 3,
            run_at TEXT NOT NULL,
            locked_at TEXT,
            locked_by TEXT,
            lease_token TEXT,
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_job_queue_status ON job_queue(status, run_at);

          CREATE TABLE IF NOT EXISTS reports (
            scan_id TEXT PRIMARY KEY REFERENCES scans(id) ON DELETE CASCADE,
            data_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS evidence (
            id TEXT PRIMARY KEY,
            scan_id TEXT NOT NULL REFERENCES scans(id) ON DELETE CASCADE,
            data_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_evidence_scan ON evidence(scan_id);

          CREATE TABLE IF NOT EXISTS comparisons (
            revised_scan_id TEXT PRIMARY KEY REFERENCES scans(id) ON DELETE CASCADE,
            original_scan_id TEXT NOT NULL,
            data_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS usage_ledger (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            scan_id TEXT NOT NULL,
            duration_minutes REAL NOT NULL,
            credits_deducted INTEGER NOT NULL,
            mode TEXT NOT NULL,
            timestamp TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_usage_user ON usage_ledger(user_id);

          CREATE TABLE IF NOT EXISTS webhook_events (
            event_id TEXT PRIMARY KEY,
            provider TEXT NOT NULL,
            event_type TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            processed_at TEXT NOT NULL,
            user_id TEXT,
            credits_granted INTEGER,
            plan_granted TEXT
          );

          CREATE TABLE IF NOT EXISTS subscriptions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            plan_id TEXT NOT NULL,
            status TEXT NOT NULL,
            current_period_end TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(user_id);

          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (1, '001_initial_relational_schema', datetime('now'));
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new Error(`Failed to apply migration 1: ${err}`);
      }
    }

    // Migration 2: Lease fencing token for durable job queue
    if (!appliedVersions.has(2)) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        const columns = this.db.prepare("PRAGMA table_info(job_queue)").all() as Array<{ name: string }>;
        const hasLeaseToken = columns.some(c => c.name === 'lease_token');
        if (!hasLeaseToken) {
          this.db.exec('ALTER TABLE job_queue ADD COLUMN lease_token TEXT;');
        }
        this.db.exec(`
          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (2, '002_job_queue_lease_fencing', datetime('now'));
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new Error(`Failed to apply migration 2: ${err}`);
      }
    }

    // Migration 3: Lease expiration boundary & durable usage ledger idempotency
    if (!appliedVersions.has(3)) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        const jqCols = this.db.prepare("PRAGMA table_info(job_queue)").all() as Array<{ name: string }>;
        if (!jqCols.some(c => c.name === 'lease_expires_at')) {
          this.db.exec('ALTER TABLE job_queue ADD COLUMN lease_expires_at TEXT;');
        }
        if (!jqCols.some(c => c.name === 'lease_duration_ms')) {
          this.db.exec('ALTER TABLE job_queue ADD COLUMN lease_duration_ms INTEGER DEFAULT 60000;');
        }
        this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_ledger_scan_id ON usage_ledger(scan_id);');
        this.db.exec(`
          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (3, '003_lease_expiry_and_usage_idempotency', datetime('now'));
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new Error(`Failed to apply migration 3: ${err}`);
      }
    }

    // Migration 4: Append-only credit transactions audit ledger
    if (!appliedVersions.has(4)) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS credit_transactions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            delta INTEGER NOT NULL,
            balance_after INTEGER NOT NULL,
            type TEXT NOT NULL,
            reference_id TEXT,
            metadata_json TEXT,
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_credit_transactions_user ON credit_transactions(user_id, created_at);
          CREATE INDEX IF NOT EXISTS idx_credit_transactions_ref ON credit_transactions(reference_id);
        `);
        this.db.exec(`
          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (4, '004_credit_transactions_append_only_ledger', datetime('now'));
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new Error(`Failed to apply migration 4: ${err}`);
      }
    }

    // Migration 5: Persistent Channel Intelligence & Cross-Video Patterns
    if (!appliedVersions.has(5)) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS channel_intelligence (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            scope_id TEXT NOT NULL,
            version INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL,
            sample_size INTEGER NOT NULL DEFAULT 0,
            source_scan_ids_json TEXT NOT NULL,
            source_video_identities_json TEXT NOT NULL,
            patterns_json TEXT NOT NULL,
            comparisons_json TEXT NOT NULL,
            temporal_analysis_json TEXT,
            coverage_json TEXT NOT NULL,
            coverage_details_json TEXT NOT NULL,
            disclaimer TEXT NOT NULL,
            mandatory_coverage_statement TEXT NOT NULL,
            limitations TEXT,
            error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_channel_intelligence_user ON channel_intelligence(user_id);
          CREATE INDEX IF NOT EXISTS idx_channel_intelligence_scope ON channel_intelligence(scope_id);
          CREATE INDEX IF NOT EXISTS idx_scans_user_status ON scans(user_id, status);
        `);
        this.db.exec(`
          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (5, '005_channel_intelligence_persistence', datetime('now'));
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new Error(`Failed to apply migration 5: ${err}`);
      }
    }

    // Migration 6: Stripe Payment & Refund Correlation Tables
    if (!appliedVersions.has(6)) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS stripe_payments (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            session_id TEXT,
            payment_intent_id TEXT,
            charge_id TEXT,
            invoice_id TEXT,
            subscription_id TEXT,
            customer_id TEXT,
            plan_id TEXT,
            credits_granted INTEGER NOT NULL DEFAULT 0,
            amount_total INTEGER,
            currency TEXT,
            status TEXT NOT NULL DEFAULT 'paid',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_stripe_payments_pi ON stripe_payments(payment_intent_id);
          CREATE INDEX IF NOT EXISTS idx_stripe_payments_charge ON stripe_payments(charge_id);
          CREATE INDEX IF NOT EXISTS idx_stripe_payments_invoice ON stripe_payments(invoice_id);
          CREATE INDEX IF NOT EXISTS idx_stripe_payments_user ON stripe_payments(user_id);

          CREATE TABLE IF NOT EXISTS stripe_refunds (
            refund_id TEXT PRIMARY KEY,
            payment_id TEXT,
            user_id TEXT,
            charge_id TEXT,
            payment_intent_id TEXT,
            invoice_id TEXT,
            subscription_id TEXT,
            plan_id TEXT,
            amount_refunded INTEGER NOT NULL DEFAULT 0,
            total_amount INTEGER,
            is_full_refund INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL,
            credits_adjusted INTEGER NOT NULL DEFAULT 0,
            failure_reason TEXT,
            event_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_stripe_refunds_pi ON stripe_refunds(payment_intent_id);
          CREATE INDEX IF NOT EXISTS idx_stripe_refunds_charge ON stripe_refunds(charge_id);
          CREATE INDEX IF NOT EXISTS idx_stripe_refunds_user ON stripe_refunds(user_id);

          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (6, '006_stripe_payments_and_refunds', datetime('now'));
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new Error(`Failed to apply migration 6: ${err}`);
      }
    }

    // Migration 7: Refund reconciliation state and raw status audit columns
    if (!appliedVersions.has(7)) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        const refundCols = this.db.prepare('PRAGMA table_info(stripe_refunds)').all() as Array<{ name: string }>;
        if (!refundCols.some(c => c.name === 'raw_status')) {
          this.db.exec('ALTER TABLE stripe_refunds ADD COLUMN raw_status TEXT;');
        }
        if (!refundCols.some(c => c.name === 'reconciled')) {
          this.db.exec('ALTER TABLE stripe_refunds ADD COLUMN reconciled INTEGER NOT NULL DEFAULT 0;');
        }
        this.db.exec(`
          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (7, '007_stripe_refunds_reconciliation_metadata', datetime('now'));
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new Error(`Failed to apply migration 7: ${err}`);
      }
    }

    // Migration 8: Refund webhook event ordering timestamp column
    if (!appliedVersions.has(8)) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        const refundCols = this.db.prepare('PRAGMA table_info(stripe_refunds)').all() as Array<{ name: string }>;
        if (!refundCols.some(c => c.name === 'last_event_created')) {
          this.db.exec('ALTER TABLE stripe_refunds ADD COLUMN last_event_created INTEGER;');
        }
        this.db.exec(`
          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (8, '008_stripe_refunds_event_ordering', datetime('now'));
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new Error(`Failed to apply migration 8: ${err}`);
      }
    }

    // Migration 9: Subscription webhook event ordering & cancel_at_period_end columns
    if (!appliedVersions.has(9)) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        const subCols = this.db.prepare('PRAGMA table_info(subscriptions)').all() as Array<{ name: string }>;
        if (!subCols.some(c => c.name === 'last_event_created')) {
          this.db.exec('ALTER TABLE subscriptions ADD COLUMN last_event_created INTEGER;');
        }
        if (!subCols.some(c => c.name === 'cancel_at_period_end')) {
          this.db.exec('ALTER TABLE subscriptions ADD COLUMN cancel_at_period_end INTEGER NOT NULL DEFAULT 0;');
        }
        this.db.exec(`
          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (9, '009_subscriptions_event_ordering_and_cancel_state', datetime('now'));
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new Error(`Failed to apply migration 9: ${err}`);
      }
    }

    // Migration 10: Product Analytics Events Foundation
    if (!appliedVersions.has(10)) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS analytics_events (
            id TEXT PRIMARY KEY,
            event_name TEXT NOT NULL,
            user_id TEXT,
            anonymous_id TEXT,
            event_version INTEGER NOT NULL DEFAULT 1,
            occurred_at TEXT NOT NULL,
            properties TEXT NOT NULL DEFAULT '{}',
            idempotency_key TEXT,
            created_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_analytics_events_name_occurred ON analytics_events(event_name, occurred_at);
          CREATE INDEX IF NOT EXISTS idx_analytics_events_user_occurred ON analytics_events(user_id, occurred_at);
          CREATE INDEX IF NOT EXISTS idx_analytics_events_anon_occurred ON analytics_events(anonymous_id, occurred_at);
          CREATE UNIQUE INDEX IF NOT EXISTS idx_analytics_events_idempotency ON analytics_events(idempotency_key) WHERE idempotency_key IS NOT NULL;

          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (10, '010_analytics_events', datetime('now'));
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new Error(`Failed to apply migration 10: ${err}`);
      }
    }

    // Migration 11: Anonymized Billing Audit Archive for Permanent Account Deletion
    if (!appliedVersions.has(11)) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS billing_audit_archive (
            id TEXT PRIMARY KEY,
            anonymized_subject_id TEXT NOT NULL,
            record_type TEXT NOT NULL,
            source_record_id TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            archived_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_billing_audit_archive_subject ON billing_audit_archive(anonymized_subject_id);
          CREATE INDEX IF NOT EXISTS idx_billing_audit_archive_type ON billing_audit_archive(record_type);

          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (11, '011_billing_audit_archive', datetime('now'));
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new Error(`Failed to apply migration 11: ${err}`);
      }
    }

    // Migration 12: Indexed, tenant-scoped Video Fingerprint Repository
    if (!appliedVersions.has(12)) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS video_fingerprints (
            id TEXT PRIMARY KEY,
            scan_id TEXT NOT NULL REFERENCES scans(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            fingerprint_type TEXT NOT NULL,
            algorithm TEXT NOT NULL,
            algorithm_version TEXT NOT NULL,
            fingerprint_hash TEXT NOT NULL,
            signature_count INTEGER NOT NULL DEFAULT 0,
            payload_json TEXT,
            provenance TEXT NOT NULL,
            source_stage TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS idx_video_fingerprints_unique
            ON video_fingerprints(scan_id, fingerprint_type, algorithm, algorithm_version);
          CREATE INDEX IF NOT EXISTS idx_video_fingerprints_scan
            ON video_fingerprints(scan_id);
          CREATE INDEX IF NOT EXISTS idx_video_fingerprints_user_created
            ON video_fingerprints(user_id, created_at);
          CREATE INDEX IF NOT EXISTS idx_video_fingerprints_user_hash
            ON video_fingerprints(user_id, fingerprint_hash);
          CREATE INDEX IF NOT EXISTS idx_video_fingerprints_user_type_algo
            ON video_fingerprints(user_id, fingerprint_type, algorithm);

          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (12, '012_fingerprint_repository', datetime('now'));
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new Error(`Failed to apply migration 12: ${err}`);
      }
    }

    // Migration 13: Additive Evidence Repository structured metadata & tenant indexing
    if (!appliedVersions.has(13)) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        const evCols = this.db.prepare('PRAGMA table_info(evidence)').all() as Array<{ name: string }>;
        const existingCols = new Set(evCols.map(c => c.name));
        const additiveColumns: Array<[string, string]> = [
          ['user_id', 'TEXT'],
          ['domain', 'TEXT'],
          ['source', 'TEXT'],
          ['stage', 'TEXT'],
          ['evidence_status', 'TEXT'],
          ['confidence_level', 'TEXT'],
          ['timestamp_start', 'REAL'],
          ['timestamp_end', 'REAL'],
          ['provenance', 'TEXT'],
          ['integrity_sha256', 'TEXT'],
          ['metadata_json', 'TEXT'],
          ['created_at', 'TEXT'],
          ['updated_at', 'TEXT'],
        ];
        for (const [colName, colType] of additiveColumns) {
          if (!existingCols.has(colName)) {
            this.db.exec(`ALTER TABLE evidence ADD COLUMN ${colName} ${colType};`);
          }
        }

        this.db.exec(`
          CREATE INDEX IF NOT EXISTS idx_evidence_user_scan
            ON evidence(user_id, scan_id, created_at);
          CREATE INDEX IF NOT EXISTS idx_evidence_user_status
            ON evidence(user_id, evidence_status, created_at);
          CREATE INDEX IF NOT EXISTS idx_evidence_scan_status
            ON evidence(scan_id, evidence_status);
        `);

        // Non-destructive backfill of existing evidence rows preserving all data_json payloads
        const pkCol = existingCols.has('id') ? 'id' : (existingCols.has('item_id') ? 'item_id' : null);
        if (pkCol) {
          const legacyRows = this.db.prepare(`
            SELECT e.${pkCol} as row_id, e.scan_id, e.data_json, e.created_at, s.user_id as scan_user_id
            FROM evidence e
            LEFT JOIN scans s ON s.id = e.scan_id
            WHERE e.user_id IS NULL OR e.integrity_sha256 IS NULL
          `).all() as Array<{ row_id: string; scan_id: string; data_json: string; created_at: string | null; scan_user_id: string | null }>;

          if (legacyRows.length > 0) {
            const backfillStmt = this.db.prepare(`
              UPDATE evidence
              SET user_id = ?,
                  domain = ?,
                  source = ?,
                  stage = ?,
                  evidence_status = ?,
                  confidence_level = ?,
                  timestamp_start = ?,
                  timestamp_end = ?,
                  provenance = ?,
                  integrity_sha256 = ?,
                  created_at = COALESCE(created_at, ?),
                  updated_at = COALESCE(updated_at, ?)
              WHERE ${pkCol} = ?
            `);
            for (const row of legacyRows) {
              let parsed: EvidenceItem | null = null;
              try {
                parsed = JSON.parse(row.data_json) as EvidenceItem;
              } catch {
                parsed = null;
              }
              const itemForHash: EvidenceItem = parsed || {
                id: row.row_id,
                scanId: row.scan_id,
                domain: 'video_audio',
                timestampStart: 0,
                timestampEnd: 0,
                timestampLabel: '00:00',
                type: 'unknown',
                category: 'reused_content',
                severity: 'info',
                confidenceLevel: 'UNKNOWN',
                provenance: 'legacy',
                source: 'legacy',
                label: '',
                details: '',
              };
              const fallbackCreated = row.created_at || new Date().toISOString();
              backfillStmt.run(
                row.scan_user_id || null,
                parsed?.domain || null,
                parsed?.source || null,
                parsed ? deriveEvidenceStage(parsed) : 'Visual evidence',
                parsed?.evidenceStatus || 'OBSERVED',
                parsed?.confidenceLevel || 'UNKNOWN',
                typeof parsed?.timestampStart === 'number' ? parsed.timestampStart : null,
                typeof parsed?.timestampEnd === 'number' ? parsed.timestampEnd : null,
                parsed?.provenance || null,
                computeEvidenceIntegritySha256V1(itemForHash),
                fallbackCreated,
                fallbackCreated,
                row.row_id
              );
            }
          }
        }

        this.db.exec(`
          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (13, '013_evidence_repository_enrichment', datetime('now'));
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new Error(`Failed to apply migration 13: ${err}`);
      }
    }

    // Migration 14: Append-oriented, tenant-scoped Detection History repository
    if (!appliedVersions.has(14)) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS detection_history (
            id TEXT PRIMARY KEY,
            scan_id TEXT NOT NULL REFERENCES scans(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            parent_scan_id TEXT,
            comparison_scan_id TEXT,
            fingerprint_id TEXT REFERENCES video_fingerprints(id) ON DELETE SET NULL,
            evidence_id TEXT,
            evidence_ids_json TEXT,
            detection_type TEXT NOT NULL,
            detection_key TEXT NOT NULL,
            detector_name TEXT,
            detector_status TEXT,
            result_status TEXT NOT NULL CHECK (result_status IN ('New', 'Still Present', 'Resolved', 'NOT VERIFIED')),
            processing_version TEXT NOT NULL,
            verification_reason TEXT,
            idempotency_key TEXT NOT NULL,
            details_json TEXT,
            detected_at TEXT NOT NULL,
            created_at TEXT NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS idx_detection_history_idempotency
            ON detection_history(idempotency_key);
          CREATE INDEX IF NOT EXISTS idx_detection_history_user_detected
            ON detection_history(user_id, detected_at, created_at);
          CREATE INDEX IF NOT EXISTS idx_detection_history_scan_detected
            ON detection_history(scan_id, detected_at, created_at);
          CREATE INDEX IF NOT EXISTS idx_detection_history_user_key
            ON detection_history(user_id, detection_key, detected_at);
          CREATE INDEX IF NOT EXISTS idx_detection_history_fingerprint
            ON detection_history(fingerprint_id);

          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (14, '014_detection_history', datetime('now'));
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new Error(`Failed to apply migration 14: ${err}`);
      }
    }

    // Migration 15: Immutable Policy Version Registry & scan/history policy attribution
    if (!appliedVersions.has(15)) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS policy_versions (
            version_id TEXT PRIMARY KEY,
            schema_version TEXT NOT NULL,
            manifest_json TEXT NOT NULL,
            snapshot_checksum TEXT NOT NULL,
            is_active INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)),
            created_at TEXT NOT NULL,
            effective_at TEXT NOT NULL,
            notes TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_policy_versions_active
            ON policy_versions(is_active);
          CREATE UNIQUE INDEX IF NOT EXISTS idx_policy_versions_single_active
            ON policy_versions(is_active) WHERE is_active = 1;
          CREATE INDEX IF NOT EXISTS idx_policy_versions_checksum
            ON policy_versions(snapshot_checksum);
          CREATE INDEX IF NOT EXISTS idx_policy_versions_created
            ON policy_versions(created_at, version_id);

          CREATE TRIGGER IF NOT EXISTS trg_policy_versions_immutable_update
          BEFORE UPDATE ON policy_versions
          FOR EACH ROW
          WHEN
            NEW.version_id != OLD.version_id
            OR NEW.schema_version != OLD.schema_version
            OR NEW.manifest_json != OLD.manifest_json
            OR NEW.snapshot_checksum != OLD.snapshot_checksum
            OR NEW.created_at != OLD.created_at
            OR NEW.effective_at != OLD.effective_at
            OR NEW.notes IS NOT OLD.notes
          BEGIN
            SELECT RAISE(ABORT, 'policy_versions records are immutable; create a new version instead of mutating an existing record');
          END;

          CREATE TRIGGER IF NOT EXISTS trg_policy_versions_prevent_delete
          BEFORE DELETE ON policy_versions
          BEGIN
            SELECT RAISE(ABORT, 'policy_versions records are immutable and cannot be deleted');
          END;
        `);

        const scanCols = new Set<string>(
          (this.db.prepare('PRAGMA table_info(scans)').all() as Array<{ name: string }>).map(c => c.name)
        );
        if (!scanCols.has('policy_version')) {
          this.db.exec('ALTER TABLE scans ADD COLUMN policy_version TEXT;');
        }
        if (!scanCols.has('policy_snapshot_checksum')) {
          this.db.exec('ALTER TABLE scans ADD COLUMN policy_snapshot_checksum TEXT;');
        }
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS idx_scans_policy_version
            ON scans(policy_version);
        `);

        const historyCols = new Set<string>(
          (this.db.prepare('PRAGMA table_info(detection_history)').all() as Array<{ name: string }>).map(c => c.name)
        );
        if (!historyCols.has('policy_version')) {
          this.db.exec('ALTER TABLE detection_history ADD COLUMN policy_version TEXT;');
        }
        if (!historyCols.has('policy_snapshot_checksum')) {
          this.db.exec('ALTER TABLE detection_history ADD COLUMN policy_snapshot_checksum TEXT;');
        }
        this.db.exec(`
          CREATE INDEX IF NOT EXISTS idx_detection_history_policy_version
            ON detection_history(policy_version);
        `);

        this.db.exec(`
          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (15, '015_policy_versioning', datetime('now'));
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new Error(`Failed to apply migration 15: ${err}`);
      }
    }

    // Migration 16: Dedicated, tenant-scoped Outcome Feedback repository
    if (!appliedVersions.has(16)) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS outcome_feedback (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            scan_id TEXT NOT NULL REFERENCES scans(id) ON DELETE CASCADE,
            evidence_id TEXT,
            finding_id TEXT,
            category TEXT NOT NULL CHECK (category IN ('finding_accuracy', 'recommendation_usefulness', 'remediation_outcome')),
            outcome_value TEXT NOT NULL CHECK (outcome_value IN (
              'accurate', 'false_positive', 'unclear', 'needs_context',
              'helpful', 'partially_helpful', 'not_helpful',
              'resolved_on_recheck', 'still_flagged', 'not_published_yet', 'published_no_issue', 'published_limited_or_demonetized'
            )),
            comment TEXT,
            policy_version TEXT,
            policy_snapshot_checksum TEXT,
            idempotency_key TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
          CREATE UNIQUE INDEX IF NOT EXISTS idx_outcome_feedback_idempotency
            ON outcome_feedback(user_id, idempotency_key);
          CREATE INDEX IF NOT EXISTS idx_outcome_feedback_scan_created
            ON outcome_feedback(scan_id, created_at);
          CREATE INDEX IF NOT EXISTS idx_outcome_feedback_user_created
            ON outcome_feedback(user_id, created_at);
          CREATE INDEX IF NOT EXISTS idx_outcome_feedback_policy
            ON outcome_feedback(policy_version);

          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (16, '016_outcome_feedback', datetime('now'));
        `);
        this.db.exec('COMMIT;');
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw new Error(`Failed to apply migration 16: ${err}`);
      }
    }
  }

  private seedBaselinePolicyVersionIfNeeded() {
    const count = (this.db.prepare('SELECT COUNT(*) as count FROM policy_versions').get() as { count: number }).count;
    if (count > 0) return;

    const baseline = buildBaselinePolicyVersionRecord();
    const manifestJson = serializeCanonicalPolicyManifest(baseline.manifest);
    this.db.prepare(`
      INSERT OR IGNORE INTO policy_versions (
        version_id, schema_version, manifest_json, snapshot_checksum,
        is_active, created_at, effective_at, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      baseline.versionId,
      baseline.schemaVersion,
      manifestJson,
      baseline.snapshotChecksum,
      baseline.isActive ? 1 : 0,
      baseline.createdAt,
      baseline.effectiveAt,
      baseline.notes ?? null
    );
  }

  private seedDefaultUsersIfNeeded() {
    // SECURITY: Never seed demo/default accounts when canonical production mode is active.
    if (isProductionEnvironment(this.env)) return;

    const count = (this.db.prepare('SELECT COUNT(*) as count FROM users').get() as { count: number }).count;
    if (count > 0) return;

    const seedUser = (id: string, email: string, plan: 'creator' | 'pro' | 'free', credits: number, pass: string) => {
      const salt = crypto.randomBytes(16).toString('hex');
      const passwordHash = crypto.scryptSync(pass, salt, 64).toString('hex');
      const now = new Date().toISOString();
      this.db.prepare(`
        INSERT OR IGNORE INTO users (id, email, plan, credits_remaining, credits_used_total, total_scans_count, created_at, password_hash, salt, free_trial_claimed)
        VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, 1)
      `).run(id, email, plan, credits, now, passwordHash, salt);
      const txId = `ctx_seed_${id}`;
      this.db.prepare(`
        INSERT OR IGNORE INTO credit_transactions (id, user_id, delta, balance_after, type, reference_id, metadata_json, created_at)
        VALUES (?, ?, ?, ?, 'INITIAL_GRANT', ?, ?, ?)
      `).run(txId, id, credits, credits, id, JSON.stringify({ seeded: true }), now);
    };

    seedUser('user_default', 'creator@videorisk.com', 'creator', 30, 'creator123');
    seedUser('user_pro', 'pro@videorisk.com', 'pro', 75, 'pro123');
    seedUser('user_free', 'free@videorisk.com', 'free', 10, 'free123');
  }

  public close(options?: { timeoutMs?: number }): Promise<void> {
    if (this.isClosed) {
      return this.closePromise ?? Promise.resolve();
    }
    if (this.closePromise) {
      return this.closePromise;
    }

    // Stop accepting new top-level transactions immediately once close begins
    this.isClosing = true;

    const drainTimeoutMs =
      typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0
        ? options.timeoutMs
        : 5000;

    let activeClosePromise: Promise<void> | undefined;
    activeClosePromise = (async () => {
      try {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const queueDone = this.txQueue.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          }
        );

        await Promise.race([
          queueDone,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, drainTimeoutMs);
          }),
        ]);
        if (timer) clearTimeout(timer);

        if (!settled || this.activeTopLevelTxCount > 0) {
          throw new Error(
            `Cannot safely close SQLite database ${this.dbPath}: ${Math.max(this.activeTopLevelTxCount, 1)} accepted transaction(s) did not settle within ${drainTimeoutMs}ms; database left open.`
          );
        }

        if (this.dbPath !== ':memory:') {
          const checkpointResult = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE);').get() as
            | { busy?: number; log?: number; checkpointed?: number }
            | undefined;
          if (checkpointResult && typeof checkpointResult.busy === 'number' && checkpointResult.busy !== 0) {
            throw new Error(
              `SQLite WAL checkpoint before close remained busy (busy=${checkpointResult.busy}, log=${checkpointResult.log ?? 'unknown'}, checkpointed=${checkpointResult.checkpointed ?? 'unknown'}); database left open.`
            );
          }
        }

        this.db.close();
        this.isClosed = true;
      } catch (err: any) {
        if (!this.isClosed && this.closePromise === activeClosePromise) {
          // Allow callers to retry close once blocking transactions or locks clear, while keeping isClosing=true
          this.closePromise = null;
        }
        console.error('[SqliteStorage] Unsafe or failed close:', err?.message || err);
        throw err;
      }
    })();

    this.closePromise = activeClosePromise;
    return activeClosePromise;
  }

  // -------------------------------------------------------------
  // USERS REPOSITORY
  // -------------------------------------------------------------
  public users: IUserRepository = {
    getUser: async (id: string): Promise<UserAccount | null> => {
      const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as any;
      if (!row) return null;
      return this.mapUser(row);
    },

    getUserByEmail: async (email: string): Promise<UserAccount | null> => {
      const row = this.db.prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)').get(email) as any;
      if (!row) return null;
      return this.mapUser(row);
    },

    listUsers: async (): Promise<UserAccount[]> => {
      const rows = this.db.prepare('SELECT * FROM users ORDER BY created_at ASC').all() as any[];
      return rows.map(r => this.mapUser(r));
    },

    createUser: async (
      email: string,
      passwordHash?: string,
      salt?: string,
      initialCredits: number = 10,
      initialPlan: 'free' | 'creator' | 'pro' | 'agency' = 'free'
    ): Promise<UserAccount> => {
      const id = `usr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const now = new Date().toISOString();
      const freeTrialClaimed = initialPlan === 'free' ? 1 : 1;

      this.db.prepare(`
        INSERT INTO users (id, email, plan, credits_remaining, credits_used_total, total_scans_count, created_at, password_hash, salt, free_trial_claimed)
        VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?)
      `).run(id, email.toLowerCase(), initialPlan, initialCredits, now, passwordHash || null, salt || null, freeTrialClaimed);

      const txId = `ctx_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      this.db.prepare(`
        INSERT INTO credit_transactions (id, user_id, delta, balance_after, type, reference_id, metadata_json, created_at)
        VALUES (?, ?, ?, ?, 'INITIAL_GRANT', ?, ?, ?)
      `).run(txId, id, initialCredits, initialCredits, id, JSON.stringify({ plan: initialPlan }), now);

      return (await this.users.getUser(id))!;
    },

    getOrCreateDefaultUser: async (): Promise<UserAccount> => {
      if (isProductionEnvironment(this.env)) {
        throw new Error('Default demo user is disabled in production.');
      }
      const existing = await this.users.getUser('user_default');
      if (existing) return existing;
      const all = await this.users.listUsers();
      if (all.length > 0) return all[0];
      return this.users.createUser('creator@videorisk.com', undefined, undefined, 30, 'creator');
    },

    deductCredits: async (userId: string, amount: number): Promise<boolean> => {
      if (amount <= 0) return true;
      let success = false;
      await this.runTransaction(db => {
        const user = db.prepare('SELECT credits_remaining, credits_used_total FROM users WHERE id = ?').get(userId) as any;
        if (!user || user.credits_remaining < amount) {
          success = false;
          return;
        }
        const newBalance = user.credits_remaining - amount;
        const now = new Date().toISOString();
        db.prepare(`
          UPDATE users 
          SET credits_remaining = credits_remaining - ?,
              credits_used_total = credits_used_total + ?,
              updated_at = ?
          WHERE id = ?
        `).run(amount, amount, now, userId);

        const txId = `ctx_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        db.prepare(`
          INSERT INTO credit_transactions (id, user_id, delta, balance_after, type, reference_id, metadata_json, created_at)
          VALUES (?, ?, ?, ?, 'MANUAL_DEDUCTION', NULL, NULL, ?)
        `).run(txId, userId, -amount, newBalance, now);

        success = true;
      });
      return success;
    },

    addCredits: async (userId: string, amount: number): Promise<UserAccount> => {
      await this.runTransaction(db => {
        const user = db.prepare('SELECT credits_remaining FROM users WHERE id = ?').get(userId) as any;
        const currentCredits = user ? Number(user.credits_remaining) : 0;
        const newBalance = currentCredits + amount;
        const now = new Date().toISOString();
        db.prepare(`
          UPDATE users 
          SET credits_remaining = credits_remaining + ?,
              updated_at = ?
          WHERE id = ?
        `).run(amount, now, userId);

        const txId = `ctx_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        db.prepare(`
          INSERT INTO credit_transactions (id, user_id, delta, balance_after, type, reference_id, metadata_json, created_at)
          VALUES (?, ?, ?, ?, 'MANUAL_GRANT', NULL, NULL, ?)
        `).run(txId, userId, amount, newBalance, now);
      });
      return (await this.users.getUser(userId))!;
    },

    updatePlan: async (userId: string, plan: 'free' | 'creator' | 'pro' | 'agency', credits: number): Promise<UserAccount> => {
      await this.runTransaction(db => {
        const user = db.prepare('SELECT credits_remaining FROM users WHERE id = ?').get(userId) as any;
        const currentCredits = user ? Number(user.credits_remaining) : 0;
        const delta = credits - currentCredits;
        const now = new Date().toISOString();
        db.prepare(`
          UPDATE users 
          SET plan = ?,
              credits_remaining = ?,
              updated_at = ?
          WHERE id = ?
        `).run(plan, credits, now, userId);

        const txId = `ctx_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        db.prepare(`
          INSERT INTO credit_transactions (id, user_id, delta, balance_after, type, reference_id, metadata_json, created_at)
          VALUES (?, ?, ?, ?, 'PLAN_PURCHASE', NULL, ?, ?)
        `).run(txId, userId, delta, credits, JSON.stringify({ plan }), now);
      });
      return (await this.users.getUser(userId))!;
    },

    claimFreeTrial: async (userId: string): Promise<{ user: UserAccount; alreadyClaimed: boolean }> => {
      let alreadyClaimed = false;
      await this.runTransaction(db => {
        const user = db.prepare('SELECT free_trial_claimed, credits_remaining FROM users WHERE id = ?').get(userId) as any;
        if (!user) {
          throw new Error('User not found');
        }
        if (user.free_trial_claimed === 1) {
          alreadyClaimed = true;
          return;
        }
        const newBalance = user.credits_remaining + 10;
        const now = new Date().toISOString();
        db.prepare(`
          UPDATE users 
          SET free_trial_claimed = 1,
              credits_remaining = credits_remaining + 10,
              updated_at = ?
          WHERE id = ? AND free_trial_claimed = 0
        `).run(now, userId);

        const txId = `ctx_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        db.prepare(`
          INSERT INTO credit_transactions (id, user_id, delta, balance_after, type, reference_id, metadata_json, created_at)
          VALUES (?, ?, 10, ?, 'FREE_TRIAL', ?, NULL, ?)
        `).run(txId, userId, newBalance, `trial_${userId}`, now);

        alreadyClaimed = false;
      });

      const updated = (await this.users.getUser(userId))!;
      return { user: updated, alreadyClaimed };
    },

    updateUser: async (userId: string, updates: Partial<UserAccount>): Promise<UserAccount | null> => {
      const existing = await this.users.getUser(userId);
      if (!existing) return null;

      const fields: string[] = [];
      const values: any[] = [];

      if (updates.email !== undefined) { fields.push('email = ?'); values.push(updates.email.toLowerCase()); }
      if (updates.plan !== undefined) { fields.push('plan = ?'); values.push(updates.plan); }
      if (updates.creditsRemaining !== undefined) { fields.push('credits_remaining = ?'); values.push(updates.creditsRemaining); }
      if (updates.creditsUsedTotal !== undefined) { fields.push('credits_used_total = ?'); values.push(updates.creditsUsedTotal); }
      if (updates.totalScansCount !== undefined) { fields.push('total_scans_count = ?'); values.push(updates.totalScansCount); }
      if (updates.passwordHash !== undefined) { fields.push('password_hash = ?'); values.push(updates.passwordHash); }
      if (updates.salt !== undefined) { fields.push('salt = ?'); values.push(updates.salt); }
      if (updates.freeTrialClaimed !== undefined) { fields.push('free_trial_claimed = ?'); values.push(updates.freeTrialClaimed ? 1 : 0); }
      if (updates.stripeCustomerId !== undefined) { fields.push('stripe_customer_id = ?'); values.push(updates.stripeCustomerId); }
      if (updates.subscriptionId !== undefined) { fields.push('subscription_id = ?'); values.push(updates.subscriptionId); }
      if (updates.subscriptionStatus !== undefined) { fields.push('subscription_status = ?'); values.push(updates.subscriptionStatus); }

      fields.push('updated_at = ?');
      values.push(new Date().toISOString());
      values.push(userId);

      this.db.prepare(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`).run(...values);
      return (await this.users.getUser(userId))!;
    },

    deleteAccount: async (userId: string): Promise<AccountDeletionResult> => {
      let result: AccountDeletionResult = {
        deleted: false,
        anonymizedSubjectId: '',
        archivedBillingRecords: 0,
      };

      await this.runTransaction(db => {
        const userRow = db.prepare('SELECT id, email FROM users WHERE id = ?').get(userId) as { id: string; email: string } | undefined;
        if (!userRow) {
          return;
        }

        const anonymizedSubjectId = `deleted_${crypto.createHash('sha256').update(userId).digest('hex').slice(0, 24)}`;
        const archivedAt = new Date().toISOString();
        let archivedCount = 0;

        const normalizedUserEmail = (userRow.email || '').trim();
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

        const insertArchive = db.prepare(`
          INSERT INTO billing_audit_archive (id, anonymized_subject_id, record_type, source_record_id, payload_json, archived_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `);

        // 1. Archive stripe_payments (strip direct user_id & PII)
        const paymentRows = db.prepare('SELECT * FROM stripe_payments WHERE user_id = ?').all(userId) as any[];
        for (const p of paymentRows) {
          const sanitized = scrubArchivedValue(p) as Record<string, unknown>;
          insertArchive.run(
            `ba_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
            anonymizedSubjectId,
            'stripe_payment',
            String(scrubArchivedValue(p.id)),
            JSON.stringify({ ...sanitized, anonymizedSubjectId }),
            archivedAt
          );
          archivedCount++;
        }

        // 2. Archive stripe_refunds & scrub user_id
        const refundRows = db.prepare('SELECT * FROM stripe_refunds WHERE user_id = ?').all(userId) as any[];
        for (const r of refundRows) {
          const sanitized = scrubArchivedValue(r) as Record<string, unknown>;
          insertArchive.run(
            `ba_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
            anonymizedSubjectId,
            'stripe_refund',
            String(scrubArchivedValue(r.refund_id)),
            JSON.stringify({ ...sanitized, anonymizedSubjectId }),
            archivedAt
          );
          archivedCount++;
        }
        db.prepare('UPDATE stripe_refunds SET user_id = ? WHERE user_id = ?').run(anonymizedSubjectId, userId);

        // 3. Archive credit_transactions (strip direct user_id & scrub reference_id/metadata containing userId/email)
        const creditRows = db.prepare('SELECT * FROM credit_transactions WHERE user_id = ?').all(userId) as any[];
        for (const tx of creditRows) {
          const sanitized = scrubArchivedValue(tx) as Record<string, unknown>;
          insertArchive.run(
            `ba_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
            anonymizedSubjectId,
            'credit_transaction',
            String(scrubArchivedValue(tx.id)),
            JSON.stringify({ ...sanitized, anonymizedSubjectId }),
            archivedAt
          );
          archivedCount++;
        }

        // 4. Archive subscriptions (strip direct user_id & PII)
        const subRows = db.prepare('SELECT * FROM subscriptions WHERE user_id = ?').all(userId) as any[];
        for (const s of subRows) {
          const sanitized = scrubArchivedValue(s) as Record<string, unknown>;
          insertArchive.run(
            `ba_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
            anonymizedSubjectId,
            'subscription',
            String(scrubArchivedValue(s.id)),
            JSON.stringify({ ...sanitized, anonymizedSubjectId }),
            archivedAt
          );
          archivedCount++;
        }

        // 5. Scrub user_id on webhook_events & analytics_events
        const webhookRows = db.prepare('SELECT event_id, payload_json FROM webhook_events WHERE user_id = ?').all(userId) as any[];
        for (const wh of webhookRows) {
          let nextPayload = wh.payload_json;
          try {
            const parsed = JSON.parse(wh.payload_json);
            if (parsed && parsed.userId === userId) {
              parsed.userId = anonymizedSubjectId;
              nextPayload = JSON.stringify(parsed);
            }
          } catch {
            // keep raw payload_json if unparseable
          }
          db.prepare('UPDATE webhook_events SET user_id = ?, payload_json = ? WHERE event_id = ?').run(
            anonymizedSubjectId,
            nextPayload,
            wh.event_id
          );
        }
        db.prepare('UPDATE analytics_events SET user_id = ? WHERE user_id = ?').run(anonymizedSubjectId, userId);

        // 6. Purge rate_limits scoped to this account
        const normalizedEmail = (userRow.email || '').toLowerCase().trim().slice(0, 255);
        const acctKey = `acct_${crypto.createHash('sha256').update(normalizedEmail).digest('hex').slice(0, 32)}`;
        db.prepare('DELETE FROM rate_limits WHERE key = ? OR key = ?').run(`user_${userId}`, acctKey);

        // 7. Purge comparisons referencing user scans as original_scan_id & outcome_feedback
        db.prepare(`
          DELETE FROM comparisons
          WHERE original_scan_id IN (SELECT id FROM scans WHERE user_id = ?)
             OR revised_scan_id IN (SELECT id FROM scans WHERE user_id = ?)
        `).run(userId, userId);
        db.prepare('DELETE FROM outcome_feedback WHERE user_id = ?').run(userId);

        // 8. Delete user row (cascades atomically to sessions, password_resets, uploads, channel_profiles,
        //    channel_intelligence, scans -> job_queue/reports/evidence/comparisons/video_fingerprints/detection_history/outcome_feedback,
        //    usage_ledger, credit_transactions, subscriptions, stripe_payments).
        //    Note: global policy_versions are NEVER deleted during account deletion.
        const delRes = db.prepare('DELETE FROM users WHERE id = ?').run(userId);
        result = {
          deleted: Number(delRes.changes) > 0,
          anonymizedSubjectId,
          archivedBillingRecords: archivedCount,
        };
      });

      return result;
    },

    createSession: async (userId: string): Promise<string> => {
      const token = `sess_${crypto.randomBytes(32).toString('hex')}`;
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
      this.db.prepare(`
        INSERT INTO sessions (token, user_id, created_at, expires_at)
        VALUES (?, ?, ?, ?)
      `).run(token, userId, now.toISOString(), expiresAt);
      return token;
    },

    getUserBySession: async (token: string): Promise<UserAccount | null> => {
      const row = this.db.prepare(`
        SELECT u.*, s.expires_at 
        FROM sessions s 
        JOIN users u ON s.user_id = u.id 
        WHERE s.token = ?
      `).get(token) as any;

      if (!row) return null;
      if (new Date(row.expires_at) < new Date()) {
        await this.users.deleteSession(token);
        return null;
      }
      return this.mapUser(row);
    },

    deleteSession: async (token: string): Promise<void> => {
      this.db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    }
  };

  private mapUser(row: any): UserAccount {
    return {
      id: row.id,
      email: row.email,
      plan: row.plan,
      creditsRemaining: Number(row.credits_remaining),
      creditsUsedTotal: Number(row.credits_used_total),
      totalScansCount: Number(row.total_scans_count),
      createdAt: row.created_at,
      stripeCustomerId: row.stripe_customer_id || undefined,
      subscriptionId: row.subscription_id || undefined,
      subscriptionStatus: row.subscription_status || undefined,
      passwordHash: row.password_hash || undefined,
      salt: row.salt || undefined,
      freeTrialClaimed: Boolean(row.free_trial_claimed)
    };
  }

  // -------------------------------------------------------------
  // PASSWORD RECOVERY REPOSITORY
  // -------------------------------------------------------------
  public passwordReset: IPasswordResetRepository = {
    createResetToken: async (userId: string, tokenHash: string, expiresAt: string): Promise<void> => {
      const now = new Date().toISOString();
      this.db.prepare(`
        INSERT INTO password_resets (token_hash, user_id, expires_at, used_at, created_at)
        VALUES (?, ?, ?, NULL, ?)
      `).run(tokenHash, userId, expiresAt, now);
    },

    getResetToken: async (tokenHash: string): Promise<PasswordResetRecord | null> => {
      const row = this.db.prepare('SELECT * FROM password_resets WHERE token_hash = ?').get(tokenHash) as any;
      if (!row) return null;
      return {
        tokenHash: row.token_hash,
        userId: row.user_id,
        expiresAt: row.expires_at,
        usedAt: row.used_at || null,
        createdAt: row.created_at
      };
    },

    markTokenUsed: async (tokenHash: string): Promise<boolean> => {
      const res = this.db.prepare(`
        UPDATE password_resets 
        SET used_at = ? 
        WHERE token_hash = ? AND used_at IS NULL
      `).run(new Date().toISOString(), tokenHash);
      return res.changes > 0;
    },

    revokeAllUserSessions: async (userId: string): Promise<void> => {
      this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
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
        this.db.prepare('DELETE FROM rate_limits WHERE key = ?;').run(filter.key);
      } else if (filter?.keyPrefix) {
        if (filter.keyPrefix.length === 0) {
          throw new Error('A non-empty literal prefix is required when keyPrefix filter is specified.');
        }
        // Exact literal prefix comparison using substr() to prevent SQL LIKE wildcard interpretation of '_' or '%'
        this.db.prepare('DELETE FROM rate_limits WHERE substr(key, 1, ?) = ?;').run(filter.keyPrefix.length, filter.keyPrefix);
      } else if (!isProductionEnvironment(this.env)) {
        // Only delete test-scoped keys by default in non-production, preserving unrelated records
        this.db.prepare(`
          DELETE FROM rate_limits 
          WHERE substr(key, 1, 5) = 'test_'
             OR substr(key, 1, 11) = 'concurrent_'
             OR substr(key, 1, 9) = 'uploader_'
             OR substr(key, 1, 11) = '198.51.100.'
             OR substr(key, 1, 10) = '203.0.113.'
             OR substr(key, 1, 8) = '192.0.2.'
             OR key = '127.0.0.1';
        `).run();
      }
    },
    clearTestRateLimits: async (prefix: string = 'test_'): Promise<void> => {
      if (isProductionEnvironment(this.env)) {
        throw new Error('Refusing to run clearTestRateLimits in production environment.');
      }
      if (!prefix || prefix.length === 0) {
        throw new Error('A non-empty literal prefix is required for clearTestRateLimits.');
      }
      this.db.prepare('DELETE FROM rate_limits WHERE substr(key, 1, ?) = ?;').run(prefix.length, prefix);
    }
  };

  public consumeRateLimits = async (specs: RateLimitSpec[]): Promise<MultiRateLimitStatus> => {
    return await this.runTransaction(async () => {
      const now = Math.floor(Date.now() / 1000);
      const maxWindow = specs.length > 0 ? Math.max(...specs.map(s => s.windowSeconds)) : 900;

      // Clean old expired entries
      this.db.prepare('DELETE FROM rate_limits WHERE timestamp < ?').run(now - maxWindow);

      let anyBlocked = false;
      let maxRetryAfter = 0;
      let firstRejectedSpec: RateLimitSpec | undefined;
      const evaluations: Array<{ key: string; action: string; allowed: boolean; retryAfter: number; count: number; limit: number; spec: RateLimitSpec }> = [];

      // Phase 1: Evaluate all specs without committing
      for (const spec of specs) {
        const windowStart = now - spec.windowSeconds;
        const row = this.db.prepare(`
          SELECT COUNT(*) as count, MIN(timestamp) as oldest 
          FROM rate_limits 
          WHERE key = ? AND action = ? AND timestamp >= ?
        `).get(spec.key, spec.action, windowStart) as any;

        const count = row?.count || 0;
        const oldest = row?.oldest;

        if (count >= spec.limit) {
          anyBlocked = true;
          const retryAfter = oldest
            ? Math.max(1, Math.ceil((oldest + spec.windowSeconds) - now))
            : Math.max(1, spec.windowSeconds);
          if (retryAfter > maxRetryAfter) maxRetryAfter = retryAfter;
          if (!firstRejectedSpec) firstRejectedSpec = spec;
          evaluations.push({ key: spec.key, action: spec.action, allowed: false, retryAfter, count, limit: spec.limit, spec });
        } else {
          evaluations.push({ key: spec.key, action: spec.action, allowed: true, retryAfter: 0, count, limit: spec.limit, spec });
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

      // Phase 3: Only when ALL quotas passed, atomically insert records for all specs
      const insertStmt = this.db.prepare(`
        INSERT INTO rate_limits (key, action, timestamp)
        VALUES (?, ?, ?)
      `);

      for (const ev of evaluations) {
        insertStmt.run(ev.key, ev.action, now);
        ev.count += 1;
      }

      return {
        allowed: true,
        retryAfter: 0,
        results: evaluations
      };
    });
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

  private validateLeaseFence(db: any, scanId: string, leaseToken?: LeaseFencingToken): void {
    if (typeof leaseToken === 'object' && leaseToken !== null && 'systemBypass' in leaseToken && leaseToken.systemBypass === true) {
      return; // Legitimate explicit system/administrative operation
    }
    if (!leaseToken || typeof leaseToken !== 'string' || leaseToken.trim() === '') {
      throw new FencingError(`Fencing violation for scan ${scanId}: worker lease token is required`);
    }
    const job = db.prepare('SELECT status, locked_by, lease_token, locked_at, lease_expires_at, lease_duration_ms FROM job_queue WHERE scan_id = ?').get(scanId) as any;
    if (!job) {
      throw new FencingError(`Fencing violation for scan ${scanId}: no job queue record found`);
    }
    if (job.status !== 'RUNNING') {
      throw new FencingError(`Fencing violation for scan ${scanId}: job is not in RUNNING state (current: ${job.status})`);
    }
    if (job.lease_token !== leaseToken) {
      throw new FencingError(`Fencing violation for scan ${scanId}: worker lease token is invalid or superseded`);
    }
    const nowIso = new Date().toISOString();
    if (job.lease_expires_at) {
      if (job.lease_expires_at <= nowIso) {
        throw new FencingError(`Fencing violation for scan ${scanId}: worker lease expired at ${job.lease_expires_at}`);
      }
    } else if (job.locked_at) {
      const lockedTime = new Date(job.locked_at).getTime();
      const duration = job.lease_duration_ms ? Number(job.lease_duration_ms) : 60000;
      if (lockedTime + duration <= Date.now()) {
        throw new FencingError(`Fencing violation for scan ${scanId}: worker lease expired by locked_at threshold`);
      }
    }
  }

  // -------------------------------------------------------------
  // SCANS REPOSITORY
  // -------------------------------------------------------------
  public scans: IScanRepository = {
    createScan: async (scan: ScanJob): Promise<ScanJob> => {
      this.db.prepare(`
        INSERT INTO scans (
          id, user_id, video_title, video_description, video_tags_json, video_filename, video_path,
          thumbnail_path, thumbnail_filename, thumbnail_metadata_json, proxy_path, scan_mode,
          status, current_stage, completed_stages_json, credits_used, credits_deducted,
          credits_refunded, credits_refunded_amount, metadata_json, benchmark_metrics_json,
          error, parent_scan_id, is_rescan, policy_version, policy_snapshot_checksum,
          created_at, completed_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?
        )
      `).run(
        scan.id,
        scan.userId,
        scan.videoTitle,
        scan.videoDescription || null,
        scan.videoTags ? JSON.stringify(scan.videoTags) : null,
        scan.videoFilename,
        scan.videoPath,
        scan.thumbnailPath || null,
        scan.thumbnailFilename || null,
        scan.thumbnailMetadata ? JSON.stringify(scan.thumbnailMetadata) : null,
        scan.proxyPath || null,
        scan.scanMode,
        scan.status,
        scan.currentStage,
        JSON.stringify(scan.completedStages),
        scan.creditsUsed,
        scan.creditsDeducted || 0,
        scan.creditsRefunded ? 1 : 0,
        scan.creditsRefundedAmount || 0,
        scan.metadata ? JSON.stringify(scan.metadata) : null,
        null,
        scan.error || null,
        scan.parentScanId || null,
        scan.isRescan ? 1 : 0,
        scan.policyVersion || null,
        scan.policySnapshotChecksum || null,
        scan.createdAt,
        scan.completedAt || null
      );

      // Increment user total scans count
      this.db.prepare('UPDATE users SET total_scans_count = total_scans_count + 1 WHERE id = ?').run(scan.userId);

      // Enqueue job for durable processing
      if (scan.status === 'COMPLETED') {
        const id = `job_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        const now = new Date().toISOString();
        this.db.prepare(`
          INSERT INTO job_queue (id, scan_id, status, attempts, max_attempts, run_at, created_at, updated_at)
          VALUES (?, ?, 'COMPLETED', 0, 3, ?, ?, ?)
          ON CONFLICT(scan_id) DO NOTHING
        `).run(id, scan.id, now, now, now);
      } else {
        await this.queue.enqueueJob(scan.id);
      }

      return scan;
    },

    getScan: async (id: string): Promise<ScanJob | null> => {
      const row = this.db.prepare('SELECT * FROM scans WHERE id = ?').get(id) as any;
      if (!row) return null;
      return this.mapScan(row);
    },

    getAllScans: async (userId?: string): Promise<ScanJob[]> => {
      let rows: any[];
      if (userId) {
        rows = this.db.prepare('SELECT * FROM scans WHERE user_id = ? ORDER BY created_at DESC').all(userId) as any[];
      } else {
        rows = this.db.prepare('SELECT * FROM scans ORDER BY created_at DESC').all() as any[];
      }
      return rows.map(r => this.mapScan(r));
    },

    updateScan: async (id: string, updates: Partial<ScanJob>, leaseToken?: LeaseFencingToken): Promise<ScanJob | null> => {
      return await this.runTransaction(async db => {
        this.validateLeaseFence(db, id, leaseToken);

        const existing = await this.scans.getScan(id);
        if (!existing) return null;

        const fields: string[] = [];
        const values: any[] = [];

        if (updates.status !== undefined) { fields.push('status = ?'); values.push(updates.status); }
        if (updates.currentStage !== undefined) { fields.push('current_stage = ?'); values.push(updates.currentStage); }
        if (updates.completedStages !== undefined) { fields.push('completed_stages_json = ?'); values.push(JSON.stringify(updates.completedStages)); }
        if (updates.creditsUsed !== undefined) { fields.push('credits_used = ?'); values.push(updates.creditsUsed); }
        if (updates.creditsDeducted !== undefined) { fields.push('credits_deducted = ?'); values.push(updates.creditsDeducted); }
        if (updates.creditsRefunded !== undefined) { fields.push('credits_refunded = ?'); values.push(updates.creditsRefunded ? 1 : 0); }
        if (updates.creditsRefundedAmount !== undefined) { fields.push('credits_refunded_amount = ?'); values.push(updates.creditsRefundedAmount); }
        if (updates.metadata !== undefined) { fields.push('metadata_json = ?'); values.push(JSON.stringify(updates.metadata)); }
        if (updates.videoPath !== undefined) { fields.push('video_path = ?'); values.push(updates.videoPath); }
        if (updates.thumbnailPath !== undefined) { fields.push('thumbnail_path = ?'); values.push(updates.thumbnailPath); }
        if (updates.proxyPath !== undefined) { fields.push('proxy_path = ?'); values.push(updates.proxyPath); }
        if (updates.thumbnailMetadata !== undefined) { fields.push('thumbnail_metadata_json = ?'); values.push(JSON.stringify(updates.thumbnailMetadata)); }
        if (updates.error !== undefined) { fields.push('error = ?'); values.push(updates.error); }
        if (updates.completedAt !== undefined) { fields.push('completed_at = ?'); values.push(updates.completedAt); }
        if (updates.policyVersion !== undefined) { fields.push('policy_version = ?'); values.push(updates.policyVersion); }
        if (updates.policySnapshotChecksum !== undefined) { fields.push('policy_snapshot_checksum = ?'); values.push(updates.policySnapshotChecksum); }

        if (fields.length > 0) {
          values.push(id);
          db.prepare(`UPDATE scans SET ${fields.join(', ')} WHERE id = ?`).run(...values);
        }

        return (await this.scans.getScan(id))!;
      });
    },

    saveReport: async (scanId: string, report: RiskReport, leaseToken?: LeaseFencingToken): Promise<void> => {
      await this.runTransaction(db => {
        this.validateLeaseFence(db, scanId, leaseToken);
        db.prepare(`
          INSERT INTO reports (scan_id, data_json, created_at)
          VALUES (?, ?, ?)
          ON CONFLICT(scan_id) DO UPDATE SET data_json = excluded.data_json
        `).run(scanId, JSON.stringify(report), new Date().toISOString());
      });
    },

    getReport: async (scanId: string): Promise<RiskReport | null> => {
      const row = this.db.prepare('SELECT data_json FROM reports WHERE scan_id = ?').get(scanId) as any;
      if (!row) return null;
      return JSON.parse(row.data_json);
    },

    saveComparison: async (comparison: ReScanComparison, leaseToken?: LeaseFencingToken): Promise<void> => {
      await this.runTransaction(db => {
        this.validateLeaseFence(db, comparison.revisedScanId, leaseToken);
        db.prepare(`
          INSERT INTO comparisons (revised_scan_id, original_scan_id, data_json, created_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(revised_scan_id) DO UPDATE SET data_json = excluded.data_json
        `).run(comparison.revisedScanId, comparison.originalScanId, JSON.stringify(comparison), new Date().toISOString());
      });
    },

    getComparison: async (revisedScanId: string): Promise<ReScanComparison | null> => {
      const row = this.db.prepare('SELECT data_json FROM comparisons WHERE revised_scan_id = ?').get(revisedScanId) as any;
      if (!row) return null;
      return JSON.parse(row.data_json);
    },

    deductScanCredits: async (scanId: string, userId: string, amount: number, leaseToken?: LeaseFencingToken): Promise<boolean> => {
      let success = false;
      await this.runTransaction(db => {
        this.validateLeaseFence(db, scanId, leaseToken);

        const scan = db.prepare('SELECT credits_deducted FROM scans WHERE id = ?').get(scanId) as any;
        if (!scan) return;
        if (Number(scan.credits_deducted) > 0) {
          // Idempotent: already deducted for this scan
          success = true;
          return;
        }

        if (isVerifiedOwnerUser({ id: userId }, this.env)) {
          // Verified Owner Testing Mode: credit-free execution without altering balance or ledger
          success = true;
          return;
        }

        const user = db.prepare('SELECT credits_remaining, credits_used_total FROM users WHERE id = ?').get(userId) as any;
        if (!user || user.credits_remaining < amount) {
          success = false;
          return;
        }

        const newBalance = user.credits_remaining - amount;
        const now = new Date().toISOString();
        db.prepare(`
          UPDATE users 
          SET credits_remaining = credits_remaining - ?,
              credits_used_total = credits_used_total + ?,
              updated_at = ?
          WHERE id = ?
        `).run(amount, amount, now, userId);

        db.prepare(`
          UPDATE scans 
          SET credits_deducted = ?,
              credits_used = ?,
              credits_refunded = 0,
              credits_refunded_amount = 0
          WHERE id = ?
        `).run(amount, amount, scanId);

        const txId = `ctx_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        db.prepare(`
          INSERT INTO credit_transactions (id, user_id, delta, balance_after, type, reference_id, metadata_json, created_at)
          VALUES (?, ?, ?, ?, 'SCAN_DEDUCTION', ?, NULL, ?)
        `).run(txId, userId, -amount, newBalance, scanId, now);

        success = true;
      });
      return success;
    },

    refundScanCredits: async (scanId: string, hintAmount?: number, leaseToken?: LeaseFencingToken): Promise<{ refunded: boolean; amount: number }> => {
      let result = { refunded: false, amount: 0 };
      await this.runTransaction(db => {
        this.validateLeaseFence(db, scanId, leaseToken);

        const scan = db.prepare('SELECT user_id, credits_deducted, credits_used, credits_refunded FROM scans WHERE id = ?').get(scanId) as any;
        if (!scan) return;

        if (scan.credits_refunded === 1) {
          result = { refunded: false, amount: 0 };
          return;
        }

        if (isVerifiedOwnerUser({ id: scan.user_id }, this.env) && Number(scan.credits_deducted) <= 0) {
          // Owner Testing Mode scans did not deduct credits; never issue artificial refund grants
          result = { refunded: false, amount: 0 };
          return;
        }

        const toRefund = Number(scan.credits_deducted) > 0 ? Number(scan.credits_deducted) : (hintAmount && hintAmount > 0 ? hintAmount : 0);
        if (toRefund <= 0) {
          result = { refunded: false, amount: 0 };
          return;
        }

        const user = db.prepare('SELECT credits_remaining FROM users WHERE id = ?').get(scan.user_id) as any;
        const currentCredits = user ? Number(user.credits_remaining) : 0;
        const newBalance = currentCredits + toRefund;
        const now = new Date().toISOString();

        db.prepare(`
          UPDATE users 
          SET credits_remaining = credits_remaining + ?,
              credits_used_total = MAX(0, credits_used_total - ?),
              updated_at = ?
          WHERE id = ?
        `).run(toRefund, toRefund, now, scan.user_id);

        db.prepare(`
          UPDATE scans 
          SET credits_refunded = 1,
              credits_refunded_amount = ?,
              credits_used = 0
          WHERE id = ?
        `).run(toRefund, scanId);

        const txId = `ctx_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        db.prepare(`
          INSERT INTO credit_transactions (id, user_id, delta, balance_after, type, reference_id, metadata_json, created_at)
          VALUES (?, ?, ?, ?, 'SCAN_REFUND', ?, NULL, ?)
        `).run(txId, scan.user_id, toRefund, newBalance, scanId, now);

        result = { refunded: true, amount: toRefund };
      });
      return result;
    },

    deleteScan: async (id: string): Promise<boolean> => {
      let deleted = false;
      await this.runTransaction(db => {
        const existing = db.prepare('SELECT id FROM scans WHERE id = ?').get(id) as { id: string } | undefined;
        if (!existing) {
          deleted = false;
          return;
        }

        const ciRows = db.prepare(`
          SELECT id, source_scan_ids_json, source_video_identities_json
          FROM channel_intelligence
          WHERE source_scan_ids_json LIKE ?
        `).all(`%"${id}"%`) as any[];

        const now = new Date().toISOString();
        for (const row of ciRows) {
          let scanIds: string[] = [];
          try { scanIds = JSON.parse(row.source_scan_ids_json || '[]'); } catch {}
          if (scanIds.includes(id)) {
            const updatedScanIds = scanIds.filter(sId => sId !== id);
            let identities: any[] = [];
            try { identities = JSON.parse(row.source_video_identities_json || '[]'); } catch {}
            const updatedIdentities = identities.filter(v => v.scanId !== id);
            db.prepare(`
              UPDATE channel_intelligence
              SET status = 'STALE',
                  source_scan_ids_json = ?,
                  source_video_identities_json = ?,
                  sample_size = ?,
                  updated_at = ?
              WHERE id = ?
            `).run(
              JSON.stringify(updatedScanIds),
              JSON.stringify(updatedIdentities),
              updatedScanIds.length,
              now,
              row.id
            );
          }
        }

        // Remove any comparison referencing deleted scan as either original or revised scan
        db.prepare('DELETE FROM comparisons WHERE original_scan_id = ? OR revised_scan_id = ?').run(id, id);

        // Detach child scan parent pointers so surviving child scans never keep dangling parent_scan_id
        db.prepare('UPDATE scans SET parent_scan_id = NULL WHERE parent_scan_id = ?').run(id);

        // Nullify parent/comparison pointers on surviving detection_history records and delete rows for this scan
        db.prepare(`
          UPDATE detection_history
          SET parent_scan_id = CASE WHEN parent_scan_id = ? THEN NULL ELSE parent_scan_id END,
              comparison_scan_id = CASE WHEN comparison_scan_id = ? THEN NULL ELSE comparison_scan_id END
          WHERE (parent_scan_id = ? OR comparison_scan_id = ?) AND scan_id != ?
        `).run(id, id, id, id, id);
        db.prepare('DELETE FROM detection_history WHERE scan_id = ?').run(id);
        db.prepare('DELETE FROM outcome_feedback WHERE scan_id = ?').run(id);

        const res = db.prepare('DELETE FROM scans WHERE id = ?').run(id);
        deleted = Number(res.changes) > 0;
      });
      return deleted;
    },

    isMediaShared: async (filePath: string, excludeScanId: string): Promise<boolean> => {
      if (!filePath) return false;
      const resolved = path.resolve(filePath);
      const row = this.db.prepare(`
        SELECT id FROM scans 
        WHERE id != ? 
          AND (video_path = ? OR video_path = ? OR proxy_path = ? OR proxy_path = ? OR thumbnail_path = ? OR thumbnail_path = ?)
        LIMIT 1
      `).get(excludeScanId, filePath, resolved, filePath, resolved, filePath, resolved);
      return !!row;
    }
  };

  private mapScan(row: any): ScanJob {
    return {
      id: row.id,
      userId: row.user_id,
      videoTitle: row.video_title,
      videoDescription: row.video_description || undefined,
      videoTags: row.video_tags_json ? JSON.parse(row.video_tags_json) : undefined,
      videoFilename: row.video_filename,
      videoPath: row.video_path,
      thumbnailPath: row.thumbnail_path || undefined,
      thumbnailFilename: row.thumbnail_filename || undefined,
      thumbnailMetadata: row.thumbnail_metadata_json ? JSON.parse(row.thumbnail_metadata_json) : undefined,
      proxyPath: row.proxy_path || undefined,
      scanMode: row.scan_mode,
      status: row.status,
      currentStage: row.current_stage,
      completedStages: JSON.parse(row.completed_stages_json),
      creditsUsed: Number(row.credits_used),
      creditsDeducted: Number(row.credits_deducted),
      creditsRefunded: Boolean(row.credits_refunded),
      creditsRefundedAmount: Number(row.credits_refunded_amount),
      metadata: row.metadata_json ? JSON.parse(row.metadata_json) : undefined,
      createdAt: row.created_at,
      completedAt: row.completed_at || undefined,
      error: row.error || undefined,
      parentScanId: row.parent_scan_id || undefined,
      isRescan: Boolean(row.is_rescan),
      policyVersion: row.policy_version || null,
      policySnapshotChecksum: row.policy_snapshot_checksum || null,
      policyStatus: resolvePolicyStatus(row.policy_version),
    };
  }

  // -------------------------------------------------------------
  // DURABLE QUEUE REPOSITORY
  // -------------------------------------------------------------
  public queue: IJobQueueRepository = {
    enqueueJob: async (scanId: string, runAt?: string): Promise<JobQueueRecord> => {
      const id = `job_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const now = new Date().toISOString();
      const targetRunAt = runAt || now;

      // Idempotent: repeated enqueue calls MUST NOT reset RUNNING or terminal jobs to QUEUED
      this.db.prepare(`
        INSERT INTO job_queue (id, scan_id, status, attempts, max_attempts, run_at, created_at, updated_at)
        VALUES (?, ?, 'QUEUED', 0, 3, ?, ?, ?)
        ON CONFLICT(scan_id) DO NOTHING
      `).run(id, scanId, targetRunAt, now, now);

      return (await this.queue.getJobByScanId(scanId))!;
    },

    claimNextJob: async (workerId: string, leaseDurationMs: number = 60000): Promise<JobQueueRecord | null> => {
      let claimed: JobQueueRecord | null = null;
      await this.runTransaction(db => {
        const now = new Date();
        const nowIso = now.toISOString();
        const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs).toISOString();

        // Find next eligible job: either QUEUED and run_at <= now, or RETRYABLE and run_at <= now
        const eligible = db.prepare(`
          SELECT * FROM job_queue 
          WHERE (status = 'QUEUED' OR status = 'RETRYABLE') 
            AND run_at <= ?
          ORDER BY run_at ASC, created_at ASC 
          LIMIT 1
        `).get(nowIso) as any;

        if (!eligible) return;

        const leaseToken = `lease_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;

        const res = db.prepare(`
          UPDATE job_queue 
          SET status = 'RUNNING',
              attempts = attempts + 1,
              locked_at = ?,
              locked_by = ?,
              lease_token = ?,
              lease_expires_at = ?,
              lease_duration_ms = ?,
              updated_at = ?
          WHERE id = ? AND (status = 'QUEUED' OR status = 'RETRYABLE')
        `).run(nowIso, workerId, leaseToken, leaseExpiresAt, leaseDurationMs, nowIso, eligible.id);

        if (Number(res.changes) === 0) return;

        claimed = {
          id: eligible.id,
          scanId: eligible.scan_id,
          status: 'RUNNING',
          attempts: eligible.attempts + 1,
          maxAttempts: eligible.max_attempts,
          runAt: eligible.run_at,
          lockedAt: nowIso,
          lockedBy: workerId,
          leaseToken: leaseToken,
          leaseExpiresAt,
          leaseDurationMs,
          lastError: eligible.last_error || null,
          createdAt: eligible.created_at,
          updatedAt: nowIso
        };
      });
      return claimed;
    },

    completeJob: async (id: string, workerId?: string, leaseToken?: string): Promise<void> => {
      if (!leaseToken || typeof leaseToken !== 'string' || leaseToken.trim() === '') {
        throw new FencingError(`Cannot complete job ${id}: worker lease token is required`);
      }
      await this.runTransaction(db => {
        const now = new Date().toISOString();
        let query = `
          UPDATE job_queue 
          SET status = 'COMPLETED',
              locked_at = NULL,
              locked_by = NULL,
              lease_token = NULL,
              lease_expires_at = NULL,
              updated_at = ?
          WHERE id = ? AND lease_token = ? AND status = 'RUNNING'
        `;
        const params: any[] = [now, id, leaseToken];
        if (workerId) {
          query += ' AND locked_by = ?';
          params.push(workerId);
        }
        const res = db.prepare(query).run(...params);

        if (Number(res.changes) === 0) {
          throw new FencingError(`Failed to complete job ${id}: lease token expired or superseded`);
        }
      });
    },

    failJob: async (id: string, error: string, retryable: boolean, backoffMs: number = 5000, workerId?: string, leaseToken?: string): Promise<void> => {
      if (!leaseToken || typeof leaseToken !== 'string' || leaseToken.trim() === '') {
        throw new FencingError(`Cannot fail job ${id}: worker lease token is required`);
      }
      await this.runTransaction(db => {
        const now = new Date();
        const nowIso = now.toISOString();
        const nextRun = new Date(now.getTime() + backoffMs).toISOString();
        const status = retryable ? 'RETRYABLE' : 'FAILED';

        let query = `
          UPDATE job_queue 
          SET status = ?,
              run_at = ?,
              locked_at = NULL,
              locked_by = NULL,
              lease_token = NULL,
              lease_expires_at = NULL,
              last_error = ?,
              updated_at = ?
          WHERE id = ? AND lease_token = ? AND status = 'RUNNING'
        `;
        const params: any[] = [status, nextRun, error, nowIso, id, leaseToken];
        if (workerId) {
          query += ' AND locked_by = ?';
          params.push(workerId);
        }
        const res = db.prepare(query).run(...params);

        if (Number(res.changes) === 0) {
          throw new FencingError(`Failed to fail job ${id}: lease token expired or superseded`);
        }
      });
    },

    recoverStaleJobs: async (leaseTimeoutMs: number = 60000): Promise<number> => {
      if (leaseTimeoutMs === undefined || leaseTimeoutMs === null) {
        leaseTimeoutMs = 60000;
      }
      if (typeof leaseTimeoutMs !== 'number' || !Number.isFinite(leaseTimeoutMs) || leaseTimeoutMs <= 0) {
        throw new Error(`Invalid leaseTimeoutMs: must be a positive finite number (received: ${leaseTimeoutMs})`);
      }
      const MAX_LEASE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
      if (leaseTimeoutMs > MAX_LEASE_TIMEOUT_MS) {
        throw new Error(`leaseTimeoutMs exceeds maximum allowable timeout of 24 hours (received: ${leaseTimeoutMs})`);
      }

      return await this.runTransaction(db => {
        const now = new Date();
        const cutoff = new Date(now.getTime() - leaseTimeoutMs).toISOString();
        const nowIso = now.toISOString();

        const res = db.prepare(`
          UPDATE job_queue 
          SET status = 'RETRYABLE',
              locked_at = NULL,
              locked_by = NULL,
              lease_token = NULL,
              lease_expires_at = NULL,
              updated_at = ?
          WHERE status = 'RUNNING' 
            AND (
              (lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
              OR (locked_at IS NOT NULL AND locked_at <= ?)
            )
        `).run(nowIso, nowIso, cutoff);

        return Number(res.changes);
      });
    },

    renewLease: async (id: string, workerId: string, leaseToken?: string, leaseDurationMs: number = 60000): Promise<boolean> => {
      if (!leaseToken || typeof leaseToken !== 'string' || leaseToken.trim() === '') {
        throw new FencingError(`Cannot renew lease for job ${id}: worker lease token is required`);
      }
      return await this.runTransaction(db => {
        const now = new Date();
        const nowIso = now.toISOString();
        const duration = Math.min(Math.max(leaseDurationMs || 60000, 1000), 24 * 60 * 60 * 1000);
        const leaseExpiresAt = new Date(now.getTime() + duration).toISOString();

        const res = db.prepare(`
          UPDATE job_queue 
          SET locked_at = ?,
              lease_expires_at = ?,
              lease_duration_ms = ?,
              updated_at = ?
          WHERE id = ? AND locked_by = ? AND lease_token = ? AND status = 'RUNNING'
        `).run(nowIso, leaseExpiresAt, duration, nowIso, id, workerId, leaseToken);

        return Number(res.changes) > 0;
      });
    },

    retryJob: async (scanId: string): Promise<JobQueueRecord> => {
      return await this.runTransaction(db => {
        const job = db.prepare('SELECT * FROM job_queue WHERE scan_id = ?').get(scanId) as any;
        if (!job) {
          throw new Error(`Job for scan ${scanId} not found`);
        }
        if (job.status === 'RUNNING' || job.status === 'QUEUED') {
          throw new Error(`Cannot retry active or queued job for scan ${scanId} (status: ${job.status})`);
        }
        if (job.status === 'COMPLETED') {
          throw new Error(`Cannot retry completed job for scan ${scanId}; please initiate an explicit re-scan instead`);
        }
        const nowIso = new Date().toISOString();
        db.prepare(`
          UPDATE job_queue 
          SET status = 'QUEUED',
              attempts = 0,
              run_at = ?,
              locked_at = NULL,
              locked_by = NULL,
              lease_token = NULL,
              lease_expires_at = NULL,
              last_error = NULL,
              updated_at = ?
          WHERE scan_id = ?
        `).run(nowIso, nowIso, scanId);

        db.prepare(`
          UPDATE scans 
          SET status = 'QUEUED',
              error = NULL
          WHERE id = ?
        `).run(scanId);

        const updated = db.prepare('SELECT * FROM job_queue WHERE scan_id = ?').get(scanId) as any;
        return {
          id: updated.id,
          scanId: updated.scan_id,
          status: updated.status,
          attempts: Number(updated.attempts),
          maxAttempts: Number(updated.max_attempts),
          runAt: updated.run_at,
          lockedAt: updated.locked_at || null,
          lockedBy: updated.locked_by || null,
          leaseToken: updated.lease_token || null,
          leaseExpiresAt: updated.lease_expires_at || null,
          leaseDurationMs: updated.lease_duration_ms ? Number(updated.lease_duration_ms) : null,
          lastError: updated.last_error || null,
          createdAt: updated.created_at,
          updatedAt: updated.updated_at
        };
      });
    },

    getJobByScanId: async (scanId: string): Promise<JobQueueRecord | null> => {
      const row = this.db.prepare('SELECT * FROM job_queue WHERE scan_id = ?').get(scanId) as any;
      if (!row) return null;
      return {
        id: row.id,
        scanId: row.scan_id,
        status: row.status,
        attempts: Number(row.attempts),
        maxAttempts: Number(row.max_attempts),
        runAt: row.run_at,
        lockedAt: row.locked_at || null,
        lockedBy: row.locked_by || null,
        leaseToken: row.lease_token || null,
        leaseExpiresAt: row.lease_expires_at || null,
        leaseDurationMs: row.lease_duration_ms ? Number(row.lease_duration_ms) : null,
        lastError: row.last_error || null,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
    }
  };

  // -------------------------------------------------------------
  // EVIDENCE REPOSITORY
  // -------------------------------------------------------------
  public evidence: IEvidenceRepository = {
    saveEvidence: async (scanId: string, items: EvidenceItem[], leaseToken?: LeaseFencingToken): Promise<void> => {
      await this.runTransaction(db => {
        this.validateLeaseFence(db, scanId, leaseToken);
        const scanRow = db.prepare('SELECT user_id FROM scans WHERE id = ?').get(scanId) as { user_id: string } | undefined;
        if (!scanRow) {
          throw new Error(`Cannot save evidence: scan ${scanId} not found`);
        }

        db.prepare('DELETE FROM evidence WHERE scan_id = ?').run(scanId);
        const existingIdStmt = db.prepare('SELECT scan_id, user_id FROM evidence WHERE id = ?');
        const stmt = db.prepare(`
          INSERT INTO evidence (
            id, scan_id, user_id, domain, source, stage,
            evidence_status, confidence_level, timestamp_start, timestamp_end,
            provenance, integrity_sha256, metadata_json, data_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            domain = excluded.domain,
            source = excluded.source,
            stage = excluded.stage,
            evidence_status = excluded.evidence_status,
            confidence_level = excluded.confidence_level,
            timestamp_start = excluded.timestamp_start,
            timestamp_end = excluded.timestamp_end,
            provenance = excluded.provenance,
            integrity_sha256 = excluded.integrity_sha256,
            metadata_json = excluded.metadata_json,
            data_json = excluded.data_json,
            updated_at = excluded.updated_at
          WHERE evidence.scan_id = excluded.scan_id
        `);
        const now = new Date().toISOString();
        for (const item of items) {
          if (item.scanId && item.scanId !== scanId) {
            throw new Error(`Tenant/scan boundary violation: evidence item ${item.id} scanId ${item.scanId} does not match ${scanId}`);
          }
          const existingRow = existingIdStmt.get(item.id) as { scan_id: string; user_id: string } | undefined;
          if (existingRow && existingRow.scan_id !== scanId) {
            throw new Error(`Tenant/scan boundary violation: evidence item ${item.id} already belongs to another scan`);
          }
          const normalized: EvidenceItem = { ...item, scanId };
          const stage = deriveEvidenceStage(normalized);
          const canonicalMeta = buildCanonicalEvidenceMetadataJson(
            normalized,
            EVIDENCE_INTEGRITY_HASH_VERSION
          );
          const integritySha256 = computeEvidenceIntegritySha256V2(normalized, {
            stage,
            metadataJson: canonicalMeta,
          });
          const metaJson = JSON.stringify(canonicalMeta);
          stmt.run(
            normalized.id,
            scanId,
            scanRow.user_id,
            normalized.domain || null,
            normalized.source || null,
            stage,
            normalized.evidenceStatus || 'OBSERVED',
            normalized.confidenceLevel || 'UNKNOWN',
            Number.isFinite(normalized.timestampStart) ? normalized.timestampStart : null,
            Number.isFinite(normalized.timestampEnd) ? normalized.timestampEnd : null,
            normalized.provenance || null,
            integritySha256,
            metaJson,
            JSON.stringify(normalized),
            now,
            now
          );
        }
      });
    },

    getEvidence: async (scanId: string): Promise<PersistedEvidenceRecord[]> => {
      const rows = this.db.prepare(`
        SELECT e.scan_id, e.data_json, COALESCE(e.user_id, s.user_id) as user_id, e.stage, e.integrity_sha256, e.metadata_json, e.created_at, e.updated_at
        FROM evidence e
        LEFT JOIN scans s ON s.id = e.scan_id
        WHERE e.scan_id = ?
        ORDER BY e.created_at ASC
      `).all(scanId) as any[];
      return rows.map(r => this.mapPersistedEvidenceRow(r));
    },

    getEvidenceForUser: async (scanId: string, userId: string): Promise<PersistedEvidenceRecord[]> => {
      if (!userId || !userId.trim()) return [];
      const rows = this.db.prepare(`
        SELECT e.scan_id, e.data_json, e.user_id, e.stage, e.integrity_sha256, e.metadata_json, e.created_at, e.updated_at
        FROM evidence e
        INNER JOIN scans s ON s.id = e.scan_id
        WHERE e.scan_id = ? AND s.user_id = ?
        ORDER BY e.timestamp_start ASC, e.created_at ASC
      `).all(scanId, userId) as any[];
      return rows.map(r => this.mapPersistedEvidenceRow(r));
    },

    queryEvidence: async (userId: string, options: EvidenceQueryOptions = {}): Promise<PersistedEvidenceRecord[]> => {
      if (!userId || !userId.trim()) return [];
      const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 100)));
      const offset = Math.max(0, Math.trunc(options.offset ?? 0));

      const conditions: string[] = ['s.user_id = ?'];
      const params: Array<string | number> = [userId];

      if (options.scanId) {
        conditions.push('e.scan_id = ?');
        params.push(options.scanId);
      }
      if (options.domain) {
        conditions.push('e.domain = ?');
        params.push(options.domain);
      }
      if (options.evidenceStatus) {
        conditions.push('e.evidence_status = ?');
        params.push(options.evidenceStatus);
      }
      if (options.stage) {
        conditions.push('e.stage = ?');
        params.push(options.stage);
      }

      const rows = this.db.prepare(`
        SELECT e.scan_id, e.data_json, COALESCE(e.user_id, s.user_id) as user_id, e.stage, e.integrity_sha256, e.metadata_json, e.created_at, e.updated_at
        FROM evidence e
        INNER JOIN scans s ON s.id = e.scan_id
        WHERE ${conditions.join(' AND ')}
        ORDER BY e.created_at ASC, e.timestamp_start ASC
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset) as any[];

      return rows.map(r => this.mapPersistedEvidenceRow(r));
    }
  };

  private mapPersistedEvidenceRow(row: any): PersistedEvidenceRecord {
    const parsed = JSON.parse(row.data_json) as EvidenceItem;
    let metadataJson: Record<string, unknown> | undefined;
    if (row.metadata_json) {
      try {
        metadataJson = JSON.parse(row.metadata_json);
      } catch {
        metadataJson = undefined;
      }
    }
    const storedHash =
      typeof row.integrity_sha256 === 'string' && row.integrity_sha256.trim().length > 0
        ? row.integrity_sha256.trim()
        : null;
    const baseRecord: PersistedEvidenceRecord = {
      ...parsed,
      userId: row.user_id || '',
      stage: row.stage || deriveEvidenceStage(parsed),
      integritySha256: storedHash,
      metadataJson,
      createdAt: row.created_at,
      updatedAt: row.updated_at || row.created_at,
    };
    const integrity = evaluateEvidenceIntegrity(baseRecord, {
      expectedScanId: row.scan_id || null,
    });
    return {
      ...baseRecord,
      integrityHashVersion: integrity.integrityHashVersion,
      integrityVerified: integrity.integrityVerified,
      integrityStatus: integrity.integrityStatus,
      ...(integrity.integrityReason ? { integrityReason: integrity.integrityReason } : {}),
    };
  }

  // -------------------------------------------------------------
  // FINGERPRINT REPOSITORY (MIGRATION 012)
  // -------------------------------------------------------------
  public fingerprints: IFingerprintRepository = {
    saveFingerprints: async (
      scanId: string,
      inputs: FingerprintInput[],
      leaseToken?: LeaseFencingToken
    ): Promise<FingerprintRecord[]> => {
      let savedRecords: FingerprintRecord[] = [];
      await this.runTransaction(db => {
        this.validateLeaseFence(db, scanId, leaseToken);
        const scanRow = db.prepare('SELECT user_id FROM scans WHERE id = ?').get(scanId) as { user_id: string } | undefined;
        if (!scanRow) {
          throw new Error(`Cannot save fingerprints: scan ${scanId} not found`);
        }

        const stmt = db.prepare(`
          INSERT INTO video_fingerprints (
            id, scan_id, user_id, fingerprint_type, algorithm, algorithm_version,
            fingerprint_hash, signature_count, payload_json, provenance, source_stage,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(scan_id, fingerprint_type, algorithm, algorithm_version) DO UPDATE SET
            fingerprint_hash = excluded.fingerprint_hash,
            signature_count = excluded.signature_count,
            payload_json = excluded.payload_json,
            provenance = excluded.provenance,
            source_stage = excluded.source_stage,
            updated_at = excluded.updated_at
        `);

        const now = new Date().toISOString();
        const selectExistingStmt = db.prepare(`
          SELECT * FROM video_fingerprints
          WHERE scan_id = ? AND fingerprint_type = ? AND algorithm = ? AND algorithm_version = ?
        `);

        for (const input of inputs) {
          if (input.scanId !== scanId) {
            throw new Error(`Scan boundary violation: fingerprint scanId ${input.scanId} does not match ${scanId}`);
          }
          if (input.userId !== scanRow.user_id) {
            throw new Error(`Tenant boundary violation: fingerprint userId ${input.userId} does not match scan owner ${scanRow.user_id}`);
          }
          if (!input.fingerprintHash || !input.fingerprintHash.trim()) {
            throw new Error(`Invalid fingerprint: empty fingerprintHash for ${input.fingerprintType}`);
          }

          const id = input.id || `fp_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
          const payloadJson = input.payload !== undefined ? stableSerialize(input.payload) : null;
          stmt.run(
            id,
            scanId,
            scanRow.user_id,
            input.fingerprintType,
            input.algorithm,
            input.algorithmVersion,
            input.fingerprintHash.trim(),
            Math.max(0, Math.trunc(input.signatureCount)),
            payloadJson,
            input.provenance,
            input.sourceStage,
            now,
            now
          );

          const row = selectExistingStmt.get(
            scanId,
            input.fingerprintType,
            input.algorithm,
            input.algorithmVersion
          ) as any;
          if (row) {
            savedRecords.push(this.mapFingerprintRow(row));
          }
        }
      });
      return savedRecords;
    },

    getFingerprintsByScan: async (scanId: string, userId: string): Promise<FingerprintRecord[]> => {
      if (!userId || !userId.trim()) return [];
      const rows = this.db.prepare(`
        SELECT vf.*
        FROM video_fingerprints vf
        INNER JOIN scans s ON s.id = vf.scan_id
        WHERE vf.scan_id = ? AND vf.user_id = ? AND s.user_id = ?
        ORDER BY vf.created_at ASC
      `).all(scanId, userId, userId) as any[];
      return rows.map(r => this.mapFingerprintRow(r));
    },

    queryFingerprints: async (userId: string, options: FingerprintQueryOptions = {}): Promise<FingerprintRecord[]> => {
      if (!userId || !userId.trim()) return [];
      const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 50)));
      const offset = Math.max(0, Math.trunc(options.offset ?? 0));

      const conditions: string[] = ['user_id = ?'];
      const params: Array<string | number> = [userId];

      if (options.scanId) {
        conditions.push('scan_id = ?');
        params.push(options.scanId);
      }
      if (options.fingerprintType) {
        conditions.push('fingerprint_type = ?');
        params.push(options.fingerprintType);
      }
      if (options.algorithm) {
        conditions.push('algorithm = ?');
        params.push(options.algorithm);
      }
      if (options.fingerprintHash) {
        conditions.push('fingerprint_hash = ?');
        params.push(options.fingerprintHash);
      }

      const rows = this.db.prepare(`
        SELECT * FROM video_fingerprints
        WHERE ${conditions.join(' AND ')}
        ORDER BY created_at DESC
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset) as any[];
      return rows.map(r => this.mapFingerprintRow(r));
    },

    deleteFingerprintsByScan: async (scanId: string, userId: string): Promise<number> => {
      if (!userId || !userId.trim()) return 0;
      const res = this.db.prepare('DELETE FROM video_fingerprints WHERE scan_id = ? AND user_id = ?').run(scanId, userId);
      return Number(res.changes || 0);
    }
  };

  private mapFingerprintRow(row: any): FingerprintRecord {
    let payload: FingerprintRecord['payload'];
    if (row.payload_json) {
      try {
        payload = JSON.parse(row.payload_json);
      } catch {
        payload = undefined;
      }
    }
    const baseRecord: FingerprintRecord = {
      id: row.id,
      scanId: row.scan_id,
      userId: row.user_id,
      fingerprintType: row.fingerprint_type,
      algorithm: row.algorithm,
      algorithmVersion: row.algorithm_version,
      fingerprintHash: row.fingerprint_hash,
      signatureCount: Number(row.signature_count || 0),
      payload,
      provenance: row.provenance,
      sourceStage: row.source_stage,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    const integrity = verifyFingerprintPayloadIntegrity(baseRecord);
    return {
      ...baseRecord,
      integrityStatus: integrity.status,
      integrityVerified: integrity.verified,
      ...(integrity.reason ? { integrityReason: integrity.reason } : {}),
    };
  }

  // -------------------------------------------------------------
  // DETECTION HISTORY REPOSITORY (MIGRATION 014)
  // -------------------------------------------------------------
  public detectionHistory: IDetectionHistoryRepository = {
    appendEvents: async (
      scanId: string,
      inputs: DetectionHistoryInput[],
      leaseToken?: LeaseFencingToken
    ) => {
      let appended = 0;
      let deduplicated = 0;
      const addedEvents: DetectionHistoryEvent[] = [];

      await this.runTransaction(db => {
        this.validateLeaseFence(db, scanId, leaseToken);
        const scanRow = db.prepare('SELECT user_id, policy_version, policy_snapshot_checksum FROM scans WHERE id = ?').get(scanId) as {
          user_id: string;
          policy_version?: string | null;
          policy_snapshot_checksum?: string | null;
        } | undefined;
        if (!scanRow) {
          throw new Error(`Cannot append detection history: scan ${scanId} not found`);
        }

        const allowedStatuses = new Set(['New', 'Still Present', 'Resolved', 'NOT VERIFIED']);
        const insertStmt = db.prepare(`
          INSERT INTO detection_history (
            id, scan_id, user_id, parent_scan_id, comparison_scan_id,
            fingerprint_id, evidence_id, evidence_ids_json,
            detection_type, detection_key, detector_name, detector_status,
            result_status, processing_version, policy_version, policy_snapshot_checksum,
            verification_reason, idempotency_key, details_json, detected_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(idempotency_key) DO NOTHING
        `);

        const now = new Date().toISOString();

        for (const input of inputs) {
          if (input.scanId !== scanId) {
            throw new Error(`Scan boundary violation: detection history scanId ${input.scanId} does not match ${scanId}`);
          }
          if (input.userId !== scanRow.user_id) {
            throw new Error(`Tenant boundary violation: detection history userId ${input.userId} does not match scan owner ${scanRow.user_id}`);
          }
          if (!allowedStatuses.has(input.resultStatus)) {
            throw new Error(`Invalid detection history resultStatus: ${input.resultStatus}`);
          }
          if (!input.idempotencyKey || !input.idempotencyKey.trim()) {
            throw new Error('Detection history event requires non-empty idempotencyKey');
          }

          const id = input.id || `dh_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
          const detectedAt = input.detectedAt || now;
          const cleanKey = input.idempotencyKey.trim();
          const resolvedPolicyVersion = input.policyVersion !== undefined
            ? (input.policyVersion || null)
            : (scanRow.policy_version || null);
          const resolvedPolicyChecksum = input.policySnapshotChecksum !== undefined
            ? (input.policySnapshotChecksum || null)
            : (scanRow.policy_snapshot_checksum || null);

          const res = insertStmt.run(
            id,
            scanId,
            scanRow.user_id,
            input.parentScanId || null,
            input.comparisonScanId || null,
            input.fingerprintId || null,
            input.evidenceId || null,
            input.evidenceIds ? JSON.stringify(input.evidenceIds) : null,
            input.detectionType,
            input.detectionKey,
            input.detectorName || null,
            input.detectorStatus || null,
            input.resultStatus,
            input.processingVersion,
            resolvedPolicyVersion,
            resolvedPolicyChecksum,
            input.verificationReason || null,
            cleanKey,
            input.details !== undefined ? JSON.stringify(input.details) : null,
            detectedAt,
            now
          );

          if (Number(res.changes || 0) === 0) {
            deduplicated++;
          } else {
            appended++;
            addedEvents.push({
              id,
              scanId,
              userId: scanRow.user_id,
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
              idempotencyKey: cleanKey,
              details: input.details,
              detectedAt,
              createdAt: now,
            });
          }
        }
      });

      return { appended, deduplicated, events: addedEvents };
    },

    getHistoryByScan: async (
      scanId: string,
      userId: string,
      options: DetectionHistoryQueryOptions = {}
    ): Promise<DetectionHistoryEvent[]> => {
      if (!userId || !userId.trim()) return [];
      const scanRow = this.db.prepare('SELECT user_id FROM scans WHERE id = ?').get(scanId) as { user_id: string } | undefined;
      if (!scanRow || scanRow.user_id !== userId) return [];
      return this.detectionHistory.getHistoryByUser(userId, { ...options, scanId });
    },

    getHistoryByUser: async (
      userId: string,
      options: DetectionHistoryQueryOptions = {}
    ): Promise<DetectionHistoryEvent[]> => {
      if (!userId || !userId.trim()) return [];
      const limit = Math.min(500, Math.max(1, Math.trunc(options.limit ?? 100)));
      const offset = Math.max(0, Math.trunc(options.offset ?? 0));
      const orderDir = options.order === 'desc' ? 'DESC' : 'ASC';

      const conditions: string[] = ['user_id = ?'];
      const params: Array<string | number> = [userId];

      if (options.scanId) {
        conditions.push('scan_id = ?');
        params.push(options.scanId);
      }
      if (options.detectionType) {
        conditions.push('detection_type = ?');
        params.push(options.detectionType);
      }
      if (options.detectionKey) {
        conditions.push('detection_key = ?');
        params.push(options.detectionKey);
      }
      if (options.resultStatus) {
        conditions.push('result_status = ?');
        params.push(options.resultStatus);
      }
      if (options.startDate) {
        conditions.push('detected_at >= ?');
        params.push(options.startDate);
      }
      if (options.endDate) {
        conditions.push('detected_at <= ?');
        params.push(options.endDate);
      }

      const rows = this.db.prepare(`
        SELECT * FROM detection_history
        WHERE ${conditions.join(' AND ')}
        ORDER BY detected_at ${orderDir}, created_at ${orderDir}, id ${orderDir}
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset) as any[];

      return rows.map(r => this.mapDetectionHistoryRow(r));
    }
  };

  private mapDetectionHistoryRow(row: any): DetectionHistoryEvent {
    let evidenceIds: string[] = [];
    if (row.evidence_ids_json) {
      try {
        const parsed = JSON.parse(row.evidence_ids_json);
        if (Array.isArray(parsed)) evidenceIds = parsed;
      } catch {
        evidenceIds = [];
      }
    }
    let details: Record<string, unknown> | undefined;
    if (row.details_json) {
      try {
        details = JSON.parse(row.details_json);
      } catch {
        details = undefined;
      }
    }
    return {
      id: row.id,
      scanId: row.scan_id,
      userId: row.user_id,
      parentScanId: row.parent_scan_id || null,
      comparisonScanId: row.comparison_scan_id || null,
      fingerprintId: row.fingerprint_id || null,
      evidenceId: row.evidence_id || null,
      evidenceIds,
      detectionType: row.detection_type,
      detectionKey: row.detection_key,
      detectorName: row.detector_name || null,
      detectorStatus: row.detector_status || null,
      resultStatus: row.result_status,
      processingVersion: row.processing_version,
      policyVersion: row.policy_version || null,
      policySnapshotChecksum: row.policy_snapshot_checksum || null,
      policyStatus: resolvePolicyStatus(row.policy_version),
      verificationReason: row.verification_reason || null,
      idempotencyKey: row.idempotency_key,
      details,
      detectedAt: row.detected_at,
      createdAt: row.created_at,
    };
  }

  // -------------------------------------------------------------
  // POLICY VERSION REGISTRY (MIGRATION 015)
  // -------------------------------------------------------------
  public policyVersions: IPolicyVersionRepository = {
    getActivePolicyVersion: async (): Promise<PolicyVersionRecord | null> => {
      const row = this.db.prepare('SELECT * FROM policy_versions WHERE is_active = 1 LIMIT 1').get() as any;
      if (!row) return null;
      return this.mapPolicyVersionRow(row);
    },

    getPolicyVersion: async (versionId: string): Promise<PolicyVersionRecord | null> => {
      if (!versionId || !versionId.trim()) return null;
      const row = this.db.prepare('SELECT * FROM policy_versions WHERE version_id = ?').get(versionId.trim()) as any;
      if (!row) return null;
      return this.mapPolicyVersionRow(row);
    },

    listPolicyVersions: async (): Promise<PolicyVersionRecord[]> => {
      const rows = this.db
        .prepare('SELECT * FROM policy_versions ORDER BY created_at DESC, version_id DESC')
        .all() as any[];
      return rows.map((r) => this.mapPolicyVersionRow(r));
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

      const manifestJson = serializeCanonicalPolicyManifest(manifest);
      const snapshotChecksum = computePolicySnapshotChecksum(manifest);
      const now = new Date().toISOString();
      const effectiveAt = input.effectiveAt?.trim() || now;
      const shouldActivate = Boolean(input.activate);

      await this.runTransaction((db) => {
        const existing = db
          .prepare('SELECT version_id FROM policy_versions WHERE version_id = ?')
          .get(versionId) as { version_id: string } | undefined;
        if (existing) {
          throw new PolicyVersionImmutabilityError(
            `Policy version '${versionId}' already exists and is immutable.`
          );
        }

        if (shouldActivate) {
          db.prepare('UPDATE policy_versions SET is_active = 0 WHERE is_active = 1').run();
        }

        db.prepare(`
          INSERT INTO policy_versions (
            version_id, schema_version, manifest_json, snapshot_checksum,
            is_active, created_at, effective_at, notes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          versionId,
          schemaVersion,
          manifestJson,
          snapshotChecksum,
          shouldActivate ? 1 : 0,
          now,
          effectiveAt,
          input.notes ?? null
        );
      });

      return (await this.policyVersions.getPolicyVersion(versionId))!;
    },

    activatePolicyVersion: async (versionId: string): Promise<PolicyVersionRecord> => {
      const cleanId = validatePolicyVersionId(versionId);
      await this.runTransaction((db) => {
        const existing = db
          .prepare('SELECT version_id FROM policy_versions WHERE version_id = ?')
          .get(cleanId) as { version_id: string } | undefined;
        if (!existing) {
          throw new PolicyVersionValidationError(`Policy version '${cleanId}' not found.`);
        }
        db.prepare('UPDATE policy_versions SET is_active = 0 WHERE is_active = 1').run();
        db.prepare('UPDATE policy_versions SET is_active = 1 WHERE version_id = ?').run(cleanId);
      });
      return (await this.policyVersions.getPolicyVersion(cleanId))!;
    },
  };

  private mapPolicyVersionRow(row: any): PolicyVersionRecord {
    let manifest: any = null;
    try {
      manifest = JSON.parse(row.manifest_json);
    } catch {
      manifest = null;
    }
    const baseRecord: PolicyVersionRecord = {
      versionId: row.version_id,
      schemaVersion: row.schema_version,
      manifest,
      snapshotChecksum: row.snapshot_checksum,
      isActive: Number(row.is_active) === 1,
      createdAt: row.created_at,
      effectiveAt: row.effective_at,
      notes: row.notes ?? null,
    };
    const integrity = verifyPolicyVersionIntegrity(baseRecord);
    return {
      ...baseRecord,
      integrityVerified: integrity.integrityVerified,
      integrityStatus: integrity.integrityStatus,
      ...(integrity.integrityReason ? { integrityReason: integrity.integrityReason } : {}),
    };
  }

  // -------------------------------------------------------------
  // OUTCOME FEEDBACK REPOSITORY (MIGRATION 016)
  // -------------------------------------------------------------
  public outcomeFeedback: IOutcomeFeedbackRepository = {
    createFeedback: async (
      input: OutcomeFeedbackCreateInput
    ): Promise<{ created: boolean; deduplicated: boolean; feedback: OutcomeFeedbackRecord }> => {
      let result: { created: boolean; deduplicated: boolean; feedback: OutcomeFeedbackRecord } | null = null;

      await this.runTransaction((db) => {
        const scanRow = db
          .prepare('SELECT id, user_id, policy_version, policy_snapshot_checksum FROM scans WHERE id = ?')
          .get(input.scanId) as {
            id: string;
            user_id: string;
            policy_version?: string | null;
            policy_snapshot_checksum?: string | null;
          } | undefined;

        if (!scanRow) {
          throw new Error(`Cannot save feedback: scan ${input.scanId} not found`);
        }
        if (scanRow.user_id !== input.userId) {
          throw new Error(`Tenant boundary violation: feedback userId ${input.userId} does not match scan owner ${scanRow.user_id}`);
        }

        const cleanIdem = input.idempotencyKey.trim();
        const existingRow = db
          .prepare('SELECT * FROM outcome_feedback WHERE user_id = ? AND idempotency_key = ?')
          .get(scanRow.user_id, cleanIdem) as any;
        if (existingRow) {
          result = {
            created: false,
            deduplicated: true,
            feedback: this.mapOutcomeFeedbackRow(existingRow),
          };
          return;
        }

        const id = input.id || `fb_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        const now = new Date().toISOString();
        const policyVersion = input.policyVersion !== undefined
          ? (input.policyVersion || null)
          : (scanRow.policy_version || null);
        const policySnapshotChecksum = input.policySnapshotChecksum !== undefined
          ? (input.policySnapshotChecksum || null)
          : (scanRow.policy_snapshot_checksum || null);

        db.prepare(`
          INSERT INTO outcome_feedback (
            id, user_id, scan_id, evidence_id, finding_id,
            category, outcome_value, comment, policy_version, policy_snapshot_checksum,
            idempotency_key, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          scanRow.user_id,
          scanRow.id,
          input.evidenceId || null,
          input.findingId || null,
          input.category,
          input.outcomeValue,
          input.comment ?? null,
          policyVersion,
          policySnapshotChecksum,
          cleanIdem,
          now,
          now
        );

        const inserted = db.prepare('SELECT * FROM outcome_feedback WHERE id = ?').get(id) as any;
        result = {
          created: true,
          deduplicated: false,
          feedback: this.mapOutcomeFeedbackRow(inserted),
        };
      });

      return result!;
    },

    getFeedbackById: async (id: string, userId: string): Promise<OutcomeFeedbackRecord | null> => {
      if (!userId || !userId.trim()) return null;
      const row = this.db
        .prepare('SELECT * FROM outcome_feedback WHERE id = ? AND user_id = ?')
        .get(id, userId) as any;
      if (!row) return null;
      return this.mapOutcomeFeedbackRow(row);
    },

    getFeedbackByScan: async (
      scanId: string,
      userId: string,
      options: OutcomeFeedbackQueryOptions = {}
    ): Promise<OutcomeFeedbackRecord[]> => {
      if (!userId || !userId.trim()) return [];
      const scanRow = this.db.prepare('SELECT user_id FROM scans WHERE id = ?').get(scanId) as { user_id: string } | undefined;
      if (!scanRow || scanRow.user_id !== userId) return [];
      return this.outcomeFeedback.queryFeedbackByUser(userId, { ...options, scanId });
    },

    queryFeedbackByUser: async (
      userId: string,
      options: OutcomeFeedbackQueryOptions = {}
    ): Promise<OutcomeFeedbackRecord[]> => {
      if (!userId || !userId.trim()) return [];
      const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 100)));
      const offset = Math.max(0, Math.trunc(options.offset ?? 0));
      const orderDir = options.order === 'asc' ? 'ASC' : 'DESC';

      const conditions: string[] = ['user_id = ?'];
      const params: Array<string | number> = [userId];

      if (options.scanId) {
        conditions.push('scan_id = ?');
        params.push(options.scanId);
      }
      if (options.category) {
        conditions.push('category = ?');
        params.push(options.category);
      }
      if (options.outcomeValue) {
        conditions.push('outcome_value = ?');
        params.push(options.outcomeValue);
      }

      const rows = this.db.prepare(`
        SELECT * FROM outcome_feedback
        WHERE ${conditions.join(' AND ')}
        ORDER BY created_at ${orderDir}, id ${orderDir}
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset) as any[];

      return rows.map((r) => this.mapOutcomeFeedbackRow(r));
    },

    deleteFeedbackByScan: async (scanId: string, userId: string): Promise<number> => {
      if (!userId || !userId.trim()) return 0;
      const res = this.db
        .prepare('DELETE FROM outcome_feedback WHERE scan_id = ? AND user_id = ?')
        .run(scanId, userId);
      return Number(res.changes || 0);
    },
  };

  private mapOutcomeFeedbackRow(row: any): OutcomeFeedbackRecord {
    const policyVersion = row.policy_version || null;
    return {
      id: row.id,
      userId: row.user_id,
      scanId: row.scan_id,
      evidenceId: row.evidence_id || null,
      findingId: row.finding_id || null,
      category: row.category as OutcomeFeedbackCategory,
      outcomeValue: row.outcome_value as OutcomeFeedbackValue,
      comment: row.comment ?? null,
      policyVersion,
      policySnapshotChecksum: row.policy_snapshot_checksum || null,
      policyStatus: resolvePolicyStatus(policyVersion),
      idempotencyKey: row.idempotency_key,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // -------------------------------------------------------------
  // USAGE REPOSITORY
  // -------------------------------------------------------------
  public usage: IUsageRepository = {
    recordUsage: async (userId: string, scanId: string, durationMinutes: number, creditsDeducted: number, mode: string, leaseToken?: LeaseFencingToken): Promise<void> => {
      await this.runTransaction(db => {
        this.validateLeaseFence(db, scanId, leaseToken);
        const id = `usg_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        db.prepare(`
          INSERT INTO usage_ledger (id, user_id, scan_id, duration_minutes, credits_deducted, mode, timestamp)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(scan_id) DO NOTHING
        `).run(id, userId, scanId, durationMinutes, creditsDeducted, mode, new Date().toISOString());
      });
    },

    getUsageStats: async (userId: string): Promise<{ totalMinutes: number; totalCredits: number; scanCount: number }> => {
      const row = this.db.prepare(`
        SELECT 
          COALESCE(SUM(duration_minutes), 0) as totalMinutes,
          COALESCE(SUM(credits_deducted), 0) as totalCredits,
          COUNT(*) as scanCount
        FROM usage_ledger 
        WHERE user_id = ?
      `).get(userId) as any;

      return {
        totalMinutes: Number(row.totalMinutes || 0),
        totalCredits: Number(row.totalCredits || 0),
        scanCount: Number(row.scanCount || 0)
      };
    }
  };

  // -------------------------------------------------------------
  // CHANNEL PROFILE REPOSITORY
  // -------------------------------------------------------------
  public channelProfiles: IChannelProfileRepository = {
    getProfile: async (userId: string): Promise<ChannelContextProfile | null> => {
      const row = this.db.prepare('SELECT data_json FROM channel_profiles WHERE user_id = ?').get(userId) as any;
      if (!row) return null;
      return JSON.parse(row.data_json);
    },

    saveProfile: async (userId: string, data: Partial<ChannelContextProfile>): Promise<ChannelContextProfile> => {
      const existing = await this.channelProfiles.getProfile(userId);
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

      this.db.prepare(`
        INSERT INTO channel_profiles (user_id, data_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at
      `).run(userId, JSON.stringify(profile), new Date().toISOString());

      return profile;
    },

    deleteProfile: async (userId: string): Promise<boolean> => {
      const res = this.db.prepare('DELETE FROM channel_profiles WHERE user_id = ?').run(userId);
      return res.changes > 0;
    }
  };

  // -------------------------------------------------------------
  // CHANNEL INTELLIGENCE REPOSITORY
  // -------------------------------------------------------------
  public channelIntelligence: IChannelIntelligenceRepository = {
    getLatest: async (userId: string): Promise<ChannelIntelligenceRecord | null> => {
      const row = this.db.prepare(`
        SELECT * FROM channel_intelligence 
        WHERE user_id = ? AND status != 'STALE'
        ORDER BY version DESC, updated_at DESC LIMIT 1
      `).get(userId) as any;
      if (!row) return null;
      return this.mapChannelIntelligence(row);
    },

    save: async (record: ChannelIntelligenceRecord): Promise<ChannelIntelligenceRecord> => {
      return await this.runTransaction(db => {
        // Concurrency & version guard: check existing active record for user
        const current = db.prepare(`
          SELECT * FROM channel_intelligence
          WHERE user_id = ? AND status != 'STALE'
          ORDER BY version DESC, updated_at DESC LIMIT 1
        `).get(record.userId) as any;

        // If the database has a strictly newer version, do not overwrite with older data
        if (current && Number(current.version) > record.version) {
          return this.mapChannelIntelligence(current);
        }

        // If there is an existing record with the same version but different ID, increment version to ensure monotonicity
        if (current && Number(current.version) === record.version && current.id !== record.id) {
          record.version = Number(current.version) + 1;
          record.id = `ch_intel_${record.userId}_v${record.version}`;
        }

        // Deleted/concurrent scan check: verify all sourceScanIds exist, belong to user, and are COMPLETED
        if (record.sourceScanIds && record.sourceScanIds.length > 0) {
          const placeholders = record.sourceScanIds.map(() => '?').join(',');
          const activeScans = db.prepare(`
            SELECT id FROM scans 
            WHERE id IN (${placeholders}) AND user_id = ? AND status = 'COMPLETED'
          `).all(...record.sourceScanIds, record.userId) as { id: string }[];
          
          if (activeScans.length < record.sourceScanIds.length) {
            record.status = 'STALE';
          }
        }

        db.prepare(`
          INSERT INTO channel_intelligence (
            id, user_id, scope_id, version, status, sample_size,
            source_scan_ids_json, source_video_identities_json,
            patterns_json, comparisons_json, temporal_analysis_json,
            coverage_json, coverage_details_json, disclaimer, mandatory_coverage_statement,
            limitations, error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            version = excluded.version,
            status = excluded.status,
            sample_size = excluded.sample_size,
            source_scan_ids_json = excluded.source_scan_ids_json,
            source_video_identities_json = excluded.source_video_identities_json,
            patterns_json = excluded.patterns_json,
            comparisons_json = excluded.comparisons_json,
            temporal_analysis_json = excluded.temporal_analysis_json,
            coverage_json = excluded.coverage_json,
            coverage_details_json = excluded.coverage_details_json,
            disclaimer = excluded.disclaimer,
            mandatory_coverage_statement = excluded.mandatory_coverage_statement,
            limitations = excluded.limitations,
            error = excluded.error,
            updated_at = excluded.updated_at
        `).run(
          record.id,
          record.userId,
          record.scopeId,
          record.version,
          record.status,
          record.sampleSize,
          JSON.stringify(record.sourceScanIds || []),
          JSON.stringify(record.sourceVideoIdentities || []),
          JSON.stringify(record.patterns || []),
          JSON.stringify(record.crossVideoComparisons || []),
          record.temporalAnalysis ? JSON.stringify(record.temporalAnalysis) : null,
          JSON.stringify(record.coverage),
          JSON.stringify(record.coverageDetails || {}),
          record.disclaimer,
          record.mandatoryCoverageStatement,
          record.limitations || null,
          record.error || null,
          record.createdAt || new Date().toISOString(),
          record.updatedAt || new Date().toISOString()
        );
        return record;
      });
    },

    invalidate: async (userId: string): Promise<void> => {
      this.db.prepare(`
        UPDATE channel_intelligence 
        SET status = 'STALE', updated_at = ?
        WHERE user_id = ?
      `).run(new Date().toISOString(), userId);
    },

    deleteByUserId: async (userId: string): Promise<void> => {
      this.db.prepare('DELETE FROM channel_intelligence WHERE user_id = ?').run(userId);
    },

    removeScanReferences: async (scanId: string): Promise<void> => {
      const rows = this.db.prepare(`
        SELECT id, source_scan_ids_json, source_video_identities_json
        FROM channel_intelligence 
        WHERE source_scan_ids_json LIKE ?
      `).all(`%"${scanId}"%`) as any[];

      const now = new Date().toISOString();
      for (const row of rows) {
        let scanIds: string[] = [];
        try { scanIds = JSON.parse(row.source_scan_ids_json); } catch {}
        if (scanIds.includes(scanId)) {
          const updatedScanIds = scanIds.filter(id => id !== scanId);
          let identities: any[] = [];
          try { identities = JSON.parse(row.source_video_identities_json || '[]'); } catch {}
          const updatedIdentities = identities.filter(v => v.scanId !== scanId);
          this.db.prepare(`
            UPDATE channel_intelligence 
            SET status = 'STALE',
                source_scan_ids_json = ?,
                source_video_identities_json = ?,
                sample_size = ?,
                updated_at = ?
            WHERE id = ?
          `).run(
            JSON.stringify(updatedScanIds),
            JSON.stringify(updatedIdentities),
            updatedScanIds.length,
            now, 
            row.id
          );
        }
      }
    }
  };

  private mapChannelIntelligence(row: any): ChannelIntelligenceRecord {
    return {
      id: row.id,
      userId: row.user_id,
      scopeId: row.scope_id,
      version: Number(row.version),
      status: row.status,
      sampleSize: Number(row.sample_size),
      sourceScanIds: JSON.parse(row.source_scan_ids_json || '[]'),
      sourceVideoIdentities: JSON.parse(row.source_video_identities_json || '[]'),
      patterns: JSON.parse(row.patterns_json || '[]'),
      crossVideoComparisons: JSON.parse(row.comparisons_json || '[]'),
      temporalAnalysis: row.temporal_analysis_json ? JSON.parse(row.temporal_analysis_json) : null,
      coverage: JSON.parse(row.coverage_json),
      coverageDetails: JSON.parse(row.coverage_details_json || '{}'),
      disclaimer: row.disclaimer,
      mandatoryCoverageStatement: row.mandatory_coverage_statement,
      limitations: row.limitations || undefined,
      error: row.error || undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  // -------------------------------------------------------------
  // UPLOADS REPOSITORY
  // -------------------------------------------------------------
  public uploads: IUploadRepository = {
    recordUpload: async (upload: UploadRecord): Promise<UploadRecord> => {
      this.db.prepare(`
        INSERT INTO uploads (file_id, user_id, filename, file_path, file_size, type, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_id) DO UPDATE SET 
          filename = excluded.filename,
          file_path = excluded.file_path,
          file_size = excluded.file_size
      `).run(upload.fileId, upload.userId, upload.filename, upload.filePath, upload.fileSize, upload.type, upload.createdAt);
      return upload;
    },

    getUpload: async (fileId: string): Promise<UploadRecord | null> => {
      const row = this.db.prepare('SELECT * FROM uploads WHERE file_id = ?').get(fileId) as any;
      if (!row) return null;
      return {
        fileId: row.file_id,
        userId: row.user_id,
        filename: row.filename,
        filePath: row.file_path,
        fileSize: Number(row.file_size),
        type: row.type,
        createdAt: row.created_at
      };
    },

    getUploadByPath: async (filePath: string): Promise<UploadRecord | null> => {
      const resolved = path.resolve(filePath);
      const rows = this.db.prepare('SELECT * FROM uploads').all() as any[];
      const found = rows.find(r => path.resolve(r.file_path) === resolved);
      if (!found) return null;
      return {
        fileId: found.file_id,
        userId: found.user_id,
        filename: found.filename,
        filePath: found.file_path,
        fileSize: Number(found.file_size),
        type: found.type,
        createdAt: found.created_at
      };
    },

    listUploads: async (): Promise<UploadRecord[]> => {
      const rows = this.db.prepare('SELECT * FROM uploads ORDER BY created_at ASC').all() as any[];
      return rows.map(r => ({
        fileId: r.file_id,
        userId: r.user_id,
        filename: r.filename,
        filePath: r.file_path,
        fileSize: Number(r.file_size),
        type: r.type,
        createdAt: r.created_at
      }));
    },

    deleteUpload: async (fileId: string): Promise<boolean> => {
      const res = this.db.prepare('DELETE FROM uploads WHERE file_id = ?').run(fileId);
      return res.changes > 0;
    }
  };

  public async getBillingAuditArchive(anonymizedSubjectId?: string): Promise<BillingAuditArchiveRecord[]> {
    const rows = (anonymizedSubjectId
      ? this.db.prepare('SELECT * FROM billing_audit_archive WHERE anonymized_subject_id = ? ORDER BY archived_at ASC').all(anonymizedSubjectId)
      : this.db.prepare('SELECT * FROM billing_audit_archive ORDER BY archived_at ASC').all()) as any[];

    return rows.map(r => ({
      id: r.id,
      anonymizedSubjectId: r.anonymized_subject_id,
      recordType: r.record_type,
      sourceRecordId: r.source_record_id,
      payloadJson: r.payload_json,
      archivedAt: r.archived_at,
    }));
  }

  // -------------------------------------------------------------
  // BILLING REPOSITORY
  // -------------------------------------------------------------
  public billing: IBillingRepository = {
    getPlans: async (): Promise<PlanDetails[]> => [...OFFICIAL_PRICING_PLANS],

    isEventProcessed: async (eventId: string): Promise<boolean> => {
      const row = this.db.prepare('SELECT event_id FROM webhook_events WHERE event_id = ?').get(eventId);
      return !!row;
    },

    markEventProcessed: async (record: WebhookEventRecord): Promise<void> => {
      this.db.prepare(`
        INSERT INTO webhook_events (event_id, provider, event_type, payload_json, processed_at, user_id, credits_granted, plan_granted)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(event_id) DO NOTHING
      `).run(
        record.eventId,
        record.provider,
        record.eventType,
        JSON.stringify(record),
        record.processedAt,
        record.userId || null,
        record.creditsGranted || null,
        record.planGranted || null
      );
    },

    saveSubscription: async (sub: SubscriptionRecord): Promise<void> => {
      this.db.prepare(`
        INSERT INTO subscriptions (id, user_id, plan_id, status, current_period_end, last_event_created, cancel_at_period_end, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET 
          plan_id = excluded.plan_id,
          status = excluded.status,
          current_period_end = excluded.current_period_end,
          last_event_created = CASE
            WHEN excluded.last_event_created IS NULL THEN subscriptions.last_event_created
            WHEN subscriptions.last_event_created IS NULL THEN excluded.last_event_created
            ELSE MAX(subscriptions.last_event_created, excluded.last_event_created)
          END,
          cancel_at_period_end = excluded.cancel_at_period_end,
          updated_at = excluded.updated_at
      `).run(
        sub.id,
        sub.userId,
        sub.planId,
        sub.status,
        sub.currentPeriodEnd || null,
        typeof sub.lastEventCreated === 'number' && Number.isFinite(sub.lastEventCreated) ? Math.floor(sub.lastEventCreated) : null,
        sub.cancelAtPeriodEnd ? 1 : 0,
        sub.createdAt,
        sub.updatedAt
      );
    },

    getSubscription: async (id: string): Promise<SubscriptionRecord | null> => {
      const row = this.db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(id) as any;
      if (!row) return null;
      return {
        id: row.id,
        userId: row.user_id,
        planId: row.plan_id,
        status: row.status,
        currentPeriodEnd: row.current_period_end || undefined,
        lastEventCreated: row.last_event_created !== null && row.last_event_created !== undefined ? Number(row.last_event_created) : undefined,
        cancelAtPeriodEnd: row.cancel_at_period_end === 1,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      };
    },

    getSubscriptionsByUserId: async (userId: string): Promise<SubscriptionRecord[]> => {
      const rows = this.db.prepare('SELECT * FROM subscriptions WHERE user_id = ?').all(userId) as any[];
      return rows.map(row => ({
        id: row.id,
        userId: row.user_id,
        planId: row.plan_id,
        status: row.status,
        currentPeriodEnd: row.current_period_end || undefined,
        lastEventCreated: row.last_event_created !== null && row.last_event_created !== undefined ? Number(row.last_event_created) : undefined,
        cancelAtPeriodEnd: row.cancel_at_period_end === 1,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }));
    },

    recordCreditTransaction: async (tx: CreditTransactionRecord): Promise<void> => {
      this.db.prepare(`
        INSERT INTO credit_transactions (id, user_id, delta, balance_after, type, reference_id, metadata_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        tx.id,
        tx.userId,
        tx.delta,
        tx.balanceAfter,
        tx.type,
        tx.referenceId || null,
        tx.metadataJson || null,
        tx.createdAt
      );
    },

    getCreditTransactions: async (userId: string): Promise<CreditTransactionRecord[]> => {
      const rows = this.db.prepare(`
        SELECT id, user_id, delta, balance_after, type, reference_id, metadata_json, created_at
        FROM credit_transactions
        WHERE user_id = ?
        ORDER BY created_at ASC
      `).all(userId) as any[];

      return rows.map(r => ({
        id: r.id,
        userId: r.user_id,
        delta: Number(r.delta),
        balanceAfter: Number(r.balance_after),
        type: r.type,
        referenceId: r.reference_id || undefined,
        metadataJson: r.metadata_json || undefined,
        createdAt: r.created_at
      }));
    }
  };

  // -------------------------------------------------------------
  // OPERATIONAL METRICS (WORKSTREAM 12)
  // -------------------------------------------------------------
  public async getOperationalMetrics(): Promise<OperationalMetrics> {
    const totalScans = (this.db.prepare('SELECT COUNT(*) as c FROM scans').get() as any).c;
    const completedScans = (this.db.prepare("SELECT COUNT(*) as c FROM scans WHERE status = 'COMPLETED'").get() as any).c;
    const failedScans = (this.db.prepare("SELECT COUNT(*) as c FROM scans WHERE status = 'FAILED'").get() as any).c;

    const reports = this.db.prepare('SELECT data_json FROM reports').all() as any[];
    let totalProcSec = 0;
    let inspMs = 0;
    let audioMs = 0;
    let videoMs = 0;
    let policyMs = 0;
    let reportCount = 0;

    for (const r of reports) {
      try {
        const parsed = JSON.parse(r.data_json);
        if (parsed.benchmarkMetrics) {
          totalProcSec += parsed.benchmarkMetrics.totalProcessingSeconds || 0;
          inspMs += parsed.benchmarkMetrics.inspectionMs || 0;
          audioMs += parsed.benchmarkMetrics.audioProcessingMs || 0;
          videoMs += parsed.benchmarkMetrics.videoAnalysisMs || 0;
          policyMs += parsed.benchmarkMetrics.policyReasoningMs || 0;
          reportCount++;
        }
      } catch {}
    }

    const usage = this.db.prepare('SELECT COALESCE(SUM(duration_minutes), 0) as totalMin FROM usage_ledger').get() as any;
    const totalMin = Number(usage.totalMin || 0);

    // Standard transparent pricing constants:
    // $0.005 per compute minute, $0.0001 per storage MB
    const estimatedComputeCostUsd = parseFloat((totalMin * 0.005).toFixed(4));
    const estimatedStorageCostUsd = parseFloat((reportCount * 0.001).toFixed(4));

    return {
      totalScans,
      completedScans,
      failedScans,
      averageProcessingSeconds: reportCount > 0 ? parseFloat((totalProcSec / reportCount).toFixed(2)) : 0,
      totalDurationSecondsScanned: Math.round(totalMin * 60),
      estimatedComputeCostUsd,
      estimatedStorageCostUsd,
      measuredStageAveragesMs: {
        inspection: reportCount > 0 ? Math.round(inspMs / reportCount) : 0,
        audio: reportCount > 0 ? Math.round(audioMs / reportCount) : 0,
        video: reportCount > 0 ? Math.round(videoMs / reportCount) : 0,
        policy: reportCount > 0 ? Math.round(policyMs / reportCount) : 0
      }
    };
  }

  /**
   * Creates a consistent, durable backup of the SQLite database.
   * Uses SQLite VACUUM INTO to safely snapshot active databases even under WAL mode.
   */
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
    try {
      const dirLstat = fs.lstatSync(backupDir);
      if (dirLstat.isSymbolicLink()) {
        throw new Error(`Invalid backup directory: symlink backup directory is not allowed: ${backupDir}`);
      }
      if (!dirLstat.isDirectory()) {
        throw new Error(`Invalid backup directory: target is not a directory: ${backupDir}`);
      }
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      } else {
        throw err;
      }
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const uniqueSuffix = crypto.randomBytes(4).toString('hex');
    const backupFilename = `videorisk_backup_${timestamp}_${uniqueSuffix}.db`;
    const backupPath = path.resolve(backupDir, backupFilename);

    if (fs.existsSync(backupPath)) {
      throw new Error(`Refusing to overwrite existing backup file at: ${backupPath}`);
    }

    let canonicalActiveDb: string;
    try {
      canonicalActiveDb = canonicalizeDatabaseTarget(this.dbPath);
    } catch {
      canonicalActiveDb = path.resolve(this.dbPath);
    }
    let canonicalBackupTarget: string;
    try {
      canonicalBackupTarget = canonicalizeDatabaseTarget(backupPath);
    } catch {
      canonicalBackupTarget = backupPath;
    }
    if (canonicalBackupTarget === canonicalActiveDb || isTargetingProduction(backupPath, this.env)) {
      throw new Error(`Refusing to write backup over active or production database target: ${backupPath}`);
    }

    let createdBackupFile = false;
    try {
      // VACUUM INTO creates a pristine, consistent copy of the database without holding long exclusive locks
      // or copying inconsistent WAL pages. Escape single quotes to prevent SQL syntax issues or injection.
      const escapedBackupPath = backupPath.replace(/'/g, "''");
      this.db.exec(`VACUUM INTO '${escapedBackupPath}';`);
      createdBackupFile = true;

      try {
        fs.chmodSync(backupPath, 0o600);
      } catch {
        // Best-effort restrictive permissions on non-POSIX filesystems
      }

      // Immediately verify generated backup integrity
      const verifyDb = new DatabaseSync(backupPath, { readOnly: true });
      try {
        const integrityRows = verifyDb.prepare('PRAGMA integrity_check;').all() as Array<{ integrity_check?: string }>;
        if (integrityRows.length !== 1 || integrityRows[0]?.integrity_check !== 'ok') {
          const detail = integrityRows.map(r => r?.integrity_check || 'unknown').join('; ');
          throw new Error(`Generated backup integrity check failed: ${detail}`);
        }
      } finally {
        verifyDb.close();
      }

      const stats = fs.statSync(backupPath);
      return {
        backupPath,
        timestamp,
        sizeBytes: stats.size
      };
    } catch (err) {
      if (createdBackupFile && fs.existsSync(backupPath)) {
        try { fs.unlinkSync(backupPath); } catch { /* ignore cleanup errors */ }
      }
      throw err;
    }
  }

  /**
   * Verifies and restores a backup file into an isolated destination path.
   * Performs integrity check, foreign key check, required schema/Moat table check,
   * and migration compatibility validation on the restored database.
   */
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
    const backupStat = fs.statSync(resolvedBackupPath);
    if (!backupStat.isFile()) {
      throw new Error(`Backup path is not a regular file: ${resolvedBackupPath}`);
    }

    if (targetPath !== undefined) {
      if (typeof targetPath !== 'string' || targetPath.trim() === '') {
        throw new Error('Invalid targetPath: must be a non-empty string.');
      }
      if (/[\0\r\n]/.test(targetPath)) {
        throw new Error('Invalid targetPath: contains unsafe control characters.');
      }
    }

    const destPath = targetPath
      ? path.resolve(targetPath.trim())
      : path.resolve(os.tmpdir(), `videorisk_restored_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.db`);

    if (fs.existsSync(destPath)) {
      throw new Error(`Refusing to overwrite existing database file at restore target: ${destPath}`);
    }

    const destDir = path.dirname(destPath);
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
    }

    let canonicalActiveDb: string;
    try {
      canonicalActiveDb = canonicalizeDatabaseTarget(this.dbPath);
    } catch {
      canonicalActiveDb = path.resolve(this.dbPath);
    }
    let canonicalDest: string;
    try {
      canonicalDest = canonicalizeDatabaseTarget(destPath);
    } catch {
      throw new Error(`Refusing restore: destination path cannot be safely canonicalized: ${destPath}`);
    }

    if (canonicalDest === canonicalActiveDb || isTargetingProduction(destPath, this.env)) {
      throw new Error(`Refusing restore: destination path targets active or production database: ${destPath}`);
    }

    try {
      const destLstat = fs.lstatSync(destPath);
      if (destLstat.isSymbolicLink() || fs.existsSync(destPath)) {
        throw new Error(`Refusing to overwrite existing file or symlink at restore target: ${destPath}`);
      }
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        throw err;
      }
    }

    let restoredDb: DatabaseSync | null = null;
    try {
      fs.copyFileSync(resolvedBackupPath, destPath, fs.constants.COPYFILE_EXCL);
      try {
        fs.chmodSync(destPath, 0o600);
      } catch {
        // Best-effort restrictive permissions
      }

      // Open isolated test connection to verify integrity, FK consistency, tables, and migrations
      restoredDb = new DatabaseSync(destPath);
      const integrityRows = restoredDb.prepare('PRAGMA integrity_check;').all() as Array<{ integrity_check?: string }>;
      if (integrityRows.length !== 1 || integrityRows[0]?.integrity_check !== 'ok') {
        const detail = integrityRows.map(r => r?.integrity_check || 'unknown').join('; ');
        throw new Error(`Restored database integrity check failed: ${detail}`);
      }

      restoredDb.exec('PRAGMA foreign_keys = ON;');
      const fkViolations = restoredDb.prepare('PRAGMA foreign_key_check;').all() as any[];
      if (fkViolations.length > 0) {
        throw new Error(`Restored database failed foreign_key_check (${fkViolations.length} violation(s))`);
      }

      const requiredTables = [
        'schema_migrations',
        'users',
        'scans',
        'reports',
        'subscriptions',
        'webhook_events',
        'credit_transactions',
        'evidence',
        'video_fingerprints',
        'detection_history',
        'policy_versions',
        'outcome_feedback',
        'channel_profiles',
        'channel_intelligence',
        'billing_audit_archive',
        'job_queue',
      ];
      const existingTableRows = restoredDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table';")
        .all() as Array<{ name: string }>;
      const existingTables = new Set(existingTableRows.map((r) => r.name));
      const missingTables = requiredTables.filter((tbl) => !existingTables.has(tbl));
      if (missingTables.length > 0) {
        throw new Error(`Restored database is missing required schema tables: ${missingTables.join(', ')}`);
      }

      const migRow = restoredDb.prepare('SELECT MAX(version) as maxVersion FROM schema_migrations;').get() as any;
      const maxMigrationVersion = Number(migRow?.maxVersion ?? 0);
      if (!Number.isInteger(maxMigrationVersion) || maxMigrationVersion < 16) {
        throw new Error(`Restored database migration version (${maxMigrationVersion}) is incompatible (expected >= 16).`);
      }

      const countTable = (tbl: string): number => {
        if (!existingTables.has(tbl)) return 0;
        return Number((restoredDb!.prepare(`SELECT COUNT(*) as c FROM ${tbl};`).get() as any)?.c || 0);
      };

      return {
        restored: true,
        recordCounts: {
          users: countTable('users'),
          scans: countTable('scans'),
          reports: countTable('reports'),
          subscriptions: countTable('subscriptions'),
          webhookEvents: countTable('webhook_events'),
          creditTransactions: countTable('credit_transactions'),
          analyticsEvents: countTable('analytics_events'),
          evidence: countTable('evidence'),
          fingerprints: countTable('video_fingerprints'),
          detectionHistory: countTable('detection_history'),
          policyVersions: countTable('policy_versions'),
          outcomeFeedback: countTable('outcome_feedback'),
          channelProfiles: countTable('channel_profiles'),
          channelIntelligence: countTable('channel_intelligence'),
          billingAuditArchive: countTable('billing_audit_archive'),
        }
      };
    } catch (err) {
      if (restoredDb) {
        try { restoredDb.close(); } catch { /* ignore */ }
        restoredDb = null;
      }
      for (const cleanupTarget of [destPath, `${destPath}-wal`, `${destPath}-shm`]) {
        if (fs.existsSync(cleanupTarget)) {
          try { fs.unlinkSync(cleanupTarget); } catch { /* ignore */ }
        }
      }
      throw err;
    } finally {
      if (restoredDb) {
        try { restoredDb.close(); } catch { /* ignore */ }
      }
    }
  }

  // -------------------------------------------------------------
  // PRODUCT ANALYTICS REPOSITORY (MIGRATION 010)
  // -------------------------------------------------------------
  public analytics: IAnalyticsRepository = {
    recordEvent: async (input: AnalyticsEventInput) => {
      const sanitizedProps = sanitizeAnalyticsProperties(input.properties, input.eventName);
      const propertiesJson = JSON.stringify(sanitizedProps);
      const createdAt = new Date().toISOString();
      const idempotencyKey = input.idempotencyKey && input.idempotencyKey.trim()
        ? input.idempotencyKey.trim()
        : null;

      const stmt = this.db.prepare(`
        INSERT INTO analytics_events (
          id, event_name, user_id, anonymous_id, event_version,
          occurred_at, properties, idempotency_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT DO NOTHING
      `);

      const result = stmt.run(
        input.id,
        input.eventName,
        input.userId || null,
        input.anonymousId || null,
        input.eventVersion,
        input.occurredAt,
        propertiesJson,
        idempotencyKey,
        createdAt
      );

      if (Number(result.changes || 0) === 0) {
        return { recorded: false, deduplicated: true, event: null };
      }

      return {
        recorded: true,
        deduplicated: false,
        event: {
          id: input.id,
          eventName: input.eventName,
          userId: input.userId || null,
          anonymousId: input.anonymousId || null,
          eventVersion: input.eventVersion,
          occurredAt: input.occurredAt,
          properties: sanitizedProps,
          idempotencyKey,
          createdAt,
        },
      };
    },

    queryEvents: async (options: AnalyticsQueryOptions = {}): Promise<AnalyticsEventsPage> => {
      const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 50)));
      const offset = Math.max(0, Math.trunc(options.offset ?? 0));
      const orderDir = options.order === 'asc' ? 'ASC' : 'DESC';

      const conditions: string[] = [];
      const params: Array<string | number> = [];

      if (options.eventName) {
        conditions.push('event_name = ?');
        params.push(options.eventName);
      }
      if (options.userId) {
        conditions.push('user_id = ?');
        params.push(options.userId);
      }
      if (options.anonymousId) {
        conditions.push('anonymous_id = ?');
        params.push(options.anonymousId);
      }
      if (options.startDate) {
        conditions.push('occurred_at >= ?');
        params.push(options.startDate);
      }
      if (options.endDate) {
        conditions.push('occurred_at <= ?');
        params.push(options.endDate);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const totalRow = this.db
        .prepare(`SELECT COUNT(*) as total FROM analytics_events ${whereClause}`)
        .get(...params) as { total: number };
      const total = Number(totalRow?.total || 0);

      const rows = this.db
        .prepare(`
          SELECT id, event_name, user_id, anonymous_id, event_version, occurred_at, properties, idempotency_key, created_at
          FROM analytics_events
          ${whereClause}
          ORDER BY occurred_at ${orderDir}, created_at ${orderDir}, rowid ${orderDir}, id ${orderDir}
          LIMIT ? OFFSET ?
        `)
        .all(...params, limit, offset) as Array<{
          id: string;
          event_name: string;
          user_id: string | null;
          anonymous_id: string | null;
          event_version: number;
          occurred_at: string;
          properties: string;
          idempotency_key: string | null;
          created_at: string;
        }>;

      const events: AnalyticsEventRecord[] = rows.map(row => {
        let parsedProps: Record<string, unknown> = {};
        try {
          parsedProps = JSON.parse(row.properties || '{}');
        } catch {
          parsedProps = {};
        }
        const safeEventName = isValidAnalyticsEventName(row.event_name) ? row.event_name : undefined;
        return {
          id: row.id,
          eventName: row.event_name as AnalyticsEventName,
          userId: row.user_id || null,
          anonymousId: row.anonymous_id || null,
          eventVersion: Number(row.event_version || 1),
          occurredAt: row.occurred_at,
          properties: sanitizeAnalyticsProperties(parsedProps, safeEventName),
          idempotencyKey: row.idempotency_key || null,
          createdAt: row.created_at,
        };
      });

      return {
        events,
        total,
        limit,
        offset,
        hasMore: offset + events.length < total,
      };
    },

    getFunnelSummary: async (options: { startDate?: string; endDate?: string } = {}): Promise<AnalyticsFunnelSummary> => {
      const conditions: string[] = [];
      const params: Array<string> = [];

      if (options.startDate) {
        conditions.push('occurred_at >= ?');
        params.push(options.startDate);
      }
      if (options.endDate) {
        conditions.push('occurred_at <= ?');
        params.push(options.endDate);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const stages = createEmptyFunnelStages();

      const stageRows = this.db
        .prepare(`
          SELECT event_name, COUNT(*) as event_count, COUNT(DISTINCT user_id) as unique_users
          FROM analytics_events
          ${whereClause}
          GROUP BY event_name
        `)
        .all(...params) as Array<{ event_name: string; event_count: number; unique_users: number }>;

      for (const row of stageRows) {
        if (!isValidAnalyticsEventName(row.event_name)) continue;
        stages[row.event_name] = {
          eventCount: Number(row.event_count || 0),
          uniqueUsers: Number(row.unique_users || 0),
        };
      }

      const dailyRows = this.db
        .prepare(`
          SELECT substr(occurred_at, 1, 10) as day, event_name, COUNT(*) as event_count, COUNT(DISTINCT user_id) as unique_users
          FROM analytics_events
          ${whereClause}
          GROUP BY day, event_name
          ORDER BY day ASC
        `)
        .all(...params) as Array<{ day: string; event_name: string; event_count: number; unique_users: number }>;

      const dailyMap = new Map<string, AnalyticsFunnelDailyEntry>();
      for (const row of dailyRows) {
        if (!row.day || !isValidAnalyticsEventName(row.event_name)) continue;
        let entry = dailyMap.get(row.day);
        if (!entry) {
          entry = createEmptyDailyEntry(row.day);
          dailyMap.set(row.day, entry);
        }
        entry[row.event_name] = {
          eventCount: Number(row.event_count || 0),
          uniqueUsers: Number(row.unique_users || 0),
        };
      }

      const daily = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));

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

/**
 * Migration helper to safely transition existing JSON file store into SQLite
 */
export function migrateJsonToSqlite(jsonFilePath: string, sqliteDb: SqliteStorageRepository): {
  migratedUsers: number;
  migratedScans: number;
  migratedReports: number;
  migratedSubscriptions: number;
  migratedUploads: number;
  backupPath: string;
} {
  if (!fs.existsSync(jsonFilePath)) {
    return {
      migratedUsers: 0,
      migratedScans: 0,
      migratedReports: 0,
      migratedSubscriptions: 0,
      migratedUploads: 0,
      backupPath: ''
    };
  }

  const raw = fs.readFileSync(jsonFilePath, 'utf-8');
  const data = JSON.parse(raw);

  // Create timestamped backup
  const backupPath = `${jsonFilePath}.${Date.now()}.bak`;
  fs.copyFileSync(jsonFilePath, backupPath);

  let migratedUsers = 0;
  let migratedScans = 0;
  let migratedReports = 0;
  let migratedSubscriptions = 0;
  let migratedUploads = 0;

  const db = sqliteDb.db;
  db.exec('BEGIN IMMEDIATE;');
  try {
    // 1. Users
    if (data.users && typeof data.users === 'object') {
      const userStmt = db.prepare(`
        INSERT INTO users (id, email, plan, credits_remaining, credits_used_total, total_scans_count, created_at, password_hash, salt, free_trial_claimed, stripe_customer_id, subscription_id, subscription_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(email) DO UPDATE SET 
          credits_remaining = excluded.credits_remaining,
          credits_used_total = excluded.credits_used_total,
          free_trial_claimed = excluded.free_trial_claimed
      `);

      for (const u of Object.values<any>(data.users)) {
        if (!u || !u.id || !u.email) continue;
        userStmt.run(
          u.id,
          u.email.toLowerCase(),
          u.plan || 'free',
          u.creditsRemaining ?? 10,
          u.creditsUsedTotal ?? 0,
          u.totalScansCount ?? 0,
          u.createdAt || new Date().toISOString(),
          u.passwordHash || null,
          u.salt || null,
          u.freeTrialClaimed ? 1 : 0,
          u.stripeCustomerId || null,
          u.subscriptionId || null,
          u.subscriptionStatus || null
        );
        migratedUsers++;
      }
    }

    // 2. Uploads
    if (data.uploads && typeof data.uploads === 'object') {
      const uploadStmt = db.prepare(`
        INSERT INTO uploads (file_id, user_id, filename, file_path, file_size, type, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_id) DO NOTHING
      `);
      for (const up of Object.values<any>(data.uploads)) {
        if (!up || !up.fileId) continue;
        try {
          uploadStmt.run(up.fileId, up.userId, up.filename, up.filePath, up.fileSize || 0, up.type || 'video', up.createdAt || new Date().toISOString());
          migratedUploads++;
        } catch {}
      }
    }

    // 3. Scans
    if (data.scans && typeof data.scans === 'object') {
      const scanStmt = db.prepare(`
        INSERT INTO scans (
          id, user_id, video_title, video_description, video_tags_json, video_filename, video_path,
          thumbnail_path, thumbnail_filename, thumbnail_metadata_json, proxy_path, scan_mode,
          status, current_stage, completed_stages_json, credits_used, credits_deducted,
          credits_refunded, credits_refunded_amount, metadata_json, benchmark_metrics_json,
          error, parent_scan_id, is_rescan, created_at, completed_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?
        )
        ON CONFLICT(id) DO NOTHING
      `);

      for (const s of Object.values<any>(data.scans)) {
        if (!s || !s.id || !s.userId) continue;
        try {
          scanStmt.run(
            s.id,
            s.userId,
            s.videoTitle || 'Untitled Scan',
            s.videoDescription || null,
            s.videoTags ? JSON.stringify(s.videoTags) : null,
            s.videoFilename || 'video.mp4',
            s.videoPath || '',
            s.thumbnailPath || null,
            s.thumbnailFilename || null,
            s.thumbnailMetadata ? JSON.stringify(s.thumbnailMetadata) : null,
            s.proxyPath || null,
            s.scanMode || 'standard',
            s.status || 'COMPLETED',
            s.currentStage || 'Risk report',
            JSON.stringify(s.completedStages || ['Upload', 'Risk report']),
            s.creditsUsed || 0,
            s.creditsDeducted || 0,
            s.creditsRefunded ? 1 : 0,
            s.creditsRefundedAmount || 0,
            s.metadata ? JSON.stringify(s.metadata) : null,
            null,
            s.error || null,
            s.parentScanId || null,
            s.isRescan ? 1 : 0,
            s.createdAt || new Date().toISOString(),
            s.completedAt || null
          );
          migratedScans++;
        } catch {}
      }
    }

    // 4. Reports
    if (data.reports && typeof data.reports === 'object') {
      const repStmt = db.prepare(`
        INSERT INTO reports (scan_id, data_json, created_at)
        VALUES (?, ?, ?)
        ON CONFLICT(scan_id) DO NOTHING
      `);
      for (const [sId, rep] of Object.entries<any>(data.reports)) {
        if (!rep) continue;
        try {
          repStmt.run(sId, JSON.stringify(rep), new Date().toISOString());
          migratedReports++;
        } catch {}
      }
    }

    // 5. Subscriptions
    if (data.subscriptions && typeof data.subscriptions === 'object') {
      const subStmt = db.prepare(`
        INSERT INTO subscriptions (id, user_id, plan_id, status, current_period_end, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO NOTHING
      `);
      for (const sub of Object.values<any>(data.subscriptions)) {
        if (!sub || !sub.id) continue;
        try {
          subStmt.run(sub.id, sub.userId, sub.planId, sub.status, sub.currentPeriodEnd || null, sub.createdAt || new Date().toISOString(), sub.updatedAt || new Date().toISOString());
          migratedSubscriptions++;
        } catch {}
      }
    }
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  return {
    migratedUsers,
    migratedScans,
    migratedReports,
    migratedSubscriptions,
    migratedUploads,
    backupPath
  };
}
