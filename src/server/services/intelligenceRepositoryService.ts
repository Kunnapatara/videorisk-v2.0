import crypto from 'crypto';
import {
  ChannelContextProfile,
  ChannelIntelligenceRecord,
  ChannelPatternsResponse,
  DetectionHistoryEvent,
  DetectionHistoryInput,
  DetectionHistoryStatus,
  DetectorReport,
  EvidenceIntegrityStatus,
  EvidenceItem,
  FingerprintInput,
  FingerprintRecord,
  MediaMetadata,
  OutcomeFeedbackRecord,
  PersistedEvidenceRecord,
  PolicyManifest,
  PolicyStatus,
  PolicyVersionRecord,
  PolicyVersionSummary,
  ReScanComparison,
  RiskReport,
  ScanJob,
  StoredAudioSignature,
  StoredVisualSignature,
} from '../../types';
import { verifyPolicyVersionIntegrity } from '../intelligence/policyRegistry';
import { AudioAnalysisResult } from '../pipeline/audioProcessor';
import { VideoAnalysisResult } from '../pipeline/videoProcessor';
import { policyIntelligenceEngine } from '../intelligence/policyIntelligence';
import {
  SUPPORTED_FINGERPRINT_ALGO_VERSIONS,
  FingerprintIntegrityEvaluation,
  computeCanonicalFingerprintHash,
  computeSha256Hex,
  normalizeNumericForCanonical,
  stableSerialize,
  verifyFingerprintPayloadIntegrity,
} from '../intelligence/fingerprintIntegrity';

export {
  SUPPORTED_FINGERPRINT_ALGO_VERSIONS,
  computeCanonicalFingerprintHash,
  computeSha256Hex,
  stableSerialize,
  verifyFingerprintPayloadIntegrity,
};
export type { FingerprintIntegrityEvaluation };

export const PIPELINE_DETECTION_PROCESSING_VERSION = '2a.1.0';
export const EVIDENCE_INTEGRITY_HASH_VERSION = 2;

export function computeEvidenceIntegritySha256V1(item: EvidenceItem): string {
  const canonicalPayload = {
    id: item.id,
    scanId: item.scanId,
    domain: item.domain,
    timestampStart: Number.isFinite(item.timestampStart) ? item.timestampStart : 0,
    timestampEnd: Number.isFinite(item.timestampEnd) ? item.timestampEnd : 0,
    timestampLabel: item.timestampLabel || '',
    type: item.type || '',
    category: item.category || '',
    severity: item.severity || 'info',
    confidence: item.confidence === undefined ? null : item.confidence,
    confidenceLevel: item.confidenceLevel || 'UNKNOWN',
    uncertaintyReason: item.uncertaintyReason || 'NONE',
    evidenceStatus: item.evidenceStatus || 'OBSERVED',
    provenance: item.provenance || '',
    source: item.source || '',
    label: item.label || '',
    details: item.details || '',
  };
  return computeSha256Hex(canonicalPayload);
}

export function buildCanonicalEvidenceMetadataJson(
  item: EvidenceItem,
  integrityHashVersion: number = EVIDENCE_INTEGRITY_HASH_VERSION
): Record<string, unknown> {
  return {
    uncertaintyReason: item.uncertaintyReason || 'NONE',
    confidence:
      item.confidence === undefined || item.confidence === null
        ? null
        : normalizeNumericForCanonical(item.confidence),
    category: item.category || null,
    severity: item.severity || null,
    integrityHashVersion,
  };
}

function normalizeMetadataJsonForV2Hash(
  metadataJson: Record<string, unknown> | undefined,
  fallbackItem: EvidenceItem
): Record<string, unknown> {
  const baseMeta =
    metadataJson && typeof metadataJson === 'object' && !Array.isArray(metadataJson)
      ? { ...metadataJson }
      : buildCanonicalEvidenceMetadataJson(fallbackItem, EVIDENCE_INTEGRITY_HASH_VERSION);
  delete baseMeta.integrityHashVersion;
  return baseMeta;
}

export function computeEvidenceIntegritySha256V2(
  item: EvidenceItem,
  options?: {
    stage?: string;
    metadataJson?: Record<string, unknown>;
  }
): string {
  const itemAsPersisted = item as Partial<PersistedEvidenceRecord>;
  const resolvedStage =
    options?.stage !== undefined
      ? options.stage
      : itemAsPersisted.stage !== undefined
        ? itemAsPersisted.stage
        : deriveEvidenceStage(item);
  const resolvedMetadata = normalizeMetadataJsonForV2Hash(
    options?.metadataJson !== undefined ? options.metadataJson : itemAsPersisted.metadataJson,
    item
  );

  const canonicalPayload = {
    hashVersion: 2,
    id: item.id,
    scanId: item.scanId,
    domain: item.domain,
    stage: resolvedStage || '',
    timestampStart: normalizeNumericForCanonical(
      Number.isFinite(item.timestampStart) ? item.timestampStart : 0
    ),
    timestampEnd: normalizeNumericForCanonical(
      Number.isFinite(item.timestampEnd) ? item.timestampEnd : 0
    ),
    timestampLabel: item.timestampLabel || '',
    assetLocation: item.assetLocation ?? null,
    frameThumbnailUrl: item.frameThumbnailUrl ?? null,
    type: item.type || '',
    category: item.category || '',
    severity: item.severity || 'info',
    confidence:
      item.confidence === undefined || item.confidence === null
        ? null
        : normalizeNumericForCanonical(item.confidence),
    confidenceLevel: item.confidenceLevel || 'UNKNOWN',
    uncertaintyReason: item.uncertaintyReason || 'NONE',
    evidenceStatus: item.evidenceStatus || 'OBSERVED',
    provenance: item.provenance || '',
    source: item.source || '',
    label: item.label || '',
    details: item.details || '',
    contextualInterpretation: item.contextualInterpretation ?? null,
    limitations: item.limitations ?? null,
    recommendedAction: item.recommendedAction ?? null,
    metadataJson: resolvedMetadata,
  };
  return computeSha256Hex(canonicalPayload);
}

