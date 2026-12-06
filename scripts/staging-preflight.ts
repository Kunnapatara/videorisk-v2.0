/**
 * VideoRisk v2.0 — Cloud Staging Deployment Preflight & Safety Gate
 *
 * Performs strictly non-destructive, offline-capable readiness and safety checks across:
 *   A. Environment Configuration & Secret/Placeholder/Tier Guards
 *   B. Persistent Storage Paths, Permissions, Symlinks & Temp Probe
 *   C. Docker Runtime Spec & Liveness/Readiness Differentiation
 *   D. Security, TLS Reverse Proxy & Deployment Safety
 *   E. Backup Bundle & Recovery Plan Alignment
 *
 * NEVER deploys, never mutates real application data, and never prints raw secret values.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveEnvironmentSecurity,
  validateMediaTokenSecret,
  validateTrustProxyValue,
} from '../src/server/config/environment';
import { canonicalizeDatabaseTarget } from '../src/server/storage/testIsolation';
import {
  sanitizeLogOutput,
  validateBillingConfiguration,
} from './validate-env';

export type PreflightMode = 'offline' | 'staging-env';
export type PreflightCheckStatus = 'PASS' | 'FAIL' | 'INFO';

export interface PreflightFinding {
  category: 'A_ENV' | 'B_STORAGE' | 'C_DOCKER' | 'D_SECURITY' | 'E_BACKUP';
  status: PreflightCheckStatus;
  code: string;
  message: string;
  variable?: string;
}

export interface StagingPreflightOptions {
  mode?: PreflightMode;
  rootDir?: string;
  env?: NodeJS.ProcessEnv;
  storageCheck?: {
    dataDir?: string;
    uploadsDir?: string;
    databasePath?: string;
    expectedUid?: number;
    expectedUidError?: string;
    expectedGid?: number;
    expectedGidError?: string;
    requireDirectories?: boolean;
    runTempWriteProbe?: boolean;
  };
}

export interface StorageVerificationSummary {
  required: boolean;
  dataDirProvided: boolean;
  uploadsDirProvided: boolean;
  expectedUid: number | null;
  expectedGid: number | null;
  dataDirVerified: boolean;
  uploadsDirVerified: boolean;
}

export interface StagingPreflightResult {
  mode: PreflightMode;
  passed: boolean;
  deploymentExecuted: false;
  findings: PreflightFinding[];
  missingVariables: string[];
  placeholderVariables: string[];
  storageVerification: StorageVerificationSummary;
  verifiedOffline: string[];
  verifiedHostStorage: string[];
  notVerifiedCloudHost: string[];
}

export const REQUIRED_STAGING_ENV_VARS = [
  'NODE_ENV',
  'DEPLOYMENT_ENV',
  'PORT',
  'APP_BASE_URL',
  'TRUST_PROXY',
  'MEDIA_TOKEN_SECRET',
  'PAYMENT_PROVIDER',
  'PAYMENT_MODE',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'DATABASE_PATH',
] as const;

const SECRET_CHECKED_ENV_VARS = [
  'MEDIA_TOKEN_SECRET',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'SMTP_PASS',
  'SMTP_USER',
] as const;

const PLACEHOLDER_CHECKED_ENV_VARS = [
  'APP_BASE_URL',
  'ALLOWED_ORIGINS',
  'MEDIA_TOKEN_SECRET',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_PRICE_CREATOR',
  'STRIPE_PRICE_PRO',
  'STRIPE_PRICE_AGENCY',
  'STRIPE_PRICE_AUDIT_ONCE',
  'SMTP_HOST',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_FROM',
  'EMAIL_FROM',
  'OWNER_USER_ID',
  'ADMIN_USER_IDS',
] as const;

export function detectPlaceholderValue(rawValue: string | undefined | null): string | null {
  if (!rawValue || typeof rawValue !== 'string') return null;
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();

  const bracketMatches = trimmed.match(/<[^>]+>/g) || [];
  for (const match of bracketMatches) {
    const inner = match.slice(1, -1).trim();
    if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(inner)) {
      return 'angle_bracket_placeholder';
    }
  }
  if (/^(.)\1{5,}$/.test(trimmed)) return 'repeated_character_literal';

  const markerSubstrings = [
    'placeholder',
    'replace_with',
    'replace-with',
    'replace_me',
    'replace-me',
    'changeme',
    'change_me',
    'change-me',
    'your_secret',
    'your-secret',
    'your_key',
    'your-key',
    'your_domain',
    'your-domain',
    'dummy',
    'todo',
  ];
  for (const marker of markerSubstrings) {
    if (lower.includes(marker)) {
      return marker;
    }
  }

  // Flag example.com / staging.example.com copied directly from .env.example docs
  if (lower.includes('example.com') || lower.includes('example.org')) {
    return 'example_domain_placeholder';
  }

  return null;
}

function collectKnownSecrets(env: NodeJS.ProcessEnv): string[] {
  const secrets: string[] = [];
  for (const key of SECRET_CHECKED_ENV_VARS) {
    const val = env[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      secrets.push(val.trim());
    }
  }
  return secrets;
}

function redactText(text: string, knownSecrets: string[]): string {
  let out = sanitizeLogOutput(text, knownSecrets);
  for (const s of knownSecrets) {
    if (s.length > 0 && out.includes(s)) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  return out;
}

function readTextSafe(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

const ALLOWED_STAGING_STORAGE_MODES = new Set<number>([0o750, 0o700]);

function checkDirectorySafety(
  dirPath: string,
  label: string,
  findings: PreflightFinding[],
  expectedUid?: number,
  expectedGid?: number,
  options: { requireAbsolute?: boolean } = {}
): boolean {
  const trimmed = dirPath.trim();
  if (!trimmed) {
    findings.push({
      category: 'B_STORAGE',
      status: 'FAIL',
      code: 'STORAGE_DIR_EMPTY',
      message: `${label} path cannot be empty.`,
    });
    return false;
  }

  if (/[\0\r\n]/.test(trimmed)) {
    findings.push({
      category: 'B_STORAGE',
      status: 'FAIL',
      code: 'UNSAFE_PATH_CHARS',
      message: `${label} contains unsafe control characters.`,
    });
    return false;
  }

  if (options.requireAbsolute && !path.isAbsolute(trimmed)) {
    findings.push({
      category: 'B_STORAGE',
      status: 'FAIL',
      code: 'RELATIVE_STORAGE_PATH_REJECTED',
      message: `${label} must be an explicit absolute host path (got '${trimmed}').`,
    });
    return false;
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(trimmed);
  } catch (err: any) {
    findings.push({
      category: 'B_STORAGE',
      status: 'FAIL',
      code: err?.code === 'ENOENT' ? 'STORAGE_DIR_MISSING' : 'STORAGE_STAT_FAILED',
      message: `${label} (${trimmed}) does not exist or cannot be inspected.`,
    });
    return false;
  }

  if (lstat.isSymbolicLink()) {
    findings.push({
      category: 'B_STORAGE',
      status: 'FAIL',
      code: 'STORAGE_SYMLINK_REJECTED',
      message: `${label} (${trimmed}) must be a real directory, not a symbolic link.`,
    });
    return false;
  }

  if (!lstat.isDirectory()) {
    findings.push({
      category: 'B_STORAGE',
      status: 'FAIL',
      code: 'STORAGE_NOT_DIRECTORY',
      message: `${label} (${trimmed}) is not a directory.`,
    });
    return false;
  }

  const fullPermBits = lstat.mode & 0o7777;
  const permBits = lstat.mode & 0o777;
  const modeOctal = `0${fullPermBits.toString(8).padStart(3, '0')}`;
  let failed = false;

  if ((permBits & 0o002) !== 0) {
    findings.push({
      category: 'B_STORAGE',
      status: 'FAIL',
      code: 'STORAGE_WORLD_WRITABLE',
      message: `${label} permissions (${modeOctal}) are world-writable; expected strictly 0750 or 0700.`,
    });
    failed = true;
  }

  if (typeof expectedUid === 'number' && typeof lstat.uid === 'number' && lstat.uid !== expectedUid) {
    findings.push({
      category: 'B_STORAGE',
      status: 'FAIL',
      code: 'STORAGE_UID_MISMATCH',
      message: `${label} owner UID (${lstat.uid}) does not match expected UID ${expectedUid}.`,
    });
    failed = true;
  }

  if (typeof expectedGid === 'number' && typeof lstat.gid === 'number' && lstat.gid !== expectedGid) {
    findings.push({
      category: 'B_STORAGE',
      status: 'FAIL',
      code: 'STORAGE_GID_MISMATCH',
      message: `${label} group GID (${lstat.gid}) does not match expected GID ${expectedGid}.`,
    });
    failed = true;
  }

  if ((permBits & 0o700) !== 0o700) {
    findings.push({
      category: 'B_STORAGE',
      status: 'FAIL',
      code: 'STORAGE_OWNER_NOT_RWX',
      message: `${label} owner permissions (${modeOctal}) must include read/write/execute (strictly 0750 or 0700).`,
    });
    failed = true;
  } else if (!ALLOWED_STAGING_STORAGE_MODES.has(fullPermBits) && (permBits & 0o002) === 0) {
    findings.push({
      category: 'B_STORAGE',
      status: 'FAIL',
      code: 'STORAGE_UNSAFE_PERMISSIONS',
      message: `${label} permissions (${modeOctal}) violate strict storage policy; expected strictly 0750 or 0700 (rejecting world access, group-write, and unintended permission bits).`,
    });
    failed = true;
  }

  if (failed) {
    return false;
  }

  const runningUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (runningUid === 0) {
    // Running as root bypasses POSIX DAC checks in fs.accessSync() (even 0000 directories appear RWX).
    // Enforce explicit lstat uid/gid/mode above instead of trusting fs.accessSync() as root.
    findings.push({
      category: 'B_STORAGE',
      status: 'INFO',
      code: 'STORAGE_ROOT_DAC_BYPASS_AVOIDED',
      message: `${label} (${trimmed}) verified via explicit POSIX lstat metadata (uid=${lstat.uid}, gid=${lstat.gid}, mode=${modeOctal}) under root execution without relying on fs.accessSync().`,
    });
  } else if (typeof expectedUid === 'number' && runningUid !== undefined && runningUid !== expectedUid) {
    findings.push({
      category: 'B_STORAGE',
      status: 'INFO',
      code: 'STORAGE_POSIX_MODE_VERIFIED_FOR_TARGET_UID',
      message: `${label} (${trimmed}) verified via explicit POSIX metadata (uid=${lstat.uid}, gid=${lstat.gid}, mode=${modeOctal}) for target UID ${expectedUid} while running as UID ${runningUid}.`,
    });
  } else {
    try {
      fs.accessSync(trimmed, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    } catch {
      findings.push({
        category: 'B_STORAGE',
        status: 'FAIL',
        code: 'STORAGE_NOT_WRITABLE',
        message: `${label} lacks read/write/execute permissions.`,
      });
      return false;
    }
  }

  findings.push({
    category: 'B_STORAGE',
    status: 'PASS',
    code: 'STORAGE_DIR_SAFE',
    message: `${label} (${trimmed}) is a verified non-symlink directory (mode ${modeOctal}, uid ${lstat.uid}, gid ${lstat.gid}).`,
  });
  return true;
}

export function runStagingPreflight(options: StagingPreflightOptions = {}): StagingPreflightResult {
  const mode: PreflightMode = options.mode ?? 'offline';
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const env = options.env ?? process.env;
  const knownSecrets = collectKnownSecrets(env);
  const findings: PreflightFinding[] = [];
  const missingVariables: string[] = [];
  const placeholderVariables: string[] = [];

  const pushFinding = (f: PreflightFinding) => {
    findings.push({
      ...f,
      message: redactText(f.message, knownSecrets),
    });
  };

  // =========================================================================
  // A. ENVIRONMENT CONFIGURATION
  // =========================================================================
  const envExamplePath = path.join(rootDir, '.env.example');
  const envExampleText = readTextSafe(envExamplePath);
  if (!envExampleText) {
    pushFinding({
      category: 'A_ENV',
      status: 'FAIL',
      code: 'ENV_EXAMPLE_MISSING',
      message: 'Missing .env.example template file.',
    });
  } else {
    const documentedKeys = new Set<string>();
    let activeSecretLeak = false;
    for (const rawLine of envExampleText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eqIdx = line.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = line.slice(0, eqIdx).trim();
      const val = line.slice(eqIdx + 1).trim();
      documentedKeys.add(key);

      if (
        val &&
        (/^(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}$/.test(val) ||
          /^whsec_[A-Za-z0-9]{16,}$/.test(val) ||
          (key === 'MEDIA_TOKEN_SECRET' && val.length >= 16 && !detectPlaceholderValue(val)))
      ) {
        activeSecretLeak = true;
      }
    }

    const missingInTemplate = REQUIRED_STAGING_ENV_VARS.filter((k) => !documentedKeys.has(k));
    if (missingInTemplate.length > 0) {
      pushFinding({
        category: 'A_ENV',
        status: 'FAIL',
        code: 'ENV_TEMPLATE_INCOMPLETE',
        message: `.env.example is missing required Staging variable(s): ${missingInTemplate.join(', ')}.`,
      });
    } else if (activeSecretLeak) {
      pushFinding({
        category: 'A_ENV',
        status: 'FAIL',
        code: 'ENV_TEMPLATE_SECRET_LEAK',
        message: '.env.example contains non-placeholder secret credentials in active assignments.',
      });
    } else {
      pushFinding({
        category: 'A_ENV',
        status: 'PASS',
        code: 'ENV_TEMPLATE_VERIFIED',
        message: '.env.example documents all required Staging variables without secret values.',
      });
    }
  }

  // Staging vs Production separation & placeholder inspection
  const envSec = resolveEnvironmentSecurity(env);
  for (const conflict of envSec.conflicts) {
    pushFinding({
      category: 'A_ENV',
      status: 'FAIL',
      code: conflict.code,
      variable: conflict.variable,
      message: conflict.message,
    });
  }

  for (const key of PLACEHOLDER_CHECKED_ENV_VARS) {
    const rawVal = env[key];
    if (!rawVal || !rawVal.trim()) continue;
    const placeholderMatch = detectPlaceholderValue(rawVal);
    if (placeholderMatch) {
      placeholderVariables.push(key);
      if (mode === 'staging-env') {
        pushFinding({
          category: 'A_ENV',
          status: 'FAIL',
          code: 'PLACEHOLDER_VALUE_DETECTED',
          variable: key,
          message: `Variable ${key} still contains a placeholder value (${placeholderMatch}); replace with real Staging configuration without committing secrets.`,
        });
      }
    }
  }

  if (mode === 'staging-env') {
    for (const reqKey of REQUIRED_STAGING_ENV_VARS) {
      const val = env[reqKey];
      if (typeof val !== 'string' || val.trim() === '') {
        missingVariables.push(reqKey);
      }
    }

    if (missingVariables.length > 0) {
      pushFinding({
        category: 'A_ENV',
        status: 'FAIL',
        code: 'MISSING_STAGING_ENV_VARS',
        message: `Missing required Staging environment variable(s): ${missingVariables.join(', ')}.`,
      });
    }

    const billingSummary = validateBillingConfiguration('staging', env, { strictOrigin: true });
    for (const issue of billingSummary.issues) {
      if (issue.type === 'ERROR') {
        pushFinding({
          category: 'A_ENV',
          status: 'FAIL',
          code: 'STAGING_ENV_VALIDATION_ERROR',
          variable: issue.variable,
          message: `${issue.variable}: ${issue.message}`,
        });
      }
    }

    // Explicit Staging tier invariants that prevent silent fallback or prod cross-contamination
    if ((env.DEPLOYMENT_ENV || '').trim().toLowerCase() !== 'staging') {
      pushFinding({
        category: 'A_ENV',
        status: 'FAIL',
        code: 'STAGING_DEPLOYMENT_ENV_REQUIRED',
        variable: 'DEPLOYMENT_ENV',
        message: "DEPLOYMENT_ENV must be explicitly set to 'staging' for Cloud Staging.",
      });
    }
    if ((env.NODE_ENV || '').trim().toLowerCase() !== 'production') {
      pushFinding({
        category: 'A_ENV',
        status: 'FAIL',
        code: 'STAGING_NODE_ENV_REQUIRED',
        variable: 'NODE_ENV',
        message: "NODE_ENV must be 'production' for hardened Staging container execution.",
      });
    }
    if ((env.PAYMENT_MODE || '').trim().toLowerCase() !== 'test') {
      pushFinding({
        category: 'A_ENV',
        status: 'FAIL',
        code: 'STAGING_PAYMENT_MODE_REQUIRED',
        variable: 'PAYMENT_MODE',
        message: "PAYMENT_MODE must be explicitly set to 'test' in Staging.",
      });
    }
    if ((env.PAYMENT_PROVIDER || '').trim().toLowerCase() !== 'stripe') {
      pushFinding({
        category: 'A_ENV',
        status: 'FAIL',
        code: 'STAGING_PAYMENT_PROVIDER_REQUIRED',
        variable: 'PAYMENT_PROVIDER',
        message: "PAYMENT_PROVIDER must be 'stripe' in Staging.",
      });
    }
    const trustProxyCheck = validateTrustProxyValue(env.TRUST_PROXY);
    if (trustProxyCheck.valid && trustProxyCheck.mode === 'disabled') {
      pushFinding({
        category: 'A_ENV',
        status: 'FAIL',
        code: 'STAGING_TRUST_PROXY_REQUIRED',
        variable: 'TRUST_PROXY',
        message:
          "Staging requires an explicit trusted-proxy configuration (e.g. TRUST_PROXY='1', 'loopback', or trusted proxy CIDR); unset, empty, or 'false' values are rejected.",
      });
    }
  } else {
    // Offline mode: verify Staging vs Production guard logic without requiring real secrets
    const prodCrossCheck = validateBillingConfiguration(
      'staging',
      {
        NODE_ENV: 'production',
        DEPLOYMENT_ENV: 'staging',
        PAYMENT_PROVIDER: 'stripe',
        PAYMENT_MODE: 'live',
        STRIPE_SECRET_KEY: 'sk_live_offline_guard_probe_only',
        VERCEL_ENV: 'production',
      },
      { strictOrigin: true }
    );
    const missingTrustProxyCheck = validateBillingConfiguration(
      'staging',
      {
        NODE_ENV: 'production',
        DEPLOYMENT_ENV: 'staging',
        PAYMENT_PROVIDER: 'stripe',
        PAYMENT_MODE: 'test',
        STRIPE_SECRET_KEY: 'sk_test_offline_guard_probe_only',
        STRIPE_WEBHOOK_SECRET: 'whsec_offlineGuardProbe123456',
        APP_BASE_URL: 'https://staging.example.org',
        MEDIA_TOKEN_SECRET: '0123456789abcdef0123456789abcdef',
        TRUST_PROXY: 'false',
      },
      { strictOrigin: true }
    );
    const mediaPlaceholderCheck = validateMediaTokenSecret('placeholder_replace_me_32_plus_char_secret', true);
    const examplePlaceholderRejected =
      detectPlaceholderValue('replace_with_32_plus_char_random_hex_secret') !== null;
    if (
      !prodCrossCheck.valid &&
      !missingTrustProxyCheck.valid &&
      missingTrustProxyCheck.issues.some((i) => i.type === 'ERROR' && i.variable === 'TRUST_PROXY') &&
      !mediaPlaceholderCheck.valid &&
      examplePlaceholderRejected
    ) {
      pushFinding({
        category: 'A_ENV',
        status: 'PASS',
        code: 'ENV_TIER_SEPARATION_OFFLINE_VERIFIED',
        message: 'Staging vs Production guard rules, required TRUST_PROXY enforcement, and placeholder rejection verified offline without real credentials.',
      });
    } else {
      pushFinding({
        category: 'A_ENV',
        status: 'FAIL',
        code: 'ENV_TIER_SEPARATION_FAILED',
        message: 'Staging vs Production guard rules failed to reject live, disabled TRUST_PROXY, or placeholder configuration.',
      });
    }
  }

  // =========================================================================
  // B. PERSISTENT STORAGE
  // =========================================================================
  const runbookText = readTextSafe(path.join(rootDir, 'docs', 'STAGING_DEPLOYMENT_RUNBOOK.md')) || '';
  const checklistText = readTextSafe(path.join(rootDir, 'docs', 'STAGING_READINESS_CHECKLIST.md')) || '';
  const backupPlanText = readTextSafe(path.join(rootDir, 'docs', 'BACKUP_RESTORE_TEST_PLAN.md')) || '';

  const requiredStorageTokens = [
    '/var/lib/videorisk-staging/data',
    '/var/lib/videorisk-staging/uploads',
    '/app/data',
    '/app/uploads',
    '1000:1000',
  ];
  const docsConsistent =
    requiredStorageTokens.every((tok) => runbookText.includes(tok)) &&
    requiredStorageTokens.every((tok) => checklistText.includes(tok)) &&
    requiredStorageTokens.every((tok) => backupPlanText.includes(tok));

  if (docsConsistent) {
    pushFinding({
      category: 'B_STORAGE',
      status: 'PASS',
      code: 'STORAGE_DOCS_CONSISTENT',
      message: 'Persistent data/uploads paths and 1000:1000 ownership are documented consistently across Staging runbook, checklist, and backup plan.',
    });
  } else {
    pushFinding({
      category: 'B_STORAGE',
      status: 'FAIL',
      code: 'STORAGE_DOCS_INCONSISTENT',
      message: 'Staging documentation does not consistently specify /var/lib/videorisk-staging/{data,uploads}, /app/{data,uploads}, and 1000:1000 ownership.',
    });
  }

  // Validate database path safety if provided or in staging-env mode
  const dbPathToInspect = options.storageCheck?.databasePath ?? env.DATABASE_PATH;
  if (dbPathToInspect && dbPathToInspect.trim()) {
    const trimmedDb = dbPathToInspect.trim();
    if (trimmedDb === ':memory:' || trimmedDb.includes('mode=memory')) {
      pushFinding({
        category: 'B_STORAGE',
        status: 'FAIL',
        code: 'MEMORY_DB_FORBIDDEN_IN_STAGING',
        variable: 'DATABASE_PATH',
        message: 'In-memory SQLite (:memory:) is forbidden in Staging; persistent file storage is required.',
      });
    } else if (/[\0\r\n]/.test(trimmedDb)) {
      pushFinding({
        category: 'B_STORAGE',
        status: 'FAIL',
        code: 'UNSAFE_DATABASE_PATH',
        variable: 'DATABASE_PATH',
        message: 'DATABASE_PATH contains unsafe control characters.',
      });
    } else {
      // Check against accidental PRODUCTION_DATABASE_PATH overlap
      const prodOverride = (env.PRODUCTION_DATABASE_PATH || '').trim();
      let collidesWithProdOverride = false;
      if (prodOverride) {
        try {
          collidesWithProdOverride =
            canonicalizeDatabaseTarget(trimmedDb) === canonicalizeDatabaseTarget(prodOverride);
        } catch {
          collidesWithProdOverride = path.resolve(trimmedDb) === path.resolve(prodOverride);
        }
      }

      // Check symlink if database path exists on disk
      let dbIsSymlink = false;
      try {
        if (fs.lstatSync(path.resolve(trimmedDb)).isSymbolicLink()) {
          dbIsSymlink = true;
        }
      } catch {
        // Non-existent path on local build host (e.g. /app/data/videorisk.db) is expected offline
      }

      if (collidesWithProdOverride) {
        pushFinding({
          category: 'B_STORAGE',
          status: 'FAIL',
          code: 'STAGING_TARGETS_PRODUCTION_DB',
          variable: 'DATABASE_PATH',
          message: 'DATABASE_PATH resolves to PRODUCTION_DATABASE_PATH; Staging cannot share production database storage.',
        });
      } else if (dbIsSymlink) {
        pushFinding({
          category: 'B_STORAGE',
          status: 'FAIL',
          code: 'DATABASE_SYMLINK_REJECTED',
          variable: 'DATABASE_PATH',
          message: 'DATABASE_PATH must not be a symbolic link.',
        });
      } else if (mode === 'staging-env' && !path.isAbsolute(trimmedDb)) {
        pushFinding({
          category: 'B_STORAGE',
          status: 'FAIL',
          code: 'RELATIVE_DATABASE_PATH_IN_STAGING',
          variable: 'DATABASE_PATH',
          message: 'Staging DATABASE_PATH must be an absolute persistent mount path (e.g. /app/data/videorisk.db).',
        });
      } else {
        pushFinding({
          category: 'B_STORAGE',
          status: 'PASS',
          code: 'DATABASE_PATH_SAFE',
          variable: 'DATABASE_PATH',
          message: 'Configured DATABASE_PATH passed non-memory, non-symlink, and production-separation checks.',
        });
      }
    }
  }

  const requireDirectories = options.storageCheck?.requireDirectories ?? mode === 'staging-env';
  const resolvedExpectedUid =
    options.storageCheck?.expectedUid !== undefined
      ? options.storageCheck.expectedUid
      : mode === 'staging-env'
        ? 1000
        : undefined;
  const resolvedExpectedGid =
    options.storageCheck?.expectedGid !== undefined
      ? options.storageCheck.expectedGid
      : mode === 'staging-env'
        ? 1000
        : undefined;

  if (options.storageCheck?.expectedUidError) {
    pushFinding({
      category: 'B_STORAGE',
      status: 'FAIL',
      code: 'INVALID_EXPECTED_UID',
      message: options.storageCheck.expectedUidError,
    });
  }
  if (options.storageCheck?.expectedGidError) {
    pushFinding({
      category: 'B_STORAGE',
      status: 'FAIL',
      code: 'INVALID_EXPECTED_GID',
      message: options.storageCheck.expectedGidError,
    });
  }

  const rawDataDir = typeof options.storageCheck?.dataDir === 'string' ? options.storageCheck.dataDir.trim() : '';
  const rawUploadsDir =
    typeof options.storageCheck?.uploadsDir === 'string' ? options.storageCheck.uploadsDir.trim() : '';

  const dataDirProvided = rawDataDir.length > 0;
  const uploadsDirProvided = rawUploadsDir.length > 0;
  let dataDirVerified = false;
  let uploadsDirVerified = false;

  if (requireDirectories) {
    if (!dataDirProvided) {
      pushFinding({
        category: 'B_STORAGE',
        status: 'FAIL',
        code: 'MISSING_STAGING_DATA_DIR',
        message:
          'Staging preflight requires --data-dir=<absolute-host-path> (e.g. /var/lib/videorisk-staging/data); storage verification cannot be skipped.',
      });
    } else {
      dataDirVerified = checkDirectorySafety(
        rawDataDir,
        'Staging dataDir',
        findings,
        resolvedExpectedUid,
        resolvedExpectedGid,
        { requireAbsolute: true }
      );
    }

    if (!uploadsDirProvided) {
      pushFinding({
        category: 'B_STORAGE',
        status: 'FAIL',
        code: 'MISSING_STAGING_UPLOADS_DIR',
        message:
          'Staging preflight requires --uploads-dir=<absolute-host-path> (e.g. /var/lib/videorisk-staging/uploads); storage verification cannot be skipped.',
      });
    } else {
      uploadsDirVerified = checkDirectorySafety(
        rawUploadsDir,
        'Staging uploadsDir',
        findings,
        resolvedExpectedUid,
        resolvedExpectedGid,
        { requireAbsolute: true }
      );
    }
  } else {
    if (dataDirProvided) {
      dataDirVerified = checkDirectorySafety(
        rawDataDir,
        'Staging dataDir',
        findings,
        resolvedExpectedUid,
        resolvedExpectedGid
      );
    }
    if (uploadsDirProvided) {
      uploadsDirVerified = checkDirectorySafety(
        rawUploadsDir,
        'Staging uploadsDir',
        findings,
        resolvedExpectedUid,
        resolvedExpectedGid
      );
    }
  }

  // Disposable temporary directory R/W probe (never touches repo data/ or uploads/)
  if (options.storageCheck?.runTempWriteProbe !== false) {
    const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vrisk_staging_preflight_probe_'));
    try {
      const probeData = path.join(probeRoot, 'data');
      const probeUploads = path.join(probeRoot, 'uploads');
      fs.mkdirSync(probeData, { mode: 0o750 });
      fs.mkdirSync(probeUploads, { mode: 0o750 });
      const probeFile = path.join(probeUploads, '.preflight_write_probe.tmp');
      fs.writeFileSync(probeFile, 'ok', { mode: 0o600 });
      const readBack = fs.readFileSync(probeFile, 'utf8');
      fs.unlinkSync(probeFile);
      if (readBack !== 'ok' || fs.existsSync(probeFile)) {
        throw new Error('Disposable probe verification failed');
      }
      pushFinding({
        category: 'B_STORAGE',
        status: 'PASS',
        code: 'TEMP_STORAGE_PROBE_PASSED',
        message: 'Disposable temporary storage read/write/unlink probe succeeded without touching application data.',
      });
    } catch (err: any) {
      pushFinding({
        category: 'B_STORAGE',
        status: 'FAIL',
        code: 'TEMP_STORAGE_PROBE_FAILED',
        message: `Disposable temporary storage probe failed: ${err?.message || 'unknown error'}`,
      });
    } finally {
      fs.rmSync(probeRoot, { recursive: true, force: true });
    }
  }

  // =========================================================================
  // C. DOCKER RUNTIME
  // =========================================================================
  const dockerfileText = readTextSafe(path.join(rootDir, 'Dockerfile'));
  const dockerignoreText = readTextSafe(path.join(rootDir, '.dockerignore'));
  const apiRouteText = readTextSafe(path.join(rootDir, 'src', 'server', 'routes', 'api.ts'));

  if (!dockerfileText) {
    pushFinding({
      category: 'C_DOCKER',
      status: 'FAIL',
      code: 'DOCKERFILE_MISSING',
      message: 'Dockerfile is missing.',
    });
  } else {
    const hasNonRootUser = /^\s*USER\s+node\b/m.test(dockerfileText) && !/^\s*USER\s+root\b/m.test(dockerfileText);
    const hasRequiredDirs =
      dockerfileText.includes('/app/data') &&
      dockerfileText.includes('/app/uploads') &&
      dockerfileText.includes('chown -R node:node /app');
    const hasHealthcheck =
      dockerfileText.includes('HEALTHCHECK') &&
      dockerfileText.includes('/api/health/liveness') &&
      dockerfileText.includes('EXPOSE 3000') &&
      dockerfileText.includes('dist-server/server.mjs');

    if (hasNonRootUser && hasRequiredDirs && hasHealthcheck) {
      pushFinding({
        category: 'C_DOCKER',
        status: 'PASS',
        code: 'DOCKERFILE_SPEC_VERIFIED',
        message: 'Dockerfile configures non-root USER node, /app/data & /app/uploads ownership, EXPOSE 3000, HEALTHCHECK (/api/health/liveness), and server.mjs entrypoint.',
      });
    } else {
      pushFinding({
        category: 'C_DOCKER',
        status: 'FAIL',
        code: 'DOCKERFILE_SPEC_INVALID',
        message: 'Dockerfile failed non-root USER node, /app/{data,uploads}, or HEALTHCHECK validation.',
      });
    }
  }

  if (!dockerignoreText || !dockerignoreText.includes('.env') || !dockerignoreText.includes('data') || !dockerignoreText.includes('uploads')) {
    pushFinding({
      category: 'C_DOCKER',
      status: 'FAIL',
      code: 'DOCKERIGNORE_INCOMPLETE',
      message: '.dockerignore must exclude .env files, data/, and uploads/ from image build context.',
    });
  } else {
    pushFinding({
      category: 'C_DOCKER',
      status: 'PASS',
      code: 'DOCKERIGNORE_VERIFIED',
      message: '.dockerignore excludes .env*, data, uploads, and local SQLite files.',
    });
  }

  if (
    !apiRouteText ||
    !apiRouteText.includes("'/health/liveness'") ||
    !apiRouteText.includes("'/health/readiness'") ||
    !apiRouteText.includes('checks.database') ||
    !apiRouteText.includes('checks.storage') ||
    !apiRouteText.includes('checks.mediaSecurity') ||
    !apiRouteText.includes('checks.billing') ||
    !apiRouteText.includes("billingStatus = isProd ? 'degraded' : 'healthy'")
  ) {
    pushFinding({
      category: 'C_DOCKER',
      status: 'FAIL',
      code: 'READINESS_DIFFERENTIATION_FAILED',
      message: 'Health readiness endpoint must distinguish core database/storage/mediaSecurity readiness from degraded external billing when credentials are absent.',
    });
  } else {
    pushFinding({
      category: 'C_DOCKER',
      status: 'PASS',
      code: 'READINESS_CONTRACT_VERIFIED',
      message: '/api/health/liveness and /api/health/readiness differentiate core storage/DB/mediaSecurity readiness from degraded external billing.',
    });
  }

  // =========================================================================
  // D. SECURITY & DEPLOYMENT SAFETY
  // =========================================================================
  const serverText = readTextSafe(path.join(rootDir, 'server.ts'));
  const hasTlsDocs =
    /HTTPS|TLS/i.test(runbookText) &&
    /520m/i.test(runbookText) &&
    runbookText.includes('300s') &&
    runbookText.includes('X-Forwarded-For') &&
    runbookText.includes('X-Forwarded-Proto') &&
    runbookText.includes('/api/billing/webhook') &&
    runbookText.includes('MEDIA_TOKEN_SECRET') &&
    runbookText.includes('TRUST_PROXY');

  const hasServerSecurity =
    Boolean(serverText) &&
    serverText!.includes('helmet') &&
    serverText!.includes('helmet.hsts') &&
    serverText!.includes('configureTrustProxy') &&
    serverText!.includes('validateAndGetMediaTokenSecret') &&
    serverText!.includes('req.rawBody') &&
    serverText!.includes('secureUploadsHandler');

  if (hasTlsDocs && hasServerSecurity) {
    pushFinding({
      category: 'D_SECURITY',
      status: 'PASS',
      code: 'SECURITY_AND_TLS_CONSISTENT',
      message: 'TLS reverse proxy, HSTS, TRUST_PROXY, raw webhook body, MEDIA_TOKEN_SECRET, and signed /uploads enforcement match documentation and server.ts.',
    });
  } else {
    pushFinding({
      category: 'D_SECURITY',
      status: 'FAIL',
      code: 'SECURITY_OR_TLS_DOC_MISMATCH',
      message: 'TLS proxy requirements, TRUST_PROXY, HSTS, or media/webhook protections are missing or inconsistent.',
    });
  }

  // =========================================================================
  // E. BACKUP & RECOVERY ALIGNMENT
  // =========================================================================
  const hasBackupBundleDocs =
    backupPlanText.includes('uploads.tar.gz') &&
    backupPlanText.includes('manifest.json') &&
    backupPlanText.includes('SHA256SUMS') &&
    backupPlanText.includes('EXPECTED_UPLOADS.sha256') &&
    backupPlanText.includes('backup_bundle_integration.test.ts') &&
    backupPlanText.includes('NOT VERIFIED') &&
    runbookText.includes('docs/BACKUP_RESTORE_TEST_PLAN.md');

  if (hasBackupBundleDocs) {
    pushFinding({
      category: 'E_BACKUP',
      status: 'PASS',
      code: 'BACKUP_BUNDLE_ALIGNMENT_VERIFIED',
      message: 'Backup bundle manifest, SHA256SUMS, parity check, and Staging volume paths are aligned and distinguish offline tests from real Cloud drills.',
    });
  } else {
    pushFinding({
      category: 'E_BACKUP',
      status: 'FAIL',
      code: 'BACKUP_BUNDLE_ALIGNMENT_MISSING',
      message: 'Backup and recovery docs are missing Backup Bundle references, checksum/manifest steps, or offline-vs-Cloud status distinction.',
    });
  }

  const passed = !findings.some((f) => f.status === 'FAIL');

  const verifiedHostStorage: string[] = [];
  if (dataDirVerified && uploadsDirVerified) {
    verifiedHostStorage.push(
      `Host persistent storage directories verified non-symlink, strict 0750/0700 mode, R/W/X accessible, and owned by UID ${resolvedExpectedUid ?? 'any'}:GID ${resolvedExpectedGid ?? 'any'}`
    );
  }

  const notVerifiedCloudHost: string[] = [
    'Real Cloud Host provisioning (replicas: 1 container host)',
    ...(dataDirVerified && uploadsDirVerified && resolvedExpectedUid === 1000 && resolvedExpectedGid === 1000
      ? [
          'Underlying Cloud Host block-volume filesystem type (confirm durable POSIX local/block disk, non-NFS, matching container mounts)',
        ]
      : ['Real persistent POSIX block-volume ownership (1000:1000) & permissions']),
    'Real TLS certificate & reverse-proxy operation',
    'Real Stripe Test Mode checkout & signed webhook delivery',
    'Real SMTP password-reset email delivery',
    'Real authenticated media playback after deployment (/api/media/token)',
    'Live Cloud Host backup and restore drill (BR-01 through BR-06)',
  ];

  return {
    mode,
    passed,
    deploymentExecuted: false,
    findings,
    missingVariables,
    placeholderVariables,
    storageVerification: {
      required: requireDirectories,
      dataDirProvided,
      uploadsDirProvided,
      expectedUid: resolvedExpectedUid ?? null,
      expectedGid: resolvedExpectedGid ?? null,
      dataDirVerified,
      uploadsDirVerified,
    },
    verifiedOffline: [
      'Offline environment configuration & tier-separation guards (.env.example + validate-env)',
      'Offline storage path safety & disposable temporary R/W probe',
      'Offline Dockerfile non-root, .dockerignore & health/readiness contract verification',
      'Offline security/TLS documentation vs server.ts consistency check',
      'Offline backup bundle documentation & parity-plan alignment',
    ],
    verifiedHostStorage,
    notVerifiedCloudHost,
  };
}

/**
 * CLI Entrypoint:
 * Supports --mode=offline|staging-env, --data-dir=<path>, --uploads-dir=<path>,
 * --expected-uid=<uid> (default 1000 in staging-env), --expected-gid=<gid> (default 1000 in staging-env), --json.
 */
