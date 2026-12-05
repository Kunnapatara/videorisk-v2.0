import express, { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import { storage } from '../storage';
import { jobOrchestrator } from '../pipeline/jobOrchestrator';
import { mediaInspector } from '../pipeline/mediaInspector';
import { speechTranscriptionAdapter } from '../pipeline/audioProcessor';
import { thumbnailInspector } from '../pipeline/thumbnailInspector';
import { creditService } from '../services/creditService';
import { billingService, ALLOWED_PAID_PLANS } from '../services/billingService';
import { emailService } from '../services/emailService';
import { ensureDemoFixtures, getDemoFixture } from '../fixtures/demoMedia';
import { channelIntelligenceEngine } from '../intelligence/channelIntelligence';
import {
  PolicyManifestIntegrityError,
  verifyPolicyVersionIntegrity,
} from '../intelligence/policyIntegrity';
import { analyticsService, ANALYTICS_EVENT_NAMES } from '../services/analyticsService';
import { isValidAnalyticsEventName } from '../services/analyticsSanitizer';
import { validateStripeWebhookSecret } from '../../../scripts/validate-env';
import {
  isAuthorizedAdminUser,
  isVerifiedOwnerUser,
} from '../services/ownerAuth';
import {
  validateSafeStoragePath as validateSafeStoragePathShared,
  isSafeUploadPath as isSafeUploadPathShared,
  collectScanMediaPaths,
  cleanupScanFrameDirectories,
  cleanupMediaPaths,
} from '../services/mediaCleanupService';
import {
  resolvePolicyStatus,
  sanitizeChannelRecordForApi,
  sanitizeComparisonForApi,
  sanitizeDetectionHistoryEventForApi,
  sanitizeErrorMessageForApi,
  sanitizeEvidenceRecordForApi,
  sanitizeFingerprintForApi,
  sanitizeOutcomeFeedbackForApi,
  sanitizePolicyVersionForApi,
  sanitizeReportForApi,
  sanitizeScanForApi,
} from '../services/intelligenceRepositoryService';
import {
  ALL_OUTCOME_FEEDBACK_VALUES,
  OUTCOME_FEEDBACK_CATEGORIES,
  OutcomeFeedbackError,
  getFeedbackForScan,
  queryUserFeedback,
  submitOutcomeFeedback,
} from '../services/outcomeFeedbackService';
import { executePermanentAccountDeletion } from '../services/accountDeletionService';
import {
  isProductionEnvironment,
  isValidIpOrCidr,
  parseStrictPositiveInt,
  resolveConfiguredAppOrigin,
  resolveEnvironmentSecurity,
  resolveRateLimitInt,
  validateAppOriginUrl,
  validateMediaTokenSecret,
  validateStripeSecretKeyFormat,
  validateTrustProxyValue,
} from '../config/environment';
import {
  AnalyticsEventName,
  DetectionHistoryStatus,
  EvidenceDomain,
  EvidenceStatus,
  FingerprintType,
  OutcomeFeedbackCategory,
  OutcomeFeedbackValue,
  ScanJob,
  ScanMode,
  UserAccount,
  CrossVideoPattern,
  ChannelCoverageReport,
  ChannelCoverageDetail,
  ChannelPatternsResponse,
  CrossVideoComparisonStatus
} from '../../types';

export const apiRouter = Router();
export const MIN_PASSWORD_LENGTH = 8;

// Ensure upload directory exists
const uploadDir = path.resolve(process.cwd(), 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Multer upload config for video media
const storageConfig = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const sanitizedExt = path.extname(file.originalname).toLowerCase() || '.mp4';
    cb(null, `videorisk_${uniqueSuffix}${sanitizedExt}`);
  }
});

const upload = multer({
  storage: storageConfig,
  limits: {
    fileSize: 500 * 1024 * 1024, // 500 MB max file size
  },
  fileFilter: (req, file, cb) => {
    const allowedMimes = ['video/mp4', 'video/quicktime', 'video/webm', 'video/x-matroska', 'video/avi'];
    const allowedExts = ['.mp4', '.mov', '.webm', '.mkv', '.avi'];
    const ext = path.extname(file.originalname).toLowerCase();

    if (allowedMimes.includes(file.mimetype) || allowedExts.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid video format. Supported formats: MP4, MOV, WebM, MKV.'));
    }
  }
});

// Multer upload config for thumbnail images
const thumbnailStorageConfig = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const sanitizedExt = path.extname(file.originalname).toLowerCase() || '.jpg';
    cb(null, `thumb_${uniqueSuffix}${sanitizedExt}`);
  }
});

const uploadThumbnail = multer({
  storage: thumbnailStorageConfig,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10 MB max image size
  },
  fileFilter: (req, file, cb) => {
    const allowedMimes = ['image/jpeg', 'image/png', 'image/webp'];
    const allowedExts = ['.jpg', '.jpeg', '.png', '.webp'];
    const ext = path.extname(file.originalname).toLowerCase();

    if (allowedMimes.includes(file.mimetype) || allowedExts.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid thumbnail format. Supported image formats: JPEG, PNG, WebP.'));
    }
  }
});

/**
 * Type-safe middleware wrapper for video uploads.
 * Invokes Multer to parse the 'video' field and cleanly intercepts file size and validation errors.
 */
const uploadVideoMiddleware: RequestHandler = (req, res, next) => {
  upload.single('video')(req as any, res as any, (err: any) => {
    if (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: 'Video file size exceeds 500 MB limit.' });
        }
        return res.status(400).json({ error: `Upload error: ${sanitizeErrorMessageForApi(err.message, 'Invalid upload.')}` });
      }
      return res.status(400).json({ error: sanitizeErrorMessageForApi(err.message, 'Invalid upload.') });
    }
    next();
  });
};

/**
 * Type-safe middleware wrapper for thumbnail image uploads.
 * Invokes Multer to parse the 'thumbnail' field and cleanly intercepts file size and validation errors.
 */
const uploadThumbnailMiddleware: RequestHandler = (req, res, next) => {
  uploadThumbnail.single('thumbnail')(req as any, res as any, (err: any) => {
    if (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: 'Thumbnail file size exceeds 10 MB limit.' });
        }
        return res.status(400).json({ error: `Upload error: ${sanitizeErrorMessageForApi(err.message, 'Invalid upload.')}` });
      }
      return res.status(400).json({ error: sanitizeErrorMessageForApi(err.message, 'Invalid upload.') });
    }
    next();
  });
};

/**
 * Validates that a file path is safely confined to the upload directory.
 * In non-production test environments, also allows temporary fixture directories.
 * Prevents directory traversal, symlink jumping, prefix-collision attacks, and directory deletions.
 */
function validateSafeStoragePath(candidatePath: string, options: { mustExist?: boolean } = {}): { isSafe: boolean; resolvedPath: string; error?: string } {
  return validateSafeStoragePathShared(candidatePath, {
    mustExist: options.mustExist,
    uploadDir,
    env: process.env,
  });
}

function isSafeUploadPath(candidatePath: string): boolean {
  return isSafeUploadPathShared(candidatePath, { uploadDir, env: process.env });
}

/**
 * Checks whether test-only account switching endpoints are permitted.
 * In production or when ENABLE_TEST_ACCOUNT_SWITCH is not true, returns false.
 */
function isTestSwitchingAllowed(): boolean {
  return !isProductionEnvironment(process.env) && process.env.ENABLE_TEST_ACCOUNT_SWITCH === 'true';
}

/**
 * Omit sensitive credentials (passwordHash, salt) from public user representation
 * and compute authoritative server-verified owner testing flag from OWNER_USER_ID.
 */
export function sanitizeUser(user: UserAccount, env: NodeJS.ProcessEnv = process.env) {
  const { passwordHash, salt, ...safeUser } = user;
  const ownerTestingMode = isVerifiedOwnerUser(user, env);
  return {
    ...safeUser,
    ownerTestingMode,
  };
}

/**
 * Extracts and authenticates user identity from request session tokens.
 * Supports Authorization Bearer token, x-session-token header, and cookie.
 * Returns null if token is missing, invalid, or expired.
 * Never silently converts an anonymous request into a shared default user.
 */
/**
 * Extracts and authenticates user identity from request session tokens.
 * Strictly supports Authorization Bearer token, x-session-token header, and cookie.
 * NEVER accepts session tokens from URL query strings (e.g. ?token= or ?sessionToken=)
 * to prevent token exposure in browser history, logs, and Referer headers.
 * Returns null if token is missing, invalid, or expired.
 */
export async function getAuthenticatedUser(req: Request): Promise<UserAccount | null> {
  let token: string | undefined;

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.substring(7).trim();
  } else if (req.headers['x-session-token']) {
    token = String(req.headers['x-session-token']).trim();
  } else if ((req as any).cookies?.vr_session) {
    token = String((req as any).cookies.vr_session).trim();
  }

  if (!token) {
    return null;
  }

  return await storage.users.getUserBySession(token);
}

/**
 * Enforces that the request has a valid, active user session.
 * Rejects anonymous, missing, expired, or invalid sessions with 401 Unauthorized.
 */
export async function requireAuth(req: Request, res: Response): Promise<UserAccount | null> {
  const existingUser = (req as any).user;
  if (existingUser) {
    return existingUser;
  }
  const user = await getAuthenticatedUser(req);
  if (!user) {
    res.status(401).json({ error: 'Unauthorized: A valid active session is required.' });
    return null;
  }
  (req as any).user = user;
  return user;
}

/**
 * Authorizes Admin privileges strictly by verified internal User ID comparison
 * (OWNER_USER_ID or ADMIN_USER_IDS).
 * Email-only matching (ADMIN_EMAILS) never grants Admin privileges.
 */
export function isAdminUser(user: UserAccount, env: NodeJS.ProcessEnv = process.env): boolean {
  return isAuthorizedAdminUser(user, env);
}

/**
 * Enforces both active authentication (401) and explicit administrator authorization (403).
 * Fails closed when OWNER_USER_ID and ADMIN_USER_IDS are unset or invalid.
 */
export async function requireAdmin(req: Request, res: Response): Promise<UserAccount | null> {
  const user = await requireAuth(req, res);
  if (!user) return null;

  if (!isAdminUser(user)) {
    res.status(403).json({ error: 'Forbidden: Administrator access is required.' });
    return null;
  }

  return user;
}

const ANALYTICS_DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function parseAnalyticsDateParam(
  raw: unknown,
  boundary: 'start' | 'end'
): { ok: true; value?: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Date parameter must be a valid ISO-8601 date or timestamp string.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: undefined };
  }
  if (ANALYTICS_DATE_ONLY_REGEX.test(trimmed)) {
    const iso = boundary === 'start' ? `${trimmed}T00:00:00.000Z` : `${trimmed}T23:59:59.999Z`;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== trimmed) {
      return { ok: false, error: `Invalid calendar date: ${trimmed}` };
    }
    return { ok: true, value: iso };
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    return { ok: false, error: `Invalid ISO-8601 date timestamp: ${trimmed}` };
  }
  return { ok: true, value: new Date(ms).toISOString() };
}

// ==============================================================================
// ISSUE B: SCOPED, SHORT-LIVED MEDIA ACCESS TOKENS (No Session Tokens in URL)
// ==============================================================================

/**
 * Server-authoritative secret for signing short-lived, resource-scoped media access tokens.
 * Kept isolated from primary session tokens and client credentials.
 * Production strictly requires a pre-shared, non-empty MEDIA_TOKEN_SECRET.
 */
let testInjectedSecret: string | null = null;
let devFallbackSecret: string | null = null;

export function setMediaTokenSecretForTest(secret: string | null): void {
  testInjectedSecret = secret;
}

export function validateAndGetMediaTokenSecret(env: NodeJS.ProcessEnv = process.env): string {
  if (testInjectedSecret !== null) {
    return testInjectedSecret;
  }

  const rawSecret = env.MEDIA_TOKEN_SECRET;
  const isProd = isProductionEnvironment(env);
  const validation = validateMediaTokenSecret(rawSecret, isProd);

  if (!validation.valid) {
    throw new Error(`[FATAL SECURITY CONFIGURATION ERROR] ${validation.message} Server startup aborted.`);
  }

  if (typeof rawSecret === 'string' && rawSecret.trim().length > 0) {
    return rawSecret.trim();
  }

  // Development / Test fallback: keep a stable secret per process lifecycle
  if (!devFallbackSecret) {
    devFallbackSecret = crypto.randomBytes(32).toString('hex');
  }
  return devFallbackSecret;
}

export interface MediaAccessTokenPayload {
  userId: string;
  resourceId: string; // canonical relative path or fileId, e.g. "videorisk_123.mp4"
  expiresAt: number;  // timestamp in milliseconds
  nonce: string;
}

/**
 * Sanitizes and enforces the server-authoritative media access token duration contract:
 * - Minimum: 10 seconds
 * - Maximum: 300 seconds
 * - Default: 120 seconds
 * - Decimals: Floored to integer
 * - Non-finite, NaN, Infinity, -Infinity, non-numeric: Default 120
 */
export function sanitizeMediaTokenDuration(durationSeconds: any): number {
  if (typeof durationSeconds === 'number' && Number.isFinite(durationSeconds) && !Number.isNaN(durationSeconds)) {
    return Math.min(300, Math.max(10, Math.floor(durationSeconds)));
  }
  return 120;
}

/**
 * Creates a cryptographically signed, short-lived media access token scoped strictly to a single resource.
 * Max duration: 300 seconds. Default duration: 120 seconds. Minimum duration: 10 seconds.
 */
export function createMediaAccessToken(
  userId: string,
  resourceId: string,
  durationSeconds: number = 120,
  options?: { nowMs?: number; secret?: string }
): string {
  if (!userId || typeof userId !== 'string') {
    throw new Error('Valid userId is required to create media access token.');
  }
  if (!resourceId || typeof resourceId !== 'string') {
    throw new Error('Valid resourceId is required to create media access token.');
  }

  // Enforce production contract: duration must be clamped strictly within [10, 300] seconds, default 120
  const safeDuration = sanitizeMediaTokenDuration(durationSeconds);
  const baseTime = (typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)) ? options.nowMs : Date.now();
  const normalizedResource = resourceId.replace(/^\/+/, '').trim();
  const payload: MediaAccessTokenPayload = {
    userId: userId.trim(),
    resourceId: normalizedResource,
    expiresAt: baseTime + (safeDuration * 1000),
    nonce: crypto.randomBytes(16).toString('hex')
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingSecret = options?.secret || validateAndGetMediaTokenSecret();
  const signature = crypto.createHmac('sha256', signingSecret).update(payloadB64).digest('base64url');
  return `${payloadB64}.${signature}`;
}

/**
 * Validates a media access token against the requested resource path and verifies:
 * 1. Correct cryptographic HMAC-SHA256 signature (constant-time comparison).
 * 2. Token has not expired.
 * 3. Token resourceId strictly matches the requested resource.
 * Returns the authenticated userId or null if invalid, expired, tampered, or out of scope.
 */
export function verifyMediaAccessToken(
  tokenStr: string | undefined | null,
  requestedRelativePath: string,
  options?: { nowMs?: number; secret?: string }
): { userId: string } | null {
  if (!tokenStr || typeof tokenStr !== 'string') {
    return null;
  }

  const trimmed = tokenStr.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }

  const [payloadB64, providedSig] = parts;

  // Verify HMAC signature in constant time
  const verificationSecret = options?.secret || validateAndGetMediaTokenSecret();
  const expectedSig = crypto.createHmac('sha256', verificationSecret).update(payloadB64).digest('base64url');
  const providedBuf = Buffer.from(providedSig);
  const expectedBuf = Buffer.from(expectedSig);

  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  // Parse and validate payload
  try {
    const rawJson = Buffer.from(payloadB64, 'base64url').toString('utf8');
    const payload: MediaAccessTokenPayload = JSON.parse(rawJson);

    if (!payload.userId || !payload.resourceId || !payload.expiresAt) {
      return null;
    }

    // Expiration check: production uses Date.now(); unit tests can inject nowMs if specified
    const currentTime = (typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)) ? options.nowMs : Date.now();
    if (currentTime >= payload.expiresAt) {
      return null;
    }

    // Strict Scope check:
    const normTokenResource = path.normalize(payload.resourceId).replace(/^\/+/, '');
    const normRequested = path.normalize(requestedRelativePath).replace(/^\/+/, '');

    const tokenBase = path.basename(normTokenResource);
    const reqBase = path.basename(normRequested);

    // Exact relative path match, or exact basename match for files inside root upload dir
    const isExactMatch = normTokenResource === normRequested;
    const isBasenameMatch = tokenBase === reqBase && (!normTokenResource.includes(path.sep) || normTokenResource === normRequested);

    // Proxy derivative matching: if token was granted for the parent video "video.mp4", allow its derived proxy "proxies/proxy_video.mp4"
    let isDerivedProxyMatch = false;
    if (normRequested.startsWith('proxies' + path.sep)) {
      const proxyStem = reqBase.replace(/^proxy_/, '').replace(/\.mp4$/i, '');
      const tokenStem = path.basename(normTokenResource, path.extname(normTokenResource));
      if (proxyStem === tokenStem) {
        isDerivedProxyMatch = true;
      }
    }

    if (!isExactMatch && !isBasenameMatch && !isDerivedProxyMatch) {
      return null; // Scope mismatch!
    }

    return { userId: payload.userId };
  } catch {
    return null;
  }
}

// ==============================================================================
// ISSUE A: TRUSTED PUBLIC MEDIA AUTHORIZATION (Explicit Allowlist Only)
// ==============================================================================

/**
 * Explicit allowlist of approved public demo/sample media assets.
 * Only exact filenames matching this allowlist and lacking any user ownership records
 * can be accessed unauthenticated.
 * Generic prefixes (e.g. "public_", "sample_public_") or path patterns are never trusted.
 */
export const TRUSTED_PUBLIC_MEDIA_ALLOWLIST = new Set<string>([
  'sample_public_demo.mp4',
  'sample_public_test.mp4',
  'public_demo_sample.mp4'
]);

export function registerTrustedPublicMedia(filename: string): void {
  const baseName = path.basename(filename.trim());
  if (baseName) {
    TRUSTED_PUBLIC_MEDIA_ALLOWLIST.add(baseName);
  }
}

export function unregisterTrustedPublicMedia(filename: string): void {
  const baseName = path.basename(filename.trim());
  if (baseName) {
    TRUSTED_PUBLIC_MEDIA_ALLOWLIST.delete(baseName);
  }
}

/**
 * Evaluates whether a media file is an explicitly approved public asset.
 * Hardened to enforce:
 * 1. Strict location binding: Only files located directly in the root of uploadDir are eligible.
 *    Files in any subdirectory (e.g. proxies/, frames/, nested subdirectories) are NEVER public.
 * 2. Strict relative path verification: No subdirectories, slashes, or traversal in requested relative path.
 * 3. Canonical path verification: Resolves symlinks to ensure target does not escape the public root or point into subdirectories.
 * 4. Explicit allowlist matching: File basename must match TRUSTED_PUBLIC_MEDIA_ALLOWLIST.
 * 5. Fails closed (returns false) on any ambiguity, invalid path, or non-matching location.
 */
export function isTrustedPublicMedia(resolvedPath: string, relativePath?: string): boolean {
  if (!resolvedPath || typeof resolvedPath !== 'string') {
    return false;
  }

  try {
    const uploadDirResolved = path.resolve(uploadDir);
    const targetResolved = path.resolve(resolvedPath);

    // 1. If relativePath is supplied, ensure it represents a direct child at the root (no subdirectories)
    if (relativePath !== undefined && relativePath !== null) {
      if (typeof relativePath !== 'string') return false;
      const cleanRel = relativePath.trim().replace(/^[/\\]+/, '');
      if (!cleanRel || cleanRel.includes('/') || cleanRel.includes('\\')) {
        return false;
      }
      const normRel = path.normalize(cleanRel);
      if (normRel.startsWith('..') || path.isAbsolute(normRel) || path.dirname(normRel) !== '.') {
        return false;
      }
    }

    // 2. Target must be directly inside uploadDir (parent directory must be exactly uploadDirResolved)
    if (path.dirname(targetResolved) !== uploadDirResolved) {
      return false;
    }

    // 3. Canonical symlink check: verify realpath is directly in real uploadDir
    if (fs.existsSync(targetResolved)) {
      try {
        const realUploadDir = fs.realpathSync(uploadDirResolved);
        const realTarget = fs.realpathSync(targetResolved);
        if (path.dirname(realTarget) !== realUploadDir) {
          return false;
        }
        // Ensure canonical basename matches resolved basename (no symlink alias trickery)
        if (path.basename(realTarget) !== path.basename(targetResolved)) {
          return false;
        }
      } catch {
        return false;
      }
    }

    // 4. Relative path from uploadDir must be exactly the filename without any directory component
    const relFromRoot = path.relative(uploadDirResolved, targetResolved);
    if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot) || relFromRoot.includes(path.sep)) {
      return false;
    }

    // 5. Must match an approved filename in the explicit allowlist
    const baseName = path.basename(targetResolved);
    return TRUSTED_PUBLIC_MEDIA_ALLOWLIST.has(baseName);
  } catch {
    return false;
  }
}

