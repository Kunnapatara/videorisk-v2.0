import crypto from 'crypto';
import {
  FingerprintIntegrityStatus,
  FingerprintRecord,
  StoredAudioSignature,
  StoredVisualSignature,
} from '../../types';

export function normalizeNumericForCanonical(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Object.is(value, -0) ? 0 : value;
}

export function stableSerialize(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : stableSerialize(item))).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableSerialize(obj[k])}`)
    .join(',')}}`;
}

export function computeSha256Hex(value: unknown): string {
  const serialized = typeof value === 'string' ? value : stableSerialize(value);
  return crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
}

export const SUPPORTED_FINGERPRINT_ALGO_VERSIONS: Record<
  FingerprintRecord['fingerprintType'],
  { algorithms: Set<string>; versions: Set<string> }
> = {
  media_sha256: {
    algorithms: new Set(['sha256_container_digest']),
    versions: new Set(['1.0.0']),
  },
  visual_dhash_sequence: {
    algorithms: new Set(['perceptual_hash_comparator', 'perceptual_hash_dhash_ncc']),
    versions: new Set(['1.0.0']),
  },
  audio_spectral_sequence: {
    algorithms: new Set(['subband_spectral_audio_fingerprint']),
    versions: new Set(['1.0.0', '1.1.0']),
  },
};

const CANONICAL_VISUAL_SIG_KEYS = new Set([
  'timestamp',
  'hGrad',
  'vGrad',
  'meanY',
  'stdDevY',
  'meanR',
  'meanG',
  'meanB',
]);

const CANONICAL_AUDIO_SIG_KEYS = new Set([
  'sec',
  'duration',
  'rms',
  'zcr',
  'spectralProfile',
]);

function isCanonicalVisualPayloadItem(item: unknown): item is StoredVisualSignature {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const obj = item as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!CANONICAL_VISUAL_SIG_KEYS.has(key)) return false;
  }
  return (
    typeof obj.timestamp === 'number' &&
    Number.isFinite(obj.timestamp) &&
    obj.timestamp >= 0 &&
    typeof obj.hGrad === 'string' &&
    /^[a-f0-9]{4,}$/i.test(obj.hGrad) &&
    typeof obj.vGrad === 'string' &&
    /^[a-f0-9]{4,}$/i.test(obj.vGrad) &&
    typeof obj.meanY === 'number' &&
    Number.isFinite(obj.meanY) &&
    typeof obj.stdDevY === 'number' &&
    Number.isFinite(obj.stdDevY) &&
    obj.stdDevY >= 0 &&
    typeof obj.meanR === 'number' &&
    Number.isFinite(obj.meanR) &&
    typeof obj.meanG === 'number' &&
    Number.isFinite(obj.meanG) &&
    typeof obj.meanB === 'number' &&
    Number.isFinite(obj.meanB)
  );
}

function isCanonicalAudioPayloadItem(item: unknown): item is StoredAudioSignature {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const obj = item as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!CANONICAL_AUDIO_SIG_KEYS.has(key)) return false;
  }
  return (
    typeof obj.sec === 'number' &&
    Number.isFinite(obj.sec) &&
    obj.sec >= 0 &&
    typeof obj.duration === 'number' &&
    Number.isFinite(obj.duration) &&
    obj.duration >= 0 &&
    typeof obj.rms === 'number' &&
    Number.isFinite(obj.rms) &&
    obj.rms >= 0 &&
    typeof obj.zcr === 'number' &&
    Number.isFinite(obj.zcr) &&
    obj.zcr >= 0 &&
    Array.isArray(obj.spectralProfile) &&
    obj.spectralProfile.length === 16 &&
    obj.spectralProfile.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
  );
}

export interface FingerprintIntegrityEvaluation {
  verified: boolean;
  status: FingerprintIntegrityStatus;
  reason?: string;
}

export function computeCanonicalFingerprintHash(
  record: Pick<FingerprintRecord, 'fingerprintType' | 'algorithm' | 'algorithmVersion' | 'payload'>
): string | null {
  if (record.fingerprintType === 'media_sha256') {
    if (!record.payload || typeof record.payload !== 'object' || Array.isArray(record.payload)) {
      return null;
    }
    const sha = (record.payload as Record<string, unknown>).sha256;
    if (typeof sha !== 'string' || !/^[a-f0-9]{64}$/i.test(sha.trim())) {
      return null;
    }
    return sha.trim().toLowerCase();
  }

  if (record.fingerprintType === 'audio_spectral_sequence') {
    if (!Array.isArray(record.payload) || record.payload.length === 0) return null;
    return computeSha256Hex({
      type: 'audio_spectral_sequence',
      algorithm: record.algorithm,
      algorithmVersion: record.algorithmVersion,
      signatures: record.payload,
    });
  }

  if (record.fingerprintType === 'visual_dhash_sequence') {
    if (!Array.isArray(record.payload) || record.payload.length === 0) return null;
    return computeSha256Hex({
      type: 'visual_dhash_sequence',
      algorithm: record.algorithm,
      algorithmVersion: record.algorithmVersion,
      signatures: record.payload,
    });
  }

  return null;
}