export function computeEvidenceIntegritySha256(
  item: EvidenceItem,
  options?: {
    stage?: string;
    metadataJson?: Record<string, unknown>;
  }
): string {
  return computeEvidenceIntegritySha256V2(item, options);
}

export interface EvidenceIntegrityEvaluation {
  integrityVerified: boolean;
  integrityStatus: EvidenceIntegrityStatus;
  integrityHashVersion: number | null;
  integrityReason?: string;
}

export function evaluateEvidenceIntegrity(
  record: Partial<PersistedEvidenceRecord> & EvidenceItem,
  options?: { expectedScanId?: string | null }
): EvidenceIntegrityEvaluation {
  const hasExplicitMetaVer =
    Boolean(record?.metadataJson) &&
    typeof record.metadataJson === 'object' &&
    !Array.isArray(record.metadataJson) &&
    'integrityHashVersion' in (record.metadataJson as Record<string, unknown>);

  const rawMetaVer: unknown = hasExplicitMetaVer
    ? (record.metadataJson as Record<string, unknown>).integrityHashVersion
    : record?.integrityHashVersion !== undefined
      ? record.integrityHashVersion
      : null;

  const numericVersion: number | null =
    rawMetaVer === null
      ? null
      : typeof rawMetaVer === 'number' && Number.isInteger(rawMetaVer)
        ? rawMetaVer
        : Number.NaN;

  if (options?.expectedScanId && record.scanId && options.expectedScanId !== record.scanId) {
    return {
      integrityVerified: false,
      integrityStatus: 'TAMPERED_OR_HASH_MISMATCH',
      integrityHashVersion: Number.isFinite(numericVersion as number) ? (numericVersion as number | null) : null,
      integrityReason: 'Evidence scanId metadata mismatch detected.',
    };
  }

  const storedHash =
    typeof record?.integritySha256 === 'string' ? record.integritySha256.trim().toLowerCase() : '';
  if (!storedHash) {
    return {
      integrityVerified: false,
      integrityStatus: 'UNVERIFIED_MISSING_HASH',
      integrityHashVersion: Number.isFinite(numericVersion as number) ? (numericVersion as number | null) : null,
      integrityReason: 'Stored evidence integrity SHA-256 checksum is missing.',
    };
  }

  const isV1 = numericVersion === null || numericVersion === 1;
  const isV2 = numericVersion === 2;
  if (!isV1 && !isV2) {
    return {
      integrityVerified: false,
      integrityStatus: 'TAMPERED_OR_HASH_MISMATCH',
      integrityHashVersion: Number.isFinite(numericVersion as number) ? (numericVersion as number | null) : null,
      integrityReason: `Unsupported evidence integrity hash version (${String(rawMetaVer)}).`,
    };
  }

  const resolvedVersion = isV2 ? 2 : 1;

  if (!/^[a-f0-9]{64}$/.test(storedHash)) {
    return {
      integrityVerified: false,
      integrityStatus: 'TAMPERED_OR_HASH_MISMATCH',
      integrityHashVersion: resolvedVersion,
      integrityReason: 'Stored evidence integrity checksum format is invalid.',
    };
  }

  const computedHash = isV2
    ? computeEvidenceIntegritySha256V2(record, {
        stage: record.stage,
        metadataJson: record.metadataJson,
      })
    : computeEvidenceIntegritySha256V1(record);

  if (computedHash !== storedHash) {
    return {
      integrityVerified: false,
      integrityStatus: 'TAMPERED_OR_HASH_MISMATCH',
      integrityHashVersion: resolvedVersion,
      integrityReason: 'Evidence payload checksum mismatch against stored SHA-256 hash.',
    };
  }

  return {
    integrityVerified: true,
    integrityStatus: 'VERIFIED',
    integrityHashVersion: resolvedVersion,
  };
}

export function verifyEvidenceIntegrity(record: PersistedEvidenceRecord): boolean {
  if (!record) return false;
  return evaluateEvidenceIntegrity(record).integrityVerified;
}

const HOST_POSIX_ROOT_NAMES =
  'app|var|tmp|home|Users|root|etc|usr|opt|srv|private|mnt|data|workspace|Volumes|media|Library|Applications';

const HOST_ROOT_REGEX = new RegExp(
  `file:\\/\\/\\/?|\\\\\\\\[A-Za-z0-9_.-]+\\\\|(?:^|[\\s"'(=:,\\[{<])[A-Za-z]:[\\\\\\/]|(?:^|[\\s"'(=:,\\[{<])\\/(?:${HOST_POSIX_ROOT_NAMES})(?=\\/)`,
  'g'
);

const EMBEDDED_NEXT_PATH_OR_URL_REGEX = new RegExp(
  `\\s+(?:https?:\\/\\/|file:\\/\\/|[A-Za-z]:[\\\\\\/]|\\\\\\\\|\\/(?:uploads|api|${HOST_POSIX_ROOT_NAMES})\\/)`
);

const EXTENSION_BEFORE_NEXT_PATH_REGEX =
  /(\.(?:[A-Za-z][A-Za-z0-9]{0,7}|3gp|7z))(?=\s+(?:and|or|to|from|keep|via|with|using|matched|against|into|in|at|on|for|by)\s+(?:\/|[A-Za-z0-9_.-]+\/)|\s+\/)/i;

const TAIL_FILENAME_WITH_EXT_REGEX =
  /^(.*?\.(?:[A-Za-z][A-Za-z0-9]{0,7}|3gp|7z)(?:\.(?:[A-Za-z][A-Za-z0-9]{0,7}|3gp|7z))*)(?=$|\s|[)\]}:,;!?])/;

const NO_EXT_TRAILING_PROSE_REGEX =
  /\s+(?:is|are|was|were|has|have|had|can|could|will|would|may|might|must|failed|succeeded|errored|crashed|matched|missing|unavailable|not|cleanly|properly|unexpectedly|during|after|before|while|when|because|since|using|against|with|via|and|or)\b.*$/i;

const PATH_LIKE_FIELD_KEYS = new Set([
  'videoPath',
  'thumbnailPath',
  'proxyPath',
  'tempFramesDir',
  'filePath',
  'assetLocation',
  'frameThumbnailUrl',
  'sourcePath',
  'originalPath',
  'revisedPath',
]);

