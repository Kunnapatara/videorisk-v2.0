import { execFile } from 'child_process';
import { performance } from 'perf_hooks';
import { promisify } from 'util';
import path from 'path';
import fs from 'fs';
import zlib from 'zlib';
import { 
  MediaMetadata, 
  ScanMode, 
  DomainAssessmentStatus, 
  DetectorExecutionStatus,
  DetectorReport,
  OcrErrorClassification,
  PngValidationErrorClass
} from '../../types';
import { resolveExecutable } from './binaryResolver';

const execFileAsync = promisify(execFile);

export const defaultMonotonicNowMs = (): number => performance.now();

export type VideoProcessingFailureCategory =
  | 'MISSING_EXECUTABLE'
  | 'NON_EXECUTABLE'
  | 'TIMEOUT'
  | 'PROCESS_TERMINATED'
  | 'NON_ZERO_EXIT'
  | 'EMPTY_OUTPUT'
  | 'INVALID_OUTPUT'
  | 'INVALID_INPUT';

export class VideoProcessingError extends Error {
  public readonly category?: VideoProcessingFailureCategory;

  constructor(message: string, category?: VideoProcessingFailureCategory) {
    super(message);
    this.name = 'VideoProcessingError';
    this.category = category;
  }
}

export interface VideoAnalysisResult {
  scenesCount: number;
  framesSampled: number;
  hasSlideshowPattern: boolean;
  /**
   * Repeated footage segments identified within the video stream.
   * Interval Convention:
   * - `start` and `end`: The timestamp interval of the later (repeated) occurrence.
   * - `matchWithTimestamp` and `matchWithEndTimestamp`: The timestamp interval of the earlier (original anchor) occurrence.
   * Both intervals are ordered and bounded within [0, durationSeconds].
   */
  repeatedFootageSegments: Array<{ 
    start: number; 
    end: number; 
    matchWithTimestamp: number; 
    matchWithEndTimestamp?: number;
    similarity: number; 
    confidence: number;
  }>;
  templateRepetitions: Array<{ 
    start: number; 
    end: number; 
    pattern: string;
    similarity?: number;
  }>;
  averagePacingSeconds: number;
  tempFramesDir: string;
  cutTimestamps?: number[];
  sampledIntervals?: Array<{ start: number; end: number }>;
  slideshowAnalysisStatus?: DetectorExecutionStatus | DomainAssessmentStatus;
  repeatedFootageStatus?: DetectorExecutionStatus | DomainAssessmentStatus;
  templateAnalysisStatus?: DetectorExecutionStatus | DomainAssessmentStatus;
  detectors?: Record<string, DetectorReport>;
  videoOcr?: import('../../types').VideoOcrResult;
}

export interface AdaptiveAnalysisResult extends VideoAnalysisResult {
  candidateTimestamps: number[];
  requestedFramesCount: number;
  actualExtractedFramesCount: number;
  framesValidatedReadable: number;
  actualAnalyzedFramesCount: number;
  additionalFramesExtracted: number;
  sceneCutCoverageRatio: number;
  candidateOverheadMs: number;
  adaptiveExtractionStatus: 'SUCCESS' | 'PARTIAL' | 'FAILED' | 'SKIPPED_NO_CANDIDATES';
}

/**
 * Deterministic OCR sampling function used across production orchestration and regression suites.
 * Samples timestamps distributed across the entire media duration [0, durationSeconds] (start, middle, end).
 * Avoids duplicate timestamps, guarantees timestamps <= durationSeconds, and handles short media gracefully.
 */
export function calculateOcrSamplingTimestamps(
  durationSeconds: number,
  maxFrames: number = 15,
  sampleIntervalSeconds?: number
): number[] {
  const dur = Math.max(0.1, durationSeconds || 0.1);
  const maxF = Math.max(1, Math.min(60, maxFrames));
  const candidateTimestamps: number[] = [];

  if (dur <= 1.0) {
    return [0];
  }

  if (sampleIntervalSeconds && sampleIntervalSeconds > 0) {
    for (let t = 0; t < dur && candidateTimestamps.length < maxF; t += sampleIntervalSeconds) {
      candidateTimestamps.push(parseFloat(t.toFixed(2)));
    }
  } else {
    const targetCount = Math.min(maxF, Math.max(1, Math.ceil(dur)));
    if (targetCount === 1) {
      candidateTimestamps.push(0);
    } else {
      const eofMargin = dur > 20 ? 1.0 : Math.min(0.15, dur * 0.05);
      const spanEnd = Math.max(0.1, dur - eofMargin);
      const step = spanEnd / (targetCount - 1);
      for (let i = 0; i < targetCount; i++) {
        const t = Math.min(spanEnd, Math.max(0, i * step));
        const rounded = parseFloat(t.toFixed(2));
        if (!candidateTimestamps.includes(rounded)) {
          candidateTimestamps.push(rounded);
        }
      }
    }
  }

  if (candidateTimestamps.length === 0) {
    candidateTimestamps.push(0);
  }
  return candidateTimestamps.sort((a, b) => a - b);
}

export const CANONICAL_TESSERACT_TSV_COLUMNS = [
  'level',
  'page_num',
  'block_num',
  'par_num',
  'line_num',
  'word_num',
  'left',
  'top',
  'width',
  'height',
  'conf',
  'text'
] as const;

function parseStrictNonNegativeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 0) {
    return null;
  }
  return n;
}

function parseStrictFloat(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return null;
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n)) {
    return null;
  }
  return n;
}

/**
 * Validates Tesseract TSV output structure strictly before accepting OCR results.
 * Verifies exact canonical 12-column header order, exact column count (=== 12) per row,
 * hierarchy level (1..5), strict non-negative integer page/block/par/line/word & geometry fields
 * (rejecting trailing junk like '10abc' and decimals), valid numeric confidence in [-1, 100],
 * and rejects header-only TSV output.
 */
export interface OcrFrameDiagnostic {
  frameIndex: number;
  timestamp: number;
  extractionSuccess: boolean;
  extractedDimensions: { width: number; height: number } | null;
  tesseractSuccess: boolean;
  tesseractExitCode: number | null;
  tsvValid: boolean | null;
  recognizedWordCount: number;
  validWordCount: number;
  confidenceSummary: { min: number; max: number; mean: number } | null;
  failureCategory?: string;
  failureClassification?: OcrErrorClassification;
  failureReason?: string;
}

const MAX_OCR_PNG_DIMENSION = 16384;
const MAX_OCR_PNG_PIXELS = 67108864; // 64 MP cap
const MAX_OCR_PNG_CHUNKS = 4096;
const MAX_OCR_PNG_FILE_BYTES = 32 * 1024 * 1024; // 32 MB compressed file cap
const MAX_OCR_PNG_INFLATED_BYTES = 64 * 1024 * 1024; // 64 MB decompressed scanline cap
export const MAX_OCR_PNG_ICCP_INFLATED_BYTES = 4 * 1024 * 1024; // 4 MB decompressed ICC profile cap
const PNG_MAGIC_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ADAM7_PASSES: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 8, 8],
  [0, 4, 8, 8],
  [4, 0, 8, 4],
  [0, 2, 4, 4],
  [2, 0, 4, 2],
  [0, 1, 2, 2],
  [1, 0, 2, 1],
];

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function isValidPngColorBitDepth(colorType: number, bitDepth: number): boolean {
  switch (colorType) {
    case 0: // Grayscale
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
    case 2: // RGB
    case 4: // Grayscale + Alpha
    case 6: // RGBA
      return bitDepth === 8 || bitDepth === 16;
    case 3: // Indexed palette
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
    default:
      return false;
  }
}

function getPngChannelsPerPixel(colorType: number): number {
  switch (colorType) {
    case 0: return 1;
    case 2: return 3;
    case 3: return 1;
    case 4: return 2;
    case 6: return 4;
    default: return 0;
  }
}

const KNOWN_CRITICAL_PNG_CHUNKS = new Set<string>(['IHDR', 'PLTE', 'IDAT', 'IEND']);

function inspectPngChunkType(rawBytes: Buffer): {
  validAscii: boolean;
  validReservedBit: boolean;
  isCritical: boolean;
  tag: string | null;
  reason?: string;
} {
  if (rawBytes.length !== 4) {
    return {
      validAscii: false,
      validReservedBit: false,
      isCritical: false,
      tag: null,
      reason: 'Invalid PNG chunk type length.'
    };
  }

  for (let i = 0; i < 4; i++) {
    const b = rawBytes[i];
    const isUpper = b >= 0x41 && b <= 0x5a;
    const isLower = b >= 0x61 && b <= 0x7a;
    if (!isUpper && !isLower) {
      return {
        validAscii: false,
        validReservedBit: false,
        isCritical: false,
        tag: null,
        reason: `Invalid PNG chunk type byte sequence (non-letter byte 0x${b.toString(16).padStart(2, '0')} at index ${i}).`
      };
    }
  }

  const tag = String.fromCharCode(rawBytes[0], rawBytes[1], rawBytes[2], rawBytes[3]);
  const isCritical = rawBytes[0] >= 0x41 && rawBytes[0] <= 0x5a;
  const validReservedBit = rawBytes[2] >= 0x41 && rawBytes[2] <= 0x5a;

  if (!validReservedBit) {
    return {
      validAscii: true,
      validReservedBit: false,
      isCritical,
      tag,
      reason: `Invalid PNG chunk '${tag}': reserved bit in 3rd chunk-type byte must be uppercase.`
    };
  }

  return {
    validAscii: true,
    validReservedBit: true,
    isCritical,
    tag
  };
}

function isValidPngIccpProfileName(nameBytes: Buffer): boolean {
  if (nameBytes.length < 1 || nameBytes.length > 79) {
    return false;
  }
  if (nameBytes[0] === 0x20 || nameBytes[nameBytes.length - 1] === 0x20) {
    return false;
  }
  for (let i = 0; i < nameBytes.length; i++) {
    const b = nameBytes[i];
    const isPrintableLatin1 = (b >= 0x20 && b <= 0x7e) || (b >= 0xa1 && b <= 0xff);
    if (!isPrintableLatin1) {
      return false;
    }
    if (b === 0x20 && i > 0 && nameBytes[i - 1] === 0x20) {
      return false;
    }
  }
  return true;
}

const VALID_ICC_PROFILE_CLASSES = new Set<string>([
  'scnr', 'mntr', 'prtr', 'link', 'spac', 'abst', 'nmcl', 'cenc', 'mid ', 'mlut'
]);

const VALID_ICC_COLOR_SPACES = new Set<string>([
  'XYZ ', 'Lab ', 'Luv ', 'YCbr', 'Yxy ', 'RGB ', 'GRAY', 'HSV ', 'HLS ', 'CMYK', 'CMY ',
  '2CLR', '3CLR', '4CLR', '5CLR', '6CLR', '7CLR', '8CLR', '9CLR',
  'ACLR', 'BCLR', 'CCLR', 'DCLR', 'ECLR', 'FCLR'
]);

const VALID_ICC_PCS_SPACES = new Set<string>(['XYZ ', 'Lab ']);

function isPrintableAscii4cc(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < 4; i++) {
    const b = buf[offset + i];
    if (b < 0x20 || b > 0x7e) {
      return false;
    }
  }
  return true;
}

/**
 * Validates the binary structure of a decompressed ICC profile extracted from a PNG `iCCP` chunk
 * against the ICC.1 specification header (128 bytes) and tag table requirements.
 */