// ==============================================================================
// ISSUE C: STRICT OWNERSHIP RESOLUTION (Trusted Relationships, No Guessing)
// ==============================================================================

/**
 * Resolves the user account ID who owns a stored media file or scan artifact.
 * Strictly enforces:
 * 1. Exact canonical path matching against storage records (uploads and scans).
 * 2. Elimination of substring matching (e.g. no normPath.includes(scan.id)).
 * 3. Prevention of basename collision across different directories.
 * 4. Prevention of proxy stem collisions across multiple user accounts.
 * 5. Detection of conflicting records -> fails closed (returns null).
 * 6. Orphaned files without trusted relationships -> fails closed (returns null).
 */
export async function getMediaOwner(candidatePath: string): Promise<{ userId: string } | null> {
  let normPath: string;
  try {
    normPath = fs.existsSync(candidatePath) ? fs.realpathSync(candidatePath) : path.resolve(candidatePath);
  } catch {
    normPath = path.resolve(candidatePath);
  }

  const baseName = path.basename(normPath);
  const uploadDirResolved = path.resolve(uploadDir);

  // 1. Direct match in uploads repository by exact canonical filePath
  const uploadByPath = await storage.uploads.getUploadByPath(normPath);
  if (uploadByPath) {
    // Verify that the upload record's resolved path actually matches normPath
    if (path.resolve(uploadByPath.filePath) === normPath) {
      return { userId: uploadByPath.userId };
    }
  }

  // Check upload by fileId (primary key), but ONLY if the file is directly inside uploadDir
  // and its recorded filePath matches normPath (preventing cross-directory basename collisions)
  if (path.dirname(normPath) === uploadDirResolved) {
    const uploadByFileId = await storage.uploads.getUpload(baseName);
    if (uploadByFileId) {
      let recordResolved: string;
      try {
        recordResolved = fs.existsSync(uploadByFileId.filePath) 
          ? fs.realpathSync(uploadByFileId.filePath) 
          : path.resolve(uploadByFileId.filePath);
      } catch {
        recordResolved = path.resolve(uploadByFileId.filePath);
      }
      if (recordResolved === normPath) {
        return { userId: uploadByFileId.userId };
      }
    }
  }

  // 2. Direct exact match in scans repository
  const allScans = await storage.scans.getAllScans();
  const directMatchingScans = allScans.filter(scan => {
    const vMatch = scan.videoPath && path.resolve(scan.videoPath) === normPath;
    const tMatch = scan.thumbnailPath && path.resolve(scan.thumbnailPath) === normPath;
    const pMatch = scan.proxyPath && path.resolve(scan.proxyPath) === normPath;
    return vMatch || tMatch || pMatch;
  });

  if (directMatchingScans.length > 0) {
    const scanOwners = new Set(directMatchingScans.map(s => s.userId));
    if (scanOwners.size === 1) {
      return { userId: directMatchingScans[0].userId };
    }
    // Ambiguous conflict: Multiple distinct users own matching records -> fail closed!
    return null;
  }

  // 3. Proxy derivative matching: uploads/proxies/proxy_${sourceStem}.mp4
  const proxiesDir = path.resolve(uploadDirResolved, 'proxies');
  if (path.dirname(normPath) === proxiesDir && baseName.startsWith('proxy_') && baseName.endsWith('.mp4')) {
    const proxyStem = baseName.replace(/^proxy_/, '').replace(/\.mp4$/i, '');
    
    // Find all scans whose source video filename stem matches proxyStem exactly
    const matchingProxyScans = allScans.filter(scan => {
      if (scan.videoPath) {
        const vStem = path.basename(scan.videoPath, path.extname(scan.videoPath));
        if (vStem === proxyStem) return true;
      }
      if (scan.videoFilename) {
        const fStem = path.basename(scan.videoFilename, path.extname(scan.videoFilename));
        if (fStem === proxyStem) return true;
      }
      return false;
    });

    // Also check upload records whose source file stem matches proxyStem exactly
    const candidateOwners = new Set<string>();
    for (const scan of matchingProxyScans) {
      candidateOwners.add(scan.userId);
    }

    for (const ext of ['.mp4', '.mov', '.webm', '.mkv', '.avi']) {
      const up = await storage.uploads.getUpload(proxyStem + ext);
      if (up) {
        candidateOwners.add(up.userId);
      }
    }

    if (candidateOwners.size === 1) {
      const [singleOwner] = Array.from(candidateOwners);
      return { userId: singleOwner };
    }
    // If 0 matches (orphaned proxy) or >1 matches (cross-user collision): FAIL CLOSED!
    return null;
  }

  // 4. Frame snapshots: uploads/frames/${jobSubdir}/frame_xxx.jpg
  const framesDir = path.resolve(uploadDirResolved, 'frames');
  if (normPath.startsWith(framesDir + path.sep)) {
    const relFromFrames = path.relative(framesDir, normPath);
    const jobSubdir = relFromFrames.split(path.sep)[0];

    // Strictly match jobSubdir without substring ambiguity (never use includes)
    const matchingFrameScans = allScans.filter(scan => {
      if (jobSubdir === scan.id) return true;
      if (jobSubdir.startsWith(scan.id + '_')) {
        const suffix = jobSubdir.substring(scan.id.length + 1);
        // Suffix must be numeric or standard timestamp/random segment
        return /^[0-9]+(_[a-z0-9]+)?$/i.test(suffix);
      }
      return false;
    });

    const frameOwners = new Set(matchingFrameScans.map(s => s.userId));
    if (frameOwners.size === 1) {
      return { userId: matchingFrameScans[0].userId };
    }
    // If 0 matches or multiple conflicting scans: FAIL CLOSED!
    return null;
  }

  // No trusted relationship found -> FAIL CLOSED!
  return null;
}

/**
 * Secure file delivery handler for uploads directory.
 * Enforces:
 * 1. Directory traversal prevention (validateSafeStoragePath, URI decoding, null bytes check).
 * 2. Strict authentication & session verification (Bearer, x-session-token, cookie, or scoped media_token).
 *    NEVER accepts session tokens in URL query strings.
 * 3. Strict object-level authorization (IDOR protection: verifies that requesting user owns the media or associated scan).
 * 4. RFC 7233 byte-range streaming for audio/video players.
 * 5. Secure response headers (X-Content-Type-Options: nosniff, private cache control, Content-Type, Accept-Ranges).
 * 6. Directory listing prevention.
 */
export const secureUploadsHandler: RequestHandler = async (req: Request, res: Response, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return next();
  }

  try {
    let rawPath = '';
    if ((req.params as any)?.filePath) {
      rawPath = (req.params as any).filePath;
    } else if ((req.params as any)?.[0]) {
      rawPath = (req.params as any)[0];
    } else if (req.path) {
      rawPath = req.path.replace(/^\/+/, '');
    }

    if (!rawPath) {
      return res.status(400).json({ error: 'File path is required.' });
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      return res.status(400).json({ error: 'Malformed path encoding.' });
    }

    if (decodedPath.includes('\0')) {
      return res.status(400).json({ error: 'Null bytes are not permitted in file path.' });
    }

    // Resolve target path within upload directory
    const targetFullPath = path.resolve(uploadDir, decodedPath);

    // Validate path safety against traversal, symlink jumping, and directory escapes
    const validation = validateSafeStoragePath(targetFullPath);
    if (!validation.isSafe) {
      return res.status(403).json({ error: 'Access denied: Invalid or unsafe path.' });
    }

    const resolved = validation.resolvedPath;

    // Check file existence
    if (!fs.existsSync(resolved)) {
      return res.status(404).json({ error: 'File not found.' });
    }

    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      return res.status(403).json({ error: 'Directory listing is not permitted.' });
    }

    // Identify owner from storage records (uploads or scans)
    const owner = await getMediaOwner(resolved);

    // Trusted Public Sample detection (Issue A):
    // Only permit unauthenticated access if file is in explicit TRUSTED_PUBLIC_MEDIA_ALLOWLIST
    // AND has NO user ownership record in storage
    const isPublicApproved = !owner && isTrustedPublicMedia(resolved, decodedPath);

    if (!isPublicApproved) {
      // Authenticate requesting user:
      // 1. Primary session authentication via Authorization Bearer, x-session-token header, or vr_session cookie
      let authenticatedUserId: string | null = null;
      const sessionUser = await getAuthenticatedUser(req);
      if (sessionUser) {
        authenticatedUserId = sessionUser.id;
      }

      // 2. Resource-scoped, short-lived Media Access Token (Issue B):
      // Only accepted if passed via ?media_token= or ?mediaToken=
      // Note: Primary session tokens in ?token= or ?sessionToken= are strictly ignored and NOT accepted!
      if (!authenticatedUserId) {
        const queryMediaToken = (req.query?.media_token || req.query?.mediaToken);
        if (typeof queryMediaToken === 'string' && queryMediaToken.trim()) {
          const verified = verifyMediaAccessToken(queryMediaToken.trim(), decodedPath);
          if (verified) {
            authenticatedUserId = verified.userId;
          }
        }
      }

      // If unauthenticated by both session and valid media token: reject 401
      if (!authenticatedUserId) {
        return res.status(401).json({ error: 'Unauthorized: A valid active session or media access token is required.' });
      }

      // If an owner was identified, verify that the authenticated user owns this asset
      if (owner && owner.userId !== authenticatedUserId) {
        return res.status(403).json({ error: 'Access denied: You do not own this media asset.' });
      }

      // If the file is not tracked in storage and not an intentional public sample: fail closed (Issue C)
      if (!owner) {
        return res.status(403).json({ error: 'Access denied: Media asset is not associated with an authorized scan.' });
      }
    }

    // Determine MIME type
    const ext = path.extname(resolved).toLowerCase();
    const mimeMap: Record<string, string> = {
      '.mp4': 'video/mp4',
      '.mov': 'video/quicktime',
      '.webm': 'video/webm',
      '.mkv': 'video/x-matroska',
      '.avi': 'video/x-msvideo',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.svg': 'image/svg+xml',
      '.json': 'application/json',
      '.pdf': 'application/pdf',
      '.txt': 'text/plain'
    };
    const contentType = mimeMap[ext] || 'application/octet-stream';

    // Set secure response headers
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
    res.setHeader('Accept-Ranges', 'bytes');

    if (req.method === 'HEAD') {
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', stat.size);
      return res.status(200).end();
    }

    const fileSize = stat.size;
    const range = req.headers.range;

    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!match) {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.status(416).json({ error: 'Range Not Satisfiable' });
      }

      const rawStart = match[1];
      const rawEnd = match[2];

      let start = 0;
      let end = fileSize - 1;

      if (rawStart === '' && rawEnd !== '') {
        const suffix = parseInt(rawEnd, 10);
        if (isNaN(suffix) || suffix <= 0) {
          res.setHeader('Content-Range', `bytes */${fileSize}`);
          return res.status(416).json({ error: 'Range Not Satisfiable' });
        }
        start = Math.max(0, fileSize - suffix);
        end = fileSize - 1;
      } else if (rawStart !== '') {
        start = parseInt(rawStart, 10);
        if (rawEnd !== '') {
          end = parseInt(rawEnd, 10);
        }
      } else {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.status(416).json({ error: 'Range Not Satisfiable' });
      }

      if (isNaN(start) || isNaN(end) || start < 0 || start > end || start >= fileSize) {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.status(416).json({ error: 'Range Not Satisfiable' });
      }

      if (end >= fileSize) {
        end = fileSize - 1;
      }

      const chunkSize = (end - start) + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.setHeader('Content-Length', chunkSize);
      res.setHeader('Content-Type', contentType);

      const stream = fs.createReadStream(resolved, { start, end });
      stream.on('error', (err) => {
        console.error('[Upload Streaming Error]', err?.message || err);
        if (!res.headersSent) res.status(500).end();
      });
      stream.pipe(res);
    } else {
      res.status(200);
      res.setHeader('Content-Length', fileSize);
      res.setHeader('Content-Type', contentType);

      const stream = fs.createReadStream(resolved);
      stream.on('error', (err) => {
        console.error('[Upload Streaming Error]', err?.message || err);
        if (!res.headersSent) res.status(500).end();
      });
      stream.pipe(res);
    }
  } catch (err: any) {
    console.error('[Upload Serve Error]', err?.message || err);
    res.status(500).json({ error: 'Failed to retrieve media file.' });
  }
};

export { parseStrictPositiveInt, resolveRateLimitInt, isValidIpOrCidr };

/**
 * Safely parses positive integers from environment configuration with fallback to secure default.
 * Guarantees that invalid, empty, negative, or zero inputs cannot silently disable rate limits.
 */
export function parsePositiveInt(val: string | undefined, defaultValue: number): number {
  return resolveRateLimitInt(val, undefined, defaultValue);
}

/**
 * Safely extracts client IP address respecting Express's configured trust-proxy semantics.
 * Does NOT blindly trust unvalidated X-Forwarded-For headers.
 * Relies on req.ip (which Express securely populates only when trust proxy is configured),
 * falling back to socket remote address.
 */
export function getClientIp(req: Request): string {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (typeof ip === 'string' && ip.startsWith('::ffff:')) {
    return ip.substring(7);
  }
  return ip;
}

/**
 * Validates and configures reverse proxy trust settings for Express.
 * Fails safely to false if an invalid or unparseable configuration is provided.
 */
export function configureTrustProxy(app: express.Express, rawVal: string | undefined): void {
  const result = validateTrustProxyValue(rawVal);
  if (!result.valid) {
    console.error(`[SECURITY ERROR] Invalid TRUST_PROXY configuration value "${rawVal}". Defaulting to trust proxy: false for security.`);
    app.set('trust proxy', false);
    return;
  }
  if (result.mode === 'unrestricted') {
    console.warn(
      '[SECURITY WARNING] TRUST_PROXY is set to unrestricted "true". ' +
      'This trusts all X-Forwarded-For headers from any connecting client. ' +
      'Ensure the application is NOT directly accessible without passing through your edge proxy/load balancer. ' +
      'Prefer configuring an exact hop count (e.g. TRUST_PROXY=1) or trusted subnet CIDR range.'
    );
  }
  app.set('trust proxy', result.normalizedValue);
}

/**
 * Express middleware requiring an authenticated user session.
 * Rejects unauthenticated requests with HTTP 401 before any downstream upload/processing runs.
 */
export const requireAuthMiddleware: RequestHandler = async (req, res, next) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) {
      return;
    }
    next();
  } catch (err: any) {
    res.status(500).json({ error: 'Authentication check failed.' });
  }
};

interface UploadRateLimitConfig {
  userAction: string;
  ipAction: string;
  networkErrorMessage: string;
  accountErrorMessage: string;
}

function createUploadRateLimitMiddleware(config: UploadRateLimitConfig): RequestHandler {
  return async (req, res, next) => {
    try {
      const user = (req as any).user;
      if (!user) {
        res.status(401).json({ error: 'Unauthorized: A valid active session is required.' });
        return;
      }

      const clientIp = getClientIp(req);

      // 1. Authenticated user quota limit (UPLOAD_USER_RATE_LIMIT takes precedence over legacy UPLOAD_RATE_LIMIT)
      const userLimit = resolveRateLimitInt(process.env.UPLOAD_USER_RATE_LIMIT, process.env.UPLOAD_RATE_LIMIT, 10);
      const userWindow = resolveRateLimitInt(process.env.UPLOAD_USER_RATE_WINDOW, process.env.UPLOAD_RATE_WINDOW, 600); // 10 minutes
      const userKey = `user_${user.id}`;

      // 2. Separate IP quota limit (prevents multi-account abuse from the same IP)
      const ipLimit = resolveRateLimitInt(process.env.UPLOAD_IP_RATE_LIMIT, undefined, 20);
      const ipWindow = resolveRateLimitInt(process.env.UPLOAD_IP_RATE_WINDOW, undefined, 600); // 10 minutes
      const ipKey = `ip_${clientIp}`;

      // 3. Atomically check and consume both quotas together:
      // If either quota is exhausted, NEITHER quota is consumed.
      const multiStatus = await storage.rateLimits.consumeRateLimits([
        { key: userKey, action: config.userAction, limit: userLimit, windowSeconds: userWindow },
        { key: ipKey, action: config.ipAction, limit: ipLimit, windowSeconds: ipWindow }
      ]);

      if (!multiStatus.allowed) {
        res.setHeader('Retry-After', String(multiStatus.retryAfter));
        const isIpBlocked = multiStatus.rejectedSpec?.action === config.ipAction;
        res.status(429).json({
          error: isIpBlocked ? config.networkErrorMessage : config.accountErrorMessage,
          retryAfter: multiStatus.retryAfter
        });
        return;
      }

      next();
    } catch (err: any) {
      console.error('[Upload Rate Limit Error]:', err?.message || err);
      res.status(500).json({ error: 'Failed to evaluate upload rate limit.' });
    }
  };
}

/**
 * Rate-limiting middleware for video file uploads.
 * Runs AFTER requireAuthMiddleware (ensuring the user is authenticated)
 * and BEFORE uploadVideoMiddleware (Multer), preventing unauthenticated or
 * rate-limited requests from writing large video files to the server disk.
 *
 * Enforces dual limits:
 * 1. User account quota: Prevents a single authenticated user from flooding storage.
 * 2. Client IP quota: Prevents sybil attacks spanning multiple accounts from the same IP.
 */
export const uploadRateLimitMiddleware: RequestHandler = createUploadRateLimitMiddleware({
  userAction: 'upload_video',
  ipAction: 'upload_video_ip',
  networkErrorMessage: 'Upload rate limit exceeded for your network. Please wait before uploading another video.',
  accountErrorMessage: 'Upload rate limit exceeded for your account. Please wait before uploading another video.',
});

/**
 * Rate-limiting middleware for thumbnail image uploads.
 * Runs AFTER requireAuthMiddleware (ensuring the user is authenticated)
 * and BEFORE uploadThumbnailMiddleware (Multer), preventing unauthenticated or
 * rate-limited requests from writing thumbnail files to the server disk.
 *
 * Uses dedicated thumbnail actions so thumbnail uploads do not weaken video upload quotas,
 * while enforcing both authenticated user and client IP quotas atomically.
 */
export const thumbnailUploadRateLimitMiddleware: RequestHandler = createUploadRateLimitMiddleware({
  userAction: 'upload_thumbnail',
  ipAction: 'upload_thumbnail_ip',
  networkErrorMessage: 'Thumbnail upload rate limit exceeded for your network. Please wait before uploading another thumbnail.',
  accountErrorMessage: 'Thumbnail upload rate limit exceeded for your account. Please wait before uploading another thumbnail.',
});

export const feedbackRateLimitMiddleware: RequestHandler = async (req, res, next) => {
  try {
    const user = (req as any).user;
    if (!user) {
      res.status(401).json({ error: 'Unauthorized: A valid active session is required.' });
      return;
    }

    const clientIp = getClientIp(req);
    const userLimit = resolveRateLimitInt(process.env.FEEDBACK_USER_RATE_LIMIT, undefined, 30);
    const userWindow = resolveRateLimitInt(process.env.FEEDBACK_USER_RATE_WINDOW, undefined, 60);
    const ipLimit = resolveRateLimitInt(process.env.FEEDBACK_IP_RATE_LIMIT, undefined, 60);
    const ipWindow = resolveRateLimitInt(process.env.FEEDBACK_IP_RATE_WINDOW, undefined, 60);

    const multiStatus = await storage.rateLimits.consumeRateLimits([
      { key: `user_${user.id}`, action: 'feedback_user', limit: userLimit, windowSeconds: userWindow },
      { key: `ip_${clientIp}`, action: 'feedback_ip', limit: ipLimit, windowSeconds: ipWindow },
    ]);

    if (!multiStatus.allowed) {
      res.setHeader('Retry-After', String(multiStatus.retryAfter));
      res.status(429).json({
        error: 'Feedback submission rate limit exceeded. Please wait before submitting again.',
        retryAfter: multiStatus.retryAfter,
      });
      return;
    }

    next();
  } catch (err: any) {
    console.error('[Feedback Rate Limit Error]:', err?.message || err);
    res.status(500).json({ error: 'Failed to evaluate feedback rate limit.' });
  }
};

async function resolveActivePolicyAttribution(): Promise<{
  policyVersion: string | null;
  policySnapshotChecksum: string | null;
  policyStatus: ReturnType<typeof resolvePolicyStatus>;
}> {
  if (!storage.policyVersions) {
    return {
      policyVersion: null,
      policySnapshotChecksum: null,
      policyStatus: 'LEGACY_UNVERSIONED',
    };
  }
  const active = await storage.policyVersions.getActivePolicyVersion();
  if (!active) {
    return {
      policyVersion: null,
      policySnapshotChecksum: null,
      policyStatus: 'LEGACY_UNVERSIONED',
    };
  }
  const integrity = verifyPolicyVersionIntegrity(active);
  if (!integrity.integrityVerified) {
    throw new PolicyManifestIntegrityError(
      `Active policy version '${active.versionId}' failed integrity verification: ${integrity.integrityReason || integrity.integrityStatus}`
    );
  }
  return {
    policyVersion: active.versionId,
    policySnapshotChecksum: active.snapshotChecksum,
    policyStatus: resolvePolicyStatus(active.versionId),
  };
}