function hasPathTraversal(p: string): boolean {
  return /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p);
}

function isSafeWebOrApiPath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^\/(?:uploads|api)\//.test(trimmed) && !hasPathTraversal(trimmed)) return true;
  return false;
}

function sanitizeMediaLocationField(value?: string): string | undefined {
  if (value === undefined || value === null) return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  if (isSafeWebOrApiPath(trimmed)) {
    return trimmed;
  }
  if (/^(?:\/|[A-Za-z]:[\\/]|\\\\|file:\/\/)/i.test(trimmed)) {
    return '[REDACTED_PATH]';
  }
  const redacted = redactHostFilesystemPaths(trimmed);
  return redacted ?? trimmed;
}

function findUnquotedPathEnd(value: string, rootStart: number, rootPrefixLen: number): number {
  let hardStop = rootStart;
  while (hardStop < value.length) {
    const ch = value[hardStop];
    if (
      ch === '\r' ||
      ch === '\n' ||
      ch === '<' ||
      ch === '>' ||
      ch === ';' ||
      ch === ',' ||
      ch === '"' ||
      ch === "'" ||
      ch === '`' ||
      ch === ')' ||
      ch === ']'
    ) {
      break;
    }
    if (ch === '(') {
      const rest = value.slice(hardStop);
      const shortParenMatch = rest.match(/^\([^/\\\r\n]{1,16}\)/);
      if (shortParenMatch) {
        hardStop += shortParenMatch[0].length;
        continue;
      }
      break;
    }
    if (ch === '[') {
      const rest = value.slice(hardStop);
      const shortBracketMatch = rest.match(/^\[[^/\\\r\n]{1,16}\]/);
      if (shortBracketMatch) {
        hardStop += shortBracketMatch[0].length;
        continue;
      }
      break;
    }
    hardStop++;
  }

  let slice = value.slice(rootStart, hardStop);

  // Stop before another embedded URL or host path after whitespace
  const afterRootSearchStart = Math.min(slice.length, Math.max(1, rootPrefixLen));
  const nextTriggerRel = slice.slice(afterRootSearchStart).search(EMBEDDED_NEXT_PATH_OR_URL_REGEX);
  if (nextTriggerRel >= 0) {
    slice = slice.slice(0, afterRootSearchStart + nextTriggerRel);
  }

  // Stop if a file extension is followed by prose connector and a relative/public path (e.g. ".mp4 and /uploads/...")
  const extConnectorMatch = EXTENSION_BEFORE_NEXT_PATH_REGEX.exec(slice);
  if (extConnectorMatch && typeof extConnectorMatch.index === 'number') {
    slice = slice.slice(0, extConnectorMatch.index + extConnectorMatch[1].length);
  }

  const lastSep = Math.max(slice.lastIndexOf('/'), slice.lastIndexOf('\\'));
  if (lastSep >= 0) {
    const head = slice.slice(0, lastSep + 1);
    let tail = slice.slice(lastSep + 1);
    if (tail.length > 0) {
      const extMatch = TAIL_FILENAME_WITH_EXT_REGEX.exec(tail);
      if (extMatch) {
        tail = extMatch[1];
      } else {
        tail = tail.replace(NO_EXT_TRAILING_PROSE_REGEX, '');
        tail = tail.replace(/[:.!?\s]+$/g, '');
      }
      slice = head + tail;
    }
  } else {
    slice = slice.replace(/[:.!?\s]+$/g, '');
  }

  return rootStart + Math.max(slice.length, Math.min(rootPrefixLen, hardStop - rootStart));
}

export function redactHostFilesystemPaths(value?: string): string | undefined {
  if (typeof value !== 'string' || !value) return value;

  HOST_ROOT_REGEX.lastIndex = 0;
  let result = '';
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = HOST_ROOT_REGEX.exec(value)) !== null) {
    const rawMatch = match[0];
    const hasLeadingDelimiter =
      !rawMatch.startsWith('/') &&
      !/^file:/i.test(rawMatch) &&
      !/^[A-Za-z]:/.test(rawMatch) &&
      !rawMatch.startsWith('\\\\');
    const prefixLen = hasLeadingDelimiter ? 1 : 0;
    const rootStart = match.index + prefixLen;

    if (rootStart < cursor) {
      continue;
    }

    // Do not redact inside http(s):// URLs
    let tokenStart = rootStart;
    while (tokenStart > 0 && !/[\s"'()<>[\],;]/.test(value[tokenStart - 1])) {
      tokenStart--;
    }
    const precedingToken = value.slice(tokenStart, rootStart);
    if (/^https?:\/\//i.test(precedingToken)) {
      continue;
    }

    const rootPrefixLen = rawMatch.length - prefixLen;
    let pathEnd: number | null = null;

    // If immediately preceded by a matching quote, check for clean quoted path
    const prevChar = rootStart > 0 ? value[rootStart - 1] : '';
    if (prevChar === '"' || prevChar === "'" || prevChar === '`') {
      const closeIdx = value.indexOf(prevChar, rootStart + rootPrefixLen);
      if (closeIdx > rootStart) {
        const quotedContent = value.slice(rootStart, closeIdx);
        const hasLineBreak = /[\r\n]/.test(quotedContent);
        const hasEmbeddedTrigger = EMBEDDED_NEXT_PATH_OR_URL_REGEX.test(
          quotedContent.slice(rootPrefixLen)
        );
        const hasExtThenProse = /\.(?:[A-Za-z][A-Za-z0-9]{0,7}|3gp|7z)\s+/i.test(quotedContent);
        if (!hasLineBreak && !hasEmbeddedTrigger && !hasExtThenProse) {
          pathEnd = closeIdx;
        }
      }
    }

    if (pathEnd === null) {
      pathEnd = findUnquotedPathEnd(value, rootStart, rootPrefixLen);
    }

    result += value.slice(cursor, rootStart) + '[REDACTED_PATH]';
    cursor = pathEnd;
    HOST_ROOT_REGEX.lastIndex = Math.max(HOST_ROOT_REGEX.lastIndex, cursor);
  }

  if (cursor === 0) return value;
  return result + value.slice(cursor);
}