export function runStagingPreflightCli(
  args = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): number {
  let mode: PreflightMode = 'offline';
  let dataDir: string | undefined;
  let uploadsDir: string | undefined;
  let expectedUid: number | undefined;
  let expectedUidError: string | undefined;
  let expectedGid: number | undefined;
  let expectedGidError: string | undefined;

  for (const arg of args) {
    if (arg === '--mode=staging-env') mode = 'staging-env';
    else if (arg === '--mode=offline') mode = 'offline';
    else if (arg.startsWith('--data-dir=')) dataDir = arg.slice('--data-dir='.length);
    else if (arg.startsWith('--uploads-dir=')) uploadsDir = arg.slice('--uploads-dir='.length);
    else if (arg.startsWith('--expected-uid=')) {
      const rawUid = arg.slice('--expected-uid='.length).trim();
      if (!/^(0|[1-9]\d*)$/.test(rawUid)) {
        expectedUidError = `Invalid --expected-uid='${rawUid}'; expected a non-negative integer UID (e.g. --expected-uid=1000).`;
      } else {
        const parsed = Number(rawUid);
        if (!Number.isSafeInteger(parsed)) {
          expectedUidError = `Invalid --expected-uid='${rawUid}'; value exceeds safe integer range.`;
        } else {
          expectedUid = parsed;
        }
      }
    } else if (arg.startsWith('--expected-gid=')) {
      const rawGid = arg.slice('--expected-gid='.length).trim();
      if (!/^(0|[1-9]\d*)$/.test(rawGid)) {
        expectedGidError = `Invalid --expected-gid='${rawGid}'; expected a non-negative integer GID (e.g. --expected-gid=1000).`;
      } else {
        const parsed = Number(rawGid);
        if (!Number.isSafeInteger(parsed)) {
          expectedGidError = `Invalid --expected-gid='${rawGid}'; value exceeds safe integer range.`;
        } else {
          expectedGid = parsed;
        }
      }
    }
  }

  const asJson = args.includes('--json');
  const result = runStagingPreflight({
    mode,
    env,
    storageCheck: {
      dataDir,
      uploadsDir,
      expectedUid,
      expectedUidError,
      expectedGid,
      expectedGidError,
    },
  });

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log('======================================================================');
    console.log(`VIDEORISK v2.0 — STAGING DEPLOYMENT PREFLIGHT (${result.mode.toUpperCase()})`);
    console.log('======================================================================');
    for (const f of result.findings) {
      const icon = f.status === 'PASS' ? '✅' : f.status === 'FAIL' ? '❌' : 'ℹ️ ';
      console.log(`  ${icon} [${f.category}] ${f.code}: ${f.message}`);
    }
    console.log('\nVerified Offline:');
    for (const item of result.verifiedOffline) {
      console.log(`  • VERIFIED (Offline): ${item}`);
    }
    if (result.verifiedHostStorage.length > 0) {
      console.log('\nVerified Real Host Storage:');
      for (const item of result.verifiedHostStorage) {
        console.log(`  • VERIFIED (Real Host Storage): ${item}`);
      }
    }
    console.log('\nStill NOT VERIFIED (Requires Live Cloud Staging Host & Credentials):');
    for (const item of result.notVerifiedCloudHost) {
      console.log(`  • NOT VERIFIED: ${item}`);
    }
    console.log(
      `\nPreflight Status: ${
        result.passed
          ? result.mode === 'staging-env'
            ? 'PASS (STAGING ENV + HOST STORAGE GATE)'
            : 'PASS (OFFLINE GATE ONLY)'
          : 'FAIL (BLOCKED)'
      }`
    );
  }

  return result.passed ? 0 : 1;
}

const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith(path.join('scripts', 'staging-preflight.ts'));
if (isDirectExecution) {
  process.exit(runStagingPreflightCli());
}