/**
 * Pre-upload authorization check for re-scanning.
 * Ensures the parent scan exists, belongs to the authenticated user, and user has available credits
 * before Multer parses any multipart file upload.
 */
export const validateRescanAuthorization: RequestHandler = async (req, res, next) => {
  try {
    const user = (req as any).user || await getAuthenticatedUser(req);
    if (!user) {
      res.status(401).json({ error: 'Unauthorized: A valid active session is required.' });
      return;
    }

    const parentScan = await storage.scans.getScan(req.params.id);
    if (!parentScan) {
      res.status(404).json({ error: 'Original scan not found.' });
      return;
    }
    if (parentScan.userId !== user.id) {
      res.status(403).json({ error: 'Access denied: Cannot re-scan video belonging to another user.' });
      return;
    }

    const isOwnerTesting = isVerifiedOwnerUser(user, process.env);
    if (!isOwnerTesting && user.creditsRemaining <= 0) {
      res.status(402).json({ 
        error: 'Insufficient credits for re-scan. Please top up your balance.',
        creditsRemaining: user.creditsRemaining 
      });
      return;
    }

    (req as any).parentScan = parentScan;
    next();
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to authorize re-scan.' });
  }
};

// 1. Process Liveness & Service Readiness Endpoints (Public)
apiRouter.get('/health', (req: Request, res: Response) => {
  res.json({
    status: 'ok',
    service: 'VideoRisk'
  });
});