export function redactHostPathsRecursive<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return (redactHostFilesystemPaths(value) ?? value) as unknown as T;
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactHostPathsRecursive(item)) as unknown as T;
  }
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(source)) {
    if (PATH_LIKE_FIELD_KEYS.has(k) && typeof v === 'string') {
      out[k] = sanitizeMediaLocationField(v) ?? v;
    } else {
      out[k] = redactHostPathsRecursive(v);
    }
  }
  return out as T;
}

export function sanitizeErrorMessageForApi(message: unknown, fallback: string): string {
  if (typeof message !== 'string' || !message.trim()) {
    return fallback;
  }
  return redactHostFilesystemPaths(message) || fallback;
}

export function sanitizeEvidenceRecordForApi(record: PersistedEvidenceRecord): PersistedEvidenceRecord {
  // Always compute integrity on the authoritative stored record BEFORE path redaction
  const integrity = evaluateEvidenceIntegrity(record);
  const base = redactHostPathsRecursive(record);

  const sanitizedAssetLocation =
    record.assetLocation !== undefined ? sanitizeMediaLocationField(record.assetLocation) : undefined;
  const sanitizedThumbUrl =
    record.frameThumbnailUrl !== undefined ? sanitizeMediaLocationField(record.frameThumbnailUrl) : undefined;

  return {
    ...base,
    assetLocation: sanitizedAssetLocation,
    frameThumbnailUrl: sanitizedThumbUrl,
    label: redactHostFilesystemPaths(record.label) || record.label,
    details: redactHostFilesystemPaths(record.details) || record.details,
    provenance: redactHostFilesystemPaths(record.provenance) || record.provenance,
    contextualInterpretation: record.contextualInterpretation
      ? redactHostFilesystemPaths(record.contextualInterpretation)
      : undefined,
    limitations: record.limitations ? redactHostFilesystemPaths(record.limitations) : undefined,
    recommendedAction: record.recommendedAction
      ? redactHostFilesystemPaths(record.recommendedAction)
      : undefined,
    metadataJson: record.metadataJson
      ? redactHostPathsRecursive(record.metadataJson)
      : undefined,
    integritySha256: record.integritySha256 || null,
    integrityHashVersion: integrity.integrityHashVersion,
    integrityVerified: integrity.integrityVerified,
    integrityStatus: integrity.integrityStatus,
    ...(integrity.integrityReason ? { integrityReason: redactHostFilesystemPaths(integrity.integrityReason) } : {}),
  };
}

function sanitizeScanMediaPathField(value?: string): string | undefined {
  return sanitizeMediaLocationField(value);
}

export function resolvePolicyStatus(policyVersion?: string | null): PolicyStatus {
  return typeof policyVersion === 'string' && policyVersion.trim().length > 0
    ? 'VERSIONED'
    : 'LEGACY_UNVERSIONED';
}

export function sanitizeScanForApi(scan: ScanJob): ScanJob {
  const base = redactHostPathsRecursive(scan);
  const policyVersion = scan.policyVersion ?? null;
  const policySnapshotChecksum = scan.policySnapshotChecksum ?? null;
  return {
    ...base,
    videoPath: sanitizeScanMediaPathField(scan.videoPath) ?? '',
    thumbnailPath: scan.thumbnailPath !== undefined ? sanitizeScanMediaPathField(scan.thumbnailPath) : undefined,
    proxyPath: scan.proxyPath !== undefined ? sanitizeScanMediaPathField(scan.proxyPath) : undefined,
    error: scan.error !== undefined ? redactHostFilesystemPaths(scan.error) : undefined,
    policyVersion,
    policySnapshotChecksum,
    policyStatus: scan.policyStatus || resolvePolicyStatus(policyVersion),
  };
}

export function sanitizeReportForApi(report: RiskReport): RiskReport {
  const base = redactHostPathsRecursive(report);
  const policyVersion = report.policyVersion ?? null;
  const policySnapshotChecksum = report.policySnapshotChecksum ?? null;
  return {
    ...base,
    policyVersion,
    policySchemaVersion: report.policySchemaVersion ?? null,
    policySnapshotChecksum,
    policyStatus: report.policyStatus || resolvePolicyStatus(policyVersion),
  };
}

export function sanitizeComparisonForApi(comparison: ReScanComparison): ReScanComparison {
  return redactHostPathsRecursive(comparison);
}

export function sanitizeDetectionHistoryEventForApi(
  event: DetectionHistoryEvent
): DetectionHistoryEvent {
  const base = redactHostPathsRecursive(event);
  const policyVersion = event.policyVersion ?? null;
  const policySnapshotChecksum = event.policySnapshotChecksum ?? null;
  return {
    ...base,
    policyVersion,
    policySnapshotChecksum,
    policyStatus: event.policyStatus || resolvePolicyStatus(policyVersion),
  };
}

export function sanitizeFingerprintForApi(
  record: FingerprintRecord
): FingerprintRecord {
  return redactHostPathsRecursive(record);
}

export function sanitizePolicyVersionForApi(record: PolicyVersionRecord): PolicyVersionSummary {
  const integrity = verifyPolicyVersionIntegrity(record);
  const sanitizedNotes = record.notes ? (redactHostFilesystemPaths(record.notes) ?? null) : null;
  return {
    versionId: record.versionId,
    schemaVersion: record.schemaVersion,
    snapshotChecksum: record.snapshotChecksum,
    isActive: Boolean(record.isActive),
    createdAt: record.createdAt,
    effectiveAt: record.effectiveAt,
    notes: sanitizedNotes,
    manifest: redactHostPathsRecursive(record.manifest),
    integrityVerified: record.integrityVerified ?? integrity.integrityVerified,
    integrityStatus: record.integrityStatus ?? integrity.integrityStatus,
    ...(record.integrityReason || integrity.integrityReason
      ? { integrityReason: redactHostFilesystemPaths(record.integrityReason || integrity.integrityReason) }
      : {}),
  };
}

