import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  canonicalizeDatabaseTarget,
  isTargetingProduction,
} from '../storage/testIsolation';
import { SqliteStorageRepository } from '../storage/sqliteStorage';

export const VIDEORISK_SQLITE_BACKUP_FILENAME_REGEX =
  /^videorisk_backup_(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)_([a-f0-9]{8})\.db$/;

export const VIDEORISK_MEMORY_BACKUP_FILENAME_REGEX =
  /^videorisk_mem_backup_(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)_([a-f0-9]{8})\.json$/;

export const MIN_COMPATIBLE_MIGRATION_VERSION = 16;

export const REQUIRED_BACKUP_SCHEMA_TABLES: readonly string[] = [
  'schema_migrations',
  'users',
  'sessions',
  'password_resets',
  'rate_limits',
  'uploads',
  'channel_profiles',
  'scans',
  'job_queue',
  'reports',
  'evidence',
  'comparisons',
  'usage_ledger',
  'webhook_events',
  'subscriptions',
  'credit_transactions',
  'channel_intelligence',
  'stripe_payments',
  'stripe_refunds',
  'analytics_events',
  'billing_audit_archive',
  'video_fingerprints',
  'detection_history',
  'policy_versions',
  'outcome_feedback',
];

const SQLITE_MAGIC_HEADER = Buffer.from('SQLite format 3\0', 'utf8');

export type BackupType = 'sqlite_vacuum_into' | 'memory_json_snapshot' | 'unknown';
export type BackupSource = 'videorisk_sqlite' | 'videorisk_memory' | 'unrecognized';
export type BackupIntegrityStatus =
  | 'VERIFIED'
  | 'FAILED'
  | 'UNVERIFIED'
  | 'SKIPPED_NON_BACKUP'
  | 'REJECTED_SYMLINK';

export type BackupVerificationErrorCode =
  | 'BACKUP_DIR_MISSING'
  | 'BACKUP_DIR_SYMLINK'
  | 'BACKUP_DIR_NOT_DIRECTORY'
  | 'INVALID_BACKUP_DIR'
  | 'INVALID_BACKUP_PATH'
  | 'BACKUP_FILE_MISSING'
  | 'SYMLINK_REJECTED'
  | 'NON_REGULAR_FILE'
  | 'INVALID_BACKUP_FILENAME'
  | 'OUTSIDE_BACKUP_DIRECTORY'
  | 'TARGETS_ACTIVE_OR_PRODUCTION_DB'
  | 'EMPTY_FILE'
  | 'CORRUPT_SQLITE'
  | 'INTEGRITY_CHECK_FAILED'
  | 'FOREIGN_KEY_VIOLATION'
  | 'MISSING_REQUIRED_TABLES'
  | 'INCOMPATIBLE_MIGRATION'
  | 'INVALID_JSON_BACKUP'
  | 'IO_OR_PERMISSION_ERROR'
  | 'VERIFICATION_SKIPPED';

export interface ParsedBackupFilename {
  isValidVideoRiskBackup: boolean;
  backupType: BackupType;
  source: BackupSource;
  parsedTimestampIso: string | null;
  parsedTimestampMs: number | null;
  uniqueSuffix: string | null;
}

export interface BackupVerificationResult {
  valid: boolean;
  integrityStatus: BackupIntegrityStatus;
  errorCode: BackupVerificationErrorCode | null;
  backupType: BackupType;
  source: BackupSource;
  sizeBytes: number;
  maxMigrationVersion: number | null;
  recordCounts: Record<string, number> | null;
}

export interface BackupInventoryEntry {
  filename: string;
  backupPath: string;
  createdTimestamp: string;
  createdAtMs: number;
  sizeBytes: number;
  integrityStatus: BackupIntegrityStatus;
  backupType: BackupType;
  source: BackupSource;
  verificationErrorCode: BackupVerificationErrorCode | null;
  maxMigrationVersion: number | null;
  isSymlink: boolean;
  isRegularFile: boolean;
  matchesNamingConvention: boolean;
}

export interface BackupInventoryResult {
  backupDir: string;
  exists: boolean;
  isSafeDirectory: boolean;
  errorCode: BackupVerificationErrorCode | null;
  scannedAt: string;
  entries: BackupInventoryEntry[];
  summary: {
    totalEntries: number;
    verifiedCount: number;
    failedCount: number;
    unverifiedCount: number;
    skippedNonBackupCount: number;
    rejectedSymlinkCount: number;
    totalVerifiedBytes: number;
  };
}

export type RotationDecision = 'RETAIN' | 'ROTATE_ELIGIBLE' | 'PROTECTED' | 'EXCLUDED';

export type RotationReasonCode =
  | 'LATEST_VERIFIED_RECOVERY_POINT'
  | 'WITHIN_KEEP_AND_AGE_POLICY'
  | 'EXCEEDS_MAX_BACKUP_COUNT'
  | 'EXCEEDS_MAX_BACKUP_AGE'
  | 'EXCEEDS_COUNT_AND_AGE'
  | 'PROTECTED_MINIMUM_RECOVERY_POINT'
  | 'PROTECTED_UNVERIFIED_OR_FAILED'
  | 'PROTECTED_SYMLINK'
  | 'PROTECTED_NON_BACKUP_FILE'
  | 'PROTECTED_OUTSIDE_BACKUP_DIR'
  | 'PROTECTED_ACTIVE_OR_PROD_DB'
  | 'PROTECTED_NON_SQLITE_SNAPSHOT';

export interface BackupRotationPlanItem {
  filename: string;
  backupPath: string;
  createdTimestamp: string;
  sizeBytes: number;
  integrityStatus: BackupIntegrityStatus;
  backupType: BackupType;
  source: BackupSource;
  verificationErrorCode: BackupVerificationErrorCode | null;
  decision: RotationDecision;
  reasonCode: RotationReasonCode;
}