apiRouter.get('/health/liveness', (req: Request, res: Response) => {
  res.json({
    status: 'ok',
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

apiRouter.get('/health/readiness', async (req: Request, res: Response) => {
  const checks: Record<string, { status: 'healthy' | 'degraded' | 'unhealthy'; message?: string; details?: any }> = {};
  let isCoreReady = true;

  // 1. Storage repository & persistence mode check
  const envSec = resolveEnvironmentSecurity(process.env);
  const isProd = envSec.isProduction;

  try {
    if ((storage as any).db && typeof (storage as any).db.prepare === 'function') {
      const row = (storage as any).db.prepare('SELECT 1 as alive;').get();
      if (row && row.alive === 1) {
        const dbPath = (storage as any).dbPath || 'sqlite.db';
        const isMemory = dbPath === ':memory:' || String(dbPath).includes('mode=memory');

        if (isProd && isMemory) {
          // In production, an in-memory SQLite database does not survive restarts and fails readiness
          checks.database = {
            status: 'unhealthy',
            message: 'In-memory database detected in production. Production strictly requires persistent file-based or external storage.',
            details: { storageMode: 'memory', path: ':memory:' }
          };
          isCoreReady = false;
        } else {
          checks.database = {
            status: 'healthy',
            message: isMemory ? 'Operational in in-memory mode (development/test non-persistent storage).' : 'SQLite database connected and persistent.',
            details: { storageMode: isMemory ? 'memory' : 'file', path: isMemory ? ':memory:' : path.basename(dbPath) }
          };
        }
      } else {
        checks.database = { status: 'unhealthy', message: 'Database returned unexpected ping result.' };
        isCoreReady = false;
      }
    } else {
      if (isProd) {
        checks.database = {
          status: 'unhealthy',
          message: 'In-memory mock storage detected in production. Production strictly requires persistent storage.',
          details: { storageMode: 'in_memory_mock' }
        };
        isCoreReady = false;
      } else {
        checks.database = { status: 'healthy', message: 'In-memory storage ready for development/test.', details: { storageMode: 'in_memory_mock' } };
      }
    }
  } catch (err: any) {
    checks.database = { status: 'unhealthy', message: 'Database query execution failed.' };
    isCoreReady = false;
  }

  // 2. Upload storage writeability probe (safe temporary file write & cleanup)
  const probeFile = path.join(uploadDir, `.probe_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.tmp`);
  try {
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    fs.writeFileSync(probeFile, 'probe_test', { encoding: 'utf8' });
    fs.unlinkSync(probeFile);
    checks.storage = { status: 'healthy', message: 'Upload storage is writable and accessible.' };
  } catch (err: any) {
    // Attempt cleanup if file was created before failure
    try {
      if (fs.existsSync(probeFile)) fs.unlinkSync(probeFile);
    } catch {}
    checks.storage = { status: 'unhealthy', message: 'Upload storage writeability probe failed: directory is not writable.' };
    isCoreReady = false;
  }

  // 2b. Media Access Token Secret readiness check (aligned with startup and validate-env)
  const mediaSecretValidation = validateMediaTokenSecret(process.env.MEDIA_TOKEN_SECRET, isProd);
  checks.mediaSecurity = {
    status: mediaSecretValidation.valid ? 'healthy' : 'unhealthy',
    message: mediaSecretValidation.message,
    details: {
      configured: mediaSecretValidation.code !== 'MISSING' && mediaSecretValidation.code !== 'DEV_RANDOM_FALLBACK',
      valid: mediaSecretValidation.valid,
      code: mediaSecretValidation.code,
      isProductionMode: isProd
    }
  };
  if (!mediaSecretValidation.valid) {
    isCoreReady = false;
  }

  // 3. Billing gateway readiness check (non-disclosing, canonical format-validated)
  const rawKey = process.env.STRIPE_SECRET_KEY ? process.env.STRIPE_SECRET_KEY.trim() : '';
  const rawWebhook = process.env.STRIPE_WEBHOOK_SECRET ? process.env.STRIPE_WEBHOOK_SECRET.trim() : '';

  const keyValidation = validateStripeSecretKeyFormat(rawKey);
  const hasSecretKey = keyValidation.present;
  const hasWebhookSecret = rawWebhook.length > 0;
  const isKeyLive = keyValidation.mode === 'live';
  const isKeyTest = keyValidation.mode === 'test';
  // Authoritative Stripe webhook secret format validation via shared validator
  const webhookValidation = validateStripeWebhookSecret(rawWebhook);
  const isWebhookFormatValid = hasWebhookSecret && webhookValidation.isValid;
  const isKeyFormatValid = keyValidation.validFormat;

  const originConfig = resolveConfiguredAppOrigin(process.env);
  let isOriginHttpsValid = true;
  if (isProd) {
    if (!originConfig.rawOrigin) {
      isOriginHttpsValid = false;
    } else {
      isOriginHttpsValid = validateAppOriginUrl(
        originConfig.rawOrigin,
        true,
        originConfig.variable || 'APP_BASE_URL'
      ).valid;
    }
  }

  let billingStatus: 'healthy' | 'degraded' | 'unhealthy' = 'healthy';
  let billingMessage = 'Billing operational.';
  const requireLiveBilling = envSec.requiresLivePayments;
  const isStagingBilling = envSec.isStaging;
  const billingMode = isKeyLive ? 'live' : (isKeyTest ? 'test' : (hasSecretKey ? 'custom' : 'disabled'));

  if (envSec.hasConflict) {
    billingStatus = 'degraded';
    billingMessage = envSec.conflicts[0].message;
  } else if (!hasSecretKey && !hasWebhookSecret) {
    billingStatus = isProd ? 'degraded' : 'healthy';
    billingMessage = isStagingBilling
      ? 'Stripe billing credentials unconfigured in staging environment.'
      : isProd
        ? 'Stripe billing credentials unconfigured in production environment.'
        : 'Stripe credentials unconfigured; running in free/simulation billing mode.';
  } else if (hasSecretKey && !isKeyFormatValid) {
    billingStatus = 'degraded';
    billingMessage = 'Malformed STRIPE_SECRET_KEY (expected sk_live_... or sk_test_...).';
  } else if (hasWebhookSecret && !isWebhookFormatValid) {
    billingStatus = 'degraded';
    billingMessage = 'Malformed STRIPE_WEBHOOK_SECRET (expected whsec_... format).';
  } else if (!hasSecretKey || !hasWebhookSecret) {
    billingStatus = 'degraded';
    billingMessage = 'Partial billing configuration: both STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET are required for complete checkout & webhook processing.';
  } else if (isStagingBilling && isKeyLive) {
    billingStatus = 'degraded';
    billingMessage = 'Staging environment forbids Stripe live credentials (sk_live_...); configure sk_test_... keys instead.';
  } else if (isStagingBilling && !isKeyTest) {
    billingStatus = 'degraded';
    billingMessage = 'Staging environment requires Stripe test credentials (sk_test_... or rk_test_...).';
  } else if (requireLiveBilling && !isKeyLive) {
    billingStatus = 'degraded';
    billingMessage = 'Production requires Stripe live credentials (sk_live_...), but test key was detected.';
  } else if (isProd && !isOriginHttpsValid) {
    billingStatus = 'degraded';
    billingMessage = isStagingBilling
      ? 'Staging requires a valid non-localhost HTTPS APP_BASE_URL for Stripe checkout and portal redirects.'
      : 'Production requires a valid non-localhost HTTPS APP_BASE_URL for Stripe checkout and portal redirects.';
  } else {
    billingStatus = 'healthy';
    billingMessage = isStagingBilling
      ? 'Stripe billing ready in staging (test) mode.'
      : `Stripe billing ready in ${billingMode} mode.`;
  }

  const keyValidForTier = isStagingBilling
    ? isKeyTest
    : requireLiveBilling
      ? isKeyLive
      : isKeyFormatValid;

  checks.billing = {
    status: billingStatus,
    message: billingMessage,
    details: {
      mode: billingMode,
      deploymentEnv: envSec.deploymentEnv || (isProd ? 'production' : 'development'),
      isProductionMode: isProd,
      isStagingMode: isStagingBilling,
      requiresLivePayments: requireLiveBilling,
      originConfiguredValid: isOriginHttpsValid,
      checkoutAvailable: hasSecretKey && keyValidForTier && !envSec.hasConflict && (!isProd || isOriginHttpsValid),
      webhooksAvailable: hasWebhookSecret && isWebhookFormatValid && !envSec.hasConflict
    }
  };

  // 4. Optional Whisper STT readiness check (cached compatibility initialization; never blocks core readiness)
  const sanitizeReadinessText = (raw?: string | null): string | null => {
    if (!raw || typeof raw !== 'string') return null;
    const redacted = raw
      .replace(/[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n\s]+\\)+([^\\/:*?"<>|\r\n\s]+)/g, '[redacted-path]/$1')
      .replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, (match) => `[redacted-path]/${path.posix.basename(match)}`)
      .trim();
    return redacted.slice(0, 260) || null;
  };

  try {
    const compatEnvFlag = (process.env.WHISPER_VERIFY_COMPATIBILITY || '').trim().toLowerCase();
    const compatExplicitlyDisabled = compatEnvFlag === 'false';
    const compatRequired = compatEnvFlag === 'true' || (isProd && !compatExplicitlyDisabled);
    const defaultSpeechFixture = path.resolve(process.cwd(), 'tests', 'fixtures', 'speech', 'whisper_speech_16k.wav');
    const configuredFixturePath = process.env.WHISPER_COMPAT_AUDIO_PATH;
    const fixtureAvailable = Boolean(
      (configuredFixturePath && fs.existsSync(configuredFixturePath)) ||
      (!configuredFixturePath && fs.existsSync(defaultSpeechFixture))
    );
    const expectedTranscriptConfigured = Boolean((process.env.WHISPER_COMPAT_EXPECTED_TRANSCRIPT || '').trim().length > 0);
    const isSyntheticFixtureEnv = (process.env.WHISPER_COMPAT_SYNTHETIC_FIXTURE || '').trim().toLowerCase() === 'true';

    const sttValidation = await speechTranscriptionAdapter.validateRuntime();
    const binaryStatus =
      sttValidation.status === 'UNCONFIGURED'
        ? 'UNCONFIGURED'
        : !sttValidation.executableFound
          ? 'MISSING_EXECUTABLE'
          : !sttValidation.isExecutable
            ? 'NON_EXECUTABLE'
            : sttValidation.status === 'ERROR' && !sttValidation.modelFound && sttValidation.runtimeType === 'unconfigured'
              ? 'ERROR'
              : 'READY';
    const modelStatus = !sttValidation.isConfigured
      ? 'UNCONFIGURED'
      : sttValidation.modelFound
        ? 'READY'
        : !sttValidation.modelConfigured
          ? 'NOT_CONFIGURED'
          : sttValidation.diagnosticCode === 'MODEL_INCOMPATIBLE' ||
              sttValidation.diagnosticCode === 'MODEL_NOT_READABLE' ||
              sttValidation.diagnosticCode === 'MODEL_SHA256_MISMATCH' ||
              sttValidation.diagnosticCode === 'MODEL_EXPECTED_HASH_MISSING' ||
              sttValidation.diagnosticCode === 'MODEL_EXPECTED_HASH_INVALID'
            ? sttValidation.diagnosticCode
            : 'MISSING_MODEL';

    const modelSha256Details = {
      modelSha256Verified: Boolean(sttValidation.modelSha256Verified),
      modelIntegrityStatus: sttValidation.modelIntegrityStatus || 'NOT_APPLICABLE',
      modelSha256Source: sttValidation.modelSha256Source || 'none',
      modelSha256: sttValidation.modelSha256 || null,
      expectedModelSha256: sttValidation.expectedModelSha256 || null,
    };

    const baseLanguageDetails = {
      modelName: sttValidation.modelName || null,
      modelType: sttValidation.modelType || 'unconfigured',
      supportedLanguages: Array.isArray(sttValidation.supportedLanguages) ? sttValidation.supportedLanguages : [],
      verifiedLanguages: [] as string[],
      thaiSpeechSupported: Boolean(sttValidation.thaiSpeechSupported),
      thaiSpeechVerified: false,
      transcriptionLanguage: sttValidation.transcriptionLanguage || 'unset',
      languageLimitation: sttValidation.languageLimitation || null,
    };

    const strictProvenanceMode = (process.env.WHISPER_STRICT_PROVENANCE || '').trim().toLowerCase() === 'true';

    if (sttValidation.status === 'UNCONFIGURED') {
      checks.whisperStt = {
        status: 'healthy',
        message: 'Optional local Whisper STT not configured; acoustic speech analysis remains active.',
        details: {
          configured: false,
          runtimeType: sttValidation.runtimeType,
          binaryStatus,
          modelStatus,
          ...modelSha256Details,
          ...baseLanguageDetails,
          runtimeCompatibilityStatus: 'UNCONFIGURED',
          runtimeCompatible: false,
          runtimeExecutionStatus: 'UNCONFIGURED',
          transcriptComparisonStatus: 'NOT_COMPARED',
          humanSpeechProvenanceStatus: 'UNTRUSTED_NO_MANIFEST_ENTRY',
          provenanceTrustTier: 'UNTRUSTED',
          verificationStates: ['NOT_VERIFIED'],
          signatureVerified: false,
          signatureKeyId: null,
          strictProvenanceMode,
          speechTranscriptStatus: 'SPEECH_TRANSCRIPT_UNVERIFIED',
          fixtureProvenance: null,
          fixtureAvailable,
          expectedTranscriptConfigured,
          transcriptComparison: null,
          failureReason: null,
          lastVerification: null,
          diagnosticCode: sttValidation.diagnosticCode || 'UNCONFIGURED',
          compatibilityStatus: 'UNCONFIGURED',
          runtimeExecutionVerified: false,
          speechTranscriptVerified: false,
          compatibilityVerified: false
        }
      };
    } else if (sttValidation.status !== 'READY') {
      const safeReason = sanitizeReadinessText(sttValidation.details) || `Whisper STT preflight check reported ${sttValidation.status}.`;
      checks.whisperStt = {
        status: 'degraded',
        message: safeReason,
        details: {
          configured: true,
          runtimeType: sttValidation.runtimeType,
          validationStatus: sttValidation.status,
          binaryStatus,
          modelStatus,
          ...modelSha256Details,
          ...baseLanguageDetails,
          runtimeCompatibilityStatus: 'FAILED',
          runtimeCompatible: false,
          runtimeExecutionStatus: 'FAILED',
          transcriptComparisonStatus: 'NOT_COMPARED',
          humanSpeechProvenanceStatus: isSyntheticFixtureEnv ? 'SYNTHETIC_FIXTURE' : 'UNTRUSTED_NO_MANIFEST_ENTRY',
          provenanceTrustTier: 'UNTRUSTED',
          verificationStates: ['NOT_VERIFIED'],
          signatureVerified: false,
          signatureKeyId: null,
          strictProvenanceMode,
          speechTranscriptStatus: 'SPEECH_TRANSCRIPT_UNVERIFIED',
          fixtureProvenance: null,
          fixtureAvailable,
          expectedTranscriptConfigured,
          transcriptComparison: null,
          failureReason: safeReason,
          lastVerification: {
            timestamp: new Date().toISOString(),
            fromCache: false,
            executionDurationMs: 0,
            diagnosticCode: sttValidation.diagnosticCode || 'IDENTITY_CONTRACT_MISMATCH'
          },
          diagnosticCode: sttValidation.diagnosticCode || 'IDENTITY_CONTRACT_MISMATCH',
          compatibilityStatus: 'FAILED',
          runtimeExecutionVerified: false,
          speechTranscriptVerified: false,
          compatibilityVerified: false
        }
      };
    } else if (compatExplicitlyDisabled) {
      checks.whisperStt = {
        status: 'healthy',
        message: `Whisper STT runtime (${sttValidation.runtimeType}) binary/model preflight ready; runtime compatibility verification disabled via WHISPER_VERIFY_COMPATIBILITY=false (runtime execution and speech transcript remain UNVERIFIED).`,
        details: {
          configured: true,
          runtimeType: sttValidation.runtimeType,
          validationStatus: sttValidation.status,
          binaryStatus,
          modelStatus,
          ...modelSha256Details,
          ...baseLanguageDetails,
          runtimeCompatibilityStatus: 'UNVERIFIED',
          runtimeCompatible: false,
          runtimeExecutionStatus: 'UNVERIFIED',
          transcriptComparisonStatus: 'NOT_COMPARED',
          humanSpeechProvenanceStatus: isSyntheticFixtureEnv ? 'SYNTHETIC_FIXTURE' : 'UNTRUSTED_NO_MANIFEST_ENTRY',
          provenanceTrustTier: 'UNTRUSTED',
          verificationStates: ['NOT_VERIFIED'],
          signatureVerified: false,
          signatureKeyId: null,
          strictProvenanceMode,
          speechTranscriptStatus: 'SPEECH_TRANSCRIPT_UNVERIFIED',
          fixtureProvenance: null,
          fixtureAvailable,
          expectedTranscriptConfigured,
          transcriptComparison: null,
          failureReason: null,
          lastVerification: null,
          diagnosticCode: 'READY',
          compatibilityStatus: 'UNVERIFIED',
          runtimeExecutionVerified: false,
          speechTranscriptVerified: false,
          compatibilityVerified: false,
          compatibilityRequired: false
        }
      };
    } else {
      const compat = await speechTranscriptionAdapter.initializeRuntime({
        isSyntheticFixture: isSyntheticFixtureEnv
      });
      const lastVerification = {
        timestamp: compat.verifiedAt || new Date().toISOString(),
        fromCache: Boolean(compat.fromCache),
        executionDurationMs: compat.executionDurationMs,
        diagnosticCode: compat.diagnosticCode
      };

      if (compat.compatible) {
        const speechVerified = compat.speechTranscriptVerified === true && compat.speechTranscriptStatus === 'SPEECH_TRANSCRIPT_VERIFIED';
        const compatStatus = speechVerified ? 'SPEECH_TRANSCRIPT_VERIFIED' : 'RUNTIME_EXECUTION_VERIFIED';
        const verifiedLanguages = Array.isArray(compat.verifiedLanguages)
          ? compat.verifiedLanguages
          : (speechVerified && compat.fixtureProvenance?.transcriptLanguage
              ? [String(compat.fixtureProvenance.transcriptLanguage).trim().toLowerCase()]
              : []);
        const thaiSpeechVerified = Boolean(
          compat.thaiSpeechVerified &&
          verifiedLanguages.includes('th') &&
          compat.validation?.modelType !== 'english-only'
        );
        checks.whisperStt = {
          status: 'healthy',
          message: speechVerified
            ? `Whisper STT runtime (${compat.runtimeType}) verified for both runtime execution and human speech transcript matching (${compat.provenanceTrustTier}).`
            : `Whisper STT runtime (${compat.runtimeType}) compatibility/execution verified ONLY; speech transcript verification remains SPEECH_TRANSCRIPT_UNVERIFIED (${compat.humanSpeechProvenanceStatus}).`,
          details: {
            configured: true,
            runtimeType: compat.runtimeType,
            validationStatus: sttValidation.status,
            binaryStatus,
            modelStatus,
            ...modelSha256Details,
            ...baseLanguageDetails,
            supportedLanguages: compat.validation?.supportedLanguages || baseLanguageDetails.supportedLanguages,
            thaiSpeechSupported: Boolean(compat.validation?.thaiSpeechSupported),
            verifiedLanguages,
            thaiSpeechVerified,
            runtimeCompatibilityStatus: compat.runtimeCompatibilityStatus,
            runtimeCompatible: compat.runtimeCompatible,
            runtimeExecutionStatus: compat.runtimeExecutionStatus,
            transcriptComparisonStatus: compat.transcriptComparisonStatus,
            humanSpeechProvenanceStatus: compat.humanSpeechProvenanceStatus,
            provenanceTrustTier: compat.provenanceTrustTier,
            verificationStates: compat.verificationStates,
            signatureVerified: Boolean(compat.fixtureProvenance?.signatureVerified),
            signatureKeyId: compat.fixtureProvenance?.signatureKeyId || null,
            strictProvenanceMode,
            speechTranscriptStatus: compat.speechTranscriptStatus,
            fixtureProvenance: compat.fixtureProvenance || null,
            fixtureAvailable: true,
            expectedTranscriptConfigured,
            transcriptComparison: compat.transcriptComparison || null,
            failureReason: null,
            lastVerification,
            diagnosticCode: compat.diagnosticCode,
            compatibilityStatus: compatStatus,
            runtimeExecutionVerified: compat.runtimeExecutionStatus === 'RUNTIME_EXECUTION_VERIFIED',
            speechTranscriptVerified: speechVerified,
            compatibilityVerified: compat.compatibilityVerified, // Runtime compatibility ONLY
            fromCache: Boolean(compat.fromCache)
          }
        };
      } else if (compat.diagnosticCode === 'SPEECH_FIXTURE_NOT_FOUND') {
        const safeReason = sanitizeReadinessText(compat.details);
        checks.whisperStt = {
          status: compatRequired ? 'degraded' : 'healthy',
          message: compatRequired
            ? `Whisper STT runtime (${sttValidation.runtimeType}) preflight passed, but speech compatibility fixture (WHISPER_COMPAT_AUDIO_PATH) is missing while verification is required.`
            : `Whisper STT runtime (${sttValidation.runtimeType}) binary/model preflight ready; runtime execution and speech transcript remain UNVERIFIED (no speech compatibility fixture configured).`,
          details: {
            configured: true,
            runtimeType: sttValidation.runtimeType,
            validationStatus: sttValidation.status,
            binaryStatus,
            modelStatus,
            ...modelSha256Details,
            ...baseLanguageDetails,
            runtimeCompatibilityStatus: compat.runtimeCompatibilityStatus,
            runtimeCompatible: false,
            runtimeExecutionStatus: 'UNVERIFIED',
            transcriptComparisonStatus: 'NOT_COMPARED',
            humanSpeechProvenanceStatus: compat.humanSpeechProvenanceStatus,
            provenanceTrustTier: compat.provenanceTrustTier,
            verificationStates: compat.verificationStates,
            signatureVerified: Boolean(compat.fixtureProvenance?.signatureVerified),
            signatureKeyId: compat.fixtureProvenance?.signatureKeyId || null,
            strictProvenanceMode,
            speechTranscriptStatus: 'SPEECH_TRANSCRIPT_UNVERIFIED',
            fixtureProvenance: compat.fixtureProvenance || null,
            fixtureAvailable: false,
            expectedTranscriptConfigured,
            transcriptComparison: null,
            failureReason: compatRequired ? safeReason : null,
            lastVerification,
            diagnosticCode: compat.diagnosticCode,
            compatibilityStatus: 'UNVERIFIED',
            runtimeExecutionVerified: false,
            speechTranscriptVerified: false,
            compatibilityVerified: false,
            compatibilityRequired: compatRequired
          }
        };
      } else {
        const safeReason = sanitizeReadinessText(compat.details) || `Whisper STT compatibility check failed (${compat.diagnosticCode}).`;
        checks.whisperStt = {
          status: 'degraded',
          message: safeReason,
          details: {
            configured: true,
            runtimeType: compat.runtimeType,
            validationStatus: sttValidation.status,
            binaryStatus,
            modelStatus,
            ...modelSha256Details,
            ...baseLanguageDetails,
            runtimeCompatibilityStatus: compat.runtimeCompatibilityStatus,
            runtimeCompatible: false,
            runtimeExecutionStatus: compat.runtimeExecutionStatus,
            transcriptComparisonStatus: compat.transcriptComparisonStatus,
            humanSpeechProvenanceStatus: compat.humanSpeechProvenanceStatus,
            provenanceTrustTier: compat.provenanceTrustTier,
            verificationStates: compat.verificationStates,
            signatureVerified: Boolean(compat.fixtureProvenance?.signatureVerified),
            signatureKeyId: compat.fixtureProvenance?.signatureKeyId || null,
            strictProvenanceMode,
            speechTranscriptStatus: compat.speechTranscriptStatus,
            fixtureProvenance: compat.fixtureProvenance || null,
            fixtureAvailable,
            expectedTranscriptConfigured,
            transcriptComparison: compat.transcriptComparison || null,
            failureReason: safeReason,
            lastVerification,
            diagnosticCode: compat.diagnosticCode,
            compatibilityStatus: 'FAILED',
            runtimeExecutionVerified: compat.runtimeExecutionStatus === 'RUNTIME_EXECUTION_VERIFIED',
            speechTranscriptVerified: false,
            compatibilityVerified: false
          }
        };
      }
    }
  } catch (err: any) {
    checks.whisperStt = {
      status: 'degraded',
      message: 'Whisper STT readiness check encountered an unexpected error.',
      details: {
        configured: true,
        modelName: null,
        modelType: 'unconfigured',
        supportedLanguages: [],
        verifiedLanguages: [],
        thaiSpeechSupported: false,
        thaiSpeechVerified: false,
        transcriptionLanguage: 'unset',
        languageLimitation: 'Whisper STT readiness check failed unexpectedly; language capability is unverified.',
        runtimeCompatibilityStatus: 'FAILED',
        runtimeCompatible: false,
        runtimeExecutionStatus: 'FAILED',
        transcriptComparisonStatus: 'NOT_COMPARED',
        humanSpeechProvenanceStatus: 'UNTRUSTED_NO_MANIFEST_ENTRY',
        provenanceTrustTier: 'UNTRUSTED',
        verificationStates: ['NOT_VERIFIED'],
        signatureVerified: false,
        signatureKeyId: null,
        strictProvenanceMode: (process.env.WHISPER_STRICT_PROVENANCE || '').trim().toLowerCase() === 'true',
        speechTranscriptStatus: 'SPEECH_TRANSCRIPT_UNVERIFIED',
        fixtureProvenance: null,
        failureReason: 'Unexpected readiness probe error.',
        compatibilityStatus: 'FAILED',
        runtimeExecutionVerified: false,
        speechTranscriptVerified: false,
        compatibilityVerified: false
      }
    };
  }

  // Overall readiness logic:
  // Core readiness (database + writeable storage) must be healthy for app to serve requests.
  // In production, degraded billing or optional Whisper STT does not bring down core application if optional/unconfigured.
  const isReady = isCoreReady && (isProd ? (checks.billing.status !== 'unhealthy') : true);
  const statusCode = isReady ? 200 : 503;

  res.status(statusCode).json({
    status: isReady ? 'ready' : 'not_ready',
    coreReadiness: isCoreReady ? 'healthy' : 'unhealthy',
    billingReadiness: checks.billing.status,
    checks,
    timestamp: new Date().toISOString()
  });
});

// 2. Authentication & Account Management (Public)
apiRouter.post('/auth/register', async (req: Request, res: Response) => {
  try {
    const clientIp = getClientIp(req);
    const registerLimit = resolveRateLimitInt(process.env.AUTH_REGISTER_RATE_LIMIT, process.env.AUTH_REGISTRATION_RATE_LIMIT, 30);
    const registerWindow = resolveRateLimitInt(process.env.AUTH_REGISTER_RATE_WINDOW, process.env.AUTH_REGISTRATION_RATE_WINDOW, 900); // 15 minutes

    const regStatus = await storage.rateLimits.consumeRateLimit(clientIp, 'auth_register', registerLimit, registerWindow);
    if (!regStatus.allowed) {
      res.setHeader('Retry-After', String(regStatus.retryAfter));
      return res.status(429).json({ 
        error: 'Too many registration attempts. Please wait before trying again.',
        retryAfter: regStatus.retryAfter
      });
    }

    const { email, password } = req.body || {};
    if (!email || typeof email !== 'string' || !email.includes('@')) {
      return res.status(400).json({ error: 'A valid email address is required.' });
    }
    if (!password || typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.` });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const existing = await storage.users.getUserByEmail(normalizedEmail);
    if (existing) {
      return res.status(400).json({ error: 'An account with this email already exists.' });
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = crypto.scryptSync(password, salt, 64).toString('hex');

    const newUser = await storage.users.createUser(
      normalizedEmail,
      passwordHash,
      salt,
      10, // 10 free minutes starter credits
      'free'
    );

    const sessionToken = await storage.users.createSession(newUser.id);

    await analyticsService.trackSafe({
      eventName: 'user_registered',
      userId: newUser.id,
      idempotencyKey: `user_registered:${newUser.id}`,
      properties: {
        registrationMethod: 'email_password',
      },
    });

    if (newUser.plan === 'free' && newUser.freeTrialClaimed === true && newUser.creditsRemaining > 0) {
      await analyticsService.trackSafe({
        eventName: 'trial_activated',
        userId: newUser.id,
        idempotencyKey: `trial_activated:${newUser.id}`,
        properties: {
          trialType: 'free_starter',
          grantedCredits: newUser.creditsRemaining,
        },
      });
    }

    res.status(201).json({
      user: sanitizeUser(newUser),
      token: sessionToken,
      message: 'Account successfully registered.'
    });
  } catch (err: any) {
    console.error('[Auth Register Error]:', err?.message || err);
    res.status(500).json({ error: 'Registration service temporarily unavailable. Please try again later.' });
  }
});

apiRouter.post('/auth/login', async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body || {};
    if (!email || typeof email !== 'string' || !password || typeof password !== 'string') {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    // 1. IP-based brute-force limit (AUTH_LOGIN_IP_RATE_LIMIT takes precedence over legacy AUTH_LOGIN_RATE_LIMIT)
    const clientIp = getClientIp(req);
    const loginIpLimit = resolveRateLimitInt(process.env.AUTH_LOGIN_IP_RATE_LIMIT, process.env.AUTH_LOGIN_RATE_LIMIT, 20);
    const loginIpWindow = resolveRateLimitInt(process.env.AUTH_LOGIN_IP_RATE_WINDOW, process.env.AUTH_LOGIN_RATE_WINDOW, 900); // 15 minutes

    // 2. Account identifier limit (normalized, length-limited, and SHA-256 hashed to avoid storing raw emails)
    const normalizedEmail = email.toLowerCase().trim().slice(0, 255);
    const accountHash = crypto.createHash('sha256').update(normalizedEmail).digest('hex').slice(0, 32);
    const accountKey = `acct_${accountHash}`;
    const acctLimit = resolveRateLimitInt(process.env.AUTH_LOGIN_ACCOUNT_RATE_LIMIT, undefined, 5);
    const acctWindow = resolveRateLimitInt(process.env.AUTH_LOGIN_ACCOUNT_RATE_WINDOW, undefined, 900); // 15 minutes

    // 3. Atomically check and consume both login rate limits:
    // If either limit is exceeded, neither quota is consumed and expensive scrypt hashing is avoided.
    const loginStatus = await storage.rateLimits.consumeRateLimits([
      { key: clientIp, action: 'auth_login', limit: loginIpLimit, windowSeconds: loginIpWindow },
      { key: accountKey, action: 'auth_login_account', limit: acctLimit, windowSeconds: acctWindow }
    ]);

    if (!loginStatus.allowed) {
      res.setHeader('Retry-After', String(loginStatus.retryAfter));
      const isAcctBlocked = loginStatus.rejectedSpec?.action === 'auth_login_account';
      return res.status(429).json({ 
        error: isAcctBlocked
          ? 'Too many login attempts for this account. Please wait before trying again.'
          : 'Too many login attempts from this network. Please wait before trying again.',
        retryAfter: loginStatus.retryAfter
      });
    }

    // 3. Credential verification (applied only AFTER both rate-limit checks pass)
    const user = await storage.users.getUserByEmail(normalizedEmail);
    if (!user || !user.passwordHash || !user.salt) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const computedHash = crypto.scryptSync(password, user.salt, 64).toString('hex');
    if (!crypto.timingSafeEqual(Buffer.from(user.passwordHash, 'hex'), Buffer.from(computedHash, 'hex'))) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const sessionToken = await storage.users.createSession(user.id);
    res.json({
      user: sanitizeUser(user),
      token: sessionToken,
    });
  } catch (err: any) {
    console.error('[Auth Login Error]:', err?.message || err);
    res.status(500).json({ error: 'Authentication service temporarily unavailable. Please try again later.' });
  }
});

apiRouter.post('/auth/logout', async (req: Request, res: Response) => {
  try {
    const authHeader = req.headers.authorization;
    let token: string | undefined;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7).trim();
    } else if (req.headers['x-session-token']) {
      token = String(req.headers['x-session-token']).trim();
    } else if ((req as any).cookies?.vr_session) {
      token = String((req as any).cookies.vr_session).trim();
    }
    if (token) {
      await storage.users.deleteSession(token);
    }
    res.json({ success: true, message: 'Logged out successfully.' });
  } catch (err: any) {
    res.status(500).json({ error: 'Logout failed.' });
  }
});

// Permanent Self-Service Account Deletion (Protected: Requires Auth + Explicit Confirmation)
apiRouter.delete('/auth/account', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const body = (req.body && typeof req.body === 'object') ? req.body : {};
    const confirmFlag = body.confirm === true;
    const rawConfirmation = typeof body.confirmation === 'string' ? body.confirmation.trim().toUpperCase() : '';
    const isExplicitlyConfirmed =
      confirmFlag && (rawConfirmation === 'DELETE' || rawConfirmation === 'DELETE MY ACCOUNT');

    if (!isExplicitlyConfirmed) {
      return res.status(400).json({
        error: 'Explicit deletion confirmation is required. Provide confirm: true and confirmation: "DELETE".',
        code: 'CONFIRMATION_REQUIRED',
      });
    }

    if (body.password !== undefined && body.password !== null && String(body.password) !== '') {
      if (typeof body.password !== 'string') {
        return res.status(400).json({ error: 'Invalid password format.' });
      }
      if (!user.passwordHash || !user.salt) {
        return res.status(401).json({ error: 'Password verification failed.' });
      }
      const computedHash = crypto.scryptSync(body.password, user.salt, 64).toString('hex');
      if (!crypto.timingSafeEqual(Buffer.from(user.passwordHash, 'hex'), Buffer.from(computedHash, 'hex'))) {
        return res.status(401).json({ error: 'Invalid account password.' });
      }
    }

    const result = await executePermanentAccountDeletion(user, {
      storage,
      uploadDir,
      env: process.env,
      isTrustedPublicMediaFn: (p) => isTrustedPublicMedia(p),
    });

    if (!result.ok) {
      return res.status(result.statusCode).json({
        error: result.error,
        ...(result.code ? { code: result.code } : {}),
        ...(result.status ? { status: result.status } : {}),
      });
    }

    res.json({
      success: true,
      deletedUserId: result.deletedUserId,
      anonymizedSubjectId: result.anonymizedSubjectId,
      filesRemoved: result.filesRemoved ?? 0,
      archivedBillingRecords: result.archivedBillingRecords ?? 0,
      message: 'Account and associated personal media and scan data permanently deleted.',
    });
  } catch (err: any) {
    console.error('[Account Deletion Error]:', err?.message || err);
    res.status(500).json({ error: 'Failed to permanently delete account.' });
  }
});

// Password Recovery: Request Reset Token (Public, Non-enumerating, Rate-limited)
apiRouter.post('/auth/forgot-password', async (req: Request, res: Response) => {
  try {
    const { email } = req.body;
    if (!email || typeof email !== 'string' || !email.includes('@')) {
      return res.status(400).json({ error: 'A valid email address is required.' });
    }

    const clientIp = getClientIp(req);
    const fpStatus = await storage.rateLimits.consumeRateLimit(clientIp, 'forgot_password', 5, 900);
    if (!fpStatus.allowed) {
      res.setHeader('Retry-After', String(fpStatus.retryAfter));
      return res.status(429).json({ 
        error: 'Too many password reset requests. Please wait a few minutes before trying again.',
        retryAfter: fpStatus.retryAfter
      });
    }

    const normalizedEmail = email.toLowerCase().trim();
    const user = await storage.users.getUserByEmail(normalizedEmail);

    let devResetToken: string | undefined;

    if (user) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const expiresAt = new Date(Date.now() + 3600000).toISOString(); // 1 hour expiration

      await storage.passwordReset.createResetToken(user.id, tokenHash, expiresAt);

      // Safe development/test-only exposure; raw reset tokens are NEVER returned in Production or Staging Mode,
      // even when ENABLE_DEV_RESET_TOKEN=true.
      if (!isProductionEnvironment(process.env)) {
        devResetToken = rawToken;
      }

      // Real configurable SMTP delivery; non-enumerating and fail-safe on missing config or transport failure.
      try {
        await emailService.sendPasswordResetEmail(
          {
            recipientEmail: user.email,
            resetToken: rawToken,
            expiresInMinutes: 60,
          },
          process.env
        );
      } catch {
        // Delivery failure must never disclose account existence or SMTP internals via HTTP response
      }
    }

    // Strict non-enumerating response: never reveals whether email exists
    res.json({
      success: true,
      message: 'If an account exists with that email address, password reset instructions have been generated.',
      ...(devResetToken ? { devResetToken } : {})
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Unable to process password reset request.' });
  }
});

// Password Recovery: Confirm Reset (Public, Single-Use Token, Invalidate Sessions)
apiRouter.post('/auth/reset-password', async (req: Request, res: Response) => {
  try {
    const { token, newPassword } = req.body;
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'Reset token is required.' });
    }
    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({ error: `New password must be at least ${MIN_PASSWORD_LENGTH} characters long.` });
    }

    const clientIp = getClientIp(req);
    const rpStatus = await storage.rateLimits.consumeRateLimit(clientIp, 'reset_password_attempt', 10, 900);
    if (!rpStatus.allowed) {
      res.setHeader('Retry-After', String(rpStatus.retryAfter));
      return res.status(429).json({ 
        error: 'Too many reset attempts. Please wait before trying again.',
        retryAfter: rpStatus.retryAfter
      });
    }

    const tokenHash = crypto.createHash('sha256').update(token.trim()).digest('hex');
    const resetRecord = await storage.passwordReset.getResetToken(tokenHash);

    if (!resetRecord) {
      return res.status(400).json({ error: 'Invalid or expired password reset token.' });
    }

    if (resetRecord.usedAt) {
      return res.status(400).json({ error: 'This password reset token has already been used.' });
    }

    if (new Date(resetRecord.expiresAt) < new Date()) {
      return res.status(400).json({ error: 'This password reset token has expired. Please request a new one.' });
    }

    const user = await storage.users.getUser(resetRecord.userId);
    if (!user) {
      return res.status(400).json({ error: 'Associated user account no longer exists.' });
    }

    // Scrypt password hash
    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = crypto.scryptSync(newPassword, salt, 64).toString('hex');

    await storage.users.updateUser(user.id, {
      passwordHash,
      salt
    });

    // Mark single-use token as permanently used
    await storage.passwordReset.markTokenUsed(tokenHash);

    // Invalidate all active sessions for this user to revoke unauthorized access
    await storage.passwordReset.revokeAllUserSessions(user.id);

    res.json({
      success: true,
      message: 'Your password has been successfully reset. Please sign in with your new password.'
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to reset password.' });
  }
});

// Authenticated session check (Protected)
apiRouter.get('/auth/me', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const safe = sanitizeUser(user);
    res.json({
      ...safe,
      user: safe
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve session user.' });
  }
});

// Test Account listing — Gated strictly to development/test environments
apiRouter.get('/auth/accounts', async (req: Request, res: Response) => {
  if (!isTestSwitchingAllowed()) {
    return res.status(403).json({ error: 'Forbidden: Test account listing is disabled in this environment.' });
  }

  try {
    const allUsers = await storage.users.listUsers();
    const safeList = allUsers.map(u => ({
      id: u.id,
      email: u.email,
      plan: u.plan,
      creditsRemaining: u.creditsRemaining,
      totalScansCount: u.totalScansCount
    }));
    res.json(safeList);
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to list test accounts.' });
  }
});

// Test Account switcher — Gated strictly to development/test environments
apiRouter.post('/auth/switch-account', async (req: Request, res: Response) => {
  if (!isTestSwitchingAllowed()) {
    return res.status(403).json({ error: 'Forbidden: Account switching is disabled in this environment.' });
  }

  try {
    const { userId, email } = req.body;
    let targetUser: UserAccount | null = null;

    if (userId) {
      targetUser = await storage.users.getUser(userId);
    } else if (email) {
      targetUser = await storage.users.getUserByEmail(email);
    }

    if (!targetUser) {
      return res.status(404).json({ error: 'Target account not found.' });
    }

    const sessionToken = await storage.users.createSession(targetUser.id);
    res.json({
      user: sanitizeUser(targetUser),
      token: sessionToken,
      message: `Switched account to ${targetUser.email}`
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to switch account.' });
  }
});

apiRouter.post('/auth/switch-demo-user', async (req: Request, res: Response) => {
  if (!isTestSwitchingAllowed()) {
    return res.status(403).json({ error: 'Forbidden: Account switching is disabled in this environment.' });
  }

  try {
    const { userId, email } = req.body;
    let targetUser: UserAccount | null = null;

    if (userId) {
      targetUser = await storage.users.getUser(userId);
    } else if (email) {
      targetUser = await storage.users.getUserByEmail(email);
    }

    if (!targetUser) {
      return res.status(404).json({ error: 'Target account not found.' });
    }

    const sessionToken = await storage.users.createSession(targetUser.id);
    res.json({
      user: sanitizeUser(targetUser),
      token: sessionToken,
      message: `Switched account to ${targetUser.email}`
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to switch account.' });
  }
});

// 3. User & Usage Profile (Protected)
apiRouter.get('/user', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;
    res.json(sanitizeUser(user));
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve user account.' });
  }
});

apiRouter.post('/user/plan', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const { plan } = req.body;
    
    // Free trial can only be claimed once across the account lifecycle
    if (plan === 'free') {
      const result = await storage.users.claimFreeTrial(user.id);
      if (result.alreadyClaimed) {
        return res.status(409).json({
          error: 'Free trial has already been claimed for this account.',
          alreadyClaimed: true,
          user: sanitizeUser(result.user),
        });
      }
      await analyticsService.trackSafe({
        eventName: 'trial_activated',
        userId: user.id,
        idempotencyKey: `trial_activated:${user.id}`,
        properties: {
          trialType: 'free_plan_claim',
          grantedCredits: 10,
        },
      });
      return res.json(sanitizeUser(result.user));
    }

    // Paid tiers (creator, pro, agency, audit_once) MUST go through checkout session
    res.status(400).json({ 
      error: 'Paid plans require a verified checkout session. Please initiate checkout via /api/billing/checkout.',
      planRequested: plan
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update plan.' });
  }
});

// 4. Production Billing & Checkout Routes
apiRouter.post('/billing/checkout', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const { planId, originUrl } = req.body || {};
    if (!planId || !ALLOWED_PAID_PLANS.includes(planId as any)) {
      return res.status(400).json({ 
        error: `Valid paid plan ID is required for checkout. Allowed plans: ${ALLOWED_PAID_PLANS.join(', ')}` 
      });
    }

    const trustedOrigin = billingService.resolveTrustedCheckoutOrigin({
      requestedOrigin: req.headers.origin,
      bodyOrigin: originUrl !== undefined && originUrl !== null ? originUrl : undefined,
    });

    const session = await billingService.createCheckoutSession({
      userId: user.id,
      planId,
      originUrl: trustedOrigin,
    });

    res.json(session);
  } catch (err: any) {
    console.error('[API] Checkout session creation failed:', err.message);
    const statusCode = (err.statusCode && err.statusCode >= 400 && err.statusCode < 600 && err.statusCode !== 401)
      ? err.statusCode
      : 400;
    res.status(statusCode).json({ error: sanitizeErrorMessageForApi(err.message, 'Failed to create checkout session.') });
  }
});

// Webhook endpoint with fail-closed cryptographic signature verification and idempotency
apiRouter.post('/billing/webhook', async (req: Request, res: Response) => {
  try {
    const signature = req.headers['stripe-signature'] as string | undefined;
    const rawBody = (req as any).rawBody as Buffer | undefined;

    const isProd = isProductionEnvironment(process.env);

    if (isProd) {
      if (!signature) {
        return res.status(400).json({ error: 'Missing stripe-signature header.' });
      }
      if (!rawBody || !Buffer.isBuffer(rawBody) || rawBody.length === 0) {
        return res.status(400).json({ error: 'Missing raw request payload for webhook verification.' });
      }
    } else {
      if (!rawBody && !signature) {
        return res.status(400).json({ error: 'Missing webhook payload.' });
      }
    }

    const payloadBuffer = rawBody || Buffer.from(JSON.stringify(req.body));
    const result = await billingService.handleWebhook(payloadBuffer, signature || '');
    res.json(result);
  } catch (err: any) {
    console.error('[API Webhook Error]', err.message);
    res.status(400).json({ error: sanitizeErrorMessageForApi(err.message, 'Webhook processing failed.') });
  }
});

apiRouter.get('/billing/session-status', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const { sessionId, plan, mode } = req.query as { sessionId?: string; plan?: string; mode?: string };
    if (!sessionId) {
      return res.status(400).json({ error: 'sessionId query parameter is required.' });
    }

    const envSec = resolveEnvironmentSecurity(process.env);
    const requireLive = envSec.isProduction;

    if (mode === 'simulation') {
      if (requireLive) {
        return res.status(403).json({ error: 'Simulated checkout is disabled in production.' });
      }
      if (!plan || !ALLOWED_PAID_PLANS.includes(plan as any)) {
        return res.status(400).json({ 
          error: `Valid paid plan is required for simulated checkout (${ALLOWED_PAID_PLANS.join(', ')}).` 
        });
      }
      const updatedUser = await billingService.completeSimulatedCheckout(sessionId, plan, user.id);
      return res.json({ status: 'complete', paymentStatus: 'paid', mode: 'simulation', user: sanitizeUser(updatedUser) });
    }

    // Real verification via Stripe
    if (!billingService.isStripeClientConfigured()) {
      if (requireLive) {
        return res.status(503).json({ error: 'Stripe gateway is unconfigured in production.' });
      }
      return res.status(400).json({ error: 'Invalid checkout session or payment provider unconfigured.' });
    }

    const verification = await billingService.verifyAndSynchronizeSession(sessionId, user.id);
    return res.json({
      status: verification.status,
      paymentStatus: verification.paymentStatus,
      planId: verification.planId,
      livemode: verification.livemode,
      entitlementActive: verification.entitlementActive,
      user: verification.user ? sanitizeUser(verification.user) : undefined,
      message: verification.message
    });
  } catch (err: any) {
    const statusCode = (err.statusCode && err.statusCode >= 400 && err.statusCode < 500 && err.statusCode !== 401) ? err.statusCode : 400;
    res.status(statusCode).json({ error: sanitizeErrorMessageForApi(err.message, 'Failed to verify session status.') });
  }
});

// Create Customer Portal Session (Self-service Subscription Management & Cancellation)
apiRouter.post('/billing/create-portal-session', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const requestedReturnUrl = req.body && req.body.returnUrl ? String(req.body.returnUrl) : undefined;
    const portal = await billingService.createCustomerPortalSession(user.id, requestedReturnUrl);
    res.json(portal);
  } catch (err: any) {
    const statusCode = (err.statusCode && err.statusCode >= 400 && err.statusCode < 600 && err.statusCode !== 401) ? err.statusCode : 500;
    res.status(statusCode).json({ error: sanitizeErrorMessageForApi(err.message, 'Failed to create customer portal session.') });
  }
});

apiRouter.get('/usage', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const stats = await storage.usage.getUsageStats(user.id);
    res.json({ user: sanitizeUser(user), stats });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve usage stats.' });
  }
});

apiRouter.get('/plans', async (req: Request, res: Response) => {
  try {
    const plans = await storage.billing.getPlans();
    res.json(plans);
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve plans.' });
  }
});

apiRouter.get('/billing/plans', async (req: Request, res: Response) => {
  try {
    const plans = await storage.billing.getPlans();
    res.json(plans);
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve plans.' });
  }
});

// Authenticated user billing & subscription summary
apiRouter.get('/billing/summary', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const subscriptions = await storage.billing.getSubscriptionsByUserId(user.id);
    const sortedSubs = [...subscriptions].sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    const latestSub = sortedSubs[0] || null;

    res.json({
      user: sanitizeUser(user),
      email: user.email,
      plan: user.plan,
      creditsRemaining: user.creditsRemaining,
      creditsUsedTotal: user.creditsUsedTotal,
      totalScansCount: user.totalScansCount,
      subscription: latestSub ? {
        id: latestSub.id,
        planId: latestSub.planId,
        status: latestSub.status,
        currentPeriodEnd: latestSub.currentPeriodEnd || null,
        createdAt: latestSub.createdAt
      } : null,
      isRecurring: user.plan !== 'free' && user.plan !== 'audit_once' && !!latestSub && (latestSub.status === 'active' || latestSub.status === 'trialing'),
      hasStripeCustomer: !!user.stripeCustomerId,
    });
  } catch (err: any) {
    console.error('[API] Failed to retrieve billing summary:', err.message);
    res.status(500).json({ error: 'Failed to retrieve billing summary.' });
  }
});

// Authenticated user credit transaction audit history
apiRouter.get('/billing/transactions', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const txs = await storage.billing.getCreditTransactions(user.id);
    // Sort newest first for user convenience
    const sortedTxs = [...txs].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

    res.json({
      transactions: sortedTxs.map(t => ({
        id: t.id,
        delta: t.delta,
        balanceAfter: t.balanceAfter,
        type: t.type,
        referenceId: t.referenceId || null,
        createdAt: t.createdAt
      }))
    });
  } catch (err: any) {
    console.error('[API] Failed to retrieve credit transactions:', err.message);
    res.status(500).json({ error: 'Failed to retrieve credit transaction history.' });
  }
});

// 5. Upload & Pre-inspection (Protected)
apiRouter.post(
  '/uploads',
  requireAuthMiddleware,
  uploadRateLimitMiddleware,
  uploadVideoMiddleware,
  async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) {
      if (req.file && fs.existsSync(req.file.path)) {
        try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
      }
      return;
    }

    if (!req.file) {
      return res.status(400).json({ error: 'No video file provided.' });
    }

    const filePath = req.file.path;
    const fileId = path.basename(filePath);

    // Track upload ownership record
    await storage.uploads.recordUpload({
      fileId,
      userId: user.id,
      filename: req.file.originalname,
      filePath,
      fileSize: req.file.size,
      type: 'video',
      createdAt: new Date().toISOString()
    });

    const metadata = await mediaInspector.inspect(filePath, req.file.originalname);

    const standardCredits = creditService.calculateRequiredCredits(metadata.durationSeconds, 'standard');
    const deepCredits = creditService.calculateRequiredCredits(metadata.durationSeconds, 'deep');

    res.json({
      fileId,
      mediaUrl: `/uploads/${fileId}`,
      filename: req.file.originalname,
      metadata,
      estimatedCredits: {
        standard: standardCredits,
        deep: deepCredits,
        inputMinutes: creditService.formatMinutes(metadata.durationSeconds)
      }
    });
  } catch (err: any) {
    if (req.file && fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
    }
    const rawMsg = typeof err?.message === 'string' ? err.message : '';
    const safeMsg = rawMsg && !rawMsg.includes(uploadDir)
      ? sanitizeErrorMessageForApi(rawMsg, 'Failed to inspect uploaded video.')
      : 'Failed to inspect uploaded video.';
    res.status(400).json({ error: safeMsg });
  }
});

// 5b. Upload Thumbnail Image (Protected)
apiRouter.post(
  '/uploads/thumbnail',
  requireAuthMiddleware,
  thumbnailUploadRateLimitMiddleware,
  uploadThumbnailMiddleware,
  async (req: Request, res: Response) => {
  let recordedFileId: string | null = null;
  try {
    const user = await requireAuth(req, res);
    if (!user) {
      if (req.file && fs.existsSync(req.file.path)) {
        try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
      }
      return;
    }

    if (!req.file) {
      return res.status(400).json({ error: 'No thumbnail image file provided.' });
    }

    const filePath = req.file.path;
    const fileId = path.basename(filePath);

    // Inspect thumbnail BEFORE recording ownership so failed inspections never leave orphaned upload records
    const thumbnailMetadata = await thumbnailInspector.inspect(filePath, req.file.originalname);

    // Track thumbnail ownership record only after inspection succeeds
    await storage.uploads.recordUpload({
      fileId,
      userId: user.id,
      filename: req.file.originalname,
      filePath,
      fileSize: req.file.size,
      type: 'thumbnail',
      createdAt: new Date().toISOString()
    });
    recordedFileId = fileId;

    res.json({
      fileId,
      mediaUrl: `/uploads/${fileId}`,
      filename: req.file.originalname,
      thumbnailMetadata
    });
  } catch (err: any) {
    if (recordedFileId) {
      try { await storage.uploads.deleteUpload(recordedFileId); } catch { /* ignore */ }
    }
    if (req.file && fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
    }
    const rawMsg = typeof err?.message === 'string' ? err.message : '';
    const safeMsg = rawMsg && !rawMsg.includes(uploadDir)
      ? sanitizeErrorMessageForApi(rawMsg, 'Failed to inspect uploaded thumbnail image.')
      : 'Failed to inspect uploaded thumbnail image.';
    res.status(400).json({ error: safeMsg });
  }
});

// 6. Channel Context Profile Endpoints (User-Owned & Scoped)
apiRouter.get('/channel/profile', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const profile = await storage.channelProfiles.getProfile(user.id);
    res.json(sanitizeChannelRecordForApi(profile));
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve channel context profile.' });
  }
});

apiRouter.put('/channel/profile', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const updated = await storage.channelProfiles.saveProfile(user.id, req.body);
    res.json(sanitizeChannelRecordForApi(updated));
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to save channel context profile.' });
  }
});

apiRouter.delete('/channel/profile', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const deleted = await storage.channelProfiles.deleteProfile(user.id);
    res.json({ success: deleted });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to delete channel context profile.' });
  }
});

// 6b. Cross-Video Recurring Patterns (Scoped strictly to user's authorized scan history, backed by persistent Channel Intelligence)
apiRouter.get('/channel/patterns', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const recompute = req.query.recompute === 'true' || req.query.refresh === 'true';
    const record = await channelIntelligenceEngine.aggregateChannelIntelligence(user.id, { recompute });

    // Format response matching ChannelPatternsResponse contract
    const response: ChannelPatternsResponse = {
      id: record.id,
      version: record.version,
      status: record.status,
      sampleSize: record.sampleSize,
      patterns: record.patterns,
      crossVideoComparisons: record.crossVideoComparisons,
      temporalAnalysis: record.temporalAnalysis,
      sourceVideoIdentities: record.sourceVideoIdentities,
      coverage: record.coverage,
      coverageDetails: record.coverageDetails,
      disclaimer: record.disclaimer,
      mandatoryCoverageStatement: record.mandatoryCoverageStatement,
      limitations: record.limitations,
      updatedAt: record.updatedAt
    };

    res.json(sanitizeChannelRecordForApi(response));
  } catch (err: any) {
    console.error('[API] Failed to compute cross-video patterns:', err);
    res.status(500).json({ error: 'Failed to compute cross-video patterns.' });
  }
});

// 6c. Full Persistent Channel Intelligence Record
apiRouter.get('/channel/intelligence', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const recompute = req.query.recompute === 'true' || req.query.refresh === 'true';
    const record = await channelIntelligenceEngine.aggregateChannelIntelligence(user.id, { recompute });
    res.json(sanitizeChannelRecordForApi(record));
  } catch (err: any) {
    console.error('[API] Failed to retrieve channel intelligence:', err);
    res.status(500).json({ error: 'Failed to retrieve channel intelligence.' });
  }
});

// 6d. Cross-Video Comparison between two specific authorized scans
apiRouter.get('/channel/comparison', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const { scanA: scanIdA, scanB: scanIdB } = req.query;
    if (!scanIdA || typeof scanIdA !== 'string' || !scanIdB || typeof scanIdB !== 'string') {
      return res.status(400).json({ error: 'Query parameters "scanA" and "scanB" are required.' });
    }

    // Tenant isolation: fetch both scans and verify ownership server-side
    const scanA = await storage.scans.getScan(scanIdA);
    const scanB = await storage.scans.getScan(scanIdB);

    // Fail closed: if either scan is missing or belongs to another user, return 404 without leaking existence
    if (!scanA || scanA.userId !== user.id || !scanB || scanB.userId !== user.id) {
      return res.status(404).json({ error: 'One or more requested scans could not be found.' });
    }

    const reportA = await storage.scans.getReport(scanA.id);
    const reportB = await storage.scans.getReport(scanB.id);

    const visRes = channelIntelligenceEngine.compareVisualSignatures(scanA, scanB, reportA, reportB);
    const audRes = channelIntelligenceEngine.compareAudioSignatures(scanA, scanB, reportA, reportB);

    const allComparisons = [...visRes.comparisons, ...audRes.comparisons];
    const hasVideoA = Boolean(scanA.metadata?.width && scanA.metadata.width > 0);
    const hasVideoB = Boolean(scanB.metadata?.width && scanB.metadata.width > 0);
    const videoApplicable = hasVideoA && hasVideoB;

    const hasAudioA = Boolean(scanA.metadata?.hasAudio);
    const hasAudioB = Boolean(scanB.metadata?.hasAudio);
    const audioApplicable = hasAudioA && hasAudioB;

    let overallStatus: CrossVideoComparisonStatus;
    if (allComparisons.some(c => c.status === 'MATCH_CONFIRMED')) {
      overallStatus = 'MATCH_CONFIRMED';
    } else if (allComparisons.some(c => c.status === 'SIMILAR_INCONCLUSIVE')) {
      overallStatus = 'SIMILAR_INCONCLUSIVE';
    } else if (visRes.status === 'UNAVAILABLE_MISSING_EVIDENCE' && audRes.status === 'UNAVAILABLE_MISSING_EVIDENCE') {
      overallStatus = 'UNAVAILABLE_MISSING_EVIDENCE';
    } else {
      const visMissing = videoApplicable && visRes.status === 'UNAVAILABLE_MISSING_EVIDENCE';
      const audMissing = audioApplicable && audRes.status === 'UNAVAILABLE_MISSING_EVIDENCE';
      if (visMissing && audMissing) {
        overallStatus = 'UNAVAILABLE_MISSING_EVIDENCE';
      } else if (visMissing || audMissing) {
        overallStatus = 'SIMILAR_INCONCLUSIVE';
      } else {
        overallStatus = 'NO_MATCH';
      }
    }

    res.json(sanitizeChannelRecordForApi({
      scanIdA,
      scanIdB,
      videoTitleA: scanA.videoTitle,
      videoTitleB: scanB.videoTitle,
      status: overallStatus,
      comparisons: allComparisons,
      visualStatus: visRes.status,
      audioStatus: audRes.status,
      limitations: [visRes.limitations, audRes.limitations].filter(Boolean).join(' ')
    }));
  } catch (err: any) {
    console.error('[API] Failed to compare scans:', err);
    res.status(500).json({ error: 'Failed to execute cross-video comparison.' });
  }
});

// 6e. Temporal Pattern Evolution between two scans
apiRouter.get('/channel/temporal', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const { priorScanId, latestScanId } = req.query;
    if (!priorScanId || typeof priorScanId !== 'string' || !latestScanId || typeof latestScanId !== 'string') {
      return res.status(400).json({ error: 'Query parameters "priorScanId" and "latestScanId" are required.' });
    }

    // Tenant isolation: verify ownership of both scans
    const priorScan = await storage.scans.getScan(priorScanId);
    const latestScan = await storage.scans.getScan(latestScanId);

    if (!priorScan || priorScan.userId !== user.id || !latestScan || latestScan.userId !== user.id) {
      return res.status(404).json({ error: 'One or more requested scans could not be found.' });
    }

    const priorReport = await storage.scans.getReport(priorScan.id);
    const latestReport = await storage.scans.getReport(latestScan.id);

    const temporalResult = channelIntelligenceEngine.computeTemporalChanges(priorScan, latestScan, priorReport, latestReport);
    res.json(sanitizeChannelRecordForApi(temporalResult));
  } catch (err: any) {
    console.error('[API] Failed to compute temporal comparison:', err);
    res.status(500).json({ error: 'Failed to compute temporal comparison.' });
  }
});

async function resolveCanonicalUploadRecord(candidatePath: string) {
  let canonicalPath: string;
  try {
    canonicalPath = fs.existsSync(candidatePath) ? fs.realpathSync(candidatePath) : path.resolve(candidatePath);
  } catch {
    canonicalPath = path.resolve(candidatePath);
  }

  let uploadRecord = await storage.uploads.getUploadByPath(canonicalPath);
  if (!uploadRecord) {
    const resolvedInput = path.resolve(candidatePath);
    if (resolvedInput !== canonicalPath) {
      const altRecord = await storage.uploads.getUploadByPath(resolvedInput);
      if (altRecord) {
        let altCanonical: string;
        try {
          altCanonical = fs.existsSync(altRecord.filePath)
            ? fs.realpathSync(altRecord.filePath)
            : path.resolve(altRecord.filePath);
        } catch {
          altCanonical = path.resolve(altRecord.filePath);
        }
        if (altCanonical === canonicalPath) {
          uploadRecord = altRecord;
        }
      }
    }
  }

  return { canonicalPath, uploadRecord };
}

// 7. Create Scan (Fail-Closed Path Traversal, Canonical Ownership, Parent Scan & Credit Checks)
apiRouter.post('/scans', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const {
      videoFileId,
      videoPath,
      videoFilename,
      videoTitle,
      videoDescription,
      videoTags,
      thumbnailFileId,
      thumbnailPath,
      thumbnailFilename,
      scanMode = 'standard',
      parentScanId,
      isRescan = false,
      userId: clientSuppliedUserId
    } = req.body;

    // Security: Strictly ignore/reject client-supplied userId overrides
    if (
      clientSuppliedUserId !== undefined &&
      clientSuppliedUserId !== null &&
      String(clientSuppliedUserId).trim() !== '' &&
      String(clientSuppliedUserId) !== user.id
    ) {
      return res.status(403).json({ error: 'Access denied: Invalid user attribution.' });
    }

    const hasVideoFileId = videoFileId !== undefined && videoFileId !== null && String(videoFileId).trim() !== '';
    const hasVideoPath = videoPath !== undefined && videoPath !== null && String(videoPath).trim() !== '';

    if (!hasVideoFileId && !hasVideoPath) {
      return res.status(400).json({ error: 'Valid video file path or identifier is required.' });
    }

    const proxiesDir = path.resolve(uploadDir, 'proxies');
    const framesDir = path.resolve(uploadDir, 'frames');
    const isDerivedArtifactPath = (p: string): boolean =>
      p === proxiesDir ||
      p.startsWith(proxiesDir + path.sep) ||
      p === framesDir ||
      p.startsWith(framesDir + path.sep);

    // Validate parentScanId ownership first if supplied
    let parentScan: ScanJob | null = null;
    if (parentScanId !== undefined && parentScanId !== null && String(parentScanId).trim() !== '') {
      if (typeof parentScanId !== 'string') {
        return res.status(400).json({ error: 'Invalid parentScanId.' });
      }
      parentScan = await storage.scans.getScan(parentScanId);
      if (!parentScan) {
        return res.status(404).json({ error: 'Parent scan not found.' });
      }
      if (parentScan.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Parent scan is not owned by the authenticated user.' });
      }
    }

    let canonicalVideoPath = '';
    let resolvedVideoFilename = typeof videoFilename === 'string' && videoFilename.trim() ? videoFilename : '';

    if (hasVideoFileId) {
      if (typeof videoFileId !== 'string' || /[\/\\]/.test(videoFileId.trim()) || videoFileId.includes('..')) {
        return res.status(403).json({ error: 'Access denied: Invalid or unauthorized video identifier.' });
      }
      const cleanFileId = videoFileId.trim();
      const uploadById = await storage.uploads.getUpload(cleanFileId);
      if (!uploadById || uploadById.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Video asset has no trusted ownership record for the authenticated user.' });
      }
      if (uploadById.type && uploadById.type !== 'video') {
        return res.status(403).json({ error: 'Access denied: Referenced asset is not an authorized video upload.' });
      }
      const idPathValidation = validateSafeStoragePath(uploadById.filePath, { mustExist: true });
      if (!idPathValidation.isSafe) {
        return res.status(403).json({ error: 'Access denied: Invalid or unauthorized video path.' });
      }
      const { canonicalPath } = await resolveCanonicalUploadRecord(idPathValidation.resolvedPath);
      if (isDerivedArtifactPath(canonicalPath)) {
        return res.status(403).json({ error: 'Access denied: Unauthorized video resource.' });
      }
      const canonicalVideoOwner = await getMediaOwner(canonicalPath);
      if (canonicalVideoOwner && canonicalVideoOwner.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Conflicting ownership for referenced video resource.' });
      }
      canonicalVideoPath = canonicalPath;
      if (!resolvedVideoFilename) {
        resolvedVideoFilename = uploadById.filename || path.basename(canonicalPath);
      }
    } else {
      if (typeof videoPath !== 'string') {
        return res.status(400).json({ error: 'Valid video file path or identifier is required.' });
      }
      // Security: Strict Safe Upload Path Traversal & Symlink Check (before any file/media inspection)
      const videoPathValidation = validateSafeStoragePath(videoPath, { mustExist: true });
      if (!videoPathValidation.isSafe) {
        return res.status(403).json({ error: 'Access denied: Invalid or unauthorized video path.' });
      }

      const { canonicalPath, uploadRecord: videoUploadRecord } =
        await resolveCanonicalUploadRecord(videoPathValidation.resolvedPath);

      // Reject internal derived proxy/frame artifacts from being submitted directly as new upload inputs
      if (isDerivedArtifactPath(canonicalPath)) {
        return res.status(403).json({ error: 'Access denied: Unauthorized video resource.' });
      }

      // Fail-closed ownership verification of video file:
      // Require either a valid upload record owned by user.id OR an authorized rescan explicitly reusing parentScan's own videoPath.
      let videoAuthorized = false;
      if (videoUploadRecord) {
        if (videoUploadRecord.userId !== user.id) {
          return res.status(403).json({ error: 'Access denied: Unauthorized video resource.' });
        }
        if (videoUploadRecord.type && videoUploadRecord.type !== 'video') {
          return res.status(403).json({ error: 'Access denied: Referenced asset is not an authorized video upload.' });
        }
        videoAuthorized = true;
      } else if (parentScan && isRescan === true && parentScan.videoPath) {
        let parentCanonicalPath: string;
        try {
          parentCanonicalPath = fs.existsSync(parentScan.videoPath)
            ? fs.realpathSync(parentScan.videoPath)
            : path.resolve(parentScan.videoPath);
        } catch {
          parentCanonicalPath = path.resolve(parentScan.videoPath);
        }
        if (parentScan.userId === user.id && parentCanonicalPath === canonicalPath) {
          videoAuthorized = true;
        }
      }

      if (!videoAuthorized) {
        return res.status(403).json({ error: 'Access denied: Video asset has no trusted ownership record for the authenticated user.' });
      }

      // Defense-in-depth: detect any conflicting scan ownership record referencing the exact canonical video path
      const canonicalVideoOwner = await getMediaOwner(canonicalPath);
      if (canonicalVideoOwner && canonicalVideoOwner.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Conflicting ownership for referenced video resource.' });
      }

      canonicalVideoPath = canonicalPath;
    }

    // Security: Path Traversal, Symlink & Fail-Closed Ownership check for optional thumbnail
    let verifiedThumbnailPath: string | undefined;
    let resolvedThumbFilename = typeof thumbnailFilename === 'string' && thumbnailFilename.trim() ? thumbnailFilename : undefined;

    if (thumbnailFileId !== undefined && thumbnailFileId !== null && String(thumbnailFileId).trim() !== '') {
      if (typeof thumbnailFileId !== 'string' || /[\/\\]/.test(thumbnailFileId.trim()) || thumbnailFileId.includes('..')) {
        return res.status(403).json({ error: 'Access denied: Invalid or unauthorized thumbnail identifier.' });
      }
      const cleanThumbId = thumbnailFileId.trim();
      const thumbById = await storage.uploads.getUpload(cleanThumbId);
      if (!thumbById || thumbById.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Thumbnail asset has no trusted ownership record for the authenticated user.' });
      }
      if (thumbById.type && thumbById.type !== 'thumbnail') {
        return res.status(403).json({ error: 'Access denied: Referenced thumbnail asset is not an authorized thumbnail upload.' });
      }
      const thumbIdPathValidation = validateSafeStoragePath(thumbById.filePath, { mustExist: true });
      if (!thumbIdPathValidation.isSafe) {
        return res.status(403).json({ error: 'Access denied: Invalid or unauthorized thumbnail path.' });
      }
      const { canonicalPath: canonicalThumbPath } =
        await resolveCanonicalUploadRecord(thumbIdPathValidation.resolvedPath);
      if (isDerivedArtifactPath(canonicalThumbPath)) {
        return res.status(403).json({ error: 'Access denied: Unauthorized thumbnail resource.' });
      }
      const canonicalThumbOwner = await getMediaOwner(canonicalThumbPath);
      if (canonicalThumbOwner && canonicalThumbOwner.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Conflicting ownership for referenced thumbnail resource.' });
      }
      verifiedThumbnailPath = canonicalThumbPath;
      if (!resolvedThumbFilename) {
        resolvedThumbFilename = thumbById.filename;
      }
    } else if (thumbnailPath !== undefined && thumbnailPath !== null && String(thumbnailPath).trim() !== '') {
      if (typeof thumbnailPath !== 'string') {
        return res.status(400).json({ error: 'Invalid thumbnail path.' });
      }
      const thumbPathValidation = validateSafeStoragePath(thumbnailPath, { mustExist: true });
      if (!thumbPathValidation.isSafe) {
        return res.status(403).json({ error: 'Access denied: Invalid or unauthorized thumbnail path.' });
      }

      const { canonicalPath: canonicalThumbPath, uploadRecord: thumbUploadRecord } =
        await resolveCanonicalUploadRecord(thumbPathValidation.resolvedPath);

      if (!thumbUploadRecord || thumbUploadRecord.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Thumbnail asset has no trusted ownership record for the authenticated user.' });
      }
      if (thumbUploadRecord.type && thumbUploadRecord.type !== 'thumbnail') {
        return res.status(403).json({ error: 'Access denied: Referenced thumbnail asset is not an authorized thumbnail upload.' });
      }

      const canonicalThumbOwner = await getMediaOwner(canonicalThumbPath);
      if (canonicalThumbOwner && canonicalThumbOwner.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Conflicting ownership for referenced thumbnail resource.' });
      }
      verifiedThumbnailPath = canonicalThumbPath;
    }

    // Authoritative media inspection & credit preflight ONLY AFTER all ownership/path checks succeed
    const effectiveScanMode = (scanMode === 'deep' ? 'deep' : 'standard') as ScanMode;
    const effectiveVideoFilename = resolvedVideoFilename || path.basename(canonicalVideoPath);
    const metadata = await mediaInspector.inspect(canonicalVideoPath, effectiveVideoFilename);
    const requiredCredits = creditService.calculateRequiredCredits(metadata.durationSeconds, effectiveScanMode);
    const isOwnerTesting = isVerifiedOwnerUser(user, process.env);

    if (!isOwnerTesting && user.creditsRemaining < requiredCredits) {
      return res.status(402).json({
        error: `Insufficient credits. Required: ${requiredCredits} credit(s), but available balance is ${user.creditsRemaining}.`,
        requiredCredits,
        creditsRemaining: user.creditsRemaining
      });
    }

    const scanId = `scan_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const activePolicy = await resolveActivePolicyAttribution();

    const scanJob: ScanJob = {
      id: scanId,
      userId: user.id,
      videoTitle: videoTitle || effectiveVideoFilename || 'Untitled Video',
      videoDescription: videoDescription || '',
      videoTags: Array.isArray(videoTags) ? videoTags : undefined,
      videoFilename: effectiveVideoFilename,
      videoPath: canonicalVideoPath,
      thumbnailPath: verifiedThumbnailPath,
      thumbnailFilename: resolvedThumbFilename || undefined,
      scanMode: effectiveScanMode,
      status: 'QUEUED',
      currentStage: 'Upload',
      completedStages: ['Upload'],
      creditsUsed: isOwnerTesting ? 0 : requiredCredits,
      createdAt: new Date().toISOString(),
      parentScanId: parentScan?.id,
      isRescan: !!isRescan,
      policyVersion: activePolicy.policyVersion,
      policySnapshotChecksum: activePolicy.policySnapshotChecksum,
      policyStatus: activePolicy.policyStatus,
    };

    await storage.scans.createScan(scanJob);

    // Launch background asynchronous analysis
    jobOrchestrator.startJob(scanId);

    res.status(201).json(sanitizeScanForApi(scanJob));
  } catch (err: any) {
    const status = err?.name === 'MediaInspectionError' ? 400 : 500;
    const rawMsg = typeof err?.message === 'string' ? err.message : '';
    const safeMsg = status === 400 && rawMsg && !rawMsg.includes(uploadDir)
      ? sanitizeErrorMessageForApi(rawMsg, 'Failed to create scan.')
      : 'Failed to create scan.';
    res.status(status).json({ error: safeMsg });
  }
});

// 8. Create Demo Scan (Quick Creator Playground with Genuine Media & Strict User Ownership)
apiRouter.post('/scans/demo', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    await ensureDemoFixtures();

    const { 
      demoType = 'problematic', 
      scanMode = 'standard',
      videoTitle,
      videoDescription,
      hasThumbnail = false,
      userId: clientSuppliedUserId
    } = req.body;

    if (
      clientSuppliedUserId !== undefined &&
      clientSuppliedUserId !== null &&
      String(clientSuppliedUserId).trim() !== '' &&
      String(clientSuppliedUserId) !== user.id
    ) {
      return res.status(403).json({ error: 'Access denied: Invalid user attribution.' });
    }

    // Strict Parent Scan Ownership & Eligibility Validation
    const rawParentId = req.body.parentScanId;
    let validatedParentScanId: string | undefined;
    if (rawParentId !== undefined && rawParentId !== null && String(rawParentId).trim() !== '') {
      const parentScanId = String(rawParentId).trim();
      const parentScan = await storage.scans.getScan(parentScanId);
      if (!parentScan) {
        return res.status(404).json({ error: 'Original scan not found.' });
      }
      if (parentScan.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Cannot re-scan video belonging to another user.' });
      }
      if (parentScan.status !== 'COMPLETED') {
        return res.status(400).json({ error: 'Parent scan must be completed before initiating a re-scan.' });
      }
      validatedParentScanId = parentScan.id;
    }

    const fixture = getDemoFixture(demoType === 'revised' ? 'revised' : 'problematic');

    const demoRand = crypto.randomBytes(4).toString('hex');
    const demoFilename = fixture.videoFilename;
    const demoPath = path.join(uploadDir, `demo_${Date.now()}_${demoRand}_${demoFilename}`);
    fs.copyFileSync(fixture.videoPath, demoPath);

    // Record upload for user ownership isolation & retention cleanup
    const videoStats = fs.statSync(demoPath);
    await storage.uploads.recordUpload({
      fileId: path.basename(demoPath),
      userId: user.id,
      filename: demoFilename,
      filePath: demoPath,
      fileSize: videoStats.size,
      type: 'video',
      createdAt: new Date().toISOString()
    });

    let demoThumbPath: string | undefined;
    let demoThumbFilename: string | undefined;

    if (hasThumbnail && fs.existsSync(fixture.thumbnailPath)) {
      demoThumbFilename = fixture.thumbnailFilename;
      demoThumbPath = path.join(uploadDir, `demo_thumb_${Date.now()}_${demoRand}.jpg`);
      fs.copyFileSync(fixture.thumbnailPath, demoThumbPath);
      const thumbStats = fs.statSync(demoThumbPath);
      await storage.uploads.recordUpload({
        fileId: path.basename(demoThumbPath),
        userId: user.id,
        filename: demoThumbFilename,
        filePath: demoThumbPath,
        fileSize: thumbStats.size,
        type: 'thumbnail',
        createdAt: new Date().toISOString()
      });
    }

    // Server-side authoritative media inspection & credit preflight
    const metadata = await mediaInspector.inspect(demoPath, demoFilename);
    const effectiveScanMode = (scanMode === 'deep' ? 'deep' : 'standard') as ScanMode;
    const requiredCredits = creditService.calculateRequiredCredits(metadata.durationSeconds, effectiveScanMode);
    const isOwnerTesting = isVerifiedOwnerUser(user, process.env);

    if (!isOwnerTesting && user.creditsRemaining < requiredCredits) {
      // Clean up copied files on preflight rejection
      try { fs.unlinkSync(demoPath); } catch { /* ignore */ }
      if (demoThumbPath) { try { fs.unlinkSync(demoThumbPath); } catch { /* ignore */ } }
      return res.status(402).json({ 
        error: `Insufficient credits to launch demo scan. Required: ${requiredCredits} credit(s), but available balance is ${user.creditsRemaining}.`,
        requiredCredits,
        creditsRemaining: user.creditsRemaining 
      });
    }

    const scanId = `scan_demo_${Date.now()}_${demoRand}`;
    const activePolicy = await resolveActivePolicyAttribution();
    const scanJob: ScanJob = {
      id: scanId,
      userId: user.id,
      videoTitle: videoTitle || (demoType === 'revised' 
        ? 'How I Actually Built a Business (Revised Cut with Commentary)' 
        : 'How I Built a Real Business (Uncommentated Clips & Montage)'),
      videoDescription: videoDescription || (demoType === 'revised'
        ? 'In-depth original breakdown with voice commentary and critique of industry practices.'
        : 'Compilation of business clips and stock footage showing business growth.'),
      videoFilename: demoFilename,
      videoPath: demoPath,
      thumbnailPath: demoThumbPath,
      thumbnailFilename: demoThumbFilename,
      scanMode: effectiveScanMode,
      status: 'QUEUED',
      currentStage: 'Upload',
      completedStages: ['Upload'],
      creditsUsed: isOwnerTesting ? 0 : requiredCredits,
      createdAt: new Date().toISOString(),
      isRescan: demoType === 'revised' || !!validatedParentScanId,
      parentScanId: validatedParentScanId,
      policyVersion: activePolicy.policyVersion,
      policySnapshotChecksum: activePolicy.policySnapshotChecksum,
      policyStatus: activePolicy.policyStatus,
    };

    await storage.scans.createScan(scanJob);
    jobOrchestrator.startJob(scanId);

    res.status(201).json(sanitizeScanForApi(scanJob));
  } catch (err: any) {
    res.status(500).json({ error: sanitizeErrorMessageForApi(err?.message, 'Failed to launch demo scan.') });
  }
});

// 9. Get All Scans (Strict User Ownership: returns only requesting user's scans)
apiRouter.get('/scans', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const scans = await storage.scans.getAllScans(user.id);
    res.json(scans.map(sanitizeScanForApi));
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve scans.' });
  }
});

// 10. Get Single Scan Status (Strict IDOR protection: only scan owner may read)
apiRouter.get('/scans/:id', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const scan = await storage.scans.getScan(req.params.id);
    if (!scan) {
      return res.status(404).json({ error: 'Scan job not found.' });
    }
    if (scan.userId !== user.id) {
      return res.status(403).json({ error: 'Access denied: You do not own this scan.' });
    }
    res.json(sanitizeScanForApi(scan));
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve scan status.' });
  }
});