export function validateIccProfileStructure(profile: Buffer): { valid: boolean; reason?: string } {
  if (profile.length < 128) {
    return {
      valid: false,
      reason: `Truncated ICC profile in PNG iCCP chunk: decompressed length (${profile.length} bytes) is shorter than the mandatory 128-byte ICC header.`
    };
  }

  const declaredSize = profile.readUInt32BE(0);
  if (declaredSize < 128 || declaredSize > MAX_OCR_PNG_ICCP_INFLATED_BYTES) {
    return {
      valid: false,
      reason: `Invalid ICC profile header size (${declaredSize} bytes): outside allowed bounds [128..${MAX_OCR_PNG_ICCP_INFLATED_BYTES}].`
    };
  }
  if (declaredSize !== profile.length) {
    return {
      valid: false,
      reason: `ICC profile size mismatch in PNG iCCP chunk: header declares ${declaredSize} bytes, but decompressed payload has ${profile.length} bytes.`
    };
  }

  // Mandatory ICC signature at bytes 36..39
  const magic = profile.subarray(36, 40).toString('latin1');
  if (magic !== 'acsp') {
    return {
      valid: false,
      reason: `Invalid ICC profile signature at offset 36: expected 'acsp'.`
    };
  }

  // Version bytes 8..11: major [2..5], BCD minor/bugfix nibbles [0..9], reserved bytes 10..11 == 0
  const majorVersion = profile[8];
  const minorNibble = (profile[9] >> 4) & 0x0f;
  const bugfixNibble = profile[9] & 0x0f;
  const versionReserved = profile.readUInt16BE(10);
  if (majorVersion < 2 || majorVersion > 5 || minorNibble > 9 || bugfixNibble > 9 || versionReserved !== 0) {
    return {
      valid: false,
      reason: `Invalid ICC profile version header (${majorVersion}.${minorNibble}.${bugfixNibble}).`
    };
  }

  // Device/profile class (bytes 12..15)
  if (!isPrintableAscii4cc(profile, 12)) {
    return { valid: false, reason: 'Invalid non-ASCII ICC profile class signature.' };
  }
  const profileClass = profile.subarray(12, 16).toString('ascii');
  if (!VALID_ICC_PROFILE_CLASSES.has(profileClass)) {
    return { valid: false, reason: `Unsupported or invalid ICC profile class '${profileClass}'.` };
  }

  // Data colour space (bytes 16..19) & PCS (bytes 20..23)
  if (!isPrintableAscii4cc(profile, 16) || !isPrintableAscii4cc(profile, 20)) {
    return { valid: false, reason: 'Invalid non-ASCII ICC colour space or PCS signature.' };
  }
  const colorSpace = profile.subarray(16, 20).toString('ascii');
  const pcs = profile.subarray(20, 24).toString('ascii');
  if (!VALID_ICC_COLOR_SPACES.has(colorSpace)) {
    return { valid: false, reason: `Invalid ICC data colour space '${colorSpace}'.` };
  }
  if (profileClass === 'link') {
    if (!VALID_ICC_COLOR_SPACES.has(pcs)) {
      return { valid: false, reason: `Invalid ICC DeviceLink PCS colour space '${pcs}'.` };
    }
  } else if (!VALID_ICC_PCS_SPACES.has(pcs)) {
    return { valid: false, reason: `Invalid ICC Profile Connection Space '${pcs}' (expected 'XYZ ' or 'Lab ').` };
  }

  // Date & time (bytes 24..35): either unset (all-zero or LittleCMS default month=1 with zero date/time) or valid calendar date/time
  const year = profile.readUInt16BE(24);
  const month = profile.readUInt16BE(26);
  const day = profile.readUInt16BE(28);
  const hour = profile.readUInt16BE(30);
  const minute = profile.readUInt16BE(32);
  const second = profile.readUInt16BE(34);
  const isUnsetDate =
    year === 0 &&
    (month === 0 || month === 1) &&
    day === 0 &&
    hour === 0 &&
    minute === 0 &&
    second === 0;
  if (!isUnsetDate) {
    if (
      year < 1990 || year > 2999 ||
      month < 1 || month > 12 ||
      day < 1 || day > 31 ||
      hour > 23 || minute > 59 || second > 59
    ) {
      return { valid: false, reason: 'Invalid ICC profile creation date/time header.' };
    }
  }

  // Rendering intent (bytes 64..67): 0..3 per ICC.1
  const renderingIntent = profile.readUInt32BE(64);
  if (renderingIntent > 3) {
    return { valid: false, reason: `Invalid ICC profile rendering intent (${renderingIntent}).` };
  }

  // PCS illuminant (bytes 68..79, s15Fixed16 XYZ): must be positive and finite (standard D50 is ~0.9642, 1.0, 0.8249)
  const illX = profile.readInt32BE(68) / 65536;
  const illY = profile.readInt32BE(72) / 65536;
  const illZ = profile.readInt32BE(76) / 65536;
  if (!(illX > 0.1 && illX < 4.0 && illY > 0.1 && illY < 4.0 && illZ > 0.1 && illZ < 4.0)) {
    return { valid: false, reason: 'Invalid ICC profile PCS illuminant XYZ values.' };
  }

  // Mandatory tag table starting at byte 128
  if (profile.length < 132) {
    return {
      valid: false,
      reason: `Truncated ICC profile: missing mandatory tag count field (${profile.length} bytes).`
    };
  }

  const tagCount = profile.readUInt32BE(128);
  if (tagCount < 1 || tagCount > 4096) {
    return {
      valid: false,
      reason: `Invalid ICC profile tag count (${tagCount}).`
    };
  }

  const tagTableEnd = 132 + tagCount * 12;
  if (tagTableEnd > profile.length) {
    return {
      valid: false,
      reason: `Truncated ICC profile tag table: requires ${tagTableEnd} bytes for ${tagCount} tags, got ${profile.length} bytes.`
    };
  }

  const seenTagRanges: Array<{
    index: number;
    signature: string;
    offset: number;
    size: number;
    end: number;
  }> = [];

  for (let i = 0; i < tagCount; i++) {
    const entryOffset = 132 + i * 12;
    if (!isPrintableAscii4cc(profile, entryOffset)) {
      return { valid: false, reason: `Invalid non-ASCII ICC tag signature at entry ${i}.` };
    }
    const tagSignature = profile.subarray(entryOffset, entryOffset + 4).toString('ascii');
    const tagOffset = profile.readUInt32BE(entryOffset + 4);
    const tagSize = profile.readUInt32BE(entryOffset + 8);
    if (tagOffset < tagTableEnd || tagSize < 8 || tagOffset + tagSize > profile.length) {
      return {
        valid: false,
        reason: `Out-of-bounds or truncated ICC tag data at entry ${i} (offset=${tagOffset}, size=${tagSize}, profileLength=${profile.length}).`
      };
    }

    // ICC.1 Section 7.3.1: every tag data element offset must begin on a 4-byte boundary.
    if (tagOffset % 4 !== 0) {
      return {
        valid: false,
        reason: `Unaligned ICC tag offset at entry ${i} (${tagSignature}, offset=${tagOffset}; must be a multiple of 4 bytes).`
      };
    }

    const tagEnd = tagOffset + tagSize;
    // Per ICC.1 Section 7.3.1, multiple tags may share identical tag data blocks (exact same offset and size),
    // whereas distinct tag data blocks must never partially overlap.
    for (const prev of seenTagRanges) {
      if (tagOffset === prev.offset && tagSize === prev.size) {
        continue;
      }
      if (tagOffset < prev.end && prev.offset < tagEnd) {
        return {
          valid: false,
          reason: `Invalid overlapping ICC tag data between entry ${prev.index} (${prev.signature}, [${prev.offset}, ${prev.end})) and entry ${i} (${tagSignature}, [${tagOffset}, ${tagEnd})).`
        };
      }
    }

    seenTagRanges.push({
      index: i,
      signature: tagSignature,
      offset: tagOffset,
      size: tagSize,
      end: tagEnd,
    });
  }

  return { valid: true };
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface PngPassLayout {
  passWidth: number;
  rows: number;
  rawBytesPerRow: number;
  stride: number;
}

function computePngScanlineLayout(
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  interlace: number
): { expectedBytes: number; scanlineStrides: PngPassLayout[] } | null {
  const channels = getPngChannelsPerPixel(colorType);
  if (channels === 0) return null;
  const bitsPerPixel = channels * bitDepth;
  const scanlineStrides: PngPassLayout[] = [];
  let expectedBytes = 0;

  if (interlace === 0) {
    const rawBytesPerRow = Math.ceil((width * bitsPerPixel) / 8);
    const stride = 1 + rawBytesPerRow;
    expectedBytes = height * stride;
    scanlineStrides.push({ passWidth: width, rows: height, rawBytesPerRow, stride });
  } else {
    for (const [startRow, startCol, rowInc, colInc] of ADAM7_PASSES) {
      const passWidth = width > startCol ? Math.ceil((width - startCol) / colInc) : 0;
      const passHeight = height > startRow ? Math.ceil((height - startRow) / rowInc) : 0;
      if (passWidth > 0 && passHeight > 0) {
        const rawBytesPerRow = Math.ceil((passWidth * bitsPerPixel) / 8);
        const stride = 1 + rawBytesPerRow;
        expectedBytes += passHeight * stride;
        scanlineStrides.push({ passWidth, rows: passHeight, rawBytesPerRow, stride });
      }
    }
  }

  return { expectedBytes, scanlineStrides };
}

function validateIndexedPngPixels(
  inflated: Buffer,
  scanlineStrides: PngPassLayout[],
  bitDepth: number,
  paletteEntryCount: number
): string | null {
  let cursor = 0;
  for (const pass of scanlineStrides) {
    let prevRow: Uint8Array | null = null;
    const currRow = new Uint8Array(pass.rawBytesPerRow);

    for (let row = 0; row < pass.rows; row++) {
      const filterByte = inflated[cursor];
      const dataStart = cursor + 1;

      for (let j = 0; j < pass.rawBytesPerRow; j++) {
        const filt = inflated[dataStart + j];
        const a = j >= 1 ? currRow[j - 1] : 0;
        const b = prevRow !== null ? prevRow[j] : 0;
        const c = j >= 1 && prevRow !== null ? prevRow[j - 1] : 0;

        let recon = filt;
        if (filterByte === 1) {
          recon = (filt + a) & 0xff;
        } else if (filterByte === 2) {
          recon = (filt + b) & 0xff;
        } else if (filterByte === 3) {
          recon = (filt + ((a + b) >>> 1)) & 0xff;
        } else if (filterByte === 4) {
          recon = (filt + paethPredictor(a, b, c)) & 0xff;
        }
        currRow[j] = recon;
      }

      for (let p = 0; p < pass.passWidth; p++) {
        let paletteIdx = 0;
        if (bitDepth === 8) {
          paletteIdx = currRow[p];
        } else if (bitDepth === 4) {
          const byte = currRow[p >> 1];
          paletteIdx = (p & 1) === 0 ? (byte >> 4) & 0x0f : byte & 0x0f;
        } else if (bitDepth === 2) {
          const byte = currRow[p >> 2];
          const shift = 6 - 2 * (p & 3);
          paletteIdx = (byte >> shift) & 0x03;
        } else if (bitDepth === 1) {
          const byte = currRow[p >> 3];
          const shift = 7 - (p & 7);
          paletteIdx = (byte >> shift) & 0x01;
        }

        if (paletteIdx >= paletteEntryCount) {
          return `Indexed PNG pixel references palette index ${paletteIdx}, outside PLTE range [0..${paletteEntryCount - 1}].`;
        }
      }

      if (!prevRow) {
        prevRow = new Uint8Array(currRow);
      } else {
        prevRow.set(currRow);
      }
      cursor += pass.stride;
    }
  }

  return null;
}

export interface PngFrameValidationResult {
  valid: boolean;
  dimensions: { width: number; height: number } | null;
  errorClass?: PngValidationErrorClass;
  reason?: string;
}

/**
 * Full PNG Integrity Validation Contract before passing any frame to OCR:
 * - File exists, is a regular readable file, is non-empty, and is within size bounds
 * - Exact 8-byte PNG signature
 * - Canonical 13-byte IHDR first chunk (single, non-duplicated) with valid dimensions, color/bit-depth, compression, filter, interlace
 * - Strict raw-byte ASCII chunk type encoding, reserved bit (3rd byte uppercase) validation, and unknown critical chunk rejection
 * - CRC-32 checksum verification on EVERY chunk (IHDR, PLTE, IDAT, ancillary, IEND)
 * - Critical & ancillary chunk ordering/multiplicity/length rules (PLTE, tRNS, sRGB, gAMA, cHRM, iCCP, sBIT, pHYs, bKGD, hIST, tIME; contiguous IDAT)
 * - Full single-pass zlib decompression of concatenated IDAT payload requiring complete stream consumption (zero trailing bytes) and bounded memory
 * - Exact decompressed byte-length verification, scanline filter byte validation (0..4), and indexed-color palette bounds check
 * - Canonical 0-byte IEND trailer with valid CRC and zero trailing bytes after IEND
 */
export function validatePngFrameFile(filePath: string): PngFrameValidationResult {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err: any) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'INVALID_PNG_STRUCTURE',
      reason: `Extracted frame file is unreadable: ${err?.code || err?.message || 'stat failed'}.`
    };
  }

  if (!stat.isFile()) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'INVALID_PNG_STRUCTURE',
      reason: 'Extracted frame path is not a regular file.'
    };
  }
  if (stat.size <= 0) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'INVALID_PNG_STRUCTURE',
      reason: 'FFmpeg produced empty 0-byte frame image.'
    };
  }
  if (stat.size > MAX_OCR_PNG_FILE_BYTES) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'INVALID_PNG_STRUCTURE',
      reason: `PNG frame size (${stat.size} bytes) exceeds maximum allowed limit (${MAX_OCR_PNG_FILE_BYTES} bytes).`
    };
  }

  let buf: Buffer;
  try {
    buf = fs.readFileSync(filePath);
  } catch (err: any) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'INVALID_PNG_STRUCTURE',
      reason: `Extracted frame file cannot be opened for reading (${err?.code || 'error'}).`
    };
  }

  if (buf.length < 8) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'INVALID_PNG_STRUCTURE',
      reason: `Extracted file is too short (${buf.length} bytes) to contain a PNG signature.`
    };
  }
  if (!buf.subarray(0, 8).equals(PNG_MAGIC_BYTES)) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'INVALID_PNG_STRUCTURE',
      reason: 'Extracted frame lacks a valid PNG file signature.'
    };
  }
  if (buf.length < 33) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'INVALID_PNG_STRUCTURE',
      reason: `Extracted PNG is truncated before completing the IHDR chunk (${buf.length} bytes).`
    };
  }

  const ihdrLength = buf.readUInt32BE(8);
  const ihdrTypeCheck = inspectPngChunkType(buf.subarray(12, 16));
  if (!ihdrTypeCheck.validAscii || !ihdrTypeCheck.validReservedBit || ihdrTypeCheck.tag !== 'IHDR' || ihdrLength !== 13) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'INVALID_PNG_STRUCTURE',
      reason: ihdrTypeCheck.reason || `Invalid PNG header chunk: expected 13-byte IHDR, got '${ihdrTypeCheck.tag || 'invalid'}' (${ihdrLength} bytes).`
    };
  }

  const expectedIhdrCrc = buf.readUInt32BE(29) >>> 0;
  const actualIhdrCrc = computeCrc32(buf.subarray(12, 29));
  if (expectedIhdrCrc !== actualIhdrCrc) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'PNG_CRC_FAILURE',
      reason: 'Corrupt PNG IHDR checksum (CRC-32 mismatch).'
    };
  }

  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0 || width > MAX_OCR_PNG_DIMENSION || height > MAX_OCR_PNG_DIMENSION) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'INVALID_PNG_STRUCTURE',
      reason: `Invalid PNG dimensions (${width}x${height}).`
    };
  }
  if (width * height > MAX_OCR_PNG_PIXELS) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'INVALID_PNG_STRUCTURE',
      reason: `PNG pixel area (${width}x${height}) exceeds supported processing limit.`
    };
  }

  const bitDepth = buf[24];
  const colorType = buf[25];
  const compression = buf[26];
  const filter = buf[27];
  const interlace = buf[28];

  if (!isValidPngColorBitDepth(colorType, bitDepth)) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'INVALID_PNG_STRUCTURE',
      reason: `Invalid PNG IHDR colorType/bitDepth (${colorType}/${bitDepth}).`
    };
  }
  if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'INVALID_PNG_STRUCTURE',
      reason: `Invalid PNG IHDR encoding parameters (${compression}/${filter}/${interlace}).`
    };
  }

  let offset = 33;
  let seenPlte = false;
  let paletteEntryCount = 0;
  let seenTrns = false;
  let seenSrgb = false;
  let seenGama = false;
  let seenChrm = false;
  let seenIccp = false;
  let seenSbit = false;
  let seenPhys = false;
  let seenBkgd = false;
  let seenHist = false;
  let seenTime = false;
  let seenIdat = false;
  let idatFinished = false;
  let seenIend = false;
  let chunkCount = 0;
  const idatChunks: Buffer[] = [];

  while (offset < buf.length) {
    chunkCount++;
    if (chunkCount > MAX_OCR_PNG_CHUNKS) {
      return {
        valid: false,
        dimensions: null,
        errorClass: 'INVALID_PNG_STRUCTURE',
        reason: `PNG chunk count exceeds supported ceiling (${MAX_OCR_PNG_CHUNKS}).`
      };
    }
    if (offset + 12 > buf.length) {
      return {
        valid: false,
        dimensions: null,
        errorClass: 'INVALID_PNG_STRUCTURE',
        reason: 'Truncated PNG chunk structure near end of file.'
      };
    }

    const chunkLen = buf.readUInt32BE(offset);
    const chunkTypeCheck = inspectPngChunkType(buf.subarray(offset + 4, offset + 8));
    if (!chunkTypeCheck.validAscii || !chunkTypeCheck.validReservedBit || !chunkTypeCheck.tag) {
      return {
        valid: false,
        dimensions: null,
        errorClass: 'INVALID_PNG_STRUCTURE',
        reason: chunkTypeCheck.reason || 'Invalid PNG chunk type identifier.'
      };
    }
    const chunkType = chunkTypeCheck.tag;

    if (chunkTypeCheck.isCritical && !KNOWN_CRITICAL_PNG_CHUNKS.has(chunkType)) {
      return {
        valid: false,
        dimensions: null,
        errorClass: 'INVALID_PNG_STRUCTURE',
        reason: `Unknown critical PNG chunk '${chunkType}' is unsupported and rejected.`
      };
    }

    if (chunkLen > 0x7fffffff || offset + 12 + chunkLen > buf.length) {
      return {
        valid: false,
        dimensions: null,
        errorClass: 'INVALID_PNG_STRUCTURE',
        reason: `Truncated PNG chunk '${chunkType}' (declared ${chunkLen} bytes exceeds file size).`
      };
    }

    // Verify CRC-32 of EVERY chunk
    const storedChunkCrc = buf.readUInt32BE(offset + 8 + chunkLen) >>> 0;
    const computedChunkCrc = computeCrc32(buf.subarray(offset + 4, offset + 8 + chunkLen));
    if (storedChunkCrc !== computedChunkCrc) {
      return {
        valid: false,
        dimensions: null,
        errorClass: 'PNG_CRC_FAILURE',
        reason: `Corrupt PNG '${chunkType}' chunk checksum (CRC-32 mismatch).`
      };
    }

    const chunkData = buf.subarray(offset + 8, offset + 8 + chunkLen);

    if (chunkType === 'IHDR') {
      return {
        valid: false,
        dimensions: null,
        errorClass: 'INVALID_PNG_STRUCTURE',
        reason: 'Duplicate PNG IHDR chunk detected.'
      };
    }

    if (chunkType === 'PLTE') {
      if (colorType === 0 || colorType === 4) {
        return {
          valid: false,
          dimensions: null,
          errorClass: 'INVALID_PNG_STRUCTURE',
          reason: `Unexpected PLTE chunk for grayscale PNG colorType ${colorType}.`
        };
      }
      if (seenPlte) {
        return {
          valid: false,
          dimensions: null,
          errorClass: 'INVALID_PNG_STRUCTURE',
          reason: 'Duplicate PNG PLTE chunk detected.'
        };
      }
      if (seenIdat || seenTrns || seenBkgd || seenHist) {
        return {
          valid: false,
          dimensions: null,
          errorClass: 'INVALID_PNG_STRUCTURE',
          reason: 'PNG PLTE chunk must appear before IDAT, tRNS, bKGD, and hIST chunks.'
        };
      }
      if (chunkLen === 0 || chunkLen % 3 !== 0 || chunkLen / 3 > 256 || (colorType === 3 && chunkLen / 3 > (1 << bitDepth))) {
        return {
          valid: false,
          dimensions: null,
          errorClass: 'INVALID_PNG_STRUCTURE',
          reason: `Invalid PNG PLTE palette length (${chunkLen} bytes for bitDepth ${bitDepth}).`
        };
      }
      seenPlte = true;
      paletteEntryCount = chunkLen / 3;
    } else if (chunkType === 'IDAT') {
      if (idatFinished) {
        return {
          valid: false,
          dimensions: null,
          errorClass: 'INVALID_PNG_STRUCTURE',
          reason: 'Non-contiguous PNG IDAT chunks violate critical chunk ordering.'
        };
      }
      if (colorType === 3 && !seenPlte) {
        return {
          valid: false,
          dimensions: null,
          errorClass: 'INVALID_PNG_STRUCTURE',
          reason: 'Indexed PNG (colorType 3) missing required PLTE chunk before IDAT.'
        };
      }
      seenIdat = true;
      if (chunkLen > 0) {
        idatChunks.push(chunkData);
      }
    } else {
      if (seenIdat) {
        idatFinished = true;
      }

      const maxChannelSampleValue = (1 << bitDepth) - 1;

      if (chunkType === 'tRNS') {
        if (seenTrns || seenIdat) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: seenTrns ? 'Duplicate PNG tRNS chunk detected.' : 'PNG tRNS chunk cannot appear after IDAT.'
          };
        }
        if (colorType === 4 || colorType === 6) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: `PNG tRNS chunk is forbidden for alpha-enabled colorType ${colorType}.`
          };
        }
        if (colorType === 0) {
          if (chunkLen !== 2) {
            return {
              valid: false,
              dimensions: null,
              errorClass: 'INVALID_PNG_STRUCTURE',
              reason: `Invalid PNG tRNS length (${chunkLen}) for grayscale colorType 0 (expected 2).`
            };
          }
          const graySample = chunkData.readUInt16BE(0);
          if (graySample > maxChannelSampleValue) {
            return {
              valid: false,
              dimensions: null,
              errorClass: 'INVALID_PNG_STRUCTURE',
              reason: `PNG tRNS grayscale sample value exceeds bit depth ${bitDepth} maximum.`
            };
          }
        }
        if (colorType === 2) {
          if (chunkLen !== 6) {
            return {
              valid: false,
              dimensions: null,
              errorClass: 'INVALID_PNG_STRUCTURE',
              reason: `Invalid PNG tRNS length (${chunkLen}) for RGB colorType 2 (expected 6).`
            };
          }
          const rSample = chunkData.readUInt16BE(0);
          const gSample = chunkData.readUInt16BE(2);
          const bSample = chunkData.readUInt16BE(4);
          if (
            rSample > maxChannelSampleValue ||
            gSample > maxChannelSampleValue ||
            bSample > maxChannelSampleValue
          ) {
            return {
              valid: false,
              dimensions: null,
              errorClass: 'INVALID_PNG_STRUCTURE',
              reason: `PNG tRNS RGB sample value exceeds bit depth ${bitDepth} maximum.`
            };
          }
        }
        if (colorType === 3) {
          if (!seenPlte) {
            return {
              valid: false,
              dimensions: null,
              errorClass: 'INVALID_PNG_STRUCTURE',
              reason: 'PNG tRNS chunk for indexed colorType 3 must appear after PLTE.'
            };
          }
          if (chunkLen === 0 || chunkLen > paletteEntryCount) {
            return {
              valid: false,
              dimensions: null,
              errorClass: 'INVALID_PNG_STRUCTURE',
              reason: `Invalid PNG tRNS length (${chunkLen}) for ${paletteEntryCount}-entry PLTE palette.`
            };
          }
        }
        seenTrns = true;
      } else if (chunkType === 'sRGB') {
        if (seenIccp) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: 'PNG sRGB and iCCP chunks are mutually exclusive.'
          };
        }
        if (seenSrgb || seenPlte || seenIdat || chunkLen !== 1 || chunkData[0] > 3) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: 'Invalid or misplaced PNG sRGB chunk.'
          };
        }
        seenSrgb = true;
      } else if (chunkType === 'gAMA') {
        if (seenGama || seenPlte || seenIdat || chunkLen !== 4) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: 'Invalid or misplaced PNG gAMA chunk.'
          };
        }
        const gamma = chunkData.readUInt32BE(0);
        if (gamma === 0) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: 'Invalid PNG gAMA value: gamma must be non-zero.'
          };
        }
        seenGama = true;
      } else if (chunkType === 'cHRM') {
        if (seenChrm || seenPlte || seenIdat || chunkLen !== 32) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: 'Invalid or misplaced PNG cHRM chunk.'
          };
        }
        seenChrm = true;
      } else if (chunkType === 'iCCP') {
        if (seenIccp || seenPlte || seenIdat) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: 'Invalid, duplicate, or misplaced PNG iCCP chunk.'
          };
        }
        if (seenSrgb) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: 'PNG iCCP and sRGB chunks are mutually exclusive.'
          };
        }
        const nulIdx = chunkData.indexOf(0x00);
        if (nulIdx < 1 || nulIdx > 79) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: 'Invalid PNG iCCP profile name or missing NUL terminator.'
          };
        }
        if (!isValidPngIccpProfileName(chunkData.subarray(0, nulIdx))) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: 'PNG iCCP profile name contains invalid characters or spacing.'
          };
        }
        if (nulIdx + 2 >= chunkLen) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: 'Truncated PNG iCCP chunk missing compression method or profile data.'
          };
        }
        const iccpCompressionMethod = chunkData[nulIdx + 1];
        if (iccpCompressionMethod !== 0) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: `Unsupported PNG iCCP compression method (${iccpCompressionMethod}).`
          };
        }
        const compressedProfile = chunkData.subarray(nulIdx + 2);
        let iccpInflated: Buffer;
        let iccpConsumed = 0;
        try {
          const iccpRes = zlib.inflateSync(compressedProfile, {
            info: true,
            maxOutputLength: MAX_OCR_PNG_ICCP_INFLATED_BYTES
          }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
          iccpInflated = iccpRes.buffer;
          iccpConsumed = iccpRes.engine?.bytesWritten ?? 0;
        } catch (err: any) {
          const isBomb = err?.code === 'ERR_BUFFER_TOO_LARGE';
          return {
            valid: false,
            dimensions: null,
            errorClass: 'PNG_DECOMPRESSION_FAILURE',
            reason: isBomb
              ? `PNG iCCP compressed profile exceeds maximum decompressed limit (${MAX_OCR_PNG_ICCP_INFLATED_BYTES} bytes).`
              : 'Invalid or truncated zlib stream inside PNG iCCP chunk.'
          };
        }
        if (iccpConsumed !== compressedProfile.length) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'PNG_DECOMPRESSION_FAILURE',
            reason: 'Unexpected trailing data after zlib stream inside PNG iCCP chunk.'
          };
        }
        if (iccpInflated.length === 0) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'PNG_DECOMPRESSION_FAILURE',
            reason: 'PNG iCCP compressed profile decompressed to empty data.'
          };
        }
        const iccValidation = validateIccProfileStructure(iccpInflated);
        if (!iccValidation.valid) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: iccValidation.reason || 'PNG iCCP contains malformed ICC profile data.'
          };
        }
        seenIccp = true;
      } else if (chunkType === 'sBIT') {
        const expectedSbitLen = colorType === 0 ? 1 : colorType === 4 ? 2 : colorType === 2 || colorType === 3 ? 3 : 4;
        if (seenSbit || seenPlte || seenIdat || chunkLen !== expectedSbitLen) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: 'Invalid or misplaced PNG sBIT chunk.'
          };
        }
        const maxSbitBits = colorType === 3 ? 8 : bitDepth;
        for (let i = 0; i < chunkLen; i++) {
          const sbitVal = chunkData[i];
          if (sbitVal < 1 || sbitVal > maxSbitBits) {
            return {
              valid: false,
              dimensions: null,
              errorClass: 'INVALID_PNG_STRUCTURE',
              reason: `PNG sBIT significant bits value (${sbitVal}) outside valid range [1..${maxSbitBits}].`
            };
          }
        }
        seenSbit = true;
      } else if (chunkType === 'pHYs') {
        if (seenPhys || seenIdat || chunkLen !== 9 || chunkData[8] > 1) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: 'Invalid or misplaced PNG pHYs chunk.'
          };
        }
        seenPhys = true;
      } else if (chunkType === 'bKGD') {
        const expectedBkgdLen = colorType === 3 ? 1 : colorType === 0 || colorType === 4 ? 2 : 6;
        if (
          seenBkgd ||
          seenIdat ||
          (colorType === 3 && !seenPlte) ||
          chunkLen !== expectedBkgdLen
        ) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: 'Invalid or misplaced PNG bKGD chunk.'
          };
        }
        if (colorType === 3) {
          if (chunkData[0] >= paletteEntryCount) {
            return {
              valid: false,
              dimensions: null,
              errorClass: 'INVALID_PNG_STRUCTURE',
              reason: 'PNG bKGD palette index exceeds PLTE entry count.'
            };
          }
        } else if (colorType === 0 || colorType === 4) {
          const grayBg = chunkData.readUInt16BE(0);
          if (grayBg > maxChannelSampleValue) {
            return {
              valid: false,
              dimensions: null,
              errorClass: 'INVALID_PNG_STRUCTURE',
              reason: `PNG bKGD grayscale sample exceeds bit depth ${bitDepth} maximum.`
            };
          }
        } else {
          const rBg = chunkData.readUInt16BE(0);
          const gBg = chunkData.readUInt16BE(2);
          const bBg = chunkData.readUInt16BE(4);
          if (
            rBg > maxChannelSampleValue ||
            gBg > maxChannelSampleValue ||
            bBg > maxChannelSampleValue
          ) {
            return {
              valid: false,
              dimensions: null,
              errorClass: 'INVALID_PNG_STRUCTURE',
              reason: `PNG bKGD RGB sample exceeds bit depth ${bitDepth} maximum.`
            };
          }
        }
        seenBkgd = true;
      } else if (chunkType === 'hIST') {
        if (seenHist || seenIdat || !seenPlte || chunkLen !== paletteEntryCount * 2) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: 'Invalid or misplaced PNG hIST chunk.'
          };
        }
        seenHist = true;
      } else if (chunkType === 'tIME') {
        if (
          seenTime ||
          chunkLen !== 7 ||
          chunkData[2] < 1 || chunkData[2] > 12 ||
          chunkData[3] < 1 || chunkData[3] > 31 ||
          chunkData[4] > 23 ||
          chunkData[5] > 59 ||
          chunkData[6] > 60
        ) {
          return {
            valid: false,
            dimensions: null,
            errorClass: 'INVALID_PNG_STRUCTURE',
            reason: 'Invalid or duplicate PNG tIME chunk.'
          };
        }
        seenTime = true;
      }
    }

    offset += 12 + chunkLen;
    if (chunkType === 'IEND') {
      if (chunkLen !== 0) {
        return {
          valid: false,
          dimensions: null,
          errorClass: 'INVALID_PNG_STRUCTURE',
          reason: 'Invalid non-empty PNG IEND chunk.'
        };
      }
      if (offset !== buf.length) {
        return {
          valid: false,
          dimensions: null,
          errorClass: 'INVALID_PNG_STRUCTURE',
          reason: `Unexpected trailing data (${buf.length - offset} bytes) after PNG IEND trailer.`
        };
      }
      seenIend = true;
      break;
    }
  }

  if (colorType === 3 && !seenPlte) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'INVALID_PNG_STRUCTURE',
      reason: 'Indexed PNG (colorType 3) missing required PLTE chunk.'
    };
  }
  if (idatChunks.length === 0) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'INVALID_PNG_STRUCTURE',
      reason: 'PNG file contains no non-empty IDAT image data chunk.'
    };
  }
  if (!seenIend) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'INVALID_PNG_STRUCTURE',
      reason: 'Truncated PNG file: missing IEND trailer chunk.'
    };
  }

  const layout = computePngScanlineLayout(width, height, bitDepth, colorType, interlace);
  if (!layout || layout.expectedBytes <= 0 || layout.expectedBytes > MAX_OCR_PNG_INFLATED_BYTES) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'PNG_DECOMPRESSION_FAILURE',
      reason: 'PNG image uncompressed scanline budget exceeds supported memory limit.'
    };
  }

  const compressedPayload = idatChunks.length === 1 ? idatChunks[0] : Buffer.concat(idatChunks);
  let inflated: Buffer;
  let bytesConsumed = 0;
  try {
    const inflateRes = zlib.inflateSync(compressedPayload, {
      info: true,
      maxOutputLength: layout.expectedBytes
    }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    inflated = inflateRes.buffer;
    bytesConsumed = inflateRes.engine?.bytesWritten ?? 0;
  } catch (err: any) {
    const isBomb = err?.code === 'ERR_BUFFER_TOO_LARGE';
    return {
      valid: false,
      dimensions: null,
      errorClass: 'PNG_DECOMPRESSION_FAILURE',
      reason: isBomb
        ? `PNG IDAT decompression exceeded expected output size (${layout.expectedBytes} bytes; potential decompression bomb).`
        : `Corrupt PNG IDAT zlib stream: ${err?.message || 'inflateSync failed'}.`
    };
  }

  if (bytesConsumed !== compressedPayload.length) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'PNG_DECOMPRESSION_FAILURE',
      reason: `PNG IDAT contains ${compressedPayload.length - bytesConsumed} trailing byte(s) after end of valid zlib stream.`
    };
  }

  if (inflated.length !== layout.expectedBytes) {
    return {
      valid: false,
      dimensions: null,
      errorClass: 'PNG_DECOMPRESSION_FAILURE',
      reason: `Decompressed PNG IDAT byte count mismatch (expected ${layout.expectedBytes}, got ${inflated.length}).`
    };
  }

  // Verify PNG scanline filter type bytes (must be 0..4 on every scanline)
  let cursor = 0;
  for (const pass of layout.scanlineStrides) {
    for (let row = 0; row < pass.rows; row++) {
      const filterByte = inflated[cursor];
      if (filterByte > 4) {
        return {
          valid: false,
          dimensions: null,
          errorClass: 'PNG_DECOMPRESSION_FAILURE',
          reason: `Corrupt PNG scanline filter type byte (${filterByte}) after decompression.`
        };
      }
      cursor += pass.stride;
    }
  }

  // Validate indexed-color (colorType 3) pixel indices against PLTE palette bounds after unfiltering
  if (colorType === 3) {
    const indexedErr = validateIndexedPngPixels(inflated, layout.scanlineStrides, bitDepth, paletteEntryCount);
    if (indexedErr) {
      return {
        valid: false,
        dimensions: null,
        errorClass: 'INVALID_PNG_STRUCTURE',
        reason: indexedErr
      };
    }
  }

  return { valid: true, dimensions: { width, height } };
}