export interface BackupRotationPlanOptions {
  backupDir: string;
  maxBackupsToKeep?: number;
  maxAgeMs?: number;
  maxAgeHours?: number;
  maxAgeDays?: number;
  minRecoveryPoints?: number;
  dryRun?: boolean;
  nowMs?: number;
  activeDbPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface BackupRotationPlanResult {
  dryRun: boolean;
  executionDisabled: true;
  deletedCount: 0;
  backupDir: string;
  directorySafe: boolean;
  errorCode: BackupVerificationErrorCode | null;
  evaluatedAt: string;
  policy: {
    requestedMaxBackupsToKeep: number | null;
    effectiveMinRecoveryPoints: number;
    effectiveMaxAgeMs: number | null;
  };
  retainedBackups: BackupRotationPlanItem[];
  candidatesToRotate: BackupRotationPlanItem[];
  protectedEntries: BackupRotationPlanItem[];
  estimatedReclaimBytes: number;
  summary: {
    totalEvaluated: number;
    verifiedTotal: number;
    retainedCount: number;
    rotateCandidateCount: number;
    protectedCount: number;
    estimatedReclaimBytes: number;
  };
}

export interface RecoveryVerificationOptions {
  backupPath: string;
  sourceStorage?: SqliteStorageRepository;
  expectedRecordCounts?: Partial<Record<string, number>>;
  verifyRestoredRepo?: (restoredStorage: SqliteStorageRepository) => Promise<void> | void;
  activeDbPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface RecoveryVerificationResult {
  verified: boolean;
  backupPath: string;
  isolatedRestorePath: string;
  cleanedUpIsolatedArtifacts: boolean;
  integrityCheckPassed: boolean;
  foreignKeyCheckPassed: boolean;
  requiredTablesPresent: boolean;
  migrationCompatible: boolean;
  maxMigrationVersion: number;
  recordCounts: Record<string, number>;
  recordCountComparisons: Array<{
    table: string;
    expected: number;
    actual: number;
    matched: boolean;
  }>;
}

function containsUnsafeControlChars(val: string): boolean {
  return /[\0\r\n]/.test(val);
}

function convertBackupFilenameTimestampToIso(rawTs: string): string | null {
  // Format: YYYY-MM-DDTHH-MM-SS-mmmZ -> YYYY-MM-DDTHH:MM:SS.mmmZ
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(rawTs);
  if (!match) return null;
  const iso = `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`;
  const parsedMs = Date.parse(iso);
  if (!Number.isFinite(parsedMs)) return null;
  return new Date(parsedMs).toISOString();
}

export function parseBackupFilename(filename: string): ParsedBackupFilename {
  if (!filename || typeof filename !== 'string') {
    return {
      isValidVideoRiskBackup: false,
      backupType: 'unknown',
      source: 'unrecognized',
      parsedTimestampIso: null,
      parsedTimestampMs: null,
      uniqueSuffix: null,
    };
  }

  const sqliteMatch = VIDEORISK_SQLITE_BACKUP_FILENAME_REGEX.exec(filename);
  if (sqliteMatch) {
    const iso = convertBackupFilenameTimestampToIso(sqliteMatch[1]);
    if (iso) {
      return {
        isValidVideoRiskBackup: true,
        backupType: 'sqlite_vacuum_into',
        source: 'videorisk_sqlite',
        parsedTimestampIso: iso,
        parsedTimestampMs: Date.parse(iso),
        uniqueSuffix: sqliteMatch[2],
      };
    }
  }

  const memMatch = VIDEORISK_MEMORY_BACKUP_FILENAME_REGEX.exec(filename);
  if (memMatch) {
    const iso = convertBackupFilenameTimestampToIso(memMatch[1]);
    if (iso) {
      return {
        isValidVideoRiskBackup: true,
        backupType: 'memory_json_snapshot',
        source: 'videorisk_memory',
        parsedTimestampIso: iso,
        parsedTimestampMs: Date.parse(iso),
        uniqueSuffix: memMatch[2],
      };
    }
  }

  return {
    isValidVideoRiskBackup: false,
    backupType: 'unknown',
    source: 'unrecognized',
    parsedTimestampIso: null,
    parsedTimestampMs: null,
    uniqueSuffix: null,
  };
}

function validateBackupDirectory(
  backupDir: string
): {
  resolvedDir: string;
  realDir: string | null;
  exists: boolean;
  isSafeDirectory: boolean;
  errorCode: BackupVerificationErrorCode | null;
} {
  if (!backupDir || typeof backupDir !== 'string' || backupDir.trim() === '') {
    return {
      resolvedDir: '',
      realDir: null,
      exists: false,
      isSafeDirectory: false,
      errorCode: 'INVALID_BACKUP_DIR',
    };
  }
  if (containsUnsafeControlChars(backupDir)) {
    return {
      resolvedDir: '',
      realDir: null,
      exists: false,
      isSafeDirectory: false,
      errorCode: 'INVALID_BACKUP_DIR',
    };
  }

  const resolvedDir = path.resolve(backupDir.trim());
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(resolvedDir);
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      return {
        resolvedDir,
        realDir: null,
        exists: false,
        isSafeDirectory: false,
        errorCode: 'BACKUP_DIR_MISSING',
      };
    }
    return {
      resolvedDir,
      realDir: null,
      exists: false,
      isSafeDirectory: false,
      errorCode: 'IO_OR_PERMISSION_ERROR',
    };
  }

  if (lstat.isSymbolicLink()) {
    return {
      resolvedDir,
      realDir: null,
      exists: true,
      isSafeDirectory: false,
      errorCode: 'BACKUP_DIR_SYMLINK',
    };
  }

  if (!lstat.isDirectory()) {
    return {
      resolvedDir,
      realDir: null,
      exists: true,
      isSafeDirectory: false,
      errorCode: 'BACKUP_DIR_NOT_DIRECTORY',
    };
  }

  try {
    const realDir = fs.realpathSync(resolvedDir);
    return {
      resolvedDir,
      realDir,
      exists: true,
      isSafeDirectory: true,
      errorCode: null,
    };
  } catch {
    return {
      resolvedDir,
      realDir: null,
      exists: true,
      isSafeDirectory: false,
      errorCode: 'IO_OR_PERMISSION_ERROR',
    };
  }
}