export function sanitizeOutcomeFeedbackForApi(record: OutcomeFeedbackRecord): OutcomeFeedbackRecord {
  const base = redactHostPathsRecursive(record);
  const policyVersion = record.policyVersion ?? null;
  const policySnapshotChecksum = record.policySnapshotChecksum ?? null;
  return {
    ...base,
    evidenceId: record.evidenceId ?? null,
    findingId: record.findingId ?? null,
    comment: record.comment ? (redactHostFilesystemPaths(record.comment) ?? null) : null,
    policyVersion,
    policySnapshotChecksum,
    policyStatus: record.policyStatus || resolvePolicyStatus(policyVersion),
  };
}

export function sanitizeChannelRecordForApi<
  T extends ChannelContextProfile | ChannelIntelligenceRecord | ChannelPatternsResponse | Record<string, any> | null
>(record: T): T {
  return redactHostPathsRecursive(record);
}

export function deriveEvidenceStage(item: EvidenceItem): string {
  const source = (item.source || '').toLowerCase();
  const prov = (item.provenance || '').toLowerCase();
  if (prov.includes('ffprobe') || source.includes('mediainfo')) {
    return 'Media inspection';
  }
  if (prov.includes('whisper') || prov.includes('audio') || source.includes('audio')) {
    return 'Audio & transcript';
  }
  if (
    prov.includes('video') ||
    prov.includes('tesseract') ||
    prov.includes('perceptual_hash') ||
    prov.includes('ocr') ||
    source.includes('video')
  ) {
    return 'Scene analysis';
  }
  if (item.domain === 'thumbnail' || source.includes('thumbnail')) {
    return 'Visual evidence';
  }
  return 'Visual evidence';
}


export function extractMediaSha256Fingerprint(
  scan: Pick<ScanJob, 'id' | 'userId'>,
  metadata?: MediaMetadata | null
): FingerprintInput | null {
  const rawSha = typeof metadata?.sha256 === 'string' ? metadata.sha256.trim().toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(rawSha)) {
    return null;
  }

  return {
    scanId: scan.id,
    userId: scan.userId,
    fingerprintType: 'media_sha256',
    algorithm: 'sha256_container_digest',
    algorithmVersion: '1.0.0',
    fingerprintHash: rawSha,
    signatureCount: 1,
    payload: { sha256: rawSha },
    provenance: 'mediaInspector.ts:sha256',
    sourceStage: 'Media inspection',
  };
}

export function extractAudioSpectralFingerprint(
  scan: Pick<ScanJob, 'id' | 'userId'>,
  audioResult?: AudioAnalysisResult | null
): FingerprintInput | null {
  if (!audioResult) return null;
  const detector: DetectorReport | undefined = audioResult.detectors?.audio_repeated_segments;
  if (!detector) return null;
  if (detector.status === 'ANALYSIS_UNAVAILABLE' || detector.status === 'NOT_ASSESSED' || detector.status === 'NOT_PROVIDED') {
    return null;
  }

  const rawSigs = detector.details?.audioSignatures;
  if (!Array.isArray(rawSigs) || rawSigs.length === 0) {
    return null;
  }

  const normalizedSigs: StoredAudioSignature[] = rawSigs
    .filter((s: any) => s && (Array.isArray(s.spectralProfile) || ArrayBuffer.isView(s.spectralProfile)) && (s.spectralProfile as ArrayLike<number>).length === 16)
    .map((s: any) => ({
      sec: Math.max(0, normalizeNumericForCanonical(Number(s.sec || 0))),
      duration: Math.max(0, normalizeNumericForCanonical(Number(s.duration || 0))),
      rms: Math.max(0, normalizeNumericForCanonical(Number(s.rms || 0))),
      zcr: Math.max(0, normalizeNumericForCanonical(Number(s.zcr || 0))),
      spectralProfile: Array.from(s.spectralProfile as ArrayLike<number>, (v: any) =>
        Math.max(0, normalizeNumericForCanonical(Number(v || 0)))
      ),
    }));

  if (normalizedSigs.length === 0) {
    return null;
  }

  const algorithm = detector.detectorName || 'subband_spectral_audio_fingerprint';
  const algorithmVersion = detector.version || '1.1.0';
  const fingerprintHash = computeSha256Hex({
    type: 'audio_spectral_sequence',
    algorithm,
    algorithmVersion,
    signatures: normalizedSigs,
  });

  return {
    scanId: scan.id,
    userId: scan.userId,
    fingerprintType: 'audio_spectral_sequence',
    algorithm,
    algorithmVersion,
    fingerprintHash,
    signatureCount: normalizedSigs.length,
    payload: normalizedSigs,
    provenance: detector.provenance
      ? `${detector.provenance.sourceFile || 'audioProcessor.ts'}:${detector.provenance.method || algorithm}`
      : `audioProcessor.ts:${algorithm}`,
    sourceStage: 'Audio & transcript',
  };
}

