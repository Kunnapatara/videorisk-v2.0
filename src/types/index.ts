export type RiskLevel = 'LOW_RISK' | 'NEEDS_REVIEW' | 'HIGH_RISK';

export type JobStatus = 
  | 'QUEUED'
  | 'INSPECTING'
  | 'PROCESSING_AUDIO'
  | 'PROCESSING_VIDEO'
  | 'BUILDING_EVIDENCE'
  | 'MAPPING_POLICY'
  | 'BUILDING_REPORT'
  | 'COMPLETED'
  | 'FAILED'
  | 'CLEANUP_PENDING';

export type ScanStage = 
  | 'Upload'
  | 'Media inspection'
  | 'Audio & transcript'
  | 'Scene analysis'
  | 'Visual evidence'
  | 'Policy analysis'
  | 'Risk report';

export type ScanMode = 'standard' | 'deep';

export type EvidenceDomain = 
  | 'video_audio' 
  | 'title' 
  | 'description_tags' 
  | 'thumbnail' 
  | 'channel_context';

export type DomainAssessmentStatus = 
  | 'POTENTIAL_RISK_DETECTED'
  | 'REVIEW_RECOMMENDED'
  | 'NO_MAJOR_RISK_SIGNALS_DETECTED'
  | 'INSUFFICIENT_EVIDENCE'
  | 'NOT_ASSESSED'
  | 'ANALYSIS_UNAVAILABLE'
  | 'NOT_PROVIDED';

export type DetectorExecutionStatus = 
  | 'DETECTED'
  | 'NO_SIGNAL_DETECTED'
  | 'INSUFFICIENT_EVIDENCE'
  | 'NOT_ASSESSED'
  | 'ANALYSIS_UNAVAILABLE'
  | 'NOT_PROVIDED';

export interface DetectorReport {
  detectorName: string;
  version: string;
  status: DetectorExecutionStatus;
  executionDurationMs: number;
  evidenceReferences?: string[];
  confidence?: number | null;
  limitations?: string;
  failureReason?: string;
  details?: Record<string, any>;
  // Phase 4–5 Detector Execution Contract extensions
  executionStatus?: 'SUCCESS' | 'SUCCESS_WITH_SIGNAL' | 'NO_SIGNAL_DETECTED' | 'PARTIAL' | 'UNAVAILABLE' | 'FAILED' | 'SKIPPED' | DetectorExecutionStatus;
  provenance?: {
    detectorName: string;
    engine?: string;
    version?: string;
    sourceFile?: string;
    method?: string;
  };
  coverage?: {
    expectedScope?: string;
    inspectedScope?: string;
    coverageRatio?: number;
    partialReason?: string;
    limitsReached?: string[];
  };
}

export type EvidenceStatus = 'VERIFIED' | 'OBSERVED' | 'INSUFFICIENT_EVIDENCE' | 'NOT_ASSESSED';

export type ConfidenceLevel = 'HIGH' | 'MEDIUM' | 'LOW' | 'UNKNOWN';

export type UncertaintyReason = 
  | 'INSUFFICIENT_EVIDENCE'
  | 'MISSING_TRANSCRIPT'
  | 'FAILED_FRAME_ANALYSIS'
  | 'AMBIGUOUS_CONTEXT'
  | 'ANALYZER_UNAVAILABLE'
  | 'CONFLICTING_EVIDENCE'
  | 'NONE';

export interface MediaMetadata {
  filename: string;
  originalSize: number;
  durationSeconds: number;
  width: number;
  height: number;
  resolutionLabel: string;
  fps: number;
  hasAudio: boolean;
  audioCodec?: string;
  videoCodec?: string;
  isProxyUsed: boolean;
  sha256?: string;
}

export type EvidenceCategory = 
  | 'reused_content'
  | 'original_contribution'
  | 'inauthentic_pattern'
  | 'ai_disclosure'
  | 'advertiser_friendly'
  | 'community_guidelines'
  | 'metadata_coherence'
  | 'thumbnail_integrity';

export type EvidenceSeverity = 'info' | 'warning' | 'high';

export interface EvidenceItem {
  id: string;
  scanId: string;
  domain: EvidenceDomain;
  timestampStart: number;
  timestampEnd: number;
  timestampLabel: string;
  assetLocation?: string; // e.g. "01:24", "Title", "Description: line 3", "Thumbnail top-right"
  type: string;
  category: EvidenceCategory;
  severity: EvidenceSeverity;
  confidence?: number | null; // 0 to 1, or null when missing/unavailable
  confidenceLevel: ConfidenceLevel;
  uncertaintyReason?: UncertaintyReason;
  evidenceStatus?: EvidenceStatus;
  provenance: string; // Extraction method / analyzer source (e.g. "ffmpeg:silencedetect", "nlp:metadata_compare")
  source: string;
  label: string;
  details: string;
  contextualInterpretation?: string;
  limitations?: string;
  recommendedAction?: string;
  frameThumbnailUrl?: string;
}