function isConfinedInsideDirectory(candidatePath: string, baseRealDir: string): boolean {
  const rel = path.relative(baseRealDir, candidatePath);
  return rel !== '' && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isActiveOrProductionPath(
  candidatePath: string,
  activeDbPath?: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (isTargetingProduction(candidatePath, env)) {
    return true;
  }
  if (activeDbPath && activeDbPath.trim() !== '') {
    try {
      const canonicalCandidate = canonicalizeDatabaseTarget(candidatePath);
      const canonicalActive = canonicalizeDatabaseTarget(activeDbPath);
      if (canonicalCandidate === canonicalActive) {
        return true;
      }
    } catch {
      if (path.resolve(candidatePath) === path.resolve(activeDbPath)) {
        return true;
      }
    }
  }
  return false;
}

function collectSqliteRecordCounts(db: DatabaseSync, existingTables: Set<string>): Record<string, number> {
  const countTable = (tbl: string): number => {
    if (!existingTables.has(tbl)) return 0;
    return Number((db.prepare(`SELECT COUNT(*) as c FROM ${tbl};`).get() as any)?.c || 0);
  };

  return {
    users: countTable('users'),
    sessions: countTable('sessions'),
    passwordResets: countTable('password_resets'),
    rateLimits: countTable('rate_limits'),
    uploads: countTable('uploads'),
    scans: countTable('scans'),
    jobQueue: countTable('job_queue'),
    reports: countTable('reports'),
    comparisons: countTable('comparisons'),
    usageLedger: countTable('usage_ledger'),
    subscriptions: countTable('subscriptions'),
    webhookEvents: countTable('webhook_events'),
    creditTransactions: countTable('credit_transactions'),
    stripePayments: countTable('stripe_payments'),
    stripeRefunds: countTable('stripe_refunds'),
    analyticsEvents: countTable('analytics_events'),
    evidence: countTable('evidence'),
    fingerprints: countTable('video_fingerprints'),
    detectionHistory: countTable('detection_history'),
    policyVersions: countTable('policy_versions'),
    outcomeFeedback: countTable('outcome_feedback'),
    channelProfiles: countTable('channel_profiles'),
    channelIntelligence: countTable('channel_intelligence'),
    billingAuditArchive: countTable('billing_audit_archive'),
  };
}

/**
 * Performs read-only, non-mutating integrity verification on a single backup file.
 * Never follows symbolic links, never modifies the backup file, and never logs DB contents or PII.
 */
export function verifyBackupIntegrity(
  backupPath: string,
  options: {
    requireNamingConvention?: boolean;
    expectedBaseDir?: string;
    activeDbPath?: string;
    env?: NodeJS.ProcessEnv;
  } = {}
): BackupVerificationResult {
  if (!backupPath || typeof backupPath !== 'string' || backupPath.trim() === '') {
    return {
      valid: false,
      integrityStatus: 'FAILED',
      errorCode: 'INVALID_BACKUP_PATH',
      backupType: 'unknown',
      source: 'unrecognized',
      sizeBytes: 0,
      maxMigrationVersion: null,
      recordCounts: null,
    };
  }
  if (containsUnsafeControlChars(backupPath)) {
    return {
      valid: false,
      integrityStatus: 'FAILED',
      errorCode: 'INVALID_BACKUP_PATH',
      backupType: 'unknown',
      source: 'unrecognized',
      sizeBytes: 0,
      maxMigrationVersion: null,
      recordCounts: null,
    };
  }

  const resolvedPath = path.resolve(backupPath.trim());
  const filename = path.basename(resolvedPath);
  const parsed = parseBackupFilename(filename);

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(resolvedPath);
  } catch (err: any) {
    return {
      valid: false,
      integrityStatus: 'FAILED',
      errorCode: err?.code === 'ENOENT' ? 'BACKUP_FILE_MISSING' : 'IO_OR_PERMISSION_ERROR',
      backupType: parsed.backupType,
      source: parsed.source,
      sizeBytes: 0,
      maxMigrationVersion: null,
      recordCounts: null,
    };
  }

  if (lstat.isSymbolicLink()) {
    return {
      valid: false,
      integrityStatus: 'REJECTED_SYMLINK',
      errorCode: 'SYMLINK_REJECTED',
      backupType: parsed.backupType,
      source: parsed.source,
      sizeBytes: 0,
      maxMigrationVersion: null,
      recordCounts: null,
    };
  }

  if (!lstat.isFile()) {
    return {
      valid: false,
      integrityStatus: 'SKIPPED_NON_BACKUP',
      errorCode: 'NON_REGULAR_FILE',
      backupType: parsed.backupType,
      source: parsed.source,
      sizeBytes: 0,
      maxMigrationVersion: null,
      recordCounts: null,
    };
  }

  if (options.expectedBaseDir) {
    try {
      const realBase = fs.realpathSync(path.resolve(options.expectedBaseDir));
      const realEntry = fs.realpathSync(resolvedPath);
      if (!isConfinedInsideDirectory(realEntry, realBase)) {
        return {
          valid: false,
          integrityStatus: 'FAILED',
          errorCode: 'OUTSIDE_BACKUP_DIRECTORY',
          backupType: parsed.backupType,
          source: parsed.source,
          sizeBytes: lstat.size,
          maxMigrationVersion: null,
          recordCounts: null,
        };
      }
    } catch {
      return {
        valid: false,
        integrityStatus: 'FAILED',
        errorCode: 'IO_OR_PERMISSION_ERROR',
        backupType: parsed.backupType,
        source: parsed.source,
        sizeBytes: lstat.size,
        maxMigrationVersion: null,
        recordCounts: null,
      };
    }
  }

  if (isActiveOrProductionPath(resolvedPath, options.activeDbPath, options.env)) {
    return {
      valid: false,
      integrityStatus: 'SKIPPED_NON_BACKUP',
      errorCode: 'TARGETS_ACTIVE_OR_PRODUCTION_DB',
      backupType: 'unknown',
      source: 'unrecognized',
      sizeBytes: lstat.size,
      maxMigrationVersion: null,
      recordCounts: null,
    };
  }

  if ((options.requireNamingConvention ?? true) && !parsed.isValidVideoRiskBackup) {
    return {
      valid: false,
      integrityStatus: 'SKIPPED_NON_BACKUP',
      errorCode: 'INVALID_BACKUP_FILENAME',
      backupType: parsed.backupType,
      source: parsed.source,
      sizeBytes: lstat.size,
      maxMigrationVersion: null,
      recordCounts: null,
    };
  }

  if (lstat.size <= 0) {
    return {
      valid: false,
      integrityStatus: 'FAILED',
      errorCode: 'EMPTY_FILE',
      backupType: parsed.backupType,
      source: parsed.source,
      sizeBytes: 0,
      maxMigrationVersion: null,
      recordCounts: null,
    };
  }

  if (parsed.backupType === 'memory_json_snapshot') {
    try {
      const raw = fs.readFileSync(resolvedPath, 'utf8');
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || Array.isArray(data) || !data.users || !data.scans) {
        return {
          valid: false,
          integrityStatus: 'FAILED',
          errorCode: 'INVALID_JSON_BACKUP',
          backupType: parsed.backupType,
          source: parsed.source,
          sizeBytes: lstat.size,
          maxMigrationVersion: null,
          recordCounts: null,
        };
      }
      return {
        valid: true,
        integrityStatus: 'VERIFIED',
        errorCode: null,
        backupType: parsed.backupType,
        source: parsed.source,
        sizeBytes: lstat.size,
        maxMigrationVersion: null,
        recordCounts: {
          users: Object.keys(data.users || {}).length,
          scans: Object.keys(data.scans || {}).length,
          reports: Object.keys(data.reports || {}).length,
        },
      };
    } catch {
      return {
        valid: false,
        integrityStatus: 'FAILED',
        errorCode: 'INVALID_JSON_BACKUP',
        backupType: parsed.backupType,
        source: parsed.source,
        sizeBytes: lstat.size,
        maxMigrationVersion: null,
        recordCounts: null,
      };
    }
  }

  // Verify SQLite magic header before opening DatabaseSync
  try {
    const fd = fs.openSync(resolvedPath, 'r');
    try {
      const headerBuf = Buffer.alloc(16);
      const bytesRead = fs.readSync(fd, headerBuf, 0, 16, 0);
      if (bytesRead < 16 || !headerBuf.equals(SQLITE_MAGIC_HEADER)) {
        return {
          valid: false,
          integrityStatus: 'FAILED',
          errorCode: 'CORRUPT_SQLITE',
          backupType: parsed.backupType === 'unknown' ? 'sqlite_vacuum_into' : parsed.backupType,
          source: parsed.source,
          sizeBytes: lstat.size,
          maxMigrationVersion: null,
          recordCounts: null,
        };
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return {
      valid: false,
      integrityStatus: 'FAILED',
      errorCode: 'IO_OR_PERMISSION_ERROR',
      backupType: parsed.backupType,
      source: parsed.source,
      sizeBytes: lstat.size,
      maxMigrationVersion: null,
      recordCounts: null,
    };
  }

  let verifyDb: DatabaseSync | null = null;
  try {
    verifyDb = new DatabaseSync(resolvedPath, { readOnly: true });

    const integrityRows = verifyDb.prepare('PRAGMA integrity_check;').all() as Array<{
      integrity_check?: string;
    }>;
    if (integrityRows.length !== 1 || integrityRows[0]?.integrity_check !== 'ok') {
      return {
        valid: false,
        integrityStatus: 'FAILED',
        errorCode: 'INTEGRITY_CHECK_FAILED',
        backupType: parsed.backupType === 'unknown' ? 'sqlite_vacuum_into' : parsed.backupType,
        source: parsed.source,
        sizeBytes: lstat.size,
        maxMigrationVersion: null,
        recordCounts: null,
      };
    }

    const existingTableRows = verifyDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table';")
      .all() as Array<{ name: string }>;
    const existingTables = new Set(existingTableRows.map((r) => r.name));
    const missingTables = REQUIRED_BACKUP_SCHEMA_TABLES.filter((t) => !existingTables.has(t));
    if (missingTables.length > 0) {
      return {
        valid: false,
        integrityStatus: 'FAILED',
        errorCode: 'MISSING_REQUIRED_TABLES',
        backupType: parsed.backupType === 'unknown' ? 'sqlite_vacuum_into' : parsed.backupType,
        source: parsed.source,
        sizeBytes: lstat.size,
        maxMigrationVersion: null,
        recordCounts: null,
      };
    }

    const migRow = verifyDb
      .prepare('SELECT MAX(version) as maxVersion FROM schema_migrations;')
      .get() as { maxVersion?: number } | undefined;
    const maxMigrationVersion = Number(migRow?.maxVersion ?? 0);
    if (!Number.isInteger(maxMigrationVersion) || maxMigrationVersion < MIN_COMPATIBLE_MIGRATION_VERSION) {
      return {
        valid: false,
        integrityStatus: 'FAILED',
        errorCode: 'INCOMPATIBLE_MIGRATION',
        backupType: parsed.backupType === 'unknown' ? 'sqlite_vacuum_into' : parsed.backupType,
        source: parsed.source,
        sizeBytes: lstat.size,
        maxMigrationVersion: Number.isFinite(maxMigrationVersion) ? maxMigrationVersion : null,
        recordCounts: null,
      };
    }

    verifyDb.exec('PRAGMA foreign_keys = ON;');
    const fkViolations = verifyDb.prepare('PRAGMA foreign_key_check;').all() as any[];
    if (fkViolations.length > 0) {
      return {
        valid: false,
        integrityStatus: 'FAILED',
        errorCode: 'FOREIGN_KEY_VIOLATION',
        backupType: parsed.backupType === 'unknown' ? 'sqlite_vacuum_into' : parsed.backupType,
        source: parsed.source,
        sizeBytes: lstat.size,
        maxMigrationVersion,
        recordCounts: null,
      };
    }

    const recordCounts = collectSqliteRecordCounts(verifyDb, existingTables);
    return {
      valid: true,
      integrityStatus: 'VERIFIED',
      errorCode: null,
      backupType: parsed.backupType === 'unknown' ? 'sqlite_vacuum_into' : parsed.backupType,
      source: parsed.source,
      sizeBytes: lstat.size,
      maxMigrationVersion,
      recordCounts,
    };
  } catch {
    return {
      valid: false,
      integrityStatus: 'FAILED',
      errorCode: 'CORRUPT_SQLITE',
      backupType: parsed.backupType === 'unknown' ? 'sqlite_vacuum_into' : parsed.backupType,
      source: parsed.source,
      sizeBytes: lstat.size,
      maxMigrationVersion: null,
      recordCounts: null,
    };
  } finally {
    if (verifyDb) {
      try {
        verifyDb.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Inspects a designated backup directory and builds a safe, PII-free Backup Inventory.
 * Uses lstatSync on directory and every entry to guarantee symlinks are never followed.
 */
export function getBackupInventory(
  backupDir: string,
  options: {
    verifyIntegrity?: boolean;
    activeDbPath?: string;
    env?: NodeJS.ProcessEnv;
  } = {}
): BackupInventoryResult {
  const scannedAt = new Date().toISOString();
  const dirCheck = validateBackupDirectory(backupDir);

  if (!dirCheck.exists || !dirCheck.isSafeDirectory || !dirCheck.realDir) {
    return {
      backupDir: dirCheck.resolvedDir || String(backupDir ?? ''),
      exists: dirCheck.exists,
      isSafeDirectory: false,
      errorCode: dirCheck.errorCode,
      scannedAt,
      entries: [],
      summary: {
        totalEntries: 0,
        verifiedCount: 0,
        failedCount: 0,
        unverifiedCount: 0,
        skippedNonBackupCount: 0,
        rejectedSymlinkCount: 0,
        totalVerifiedBytes: 0,
      },
    };
  }

  const shouldVerify = options.verifyIntegrity !== false;
  const rawNames = fs.readdirSync(dirCheck.realDir);
  const entries: BackupInventoryEntry[] = [];

  for (const name of rawNames) {
    const entryPath = path.join(dirCheck.realDir, name);
    const parsed = parseBackupFilename(name);

    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(entryPath);
    } catch {
      entries.push({
        filename: name,
        backupPath: entryPath,
        createdTimestamp: parsed.parsedTimestampIso || scannedAt,
        createdAtMs: parsed.parsedTimestampMs ?? 0,
        sizeBytes: 0,
        integrityStatus: 'FAILED',
        backupType: parsed.backupType,
        source: parsed.source,
        verificationErrorCode: 'IO_OR_PERMISSION_ERROR',
        maxMigrationVersion: null,
        isSymlink: false,
        isRegularFile: false,
        matchesNamingConvention: parsed.isValidVideoRiskBackup,
      });
      continue;
    }

    if (lstat.isSymbolicLink()) {
      entries.push({
        filename: name,
        backupPath: entryPath,
        createdTimestamp: parsed.parsedTimestampIso || new Date(lstat.mtimeMs).toISOString(),
        createdAtMs: parsed.parsedTimestampMs ?? lstat.mtimeMs,
        sizeBytes: 0,
        integrityStatus: 'REJECTED_SYMLINK',
        backupType: parsed.backupType,
        source: parsed.source,
        verificationErrorCode: 'SYMLINK_REJECTED',
        maxMigrationVersion: null,
        isSymlink: true,
        isRegularFile: false,
        matchesNamingConvention: parsed.isValidVideoRiskBackup,
      });
      continue;
    }

    const fallbackCreatedMs =
      Number.isFinite(lstat.birthtimeMs) && lstat.birthtimeMs > 0 ? lstat.birthtimeMs : lstat.mtimeMs;
    const createdAtMs = parsed.parsedTimestampMs ?? fallbackCreatedMs;
    const createdTimestamp = parsed.parsedTimestampIso ?? new Date(createdAtMs).toISOString();

    if (!lstat.isFile()) {
      entries.push({
        filename: name,
        backupPath: entryPath,
        createdTimestamp,
        createdAtMs,
        sizeBytes: 0,
        integrityStatus: 'SKIPPED_NON_BACKUP',
        backupType: 'unknown',
        source: 'unrecognized',
        verificationErrorCode: 'NON_REGULAR_FILE',
        maxMigrationVersion: null,
        isSymlink: false,
        isRegularFile: false,
        matchesNamingConvention: false,
      });
      continue;
    }

    if (isActiveOrProductionPath(entryPath, options.activeDbPath, options.env)) {
      entries.push({
        filename: name,
        backupPath: entryPath,
        createdTimestamp,
        createdAtMs,
        sizeBytes: lstat.size,
        integrityStatus: 'SKIPPED_NON_BACKUP',
        backupType: 'unknown',
        source: 'unrecognized',
        verificationErrorCode: 'TARGETS_ACTIVE_OR_PRODUCTION_DB',
        maxMigrationVersion: null,
        isSymlink: false,
        isRegularFile: true,
        matchesNamingConvention: false,
      });
      continue;
    }

    if (!parsed.isValidVideoRiskBackup) {
      entries.push({
        filename: name,
        backupPath: entryPath,
        createdTimestamp,
        createdAtMs,
        sizeBytes: lstat.size,
        integrityStatus: 'SKIPPED_NON_BACKUP',
        backupType: 'unknown',
        source: 'unrecognized',
        verificationErrorCode: 'INVALID_BACKUP_FILENAME',
        maxMigrationVersion: null,
        isSymlink: false,
        isRegularFile: true,
        matchesNamingConvention: false,
      });
      continue;
    }

    if (!shouldVerify) {
      entries.push({
        filename: name,
        backupPath: entryPath,
        createdTimestamp,
        createdAtMs,
        sizeBytes: lstat.size,
        integrityStatus: 'UNVERIFIED',
        backupType: parsed.backupType,
        source: parsed.source,
        verificationErrorCode: 'VERIFICATION_SKIPPED',
        maxMigrationVersion: null,
        isSymlink: false,
        isRegularFile: true,
        matchesNamingConvention: true,
      });
      continue;
    }

    const verification = verifyBackupIntegrity(entryPath, {
      requireNamingConvention: true,
      expectedBaseDir: dirCheck.realDir,
      activeDbPath: options.activeDbPath,
      env: options.env,
    });

    entries.push({
      filename: name,
      backupPath: entryPath,
      createdTimestamp,
      createdAtMs,
      sizeBytes: lstat.size,
      integrityStatus: verification.integrityStatus,
      backupType: verification.backupType,
      source: verification.source,
      verificationErrorCode: verification.errorCode,
      maxMigrationVersion: verification.maxMigrationVersion,
      isSymlink: false,
      isRegularFile: true,
      matchesNamingConvention: true,
    });
  }

  // Sort newest first, deterministic tie-breaker on filename descending
  entries.sort((a, b) => b.createdAtMs - a.createdAtMs || b.filename.localeCompare(a.filename));

  let verifiedCount = 0;
  let failedCount = 0;
  let unverifiedCount = 0;
  let skippedNonBackupCount = 0;
  let rejectedSymlinkCount = 0;
  let totalVerifiedBytes = 0;

  for (const entry of entries) {
    if (entry.integrityStatus === 'VERIFIED') {
      verifiedCount++;
      totalVerifiedBytes += entry.sizeBytes;
    } else if (entry.integrityStatus === 'FAILED') {
      failedCount++;
    } else if (entry.integrityStatus === 'UNVERIFIED') {
      unverifiedCount++;
    } else if (entry.integrityStatus === 'REJECTED_SYMLINK') {
      rejectedSymlinkCount++;
    } else {
      skippedNonBackupCount++;
    }
  }

  return {
    backupDir: dirCheck.realDir,
    exists: true,
    isSafeDirectory: true,
    errorCode: null,
    scannedAt,
    entries,
    summary: {
      totalEntries: entries.length,
      verifiedCount,
      failedCount,
      unverifiedCount,
      skippedNonBackupCount,
      rejectedSymlinkCount,
      totalVerifiedBytes,
    },
  };
}

/**
 * Computes a safe Backup Rotation Plan without deleting any files.
 *
 * Security invariants enforced:
 * - `dryRun` defaults to `true`. Destructive execution is permanently disabled by default;
 *   passing `dryRun: false` fails closed with `ROTATION_EXECUTION_DISABLED`.
 * - Never selects unverified or failed backups for deletion.
 * - Never selects the latest verified backup or leaves zero recovery points.
 * - Never follows symlinks or selects symlinks/non-backup files/files outside `backupDir`.
 * - Never touches active databases, WAL/SHM files, or production database paths.
 */
export function planBackupRotation(
  options: BackupRotationPlanOptions
): BackupRotationPlanResult {
  if (options.dryRun === false) {
    throw new Error(
      'ROTATION_EXECUTION_DISABLED: Destructive backup deletion is disabled by default; only dry-run rotation planning is permitted.'
    );
  }

  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
    ? options.nowMs
    : Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();

  let effectiveMaxAgeMs: number | null = null;
  if (typeof options.maxAgeMs === 'number' && Number.isFinite(options.maxAgeMs) && options.maxAgeMs > 0) {
    effectiveMaxAgeMs = options.maxAgeMs;
  } else if (
    typeof options.maxAgeHours === 'number' &&
    Number.isFinite(options.maxAgeHours) &&
    options.maxAgeHours > 0
  ) {
    effectiveMaxAgeMs = options.maxAgeHours * 60 * 60 * 1000;
  } else if (
    typeof options.maxAgeDays === 'number' &&
    Number.isFinite(options.maxAgeDays) &&
    options.maxAgeDays > 0
  ) {
    effectiveMaxAgeMs = options.maxAgeDays * 24 * 60 * 60 * 1000;
  }

  const requestedMaxBackupsToKeep =
    typeof options.maxBackupsToKeep === 'number' && Number.isFinite(options.maxBackupsToKeep)
      ? Math.trunc(options.maxBackupsToKeep)
      : null;

  const effectiveMinRecoveryPoints = Math.max(
    1,
    typeof options.minRecoveryPoints === 'number' && Number.isFinite(options.minRecoveryPoints)
      ? Math.trunc(options.minRecoveryPoints)
      : 1
  );

  const inventory = getBackupInventory(options.backupDir, {
    verifyIntegrity: true,
    activeDbPath: options.activeDbPath,
    env: options.env,
  });

  if (!inventory.exists || !inventory.isSafeDirectory) {
    return {
      dryRun: true,
      executionDisabled: true,
      deletedCount: 0,
      backupDir: inventory.backupDir,
      directorySafe: false,
      errorCode: inventory.errorCode,
      evaluatedAt,
      policy: {
        requestedMaxBackupsToKeep,
        effectiveMinRecoveryPoints,
        effectiveMaxAgeMs,
      },
      retainedBackups: [],
      candidatesToRotate: [],
      protectedEntries: [],
      estimatedReclaimBytes: 0,
      summary: {
        totalEvaluated: 0,
        verifiedTotal: 0,
        retainedCount: 0,
        rotateCandidateCount: 0,
        protectedCount: 0,
        estimatedReclaimBytes: 0,
      },
    };
  }

  const retainedBackups: BackupRotationPlanItem[] = [];
  const candidatesToRotate: BackupRotationPlanItem[] = [];
  const protectedEntries: BackupRotationPlanItem[] = [];

  const eligibleVerifiedSqlite: BackupInventoryEntry[] = [];

  for (const entry of inventory.entries) {
    if (entry.isSymlink || entry.integrityStatus === 'REJECTED_SYMLINK') {
      protectedEntries.push({
        filename: entry.filename,
        backupPath: entry.backupPath,
        createdTimestamp: entry.createdTimestamp,
        sizeBytes: entry.sizeBytes,
        integrityStatus: entry.integrityStatus,
        backupType: entry.backupType,
        source: entry.source,
        verificationErrorCode: entry.verificationErrorCode,
        decision: 'EXCLUDED',
        reasonCode: 'PROTECTED_SYMLINK',
      });
      continue;
    }

    if (entry.verificationErrorCode === 'TARGETS_ACTIVE_OR_PRODUCTION_DB') {
      protectedEntries.push({
        filename: entry.filename,
        backupPath: entry.backupPath,
        createdTimestamp: entry.createdTimestamp,
        sizeBytes: entry.sizeBytes,
        integrityStatus: entry.integrityStatus,
        backupType: entry.backupType,
        source: entry.source,
        verificationErrorCode: entry.verificationErrorCode,
        decision: 'EXCLUDED',
        reasonCode: 'PROTECTED_ACTIVE_OR_PROD_DB',
      });
      continue;
    }

    if (!entry.isRegularFile || !entry.matchesNamingConvention) {
      protectedEntries.push({
        filename: entry.filename,
        backupPath: entry.backupPath,
        createdTimestamp: entry.createdTimestamp,
        sizeBytes: entry.sizeBytes,
        integrityStatus: entry.integrityStatus,
        backupType: entry.backupType,
        source: entry.source,
        verificationErrorCode: entry.verificationErrorCode,
        decision: 'EXCLUDED',
        reasonCode: 'PROTECTED_NON_BACKUP_FILE',
      });
      continue;
    }

    if (entry.integrityStatus !== 'VERIFIED') {
      protectedEntries.push({
        filename: entry.filename,
        backupPath: entry.backupPath,
        createdTimestamp: entry.createdTimestamp,
        sizeBytes: entry.sizeBytes,
        integrityStatus: entry.integrityStatus,
        backupType: entry.backupType,
        source: entry.source,
        verificationErrorCode: entry.verificationErrorCode,
        decision: 'PROTECTED',
        reasonCode: 'PROTECTED_UNVERIFIED_OR_FAILED',
      });
      continue;
    }

    if (entry.backupType !== 'sqlite_vacuum_into') {
      protectedEntries.push({
        filename: entry.filename,
        backupPath: entry.backupPath,
        createdTimestamp: entry.createdTimestamp,
        sizeBytes: entry.sizeBytes,
        integrityStatus: entry.integrityStatus,
        backupType: entry.backupType,
        source: entry.source,
        verificationErrorCode: entry.verificationErrorCode,
        decision: 'PROTECTED',
        reasonCode: 'PROTECTED_NON_SQLITE_SNAPSHOT',
      });
      continue;
    }

    if (!isConfinedInsideDirectory(entry.backupPath, inventory.backupDir)) {
      protectedEntries.push({
        filename: entry.filename,
        backupPath: entry.backupPath,
        createdTimestamp: entry.createdTimestamp,
        sizeBytes: entry.sizeBytes,
        integrityStatus: entry.integrityStatus,
        backupType: entry.backupType,
        source: entry.source,
        verificationErrorCode: 'OUTSIDE_BACKUP_DIRECTORY',
        decision: 'EXCLUDED',
        reasonCode: 'PROTECTED_OUTSIDE_BACKUP_DIR',
      });
      continue;
    }

    eligibleVerifiedSqlite.push(entry);
  }

  // Already sorted newest-first by inventory, enforce deterministic sort here too
  eligibleVerifiedSqlite.sort(
    (a, b) => b.createdAtMs - a.createdAtMs || b.filename.localeCompare(a.filename)
  );

  const effectiveKeepFloor =
    requestedMaxBackupsToKeep !== null
      ? Math.max(effectiveMinRecoveryPoints, requestedMaxBackupsToKeep)
      : null;

  for (let i = 0; i < eligibleVerifiedSqlite.length; i++) {
    const entry = eligibleVerifiedSqlite[i];
    const baseItem = {
      filename: entry.filename,
      backupPath: entry.backupPath,
      createdTimestamp: entry.createdTimestamp,
      sizeBytes: entry.sizeBytes,
      integrityStatus: entry.integrityStatus,
      backupType: entry.backupType,
      source: entry.source,
      verificationErrorCode: entry.verificationErrorCode,
    };

    // Rule 1: Latest verified backup and minimum recovery point floor are ALWAYS protected
    if (i === 0) {
      retainedBackups.push({
        ...baseItem,
        decision: 'PROTECTED',
        reasonCode: 'LATEST_VERIFIED_RECOVERY_POINT',
      });
      continue;
    }

    if (i < effectiveMinRecoveryPoints) {
      retainedBackups.push({
        ...baseItem,
        decision: 'PROTECTED',
        reasonCode: 'PROTECTED_MINIMUM_RECOVERY_POINT',
      });
      continue;
    }

    const exceedsCount = effectiveKeepFloor !== null && i >= effectiveKeepFloor;
    const ageMs = nowMs - entry.createdAtMs;
    const exceedsAge = effectiveMaxAgeMs !== null && ageMs > effectiveMaxAgeMs;

    if (exceedsCount || exceedsAge) {
      const reasonCode: RotationReasonCode =
        exceedsCount && exceedsAge
          ? 'EXCEEDS_COUNT_AND_AGE'
          : exceedsCount
            ? 'EXCEEDS_MAX_BACKUP_COUNT'
            : 'EXCEEDS_MAX_BACKUP_AGE';

      candidatesToRotate.push({
        ...baseItem,
        decision: 'ROTATE_ELIGIBLE',
        reasonCode,
      });
    } else {
      retainedBackups.push({
        ...baseItem,
        decision: 'RETAIN',
        reasonCode: 'WITHIN_KEEP_AND_AGE_POLICY',
      });
    }
  }

  const estimatedReclaimBytes = candidatesToRotate.reduce((sum, item) => sum + item.sizeBytes, 0);

  return {
    dryRun: true,
    executionDisabled: true,
    deletedCount: 0,
    backupDir: inventory.backupDir,
    directorySafe: true,
    errorCode: null,
    evaluatedAt,
    policy: {
      requestedMaxBackupsToKeep,
      effectiveMinRecoveryPoints,
      effectiveMaxAgeMs,
    },
    retainedBackups,
    candidatesToRotate,
    protectedEntries,
    estimatedReclaimBytes,
    summary: {
      totalEvaluated: inventory.entries.length,
      verifiedTotal: eligibleVerifiedSqlite.length,
      retainedCount: retainedBackups.length,
      rotateCandidateCount: candidatesToRotate.length,
      protectedCount: protectedEntries.length,
      estimatedReclaimBytes,
    },
  };
}

/**
 * Disabled-by-default rotation executor stub.
 * Backup deletion is intentionally disabled in this task and requires explicit
 * operator confirmation & enablement outside automated dry-run planning.
 */
export function executeBackupRotation(options: {
  backupDir: string;
  confirmDeletion?: string;
  allowDestructiveExecution?: boolean;
}): never {
  throw new Error(
    `ROTATION_EXECUTION_DISABLED: Automated backup deletion is disabled by default (backupDir=${path.basename(
      String(options.backupDir || '')
    )}). Use planBackupRotation() for safe dry-run planning.`
  );
}

/**
 * Verifies end-to-end recovery from a backup file into an isolated temporary destination.
 * Never restores over any active or production database, and cleans up isolated temp artifacts in finally.
 */
export async function verifyRecoveryFromBackup(
  options: RecoveryVerificationOptions
): Promise<RecoveryVerificationResult> {
  const env = options.env ?? process.env;

  const precheck = verifyBackupIntegrity(options.backupPath, {
    requireNamingConvention: false,
    activeDbPath: options.activeDbPath,
    env,
  });

  if (!precheck.valid) {
    throw new Error(
      `Recovery precheck failed (${precheck.errorCode || 'VERIFICATION_FAILED'}): backup did not pass integrity verification.`
    );
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrisk_recovery_verify_'));
  const isolatedRestorePath = path.join(
    tempDir,
    `isolated_recovery_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.db`
  );

  let cleanedUpIsolatedArtifacts = false;
  let restoredStorage: SqliteStorageRepository | null = null;
  let verifyDb: DatabaseSync | null = null;

  try {
    if (options.sourceStorage) {
      await options.sourceStorage.restoreBackup(options.backupPath, isolatedRestorePath);
    } else {
      // Perform isolated copy + full SQLite verification directly when no sourceStorage instance is supplied
      const canonicalActive = options.activeDbPath ? canonicalizeDatabaseTarget(options.activeDbPath) : null;
      const canonicalDest = canonicalizeDatabaseTarget(isolatedRestorePath);
      if ((canonicalActive && canonicalDest === canonicalActive) || isTargetingProduction(isolatedRestorePath, env)) {
        throw new Error('Refusing isolated recovery verification onto active or production database.');
      }
      fs.copyFileSync(path.resolve(options.backupPath), isolatedRestorePath, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(isolatedRestorePath, 0o600);
    }

    verifyDb = new DatabaseSync(isolatedRestorePath, { readOnly: true });
    const integrityRows = verifyDb.prepare('PRAGMA integrity_check;').all() as Array<{
      integrity_check?: string;
    }>;
    const integrityCheckPassed =
      integrityRows.length === 1 && integrityRows[0]?.integrity_check === 'ok';
    if (!integrityCheckPassed) {
      throw new Error('Isolated restored database failed PRAGMA integrity_check.');
    }

    verifyDb.exec('PRAGMA foreign_keys = ON;');
    const fkRows = verifyDb.prepare('PRAGMA foreign_key_check;').all() as any[];
    const foreignKeyCheckPassed = fkRows.length === 0;
    if (!foreignKeyCheckPassed) {
      throw new Error(`Isolated restored database failed foreign_key_check (${fkRows.length} violation(s)).`);
    }

    const existingTableRows = verifyDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table';")
      .all() as Array<{ name: string }>;
    const existingTables = new Set(existingTableRows.map((r) => r.name));
    const missingTables = REQUIRED_BACKUP_SCHEMA_TABLES.filter((t) => !existingTables.has(t));
    const requiredTablesPresent = missingTables.length === 0;
    if (!requiredTablesPresent) {
      throw new Error(`Isolated restored database missing required tables: ${missingTables.join(', ')}`);
    }

    const migRow = verifyDb
      .prepare('SELECT MAX(version) as maxVersion FROM schema_migrations;')
      .get() as { maxVersion?: number } | undefined;
    const maxMigrationVersion = Number(migRow?.maxVersion ?? 0);
    const migrationCompatible =
      Number.isInteger(maxMigrationVersion) && maxMigrationVersion >= MIN_COMPATIBLE_MIGRATION_VERSION;
    if (!migrationCompatible) {
      throw new Error(
        `Isolated restored database migration version (${maxMigrationVersion}) is incompatible (< ${MIN_COMPATIBLE_MIGRATION_VERSION}).`
      );
    }

    const recordCounts = collectSqliteRecordCounts(verifyDb, existingTables);
    verifyDb.close();
    verifyDb = null;

    const recordCountComparisons: Array<{
      table: string;
      expected: number;
      actual: number;
      matched: boolean;
    }> = [];

    if (options.expectedRecordCounts) {
      for (const [table, expected] of Object.entries(options.expectedRecordCounts)) {
        if (typeof expected !== 'number') continue;
        const actual = recordCounts[table] ?? 0;
        const matched = actual === expected;
        recordCountComparisons.push({ table, expected, actual, matched });
        if (!matched) {
          throw new Error(
            `Recovery count mismatch for '${table}': expected ${expected}, actual ${actual}.`
          );
        }
      }
    }

    if (options.verifyRestoredRepo) {
      restoredStorage = new SqliteStorageRepository(isolatedRestorePath, {
        ...env,
        NODE_ENV: 'test',
        VIDEORISK_TEST_RUN: 'true',
      });
      await options.verifyRestoredRepo(restoredStorage);
      await restoredStorage.close();
      restoredStorage = null;
    }

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
      cleanedUpIsolatedArtifacts = !fs.existsSync(tempDir);
    } catch {
      cleanedUpIsolatedArtifacts = false;
    }

    return {
      verified: true,
      backupPath: path.resolve(options.backupPath),
      isolatedRestorePath,
      cleanedUpIsolatedArtifacts,
      integrityCheckPassed,
      foreignKeyCheckPassed,
      requiredTablesPresent,
      migrationCompatible,
      maxMigrationVersion,
      recordCounts,
      recordCountComparisons,
    };
  } finally {
    if (verifyDb) {
      try {
        verifyDb.close();
      } catch {
        // ignore
      }
    }
    if (restoredStorage) {
      try {
        await restoredStorage.close();
      } catch {
        // ignore
      }
    }
    if (fs.existsSync(tempDir)) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}