// 11. Get Evidence (Strict IDOR protection)
apiRouter.get('/scans/:id/evidence', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const scan = await storage.scans.getScan(req.params.id);
    if (!scan) {
      return res.status(404).json({ error: 'Scan job not found.' });
    }
    if (scan.userId !== user.id) {
      return res.status(403).json({ error: 'Access denied: Evidence belongs to another user.' });
    }
    const rawEvidence = await storage.evidence.getEvidenceForUser(req.params.id, user.id);
    const evidence = rawEvidence.map(sanitizeEvidenceRecordForApi);
    res.json(evidence);
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve evidence.' });
  }
});

// 11b. Query Tenant-Scoped Structured Evidence (Strict Auth + IDOR protection)
const ALLOWED_EVIDENCE_DOMAINS = new Set<EvidenceDomain>([
  'video_audio',
  'title',
  'description_tags',
  'thumbnail',
  'channel_context',
]);
const ALLOWED_EVIDENCE_STATUSES = new Set<EvidenceStatus>([
  'VERIFIED',
  'OBSERVED',
  'INSUFFICIENT_EVIDENCE',
  'NOT_ASSESSED',
]);
const ALLOWED_FINGERPRINT_TYPES = new Set<FingerprintType>([
  'media_sha256',
  'visual_dhash_sequence',
  'audio_spectral_sequence',
]);
const ALLOWED_DETECTION_STATUSES = new Set<DetectionHistoryStatus>([
  'New',
  'Still Present',
  'Resolved',
  'NOT VERIFIED',
]);