export function extractVisualDhashFingerprint(
  scan: Pick<ScanJob, 'id' | 'userId'>,
  videoResult?: VideoAnalysisResult | null
): FingerprintInput | null {
  if (!videoResult) return null;
  const detector: DetectorReport | undefined = videoResult.detectors?.video_repeated_footage;
  if (!detector) return null;
  if (detector.status === 'ANALYSIS_UNAVAILABLE' || detector.status === 'NOT_ASSESSED' || detector.status === 'NOT_PROVIDED') {
    return null;
  }

  const rawSigs = detector.details?.visualSignatures;
  if (!Array.isArray(rawSigs) || rawSigs.length === 0) {
    return null;
  }

  const normalizedSigs: StoredVisualSignature[] = rawSigs
    .filter((s: any) => s && typeof s.hGrad === 'string' && typeof s.vGrad === 'string')
    .map((s: any) => ({
      timestamp: Math.max(0, normalizeNumericForCanonical(Number(s.timestamp || 0))),
      hGrad: String(s.hGrad).toLowerCase(),
      vGrad: String(s.vGrad).toLowerCase(),
      meanY: normalizeNumericForCanonical(Number(s.meanY || 0)),
      stdDevY: Math.max(0, normalizeNumericForCanonical(Number(s.stdDevY || 0))),
      meanR: normalizeNumericForCanonical(Number(s.meanR || 0)),
      meanG: normalizeNumericForCanonical(Number(s.meanG || 0)),
      meanB: normalizeNumericForCanonical(Number(s.meanB || 0)),
    }));

  if (normalizedSigs.length === 0) {
    return null;
  }

  const algorithm = detector.detectorName || 'perceptual_hash_comparator';
  const algorithmVersion = detector.version || '1.0.0';
  const fingerprintHash = computeSha256Hex({
    type: 'visual_dhash_sequence',
    algorithm,
    algorithmVersion,
    signatures: normalizedSigs,
  });

  return {
    scanId: scan.id,
    userId: scan.userId,
    fingerprintType: 'visual_dhash_sequence',
    algorithm,
    algorithmVersion,
    fingerprintHash,
    signatureCount: normalizedSigs.length,
    payload: normalizedSigs,
    provenance: detector.provenance
      ? `${detector.provenance.sourceFile || 'videoProcessor.ts'}:${detector.provenance.method || algorithm}`
      : `videoProcessor.ts:${algorithm}`,
    sourceStage: 'Scene analysis',
  };
}

function makeShortKeyHash(raw: string): string {
  return crypto.createHash('sha256').update(raw.trim().toLowerCase(), 'utf8').digest('hex').slice(0, 16);
}

function normalizeDetectionKey(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return `${cleaned || 'signal'}_${makeShortKeyHash(raw).slice(0, 8)}`;
}

function pickFingerprintForDomain(
  domain: string,
  fingerprints: FingerprintRecord[]
): string | null {
  if (!fingerprints || fingerprints.length === 0) return null;
  if (domain === 'video_audio') {
    const visual = fingerprints.find((f) => f.fingerprintType === 'visual_dhash_sequence');
    if (visual) return visual.id;
    const audio = fingerprints.find((f) => f.fingerprintType === 'audio_spectral_sequence');
    if (audio) return audio.id;
  }
  const media = fingerprints.find((f) => f.fingerprintType === 'media_sha256');
  return media ? media.id : fingerprints[0].id;
}

function pickEvidenceIdsForIssue(
  domain: string,
  category: string,
  evidence: EvidenceItem[],
  options?: { type?: string; timestampSeconds?: number }
): string[] {
  const isFailureQuery = options?.type === 'core_analyzer_unavailable';
  const domainFiltered = evidence.filter((ev) => {
    if (ev.domain !== domain) return false;
    if (!isFailureQuery && ev.type === 'core_analyzer_unavailable') return false;
    return true;
  });

  if (!category) {
    return domainFiltered.map((ev) => ev.id);
  }

  let matched = domainFiltered.filter((ev) => ev.category === category);
  if (matched.length === 0) {
    return [];
  }

  if (options?.type) {
    const typeMatched = matched.filter((ev) => ev.type === options.type);
    if (typeMatched.length > 0) {
      matched = typeMatched;
    }
  }

  if (typeof options?.timestampSeconds === 'number' && Number.isFinite(options.timestampSeconds) && matched.length > 1) {
    const ts = options.timestampSeconds;
    const overlapping = matched.filter(
      (ev) => ts >= (ev.timestampStart ?? 0) - 2 && ts <= (ev.timestampEnd ?? 0) + 2
    );
    if (overlapping.length > 0) {
      matched = overlapping;
    }
  }

  return matched.map((ev) => ev.id);
}