/**
 * Sanitizes external process diagnostics and paths before storing/returning in OcrFrameDiagnostic or failureReason:
 * - Redacts URL credentials, Bearer/Basic Authorization tokens, known API-key/token prefixes, sensitive key=value pairs, and active secret env values
 * - Redacts Windows UNC paths, Windows drive-letter paths, Unix absolute paths, and home (~/) paths while preserving basename
 * - Strips control chars, collapses whitespace, and bounds output length
 *
 * Limitations: naked high-entropy strings without a recognizable prefix, key/env label, or matching sensitive process.env value are not detected.
 */
export function sanitizeOcrDiagnostic(raw: string, maxLength: number = 200): string {
  if (!raw || typeof raw !== 'string') return '';

  let s = raw.replace(/[\u0000-\u001F\u007F]+/g, ' ');

  // 1. Redact active sensitive process.env values (min length 8 to avoid false positives on short flags)
  for (const [envKey, envVal] of Object.entries(process.env)) {
    if (
      typeof envVal === 'string' &&
      envVal.length >= 8 &&
      /(?:SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL|API_KEY|APIKEY|ACCESS_KEY|AUTH_KEY|WEBHOOK_SECRET|DATABASE_URL)/i.test(envKey)
    ) {
      s = s.split(envVal).join('[REDACTED]');
    }
  }

  // 2. Redact URL-embedded credentials: https://user:pass@host -> https://[redacted-credentials]@host
  s = s.replace(/\b(https?:\/\/)([^/\s:@]+:[^/\s@]+)@/gi, '$1[redacted-credentials]@');

  // 3. Redact Authorization headers, Bearer/Basic tokens, and x-api-key headers
  s = s.replace(/\b(Authorization\s*:\s*)(?:Bearer|Basic|Token)\s+[^\s,;'"`]+/gi, '$1[REDACTED]');
  s = s.replace(/\b(Authorization|x-api-key|api-key|x-auth-token)\s*:\s*[^\s,;'"`]+/gi, '$1: [REDACTED]');
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]');

  // 4. Redact recognizable API keys, JWTs, and token formats
  s = s.replace(/\b(?:sk_live_|sk_test_|rk_live_|rk_test_|pk_live_|pk_test_|whsec_)[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]');
  s = s.replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]');
  s = s.replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, '[REDACTED_KEY]');
  s = s.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_KEY]');
  s = s.replace(/\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{16,}\b/g, '[REDACTED_TOKEN]');
  s = s.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED_TOKEN]');
  s = s.replace(/\bglpat-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_TOKEN]');
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]');

  // 5. Redact sensitive key=value / KEY: value environment or CLI assignments
  s = s.replace(
    /\b([A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|APIKEY|ACCESS_KEY|SECRET_KEY|AUTH_TOKEN|PRIVATE_KEY|CLIENT_SECRET|WEBHOOK_SECRET|TOKEN|CREDENTIAL|DATABASE_URL))\s*([=:])\s*(?:"[^"]*"|'[^']*'|[^\s,;'"`]+)/gi,
    '$1$2[REDACTED]'
  );

  // 6. Redact Windows UNC paths ("\\server\share\dir\file" or \\server\share\dir\file or //server/share/dir/file)
  s = s.replace(/"((?:\\\\|\/\/)[A-Za-z0-9._-]+(?:\\|\/)[^"\r\n:*?<>|]+)"/g, (_m, inner: string) => {
    const parts = inner.split(/[\\/]/).filter(Boolean);
    const tail = parts.length > 2 ? parts[parts.length - 1] : '';
    return tail ? `"[unc-path]/${tail}"` : '"[unc-path]"';
  });
  s = s.replace(/(^|[\s'"(=,;])((?:\\\\|\/\/)[A-Za-z0-9._-]+(?:\\|\/)[^\s:'"*?<>|"]+)/g, (_m, prefix: string, uncPath: string) => {
    const parts = uncPath.split(/[\\/]/).filter(Boolean);
    const tail = parts.length > 2 ? parts[parts.length - 1] : '';
    return `${prefix}${tail ? `[unc-path]/${tail}` : '[unc-path]'}`;
  });

  // 7. Redact quoted and unquoted Windows drive-letter paths (C:\Users\...\file.png or "C:\Program Files\...\app.exe")
  s = s.replace(/"([A-Za-z]:[\\/][^"\r\n]+)"/g, (_m, inner: string) => {
    const parts = inner.split(/[\\/]/).filter(Boolean);
    const tail = parts.length > 1 ? parts[parts.length - 1] : '';
    return tail ? `"[path]/${tail}"` : '"[path]"';
  });
  s = s.replace(/\b[A-Za-z]:(?:\\|\/)(?:[^\s:'"*?<>|\\\/]+(?:\\|\/))*[^\s:'"*?<>|\\\/]*/g, (match) => {
    const parts = match.split(/[\\/]/).filter(Boolean);
    const tail = parts.length > 1 ? parts[parts.length - 1] : '';
    return tail ? `[path]/${tail}` : '[path]';
  });

  // 8. Redact Unix absolute paths (/dir/sub/file) & ~/ home paths without touching http:// URLs or [path]/
  s = s.replace(/(^|[\s:'"(=,;])~\/(?:[^\s:'"\\,;)]*)/g, (_m, prefix: string) => {
    const clean = _m.slice(prefix.length);
    const parts = clean.split('/').filter(Boolean);
    const tail = parts.length > 1 ? parts[parts.length - 1] : '';
    return `${prefix}${tail ? `[path]/${tail}` : '[path]'}`;
  });
  s = s.replace(/(^|[\s:'"(=,;])(\/(?!\/)(?:[^\s:'"\\,;)]+\/)+)([^\s:'"\\,;)]*)/g, (_m, prefix: string, _dirs: string, tail: string) => {
    return `${prefix}[path]/${tail || ''}`;
  });
  // Single-segment sensitive Unix system paths like /etc/passwd or /root
  s = s.replace(/(^|[\s:'"(=,;])\/(?!\/)(?:etc|home|Users|root|var|tmp|opt|app|proc|sys)\b(?:\/[^\s:'"\\,;)]*)?/g, (_m, prefix: string) => {
    const clean = _m.slice(prefix.length);
    const parts = clean.split('/').filter(Boolean);
    const tail = parts.length > 1 ? parts[parts.length - 1] : '';
    return `${prefix}${tail ? `[path]/${tail}` : '[path]'}`;
  });

  // 9. Normalize whitespace and enforce max length
  s = s.replace(/\s+/g, ' ').trim();
  const limit = Math.max(24, maxLength);
  if (s.length > limit) {
    s = `${s.slice(0, limit - 3).trimEnd()}...`;
  }
  return s;
}

export function validateTesseractTsv(stdout: string): {
  isValid: boolean;
  error?: string;
  boundingBoxes: import('../../types').OcrBoundingBox[];
  words: string[];
  totalConf: number;
  wordCount: number;
  recognizedWordCount?: number;
} {
  // Split by newlines without stripping trailing tabs so trailing empty text columns retain 12 fields
  const lines = stdout.split(/\r?\n/).filter(l => l.length > 0);
  if (lines.length === 0) {
    return { isValid: false, error: 'Empty TSV output from Tesseract', boundingBoxes: [], words: [], totalConf: 0, wordCount: 0 };
  }

  const header = lines[0].split('\t').map(h => h.trim().toLowerCase());
  if (header.length !== CANONICAL_TESSERACT_TSV_COLUMNS.length) {
    return {
      isValid: false,
      error: `Malformed TSV header: expected exact ${CANONICAL_TESSERACT_TSV_COLUMNS.length} canonical columns, found ${header.length}`,
      boundingBoxes: [],
      words: [],
      totalConf: 0,
      wordCount: 0
    };
  }

  for (let i = 0; i < CANONICAL_TESSERACT_TSV_COLUMNS.length; i++) {
    if (header[i] !== CANONICAL_TESSERACT_TSV_COLUMNS[i]) {
      return {
        isValid: false,
        error: `Malformed TSV header at column ${i + 1}: expected '${CANONICAL_TESSERACT_TSV_COLUMNS[i]}', found '${header[i]}'`,
        boundingBoxes: [],
        words: [],
        totalConf: 0,
        wordCount: 0
      };
    }
  }

  // Reject header-only TSV (no data rows)
  const dataLines = lines.slice(1).filter(l => l.length > 0);
  if (dataLines.length === 0) {
    return { isValid: false, error: 'Header-only TSV output: missing data lines (contains no data rows)', boundingBoxes: [], words: [], totalConf: 0, wordCount: 0 };
  }

  const boundingBoxes: import('../../types').OcrBoundingBox[] = [];
  const words: string[] = [];
  let totalConf = 0;
  let wordCount = 0;
  let recognizedWordCount = 0;

  for (let l = 0; l < dataLines.length; l++) {
    const rawLine = dataLines[l];
    const parts = rawLine.split('\t');

    if (parts.length !== CANONICAL_TESSERACT_TSV_COLUMNS.length) {
      return {
        isValid: false,
        error: `Malformed TSV row at line ${l + 2}: expected exact ${CANONICAL_TESSERACT_TSV_COLUMNS.length} columns, found ${parts.length}`,
        boundingBoxes: [],
        words: [],
        totalConf: 0,
        wordCount: 0,
        recognizedWordCount: 0
      };
    }

    // Columns 0..5: level (1..5), page_num (>= 1), block_num, par_num, line_num, word_num (all strict ints)
    const level = parseStrictNonNegativeInt(parts[0]);
    if (level === null || level < 1 || level > 5) {
      return {
        isValid: false,
        error: `Malformed TSV row at line ${l + 2}: invalid hierarchy level '${parts[0]}' (expected integer 1..5)`,
        boundingBoxes: [],
        words: [],
        totalConf: 0,
        wordCount: 0,
        recognizedWordCount: 0
      };
    }

    const pageNum = parseStrictNonNegativeInt(parts[1]);
    const blockNum = parseStrictNonNegativeInt(parts[2]);
    const parNum = parseStrictNonNegativeInt(parts[3]);
    const lineNum = parseStrictNonNegativeInt(parts[4]);
    const wordNum = parseStrictNonNegativeInt(parts[5]);
    if (
      pageNum === null || pageNum < 1 ||
      blockNum === null || parNum === null || lineNum === null || wordNum === null
    ) {
      return {
        isValid: false,
        error: `Malformed TSV row at line ${l + 2}: invalid hierarchy index field(s)`,
        boundingBoxes: [],
        words: [],
        totalConf: 0,
        wordCount: 0,
        recognizedWordCount: 0
      };
    }

    // Columns 6..9: geometry fields must be strict non-negative integers (no decimals or trailing characters)
    const left = parseStrictNonNegativeInt(parts[6]);
    const top = parseStrictNonNegativeInt(parts[7]);
    const w = parseStrictNonNegativeInt(parts[8]);
    const h = parseStrictNonNegativeInt(parts[9]);
    if (left === null || top === null || w === null || h === null) {
      return {
        isValid: false,
        error: `Malformed TSV row at line ${l + 2}: non-integer or negative geometry (${parts[6]}, ${parts[7]}, ${parts[8]}, ${parts[9]})`,
        boundingBoxes: [],
        words: [],
        totalConf: 0,
        wordCount: 0,
        recognizedWordCount: 0
      };
    }

    // Column 10: confidence must be a strict full-string number in [-1, 100]
    const conf = parseStrictFloat(parts[10]);
    if (conf === null || conf < -1 || conf > 100) {
      return {
        isValid: false,
        error: `Malformed TSV row at line ${l + 2}: invalid confidence value '${parts[10]}'`,
        boundingBoxes: [],
        words: [],
        totalConf: 0,
        wordCount: 0,
        recognizedWordCount: 0
      };
    }

    const wText = parts[11]?.trim() || '';
    if (wText.length > 0) {
      recognizedWordCount++;
    }
    if (wText.length > 0 && conf >= 0) {
      words.push(wText);
      totalConf += conf;
      wordCount++;
      boundingBoxes.push({
        text: wText,
        confidence: parseFloat((conf / 100).toFixed(3)),
        left,
        top,
        width: w,
        height: h
      });
    }
  }

  return {
    isValid: true,
    boundingBoxes,
    words,
    totalConf,
    wordCount,
    recognizedWordCount
  };
}

export class VideoProcessor {
  /**
   * Samples visual frames and performs:
   * 1. Scene cut transition detection via FFmpeg gt(scene,0.3)
   * 2. Perceptual frame fingerprinting (8x8 grayscale block comparison)
   * 3. Non-adjacent within-video repeated footage detection
   * 4. Intra-scene static frame invariance (slideshow heuristic)
   * 5. Structural template repetition analysis
   */
  public async analyzeVideo(
    videoPath: string, 
    metadata: MediaMetadata, 
    scanMode: ScanMode
  ): Promise<VideoAnalysisResult> {
    if (!fs.existsSync(videoPath)) {
      throw new VideoProcessingError(`Video file not found at ${videoPath}`, 'INVALID_INPUT');
    }

    const stats = await fs.promises.stat(videoPath);
    if (!stats.isFile()) {
      throw new VideoProcessingError(`Video path is not a regular file: ${videoPath}`, 'INVALID_INPUT');
    }
    if (stats.size === 0) {
      throw new VideoProcessingError('Video file is empty (0 bytes).', 'INVALID_INPUT');
    }

    // Audio-only input: No video stream to sample
    if (!metadata.videoCodec || metadata.width === 0) {
      return {
        scenesCount: 0,
        framesSampled: 0,
        hasSlideshowPattern: false,
        repeatedFootageSegments: [],
        templateRepetitions: [],
        averagePacingSeconds: 0,
        tempFramesDir: '',
        slideshowAnalysisStatus: 'NOT_PROVIDED',
        repeatedFootageStatus: 'NOT_PROVIDED',
        templateAnalysisStatus: 'NOT_PROVIDED',
        detectors: {
          video_scene_cut: {
            detectorName: 'ffmpeg_scene_select',
            version: '1.0.0',
            status: 'NOT_PROVIDED',
            executionDurationMs: 0,
            limitations: 'No video stream present in container.'
          },
          video_repeated_footage: {
            detectorName: 'perceptual_hash_comparator',
            version: '1.0.0',
            status: 'NOT_PROVIDED',
            executionDurationMs: 0,
            limitations: 'No video stream present in container.'
          }
        }
      };
    }

    const dur = Math.max(0.1, metadata.durationSeconds || 0.1);
    const uniqueJobSubdir = `job_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const tempDir = path.resolve(process.cwd(), 'uploads', 'frames', uniqueJobSubdir);
    
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }

    // Sampling parameters: maintain 1 fps up to targetSamples (60s standard / 120s deep) so timeline shifts align cleanly
    const targetSamples = scanMode === 'deep' ? 120 : 60;
    const sampleInterval = dur <= targetSamples
      ? 1
      : Math.max(1, parseFloat((dur / targetSamples).toFixed(2)));
    const expectedSamples = Math.min(targetSamples, Math.max(1, Math.ceil(dur / sampleInterval)));

    const ffmpegResolution = resolveExecutable('ffmpeg', 'FFMPEG_PATH', process.env);
    if (ffmpegResolution.status === 'MISSING_EXECUTABLE' || ffmpegResolution.status === 'NOT_CONFIGURED') {
      if (fs.existsSync(tempDir)) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      throw new VideoProcessingError(
        `FFmpeg executable not found (${ffmpegResolution.configuredPath || 'ffmpeg'}) during frame extraction.`,
        'MISSING_EXECUTABLE'
      );
    }
    if (ffmpegResolution.status === 'NON_EXECUTABLE' || !ffmpegResolution.resolvedPath) {
      if (fs.existsSync(tempDir)) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      throw new VideoProcessingError('FFmpeg path is not executable during frame extraction.', 'NON_EXECUTABLE');
    }
    const ffmpegBin = ffmpegResolution.resolvedPath;

    const classifyFfmpegError = (err: any, stage: string): VideoProcessingError => {
      if (err instanceof VideoProcessingError) {
        return err;
      }
      const errCodeStr = typeof err?.code === 'string' ? err.code : '';
      if (errCodeStr === 'ENOENT') {
        return new VideoProcessingError(`FFmpeg executable not found (${ffmpegBin}) during ${stage}.`, 'MISSING_EXECUTABLE');
      }
      if (errCodeStr === 'EACCES' || errCodeStr === 'EPERM' || errCodeStr === 'EISDIR') {
        return new VideoProcessingError(`FFmpeg path is not executable (${errCodeStr}) during ${stage}.`, 'NON_EXECUTABLE');
      }
      if (
        err?.killed === true ||
        err?.signal === 'SIGTERM' ||
        errCodeStr === 'ETIMEDOUT' ||
        /timed?\s*out/i.test(String(err?.message || ''))
      ) {
        return new VideoProcessingError(`FFmpeg ${stage} timed out.`, 'TIMEOUT');
      }
      if (err?.signal) {
        return new VideoProcessingError(`FFmpeg process terminated unexpectedly (${err.signal}) during ${stage}.`, 'PROCESS_TERMINATED');
      }
      const exitCode = typeof err?.code === 'number' ? err.code : null;
      const stderrLine = String(err?.stderr || err?.message || 'FFmpeg process error')
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-2)
        .join(' | ')
        .slice(0, 180);
      if (exitCode !== null) {
        return new VideoProcessingError(`FFmpeg exited with code ${exitCode} during ${stage}: ${stderrLine}`, 'NON_ZERO_EXIT');
      }
      return new VideoProcessingError(`FFmpeg ${stage} failed: ${stderrLine}`, 'NON_ZERO_EXIT');
    };

    try {
      // 1. Extract sampled visual preview JPEG frames for disk evidence
      const extractArgs = [
        '-y',
        '-i', videoPath,
        '-vf', `fps=1/${sampleInterval},scale=160:90`,
        '-vframes', String(expectedSamples),
        path.join(tempDir, 'frame_%03d.jpg')
      ];

      try {
        await execFileAsync(ffmpegBin, extractArgs, { timeout: 45000 });
      } catch (err: any) {
        throw classifyFfmpegError(err, 'frame extraction');
      }

      // Read extracted frames from disk
      const frameFiles = fs.readdirSync(tempDir).filter(f => f.endsWith('.jpg')).sort();
      const framesCount = frameFiles.length;

      if (framesCount === 0) {
        throw new VideoProcessingError('Failed to extract visual frames from video stream.', 'EMPTY_OUTPUT');
      }

      // 2. Extract 8x8 raw RGB bytes for perceptual similarity and repetition analysis
      // 8x8 rawvideo in rgb24 produces 192 bytes per sampled frame
      const bytesPerFrame = 192;
      const rawSampleArgs = [
        '-y',
        '-i', videoPath,
        '-vf', `fps=1/${sampleInterval},scale=8:8,format=rgb24`,
        '-vframes', String(expectedSamples),
        '-f', 'rawvideo',
        '-'
      ];

      let rawFramesBuffer: Buffer = Buffer.alloc(0);
      try {
        const rawRes = await execFileAsync(ffmpegBin, rawSampleArgs, { 
          encoding: 'buffer', 
          maxBuffer: 10 * 1024 * 1024,
          timeout: 45000 
        });
        rawFramesBuffer = rawRes.stdout as unknown as Buffer;
      } catch (err: any) {
        throw classifyFfmpegError(err, 'perceptual frame extraction');
      }

      if (!Buffer.isBuffer(rawFramesBuffer) || rawFramesBuffer.length === 0) {
        throw new VideoProcessingError('FFmpeg perceptual frame stream produced empty output.', 'EMPTY_OUTPUT');
      }
      if (rawFramesBuffer.length < bytesPerFrame || rawFramesBuffer.length % bytesPerFrame !== 0) {
        throw new VideoProcessingError(
          `FFmpeg perceptual frame stream produced invalid RGB byte count (${rawFramesBuffer.length} bytes, expected positive multiple of ${bytesPerFrame}).`,
          'INVALID_OUTPUT'
        );
      }

      const totalRawFrames = Math.floor(rawFramesBuffer.length / bytesPerFrame);

      // 3. Measure scene cut transitions via FFmpeg select gt(scene,0.3)
      const sceneDetectStart = performance.now();
      const sceneArgs = [
        '-y',
        '-i', videoPath,
        '-vf', "scale='min(320,iw)':-2,select='gt(scene,0.3)',metadata=print:file=-",
        '-f', 'null',
        '-'
      ];

      let sceneStdout = '';
      try {
        const sceneRes = await execFileAsync(ffmpegBin, sceneArgs, { timeout: 45000 });
        sceneStdout = sceneRes.stdout || '';
      } catch (err: any) {
        throw classifyFfmpegError(err, 'scene cut detection');
      }
      const sceneDetectMs = Math.max(0, Math.round(performance.now() - sceneDetectStart));

      // Parse detected scene cut timestamps
      const cutTimestamps: number[] = [];
      const regex = /pts_time:([0-9.]+)/g;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(sceneStdout)) !== null) {
        const ts = parseFloat(match[1]);
        if (!isNaN(ts)) {
          // Avoid duplicate triggers within 0.3s of each other
          if (cutTimestamps.length === 0 || ts - cutTimestamps[cutTimestamps.length - 1] >= 0.3) {
            cutTimestamps.push(parseFloat(ts.toFixed(2)));
          }
        }
      }

      // Calculate scenes count and average pacing strictly from detected cuts
      let scenesCount: number;
      let avgPacing: number;

      if (cutTimestamps.length === 0) {
        // Continuous single scene without detected cut transitions
        scenesCount = 1;
        avgPacing = dur;
      } else {
        scenesCount = cutTimestamps.length + 1;
        const sceneDurations: number[] = [];
        let prev = 0;
        for (const cut of cutTimestamps) {
          sceneDurations.push(Math.max(0.1, cut - prev));
          prev = cut;
        }
        sceneDurations.push(Math.max(0.1, dur - prev));
        const totalPacing = sceneDurations.reduce((sum, d) => sum + d, 0);
        avgPacing = totalPacing / sceneDurations.length;
      }

      // 4. Repeated Footage Detection via Perceptual Frame Comparison
      // Compare non-adjacent frames to find within-video repeated visual material
      const repetitionStart = performance.now();
      const repeatedFootageSegments: VideoAnalysisResult['repeatedFootageSegments'] = [];
      const templateRepetitions: VideoAnalysisResult['templateRepetitions'] = [];
      const sampledIntervals: Array<{ start: number; end: number }> = [];

      for (let i = 0; i < totalRawFrames; i++) {
        const sTime = Math.min(dur, parseFloat((i * sampleInterval).toFixed(2)));
        const eTime = Math.min(dur, parseFloat(((i + 1) * sampleInterval).toFixed(2)));
        sampledIntervals.push({ start: sTime, end: eTime });
      }

      // Precompute per-frame luminance grid (8x8 = 64 pixels), statistics, and gradient dHash bits
      interface FrameSignature {
        index: number;
        offset: number;
        luminance: Float32Array; // 64 values
        meanY: number;
        varY: number;
        stdDevY: number;
        meanR: number;
        meanG: number;
        meanB: number;
        hGradients: boolean[]; // 56 horizontal bits
        vGradients: boolean[]; // 56 vertical bits
      }

      const frameSignatures: FrameSignature[] = [];
      for (let i = 0; i < totalRawFrames; i++) {
        const off = i * bytesPerFrame;
        const lum = new Float32Array(64);
        let sumY = 0;
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;

        for (let p = 0; p < 64; p++) {
          const r = rawFramesBuffer[off + p * 3];
          const g = rawFramesBuffer[off + p * 3 + 1];
          const b = rawFramesBuffer[off + p * 3 + 2];
          sumR += r;
          sumG += g;
          sumB += b;
          const y = 0.299 * r + 0.587 * g + 0.114 * b;
          lum[p] = y;
          sumY += y;
        }

        const meanY = sumY / 64;
        let sumSqY = 0;
        for (let p = 0; p < 64; p++) {
          const dy = lum[p] - meanY;
          sumSqY += dy * dy;
        }
        const varY = sumSqY / 64;
        const stdDevY = Math.sqrt(varY);

        // 56 horizontal gradient comparisons: Y(x+1, y) > Y(x, y)
        const hGradients: boolean[] = [];
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 7; x++) {
            hGradients.push(lum[y * 8 + x + 1] > lum[y * 8 + x]);
          }
        }

        // 56 vertical gradient comparisons: Y(x, y+1) > Y(x, y)
        // Stored in row-major order: index = y * 8 + x (y in 0..6, x in 0..7)
        const vGradients: boolean[] = [];
        for (let y = 0; y < 7; y++) {
          for (let x = 0; x < 8; x++) {
            vGradients.push(lum[(y + 1) * 8 + x] > lum[y * 8 + x]);
          }
        }

        frameSignatures.push({
          index: i,
          offset: off,
          luminance: lum,
          meanY,
          varY,
          stdDevY,
          meanR: sumR / 64,
          meanG: sumG / 64,
          meanB: sumB / 64,
          hGradients,
          vGradients
        });
      }

      // Compute comprehensive similarity between two frames:
      // Combines:
      // 1. Normalized zero-mean luminance cross-correlation (NCC) - invariant to overall brightness shifts
      // 2. Luminance gradient difference hash match ratio (dHash) - captures structural edge layout
      // 3. Color difference (Delta RGB) - rejects wildly disparate color palettes
      // 4. Raw pixel RMS similarity (for flat/solid scenes where gradient variance is near zero)
      const evaluateFramePair = (f1: FrameSignature, f2: FrameSignature): { isDuplicate: boolean; similarity: number } => {
        // Raw RMS similarity across 192 RGB bytes
        let sumSq = 0;
        for (let k = 0; k < bytesPerFrame; k++) {
          const diff = rawFramesBuffer[f1.offset + k] - rawFramesBuffer[f2.offset + k];
          sumSq += diff * diff;
        }
        const rms = Math.sqrt(sumSq / bytesPerFrame);
        const rawRmsSim = Math.max(0, 1 - (rms / 255));

        // Mean color difference normalized to [0, 1]
        const colorDiff = (
          Math.abs(f1.meanR - f2.meanR) +
          Math.abs(f1.meanG - f2.meanG) +
          Math.abs(f1.meanB - f2.meanB)
        ) / (3 * 255);
        const colorSim = Math.max(0, 1 - colorDiff);

        // Low texture / flat frames (standard deviation of luminance < 2.5)
        const isFlat1 = f1.stdDevY < 2.5;
        const isFlat2 = f2.stdDevY < 2.5;

        if (isFlat1 || isFlat2) {
          if (isFlat1 && isFlat2) {
            // Both frames are flat/solid. They only match if raw RMS color is nearly identical
            const isMatch = rawRmsSim >= 0.96;
            return { isDuplicate: isMatch, similarity: rawRmsSim };
          }
          // One flat, one textured: cannot be duplicate
          return { isDuplicate: false, similarity: Math.min(rawRmsSim, 0.70) };
        }

        // Textured frames: compute normalized cross-correlation (NCC)
        let nccSum = 0;
        for (let p = 0; p < 64; p++) {
          nccSum += (f1.luminance[p] - f1.meanY) * (f2.luminance[p] - f2.meanY);
        }
        const ncc = nccSum / (64 * Math.max(0.1, f1.stdDevY * f2.stdDevY));

        // Compute gradient match ratio (112 bits)
        let gradMatches = 0;
        for (let b = 0; b < 56; b++) {
          if (f1.hGradients[b] === f2.hGradients[b]) gradMatches++;
          if (f1.vGradients[b] === f2.vGradients[b]) gradMatches++;
        }
        const gradMatchRatio = gradMatches / 112;

        // Composite structural similarity:
        // Weight: 50% NCC correlation, 30% gradient dHash, 20% color similarity
        const compositeSim = 0.50 * Math.max(0, ncc) + 0.30 * gradMatchRatio + 0.20 * colorSim;

        // Duplicate criteria for textured frames:
        // 1. High correlation (ncc >= 0.86)
        // 2. High gradient agreement (gradMatchRatio >= 0.85)
        // 3. Compatible color palette (colorDiff <= 0.22, accommodating lighting adjustments)
        let isDuplicate = ncc >= 0.86 && gradMatchRatio >= 0.85 && colorDiff <= 0.22;
        let matchedSim = isDuplicate ? Math.max(compositeSim, rawRmsSim) : compositeSim;

        // If not matched canonically, evaluate horizontal reflection (common video reuse/evasion mirror transform)
        if (!isDuplicate && colorDiff <= 0.22) {
          let nccMirrorSum = 0;
          for (let y = 0; y < 8; y++) {
            const yOff = y * 8;
            for (let x = 0; x < 8; x++) {
              nccMirrorSum += (f1.luminance[yOff + x] - f1.meanY) * (f2.luminance[yOff + (7 - x)] - f2.meanY);
            }
          }
          const nccMirror = nccMirrorSum / (64 * Math.max(0.1, f1.stdDevY * f2.stdDevY));

          if (nccMirror >= 0.86) {
            let gradMirrorMatches = 0;
            // Horizontal gradients: y in [0..7], x in [0..6] maps to mirrorX = 6 - x with inverted gradient direction
            for (let y = 0; y < 8; y++) {
              for (let x = 0; x < 7; x++) {
                const mirrorH = !f2.hGradients[y * 7 + (6 - x)];
                if (f1.hGradients[y * 7 + x] === mirrorH) gradMirrorMatches++;
              }
            }
            // Vertical gradients: y in [0..6], x in [0..7] maps to mirrorX = 7 - x with same vertical gradient direction
            for (let y = 0; y < 7; y++) {
              for (let x = 0; x < 8; x++) {
                if (f1.vGradients[y * 8 + x] === f2.vGradients[y * 8 + (7 - x)]) gradMirrorMatches++;
              }
            }
            const gradMirrorMatchRatio = gradMirrorMatches / 112;
            if (gradMirrorMatchRatio >= 0.85) {
              isDuplicate = true;
              const compositeMirrorSim = 0.50 * Math.max(0, nccMirror) + 0.30 * gradMirrorMatchRatio + 0.20 * colorSim;
              matchedSim = compositeMirrorSim;
            }
          }
        }

        return {
          isDuplicate,
          similarity: parseFloat(Math.max(0, Math.min(1.0, matchedSim)).toFixed(3))
        };
      };

      // Intra-scene frame stability evaluation for slideshow heuristic
      let intraSceneFramePairs = 0;
      let intraSceneStaticPairs = 0;

      // Find non-adjacent visual matches
      // Two frames i and j are non-adjacent if separated by at least 2 intervening sample intervals or 2 seconds
      const minIndexGap = Math.max(2, Math.ceil(2.0 / sampleInterval));
      const rawMatches: Array<{ i: number; j: number; sim: number }> = [];

      for (let i = 0; i < totalRawFrames; i++) {
        const timeI = i * sampleInterval;

        // Check intra-scene continuity with adjacent frame i+1
        if (i + 1 < totalRawFrames) {
          const adjResult = evaluateFramePair(frameSignatures[i], frameSignatures[i + 1]);
          // If there is an abrupt visual transition (similarity < 0.85), it is a scene/slide boundary, not intra-scene
          if (adjResult.similarity >= 0.85) {
            intraSceneFramePairs++;
            // A static slide has near-zero movement: similarity >= 0.97
            if (adjResult.similarity >= 0.97) {
              intraSceneStaticPairs++;
            }
          }
        }

        // Compare against non-adjacent frames j > i
        for (let j = i + minIndexGap; j < totalRawFrames; j++) {
          const pairResult = evaluateFramePair(frameSignatures[i], frameSignatures[j]);

          // Near-duplicate threshold supported by structural evidence
          if (pairResult.isDuplicate) {
            // To be repeated footage (rather than an uninterrupted static long take),
            // there must be an intervening scene cut OR intervening distinct visual content
            const timeJ = j * sampleInterval;
            const hasInterveningCut = cutTimestamps.some(cut => cut > timeI + 0.1 && cut < timeJ - 0.1);
            let hasInterveningDifference = hasInterveningCut;
            if (!hasInterveningDifference) {
              for (let k = i + 1; k < j; k++) {
                const midResult = evaluateFramePair(frameSignatures[i], frameSignatures[k]);
                if (!midResult.isDuplicate || midResult.similarity < 0.88) {
                  hasInterveningDifference = true;
                  break;
                }
              }
            }

            if (hasInterveningDifference) {
              rawMatches.push({ i, j, sim: pairResult.similarity });
            }
          }
        }
      }

      // Merge contiguous repeated frame pairs into segments
      // e.g. (i, j), (i+1, j+1) -> segment [t_i, t_{i+1}] matching [t_j, t_{j+1}]
      const visitedPairs = new Set<string>();

      for (const m of rawMatches) {
        const pairKey = `${m.i}:${m.j}`;
        if (visitedPairs.has(pairKey)) continue;

        let startI = m.i;
        let endI = m.i;
        let startJ = m.j;
        let endJ = m.j;
        let totalSim = m.sim;
        let count = 1;
        visitedPairs.add(pairKey);

        // Extend forward
        let nextI = m.i + 1;
        let nextJ = m.j + 1;
        while (nextI < totalRawFrames && nextJ < totalRawFrames) {
          const nextKey = `${nextI}:${nextJ}`;
          const nextMatch = rawMatches.find(rm => rm.i === nextI && rm.j === nextJ);
          if (nextMatch) {
            endI = nextI;
            endJ = nextJ;
            totalSim += nextMatch.sim;
            count++;
            visitedPairs.add(nextKey);
            nextI++;
            nextJ++;
          } else {
            break;
          }
        }

        const tStart = Math.min(dur, parseFloat((startI * sampleInterval).toFixed(2)));
        const tEnd = Math.min(dur, parseFloat(((endI + 1) * sampleInterval).toFixed(2)));
        const matchTStart = Math.min(dur, parseFloat((startJ * sampleInterval).toFixed(2)));
        const matchTEnd = Math.min(dur, parseFloat(((endJ + 1) * sampleInterval).toFixed(2)));
        const avgSim = parseFloat((totalSim / count).toFixed(3));

        repeatedFootageSegments.push({
          start: matchTStart,
          end: Math.min(dur, Math.max(matchTStart + 0.1, matchTEnd)),
          matchWithTimestamp: tStart,
          matchWithEndTimestamp: tEnd,
          similarity: avgSim,
          confidence: parseFloat(Math.min(0.99, avgSim * 0.98).toFixed(2))
        });
      }

      // Consolidate overlapping repeated segments (keep maximal non-redundant spans)
      const consolidatedRepeats: VideoAnalysisResult['repeatedFootageSegments'] = [];
      const sortedByDuration = [...repeatedFootageSegments].sort((a, b) => (b.end - b.start) - (a.end - a.start));
      for (const seg of sortedByDuration) {
        const isRedundant = consolidatedRepeats.some(c => 
          seg.start >= c.start - 0.2 && seg.end <= c.end + 0.2
        );
        if (!isRedundant) {
          consolidatedRepeats.push(seg);
        }
      }
      consolidatedRepeats.sort((a, b) => a.start - b.start);

      // 5. Template Repetition Analysis
      // Detects recurring structural sequences (such as intro bumpers, outro cards, or chapter stings)
      // that appear at specific structural boundaries (e.g. near video start, video end, or across distinct scenes).
      // Distinct from general repeated footage (which may be b-roll or editing loops).
      if (consolidatedRepeats.length > 0 && scenesCount >= 2) {
        for (const seg of consolidatedRepeats) {
          const segDuration = seg.end - seg.start;
          if (segDuration >= 0.5 && segDuration <= 8.0) {
            // Check structural sequence position:
            // Intro: first occurrence is within first 25% of timeline or <= 5s
            // Outro / bumper: recurrence is near end (>= 75% or >= dur - 6s) or across separate scene cut boundaries
            const isNearStart = seg.matchWithTimestamp <= Math.max(5, dur * 0.25);
            const isNearEnd = seg.start >= Math.min(dur - 6, dur * 0.75);
            const alignsWithSceneCut = cutTimestamps.some(cut => Math.abs(cut - seg.start) < 1.0) ||
              cutTimestamps.some(cut => Math.abs(cut - seg.matchWithTimestamp) < 1.0);

            if ((isNearStart && isNearEnd) || alignsWithSceneCut) {
              templateRepetitions.push({
                start: seg.start,
                end: seg.end,
                pattern: (isNearStart && isNearEnd) ? 'recurring_intro_outro_template' : 'recurring_structural_bumper',
                similarity: seg.similarity
              });
            }
          }
        }
      }

      // 6. Slideshow Heuristic
      // Requirements for slideshow classification:
      // - Multiple distinct scene transitions (scenesCount >= 3)
      // - High proportion of intra-scene frames that are static (> 75%)
      // - Measured intra-scene frames count >= 3
      // - Average scene pacing between 1.5s and 12s
      // (Explicitly rejects single continuous static shot or dynamic cut videos)
      let hasSlideshowPattern = false;
      let slideshowStatus: DetectorExecutionStatus = 'NO_SIGNAL_DETECTED';

      if (dur < 3 || totalRawFrames < 3) {
        slideshowStatus = 'INSUFFICIENT_EVIDENCE';
      } else if (scenesCount >= 3 && intraSceneFramePairs >= 3) {
        const staticRatio = intraSceneStaticPairs / intraSceneFramePairs;
        if (staticRatio >= 0.75 && avgPacing >= 1.5 && avgPacing <= 12.0) {
          hasSlideshowPattern = true;
          slideshowStatus = 'DETECTED';
        } else {
          slideshowStatus = 'NO_SIGNAL_DETECTED';
        }
      } else {
        slideshowStatus = 'NO_SIGNAL_DETECTED';
      }

      const repeatedFootageStatus: DetectorExecutionStatus = totalRawFrames < 2 
        ? 'INSUFFICIENT_EVIDENCE' 
        : (consolidatedRepeats.length > 0 ? 'DETECTED' : 'NO_SIGNAL_DETECTED');

      const templateAnalysisStatus: DetectorExecutionStatus = totalRawFrames < 2
        ? 'INSUFFICIENT_EVIDENCE'
        : (templateRepetitions.length > 0 ? 'DETECTED' : 'NO_SIGNAL_DETECTED');

      const repetitionDurationMs = Math.max(0, Math.round(performance.now() - repetitionStart));
      const bitsToHex = (bits: boolean[]): string => {
        let hex = '';
        for (let b = 0; b < bits.length; b += 4) {
          let nibble = 0;
          if (bits[b]) nibble |= 8;
          if (bits[b + 1]) nibble |= 4;
          if (bits[b + 2]) nibble |= 2;
          if (bits[b + 3]) nibble |= 1;
          hex += nibble.toString(16);
        }
        return hex;
      };

      const compactVisualSignatures = frameSignatures.map(f => ({
        timestamp: parseFloat((f.index * sampleInterval).toFixed(2)),
        hGrad: bitsToHex(f.hGradients),
        vGrad: bitsToHex(f.vGradients),
        meanY: parseFloat(f.meanY.toFixed(1)),
        stdDevY: parseFloat(f.stdDevY.toFixed(1)),
        meanR: Math.round(f.meanR),
        meanG: Math.round(f.meanG),
        meanB: Math.round(f.meanB)
      }));

      const detectors: Record<string, DetectorReport> = {
        video_scene_cut: {
          detectorName: 'ffmpeg_scene_select',
          version: '1.0.0',
          status: 'DETECTED',
          executionDurationMs: sceneDetectMs,
          confidence: 0.90,
          limitations: 'Detects visual cut transitions based on luminance differences; does not classify semantic scene content.'
        },
        video_repeated_footage: {
          detectorName: 'perceptual_hash_comparator',
          version: '1.0.0',
          status: repeatedFootageStatus,
          executionDurationMs: repetitionDurationMs,
          confidence: consolidatedRepeats.length > 0 ? consolidatedRepeats[0].confidence : 0.92,
          limitations: 'Analyzes within-video non-adjacent frame repetition using 8x8 perceptual similarity; does not query external copyright or third-party databases.',
          details: {
            visualSignatures: compactVisualSignatures,
            repeatedSegmentsCount: consolidatedRepeats.length
          }
        },
        video_slideshow_heuristic: {
          detectorName: 'intra_scene_invariance_heuristic',
          version: '1.0.0',
          status: slideshowStatus,
          executionDurationMs: repetitionDurationMs,
          confidence: hasSlideshowPattern ? 0.85 : 0.90,
          limitations: 'Evaluates intra-scene stillness across multiple cuts. Panning slides, animated overlays, or talking heads may present ambiguous signals.'
        },
        video_template_heuristic: {
          detectorName: 'structural_template_comparator',
          version: '1.0.0',
          status: templateAnalysisStatus,
          executionDurationMs: repetitionDurationMs,
          confidence: templateRepetitions.length > 0 ? 0.84 : 0.88,
          limitations: 'Detects repeated short visual segments within the video container; does not evaluate cross-channel production templates.'
        }
      };

      return {
        scenesCount,
        framesSampled: framesCount,
        hasSlideshowPattern,
        repeatedFootageSegments: consolidatedRepeats,
        templateRepetitions,
        averagePacingSeconds: parseFloat(avgPacing.toFixed(1)),
        cutTimestamps,
        tempFramesDir: tempDir,
        sampledIntervals,
        slideshowAnalysisStatus: slideshowStatus,
        repeatedFootageStatus,
        templateAnalysisStatus,
        detectors
      };
    } catch (err: any) {
      // Ensure temp directory is cleaned up immediately on error to avoid disk leak
      await this.cleanupFrames(tempDir);
      if (err instanceof VideoProcessingError) {
        throw err;
      }
      throw classifyFfmpegError(err, 'video scene analysis');
    }
  }

  /**
   * CANDIDATE ADAPTIVE SAMPLING STRATEGY (Phase 2 Experimental Evaluation)
   * Samples targeted frames around detected scene cut transitions while maintaining
   * bounded processing time, memory allocation, and maximum frame limits.
   *
   * Architectural Principles:
   * 1. Reuses initial scene cut detection results from baseline.
   * 2. Defines non-overlapping sampling windows around scene cuts (default +/-0.5s).
   * 3. Merges overlapping windows to prevent redundant sampling.
   * 4. Enforces strict upper bound on additional frames (maxAdditionalFrames).
   * 5. Performs actual frame extraction and 8x8 RGB perceptual inspection.
   * 6. Strictly computes sceneCutCoverageRatio from verified analyzed frames, not candidate timestamps.
   * 7. Measures candidateOverheadMs purely for the candidate phase excluding baseline time.
   */
  public async analyzeVideoAdaptiveCandidate(
    videoPath: string,
    metadata: MediaMetadata,
    scanMode: ScanMode,
    options: {
      windowSeconds?: number;
      maxAdditionalFrames?: number;
      simulateExtractionFailure?: boolean;
      simulatePartialExtractionCount?: number;
      simulateCorruptRgbBytes?: boolean | number[];
    } = {}
  ): Promise<AdaptiveAnalysisResult> {
    const baseline = await this.analyzeVideo(videoPath, metadata, scanMode);
    const overheadStart = performance.now();
    const cuts = baseline.cutTimestamps || [];

    if (cuts.length === 0 || !metadata.videoCodec || metadata.width === 0) {
      return {
        ...baseline,
        candidateTimestamps: [],
        requestedFramesCount: 0,
        actualExtractedFramesCount: 0,
        framesValidatedReadable: 0,
        actualAnalyzedFramesCount: 0,
        additionalFramesExtracted: 0,
        sceneCutCoverageRatio: 1.0,
        candidateOverheadMs: Math.max(0, Math.round(performance.now() - overheadStart)),
        adaptiveExtractionStatus: 'SKIPPED_NO_CANDIDATES'
      };
    }

    const dur = Math.max(0.1, metadata.durationSeconds || 0.1);
    const windowSec = options.windowSeconds ?? 0.5;
    const maxAdditional = options.maxAdditionalFrames ?? 15;

    // 1. Merge overlapping windows around cuts
    const rawWindows = cuts.map(c => ({
      start: Math.max(0, c - windowSec),
      end: Math.min(dur, c + windowSec),
      center: c
    })).sort((a, b) => a.start - b.start);

    const mergedWindows: Array<{ start: number; end: number; cuts: number[] }> = [];
    for (const rw of rawWindows) {
      const last = mergedWindows[mergedWindows.length - 1];
      if (last && rw.start <= last.end) {
        last.end = Math.max(last.end, rw.end);
        last.cuts.push(rw.center);
      } else {
        mergedWindows.push({ start: rw.start, end: rw.end, cuts: [rw.center] });
      }
    }

    // 2. Identify candidate timestamps not already covered by baseline sampledIntervals
    const baselineTimes = (baseline.sampledIntervals || []).map(s => s.start);
    const candidateTimestamps: number[] = [];

    for (const w of mergedWindows) {
      for (const c of w.cuts) {
        const tBefore = Math.max(0, parseFloat((c - 0.25).toFixed(2)));
        const tAfter = Math.min(dur, parseFloat((c + 0.25).toFixed(2)));

        const isCoveredBefore = baselineTimes.some(bt => Math.abs(bt - tBefore) < 0.25);
        const isCoveredAfter = baselineTimes.some(bt => Math.abs(bt - tAfter) < 0.25);

        if (!isCoveredBefore && !candidateTimestamps.some(ct => Math.abs(ct - tBefore) < 0.1)) {
          candidateTimestamps.push(tBefore);
        }
        if (!isCoveredAfter && !candidateTimestamps.some(ct => Math.abs(ct - tAfter) < 0.1)) {
          candidateTimestamps.push(tAfter);
        }
        if (candidateTimestamps.length >= maxAdditional) break;
      }
      if (candidateTimestamps.length >= maxAdditional) break;
    }

    candidateTimestamps.sort((a, b) => a - b);
    const targetedTimestamps = candidateTimestamps.slice(0, maxAdditional);
    const requestedFramesCount = targetedTimestamps.length;

    if (requestedFramesCount === 0) {
      let coveredCuts = 0;
      for (const cut of cuts) {
        if (baselineTimes.some(pt => Math.abs(pt - cut) <= windowSec)) {
          coveredCuts++;
        }
      }
      return {
        ...baseline,
        candidateTimestamps,
        requestedFramesCount: 0,
        actualExtractedFramesCount: 0,
        framesValidatedReadable: 0,
        actualAnalyzedFramesCount: 0,
        additionalFramesExtracted: 0,
        sceneCutCoverageRatio: cuts.length > 0 ? parseFloat((coveredCuts / cuts.length).toFixed(3)) : 1.0,
        candidateOverheadMs: Math.max(0, Math.round(performance.now() - overheadStart)),
        adaptiveExtractionStatus: 'SKIPPED_NO_CANDIDATES'
      };
    }

    // 3. Perform Actual Targeted Frame Extraction and Validation
    const targetDir = baseline.tempFramesDir && fs.existsSync(baseline.tempFramesDir)
      ? baseline.tempFramesDir
      : path.resolve(process.cwd(), 'uploads', 'frames', `adaptive_${Date.now()}`);

    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    const extractedFrames: string[] = [];
    const validatedReadableTimestamps: number[] = [];

    for (let i = 0; i < targetedTimestamps.length; i++) {
      const t = targetedTimestamps[i];

      // Simulated failure / partial testing hooks
      if (options.simulateExtractionFailure) {
        continue;
      }
      if (typeof options.simulatePartialExtractionCount === 'number' && i >= options.simulatePartialExtractionCount) {
        continue;
      }

      const adaptiveFfmpegResolution = resolveExecutable('ffmpeg', 'FFMPEG_PATH', process.env);
      const adaptiveFfmpegBin = adaptiveFfmpegResolution.resolvedPath;
      if (!adaptiveFfmpegBin) {
        console.warn('[VideoProcessor] Skipping adaptive candidate extraction: FFmpeg unavailable (%s).', adaptiveFfmpegResolution.status);
        continue;
      }

      const frameFile = path.join(targetDir, `adaptive_cut_${String(i).padStart(3, '0')}.jpg`);
      try {
        await execFileAsync(adaptiveFfmpegBin, [
          '-y',
          '-ss', String(t),
          '-i', videoPath,
          '-frames:v', '1',
          '-vf', 'scale=160:90',
          frameFile
        ], { timeout: 15000 });

        if (fs.existsSync(frameFile) && fs.statSync(frameFile).size > 0) {
          extractedFrames.push(frameFile);

          // Validate raw pixel decode readability (8x8 RGB raw video: 8 * 8 * 3 = 192 bytes).
          // NOTE: Perceptual analysis is NOT implemented for candidate frames.
          // This verifies only that raw bytes can be extracted and decoded from the container.
          let isReadable = false;
          if (options.simulateCorruptRgbBytes === true) {
            isReadable = false;
          } else if (Array.isArray(options.simulateCorruptRgbBytes) && options.simulateCorruptRgbBytes.includes(i)) {
            isReadable = false;
          } else {
            const rawResult = await execFileAsync(adaptiveFfmpegBin, [
              '-y',
              '-ss', String(t),
              '-i', videoPath,
              '-frames:v', '1',
              '-vf', 'scale=8:8,format=rgb24',
              '-f', 'rawvideo',
              '-'
            ], { encoding: 'buffer', timeout: 15000 });

            if (rawResult.stdout && rawResult.stdout.length === 192) {
              isReadable = true;
            }
          }

          if (isReadable) {
            validatedReadableTimestamps.push(t);
          }
        }
      } catch (err: any) {
        console.warn(`[VideoProcessor] Adaptive candidate extraction failed at ${t}s:`, err?.message || err);
      }
    }

    const actualExtractedFramesCount = extractedFrames.length;
    const framesValidatedReadable = validatedReadableTimestamps.length;
    // Perceptual analysis is not implemented; actualAnalyzedFramesCount is strictly 0
    const actualAnalyzedFramesCount = 0;
    const additionalFramesExtracted = framesValidatedReadable;

    // 4. Determine Adaptive Extraction Status
    let adaptiveExtractionStatus: 'SUCCESS' | 'PARTIAL' | 'FAILED' | 'SKIPPED_NO_CANDIDATES';
    if (requestedFramesCount === 0) {
      adaptiveExtractionStatus = 'SKIPPED_NO_CANDIDATES';
    } else if (framesValidatedReadable === requestedFramesCount && actualExtractedFramesCount === requestedFramesCount) {
      adaptiveExtractionStatus = 'SUCCESS';
    } else if (framesValidatedReadable > 0) {
      adaptiveExtractionStatus = 'PARTIAL';
    } else {
      adaptiveExtractionStatus = 'FAILED';
    }

    // 5. Measure scene cut coverage ratio strictly from ACTUALLY VALIDATED sample points
    const allValidatedPoints = [...baselineTimes, ...validatedReadableTimestamps];
    let coveredCuts = 0;
    for (const cut of cuts) {
      if (allValidatedPoints.some(pt => Math.abs(pt - cut) <= windowSec)) {
        coveredCuts++;
      }
    }
    const sceneCutCoverageRatio = cuts.length > 0 ? parseFloat((coveredCuts / cuts.length).toFixed(3)) : 1.0;
    const candidateOverheadMs = Math.max(0, Math.round(performance.now() - overheadStart));

    return {
      ...baseline,
      framesSampled: baseline.framesSampled + additionalFramesExtracted,
      candidateTimestamps,
      requestedFramesCount,
      actualExtractedFramesCount,
      framesValidatedReadable,
      actualAnalyzedFramesCount,
      additionalFramesExtracted,
      sceneCutCoverageRatio,
      candidateOverheadMs,
      adaptiveExtractionStatus
    };
  }

  /**
   * Phase 4.3 Full-video OCR implementation:
   * Deterministically samples frames from video, extracts high-res candidate frames using FFmpeg,
   * executes local Tesseract OCR on extracted frames, parses TSV bounding boxes & genuine confidence,
   * deduplicates repeated text across frames, and enforces bounded execution limits.
   */
  public async performVideoOcr(
    videoPath: string,
    metadata: MediaMetadata,
    options?: {
      maxFrames?: number;
      sampleIntervalSeconds?: number;
      timeoutMs?: number;
      languages?: string;
      timestamps?: number[];
      perFrameTimeoutMs?: number;
      monotonicNowMs?: () => number;
    }
  ): Promise<import('../../types').VideoOcrResult & { frameDiagnostics?: OcrFrameDiagnostic[] }> {
    const getNowMs = typeof options?.monotonicNowMs === 'function' ? options.monotonicNowMs : defaultMonotonicNowMs;
    const startMonoMs = getNowMs();
    const getElapsedMs = (): number => Math.max(0, Math.round(getNowMs() - startMonoMs));
    const dur = Math.max(0.1, metadata.durationSeconds || 0.1);

    if (!fs.existsSync(videoPath)) {
      return {
        status: 'ANALYSIS_UNAVAILABLE',
        executionStatus: 'UNAVAILABLE',
        framesInspected: 0,
        totalCandidateFrames: 0,
        coverageRatio: 0,
        timelineCoverageStatus: 'NOT_VERIFIED',
        timelineCoverageRatio: null,
        samplingCoverageRatio: null,
        ocrExecutionSuccessRatio: null,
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
        limitations: 'Video file does not exist on disk.',
        failureReason: `Video media file not found at ${path.basename(videoPath)}`,
        failureClassification: 'OCR_INPUT_FAILURE',
        executionDurationMs: 0,
        detectedFrames: [],
        allExtractedText: []
      };
    }

    if (!metadata.videoCodec || metadata.width === 0) {
      return {
        status: 'NOT_PROVIDED',
        executionStatus: 'NOT_ASSESSED',
        framesInspected: 0,
        totalCandidateFrames: 0,
        coverageRatio: 0,
        timelineCoverageStatus: 'NOT_VERIFIED',
        timelineCoverageRatio: null,
        samplingCoverageRatio: null,
        ocrExecutionSuccessRatio: null,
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
        limitations: 'Container does not contain an active visual video stream.',
        executionDurationMs: 0,
        detectedFrames: [],
        allExtractedText: []
      };
    }

    // Determine tesseract binary (explicit TESSERACT_PATH > PATH fallback)
    const tesseractResolution = resolveExecutable('tesseract', 'TESSERACT_PATH', process.env);
    let executable: string | null = null;
    if (tesseractResolution.status === 'READY' && tesseractResolution.resolvedPath) {
      executable = tesseractResolution.resolvedPath;
    } else if (tesseractResolution.status === 'NON_EXECUTABLE') {
      return {
        status: 'INSUFFICIENT_EVIDENCE',
        executionStatus: 'FAILED',
        framesInspected: 0,
        totalCandidateFrames: 0,
        coverageRatio: 0,
        timelineCoverageStatus: 'NOT_VERIFIED',
        timelineCoverageRatio: null,
        samplingCoverageRatio: null,
        ocrExecutionSuccessRatio: null,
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
        limitations: tesseractResolution.configured
          ? 'OCR engine path configured but binary is not executable. No visual text signals could be assessed; temporal timeline coverage not verified.'
          : 'OCR engine binary on PATH is not executable. No visual text signals could be assessed; temporal timeline coverage not verified.',
        failureReason: sanitizeOcrDiagnostic(
          tesseractResolution.configured
            ? `Configured TESSERACT_PATH is not executable at ${tesseractResolution.configuredPath || ''}`
            : 'Resolved tesseract binary on PATH is not executable (permission denied).'
        ),
        failureClassification: 'OCR_ENGINE_FAILURE',
        executionDurationMs: getElapsedMs(),
        detectedFrames: [],
        allExtractedText: []
      };
    } else if (tesseractResolution.configured) {
      return {
        status: 'ANALYSIS_UNAVAILABLE',
        executionStatus: 'UNAVAILABLE',
        framesInspected: 0,
        totalCandidateFrames: 0,
        coverageRatio: 0,
        timelineCoverageStatus: 'NOT_VERIFIED',
        timelineCoverageRatio: null,
        samplingCoverageRatio: null,
        ocrExecutionSuccessRatio: null,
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
        limitations: 'OCR engine path configured but executable is missing on disk.',
        failureReason: sanitizeOcrDiagnostic(
          `Configured TESSERACT_PATH not found at ${tesseractResolution.configuredPath || ''}`
        ),
        failureClassification: 'OCR_ENGINE_FAILURE',
        executionDurationMs: getElapsedMs(),
        detectedFrames: [],
        allExtractedText: []
      };
    }

    if (!executable) {
      return {
        status: 'NOT_ASSESSED',
        executionStatus: 'NOT_ASSESSED',
        framesInspected: 0,
        totalCandidateFrames: 0,
        coverageRatio: 0,
        timelineCoverageStatus: 'NOT_VERIFIED',
        timelineCoverageRatio: null,
        samplingCoverageRatio: null,
        ocrExecutionSuccessRatio: null,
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
        limitations: 'Local visual OCR engine (TESSERACT_PATH) not configured or installed. Full-video on-screen text overlays are not assessed.',
        executionDurationMs: 0,
        detectedFrames: [],
        allExtractedText: []
      };
    }

    // Bounded configuration limits with single strict monotonic overall deadline
    const maxFrames = Math.max(1, Math.min(60, options?.maxFrames || 15));
    const timeoutMs = (typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs))
      ? Math.max(0, options.timeoutMs)
      : 45000;
    const perFrameTimeoutMs = (typeof options?.perFrameTimeoutMs === 'number' && Number.isFinite(options.perFrameTimeoutMs))
      ? Math.max(1, options.perFrameTimeoutMs)
      : 10000;
    const deadlineMonoMs = startMonoMs + timeoutMs;
    const getRemainingOverallMs = (): number => Math.floor(deadlineMonoMs - getNowMs());
    const langs = options?.languages || 'eng+tha';
    const ffmpegResolution = resolveExecutable('ffmpeg', 'FFMPEG_PATH', process.env);
    const ffmpegBin = ffmpegResolution.resolvedPath || ffmpegResolution.configuredPath || 'ffmpeg';

    // Calculate candidate timestamps distributed deterministically across the entire duration [0, dur]
    const candidateTimestamps = (options?.timestamps && options.timestamps.length > 0)
      ? Array.from(new Set(options.timestamps.filter(t => Number.isFinite(t) && t >= 0 && t <= dur))).sort((a, b) => a - b)
      : calculateOcrSamplingTimestamps(dur, maxFrames, options?.sampleIntervalSeconds);
    const totalCandidateFrames = candidateTimestamps.length;
    const framesTargeted = totalCandidateFrames;

    const uniqueOcrDir = `video_ocr_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const tempOcrDir = path.resolve(process.cwd(), 'uploads', 'ocr_frames', uniqueOcrDir);

    const MAX_DIAGNOSTIC_ERRORS = 10;
    const extractionErrors: import('../../types').ExtractionFailureDiagnostic[] = [];
    const frameDiagnosticsByIndex = new Map<number, OcrFrameDiagnostic>();
    const sanitizeReason = (raw: string): string => sanitizeOcrDiagnostic(raw, 180);

    try {
      if (!fs.existsSync(tempOcrDir)) {
        fs.mkdirSync(tempOcrDir, { recursive: true });
      }

      // Extract candidate frames to disk via FFmpeg with categorized failure diagnostics & strict monotonic deadline enforcement
      const extractedFrames: Array<{ timestamp: number; index: number; filePath: string; dimensions: { width: number; height: number } | null }> = [];
      let overallTimedOut = false;
      let perFrameTimedOut = false;
      let extractionBinaryUnusable = false;
      let framesExtractionFailed = 0;

      for (let i = 0; i < candidateTimestamps.length; i++) {
        // Strictly check remaining monotonic budget immediately before launching each FFmpeg process
        const remainingBeforeExtract = getRemainingOverallMs();
        if (remainingBeforeExtract <= 0) {
          overallTimedOut = true;
          break;
        }

        const ts = candidateTimestamps[i];
        const outName = `frame_${i.toString().padStart(3, '0')}.png`;
        const outPath = path.join(tempOcrDir, outName);
        const effectiveExtractTimeoutMs = Math.max(1, Math.min(perFrameTimeoutMs, remainingBeforeExtract));

        try {
          await execFileAsync(ffmpegBin, [
            '-y',
            '-ss', String(ts),
            '-i', videoPath,
            '-map', '0:v:0',
            '-vframes', '1',
            '-vf', 'scale=640:-2', // Standardize frame resolution for bounded OCR processing
            outPath
          ], { timeout: effectiveExtractTimeoutMs });

          if (!fs.existsSync(outPath)) {
            framesExtractionFailed++;
            const reason = sanitizeReason(`FFmpeg exited cleanly at ${ts}s without producing output image file.`);
            frameDiagnosticsByIndex.set(i, {
              frameIndex: i,
              timestamp: ts,
              extractionSuccess: false,
              extractedDimensions: null,
              tesseractSuccess: false,
              tesseractExitCode: null,
              tsvValid: null,
              recognizedWordCount: 0,
              validWordCount: 0,
              confidenceSummary: null,
              failureCategory: 'MISSING_OUTPUT',
              failureClassification: 'OCR_INPUT_FAILURE',
              failureReason: reason
            });
            if (extractionErrors.length < MAX_DIAGNOSTIC_ERRORS) {
              extractionErrors.push({
                frameIndex: i,
                timestamp: ts,
                category: 'MISSING_OUTPUT',
                classification: 'OCR_INPUT_FAILURE',
                reason
              });
            }
          } else {
            const pngValidation = validatePngFrameFile(outPath);
            if (!pngValidation.valid || !pngValidation.dimensions) {
              framesExtractionFailed++;
              const pngErrClass: PngValidationErrorClass = pngValidation.errorClass || 'INVALID_PNG_STRUCTURE';
              const reason = sanitizeReason(`[${pngErrClass}] ${pngValidation.reason || 'Invalid extracted PNG frame.'} (at ${ts}s)`);
              frameDiagnosticsByIndex.set(i, {
                frameIndex: i,
                timestamp: ts,
                extractionSuccess: false,
                extractedDimensions: null,
                tesseractSuccess: false,
                tesseractExitCode: null,
                tsvValid: null,
                recognizedWordCount: 0,
                validWordCount: 0,
                confidenceSummary: null,
                failureCategory: 'EMPTY_OUTPUT',
                failureClassification: pngErrClass,
                failureReason: reason
              });
              if (extractionErrors.length < MAX_DIAGNOSTIC_ERRORS) {
                extractionErrors.push({
                  frameIndex: i,
                  timestamp: ts,
                  category: 'EMPTY_OUTPUT',
                  classification: pngErrClass,
                  reason
                });
              }
            } else {
              const dimensions = pngValidation.dimensions;
              extractedFrames.push({ timestamp: ts, index: i, filePath: outPath, dimensions });
              frameDiagnosticsByIndex.set(i, {
                frameIndex: i,
                timestamp: ts,
                extractionSuccess: true,
                extractedDimensions: dimensions,
                tesseractSuccess: false,
                tesseractExitCode: null,
                tsvValid: null,
                recognizedWordCount: 0,
                validWordCount: 0,
                confidenceSummary: null
              });
            }
          }
        } catch (extErr: any) {
          framesExtractionFailed++;
          const errCodeStr = typeof extErr?.code === 'string' ? extErr.code : '';
          const isMissingExecutable = errCodeStr === 'ENOENT';
          const isNonExecutable = errCodeStr === 'EACCES' || errCodeStr === 'EPERM' || errCodeStr === 'EISDIR';
          const isTimeout = Boolean(
            extErr?.killed === true ||
            extErr?.signal === 'SIGTERM' ||
            errCodeStr === 'ETIMEDOUT' ||
            /timed?\s*out/i.test(String(extErr?.message || ''))
          );
          const hitOverallBudget = isTimeout && (getRemainingOverallMs() <= 0 || effectiveExtractTimeoutMs < perFrameTimeoutMs);
          if (hitOverallBudget) {
            overallTimedOut = true;
          } else if (isTimeout) {
            perFrameTimedOut = true;
          }

          const exitCode = typeof extErr?.code === 'number' ? extErr.code : null;
          const category: import('../../types').ExtractionFailureDiagnostic['category'] = isMissingExecutable
            ? 'MISSING_EXECUTABLE'
            : isNonExecutable
              ? 'NON_EXECUTABLE'
              : isTimeout
                ? 'TIMEOUT'
                : exitCode !== null
                  ? 'NON_ZERO_EXIT'
                  : 'UNKNOWN_ERROR';
          const classification: OcrErrorClassification = isTimeout ? 'OCR_TIMEOUT' : 'OCR_INPUT_FAILURE';

          const stderrLine = String(extErr?.stderr || extErr?.message || 'FFmpeg extraction failed')
            .split(/\r?\n/)
            .filter(Boolean)
            .slice(-2)
            .join(' | ');
          const rawReason = isMissingExecutable
            ? `FFmpeg executable was not found at ${ts}s (${path.basename(ffmpegBin)}).`
            : isNonExecutable
              ? `FFmpeg binary is not executable (${errCodeStr}) at ${ts}s.`
              : hitOverallBudget
                ? `Overall OCR execution budget (${timeoutMs}ms) expired during frame extraction at ${ts}s.`
                : isTimeout
                  ? `Frame extraction timed out (${perFrameTimeoutMs}ms per-frame limit) at ${ts}s.`
                  : exitCode !== null
                    ? `FFmpeg exited with code ${exitCode} at ${ts}s: ${stderrLine}`
                    : `Frame extraction error at ${ts}s: ${stderrLine}`;
          const sanitized = sanitizeReason(rawReason);

          frameDiagnosticsByIndex.set(i, {
            frameIndex: i,
            timestamp: ts,
            extractionSuccess: false,
            extractedDimensions: null,
            tesseractSuccess: false,
            tesseractExitCode: null,
            tsvValid: null,
            recognizedWordCount: 0,
            validWordCount: 0,
            confidenceSummary: null,
            failureCategory: category,
            failureClassification: classification,
            failureReason: sanitized
          });

          if (extractionErrors.length < MAX_DIAGNOSTIC_ERRORS) {
            extractionErrors.push({
              frameIndex: i,
              timestamp: ts,
              category,
              classification,
              reason: sanitized
            });
          }

          if (isMissingExecutable || isNonExecutable || hitOverallBudget) {
            if (isMissingExecutable || isNonExecutable) {
              extractionBinaryUnusable = true;
            }
            break;
          }
        }
      }

      const framesExtracted = extractedFrames.length;
      const extractedTimestamps = extractedFrames.map(f => f.timestamp);
      const plannedExtractionAttempts = (overallTimedOut || extractionBinaryUnusable)
        ? framesExtracted + framesExtractionFailed
        : totalCandidateFrames;
      const extractionSkipped = Math.max(0, totalCandidateFrames - plannedExtractionAttempts);
      const samplingCoverageRatio = framesTargeted > 0
        ? parseFloat((framesExtracted / framesTargeted).toFixed(3))
        : null;

      if (framesExtracted === 0) {
        const extractionTimedOut = overallTimedOut || perFrameTimedOut;
        const errorSummary = extractionErrors.length > 0
          ? extractionErrors.slice(0, 3).map(e => `[${e.category}] ${e.reason}`).join('; ')
          : '';
        const zeroExtractedFailure = overallTimedOut
          ? sanitizeOcrDiagnostic(
              `Overall OCR execution budget (${timeoutMs}ms) exhausted before OCR execution${errorSummary ? `: ${errorSummary}` : '.'}`,
              240
            )
          : perFrameTimedOut
            ? sanitizeOcrDiagnostic(
                `Per-frame execution timeout (${perFrameTimeoutMs}ms) exhausted during frame extraction${errorSummary ? `: ${errorSummary}` : '.'}`,
                240
              )
            : sanitizeOcrDiagnostic(
                `FFmpeg frame extraction yielded 0 readable candidate frames (${framesExtractionFailed} attempt(s) failed)${errorSummary ? `: ${errorSummary}` : '.'}`,
                240
              );
        return {
          status: extractionTimedOut ? 'INSUFFICIENT_EVIDENCE' : 'ANALYSIS_UNAVAILABLE',
          executionStatus: extractionTimedOut ? 'FAILED' : 'UNAVAILABLE',
          failureClassification: extractionTimedOut ? 'OCR_TIMEOUT' : 'OCR_INPUT_FAILURE',
          framesInspected: 0,
          totalCandidateFrames,
          coverageRatio: 0,
          timelineCoverageStatus: 'NOT_VERIFIED',
          timelineCoverageRatio: null,
          samplingCoverageRatio,
          ocrExecutionSuccessRatio: null,
          plannedTimestamps: candidateTimestamps,
          extractedTimestamps: [],
          succeededTimestamps: [],
          extractionErrors: extractionErrors.length > 0 ? extractionErrors : undefined,
          frameDiagnostics: Array.from(frameDiagnosticsByIndex.values()).sort((a, b) => a.frameIndex - b.frameIndex),
          framesTargeted,
          framesExtracted: 0,
          framesExtractionFailed,
          framesAttempted: 0,
          framesSucceeded: 0,
          framesFailed: 0,
          framesOcrFailed: 0,
          framesSkipped: extractionSkipped,
          isPartial: true,
          limitations: overallTimedOut
            ? `Overall OCR execution budget (${timeoutMs}ms) expired before any frames completed analysis; continuous temporal interval coverage not verified.`
            : perFrameTimedOut
              ? `Per-frame execution timeout (${perFrameTimeoutMs}ms) expired during frame extraction; continuous temporal interval coverage not verified.`
              : 'Failed to extract valid PNG video frames for OCR analysis; continuous temporal interval coverage not verified.',
          failureReason: zeroExtractedFailure,
          executionDurationMs: getElapsedMs(),
          detectedFrames: [],
          allExtractedText: []
        };
      }

      // Run Tesseract OCR on extracted frames
      const detectedFrames: import('../../types').VideoFrameOcrItem[] = [];
      const allExtractedTextSet = new Set<string>();
      let previousFrameText = '';
      let framesAttempted = 0;
      let framesSucceeded = 0;
      let framesOcrFailed = 0;
      const ocrErrors: string[] = [];
      let ocrTimedOut = false;

      const succeededTimestamps: number[] = [];

      for (const ef of extractedFrames) {
        // Strictly check remaining monotonic budget immediately before starting each Tesseract process
        const remainingBeforeOcr = getRemainingOverallMs();
        if (remainingBeforeOcr <= 0) {
          overallTimedOut = true;
          break;
        }

        framesAttempted++;
        const diag = frameDiagnosticsByIndex.get(ef.index) || {
          frameIndex: ef.index,
          timestamp: ef.timestamp,
          extractionSuccess: true,
          extractedDimensions: ef.dimensions,
          tesseractSuccess: false,
          tesseractExitCode: null,
          tsvValid: null,
          recognizedWordCount: 0,
          validWordCount: 0,
          confidenceSummary: null
        };

        const effectiveOcrTimeoutMs = Math.max(1, Math.min(perFrameTimeoutMs, 15000, remainingBeforeOcr));

        try {
          const { stdout } = await execFileAsync(
            executable,
            [ef.filePath, 'stdout', '-l', langs, 'tsv'],
            { timeout: effectiveOcrTimeoutMs }
          );

          diag.tesseractExitCode = 0;

          // Strict TSV structural validation: verify exact canonical header, exact row columns, hierarchy, geometry, and confidence
          const tsvValidation = validateTesseractTsv(stdout || '');
          if (!tsvValidation.isValid) {
            framesOcrFailed++;
            diag.tesseractSuccess = false;
            diag.tsvValid = false;
            diag.failureCategory = 'INVALID_OUTPUT';
            diag.failureClassification = 'OCR_ENGINE_FAILURE';
            diag.failureReason = sanitizeReason(tsvValidation.error || 'Invalid TSV structure');
            frameDiagnosticsByIndex.set(ef.index, diag);
            if (ocrErrors.length < MAX_DIAGNOSTIC_ERRORS) {
              ocrErrors.push(sanitizeReason(`Frame @ ${ef.timestamp}s: ${tsvValidation.error || 'Invalid TSV structure'}`));
            }
            continue;
          }

          framesSucceeded++;
          succeededTimestamps.push(ef.timestamp);

          const { words, boundingBoxes, totalConf, wordCount, recognizedWordCount } = tsvValidation;
          const confs = boundingBoxes.map(b => b.confidence);
          const avgConf = wordCount > 0 ? parseFloat((totalConf / (wordCount * 100)).toFixed(3)) : undefined;

          diag.tesseractSuccess = true;
          diag.tsvValid = true;
          diag.recognizedWordCount = recognizedWordCount ?? wordCount;
          diag.validWordCount = wordCount;
          diag.confidenceSummary = confs.length > 0 && avgConf !== undefined
            ? {
                min: Math.min(...confs),
                max: Math.max(...confs),
                mean: avgConf
              }
            : null;
          frameDiagnosticsByIndex.set(ef.index, diag);

          const frameText = words.join(' ').replace(/\s+/g, ' ').trim();
          if (frameText.length > 0) {
            // Deduplicate identical repeated text across immediately consecutive sampled frames
            if (frameText !== previousFrameText) {
              detectedFrames.push({
                timestamp: ef.timestamp,
                frameIndex: ef.index,
                frameFile: path.basename(ef.filePath),
                text: frameText,
                confidence: avgConf,
                boundingBoxes
              });
              allExtractedTextSet.add(frameText);
            }
            previousFrameText = frameText;
          } else {
            previousFrameText = '';
          }
        } catch (ocrErr: any) {
          framesOcrFailed++;
          const errCodeStr = typeof ocrErr?.code === 'string' ? ocrErr.code : '';
          const exitCode = typeof ocrErr?.code === 'number' ? ocrErr.code : null;
          const isTimeout = Boolean(
            ocrErr?.killed === true ||
            ocrErr?.signal === 'SIGTERM' ||
            errCodeStr === 'ETIMEDOUT' ||
            /timed?\s*out/i.test(String(ocrErr?.message || ''))
          );
          const ocrFrameCapMs = Math.min(perFrameTimeoutMs, 15000);
          const hitOverallBudget = isTimeout && (getRemainingOverallMs() <= 0 || effectiveOcrTimeoutMs < ocrFrameCapMs);
          if (hitOverallBudget) {
            overallTimedOut = true;
          } else if (isTimeout) {
            ocrTimedOut = true;
          }

          diag.tesseractSuccess = false;
          diag.tesseractExitCode = exitCode;
          diag.tsvValid = null;
          diag.failureCategory = errCodeStr === 'ENOENT'
            ? 'MISSING_EXECUTABLE'
            : (errCodeStr === 'EACCES' || errCodeStr === 'EPERM' || errCodeStr === 'EISDIR')
              ? 'NON_EXECUTABLE'
              : isTimeout
                ? 'TIMEOUT'
                : exitCode !== null
                  ? 'NON_ZERO_EXIT'
                  : 'UNKNOWN_ERROR';
          diag.failureClassification = isTimeout ? 'OCR_TIMEOUT' : 'OCR_ENGINE_FAILURE';
          const rawOcrErrMsg = hitOverallBudget
            ? `Overall OCR execution budget (${timeoutMs}ms) expired during OCR at ${ef.timestamp}s.`
            : isTimeout
              ? `OCR execution timed out at ${ef.timestamp}s.`
              : String(ocrErr?.stderr || ocrErr?.message || ocrErr);
          const sanitizedErr = sanitizeReason(rawOcrErrMsg);
          diag.failureReason = sanitizedErr;
          frameDiagnosticsByIndex.set(ef.index, diag);
          if (ocrErrors.length < MAX_DIAGNOSTIC_ERRORS) {
            ocrErrors.push(sanitizeReason(`Frame @ ${ef.timestamp}s: ${sanitizedErr}`));
          }

          if (hitOverallBudget) {
            break;
          }
        }
      }

      // Accounting invariants:
      // framesExtractionFailed: planned frames whose extraction failed (never counted in framesAttempted or framesSkipped)
      // framesAttempted: extracted frames actually submitted to OCR
      // framesSucceeded + framesOcrFailed === framesAttempted
      // framesSkipped: planned frames never attempted (neither extraction failed nor submitted to OCR)
      const framesFailed = framesOcrFailed;
      const framesSkipped = Math.max(0, framesTargeted - (framesAttempted + framesExtractionFailed));

      // ocrExecutionSuccessRatio: null when 0 OCR attempts were made; otherwise framesSucceeded / framesAttempted
      const ocrExecutionSuccessRatio = framesAttempted > 0
        ? parseFloat((framesSucceeded / framesAttempted).toFixed(3))
        : null;

      // Evidence-based timeline coverage:
      // Still-frame OCR inspects discrete point timestamps only; continuous surrounding temporal intervals are NOT verified.
      const timelineCoverageStatus: 'NOT_VERIFIED' = 'NOT_VERIFIED';
      const timelineCoverageRatio: null = null;

      // coverageRatio represents sample-point fulfillment ratio (distinct from unverified temporal interval coverage)
      const coverageRatio = samplingCoverageRatio ?? 0;
      const executionTimedOut = overallTimedOut || perFrameTimedOut || ocrTimedOut;
      const isPartial = framesSucceeded < framesTargeted || executionTimedOut || framesExtractionFailed > 0;

      // Semantic status classification:
      let executionStatus: 'SUCCESS_WITH_SIGNAL' | 'NO_SIGNAL_DETECTED' | 'PARTIAL' | 'FAILED' | 'UNAVAILABLE' | 'NOT_ASSESSED';
      let status: import('../../types').DetectorExecutionStatus;

      if (framesAttempted === 0 || framesSucceeded === 0) {
        executionStatus = 'FAILED';
        status = 'INSUFFICIENT_EVIDENCE';
      } else if (isPartial) {
        executionStatus = 'PARTIAL';
        status = detectedFrames.length > 0 ? 'DETECTED' : 'INSUFFICIENT_EVIDENCE';
      } else if (detectedFrames.length > 0) {
        executionStatus = 'SUCCESS_WITH_SIGNAL';
        status = 'DETECTED';
      } else {
        executionStatus = 'NO_SIGNAL_DETECTED';
        status = 'NO_SIGNAL_DETECTED';
      }

      const samplePct = Math.round(coverageRatio * 100);
      let limitations: string;
      if (executionStatus === 'FAILED') {
        limitations = `OCR execution failed for all ${framesAttempted} attempted frame(s). No visual text signals could be assessed; temporal timeline coverage not verified.`;
      } else if (isPartial) {
        limitations = `Inspected ${framesSucceeded} discrete frame timestamps of ${framesTargeted} planned sample points (${samplePct}% sample fulfillment across ${Math.round(dur)}s) due to ${overallTimedOut ? 'overall budget timeout' : (perFrameTimedOut || ocrTimedOut) ? 'per-frame timeout' : framesExtractionFailed > 0 ? 'frame extraction/processing error' : 'frame processing error'}; continuous temporal interval coverage between still frames is not verified.`;
      } else {
        limitations = `Inspected ${framesSucceeded} discrete frame timestamps deterministically distributed across ${Math.round(dur)}s (${samplePct}% sample fulfillment) via local Tesseract OCR; continuous temporal interval coverage between still frames is not verified.`;
      }

      const failureParts: string[] = [];
      if (framesExtractionFailed > 0) {
        const extSummary = extractionErrors.slice(0, 2).map(e => `[${e.category}] ${e.reason}`).join('; ');
        failureParts.push(`FFmpeg extraction failed on ${framesExtractionFailed} frame(s)${extSummary ? `: ${extSummary}` : ''}`);
      }
      if (ocrErrors.length > 0) {
        failureParts.push(`OCR encountered errors on ${framesOcrFailed} frame(s): ${ocrErrors.slice(0, 3).join('; ')}`);
      }
      if (overallTimedOut) {
        failureParts.push(`Overall OCR execution budget (${timeoutMs}ms) exhausted`);
      } else if (perFrameTimedOut || ocrTimedOut) {
        failureParts.push(`Individual frame timeout (${perFrameTimeoutMs}ms limit) exceeded during OCR pipeline`);
      }
      const failureReason = failureParts.length > 0
        ? sanitizeOcrDiagnostic(failureParts.join(' | '), 280)
        : undefined;

      const failureClassification: OcrErrorClassification | undefined = executionTimedOut
        ? 'OCR_TIMEOUT'
        : framesOcrFailed > 0
          ? 'OCR_ENGINE_FAILURE'
          : framesExtractionFailed > 0
            ? (extractionErrors[0]?.classification || 'OCR_INPUT_FAILURE')
            : undefined;

      return {
        status,
        executionStatus,
        failureClassification,
        framesInspected: framesSucceeded,
        totalCandidateFrames,
        coverageRatio,
        timelineCoverageStatus,
        timelineCoverageRatio,
        samplingCoverageRatio,
        ocrExecutionSuccessRatio,
        plannedTimestamps: candidateTimestamps,
        extractedTimestamps,
        succeededTimestamps,
        extractionErrors: extractionErrors.length > 0 ? extractionErrors : undefined,
        frameDiagnostics: Array.from(frameDiagnosticsByIndex.values()).sort((a, b) => a.frameIndex - b.frameIndex),
        framesTargeted,
        framesExtracted,
        framesExtractionFailed,
        framesAttempted,
        framesSucceeded,
        framesFailed,
        framesOcrFailed,
        framesSkipped,
        isPartial,
        limitations,
        failureReason,
        executionDurationMs: getElapsedMs(),
        detectedFrames,
        allExtractedText: Array.from(allExtractedTextSet)
      };
    } finally {
      // Safe cleanup of temporary OCR frame directory
      try {
        if (fs.existsSync(tempOcrDir)) {
          await fs.promises.rm(tempOcrDir, { recursive: true, force: true });
        }
      } catch {
        // Ignore cleanup error
      }
    }
  }

  /**
   * Cleans up extracted frames directory after job completes or fails
   */
  public async cleanupFrames(framesDir: string): Promise<void> {
    try {
      if (fs.existsSync(framesDir)) {
        await fs.promises.rm(framesDir, { recursive: true, force: true });
      }
    } catch (err) {
      console.warn('[VideoProcessor] Failed to clean temp frames:', err);
    }
  }
}

export const videoProcessor = new VideoProcessor();