apiRouter.get('/evidence', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    let scanId: string | undefined;
    if (typeof req.query.scanId === 'string' && req.query.scanId.trim()) {
      scanId = req.query.scanId.trim().slice(0, 128);
      const scan = await storage.scans.getScan(scanId);
      if (scan && scan.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Evidence belongs to another user.' });
      }
    }

    let domain: EvidenceDomain | undefined;
    if (req.query.domain !== undefined && req.query.domain !== '') {
      if (typeof req.query.domain !== 'string' || !ALLOWED_EVIDENCE_DOMAINS.has(req.query.domain as EvidenceDomain)) {
        return res.status(400).json({ error: 'Invalid domain parameter.' });
      }
      domain = req.query.domain as EvidenceDomain;
    }

    let evidenceStatus: EvidenceStatus | undefined;
    if (req.query.evidenceStatus !== undefined && req.query.evidenceStatus !== '') {
      if (typeof req.query.evidenceStatus !== 'string' || !ALLOWED_EVIDENCE_STATUSES.has(req.query.evidenceStatus as EvidenceStatus)) {
        return res.status(400).json({ error: 'Invalid evidenceStatus parameter.' });
      }
      evidenceStatus = req.query.evidenceStatus as EvidenceStatus;
    }

    const limit = typeof req.query.limit === 'string' && /^[1-9]\d*$/.test(req.query.limit.trim())
      ? Math.min(200, Number(req.query.limit.trim()))
      : 100;
    const offset = typeof req.query.offset === 'string' && /^\d+$/.test(req.query.offset.trim())
      ? Number(req.query.offset.trim())
      : 0;

    const rawEvidence = await storage.evidence.queryEvidence(user.id, {
      scanId,
      domain,
      evidenceStatus,
      limit,
      offset,
    });
    const evidence = rawEvidence.map(sanitizeEvidenceRecordForApi);
    res.json({ count: evidence.length, evidence });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve evidence records.' });
  }
});

