import {
  PolicyIntegrityStatus,
  PolicyManifest,
  PolicyVersionRecord,
} from '../../types';
import { computeSha256Hex, stableSerialize } from './fingerprintIntegrity';
import { validateSafeCategoryFormula } from './safeFormulaEvaluator';

export class PolicyManifestIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyManifestIntegrityError';
    Object.setPrototypeOf(this, PolicyManifestIntegrityError.prototype);
  }
}

export function serializeCanonicalPolicyManifest(manifest: PolicyManifest): string {
  return stableSerialize(manifest);
}

export function computePolicySnapshotChecksum(manifest: PolicyManifest): string {
  return computeSha256Hex(manifest);
}

export function isValidAspectRatioSpec(aspect: unknown): boolean {
  if (typeof aspect !== 'string') return false;
  const trimmed = aspect.trim();
  const match = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/.exec(trimmed);
  if (!match) return false;
  const w = Number(match[1]);
  const h = Number(match[2]);
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0;
}

function isStringArray(val: unknown): val is string[] {
  return Array.isArray(val) && val.every((item) => typeof item === 'string');
}

export function validatePolicyManifestStructure(
  manifest: unknown
): { valid: boolean; reason?: string } {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { valid: false, reason: 'Policy manifest must be a plain object.' };
  }
  const m = manifest as Partial<PolicyManifest>;

  if (typeof m.policyVersion !== 'string' || !m.policyVersion.trim()) {
    return { valid: false, reason: 'Policy manifest missing policyVersion.' };
  }
  if (typeof m.policySchemaVersion !== 'string' || !m.policySchemaVersion.trim()) {
    return { valid: false, reason: 'Policy manifest missing policySchemaVersion.' };
  }
  if (typeof m.authoritativeDisclaimer !== 'string' || !m.authoritativeDisclaimer.trim()) {
    return { valid: false, reason: 'Policy manifest missing authoritativeDisclaimer.' };
  }
  if (!isStringArray(m.evidenceDomains) || m.evidenceDomains.length === 0) {
    return { valid: false, reason: 'Policy manifest missing evidenceDomains.' };
  }
  if (!m.detectorMappings || typeof m.detectorMappings !== 'object' || Array.isArray(m.detectorMappings)) {
    return { valid: false, reason: 'Policy manifest missing detectorMappings.' };
  }
  for (const [key, aliases] of Object.entries(m.detectorMappings)) {
    if (!key || !isStringArray(aliases)) {
      return { valid: false, reason: `Invalid detectorMappings entry for '${key}'.` };
    }
  }
  if (!isStringArray(m.riskSignalDetectors)) {
    return { valid: false, reason: 'Policy manifest missing riskSignalDetectors array.' };
  }

  const rules = m.rules;
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) {
    return { valid: false, reason: 'Policy manifest missing rules object.' };
  }

  if (
    typeof rules.extendedSilenceThresholdSeconds !== 'number' ||
    !Number.isFinite(rules.extendedSilenceThresholdSeconds) ||
    rules.extendedSilenceThresholdSeconds < 0
  ) {
    return { valid: false, reason: 'Invalid rules.extendedSilenceThresholdSeconds.' };
  }
  if (
    typeof rules.silentAudioRatioThreshold !== 'number' ||
    !Number.isFinite(rules.silentAudioRatioThreshold) ||
    rules.silentAudioRatioThreshold < 0 ||
    rules.silentAudioRatioThreshold > 1
  ) {
    return { valid: false, reason: 'Invalid rules.silentAudioRatioThreshold.' };
  }
  if (!isStringArray(rules.titleClickbaitTriggers)) {
    return { valid: false, reason: 'Invalid rules.titleClickbaitTriggers.' };
  }
  if (!isStringArray(rules.commercialKeywords)) {
    return { valid: false, reason: 'Invalid rules.commercialKeywords.' };
  }
  if (!isStringArray(rules.commercialDisclosureTerms)) {
    return { valid: false, reason: 'Invalid rules.commercialDisclosureTerms.' };
  }
  if (
    typeof rules.thumbnailMaxFileSizeBytes !== 'number' ||
    !Number.isFinite(rules.thumbnailMaxFileSizeBytes) ||
    rules.thumbnailMaxFileSizeBytes <= 0
  ) {
    return { valid: false, reason: 'Invalid rules.thumbnailMaxFileSizeBytes.' };
  }
  if (!isValidAspectRatioSpec(rules.thumbnailStandardAspect)) {
    return { valid: false, reason: 'Invalid rules.thumbnailStandardAspect.' };
  }

  const orc = rules.overallRiskCriteria;
  if (!orc || typeof orc !== 'object' || Array.isArray(orc)) {
    return { valid: false, reason: 'Missing rules.overallRiskCriteria.' };
  }
  if (
    typeof orc.highWarningsMinCount !== 'number' ||
    !Number.isFinite(orc.highWarningsMinCount) ||
    orc.highWarningsMinCount < 1
  ) {
    return { valid: false, reason: 'Invalid rules.overallRiskCriteria.highWarningsMinCount.' };
  }
  if (
    typeof orc.warningsHighRiskMinCount !== 'number' ||
    !Number.isFinite(orc.warningsHighRiskMinCount) ||
    orc.warningsHighRiskMinCount < 1
  ) {
    return { valid: false, reason: 'Invalid rules.overallRiskCriteria.warningsHighRiskMinCount.' };
  }
  if (
    typeof orc.reusedContentHighRiskMinRatio !== 'number' ||
    !Number.isFinite(orc.reusedContentHighRiskMinRatio) ||
    orc.reusedContentHighRiskMinRatio < 0
  ) {
    return { valid: false, reason: 'Invalid rules.overallRiskCriteria.reusedContentHighRiskMinRatio.' };
  }
  if (typeof orc.coreAnalyzerFailurePreventsLowRisk !== 'boolean') {
    return { valid: false, reason: 'Invalid rules.overallRiskCriteria.coreAnalyzerFailurePreventsLowRisk.' };
  }

  const formulas = rules.categoryScoringFormulas;
  if (!formulas || typeof formulas !== 'object' || Array.isArray(formulas)) {
    return { valid: false, reason: 'Missing rules.categoryScoringFormulas.' };
  }
  for (const key of ['yppMonetization', 'videoMonetization', 'advertiserFriendly', 'copyrightSignals'] as const) {
    const val = validateSafeCategoryFormula(formulas[key]);
    if (!val.valid) {
      return { valid: false, reason: `Invalid rules.categoryScoringFormulas.${key}: ${val.error}` };
    }
  }

  const rescan = rules.rescanVerification;
  if (!rescan || typeof rescan !== 'object' || Array.isArray(rescan)) {
    return { valid: false, reason: 'Missing rules.rescanVerification.' };
  }
  if (
    typeof rescan.requireSameMediaIdentityForUnmodifiedResolution !== 'boolean' ||
    typeof rescan.requireRiskSignalDetectorsNoSignalDetected !== 'boolean'
  ) {
    return { valid: false, reason: 'Invalid boolean flags in rules.rescanVerification.' };
  }
  if (
    rescan.unassessedOriginalContributionRatio !== null &&
    (typeof rescan.unassessedOriginalContributionRatio !== 'number' ||
      !Number.isFinite(rescan.unassessedOriginalContributionRatio) ||
      rescan.unassessedOriginalContributionRatio < 0 ||
      rescan.unassessedOriginalContributionRatio > 100)
  ) {
    return { valid: false, reason: 'Invalid rules.rescanVerification.unassessedOriginalContributionRatio.' };
  }
  if (
    rescan.unassessedTransformationScore !== null &&
    (typeof rescan.unassessedTransformationScore !== 'number' ||
      !Number.isFinite(rescan.unassessedTransformationScore) ||
      rescan.unassessedTransformationScore < 0 ||
      rescan.unassessedTransformationScore > 100)
  ) {
    return { valid: false, reason: 'Invalid rules.rescanVerification.unassessedTransformationScore.' };
  }

  const ctx = rules.contextAnalyzer;
  if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx)) {
    return { valid: false, reason: 'Missing rules.contextAnalyzer.' };
  }
  if (!Array.isArray(ctx.sensitiveTerms)) {
    return { valid: false, reason: 'Invalid rules.contextAnalyzer.sensitiveTerms.' };
  }
  for (const entry of ctx.sensitiveTerms) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof entry.term !== 'string' ||
      !entry.term.trim() ||
      typeof entry.category !== 'string' ||
      !entry.category.trim() ||
      (entry.baseSeverity !== 'warning' && entry.baseSeverity !== 'high') ||
      !isStringArray(entry.contextPermitted)
    ) {
      return { valid: false, reason: 'Invalid sensitiveTerms entry in rules.contextAnalyzer.' };
    }
  }
  if (!isStringArray(ctx.inferredContexts) || ctx.inferredContexts.length === 0) {
    return { valid: false, reason: 'Invalid rules.contextAnalyzer.inferredContexts.' };
  }

  return { valid: true };
}

