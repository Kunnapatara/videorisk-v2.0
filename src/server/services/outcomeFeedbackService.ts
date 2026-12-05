import crypto from 'crypto';
import {
  OutcomeFeedbackCategory,
  OutcomeFeedbackQueryOptions,
  OutcomeFeedbackRecord,
  OutcomeFeedbackValue,
} from '../../types';
import { storage as defaultStorage, IStorageRepository } from '../storage';
import { redactHostFilesystemPaths } from './intelligenceRepositoryService';

export const MAX_FEEDBACK_COMMENT_LENGTH = 1000;
export const MAX_FEEDBACK_ID_LENGTH = 128;

export const OUTCOME_FEEDBACK_CATEGORIES: readonly OutcomeFeedbackCategory[] = [
  'finding_accuracy',
  'recommendation_usefulness',
  'remediation_outcome',
] as const;

export const OUTCOME_VALUES_BY_CATEGORY: Record<
  OutcomeFeedbackCategory,
  readonly OutcomeFeedbackValue[]
> = {
  finding_accuracy: ['accurate', 'false_positive', 'unclear', 'needs_context'],
  recommendation_usefulness: ['helpful', 'partially_helpful', 'not_helpful'],
  remediation_outcome: [
    'resolved_on_recheck',
    'still_flagged',
    'not_published_yet',
    'published_no_issue',
    'published_limited_or_demonetized',
  ],
};

export const ALL_OUTCOME_FEEDBACK_VALUES: readonly OutcomeFeedbackValue[] = [
  ...OUTCOME_VALUES_BY_CATEGORY.finding_accuracy,
  ...OUTCOME_VALUES_BY_CATEGORY.recommendation_usefulness,
  ...OUTCOME_VALUES_BY_CATEGORY.remediation_outcome,
];

export class OutcomeFeedbackError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'OutcomeFeedbackError';
    this.statusCode = statusCode;
    this.code = code;
    Object.setPrototypeOf(this, OutcomeFeedbackError.prototype);
  }
}

export function isValidFeedbackCategory(value: unknown): value is OutcomeFeedbackCategory {
  return (
    typeof value === 'string' &&
    (OUTCOME_FEEDBACK_CATEGORIES as readonly string[]).includes(value)
  );
}

export function isValidOutcomeValueForCategory(
  category: OutcomeFeedbackCategory,
  value: unknown
): value is OutcomeFeedbackValue {
  return (
    typeof value === 'string' &&
    (OUTCOME_VALUES_BY_CATEGORY[category] as readonly string[]).includes(value)
  );
}

function normalizeOptionalReferenceId(
  raw: unknown,
  fieldName: string
): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== 'string') {
    throw new OutcomeFeedbackError(400, 'INVALID_REFERENCE_ID', `${fieldName} must be a string.`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length > MAX_FEEDBACK_ID_LENGTH) {
    throw new OutcomeFeedbackError(
      400,
      'INVALID_REFERENCE_ID',
      `${fieldName} exceeds maximum allowed length of ${MAX_FEEDBACK_ID_LENGTH} characters.`
    );
  }
  return trimmed;
}

function normalizeComment(raw: unknown): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== 'string') {
    throw new OutcomeFeedbackError(400, 'INVALID_COMMENT', 'comment must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length > MAX_FEEDBACK_COMMENT_LENGTH) {
    throw new OutcomeFeedbackError(
      400,
      'COMMENT_TOO_LONG',
      `comment exceeds maximum allowed length of ${MAX_FEEDBACK_COMMENT_LENGTH} characters.`
    );
  }
  const redacted = redactHostFilesystemPaths(trimmed);
  return redacted ?? trimmed;
}