// 11c. Get Scan Fingerprints (Strict Auth + IDOR protection)
apiRouter.get('/scans/:id/fingerprints', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const scan = await storage.scans.getScan(req.params.id);
    if (!scan) {
      return res.status(404).json({ error: 'Scan job not found.' });
    }
    if (scan.userId !== user.id) {
      return res.status(403).json({ error: 'Access denied: Fingerprints belong to another user.' });
    }

    let fingerprintType: FingerprintType | undefined;
    if (req.query.fingerprintType !== undefined && req.query.fingerprintType !== '') {
      if (typeof req.query.fingerprintType !== 'string' || !ALLOWED_FINGERPRINT_TYPES.has(req.query.fingerprintType as FingerprintType)) {
        return res.status(400).json({ error: 'Invalid fingerprintType parameter.' });
      }
      fingerprintType = req.query.fingerprintType as FingerprintType;
    }

    const rawFingerprints = fingerprintType
      ? await storage.fingerprints.queryFingerprints(user.id, { scanId: scan.id, fingerprintType })
      : await storage.fingerprints.getFingerprintsByScan(scan.id, user.id);
    const fingerprints = rawFingerprints.map(sanitizeFingerprintForApi);

    res.json({ scanId: scan.id, count: fingerprints.length, fingerprints });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve scan fingerprints.' });
  }
});

// 11d. Get Scan Detection History (Strict Auth + IDOR protection)
apiRouter.get('/scans/:id/detection-history', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const scan = await storage.scans.getScan(req.params.id);
    if (!scan) {
      return res.status(404).json({ error: 'Scan job not found.' });
    }
    if (scan.userId !== user.id) {
      return res.status(403).json({ error: 'Access denied: Detection history belongs to another user.' });
    }

    let resultStatus: DetectionHistoryStatus | undefined;
    if (req.query.resultStatus !== undefined && req.query.resultStatus !== '') {
      if (typeof req.query.resultStatus !== 'string' || !ALLOWED_DETECTION_STATUSES.has(req.query.resultStatus as DetectionHistoryStatus)) {
        return res.status(400).json({ error: 'Invalid resultStatus parameter.' });
      }
      resultStatus = req.query.resultStatus as DetectionHistoryStatus;
    }

    const order: 'asc' | 'desc' = req.query.order === 'desc' ? 'desc' : 'asc';
    const limit = typeof req.query.limit === 'string' && /^[1-9]\d*$/.test(req.query.limit.trim())
      ? Math.min(500, Number(req.query.limit.trim()))
      : 100;
    const offset = typeof req.query.offset === 'string' && /^\d+$/.test(req.query.offset.trim())
      ? Number(req.query.offset.trim())
      : 0;

    const rawEvents = await storage.detectionHistory.getHistoryByScan(scan.id, user.id, {
      resultStatus,
      detectionType: typeof req.query.detectionType === 'string' && req.query.detectionType.trim()
        ? req.query.detectionType.trim().slice(0, 128)
        : undefined,
      order,
      limit,
      offset,
    });
    const events = rawEvents.map(sanitizeDetectionHistoryEventForApi);
    res.json({ scanId: scan.id, count: events.length, events });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve scan detection history.' });
  }
});

// 11e. Get User Chronological Detection History (Strict Auth + Tenant Scope)
apiRouter.get('/detection-history', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    let scanId: string | undefined;
    if (typeof req.query.scanId === 'string' && req.query.scanId.trim()) {
      scanId = req.query.scanId.trim().slice(0, 128);
      const scan = await storage.scans.getScan(scanId);
      if (scan && scan.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Detection history belongs to another user.' });
      }
    }

    let resultStatus: DetectionHistoryStatus | undefined;
    if (req.query.resultStatus !== undefined && req.query.resultStatus !== '') {
      if (typeof req.query.resultStatus !== 'string' || !ALLOWED_DETECTION_STATUSES.has(req.query.resultStatus as DetectionHistoryStatus)) {
        return res.status(400).json({ error: 'Invalid resultStatus parameter.' });
      }
      resultStatus = req.query.resultStatus as DetectionHistoryStatus;
    }

    const order: 'asc' | 'desc' = req.query.order === 'desc' ? 'desc' : 'asc';
    const limit = typeof req.query.limit === 'string' && /^[1-9]\d*$/.test(req.query.limit.trim())
      ? Math.min(500, Number(req.query.limit.trim()))
      : 100;
    const offset = typeof req.query.offset === 'string' && /^\d+$/.test(req.query.offset.trim())
      ? Number(req.query.offset.trim())
      : 0;

    const rawEvents = await storage.detectionHistory.getHistoryByUser(user.id, {
      scanId,
      resultStatus,
      detectionType: typeof req.query.detectionType === 'string' && req.query.detectionType.trim()
        ? req.query.detectionType.trim().slice(0, 128)
        : undefined,
      detectionKey: typeof req.query.detectionKey === 'string' && req.query.detectionKey.trim()
        ? req.query.detectionKey.trim().slice(0, 128)
        : undefined,
      order,
      limit,
      offset,
    });
    const events = rawEvents.map(sanitizeDetectionHistoryEventForApi);
    res.json({ count: events.length, events });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve detection history.' });
  }
});

// 12. Get Report (Strict IDOR protection)
apiRouter.get('/scans/:id/report', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const scan = await storage.scans.getScan(req.params.id);
    if (!scan) {
      return res.status(404).json({ error: 'Scan job not found.' });
    }
    if (scan.userId !== user.id) {
      return res.status(403).json({ error: 'Access denied: Report belongs to another user.' });
    }
    const report = await storage.scans.getReport(req.params.id);
    if (!report) {
      return res.status(404).json({ error: 'Report not yet generated or scan not found.' });
    }
    res.json(sanitizeReportForApi(report));
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve report.' });
  }
});

// 13. Re-scan Endpoint (Strict IDOR protection)
apiRouter.post('/scans/:id/rescan', requireAuthMiddleware, validateRescanAuthorization, uploadVideoMiddleware, async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) {
      if (req.file && fs.existsSync(req.file.path)) {
        try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
      }
      return;
    }

    const clientSuppliedUserId = req.body?.userId;
    if (
      clientSuppliedUserId !== undefined &&
      clientSuppliedUserId !== null &&
      String(clientSuppliedUserId).trim() !== '' &&
      String(clientSuppliedUserId) !== user.id
    ) {
      if (req.file && fs.existsSync(req.file.path)) {
        try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
      }
      return res.status(403).json({ error: 'Access denied: Invalid user attribution.' });
    }

    const parentScan = (req as any).parentScan || await storage.scans.getScan(req.params.id);
    if (!parentScan) {
      if (req.file && fs.existsSync(req.file.path)) {
        try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
      }
      return res.status(404).json({ error: 'Original scan not found.' });
    }
    if (parentScan.userId !== user.id) {
      if (req.file && fs.existsSync(req.file.path)) {
        try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
      }
      return res.status(403).json({ error: 'Access denied: Cannot re-scan video belonging to another user.' });
    }

    const proxiesDir = path.resolve(uploadDir, 'proxies');
    const framesDir = path.resolve(uploadDir, 'frames');
    const isDerivedArtifactPath = (p: string): boolean =>
      p === proxiesDir ||
      p.startsWith(proxiesDir + path.sep) ||
      p === framesDir ||
      p.startsWith(framesDir + path.sep);

    let filePath = '';
    let filename = '';

    if (req.file) {
      filePath = req.file.path;
      filename = req.file.originalname;
      await storage.uploads.recordUpload({
        fileId: path.basename(filePath),
        userId: user.id,
        filename,
        filePath,
        fileSize: req.file.size,
        type: 'video',
        createdAt: new Date().toISOString()
      });
    } else if (req.body.videoFileId !== undefined && req.body.videoFileId !== null && String(req.body.videoFileId).trim() !== '') {
      if (typeof req.body.videoFileId !== 'string' || /[\/\\]/.test(req.body.videoFileId.trim()) || req.body.videoFileId.includes('..')) {
        return res.status(403).json({ error: 'Access denied: Invalid or unauthorized video identifier.' });
      }
      const cleanRescanFileId = req.body.videoFileId.trim();
      const uploadRec = await storage.uploads.getUpload(cleanRescanFileId);
      if (!uploadRec || uploadRec.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Video asset has no trusted ownership record for the authenticated user.' });
      }
      if (uploadRec.type && uploadRec.type !== 'video') {
        return res.status(403).json({ error: 'Access denied: Referenced asset is not an authorized video upload.' });
      }
      const rescanPathValidation = validateSafeStoragePath(uploadRec.filePath, { mustExist: true });
      if (!rescanPathValidation.isSafe) {
        return res.status(403).json({ error: 'Access denied: Invalid or unauthorized video path.' });
      }
      const { canonicalPath: canonicalRescanPath } =
        await resolveCanonicalUploadRecord(rescanPathValidation.resolvedPath);
      if (isDerivedArtifactPath(canonicalRescanPath)) {
        return res.status(403).json({ error: 'Access denied: Unauthorized video resource.' });
      }
      const canonicalRescanOwner = await getMediaOwner(canonicalRescanPath);
      if (canonicalRescanOwner && canonicalRescanOwner.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Conflicting ownership for referenced video resource.' });
      }
      filePath = canonicalRescanPath;
      filename = req.body.videoFilename || uploadRec.filename || path.basename(filePath);
    } else if (req.body.videoPath !== undefined && req.body.videoPath !== null && String(req.body.videoPath).trim() !== '') {
      if (typeof req.body.videoPath !== 'string') {
        return res.status(403).json({ error: 'Access denied: Invalid or unauthorized video path.' });
      }
      const rescanPathValidation = validateSafeStoragePath(req.body.videoPath, { mustExist: true });
      if (!rescanPathValidation.isSafe) {
        return res.status(403).json({ error: 'Access denied: Invalid or unauthorized video path.' });
      }
      const { canonicalPath: canonicalRescanPath, uploadRecord: uploadRec } =
        await resolveCanonicalUploadRecord(rescanPathValidation.resolvedPath);
      if (isDerivedArtifactPath(canonicalRescanPath)) {
        return res.status(403).json({ error: 'Access denied: Unauthorized video resource.' });
      }
      if (!uploadRec || uploadRec.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Video asset has no trusted ownership record for the authenticated user.' });
      }
      if (uploadRec.type && uploadRec.type !== 'video') {
        return res.status(403).json({ error: 'Access denied: Referenced asset is not an authorized video upload.' });
      }
      const canonicalRescanOwner = await getMediaOwner(canonicalRescanPath);
      if (canonicalRescanOwner && canonicalRescanOwner.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Conflicting ownership for referenced video resource.' });
      }
      filePath = canonicalRescanPath;
      filename = req.body.videoFilename || path.basename(filePath);
    } else if (parentScan.videoPath && validateSafeStoragePath(parentScan.videoPath, { mustExist: true }).isSafe) {
      const { canonicalPath: canonicalParentPath } = await resolveCanonicalUploadRecord(parentScan.videoPath);
      if (isDerivedArtifactPath(canonicalParentPath)) {
        return res.status(403).json({ error: 'Access denied: Unauthorized parent video resource.' });
      }
      const parentMediaOwner = await getMediaOwner(canonicalParentPath);
      if (parentMediaOwner && parentMediaOwner.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Conflicting ownership for parent video resource.' });
      }
      filePath = canonicalParentPath;
      filename = `Revised_${parentScan.videoFilename}`;
    } else {
      return res.status(400).json({ 
        error: 'Video media is required for re-scan. No revised video file was uploaded and original media file is unavailable or missing on disk.' 
      });
    }

    // Authoritative media inspection & credit preflight before queuing re-scan job
    let metadata;
    try {
      metadata = await mediaInspector.inspect(filePath, filename);
    } catch (inspectErr: any) {
      if (req.file && fs.existsSync(req.file.path)) {
        try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
      }
      return res.status(400).json({
        error: `Media validation failed: ${sanitizeErrorMessageForApi(inspectErr.message, 'Invalid or unreadable media')}`
      });
    }

    const requiredCredits = creditService.calculateRequiredCredits(metadata.durationSeconds, parentScan.scanMode);
    const isOwnerTesting = isVerifiedOwnerUser(user, process.env);

    if (!isOwnerTesting && user.creditsRemaining < requiredCredits) {
      if (req.file && fs.existsSync(req.file.path)) {
        try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
      }
      return res.status(402).json({ 
        error: `Insufficient credits for re-scan. Required: ${requiredCredits} credit(s), but available balance is ${user.creditsRemaining}.`,
        requiredCredits,
        creditsRemaining: user.creditsRemaining 
      });
    }

    const newScanId = `scan_rescan_${Date.now()}`;
    const activePolicy = await resolveActivePolicyAttribution();

    const rescanJob: ScanJob = {
      id: newScanId,
      userId: user.id,
      videoTitle: `${parentScan.videoTitle} (Revised Cut)`,
      videoDescription: parentScan.videoDescription,
      videoFilename: filename,
      videoPath: filePath,
      thumbnailPath: parentScan.thumbnailPath,
      thumbnailFilename: parentScan.thumbnailFilename,
      scanMode: parentScan.scanMode,
      status: 'QUEUED',
      currentStage: 'Upload',
      completedStages: ['Upload'],
      creditsUsed: isOwnerTesting ? 0 : requiredCredits,
      createdAt: new Date().toISOString(),
      parentScanId: parentScan.id,
      isRescan: true,
      policyVersion: activePolicy.policyVersion,
      policySnapshotChecksum: activePolicy.policySnapshotChecksum,
      policyStatus: activePolicy.policyStatus,
    };

    await storage.scans.createScan(rescanJob);
    jobOrchestrator.startJob(newScanId);

    res.status(201).json(sanitizeScanForApi(rescanJob));
  } catch (err: any) {
    if (req.file && fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
    }
    res.status(500).json({ error: sanitizeErrorMessageForApi(err?.message, 'Failed to initiate re-scan.') });
  }
});

// 14. Comparison Endpoint (Strict IDOR protection)
apiRouter.get('/scans/:id/comparison', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const scan = await storage.scans.getScan(req.params.id);
    if (!scan) {
      return res.status(404).json({ error: 'Scan not found.' });
    }
    if (scan.userId !== user.id) {
      return res.status(403).json({ error: 'Access denied: Comparison belongs to another user.' });
    }

    const comparison = await storage.scans.getComparison(req.params.id);
    if (!comparison) {
      return res.status(404).json({ error: 'Comparison delta not found for this scan.' });
    }
    if (comparison.originalScanId && comparison.originalScanId !== scan.id) {
      const originalScan = await storage.scans.getScan(comparison.originalScanId);
      if (originalScan && originalScan.userId !== user.id) {
        return res.status(403).json({ error: 'Access denied: Original scan in comparison belongs to another user.' });
      }
    }
    res.json(sanitizeComparisonForApi(comparison));
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve comparison.' });
  }
});

// 15. Secure Scan Deletion & Asset Retention Cleanup (Workstream 14 / Targeted Production Readiness)
apiRouter.delete('/scans/:id', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const scan = await storage.scans.getScan(req.params.id);
    if (!scan) {
      return res.status(404).json({ error: 'Scan not found.' });
    }
    if (scan.userId !== user.id) {
      return res.status(403).json({ error: 'Access denied: Cannot delete scan belonging to another user.' });
    }

    // Active Job Protection: Do not delete files while job is running in a worker
    const job = await storage.queue.getJobByScanId(scan.id);
    if (job && job.status === 'RUNNING') {
      return res.status(409).json({ error: 'Cannot delete scan while video analysis is actively running.' });
    }

    // Identify candidate paths for scan-owned media files and artifacts
    const uniqueCandidates = collectScanMediaPaths(scan, { uploadDir });

    const cleanupBatch = await cleanupMediaPaths(uniqueCandidates, {
      storage,
      excludeScanIds: new Set([scan.id]),
      uploadDir,
      env: process.env,
      isTrustedPublicMediaFn: (p) => isTrustedPublicMedia(p),
    });

    if (cleanupBatch.unsafePath) {
      console.error('[Storage Security] Unsafe file path rejected during scan deletion:', cleanupBatch.unsafeError);
      return res.status(400).json({ error: 'Invalid or unsafe media path in scan record.' });
    }

    const filesRemoved = cleanupBatch.filesRemoved;
    const cleanupFailed = !cleanupBatch.ok;

    // Inconsistent state guard: If cleanup failed for files that remain on disk,
    // do NOT permanently purge DB records. Mark status as CLEANUP_PENDING and return 500.
    if (cleanupFailed) {
      await storage.scans.updateScan(scan.id, {
        status: 'CLEANUP_PENDING',
        error: 'Media file cleanup failed. Files remain on disk pending retry.'
      }, { systemBypass: true });

      return res.status(500).json({
        error: 'Failed to completely remove media files from storage. Scan marked for cleanup retry.',
        scanId: scan.id,
        status: 'CLEANUP_PENDING'
      });
    }

    cleanupScanFrameDirectories(scan.id, { uploadDir, env: process.env });

    // Filesystem cleanup succeeded (or files were already absent / shared).
    // Attempt permanent database record purge.
    let dbDeleted = false;
    try {
      dbDeleted = await storage.scans.deleteScan(req.params.id);
    } catch (dbErr: any) {
      console.error('[Storage] Database deletion failed for scan after file cleanup:', dbErr?.code || dbErr?.message || 'Database error');
      dbDeleted = false;
    }

    if (!dbDeleted) {
      // Partial failure state: Filesystem deletion succeeded, but DB deletion failed.
      // Attempt to transition the scan record to a documented, detectable, and recoverable state (CLEANUP_PENDING),
      // clear dangling file references, and record that media files were removed.
      let recoveryConfirmed = false;
      let verificationIssue = '';

      try {
        const updateResult = await storage.scans.updateScan(scan.id, {
          status: 'CLEANUP_PENDING',
          videoPath: '',
          thumbnailPath: '',
          proxyPath: '',
          error: 'Media assets removed from disk, but database record purge failed. Awaiting deletion retry.',
          metadata: {
            ...(scan.metadata || {} as any),
            mediaCleaned: true,
            mediaCleanedAt: new Date().toISOString(),
            filesRemovedCount: filesRemoved
          } as any
        }, { systemBypass: true });

        // Storage contract: updateScan returns null if record was not found or update could not be performed
        if (updateResult) {
          // Re-read scan record to determine its actual persisted state rather than inferring from attempted update
          try {
            const persistedScan = await storage.scans.getScan(scan.id);
            if (!persistedScan) {
              verificationIssue = 'scan record not found on re-read';
            } else if (persistedScan.status !== 'CLEANUP_PENDING') {
              verificationIssue = `status mismatch (expected: CLEANUP_PENDING, got: ${persistedScan.status})`;
            } else if (persistedScan.videoPath && persistedScan.videoPath.trim() !== '') {
              verificationIssue = 'videoPath was not cleared';
            } else if (persistedScan.thumbnailPath && persistedScan.thumbnailPath.trim() !== '') {
              verificationIssue = 'thumbnailPath was not cleared';
            } else if (persistedScan.proxyPath && persistedScan.proxyPath.trim() !== '') {
              verificationIssue = 'proxyPath was not cleared';
            } else if ((persistedScan.metadata as any)?.mediaCleaned !== true) {
              verificationIssue = 'metadata.mediaCleaned is not true';
            } else if (typeof (persistedScan.metadata as any)?.mediaCleanedAt !== 'string' || (persistedScan.metadata as any)?.mediaCleanedAt.trim() === '') {
              verificationIssue = 'metadata.mediaCleanedAt timestamp is missing or whitespace-only';
            } else if (typeof (persistedScan.metadata as any)?.filesRemovedCount !== 'number' || (persistedScan.metadata as any)?.filesRemovedCount !== filesRemoved) {
              verificationIssue = `metadata.filesRemovedCount mismatch (expected: ${filesRemoved}, got: ${(persistedScan.metadata as any)?.filesRemovedCount})`;
            } else {
              recoveryConfirmed = true;
            }

            if (!recoveryConfirmed) {
              console.warn(`[Storage] Scan ${scan.id} recovery verification failed: ${verificationIssue}`);
            }
          } catch (readErr: any) {
            verificationIssue = `re-read exception: ${readErr?.message || readErr}`;
            console.error('[Storage] Failed to re-read scan to verify recovery persistence:', readErr?.message || readErr);
          }
        } else {
          verificationIssue = 'updateScan returned null';
          console.warn(`[Storage] updateScan returned null for scan ${scan.id} during deletion recovery.`);
        }
      } catch (updateErr: any) {
        verificationIssue = `updateScan exception: ${updateErr?.message || updateErr}`;
        console.error('[Storage] Failed to update scan record during deletion recovery:', updateErr?.message || updateErr);
      }

      if (recoveryConfirmed) {
        return res.status(500).json({
          error: 'Media assets removed, but database deletion failed. Scan marked for deletion retry.',
          scanId: scan.id,
          status: 'CLEANUP_PENDING',
          mediaCleaned: true,
          statePersisted: true
        });
      }

      // If recovery update failed or could not be confirmed via re-read:
      // Truthful error response: do NOT falsely claim CLEANUP_PENDING or mediaCleaned: true was persisted.
      console.error(`[Storage] CRITICAL: Scan deletion failed and recovery state could not be confirmed for scan ${scan.id}. Files removed: ${filesRemoved}. Issue: ${verificationIssue || 'unknown'}. Diagnostic information preserved for operational investigation.`);
      return res.status(500).json({
        error: 'Media assets removed, but database deletion and recovery state persistence could not be confirmed.',
        scanId: scan.id,
        statePersisted: false
      });
    }

    res.json({
      success: true,
      deletedScanId: req.params.id,
      filesRemoved,
      message: 'Scan and associated assets securely deleted from storage.'
    });
  } catch (err: any) {
    console.error('[Storage] Unexpected error during scan deletion:', err?.message || err);
    res.status(500).json({ error: 'Failed to delete scan.' });
  }
});