export function verifyPolicyVersionIntegrity(
  record: Pick<PolicyVersionRecord, 'versionId' | 'schemaVersion' | 'manifest' | 'snapshotChecksum'>
): {
  integrityVerified: boolean;
  integrityStatus: PolicyIntegrityStatus;
  integrityReason?: string;
} {
  const stored = typeof record.snapshotChecksum === 'string' ? record.snapshotChecksum.trim().toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(stored)) {
    return {
      integrityVerified: false,
      integrityStatus: 'CHECKSUM_MISMATCH',
      integrityReason: 'Stored policy snapshot checksum is missing or invalid SHA-256 hex.',
    };
  }
  if (!record.manifest || typeof record.manifest !== 'object') {
    return {
      integrityVerified: false,
      integrityStatus: 'CHECKSUM_MISMATCH',
      integrityReason: 'Stored policy manifest payload is missing or malformed.',
    };
  }
  if (record.manifest.policyVersion !== record.versionId || record.manifest.policySchemaVersion !== record.schemaVersion) {
    return {
      integrityVerified: false,
      integrityStatus: 'CHECKSUM_MISMATCH',
      integrityReason: 'Policy manifest version metadata does not match persisted version record.',
    };
  }
  const computed = computePolicySnapshotChecksum(record.manifest);
  if (computed !== stored) {
    return {
      integrityVerified: false,
      integrityStatus: 'CHECKSUM_MISMATCH',
      integrityReason: 'Policy snapshot checksum mismatch against stored canonical manifest.',
    };
  }
  const structure = validatePolicyManifestStructure(record.manifest);
  if (!structure.valid) {
    return {
      integrityVerified: false,
      integrityStatus: 'CHECKSUM_MISMATCH',
      integrityReason: `Policy manifest structure invalid: ${structure.reason}`,
    };
  }
  return {
    integrityVerified: true,
    integrityStatus: 'VERIFIED',
  };
}