function resolveIdempotencyKey(
  bodyKey: unknown,
  headerKey: unknown
): string {
  const parseSingle = (raw: unknown, source: string): string | null => {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'string') {
      throw new OutcomeFeedbackError(400, 'INVALID_IDEMPOTENCY_KEY', `${source} idempotencyKey must be a string.`);
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new OutcomeFeedbackError(400, 'INVALID_IDEMPOTENCY_KEY', `${source} idempotencyKey cannot be empty.`);
    }
    if (trimmed.length > MAX_FEEDBACK_ID_LENGTH) {
      throw new OutcomeFeedbackError(
        400,
        'INVALID_IDEMPOTENCY_KEY',
        `${source} idempotencyKey exceeds ${MAX_FEEDBACK_ID_LENGTH} characters.`
      );
    }
    return trimmed;
  };

  const fromBody = parseSingle(bodyKey, 'Body');
  const fromHeader = parseSingle(headerKey, 'Header');

  if (fromBody && fromHeader && fromBody !== fromHeader) {
    throw new OutcomeFeedbackError(
      400,
      'IDEMPOTENCY_KEY_MISMATCH',
      'Body idempotencyKey and Idempotency-Key header do not match.'
    );
  }

  return fromHeader || fromBody || `fb_idem_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

export async function submitOutcomeFeedback(params: {
  userId: string;
  scanId: string;
  body: unknown;
  headerIdempotencyKey?: unknown;
  repo?: IStorageRepository;
}): Promise<{
  created: boolean;
  deduplicated: boolean;
  feedback: OutcomeFeedbackRecord;
}> {
  const repo = params.repo ?? defaultStorage;
  const userId = typeof params.userId === 'string' ? params.userId.trim() : '';
  const scanId = typeof params.scanId === 'string' ? params.scanId.trim() : '';

  if (!userId) {
    throw new OutcomeFeedbackError(401, 'UNAUTHORIZED', 'Authentication required.');
  }
  if (!scanId || scanId.length > MAX_FEEDBACK_ID_LENGTH) {
    throw new OutcomeFeedbackError(400, 'INVALID_SCAN_ID', 'Valid scanId is required.');
  }
  if (!params.body || typeof params.body !== 'object' || Array.isArray(params.body)) {
    throw new OutcomeFeedbackError(400, 'INVALID_PAYLOAD', 'Feedback request body must be a JSON object.');
  }

  const body = params.body as Record<string, unknown>;

  if (
    body.userId !== undefined &&
    body.userId !== null &&
    String(body.userId).trim() !== '' &&
    String(body.userId).trim() !== userId
  ) {
    throw new OutcomeFeedbackError(403, 'FORBIDDEN_USER_ATTRIBUTION', 'Access denied: Invalid user attribution.');
  }

  const scan = await repo.scans.getScan(scanId);
  if (!scan) {
    throw new OutcomeFeedbackError(404, 'SCAN_NOT_FOUND', 'Scan not found.');
  }
  if (scan.userId !== userId) {
    throw new OutcomeFeedbackError(403, 'FORBIDDEN', 'Access denied: Scan belongs to another user.');
  }

  if (!isValidFeedbackCategory(body.category)) {
    throw new OutcomeFeedbackError(
      400,
      'INVALID_CATEGORY',
      `Invalid category. Allowed categories: ${OUTCOME_FEEDBACK_CATEGORIES.join(', ')}`
    );
  }
  const category = body.category;

  if (!isValidOutcomeValueForCategory(category, body.outcomeValue)) {
    throw new OutcomeFeedbackError(
      400,
      'INVALID_OUTCOME_VALUE',
      `Invalid outcomeValue for category '${category}'. Allowed values: ${OUTCOME_VALUES_BY_CATEGORY[category].join(', ')}`
    );
  }
  const outcomeValue = body.outcomeValue;

  const comment = normalizeComment(body.comment);
  const findingId = normalizeOptionalReferenceId(body.findingId, 'findingId');
  const evidenceId = normalizeOptionalReferenceId(body.evidenceId, 'evidenceId');
  const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, params.headerIdempotencyKey);

  const report = await repo.scans.getReport(scanId);

  if (findingId) {
    const topIssues = Array.isArray(report?.topIssues) ? report.topIssues : [];
    const matchedIssue = topIssues.find((issue) => issue && issue.id === findingId);
    if (!matchedIssue) {
      throw new OutcomeFeedbackError(
        400,
        'FINDING_NOT_IN_SCAN',
        'findingId does not correspond to a finding on this scan.'
      );
    }
  }

  if (evidenceId) {
    const scanEvidence = await repo.evidence.getEvidenceForUser(scanId, userId);
    const matchedEvidence = scanEvidence.find((ev) => ev && ev.id === evidenceId);
    if (!matchedEvidence) {
      throw new OutcomeFeedbackError(
        400,
        'EVIDENCE_NOT_IN_SCAN',
        'evidenceId does not belong to this scan or authenticated user.'
      );
    }
  }

  // Authoritatively derive policy metadata from the scan/report — never trust client input
  const policyVersion = scan.policyVersion ?? report?.policyVersion ?? null;
  const policySnapshotChecksum = scan.policySnapshotChecksum ?? report?.policySnapshotChecksum ?? null;

  const result = await repo.outcomeFeedback.createFeedback({
    userId,
    scanId,
    evidenceId,
    findingId,
    category,
    outcomeValue,
    comment,
    policyVersion,
    policySnapshotChecksum,
    idempotencyKey,
  });

  if (result.deduplicated && result.feedback.scanId !== scanId) {
    throw new OutcomeFeedbackError(
      409,
      'IDEMPOTENCY_KEY_CONFLICT',
      'Idempotency key has already been used for a different scan.'
    );
  }

  return result;
}

export async function getFeedbackForScan(params: {
  userId: string;
  scanId: string;
  options?: OutcomeFeedbackQueryOptions;
  repo?: IStorageRepository;
}): Promise<OutcomeFeedbackRecord[]> {
  const repo = params.repo ?? defaultStorage;
  const userId = typeof params.userId === 'string' ? params.userId.trim() : '';
  const scanId = typeof params.scanId === 'string' ? params.scanId.trim() : '';

  if (!userId) {
    throw new OutcomeFeedbackError(401, 'UNAUTHORIZED', 'Authentication required.');
  }

  const scan = await repo.scans.getScan(scanId);
  if (!scan) {
    throw new OutcomeFeedbackError(404, 'SCAN_NOT_FOUND', 'Scan not found.');
  }
  if (scan.userId !== userId) {
    throw new OutcomeFeedbackError(403, 'FORBIDDEN', 'Access denied: Feedback belongs to another user.');
  }

  return await repo.outcomeFeedback.getFeedbackByScan(scanId, userId, params.options);
}

export async function queryUserFeedback(params: {
  userId: string;
  options?: OutcomeFeedbackQueryOptions;
  repo?: IStorageRepository;
}): Promise<OutcomeFeedbackRecord[]> {
  const repo = params.repo ?? defaultStorage;
  const userId = typeof params.userId === 'string' ? params.userId.trim() : '';
  const options = params.options ?? {};

  if (!userId) {
    throw new OutcomeFeedbackError(401, 'UNAUTHORIZED', 'Authentication required.');
  }

  if (options.scanId) {
    const scan = await repo.scans.getScan(options.scanId);
    if (scan && scan.userId !== userId) {
      throw new OutcomeFeedbackError(403, 'FORBIDDEN', 'Access denied: Feedback belongs to another user.');
    }
  }

  return await repo.outcomeFeedback.queryFeedbackByUser(userId, options);
}