// 16. Secure Upload Deletion (Workstream 14 / Phase 2B E4)
apiRouter.delete('/uploads/:fileId', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const upload = await storage.uploads.getUpload(req.params.fileId);
    if (!upload) {
      return res.status(404).json({ error: 'Upload not found.' });
    }
    if (upload.userId !== user.id) {
      return res.status(403).json({ error: 'Access denied: Cannot delete file belonging to another user.' });
    }

    const pathValidation = validateSafeStoragePath(upload.filePath, { mustExist: false });
    if (!pathValidation.isSafe) {
      return res.status(400).json({ error: 'Invalid upload storage path.' });
    }
    const resolvedUploadPath = pathValidation.resolvedPath;

    const allScans = await storage.scans.getAllScans();
    const referencingScans = allScans.filter((scan) => {
      const vp = scan.videoPath ? path.resolve(scan.videoPath) : '';
      const pp = scan.proxyPath ? path.resolve(scan.proxyPath) : '';
      const tp = scan.thumbnailPath ? path.resolve(scan.thumbnailPath) : '';
      return vp === resolvedUploadPath || pp === resolvedUploadPath || tp === resolvedUploadPath;
    });

    const activeTerminalStatuses = new Set(['COMPLETED', 'FAILED', 'CLEANUP_PENDING']);
    for (const scan of referencingScans) {
      const job = await storage.queue.getJobByScanId(scan.id);
      const jobActive = Boolean(job && (job.status === 'QUEUED' || job.status === 'RUNNING' || job.status === 'RETRYABLE'));
      const scanActive = !activeTerminalStatuses.has(scan.status);
      if (jobActive || scanActive) {
        return res.status(409).json({
          error: 'Cannot delete upload while a scan referencing this file is active.',
        });
      }
    }

    let sharedOutsideUploadRecord = referencingScans.length > 0 || isTrustedPublicMedia(resolvedUploadPath);
    if (!sharedOutsideUploadRecord && storage.uploads.listUploads) {
      const allUploads = await storage.uploads.listUploads();
      sharedOutsideUploadRecord = allUploads.some(
        (u) => u.fileId !== upload.fileId && u.filePath && path.resolve(u.filePath) === resolvedUploadPath
      );
    }

    let fileRemovedFromDisk = false;
    if (!sharedOutsideUploadRecord && fs.existsSync(resolvedUploadPath)) {
      try {
        fs.unlinkSync(resolvedUploadPath);
        fileRemovedFromDisk = true;
      } catch (e: any) {
        console.error('[Storage] Failed to unlink upload file:', e?.code || e?.message || 'Unknown error');
        return res.status(500).json({ error: 'Failed to remove uploaded file from storage.' });
      }
    }

    const deleted = await storage.uploads.deleteUpload(req.params.fileId);
    if (!deleted) {
      return res.status(500).json({ error: 'Failed to remove upload metadata record.' });
    }

    res.json({
      success: true,
      fileId: req.params.fileId,
      fileRemoved: fileRemovedFromDisk,
      sharedMediaPreserved: sharedOutsideUploadRecord,
      message: sharedOutsideUploadRecord
        ? 'Upload record removed; shared media file preserved for existing scans.'
        : 'Uploaded file securely removed from storage.',
    });
  } catch (err: any) {
    console.error('[Storage] Unexpected error deleting upload:', err?.message || 'Unknown error');
    res.status(500).json({ error: 'Failed to delete upload.' });
  }
});

// 16b. Secure Delivery of Uploaded Media & Artifacts (Protected against unauth, IDOR, traversal)
apiRouter.get('/uploads/:filePath(*)', secureUploadsHandler);
apiRouter.get('/uploads', secureUploadsHandler);

// 16c. Issue Scoped, Short-Lived Media Access Token
apiRouter.post('/media/token', requireAuthMiddleware, async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const { fileId, durationSeconds = 120 } = req.body;
    if (!fileId || typeof fileId !== 'string') {
      return res.status(400).json({ error: 'fileId is required.' });
    }

    const cleanFileId = path.normalize(fileId).replace(/^\/+/, '');
    const targetPath = path.resolve(uploadDir, cleanFileId);

    // Validate path safety against traversal
    const validation = validateSafeStoragePath(targetPath);
    if (!validation.isSafe) {
      return res.status(403).json({ error: 'Invalid file path.' });
    }

    // Verify ownership
    const owner = await getMediaOwner(validation.resolvedPath);
    if (!owner) {
      return res.status(404).json({ error: 'Media asset not found or unowned.' });
    }
    if (owner.userId !== user.id) {
      return res.status(403).json({ error: 'Access denied: You do not own this media asset.' });
    }

    const parsedDuration = sanitizeMediaTokenDuration(durationSeconds);

    const mediaToken = createMediaAccessToken(user.id, cleanFileId, parsedDuration);
    const expiresAt = new Date(Date.now() + (parsedDuration * 1000)).toISOString();

    res.json({
      mediaToken,
      fileId: cleanFileId,
      expiresAt,
      expiresInSeconds: parsedDuration,
      mediaUrl: `/uploads/${cleanFileId}?media_token=${mediaToken}`
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to generate media token.' });
  }
});

// 17. Operational Metrics & Cost Telemetry (Admin-Restricted)
apiRouter.get('/operational/metrics', async (req: Request, res: Response) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;

    if (storage.getOperationalMetrics) {
      const metrics = await storage.getOperationalMetrics();
      return res.json(metrics);
    }

    res.json({
      totalScans: 0,
      completedScans: 0,
      failedScans: 0,
      averageProcessingSeconds: 0,
      totalDurationSecondsScanned: 0,
      estimatedComputeCostUsd: 0,
      estimatedStorageCostUsd: 0,
      measuredStageAveragesMs: {
        inspection: 0,
        audio: 0,
        video: 0,
        policy: 0
      }
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve operational metrics.' });
  }
});

// 18. Admin-Restricted Product Analytics Funnel & Event Queries
apiRouter.get('/analytics/funnel', async (req: Request, res: Response) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;

    const startParsed = parseAnalyticsDateParam(req.query.startDate, 'start');
    if (!startParsed.ok) {
      return res.status(400).json({ error: `Invalid startDate: ${startParsed.error}` });
    }
    const endParsed = parseAnalyticsDateParam(req.query.endDate, 'end');
    if (!endParsed.ok) {
      return res.status(400).json({ error: `Invalid endDate: ${endParsed.error}` });
    }

    if (startParsed.value && endParsed.value && startParsed.value > endParsed.value) {
      return res.status(400).json({ error: 'Invalid date range: startDate must be earlier than or equal to endDate.' });
    }

    const summary = await analyticsService.getFunnelSummary({
      startDate: startParsed.value,
      endDate: endParsed.value,
    });
    res.json(summary);
  } catch (err: any) {
    console.error('[Analytics Funnel Error]:', err?.message || err);
    res.status(500).json({ error: 'Failed to retrieve analytics funnel summary.' });
  }
});

apiRouter.get('/analytics/events', async (req: Request, res: Response) => {
  try {
    const admin = await requireAdmin(req, res);
    if (!admin) return;

    let eventName: AnalyticsEventName | undefined;
    if (req.query.eventName !== undefined && req.query.eventName !== '') {
      if (typeof req.query.eventName !== 'string' || !isValidAnalyticsEventName(req.query.eventName)) {
        return res.status(400).json({
          error: `Invalid eventName. Allowed values: ${ANALYTICS_EVENT_NAMES.join(', ')}`,
        });
      }
      eventName = req.query.eventName;
    }

    let userId: string | undefined;
    if (req.query.userId !== undefined && req.query.userId !== '') {
      if (typeof req.query.userId !== 'string') {
        return res.status(400).json({ error: 'userId filter must be a string.' });
      }
      const trimmed = req.query.userId.trim();
      if (trimmed) {
        userId = trimmed.slice(0, 128);
      }
    }

    let anonymousId: string | undefined;
    if (req.query.anonymousId !== undefined && req.query.anonymousId !== '') {
      if (typeof req.query.anonymousId !== 'string') {
        return res.status(400).json({ error: 'anonymousId filter must be a string.' });
      }
      const trimmed = req.query.anonymousId.trim();
      if (trimmed) {
        anonymousId = trimmed.slice(0, 128);
      }
    }

    const startParsed = parseAnalyticsDateParam(req.query.startDate, 'start');
    if (!startParsed.ok) {
      return res.status(400).json({ error: `Invalid startDate: ${startParsed.error}` });
    }
    const endParsed = parseAnalyticsDateParam(req.query.endDate, 'end');
    if (!endParsed.ok) {
      return res.status(400).json({ error: `Invalid endDate: ${endParsed.error}` });
    }

    if (startParsed.value && endParsed.value && startParsed.value > endParsed.value) {
      return res.status(400).json({ error: 'Invalid date range: startDate must be earlier than or equal to endDate.' });
    }

    let order: 'asc' | 'desc' = 'desc';
    if (req.query.order !== undefined && req.query.order !== '') {
      if (req.query.order !== 'asc' && req.query.order !== 'desc') {
        return res.status(400).json({ error: 'Invalid order parameter. Allowed values: asc, desc.' });
      }
      order = req.query.order;
    }

    let limit = 50;
    if (req.query.limit !== undefined && req.query.limit !== '') {
      if (typeof req.query.limit !== 'string' || !/^[1-9]\d*$/.test(req.query.limit.trim())) {
        return res.status(400).json({ error: 'Invalid limit parameter: must be a positive integer between 1 and 100.' });
      }
      const parsedLimit = Number(req.query.limit.trim());
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        return res.status(400).json({ error: 'Invalid limit parameter: must be between 1 and 100.' });
      }
      limit = parsedLimit;
    }

    let offset = 0;
    if (req.query.offset !== undefined && req.query.offset !== '') {
      if (typeof req.query.offset !== 'string' || !/^\d+$/.test(req.query.offset.trim())) {
        return res.status(400).json({ error: 'Invalid offset parameter: must be a non-negative integer.' });
      }
      const parsedOffset = Number(req.query.offset.trim());
      if (!Number.isInteger(parsedOffset) || parsedOffset < 0 || parsedOffset > 1_000_000) {
        return res.status(400).json({ error: 'Invalid offset parameter: out of allowed bounds.' });
      }
      offset = parsedOffset;
    }

    const page = await analyticsService.queryEvents({
      eventName,
      userId,
      anonymousId,
      startDate: startParsed.value,
      endDate: endParsed.value,
      order,
      limit,
      offset,
    });
    res.json(page);
  } catch (err: any) {
    console.error('[Analytics Events Error]:', err?.message || err);
    res.status(500).json({ error: 'Failed to retrieve analytics events.' });
  }
});

// 19. Policy Versioning Registry (Authenticated Read-Only Inspection)
apiRouter.get('/policy/active', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    if (!storage.policyVersions) {
      return res.status(404).json({ error: 'No active policy version configured.' });
    }
    const active = await storage.policyVersions.getActivePolicyVersion();
    if (!active) {
      return res.status(404).json({ error: 'No active policy version configured.' });
    }
    res.json({ policyVersion: sanitizePolicyVersionForApi(active) });
  } catch (err: any) {
    console.error('[Policy Active Error]:', err?.message || err);
    res.status(500).json({ error: 'Failed to retrieve active policy version.' });
  }
});

apiRouter.get('/policy/versions', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const versions = storage.policyVersions
      ? await storage.policyVersions.listPolicyVersions()
      : [];
    const active = versions.find((v) => v.isActive) || null;
    res.json({
      count: versions.length,
      activeVersionId: active ? active.versionId : null,
      versions: versions.map((v) => sanitizePolicyVersionForApi(v)),
    });
  } catch (err: any) {
    console.error('[Policy Versions Error]:', err?.message || err);
    res.status(500).json({ error: 'Failed to retrieve policy versions.' });
  }
});

apiRouter.get('/policy/versions/:versionId', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const versionId = typeof req.params.versionId === 'string' ? req.params.versionId.trim() : '';
    if (!versionId || versionId.length > 64 || !/^[a-zA-Z0-9._-]+$/.test(versionId)) {
      return res.status(400).json({ error: 'Invalid policy version identifier.' });
    }
    if (!storage.policyVersions) {
      return res.status(404).json({ error: 'Policy version not found.' });
    }
    const found = await storage.policyVersions.getPolicyVersion(versionId);
    if (!found) {
      return res.status(404).json({ error: 'Policy version not found.' });
    }
    res.json({ policyVersion: sanitizePolicyVersionForApi(found) });
  } catch (err: any) {
    console.error('[Policy Version Detail Error]:', err?.message || err);
    res.status(500).json({ error: 'Failed to retrieve policy version.' });
  }
});

function parseFeedbackQueryParams(req: Request):
  | {
      ok: true;
      category?: OutcomeFeedbackCategory;
      outcomeValue?: OutcomeFeedbackValue;
      limit: number;
      offset: number;
      order: 'asc' | 'desc';
    }
  | { ok: false; error: string } {
  let category: OutcomeFeedbackCategory | undefined;
  if (req.query.category !== undefined && req.query.category !== '') {
    if (
      typeof req.query.category !== 'string' ||
      !OUTCOME_FEEDBACK_CATEGORIES.includes(req.query.category as OutcomeFeedbackCategory)
    ) {
      return {
        ok: false,
        error: `Invalid category. Allowed values: ${OUTCOME_FEEDBACK_CATEGORIES.join(', ')}.`,
      };
    }
    category = req.query.category as OutcomeFeedbackCategory;
  }

  let outcomeValue: OutcomeFeedbackValue | undefined;
  if (req.query.outcomeValue !== undefined && req.query.outcomeValue !== '') {
    if (
      typeof req.query.outcomeValue !== 'string' ||
      !ALL_OUTCOME_FEEDBACK_VALUES.includes(req.query.outcomeValue as OutcomeFeedbackValue)
    ) {
      return {
        ok: false,
        error: `Invalid outcomeValue. Allowed values: ${ALL_OUTCOME_FEEDBACK_VALUES.join(', ')}.`,
      };
    }
    outcomeValue = req.query.outcomeValue as OutcomeFeedbackValue;
  }

  let order: 'asc' | 'desc' = 'desc';
  if (req.query.order !== undefined && req.query.order !== '') {
    if (req.query.order !== 'asc' && req.query.order !== 'desc') {
      return { ok: false, error: 'Invalid order parameter. Allowed values: asc, desc.' };
    }
    order = req.query.order;
  }

  let limit = 100;
  if (req.query.limit !== undefined && req.query.limit !== '') {
    if (typeof req.query.limit !== 'string' || !/^[1-9]\d*$/.test(req.query.limit.trim())) {
      return { ok: false, error: 'Invalid limit parameter: must be a positive integer between 1 and 200.' };
    }
    const parsedLimit = Number(req.query.limit.trim());
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
      return { ok: false, error: 'Invalid limit parameter: must be between 1 and 200.' };
    }
    limit = parsedLimit;
  }

  let offset = 0;
  if (req.query.offset !== undefined && req.query.offset !== '') {
    if (typeof req.query.offset !== 'string' || !/^\d+$/.test(req.query.offset.trim())) {
      return { ok: false, error: 'Invalid offset parameter: must be a non-negative integer.' };
    }
    const parsedOffset = Number(req.query.offset.trim());
    if (!Number.isInteger(parsedOffset) || parsedOffset < 0 || parsedOffset > 1_000_000) {
      return { ok: false, error: 'Invalid offset parameter: out of allowed bounds.' };
    }
    offset = parsedOffset;
  }

  return { ok: true, category, outcomeValue, limit, offset, order };
}

// 20. Outcome Feedback Repository (Strict Tenant Ownership & Idempotency)
apiRouter.post(
  '/scans/:id/feedback',
  requireAuthMiddleware,
  feedbackRateLimitMiddleware,
  async (req: Request, res: Response) => {
    try {
      const user = await requireAuth(req, res);
      if (!user) return;

      const rawHeaderIdem = req.headers['idempotency-key'];
      const headerIdempotencyKey = Array.isArray(rawHeaderIdem)
        ? rawHeaderIdem[0]
        : rawHeaderIdem;

      const result = await submitOutcomeFeedback({
        userId: user.id,
        scanId: req.params.id,
        body: req.body,
        headerIdempotencyKey,
        repo: storage,
      });

      const status = result.deduplicated ? 200 : 201;
      res.status(status).json({
        deduplicated: result.deduplicated,
        feedback: sanitizeOutcomeFeedbackForApi(result.feedback),
      });
    } catch (err: any) {
      if (err instanceof OutcomeFeedbackError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      console.error('[Outcome Feedback Submit Error]:', err?.message || err);
      res.status(500).json({ error: 'Failed to submit outcome feedback.' });
    }
  }
);

apiRouter.get('/scans/:id/feedback', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const parsedQuery = parseFeedbackQueryParams(req);
    if (!parsedQuery.ok) {
      return res.status(400).json({ error: parsedQuery.error });
    }

    const list = await getFeedbackForScan({
      userId: user.id,
      scanId: req.params.id,
      options: {
        category: parsedQuery.category,
        outcomeValue: parsedQuery.outcomeValue,
        limit: parsedQuery.limit,
        offset: parsedQuery.offset,
        order: parsedQuery.order,
      },
      repo: storage,
    });

    res.json({
      scanId: req.params.id,
      count: list.length,
      feedback: list.map(sanitizeOutcomeFeedbackForApi),
    });
  } catch (err: any) {
    if (err instanceof OutcomeFeedbackError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('[Outcome Feedback Scan Read Error]:', err?.message || err);
    res.status(500).json({ error: 'Failed to retrieve scan outcome feedback.' });
  }
});

apiRouter.get('/feedback', async (req: Request, res: Response) => {
  try {
    const user = await requireAuth(req, res);
    if (!user) return;

    const parsedQuery = parseFeedbackQueryParams(req);
    if (!parsedQuery.ok) {
      return res.status(400).json({ error: parsedQuery.error });
    }

    let scanId: string | undefined;
    if (req.query.scanId !== undefined && req.query.scanId !== '') {
      if (typeof req.query.scanId !== 'string' || !req.query.scanId.trim()) {
        return res.status(400).json({ error: 'Invalid scanId filter.' });
      }
      scanId = req.query.scanId.trim().slice(0, 128);
    }

    const list = await queryUserFeedback({
      userId: user.id,
      options: {
        scanId,
        category: parsedQuery.category,
        outcomeValue: parsedQuery.outcomeValue,
        limit: parsedQuery.limit,
        offset: parsedQuery.offset,
        order: parsedQuery.order,
      },
      repo: storage,
    });

    res.json({
      count: list.length,
      feedback: list.map(sanitizeOutcomeFeedbackForApi),
    });
  } catch (err: any) {
    if (err instanceof OutcomeFeedbackError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('[Outcome Feedback Query Error]:', err?.message || err);
    res.status(500).json({ error: 'Failed to retrieve outcome feedback.' });
  }
});

// Unmatched /api/* routes must always return structured JSON 404 instead of falling through
// to Vite SPA HTML middleware (dev) or Express's default HTML 404 handler (production).
apiRouter.use((_req: Request, res: Response) => {
  res.status(404).json({
    error: 'API endpoint not found.',
    code: 'API_NOT_FOUND',
  });
});

// Router-scoped JSON error middleware for unexpected /api/* middleware or Multer errors
apiRouter.use((err: any, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    return next(err);
  }

  console.error('[API Router Error]', err?.message || err);

  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'Uploaded file exceeds the allowed size limit.', code: err.code });
    }
    return res.status(400).json({ error: `Upload error: ${sanitizeErrorMessageForApi(err.message, 'Invalid upload.')}`, code: err.code });
  }

  const rawStatus = Number(err?.status ?? err?.statusCode);
  const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
  if (status < 500 && typeof err?.message === 'string' && err.message.trim()) {
    return res.status(status).json({
      error: sanitizeErrorMessageForApi(err.message, 'Bad request.'),
      code: typeof err.code === 'string' ? err.code : 'BAD_REQUEST',
    });
  }

  return res.status(500).json({
    error: 'We couldn’t complete this request. Please try again.',
    code: typeof err?.code === 'string' ? err.code : 'INTERNAL_ERROR',
  });
});