export interface TopIssue {
  id: string;
  domain: EvidenceDomain;
  type?: string;
  what: string;
  where: string;
  why: string;
  fix: string;
  evidence: string;
  context: string;
  recommendedAction: string;
  confidence: ConfidenceLevel;
  limitations: string;
  severity: EvidenceSeverity;
  policyArea: string;
  category: EvidenceCategory;
  timestampSeconds: number;
}

export interface RiskCategorySummary {
  status: RiskLevel;
  score: number; // 0-100 (lower score = lower risk)
  label: string;
  explanation: string;
}

export type PolicyImpact = 
  | 'High Scrutiny' 
  | 'Moderate Concern' 
  | 'Standard Baseline' 
  | 'No Direct Issues Detected' 
  | 'Insufficient Evidence' 
  | 'Not Assessed' 
  | 'Compliant';

export interface PolicyConnection {
  policyName: string;
  category: EvidenceCategory;
  impact: PolicyImpact;
  signalsCount: number;
  description: string;
  evidenceStatus?: EvidenceStatus;
  notes?: string;
}

export interface DomainReport {
  domain: EvidenceDomain;
  domainLabel: string;
  status: DomainAssessmentStatus;
  summary: string;
  findingsCount: number;
  confidence: ConfidenceLevel;
  limitations: string;
  details?: Record<string, any>;
}

export interface ThumbnailMetadata {
  filename: string;
  originalSize: number;
  width: number;
  height: number;
  aspectRatio: string;
  isStandardAspect: boolean; // 16:9 check
  format: string;
  meanLuminance: number | null; // null if unmeasured or measurement failed
  hasHighContrastText?: boolean | null;
  hasSensationalElements?: boolean | null;
  visualAnalysisStatus?: DomainAssessmentStatus;
  ocrAnalysisStatus?: DetectorExecutionStatus | DomainAssessmentStatus;
  contrastAnalysisStatus?: DetectorExecutionStatus | DomainAssessmentStatus;
  extractedText?: string | null;
  textDensityRatio?: number | null;
  notes?: string;
  detectors?: Record<string, DetectorReport>;
  ocrBoundingBoxes?: OcrBoundingBox[];
}