export function buildDetectionHistoryEventsForScan(params: {
  scan: ScanJob;
  report: RiskReport;
  evidence: EvidenceItem[];
  fingerprints: FingerprintRecord[];
  comparison?: ReScanComparison | null;
  parentReport?: RiskReport | null;
  parentScan?: ScanJob | null;
  parentFingerprints?: FingerprintRecord[];
  policyManifest?: PolicyManifest | null;
}): DetectionHistoryInput[] {
  const { scan, report, evidence, fingerprints, comparison, parentReport, parentScan, parentFingerprints, policyManifest } = params;
  const detectedAt = scan.completedAt || new Date().toISOString();
  const resolvedPolicyVersion = scan.policyVersion ?? report.policyVersion ?? null;
  const resolvedPolicyChecksum = scan.policySnapshotChecksum ?? report.policySnapshotChecksum ?? null;
  const events: DetectionHistoryInput[] = [];
  const defaultFingerprintId = pickFingerprintForDomain('video_audio', fingerprints);

  const detectorVersions = Object.entries(report.detectors || {})
    .map(([k, v]) => `${k}:${v?.version || 'unknown'}`)
    .sort()
    .join(',');
  const processingVersion = detectorVersions
    ? `${PIPELINE_DETECTION_PROCESSING_VERSION}|${detectorVersions}`
    : PIPELINE_DETECTION_PROCESSING_VERSION;

  const emitNotVerifiedCoverageEvents = () => {
    for (const [domainKey, domReport] of Object.entries(report.domainReports || {})) {
      if (
        domReport.status === 'ANALYSIS_UNAVAILABLE' ||
        domReport.status === 'INSUFFICIENT_EVIDENCE' ||
        domReport.status === 'NOT_ASSESSED'
      ) {
        const detectionKey = `coverage_${domainKey}`;
        const domEvidence = pickEvidenceIdsForIssue(domainKey, '', evidence);
        events.push({
          scanId: scan.id,
          userId: scan.userId,
          parentScanId: scan.parentScanId || null,
          comparisonScanId: comparison ? comparison.originalScanId : null,
          fingerprintId: pickFingerprintForDomain(domainKey, fingerprints),
          evidenceId: domEvidence[0] || null,
          evidenceIds: domEvidence,
          detectionType: 'verification_coverage',
          detectionKey,
          detectorName: domainKey,
          detectorStatus: domReport.status,
          resultStatus: 'NOT VERIFIED',
          processingVersion,
          verificationReason: `${domReport.domainLabel}: ${domReport.status} — ${domReport.limitations || domReport.summary}`,
          idempotencyKey: `det_hist:${scan.id}:coverage:${domainKey}`,
          details: {
            domain: domainKey,
            domainStatus: domReport.status,
            summary: domReport.summary,
          },
          detectedAt,
        });
      }
    }

    for (const [detKey, detRep] of Object.entries(report.detectors || {})) {
      if (
        detRep &&
        (detRep.status === 'ANALYSIS_UNAVAILABLE' ||
          detRep.status === 'INSUFFICIENT_EVIDENCE' ||
          detRep.status === 'NOT_ASSESSED')
      ) {
        const detectionKey = `detector_${detKey}`;
        events.push({
          scanId: scan.id,
          userId: scan.userId,
          parentScanId: scan.parentScanId || null,
          comparisonScanId: comparison ? comparison.originalScanId : null,
          fingerprintId: defaultFingerprintId,
          evidenceId: null,
          evidenceIds: [],
          detectionType: 'detector_coverage',
          detectionKey,
          detectorName: detRep.detectorName || detKey,
          detectorStatus: detRep.status,
          resultStatus: 'NOT VERIFIED',
          processingVersion: `${PIPELINE_DETECTION_PROCESSING_VERSION}|${detKey}:${detRep.version || 'unknown'}`,
          verificationReason: detRep.failureReason || detRep.limitations || `Detector ${detKey} reported ${detRep.status}`,
          idempotencyKey: `det_hist:${scan.id}:detector:${detKey}`,
          details: {
            detectorName: detRep.detectorName || detKey,
            detectorVersion: detRep.version || null,
            status: detRep.status,
          },
          detectedAt,
        });
      }
    }
  };

  if (comparison && parentReport) {
    // Re-scan with comparison: map baseline + revised issues into explicit lifecycle statuses
    const origIssues = parentReport.topIssues || [];
    const revIssues = report.topIssues || [];

    const verifyByIssueWhat = (what: string) => {
      const matchedOrig = origIssues.find((o) => o.what === what);
      if (!matchedOrig) {
        return { verifiable: false, reason: 'Baseline issue not found for resolution verification' };
      }
      return policyIntelligenceEngine.canVerifyResolution(
        matchedOrig.domain,
        parentReport,
        report,
        {
          originalScanRecord: parentScan || undefined,
          revisedScanRecord: scan,
          originalFingerprints: parentFingerprints,
          revisedFingerprints: parentFingerprints !== undefined ? fingerprints : undefined,
          policyManifest,
        },
        matchedOrig
      );
    };

    for (const resolvedWhat of comparison.resolvedIssues || []) {
      const matchedOrig = origIssues.find((o) => o.what === resolvedWhat);
      const verification = verifyByIssueWhat(resolvedWhat);
      const resultStatus: DetectionHistoryStatus = verification.verifiable ? 'Resolved' : 'NOT VERIFIED';
      const domain = matchedOrig?.domain || 'video_audio';
      const category = matchedOrig?.category || 'resolved_finding';
      const detectionKey = normalizeDetectionKey(`${domain}_${category}_${resolvedWhat}`);
      const evIds = pickEvidenceIdsForIssue(domain, category, evidence, {
        type: matchedOrig?.type,
        timestampSeconds: matchedOrig?.timestampSeconds,
      });

      events.push({
        scanId: scan.id,
        userId: scan.userId,
        parentScanId: comparison.originalScanId,
        comparisonScanId: comparison.originalScanId,
        fingerprintId: pickFingerprintForDomain(domain, fingerprints),
        evidenceId: evIds[0] || null,
        evidenceIds: evIds,
        detectionType: category,
        detectionKey,
        detectorName: matchedOrig?.type || domain,
        detectorStatus: report.domainReports?.[domain]?.status || null,
        resultStatus,
        processingVersion,
        verificationReason: verification.verifiable
          ? 'Verified absence of prior finding in revised scan'
          : verification.reason || 'Resolution verification unavailable',
        idempotencyKey: `det_hist:${scan.id}:resolved:${makeShortKeyHash(resolvedWhat)}`,
        details: {
          what: resolvedWhat,
          where: matchedOrig?.where || null,
          mediaIdentity: comparison.mediaIdentity || null,
        },
        detectedAt,
      });
    }

    for (const remainingLabel of comparison.remainingIssues || []) {
      const matchedIssue =
        origIssues.find((o) => `${o.where}: ${o.what}` === remainingLabel) ||
        revIssues.find((r) => `${r.where}: ${r.what}` === remainingLabel);
      const domain = matchedIssue?.domain || 'video_audio';
      const category = matchedIssue?.category || 'persisting_finding';
      const evIds = pickEvidenceIdsForIssue(domain, category, evidence, {
        type: matchedIssue?.type,
        timestampSeconds: matchedIssue?.timestampSeconds,
      });
      const detectionKey = normalizeDetectionKey(`${domain}_${category}_${matchedIssue?.what || remainingLabel}`);

      events.push({
        scanId: scan.id,
        userId: scan.userId,
        parentScanId: comparison.originalScanId,
        comparisonScanId: comparison.originalScanId,
        fingerprintId: pickFingerprintForDomain(domain, fingerprints),
        evidenceId: evIds[0] || null,
        evidenceIds: evIds,
        detectionType: category,
        detectionKey,
        detectorName: matchedIssue?.type || domain,
        detectorStatus: report.domainReports?.[domain]?.status || null,
        resultStatus: 'Still Present',
        processingVersion,
        verificationReason: 'Issue persists across baseline and revised scans',
        idempotencyKey: `det_hist:${scan.id}:still_present:${makeShortKeyHash(remainingLabel)}`,
        details: {
          label: remainingLabel,
          severity: matchedIssue?.severity || null,
          domain,
        },
        detectedAt,
      });
    }

    for (const newLabel of comparison.newIssues || []) {
      const matchedIssue = revIssues.find((r) => `${r.where}: ${r.what}` === newLabel);
      const domain = matchedIssue?.domain || 'video_audio';
      const category = matchedIssue?.category || 'new_finding';
      const evIds = pickEvidenceIdsForIssue(domain, category, evidence, {
        type: matchedIssue?.type,
        timestampSeconds: matchedIssue?.timestampSeconds,
      });
      const detectionKey = normalizeDetectionKey(`${domain}_${category}_${matchedIssue?.what || newLabel}`);

      events.push({
        scanId: scan.id,
        userId: scan.userId,
        parentScanId: comparison.originalScanId,
        comparisonScanId: comparison.originalScanId,
        fingerprintId: pickFingerprintForDomain(domain, fingerprints),
        evidenceId: evIds[0] || null,
        evidenceIds: evIds,
        detectionType: category,
        detectionKey,
        detectorName: matchedIssue?.type || domain,
        detectorStatus: report.domainReports?.[domain]?.status || null,
        resultStatus: 'New',
        processingVersion,
        verificationReason: 'Newly detected in revised scan',
        idempotencyKey: `det_hist:${scan.id}:new:${makeShortKeyHash(newLabel)}`,
        details: {
          label: newLabel,
          severity: matchedIssue?.severity || null,
          domain,
        },
        detectedAt,
      });
    }

    for (const unverifiedLabel of comparison.notVerifiedIssues || []) {
      const detectionKey = normalizeDetectionKey(`not_verified_${unverifiedLabel}`);
      events.push({
        scanId: scan.id,
        userId: scan.userId,
        parentScanId: comparison.originalScanId,
        comparisonScanId: comparison.originalScanId,
        fingerprintId: defaultFingerprintId,
        evidenceId: null,
        evidenceIds: [],
        detectionType: 'rescan_verification',
        detectionKey,
        detectorName: null,
        detectorStatus: 'NOT_ASSESSED',
        resultStatus: 'NOT VERIFIED',
        processingVersion,
        verificationReason: unverifiedLabel,
        idempotencyKey: `det_hist:${scan.id}:not_verified:${makeShortKeyHash(unverifiedLabel)}`,
        details: {
          summary: unverifiedLabel,
        },
        detectedAt,
      });
    }

    emitNotVerifiedCoverageEvents();
    for (const ev of events) {
      if (ev.policyVersion === undefined) {
        ev.policyVersion = resolvedPolicyVersion;
      }
      if (ev.policySnapshotChecksum === undefined) {
        ev.policySnapshotChecksum = resolvedPolicyChecksum;
      }
    }
    return events;
  }

  // Baseline scan (or re-scan whose parent report is unavailable)
  for (const issue of report.topIssues || []) {
    const evIds = pickEvidenceIdsForIssue(issue.domain, issue.category, evidence, {
      type: issue.type,
      timestampSeconds: issue.timestampSeconds,
    });
    const detectionKey = normalizeDetectionKey(`${issue.domain}_${issue.category}_${issue.what}`);
    events.push({
      scanId: scan.id,
      userId: scan.userId,
      parentScanId: scan.parentScanId || null,
      comparisonScanId: null,
      fingerprintId: pickFingerprintForDomain(issue.domain, fingerprints),
      evidenceId: evIds[0] || null,
      evidenceIds: evIds,
      detectionType: issue.category,
      detectionKey,
      detectorName: issue.type || issue.domain,
      detectorStatus: report.domainReports?.[issue.domain]?.status || null,
      resultStatus: 'New',
      processingVersion,
      verificationReason: scan.parentScanId
        ? 'Parent scan report unavailable; finding recorded as observed in this scan'
        : 'Initial baseline detection',
      idempotencyKey: `det_hist:${scan.id}:issue:${makeShortKeyHash(`${issue.domain}:${issue.where}:${issue.what}`)}`,
      details: {
        what: issue.what,
        where: issue.where,
        severity: issue.severity,
        domain: issue.domain,
        timestampSeconds: issue.timestampSeconds,
      },
      detectedAt,
    });
  }

  if (scan.parentScanId && !parentReport) {
    events.push({
      scanId: scan.id,
      userId: scan.userId,
      parentScanId: scan.parentScanId,
      comparisonScanId: scan.parentScanId,
      fingerprintId: defaultFingerprintId,
      evidenceId: null,
      evidenceIds: [],
      detectionType: 'rescan_verification',
      detectionKey: 'parent_comparison_unavailable',
      detectorName: 'policyIntelligence',
      detectorStatus: 'NOT_ASSESSED',
      resultStatus: 'NOT VERIFIED',
      processingVersion,
      verificationReason: 'Baseline parent report not available; prior issue resolution cannot be verified',
      idempotencyKey: `det_hist:${scan.id}:parent_missing`,
      details: {
        parentScanId: scan.parentScanId,
      },
      detectedAt,
    });
  }

  emitNotVerifiedCoverageEvents();
  for (const ev of events) {
    if (ev.policyVersion === undefined) {
      ev.policyVersion = resolvedPolicyVersion;
    }
    if (ev.policySnapshotChecksum === undefined) {
      ev.policySnapshotChecksum = resolvedPolicyChecksum;
    }
  }
  return events;
}

export function buildFailedScanDetectionHistoryEvent(
  scan: ScanJob,
  failureReason: string,
  detectorName?: string
): DetectionHistoryInput {
  return {
    scanId: scan.id,
    userId: scan.userId,
    parentScanId: scan.parentScanId || null,
    comparisonScanId: scan.parentScanId || null,
    fingerprintId: null,
    evidenceId: null,
    evidenceIds: [],
    detectionType: 'scan_execution',
    detectionKey: 'scan_pipeline_execution',
    detectorName: detectorName || 'jobOrchestrator',
    detectorStatus: 'ANALYSIS_UNAVAILABLE',
    resultStatus: 'NOT VERIFIED',
    processingVersion: PIPELINE_DETECTION_PROCESSING_VERSION,
    policyVersion: scan.policyVersion ?? null,
    policySnapshotChecksum: scan.policySnapshotChecksum ?? null,
    verificationReason: failureReason || 'Scan processing failed before verification completed',
    idempotencyKey: `det_hist:${scan.id}:scan_failed`,
    details: {
      scanStatus: 'FAILED',
      error: failureReason,
    },
    detectedAt: new Date().toISOString(),
  };
}