export function verifyFingerprintPayloadIntegrity(
  record: Partial<FingerprintRecord> | null | undefined
): FingerprintIntegrityEvaluation {
  if (!record) {
    return {
      verified: false,
      status: 'INVALID_PAYLOAD',
      reason: 'Fingerprint record is missing.',
    };
  }

  const storedHash =
    typeof record.fingerprintHash === 'string' ? record.fingerprintHash.trim().toLowerCase() : '';
  if (!storedHash) {
    return {
      verified: false,
      status: 'UNVERIFIED_MISSING_HASH',
      reason: `Fingerprint ${record.fingerprintType || 'unknown'} is missing fingerprintHash.`,
    };
  }

  if (!record.fingerprintType) {
    return {
      verified: false,
      status: 'UNSUPPORTED_VERSION',
      reason: 'Fingerprint type is missing.',
    };
  }
  const fpType = record.fingerprintType;
  const typeSpec = SUPPORTED_FINGERPRINT_ALGO_VERSIONS[fpType];
  const algorithm = typeof record.algorithm === 'string' ? record.algorithm.trim() : '';
  const algorithmVersion =
    typeof record.algorithmVersion === 'string' ? record.algorithmVersion.trim() : '';

  if (
    !typeSpec ||
    !algorithm ||
    !algorithmVersion ||
    !typeSpec.algorithms.has(algorithm) ||
    !typeSpec.versions.has(algorithmVersion)
  ) {
    return {
      verified: false,
      status: 'UNSUPPORTED_VERSION',
      reason: `Unsupported fingerprint type/algorithm/version (${fpType} / ${algorithm || 'missing'} v${algorithmVersion || 'missing'}).`,
    };
  }

  const payload = record.payload;
  if (fpType === 'media_sha256') {
    if (
      !payload ||
      typeof payload !== 'object' ||
      Array.isArray(payload) ||
      Object.keys(payload).length !== 1 ||
      typeof (payload as Record<string, unknown>).sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(((payload as Record<string, unknown>).sha256 as string).trim())
    ) {
      return {
        verified: false,
        status: 'INVALID_PAYLOAD',
        reason: 'Fingerprint media_sha256 payload is missing, null, or malformed.',
      };
    }
    if (typeof record.signatureCount === 'number' && record.signatureCount !== 1) {
      return {
        verified: false,
        status: 'INVALID_PAYLOAD',
        reason: `Fingerprint media_sha256 signatureCount (${record.signatureCount}) does not match expected count 1.`,
      };
    }
  } else if (fpType === 'visual_dhash_sequence') {
    if (!Array.isArray(payload) || payload.length === 0 || !payload.every(isCanonicalVisualPayloadItem)) {
      return {
        verified: false,
        status: 'INVALID_PAYLOAD',
        reason: 'Fingerprint visual_dhash_sequence payload is missing, empty, or fails canonical schema validation.',
      };
    }
    if (typeof record.signatureCount === 'number' && record.signatureCount !== payload.length) {
      return {
        verified: false,
        status: 'INVALID_PAYLOAD',
        reason: `Fingerprint visual_dhash_sequence signatureCount (${record.signatureCount}) does not match payload length (${payload.length}).`,
      };
    }
  } else if (fpType === 'audio_spectral_sequence') {
    if (!Array.isArray(payload) || payload.length === 0 || !payload.every(isCanonicalAudioPayloadItem)) {
      return {
        verified: false,
        status: 'INVALID_PAYLOAD',
        reason: 'Fingerprint audio_spectral_sequence payload is missing, empty, or fails canonical schema validation.',
      };
    }
    if (typeof record.signatureCount === 'number' && record.signatureCount !== payload.length) {
      return {
        verified: false,
        status: 'INVALID_PAYLOAD',
        reason: `Fingerprint audio_spectral_sequence signatureCount (${record.signatureCount}) does not match payload length (${payload.length}).`,
      };
    }
  }

  if (!/^[a-f0-9]{64}$/.test(storedHash)) {
    return {
      verified: false,
      status: 'HASH_MISMATCH',
      reason: `Stored fingerprintHash for ${fpType} is malformed (expected 64-character hex SHA-256).`,
    };
  }

  const computedHash = computeCanonicalFingerprintHash({
    fingerprintType: fpType,
    algorithm,
    algorithmVersion,
    payload,
  });

  if (!computedHash || computedHash !== storedHash) {
    return {
      verified: false,
      status: 'HASH_MISMATCH',
      reason: `Fingerprint payload checksum mismatch against stored fingerprintHash for ${record.fingerprintType}.`,
    };
  }

  return {
    verified: true,
    status: 'VERIFIED',
  };
}