export interface OcrBoundingBox {
  text: string;
  confidence: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface VideoFrameOcrItem {
  timestamp: number;
  frameIndex: number;
  frameFile: string;
  text: string;
  confidence?: number | null;
  boundingBoxes: OcrBoundingBox[];
}

export type PngValidationErrorClass =
  | 'INVALID_PNG_STRUCTURE'
  | 'PNG_CRC_FAILURE'
  | 'PNG_DECOMPRESSION_FAILURE';

export type OcrErrorClassification =
  | PngValidationErrorClass
  | 'OCR_INPUT_FAILURE'
  | 'OCR_ENGINE_FAILURE'
  | 'OCR_TIMEOUT';

export interface ExtractionFailureDiagnostic {
  frameIndex: number;
  timestamp: number;
  category:
    | 'MISSING_EXECUTABLE'
    | 'NON_EXECUTABLE'
    | 'TIMEOUT'
    | 'NON_ZERO_EXIT'
    | 'MISSING_OUTPUT'
    | 'EMPTY_OUTPUT'
    | 'UNKNOWN_ERROR';
  classification?: OcrErrorClassification;
  reason: string;
}

export interface VideoOcrResult {
  status: DetectorExecutionStatus;
  framesInspected: number;
  totalCandidateFrames: number;
  coverageRatio: number;
  limitations: string;
  failureReason?: string;
  failureClassification?: OcrErrorClassification;
  executionDurationMs: number;
  detectedFrames: VideoFrameOcrItem[];
  allExtractedText: string[];
  // Granular timeline and execution metrics
  executionStatus?: 'SUCCESS_WITH_SIGNAL' | 'NO_SIGNAL_DETECTED' | 'PARTIAL' | 'FAILED' | 'UNAVAILABLE' | 'NOT_ASSESSED';
  timelineCoverageStatus?: 'NOT_VERIFIED' | 'VERIFIED';
  timelineCoverageRatio?: number | null;
  samplingCoverageRatio?: number | null;
  ocrExecutionSuccessRatio?: number | null;
  plannedTimestamps?: number[];
  extractedTimestamps?: number[];
  succeededTimestamps?: number[];
  extractionErrors?: ExtractionFailureDiagnostic[];
  framesTargeted?: number;
  framesExtracted?: number;
  framesExtractionFailed?: number;
  framesAttempted?: number;
  framesSucceeded?: number;
  framesFailed?: number;
  framesOcrFailed?: number;
  framesSkipped?: number;
  isPartial?: boolean;
}

export interface ChannelContextProfile {
  id: string;
  userId: string;
  version: number;
  channelTopic: string; // e.g., "Technology Analysis", "Gaming & Commentary", "History & Documentary"
  contentType: 'commentary' | 'documentary' | 'educational' | 'gaming' | 'satire' | 'news' | 'creative' | 'mixed';
  productionWorkflow: string; // Details on original voice, original recording, scripted commentary
  thirdPartyFootageUsage: 'none' | 'licensed_stock' | 'fair_use_commentary' | 'gameplay' | 'public_domain' | 'frequent_clips';
  originalVoiceNarration: 'always' | 'mostly' | 'sometimes' | 'rarely' | 'none';
  aiAssistedContent: boolean;
  aiDisclosureDetails?: string;
  typicalSources: string;
  updatedAt: string;
}

export type CrossVideoPatternType = 
  | 'exact_repeated_title'
  | 'series_title_template'
  | 'repeated_description'
  | 'title_content_mismatch'
  | 'recurring_metadata_coherence'
  | 'repeated_reused_signal'
  | 'recurring_silence'
  | 'consistent_originality'
  | 'cross_video_repeated_footage'
  | 'repeated_intro_outro'
  | 'repeated_audio_pattern'
  | 'repeated_tags';

export interface CrossVideoPattern {
  id: string;
  patternType: CrossVideoPatternType | string;
  label: string;
  severity: 'info' | 'warning' | 'high';
  sampleSize: number;
  affectedScansCount: number;
  frequency: number;
  evidenceReferences?: string[];
  explanation: string;
  recommendation: string;
  confidence?: ConfidenceLevel;
  limitations?: string;
  disclaimer: string;
  // Prompt Set 4 enhancements:
  distinctVideosCount?: number;
  distinctOccurrencesCount?: number;
  sourceScanIds?: string[];
  occurrenceIntervals?: Array<{
    scanId: string;
    videoTitle?: string;
    timestampStart: number;
    timestampEnd: number;
    timestampLabel: string;
    evidenceId?: string;
  }>;
  firstObservedAt?: string;
  lastObservedAt?: string;
  algorithmVersion?: string;
  measurementDetails?: Record<string, any>;
  patternStatus?: 'OBSERVED' | 'VERIFIED' | 'UNVERIFIED' | 'RESOLVED' | 'INCONCLUSIVE';
  evidenceStrength?: 'STRONG' | 'MODERATE' | 'HEURISTIC' | 'DESCRIPTIVE';
  whatObserved?: string;
  whatEstablished?: string;
  whatRemainsUnknown?: string;
  recommendedAction?: string;
}

export type CrossVideoComparisonType = 
  | 'visual_segment'
  | 'visual_frame'
  | 'intro_outro'
  | 'static_template'
  | 'audio_spectral'
  | 'audio_repetition'
  | 'metadata_parity'
  | 'series_branding';

export type CrossVideoComparisonStatus = 
  | 'MATCH_CONFIRMED'
  | 'SIMILAR_INCONCLUSIVE'
  | 'NO_MATCH'
  | 'UNAVAILABLE_MISSING_EVIDENCE'
  | 'UNVERIFIED';

export interface CrossVideoComparisonItem {
  id: string;
  type: CrossVideoComparisonType;
  scanIdA: string;
  scanIdB: string;
  videoTitleA?: string;
  videoTitleB?: string;
  evidenceRefA?: string;
  evidenceRefB?: string;
  intervalA?: { start: number; end: number; label: string };
  intervalB?: { start: number; end: number; label: string };
  algorithm: string;
  algorithmVersion: string;
  decisionThreshold: number;
  measuredSimilarity: number;
  status: CrossVideoComparisonStatus;
  evidenceStrength: 'STRONG' | 'MODERATE' | 'HEURISTIC' | 'DESCRIPTIVE';
  limitations: string;
  explanation: string;
  createdAt: string;
}

export type TemporalPatternStatus = 
  | 'NEWLY_OBSERVED'
  | 'PERSISTING'
  | 'RESOLVED_WITH_EVIDENCE'
  | 'CHANGE_NOT_VERIFIED'
  | 'COMPARISON_UNAVAILABLE';

export interface TemporalPatternItem {
  patternId: string;
  patternType: string;
  label: string;
  priorScanId: string;
  latestScanId: string;
  status: TemporalPatternStatus;
  priorEvidenceRef?: string;
  latestEvidenceRef?: string;
  priorTimestamp?: string;
  latestTimestamp?: string;
  reason: string;
  detectorVersionMatch: boolean;
  mediaIdentityMatch?: boolean;
}

export interface TemporalAnalysisResult {
  scopeId: string;
  priorScanId: string;
  latestScanId: string;
  priorMediaSha256?: string;
  latestMediaSha256?: string;
  isIdenticalMedia: boolean;
  temporalPatterns: TemporalPatternItem[];
  summary: string;
  limitations: string;
}

export interface StoredVisualSignature {
  timestamp: number;
  hGrad: string; // 56 bits hex
  vGrad: string; // 56 bits hex
  meanY: number;
  stdDevY: number;
  meanR: number;
  meanG: number;
  meanB: number;
}

export interface StoredAudioSignature {
  sec: number;
  duration: number;
  rms: number;
  zcr: number;
  spectralProfile: number[]; // 16 subbands
}

export type ChannelIntelligenceCoverageStatus = 
  | 'AVAILABLE' 
  | 'NOT_AVAILABLE' 
  | 'INSUFFICIENT_EVIDENCE' 
  | 'NOT_ASSESSED';

export interface ChannelCoverageReport {
  titleMetadata: ChannelIntelligenceCoverageStatus;
  introOutro: ChannelIntelligenceCoverageStatus;
  crossVideoFootage: ChannelIntelligenceCoverageStatus;
  audioPatterns: ChannelIntelligenceCoverageStatus;
  originalContribution: ChannelIntelligenceCoverageStatus;
}

export interface ChannelCoverageDetail {
  status: ChannelIntelligenceCoverageStatus;
  reason: string;
  dataRequirements?: string;
}

export interface ChannelIntelligenceRecord {
  id: string;
  userId: string;
  scopeId: string; // e.g. userId or channelProfileId
  version: number;
  status: 'COMPLETED' | 'INSUFFICIENT_DATA' | 'FAILED' | 'STALE';
  sampleSize: number;
  sourceScanIds: string[];
  sourceVideoIdentities: Array<{
    scanId: string;
    videoTitle: string;
    videoFilename: string;
    sha256?: string;
    durationSeconds?: number;
    createdAt?: string;
  }>;
  patterns: CrossVideoPattern[];
  crossVideoComparisons?: CrossVideoComparisonItem[];
  temporalAnalysis?: TemporalAnalysisResult | null;
  coverage: ChannelCoverageReport;
  coverageDetails?: Record<keyof ChannelCoverageReport, ChannelCoverageDetail>;
  disclaimer: string;
  mandatoryCoverageStatement: string;
  limitations?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChannelPatternsResponse {
  id?: string;
  version?: number;
  status?: string;
  sampleSize: number;
  patterns: CrossVideoPattern[];
  crossVideoComparisons?: CrossVideoComparisonItem[];
  temporalAnalysis?: TemporalAnalysisResult | null;
  sourceVideoIdentities?: Array<{
    scanId: string;
    videoTitle: string;
    videoFilename: string;
    sha256?: string;
    durationSeconds?: number;
  }>;
  coverage: ChannelCoverageReport;
  coverageDetails?: Record<keyof ChannelCoverageReport, ChannelCoverageDetail>;
  disclaimer: string;
  mandatoryCoverageStatement: string;
  limitations?: string;
  updatedAt?: string;
}

export interface RiskReport {
  scanId: string;
  overallRisk: RiskLevel;
  riskSummary: string;
  disclaimer: string;
  domainReports: Record<EvidenceDomain, DomainReport>;
  riskCategories: {
    yppMonetization: RiskCategorySummary;
    videoMonetization: RiskCategorySummary;
    advertiserFriendly: RiskCategorySummary;
    copyrightSignals: RiskCategorySummary;
  };
  topIssues: TopIssue[];
  policyConnections: PolicyConnection[];
  timeline: EvidenceItem[];
  originalContributionRatio?: number | null; // 0 - 100% or null when unassessed/insufficient evidence
  originalContributionStatus?: EvidenceStatus;
  reusedContentRatio: number; // 0 - 100%
  transformationScore?: number | null; // 0 - 100% or null when unassessed/insufficient evidence
  transformationStatus?: EvidenceStatus;
  metadataScore: number; // 0 - 100%
  thumbnailScore?: number; // 0 - 100%
  channelProfileSnapshot?: ChannelContextProfile;
  detectors?: Record<string, DetectorReport>;
  benchmarkMetrics: {
    totalProcessingSeconds: number;
    inspectionMs: number;
    audioProcessingMs: number;
    videoAnalysisMs: number;
    evidenceBuildingMs: number;
    policyReasoningMs: number;
    framesSampled: number;
    scenesDetected: number;
  };
  policyVersion?: string | null;
  policySchemaVersion?: string | null;
  policySnapshotChecksum?: string | null;
  policyStatus?: PolicyStatus;
}

export interface ScanJob {
  id: string;
  userId: string;
  videoTitle: string;
  videoDescription?: string;
  videoTags?: string[];
  videoFilename: string;
  videoPath: string;
  thumbnailPath?: string;
  thumbnailFilename?: string;
  thumbnailMetadata?: ThumbnailMetadata;
  proxyPath?: string;
  scanMode: ScanMode;
  status: JobStatus;
  currentStage: ScanStage;
  completedStages: ScanStage[];
  creditsUsed: number;
  creditsDeducted?: number;
  creditsRefunded?: boolean;
  creditsRefundedAmount?: number;
  metadata?: MediaMetadata;
  createdAt: string;
  completedAt?: string;
  error?: string;
  parentScanId?: string; // For re-scans
  isRescan?: boolean;
  channelProfileSnapshot?: ChannelContextProfile;
  policyVersion?: string | null;
  policySnapshotChecksum?: string | null;
  policyStatus?: PolicyStatus;
}

export interface ReScanComparison {
  originalScanId: string;
  revisedScanId: string;
  originalRisk: RiskLevel;
  revisedRisk: RiskLevel;
  originalSignalsCount: number;
  revisedSignalsCount: number;
  signalsDelta: number; // negative is improvement
  resolvedIssues: string[];
  remainingIssues: string[];
  newIssues?: string[];
  notVerifiedIssues?: string[];
  improvements: string[];
  comparisonSummary: string;
  originalRatios: {
    originalContribution?: number | null;
    reusedContent: number;
  };
  revisedRatios: {
    originalContribution?: number | null;
    reusedContent: number;
  };
  mediaIdentity?: {
    originalSha256?: string;
    revisedSha256?: string;
    isIdenticalMedia: boolean;
    comparisonStatus?: 'IDENTICAL' | 'DIFFERENT' | 'UNVERIFIED';
    fingerprintVerificationStatus?:
      | 'BYTE_IDENTICAL'
      | 'REENCODED_IDENTICAL'
      | 'VERIFIED_EDIT_ALIGNED'
      | 'SHIFTED_ALIGNED'
      | 'CROSS_MODAL_DIVERGENCE'
      | 'UNRELATED_MEDIA'
      | 'INCOMPATIBLE_VERSION'
      | 'MISSING_OR_CORRUPTED'
      | 'NOT_AVAILABLE';
    detectedOffsetSeconds?: number;
    visualMatchedRatio?: number | null;
    audioMatchedRatio?: number | null;
    crossModalDisagreement?: boolean;
    fingerprintSummary?: string;
  };
}

export interface ComparisonOptions {
  isRevisedFailed?: boolean;
  revisedScanRecord?: { status?: string; error?: string; metadata?: MediaMetadata };
  originalScanRecord?: { status?: string; error?: string; metadata?: MediaMetadata };
  originalFingerprints?: FingerprintRecord[];
  revisedFingerprints?: FingerprintRecord[];
  skippedDomains?: EvidenceDomain[];
  policyManifest?: PolicyManifest | null;
  /**
   * Explicit test-only injection for legacy test suites that do not instrument real detector pipelines.
   * Production execution path in JobOrchestrator never provides this option.
   */
  _testOnlyLegacyFixture?: boolean;
}


export interface UserAccount {
  id: string;
  email: string;
  plan: 'free' | 'creator' | 'pro' | 'agency' | 'audit_once';
  creditsRemaining: number;
  creditsUsedTotal: number;
  totalScansCount: number;
  createdAt: string;
  stripeCustomerId?: string;
  subscriptionId?: string;
  subscriptionStatus?: string;
  passwordHash?: string;
  salt?: string;
  freeTrialClaimed?: boolean;
  /**
   * Server-computed indicator (never persisted or client-controlled):
   * true ONLY when authenticated user ID matches configured OWNER_USER_ID.
   */
  ownerTestingMode?: boolean;
}

export interface AuthSessionRecord {
  token: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
}

export interface SubscriptionRecord {
  id: string;
  userId: string;
  planId: string;
  status: 'active' | 'canceled' | 'past_due' | 'trialing' | 'incomplete';
  currentPeriodEnd?: string;
  lastEventCreated?: number;
  cancelAtPeriodEnd?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookEventRecord {
  eventId: string;
  provider: 'stripe';
  eventType: string;
  processedAt: string;
  userId?: string;
  creditsGranted?: number;
  planGranted?: string;
  sessionId?: string;
  dataObjectId?: string;
  customerId?: string;
  subscriptionId?: string;
  livemode?: boolean;
  signatureVerified?: boolean;
  isSynthetic?: boolean;
  outcome?: 'processed' | 'ignored_out_of_order' | 'rejected_unmapped_price' | 'rejected_missing_price';
  diagnostic?: {
    reason: string;
    subscriptionId?: string;
    customerId?: string;
    priceId?: string | null;
    incomingStatus?: string;
    existingPlanId?: string | null;
  };
}

export type CreditTransactionType = 
  | 'INITIAL_GRANT' 
  | 'FREE_TRIAL' 
  | 'PLAN_PURCHASE' 
  | 'SUBSCRIPTION_RENEWAL' 
  | 'SCAN_DEDUCTION' 
  | 'SCAN_REFUND' 
  | 'STRIPE_PAYMENT_REFUND'
  | 'STRIPE_PARTIAL_REFUND'
  | 'STRIPE_REFUND_FAILED'
  | 'MANUAL_GRANT'
  | 'MANUAL_DEDUCTION' 
  | 'SIMULATED_PURCHASE';

export interface StripePaymentRecord {
  id: string;
  userId: string;
  sessionId?: string;
  paymentIntentId?: string;
  chargeId?: string;
  invoiceId?: string;
  subscriptionId?: string;
  customerId?: string;
  planId?: string;
  creditsGranted: number;
  amountTotal?: number;
  currency?: string;
  status: 'paid' | 'partially_refunded' | 'refunded';
  createdAt: string;
  updatedAt: string;
}

export type StripeRefundStatus =
  | 'pending'
  | 'requires_action'
  | 'succeeded'
  | 'failed'
  | 'canceled'
  | 'unknown';

export interface StripeRefundRecord {
  refundId: string;
  paymentId?: string;
  userId?: string;
  chargeId?: string;
  paymentIntentId?: string;
  invoiceId?: string;
  subscriptionId?: string;
  planId?: string;
  amountRefunded: number;
  totalAmount?: number;
  isFullRefund: boolean;
  status: StripeRefundStatus;
  rawStatus?: string;
  reconciled?: boolean;
  creditsAdjusted: number;
  failureReason?: string;
  eventId: string;
  lastEventCreated?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreditTransactionRecord {
  id: string;
  userId: string;
  delta: number;
  balanceAfter: number;
  type: CreditTransactionType;
  referenceId?: string;
  metadataJson?: string;
  createdAt: string;
}

export interface PasswordResetRecord {
  tokenHash: string;
  userId: string;
  expiresAt: string;
  usedAt?: string | null;
  createdAt: string;
}

export class FencingError extends Error {
  constructor(message: string = 'Worker ownership/lease fencing token is invalid or has been superseded') {
    super(message);
    this.name = 'FencingError';
    Object.setPrototypeOf(this, FencingError.prototype);
  }
}

export interface JobQueueRecord {
  id: string;
  scanId: string;
  status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'RETRYABLE';
  attempts: number;
  maxAttempts: number;
  runAt: string;
  lockedAt?: string | null;
  lockedBy?: string | null;
  leaseToken?: string | null;
  leaseExpiresAt?: string | null;
  leaseDurationMs?: number | null;
  lastError?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OperationalMetrics {
  totalScans: number;
  completedScans: number;
  failedScans: number;
  averageProcessingSeconds: number;
  totalDurationSecondsScanned: number;
  estimatedComputeCostUsd: number;
  estimatedStorageCostUsd: number;
  measuredStageAveragesMs: {
    inspection: number;
    audio: number;
    video: number;
    policy: number;
  };
}

export interface PlanDetails {
  id: string;
  name: string;
  priceUsd: number;
  period: 'month' | 'one-time';
  credits: number;
  costPerMinuteStandard: string;
  features: string[];
  highlight?: boolean;
  description?: string;
  targetAudience?: string;
}

export type AnalyticsEventName =
  | 'user_registered'
  | 'trial_activated'
  | 'purchase_completed'
  | 'analysis_started'
  | 'analysis_completed'
  | 'analysis_failed';

export interface AnalyticsEventRecord {
  id: string;
  eventName: AnalyticsEventName;
  userId: string | null;
  anonymousId: string | null;
  eventVersion: number;
  occurredAt: string;
  properties: Record<string, unknown>;
  idempotencyKey?: string | null;
  createdAt: string;
}

export interface AnalyticsQueryOptions {
  eventName?: AnalyticsEventName;
  userId?: string;
  anonymousId?: string;
  startDate?: string;
  endDate?: string;
  limit?: number;
  offset?: number;
  order?: 'asc' | 'desc';
}

export interface AnalyticsEventsPage {
  events: AnalyticsEventRecord[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface AnalyticsFunnelStageMetrics {
  eventCount: number;
  uniqueUsers: number;
}

export interface AnalyticsConversionRate {
  ratePercent: number;
  numerator: number;
  denominator: number;
}

export interface AnalyticsFunnelDailyEntry {
  date: string;
  user_registered: AnalyticsFunnelStageMetrics;
  trial_activated: AnalyticsFunnelStageMetrics;
  purchase_completed: AnalyticsFunnelStageMetrics;
  analysis_started: AnalyticsFunnelStageMetrics;
  analysis_completed: AnalyticsFunnelStageMetrics;
  analysis_failed: AnalyticsFunnelStageMetrics;
}

export interface AnalyticsFunnelSummary {
  stages: {
    user_registered: AnalyticsFunnelStageMetrics;
    trial_activated: AnalyticsFunnelStageMetrics;
    purchase_completed: AnalyticsFunnelStageMetrics;
    analysis_started: AnalyticsFunnelStageMetrics;
    analysis_completed: AnalyticsFunnelStageMetrics;
    analysis_failed: AnalyticsFunnelStageMetrics;
  };
  conversionRates: {
    registrationToTrial: AnalyticsConversionRate;
    trialToPurchase: AnalyticsConversionRate;
    purchaseToAnalysisStarted: AnalyticsConversionRate;
    analysisStartedToCompleted: AnalyticsConversionRate;
    registrationToPurchase: AnalyticsConversionRate;
    registrationToAnalysisCompleted: AnalyticsConversionRate;
  };
  daily: AnalyticsFunnelDailyEntry[];
  metadata: {
    dataSource: 'analytics_events';
    historicalReconstruction: false;
    startDate: string | null;
    endDate: string | null;
    generatedAt: string;
  };
}

// =============================================================================
// Phase 2A: Product Intelligence Foundation Types
// =============================================================================

export type FingerprintType =
  | 'media_sha256'
  | 'visual_dhash_sequence'
  | 'audio_spectral_sequence';

export type FingerprintIntegrityStatus =
  | 'VERIFIED'
  | 'UNVERIFIED_MISSING_HASH'
  | 'UNSUPPORTED_VERSION'
  | 'HASH_MISMATCH'
  | 'INVALID_PAYLOAD';

export interface FingerprintRecord {
  id: string;
  scanId: string;
  userId: string;
  fingerprintType: FingerprintType;
  algorithm: string;
  algorithmVersion: string;
  fingerprintHash: string;
  signatureCount: number;
  payload?:
    | StoredVisualSignature[]
    | StoredAudioSignature[]
    | { sha256: string }
    | Record<string, unknown>;
  provenance: string;
  sourceStage: ScanStage | string;
  integrityStatus?: FingerprintIntegrityStatus;
  integrityVerified?: boolean;
  integrityReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface FingerprintInput {
  id?: string;
  scanId: string;
  userId: string;
  fingerprintType: FingerprintType;
  algorithm: string;
  algorithmVersion: string;
  fingerprintHash: string;
  signatureCount: number;
  payload?: FingerprintRecord['payload'];
  provenance: string;
  sourceStage: ScanStage | string;
}

export interface FingerprintQueryOptions {
  scanId?: string;
  fingerprintType?: FingerprintType;
  algorithm?: string;
  fingerprintHash?: string;
  limit?: number;
  offset?: number;
}

export type EvidenceIntegrityStatus =
  | 'VERIFIED'
  | 'UNVERIFIED_MISSING_HASH'
  | 'TAMPERED_OR_HASH_MISMATCH';

export interface PersistedEvidenceRecord extends EvidenceItem {
  userId: string;
  stage: string;
  integritySha256: string | null;
  integrityHashVersion?: number | null;
  integrityVerified?: boolean;
  integrityStatus?: EvidenceIntegrityStatus;
  integrityReason?: string;
  metadataJson?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface EvidenceQueryOptions {
  scanId?: string;
  domain?: EvidenceDomain;
  evidenceStatus?: EvidenceStatus;
  stage?: string;
  limit?: number;
  offset?: number;
}

export type DetectionHistoryStatus =
  | 'New'
  | 'Still Present'
  | 'Resolved'
  | 'NOT VERIFIED';

export interface DetectionHistoryEvent {
  id: string;
  scanId: string;
  userId: string;
  parentScanId?: string | null;
  comparisonScanId?: string | null;
  fingerprintId?: string | null;
  evidenceId?: string | null;
  evidenceIds?: string[];
  detectionType: string;
  detectionKey: string;
  detectorName?: string | null;
  detectorStatus?: DetectorExecutionStatus | DomainAssessmentStatus | string | null;
  resultStatus: DetectionHistoryStatus;
  processingVersion: string;
  policyVersion?: string | null;
  policySnapshotChecksum?: string | null;
  policyStatus?: PolicyStatus;
  verificationReason?: string | null;
  idempotencyKey: string;
  details?: Record<string, unknown>;
  detectedAt: string;
  createdAt: string;
}

export interface DetectionHistoryInput {
  id?: string;
  scanId: string;
  userId: string;
  parentScanId?: string | null;
  comparisonScanId?: string | null;
  fingerprintId?: string | null;
  evidenceId?: string | null;
  evidenceIds?: string[];
  detectionType: string;
  detectionKey: string;
  detectorName?: string | null;
  detectorStatus?: DetectorExecutionStatus | DomainAssessmentStatus | string | null;
  resultStatus: DetectionHistoryStatus;
  processingVersion: string;
  policyVersion?: string | null;
  policySnapshotChecksum?: string | null;
  verificationReason?: string | null;
  idempotencyKey: string;
  details?: Record<string, unknown>;
  detectedAt?: string;
}

export interface DetectionHistoryQueryOptions {
  scanId?: string;
  detectionType?: string;
  detectionKey?: string;
  resultStatus?: DetectionHistoryStatus;
  startDate?: string;
  endDate?: string;
  limit?: number;
  offset?: number;
  order?: 'asc' | 'desc';
}

// =============================================================================
// Moat Foundation Completion: Policy Versioning & Outcome Feedback Types
// =============================================================================

export type PolicyStatus = 'VERSIONED' | 'LEGACY_UNVERSIONED';

export interface PolicyManifest {
  policyVersion: string;
  policySchemaVersion: string;
  authoritativeDisclaimer: string;
  evidenceDomains: EvidenceDomain[];
  detectorMappings: Record<string, string[]>;
  riskSignalDetectors: string[];
  versionSeparation: {
    policySchemaVersion: string;
    pipelineProcessingVersion: string;
    evidenceIntegrityHashVersion: number;
    detectorVersionsNote: string;
  };
  rules: {
    extendedSilenceThresholdSeconds: number;
    silentAudioRatioThreshold: number;
    titleClickbaitTriggers: string[];
    commercialKeywords: string[];
    commercialDisclosureTerms: string[];
    thumbnailMaxFileSizeBytes: number;
    thumbnailStandardAspect: string;
    overallRiskCriteria: {
      highWarningsMinCount: number;
      warningsHighRiskMinCount: number;
      reusedContentHighRiskMinRatio: number;
      coreAnalyzerFailurePreventsLowRisk: boolean;
    };
    categoryScoringFormulas: {
      yppMonetization: string;
      videoMonetization: string;
      advertiserFriendly: string;
      copyrightSignals: string;
    };
    rescanVerification: {
      requireSameMediaIdentityForUnmodifiedResolution: boolean;
      requireRiskSignalDetectorsNoSignalDetected: boolean;
      unassessedOriginalContributionRatio: number | null;
      unassessedTransformationScore: number | null;
    };
    contextAnalyzer: {
      sensitiveTerms: Array<{
        term: string;
        category: string;
        baseSeverity: 'warning' | 'high';
        contextPermitted: string[];
      }>;
      inferredContexts: string[];
    };
  };
}

export type PolicyIntegrityStatus = 'VERIFIED' | 'CHECKSUM_MISMATCH';

export interface PolicyVersionRecord {
  versionId: string;
  schemaVersion: string;
  manifest: PolicyManifest;
  snapshotChecksum: string;
  isActive: boolean;
  createdAt: string;
  effectiveAt: string;
  notes?: string | null;
  integrityVerified?: boolean;
  integrityStatus?: PolicyIntegrityStatus;
  integrityReason?: string;
}

export interface PolicyVersionCreateInput {
  versionId: string;
  schemaVersion?: string;
  manifest?: PolicyManifest;
  effectiveAt?: string;
  activate?: boolean;
  notes?: string | null;
}

export interface PolicyVersionSummary {
  versionId: string;
  schemaVersion: string;
  snapshotChecksum: string;
  isActive: boolean;
  createdAt: string;
  effectiveAt: string;
  notes: string | null;
  manifest: PolicyManifest;
  integrityVerified: boolean;
  integrityStatus: PolicyIntegrityStatus;
  integrityReason?: string;
}

export type OutcomeFeedbackCategory =
  | 'finding_accuracy'
  | 'recommendation_usefulness'
  | 'remediation_outcome';

export type FindingAccuracyOutcome =
  | 'accurate'
  | 'false_positive'
  | 'unclear'
  | 'needs_context';

export type RecommendationUsefulnessOutcome =
  | 'helpful'
  | 'partially_helpful'
  | 'not_helpful';

export type RemediationOutcomeValue =
  | 'resolved_on_recheck'
  | 'still_flagged'
  | 'not_published_yet'
  | 'published_no_issue'
  | 'published_limited_or_demonetized';

export type OutcomeFeedbackValue =
  | FindingAccuracyOutcome
  | RecommendationUsefulnessOutcome
  | RemediationOutcomeValue;

export interface OutcomeFeedbackRecord {
  id: string;
  userId: string;
  scanId: string;
  evidenceId?: string | null;
  findingId?: string | null;
  category: OutcomeFeedbackCategory;
  outcomeValue: OutcomeFeedbackValue;
  comment?: string | null;
  policyVersion?: string | null;
  policySnapshotChecksum?: string | null;
  policyStatus?: PolicyStatus;
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
}

export interface OutcomeFeedbackCreateInput {
  id?: string;
  userId: string;
  scanId: string;
  evidenceId?: string | null;
  findingId?: string | null;
  category: OutcomeFeedbackCategory;
  outcomeValue: OutcomeFeedbackValue;
  comment?: string | null;
  policyVersion?: string | null;
  policySnapshotChecksum?: string | null;
  idempotencyKey: string;
}

export interface OutcomeFeedbackQueryOptions {
  scanId?: string;
  category?: OutcomeFeedbackCategory;
  outcomeValue?: OutcomeFeedbackValue;
  limit?: number;
  offset?: number;
  order?: 'asc' | 'desc';
}
