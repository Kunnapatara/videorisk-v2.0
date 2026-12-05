import { 
  EvidenceItem, 
  RiskReport, 
  RiskLevel, 
  TopIssue, 
  PolicyConnection, 
  MediaMetadata, 
  ScanMode,
  ReScanComparison,
  EvidenceDomain,
  DomainAssessmentStatus,
  DomainReport,
  ConfidenceLevel,
  UncertaintyReason,
  ThumbnailMetadata,
  ChannelContextProfile,
  ComparisonOptions,
  DetectorReport,
  DetectorExecutionStatus,
  PolicyManifest,
  PolicyStatus
} from '../../types';
import { AudioAnalysisResult } from '../pipeline/audioProcessor';
import { VideoAnalysisResult } from '../pipeline/videoProcessor';
import { contextAnalyzer } from './contextAnalyzer';
import { isProductionEnvironment } from '../config/environment';
import {
  evaluateFingerprintPair,
  assessIssueResolutionWithFingerprints,
  FingerprintComparisonResult,
} from './fingerprintMatcher';
import {
  CategoryFormulaVariables,
  evaluateSafeCategoryFormula,
} from './safeFormulaEvaluator';
import {
  PolicyManifestIntegrityError,
  computePolicySnapshotChecksum,
  validatePolicyManifestStructure,
} from './policyIntegrity';

export interface IntelligenceInput {
  scanId: string;
  metadata: MediaMetadata;
  scanMode: ScanMode;
  audioResult: AudioAnalysisResult;
  videoResult: VideoAnalysisResult;
  videoTitle?: string;
  videoDescription?: string;
  videoTags?: string[];
  thumbnailMetadata?: ThumbnailMetadata | null;
  thumbnailProvided?: boolean;
  thumbnailInspectionError?: string | null;
  channelProfile?: ChannelContextProfile | null;
  isRescan?: boolean;
  benchmarkTimings?: {
    inspectionMs?: number;
    audioProcessingMs?: number;
    videoAnalysisMs?: number;
    evidenceBuildingMs?: number;
    policyReasoningMs?: number;
    totalProcessingSeconds?: number;
  };
  policyContext?: {
    policyVersion?: string | null;
    policySchemaVersion?: string | null;
    policySnapshotChecksum?: string | null;
    policyStatus?: PolicyStatus;
    manifest?: PolicyManifest | null;
  } | null;
}

const AUTHORITATIVE_DISCLAIMER = 
  "VideoRisk helps identify potential publishing risks using the evidence available to its analysis. " +
  "It cannot guarantee YouTube monetization, YPP eligibility, copyright clearance, or any platform decision. " +
  "Always review the relevant YouTube Studio checks before publishing.";

export class PolicyIntelligenceEngine {
  public static readonly DETECTOR_NAME_MAPPINGS: Record<string, string[]> = {
    video_repeated_footage: ['video_repeated_footage', 'perceptual_hash_comparator'],
    video_slideshow_heuristic: ['video_slideshow_heuristic', 'intra_scene_invariance_heuristic'],
    video_template_heuristic: ['video_template_heuristic', 'structural_template_comparator'],
    video_scene_cut: ['video_scene_cut', 'ffmpeg_scene_select'],
    audio_silence_volume: ['audio_silence_volume', 'ffmpeg_silence_and_volume'],
    audio_repeated_segments: ['audio_repeated_segments', 'subband_spectral_audio_fingerprint'],
    audio_speech_activity: ['audio_speech_activity', 'acoustic_energy_modulation'],
    audio_music_detection: ['audio_music_detection', 'music_classification_analyzer'],
    audio_transcription: ['audio_transcription', 'local_speech_to_text_adapter', 'local_whisper_stt'],
    thumbnail_geometry: ['thumbnail_geometry', 'ffprobe_stream_geometry'],
    thumbnail_luminance: ['thumbnail_luminance', 'ffmpeg_signalstats_yavg'],
    thumbnail_ocr: ['thumbnail_ocr', 'local_ocr_adapter'],
    thumbnail_contrast: ['thumbnail_contrast', 'text_overlay_contrast_evaluator'],
    video_ocr: ['video_ocr', 'full_video_ocr_adapter', 'tesseract_video_ocr']
  };

  public static readonly RISK_SIGNAL_DETECTORS = new Set([
    'video_repeated_footage',
    'video_slideshow_heuristic',
    'video_template_heuristic',
    'audio_repeated_segments',
    'audio_music_detection',
    'thumbnail_ocr',
    'thumbnail_contrast'
  ]);

  private formatTimestamp(seconds: number): string {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }

  private getBaselineDefaultManifest(): PolicyManifest {
    const detectorMappings: Record<string, string[]> = {};
    for (const [key, aliases] of Object.entries(PolicyIntelligenceEngine.DETECTOR_NAME_MAPPINGS)) {
      detectorMappings[key] = [...aliases];
    }
    return {
      policyVersion: 'policy_v1.0.0',
      policySchemaVersion: '1.0.0',
      authoritativeDisclaimer: AUTHORITATIVE_DISCLAIMER,
      evidenceDomains: ['video_audio', 'title', 'description_tags', 'thumbnail', 'channel_context'],
      detectorMappings,
      riskSignalDetectors: Array.from(PolicyIntelligenceEngine.RISK_SIGNAL_DETECTORS).sort(),
      versionSeparation: {
        policySchemaVersion: '1.0.0',
        pipelineProcessingVersion: '2a.1.0',
        evidenceIntegrityHashVersion: 2,
        detectorVersionsNote:
          'Detector versions track per-analyzer algorithm versions (DetectorReport.version); ' +
          'processing version tracks detection history normalization (PIPELINE_DETECTION_PROCESSING_VERSION); ' +
          'evidence hash version tracks evidence SHA-256 canonical schema (v1/v2); ' +
          'policy version tracks immutable policy manifest rules.',
      },
      rules: {
        extendedSilenceThresholdSeconds: 6,
        silentAudioRatioThreshold: 0.9,
        titleClickbaitTriggers: [
          'how i built',
          'proof',
          'secret',
          'millionaire',
          'insane',
          'cure',
          'guaranteed',
        ],
        commercialKeywords: [
          'buy now',
          'discount code',
          'affiliate',
          'promo code',
          'use code',
        ],
        commercialDisclosureTerms: [
          'affiliate link',
          'commission',
          'sponsored',
        ],
        thumbnailMaxFileSizeBytes: 2 * 1024 * 1024,
        thumbnailStandardAspect: '16:9',
        overallRiskCriteria: {
          highWarningsMinCount: 1,
          warningsHighRiskMinCount: 3,
          reusedContentHighRiskMinRatio: 40,
          coreAnalyzerFailurePreventsLowRisk: true,
        },
        categoryScoringFormulas: {
          yppMonetization:
            'min(100, 10 + (reusedContentRatio > 25 ? 40 : reusedContentRatio > 0 ? 15 : 0) + (hasSlideshowPattern ? 20 : 0) + (yppSignalsCount * 8))',
          videoMonetization:
            'min(100, 10 + (videoAudioHighCount * 35) + (videoAudioWarningCount * 15))',
          advertiserFriendly:
            'min(100, 10 + (advertiserHighCount * 40) + (advertiserWarningCount * 20))',
          copyrightSignals:
            'min(100, 10 + (reusedContentRatio > 25 ? 30 : reusedContentRatio > 0 ? 15 : 0) + (repeatedSegmentSignalsCount * 10) + (thirdPartyFootageDeclared ? 10 : 0))',
        },
        rescanVerification: {
          requireSameMediaIdentityForUnmodifiedResolution: true,
          requireRiskSignalDetectorsNoSignalDetected: true,
          unassessedOriginalContributionRatio: null,
          unassessedTransformationScore: null,
        },
        contextAnalyzer: {
          sensitiveTerms: [
            { term: 'kill', category: 'sensitive_terms', baseSeverity: 'high', contextPermitted: ['documentary', 'news', 'gaming', 'educational'] },
            { term: 'murder', category: 'sensitive_terms', baseSeverity: 'high', contextPermitted: ['documentary', 'news', 'educational'] },
            { term: 'death', category: 'sensitive_terms', baseSeverity: 'warning', contextPermitted: ['documentary', 'news', 'educational'] },
            { term: 'war', category: 'controversial_issues', baseSeverity: 'warning', contextPermitted: ['documentary', 'news', 'educational', 'gaming'] },
            { term: 'attack', category: 'sensitive_terms', baseSeverity: 'warning', contextPermitted: ['news', 'gaming', 'educational'] },
            { term: 'guaranteed', category: 'exaggerated_guarantee', baseSeverity: 'warning', contextPermitted: [] },
            { term: '100% cure', category: 'sensational_claims', baseSeverity: 'high', contextPermitted: [] },
            { term: 'get rich quick', category: 'sensational_claims', baseSeverity: 'high', contextPermitted: [] },
            { term: 'secret trick', category: 'sensational_claims', baseSeverity: 'warning', contextPermitted: ['satire', 'commentary'] },
            { term: 'insane money', category: 'sensational_claims', baseSeverity: 'warning', contextPermitted: [] },
          ],
          inferredContexts: ['educational', 'documentary', 'commentary', 'gaming', 'satire', 'mixed'],
        },
      },
    };
  }

  private resolveExecutionPolicy(policyContext?: IntelligenceInput['policyContext']): {
    manifest: PolicyManifest;
    isAttributed: boolean;
    policyVersion: string | null;
    policySchemaVersion: string | null;
    policySnapshotChecksum: string | null;
    policyStatus?: PolicyStatus;
  } {
    if (!policyContext) {
      return {
        manifest: this.getBaselineDefaultManifest(),
        isAttributed: false,
        policyVersion: null,
        policySchemaVersion: null,
        policySnapshotChecksum: null,
      };
    }

    const rawVersion = typeof policyContext.policyVersion === 'string'
      ? policyContext.policyVersion.trim()
      : '';

    if (!rawVersion) {
      if (policyContext.policyStatus === 'VERSIONED') {
        throw new PolicyManifestIntegrityError(
          'Invalid policy context: VERSIONED status specified without a policyVersion.'
        );
      }
      if (typeof policyContext.policySnapshotChecksum === 'string' && policyContext.policySnapshotChecksum.trim() !== '') {
        throw new PolicyManifestIntegrityError(
          'Invalid policy context: LEGACY_UNVERSIONED scan cannot carry a policySnapshotChecksum.'
        );
      }
      if (policyContext.manifest !== undefined && policyContext.manifest !== null) {
        throw new PolicyManifestIntegrityError(
          'Invalid policy context: LEGACY_UNVERSIONED scan cannot carry a policy manifest without policyVersion.'
        );
      }
      return {
        manifest: this.getBaselineDefaultManifest(),
        isAttributed: true,
        policyVersion: null,
        policySchemaVersion: null,
        policySnapshotChecksum: null,
        policyStatus: 'LEGACY_UNVERSIONED',
      };
    }

    if (policyContext.policyStatus === 'LEGACY_UNVERSIONED') {
      throw new PolicyManifestIntegrityError(
        `Invalid policy context: policyVersion '${rawVersion}' conflicts with LEGACY_UNVERSIONED status.`
      );
    }

    const manifest = policyContext.manifest;
    if (!manifest) {
      throw new PolicyManifestIntegrityError(
        `Missing immutable policy manifest for versioned policy '${rawVersion}'. Refusing silent default fallback.`
      );
    }

    const structureCheck = validatePolicyManifestStructure(manifest);
    if (!structureCheck.valid) {
      throw new PolicyManifestIntegrityError(
        `Invalid policy manifest structure for '${rawVersion}': ${structureCheck.reason}`
      );
    }

    if (manifest.policyVersion !== rawVersion) {
      throw new PolicyManifestIntegrityError(
        `Policy manifest version mismatch: expected '${rawVersion}', found '${manifest.policyVersion}'.`
      );
    }

    if (
      typeof policyContext.policySchemaVersion === 'string' &&
      policyContext.policySchemaVersion.trim() !== '' &&
      manifest.policySchemaVersion !== policyContext.policySchemaVersion.trim()
    ) {
      throw new PolicyManifestIntegrityError(
        `Policy manifest schemaVersion mismatch: expected '${policyContext.policySchemaVersion}', found '${manifest.policySchemaVersion}'.`
      );
    }

    const computedChecksum = computePolicySnapshotChecksum(manifest);
    if (policyContext.policySnapshotChecksum !== undefined && policyContext.policySnapshotChecksum !== null) {
      const suppliedChecksum = typeof policyContext.policySnapshotChecksum === 'string'
        ? policyContext.policySnapshotChecksum.trim().toLowerCase()
        : '';
      if (!/^[a-f0-9]{64}$/.test(suppliedChecksum) || suppliedChecksum !== computedChecksum) {
        throw new PolicyManifestIntegrityError(
          `Policy manifest SHA-256 checksum mismatch for '${rawVersion}'.`
        );
      }
    }

    return {
      manifest,
      isAttributed: true,
      policyVersion: rawVersion,
      policySchemaVersion: manifest.policySchemaVersion,
      policySnapshotChecksum: computedChecksum,
      policyStatus: 'VERSIONED',
    };
  }

  private isThumbnailMatchingStandardAspect(
    thumbnailMetadata: ThumbnailMetadata,
    standardAspect: string
  ): boolean {
    const clean = (standardAspect || '16:9').trim();
    if (clean === '16:9') {
      return Boolean(thumbnailMetadata.isStandardAspect);
    }
    const match = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/.exec(clean);
    if (!match) {
      return Boolean(thumbnailMetadata.isStandardAspect);
    }
    const targetRatio = Number(match[1]) / Number(match[2]);
    if (thumbnailMetadata.width > 0 && thumbnailMetadata.height > 0) {
      const actualRatio = thumbnailMetadata.width / thumbnailMetadata.height;
      return Math.abs(actualRatio - targetRatio) < 0.08;
    }
    const metaAspectMatch = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/.exec(thumbnailMetadata.aspectRatio || '');
    if (metaAspectMatch && Number(metaAspectMatch[2]) > 0) {
      const metaRatio = Number(metaAspectMatch[1]) / Number(metaAspectMatch[2]);
      return Math.abs(metaRatio - targetRatio) < 0.08;
    }
    return (thumbnailMetadata.aspectRatio || '').trim() === clean;
  }

  /**
   * Generates timestamped, domain-specific evidence items strictly from measured signals
   */
  public generateEvidenceTimeline(input: IntelligenceInput): EvidenceItem[] {
    const { 
      scanId, 
      metadata, 
      audioResult, 
      videoResult, 
      videoTitle, 
      videoDescription, 
      videoTags, 
      thumbnailMetadata, 
      channelProfile 
    } = input;

    const resolvedPolicy = this.resolveExecutionPolicy(input.policyContext);
    const manifestRules = resolvedPolicy.manifest.rules;
    
    const dur = metadata.durationSeconds;
    const timeline: EvidenceItem[] = [];
    let idCounter = 1;

    // Run context interpretation
    const contextResult = contextAnalyzer.interpretContext({
      videoTitle,
      videoDescription,
      videoTags,
      channelProfile,
      thumbnailMeta: thumbnailMetadata,
      hasAudio: metadata.hasAudio,
      hasVoiceover: audioResult.hasVoiceover,
      voiceoverRatio: audioResult.voiceoverRatio,
      durationSeconds: dur
    }, manifestRules.contextAnalyzer);

    const addItem = (opts: {
      domain: EvidenceDomain;
      start: number;
      end: number;
      assetLocation?: string;
      type: string;
      category: EvidenceItem['category'];
      severity: EvidenceItem['severity'];
      confidence?: number | null;
      confidenceLevel: ConfidenceLevel;
      uncertaintyReason?: UncertaintyReason;
      evidenceStatus?: EvidenceItem['evidenceStatus'];
      provenance: string;
      source: string;
      label: string;
      details: string;
      contextualInterpretation?: string;
      limitations?: string;
      recommendedAction?: string;
    }) => {
      const s = Math.max(0, Math.min(dur, opts.start));
      const requestedEnd = opts.end <= s ? Math.min(dur, s + (dur < 1 ? dur - s : 1)) : opts.end;
      const e = Math.min(dur, Math.max(s, requestedEnd));
      timeline.push({
        id: `ev_${scanId}_${idCounter++}`,
        scanId,
        domain: opts.domain,
        timestampStart: s,
        timestampEnd: e,
        timestampLabel: `${this.formatTimestamp(s)}–${this.formatTimestamp(e)}`,
        assetLocation: opts.assetLocation || `${this.formatTimestamp(s)}–${this.formatTimestamp(e)}`,
        type: opts.type,
        category: opts.category,
        severity: opts.severity,
        confidence: opts.confidence,
        confidenceLevel: opts.confidenceLevel,
        uncertaintyReason: opts.uncertaintyReason || 'NONE',
        evidenceStatus: opts.evidenceStatus || 'OBSERVED',
        provenance: opts.provenance,
        source: opts.source,
        label: opts.label,
        details: opts.details,
        contextualInterpretation: opts.contextualInterpretation,
        limitations: opts.limitations || 'Analysis derived from local media inspection; does not simulate private platform databases.',
        recommendedAction: opts.recommendedAction,
      });
    };

    // ==========================================
    // DOMAIN 1: VIDEO & AUDIO EVIDENCE
    // ==========================================

    // Audio Track & Acoustic Energy Analysis
    if (metadata.hasAudio && audioResult.silenceRatio < manifestRules.silentAudioRatioThreshold) {
      const activePct = Math.round((1 - audioResult.silenceRatio) * 100);
      const isVoiceDeclaredInProfile = channelProfile?.originalVoiceNarration === 'always' || channelProfile?.originalVoiceNarration === 'mostly';

      if (isVoiceDeclaredInProfile) {
        addItem({
          domain: 'video_audio',
          start: 0,
          end: dur,
          type: 'declared_narration_unverified',
          category: 'original_contribution',
          severity: 'info',
          confidence: 0.50,
          confidenceLevel: 'LOW',
          uncertaintyReason: 'AMBIGUOUS_CONTEXT',
          evidenceStatus: 'OBSERVED',
          provenance: 'channel_profile:self_reported + ffmpeg:volumedetect',
          source: 'acoustic_profile_correlation',
          label: 'ℹ️ Acoustic Audio Activity (Profile Declaration Unverified)',
          details: `Acoustic sound energy detected across ${activePct}% of the audio track. Creator channel profile declares voice narration workflow ("${channelProfile?.originalVoiceNarration}"), but this declaration has not been independently verified through speech transcription.`,
          contextualInterpretation: 'Self-reported workflow suggests creator commentary, but decibel measurements cannot confirm spoken dialogue or creative value.',
          limitations: 'User channel profile declarations are self-reported and cannot be treated as independently verified evidence. Acoustic volume confirms sound presence only.',
          recommendedAction: 'Verify that creator spoken commentary is clearly audible and distinct from background audio.'
        });
      } else {
        addItem({
          domain: 'video_audio',
          start: 0,
          end: dur,
          type: 'acoustic_activity_unverified',
          category: 'original_contribution',
          severity: 'info',
          confidence: 0.60,
          confidenceLevel: 'LOW',
          uncertaintyReason: 'AMBIGUOUS_CONTEXT',
          evidenceStatus: 'OBSERVED',
          provenance: 'ffmpeg:silencedetect:volumedetect',
          source: 'audio_spectrum',
          label: 'ℹ️ Measurable Acoustic Audio Activity',
          details: `Acoustic sound energy detected across ${activePct}% of the audio track. Acoustic filters cannot verify whether sound represents spoken commentary, music, sound effects, or ambient noise.`,
          contextualInterpretation: 'Audible sound is present, but creator speech is unverified without transcript analysis.',
          limitations: 'Silence and volume detection measure decibel energy; they do not verify speech presence or original commentary.',
          recommendedAction: 'Verify audio track mix meets intended production standards.'
        });
      }
    } else {
      addItem({
        domain: 'video_audio',
        start: 0,
        end: dur,
        type: 'silent_audio_track',
        category: 'original_contribution',
        severity: 'info',
        confidence: 0.90,
        confidenceLevel: 'HIGH',
        uncertaintyReason: 'NONE',
        evidenceStatus: 'VERIFIED',
        provenance: 'ffmpeg:silencedetect:full_track',
        source: 'audio_spectrum',
        label: 'ℹ️ Silent or Near-Silent Audio Track',
        details: 'No active audio stream or audible sound energy detected.',
        contextualInterpretation: 'Silent videos or text-annotated tutorials are permitted, but absence of creator commentary may receive closer human review under YPP monetization guidelines if third-party footage is used.',
        limitations: 'Audio inspection measures sound presence only; text-on-screen and subtitles are not evaluated by the audio pipeline.',
        recommendedAction: 'Ensure silent or text-annotated format aligns with your intended production style; no policy action required unless external third-party clips are reused without commentary.'
      });
    }

    // Extended Silence Gaps (>= manifestRules.extendedSilenceThresholdSeconds)
    const extendedSilenceThreshold = manifestRules.extendedSilenceThresholdSeconds;
    const silenceSegments = audioResult.segments.filter(
      s => s.type === 'silence' && (s.end - s.start) >= extendedSilenceThreshold
    );
    for (const sil of silenceSegments.slice(0, 2)) {
      addItem({
        domain: 'video_audio',
        start: sil.start,
        end: sil.end,
        type: 'extended_silence',
        category: 'original_contribution',
        severity: 'warning',
        confidence: 0.88,
        confidenceLevel: 'HIGH',
        provenance: 'ffmpeg:silencedetect:gap',
        source: 'silence_detect',
        label: '🟡 Extended Silence / Unedited Gap',
        details: `Prolonged silence gap of ${sil.end - sil.start}s detected (${this.formatTimestamp(sil.start)}–${this.formatTimestamp(sil.end)}).`,
        contextualInterpretation: 'May indicate pause in narration or unedited gap in audio track.',
        limitations: 'Measures absence of audio above -30dB; does not assess intentional dramatic pauses.',
        recommendedAction: 'Check audio track pacing and trim unintended dead air if applicable.'
      });
    }

    // Video Pacing & Measured Scene Transitions (Observable signal, not inauthentic claim)
    if (videoResult.scenesCount > 0) {
      addItem({
        domain: 'video_audio',
        start: 0,
        end: dur,
        type: 'scene_pacing_observation',
        category: 'original_contribution',
        severity: 'info',
        confidence: 0.85,
        confidenceLevel: 'HIGH',
        provenance: 'ffmpeg:scene_detect:pts_intervals',
        source: 'scene_diff',
        label: 'ℹ️ Measured Video Scene Pacing',
        details: `${videoResult.scenesCount} scene(s) detected with an average interval of ${videoResult.averagePacingSeconds}s between cut transitions.`,
        contextualInterpretation: 'Visual cut frequency reflects measured editing pacing; pacing does not independently indicate automated or inauthentic content.',
        limitations: 'Scene detection measures visual difference thresholds between frames; semantic content and template repetition are not evaluated.',
        recommendedAction: 'Ensure visual pacing serves the content narrative.'
      });
    }

    // Within-Video Repeated Footage Detection
    if (videoResult.repeatedFootageSegments && videoResult.repeatedFootageSegments.length > 0) {
      for (const rep of videoResult.repeatedFootageSegments) {
        addItem({
          domain: 'video_audio',
          start: rep.start,
          end: rep.end,
          type: 'repeated_visual_footage',
          category: 'reused_content',
          severity: 'warning',
          confidence: rep.confidence,
          confidenceLevel: rep.confidence >= 0.9 ? 'HIGH' : 'MEDIUM',
          provenance: 'video_processor:perceptual_hash_comparator',
          source: 'repetition_detector',
          label: `🟡 Repeated Visual Footage (${Math.round(rep.similarity * 100)}% match)`,
          details: `Visual segment from ${this.formatTimestamp(rep.start)}–${this.formatTimestamp(rep.end)} repeats visual frames from ${this.formatTimestamp(rep.matchWithTimestamp)} (${Math.round(rep.similarity * 100)}% perceptual similarity).`,
          contextualInterpretation: 'Substantial within-video visual repetition may trigger platform scrutiny under repetitive/inauthentic content policies.',
          limitations: 'Detects within-video perceptual frame repetition; does not query third-party or external copyright catalogs.',
          recommendedAction: 'Trim or vary repeated visual segments to provide fresh editorial perspective.'
        });
      }
    }

    // Slideshow Presentation Pattern Heuristic
    if (videoResult.hasSlideshowPattern) {
      addItem({
        domain: 'video_audio',
        start: 0,
        end: dur,
        type: 'slideshow_pattern_detected',
        category: 'inauthentic_pattern',
        severity: 'warning',
        confidence: 0.85,
        confidenceLevel: 'MEDIUM',
        provenance: 'video_processor:intra_scene_invariance_heuristic',
        source: 'scene_stability',
        label: '🟡 Slideshow Presentation Pattern Detected',
        details: `Video consists predominantly of static still images separated by cut transitions (${videoResult.scenesCount} scenes, ${videoResult.averagePacingSeconds}s average interval).`,
        contextualInterpretation: 'Slideshow presentations are permitted, but automated still-image channels without substantial original voiceover commentary face closer scrutiny under YPP.',
        limitations: 'Slideshow detection is based on intra-scene stillness and cut pacing. Educational slide presentations with substantial original spoken commentary are compliant.',
        recommendedAction: 'Ensure substantial original voice commentary, critique, or demonstration is included.'
      });
    }

    // Template Repetitions
    if (videoResult.templateRepetitions && videoResult.templateRepetitions.length > 0) {
      for (const tmpl of videoResult.templateRepetitions) {
        addItem({
          domain: 'video_audio',
          start: tmpl.start,
          end: tmpl.end,
          type: 'template_repetition',
          category: 'inauthentic_pattern',
          severity: 'info',
          confidence: 0.84,
          confidenceLevel: 'HIGH',
          provenance: 'video_processor:structural_template_comparator',
          source: 'template_detector',
          label: 'ℹ️ Recurring Structural Visual Sequence',
          details: `Recurring visual sequence identified between ${this.formatTimestamp(tmpl.start)}–${this.formatTimestamp(tmpl.end)}.`,
          contextualInterpretation: 'Consistent bumpers, logos, or intro/outro cards establish channel branding.',
          recommendedAction: 'Ensure recurring bumpers do not dominate video duration.'
        });
      }
    }

    // Full-Video On-Screen OCR Text Detection Integration (Phase 4.3 & Phase 5)
    if (videoResult.videoOcr && videoResult.videoOcr.status === 'DETECTED' && videoResult.videoOcr.detectedFrames && videoResult.videoOcr.detectedFrames.length > 0) {
      for (const ocrFrame of videoResult.videoOcr.detectedFrames) {
        const hasValidConf = typeof ocrFrame.confidence === 'number' && Number.isFinite(ocrFrame.confidence);
        const frameConf = hasValidConf ? ocrFrame.confidence! : null;
        const confText = hasValidConf ? `${Math.round(frameConf! * 100)}%` : 'unavailable';
        addItem({
          domain: 'video_audio',
          start: ocrFrame.timestamp,
          end: Math.min(dur, ocrFrame.timestamp + 1.0),
          assetLocation: this.formatTimestamp(ocrFrame.timestamp),
          type: 'video_text_overlay',
          category: 'metadata_coherence',
          severity: 'info',
          confidence: frameConf,
          confidenceLevel: !hasValidConf ? 'UNKNOWN' : frameConf! >= 0.8 ? 'HIGH' : frameConf! >= 0.5 ? 'MEDIUM' : 'LOW',
          uncertaintyReason: hasValidConf ? 'NONE' : 'AMBIGUOUS_CONTEXT',
          evidenceStatus: 'VERIFIED',
          provenance: 'tesseract_ocr:full_video_frame',
          source: 'video_frame_ocr',
          label: 'ℹ️ On-Screen Visual Text Detected',
          details: `Text detected on video frame at ${this.formatTimestamp(ocrFrame.timestamp)}: "${ocrFrame.text.substring(0, 80)}${ocrFrame.text.length > 80 ? '...' : ''}" (Confidence: ${confText}).`,
          contextualInterpretation: 'On-screen visual text provides viewer context, tutorial steps, or subtitle annotations.',
          limitations: videoResult.videoOcr.limitations,
          recommendedAction: 'Ensure on-screen visual text accurately reflects video content and creator intent.'
        });
      }
    } else if (videoResult.videoOcr && (videoResult.videoOcr.isPartial || videoResult.videoOcr.executionStatus === 'PARTIAL' || videoResult.videoOcr.executionStatus === 'FAILED')) {
      addItem({
        domain: 'video_audio',
        start: 0,
        end: dur,
        assetLocation: 'Full video timeline',
        type: 'video_ocr_partial_or_failed',
        category: 'metadata_coherence',
        severity: 'info',
        confidence: null,
        confidenceLevel: 'UNKNOWN',
        uncertaintyReason: videoResult.videoOcr.executionStatus === 'FAILED' ? 'ANALYZER_UNAVAILABLE' : 'INSUFFICIENT_EVIDENCE',
        evidenceStatus: 'OBSERVED',
        provenance: 'tesseract_ocr:pipeline_supervisor',
        source: 'video_ocr_status',
        label: `ℹ️ Video OCR Execution Status: ${videoResult.videoOcr.executionStatus || 'PARTIAL'}`,
        details: videoResult.videoOcr.limitations || 'Full-video OCR execution was partial or encountered frame errors.',
        contextualInterpretation: 'Visual text analysis was incomplete across some or all frames; visual text on uninspected segments remains unverified.',
        limitations: videoResult.videoOcr.limitations,
        recommendedAction: 'Check on-screen text manually if critical text or disclosures appear in the video.'
      });
    }

    // Within-Video Repeated Audio Segments
    if (audioResult.repeatedAudioSegments && audioResult.repeatedAudioSegments.length > 0) {
      for (const repAudio of audioResult.repeatedAudioSegments) {
        addItem({
          domain: 'video_audio',
          start: repAudio.start,
          end: repAudio.end,
          type: 'repeated_audio_segment',
          category: 'reused_content',
          severity: 'info',
          confidence: 0.88,
          confidenceLevel: 'HIGH',
          provenance: 'audio_processor:pcm_energy_zcr',
          source: 'acoustic_repetition',
          label: `ℹ️ Repeated Audio Segment (${Math.round(repAudio.similarity * 100)}% acoustic match)`,
          details: `Audio segment from ${this.formatTimestamp(repAudio.start)}–${this.formatTimestamp(repAudio.end)} matches acoustic profile from ${this.formatTimestamp(repAudio.matchWithTimestamp)} (${Math.round(repAudio.similarity * 100)}% acoustic similarity score).`,
          contextualInterpretation: 'Background audio loops or recurring sound effects are standard in video editing.',
          limitations: 'Measures within-video acoustic repetition; does not verify external copyright ownership.',
          recommendedAction: 'Ensure music or sound effects are properly licensed.'
        });
      }
    }

    // ==========================================
    // DOMAIN 2: TITLE ANALYSIS
    // ==========================================
    if (videoTitle && videoTitle.trim().length > 0) {
      const titleFindings = contextAnalyzer.analyzeSensitiveKeywords(
        videoTitle,
        contextResult,
        manifestRules.contextAnalyzer
      );
      for (const tf of titleFindings) {
        addItem({
          domain: 'title',
          start: 0,
          end: Math.min(10, dur),
          assetLocation: 'Title',
          type: 'sensitive_title_term',
          category: tf.category === 'sensational_claims' ? 'metadata_coherence' : 'advertiser_friendly',
          severity: tf.contextualImpact === 'high_scrutiny' ? 'warning' : 'info',
          confidence: 0.85,
          confidenceLevel: 'HIGH',
          provenance: 'nlp:lexicon_matcher:title',
          source: 'metadata_analyzer',
          label: tf.contextualImpact === 'high_scrutiny' 
            ? `🟡 Title Phrase Scrutiny: "${tf.word}"` 
            : `ℹ️ Contextual Title Note: "${tf.word}"`,
          details: tf.explanation,
          contextualInterpretation: contextResult.notes,
          recommendedAction: tf.recommendedAction
        });
      }

      // Title vs Video Content Coherence
      const clickbaitTriggers = manifestRules.titleClickbaitTriggers
        .map(t => t.toLowerCase())
        .filter(t => t.length > 0);
      const hasTrigger = clickbaitTriggers.some(t => videoTitle.toLowerCase().includes(t));
      if (hasTrigger && (!metadata.hasAudio || audioResult.silenceRatio >= manifestRules.silentAudioRatioThreshold)) {
        addItem({
          domain: 'title',
          start: 0,
          end: Math.min(15, dur),
          assetLocation: 'Title vs Opening Audio',
          type: 'title_content_mismatch',
          category: 'metadata_coherence',
          severity: 'warning',
          confidence: 0.78,
          confidenceLevel: 'MEDIUM',
          uncertaintyReason: 'AMBIGUOUS_CONTEXT',
          provenance: 'nlp:metadata_media_comparator',
          source: 'coherence_engine',
          label: '🟡 Title-to-Video Coherence Review Recommended',
          details: 'Title suggests an in-depth personal case study or factual demonstration, but video audio track is completely silent.',
          contextualInterpretation: 'Large gap between title claims and actual delivered media can trigger Clickbait / Deceptive Practices demotion.',
          recommendedAction: 'Ensure title accurately reflects the video presentation, or clarify non-verbal format in the title or description.'
        });
      }
    }

    // ==========================================
    // DOMAIN 3: DESCRIPTION & TAGS ANALYSIS
    // ==========================================
    if (videoDescription && videoDescription.trim().length > 0) {
      const descFindings = contextAnalyzer.analyzeSensitiveKeywords(
        videoDescription,
        contextResult,
        manifestRules.contextAnalyzer
      );
      for (const df of descFindings) {
        if (df.contextualImpact === 'high_scrutiny') {
          addItem({
            domain: 'description_tags',
            start: 0,
            end: 0,
            assetLocation: 'Description text',
            type: 'sensitive_description_term',
            category: 'metadata_coherence',
            severity: 'warning',
            confidence: 0.82,
            confidenceLevel: 'HIGH',
            provenance: 'nlp:lexicon_matcher:description',
            source: 'metadata_analyzer',
            label: `🟡 Description Policy Term: "${df.word}"`,
            details: df.explanation,
            recommendedAction: df.recommendedAction
          });
        }
      }

      // Check for missing affiliate/sponsored disclosure if commercial terms appear
      const descLower = videoDescription.toLowerCase();
      const commercialKeywords = manifestRules.commercialKeywords
        .map(w => w.toLowerCase())
        .filter(w => w.length > 0);
      const commercialDisclosureTerms = manifestRules.commercialDisclosureTerms
        .map(d => d.toLowerCase())
        .filter(d => d.length > 0);
      const hasCommercial = commercialKeywords.some(w => descLower.includes(w));
      const hasDisclosure = commercialDisclosureTerms.some(d => descLower.includes(d));
      
      if (hasCommercial && !hasDisclosure) {
        addItem({
          domain: 'description_tags',
          start: 0,
          end: 0,
          assetLocation: 'Description text',
          type: 'commercial_disclosure_missing',
          category: 'community_guidelines',
          severity: 'warning',
          confidence: 0.88,
          confidenceLevel: 'HIGH',
          provenance: 'nlp:disclosure_checker',
          source: 'compliance_engine',
          label: '🟡 Commercial Affiliate Disclosure Missing',
          details: 'Description contains commercial promotional codes or purchase links without an explicit disclosure statement.',
          contextualInterpretation: 'FTC and YouTube policies require clear disclosure when links generate commissions.',
          recommendedAction: 'Add a standard disclosure line (e.g., "Links may earn an affiliate commission at no additional cost to you").'
        });
      }
    }

    // ==========================================
    // DOMAIN 4: THUMBNAIL ANALYSIS
    // ==========================================
    const isThumbProvided = Boolean(thumbnailMetadata || input.thumbnailProvided || input.thumbnailInspectionError);

    if (thumbnailMetadata) {
      const expectedAspect = manifestRules.thumbnailStandardAspect || '16:9';
      if (!this.isThumbnailMatchingStandardAspect(thumbnailMetadata, expectedAspect)) {
        const isDefault16x9 = expectedAspect.trim() === '16:9';
        addItem({
          domain: 'thumbnail',
          start: 0,
          end: 0,
          assetLocation: 'Thumbnail dimensions',
          type: 'thumbnail_aspect_ratio',
          category: 'thumbnail_integrity',
          severity: 'warning',
          confidence: 0.99,
          confidenceLevel: 'HIGH',
          provenance: 'ffprobe:image_stream_dimensions',
          source: 'thumbnail_inspector',
          label: `🟡 Non-Standard Thumbnail Aspect Ratio (${thumbnailMetadata.aspectRatio})`,
          details: isDefault16x9
            ? `Image dimensions are ${thumbnailMetadata.width}x${thumbnailMetadata.height}. YouTube displays thumbnails at 16:9 (1280x720). Non-standard images will be letterboxed or cropped.`
            : `Image dimensions are ${thumbnailMetadata.width}x${thumbnailMetadata.height} (${thumbnailMetadata.aspectRatio}). Active policy requires ${expectedAspect} thumbnail framing.`,
          recommendedAction: isDefault16x9
            ? 'Resize or crop thumbnail to 1280x720 (16:9 standard).'
            : `Resize or crop thumbnail to match the configured ${expectedAspect} aspect ratio.`
        });
      }

      const maxThumbBytes = manifestRules.thumbnailMaxFileSizeBytes;
      if (thumbnailMetadata.originalSize > maxThumbBytes) {
        const maxMbNum = maxThumbBytes / (1024 * 1024);
        const maxMbLabel = Number.isInteger(maxMbNum) ? `${maxMbNum}` : maxMbNum.toFixed(2);
        addItem({
          domain: 'thumbnail',
          start: 0,
          end: 0,
          assetLocation: 'Thumbnail file size',
          type: 'thumbnail_file_size',
          category: 'thumbnail_integrity',
          severity: 'warning',
          confidence: 0.99,
          confidenceLevel: 'HIGH',
          provenance: 'fs:stat_file_size',
          source: 'thumbnail_inspector',
          label: `🟡 Thumbnail Size Exceeds Limit (${(thumbnailMetadata.originalSize / (1024 * 1024)).toFixed(2)} MB)`,
          details: `Image exceeds the policy upload limit of ${maxMbLabel} MB (${maxThumbBytes} bytes).`,
          recommendedAction: `Compress or re-export thumbnail under ${maxMbLabel} MB.`
        });
      }

      const thumbOcrStatus =
        thumbnailMetadata.ocrAnalysisStatus ||
        thumbnailMetadata.detectors?.thumbnail_ocr?.status;
      const thumbOcrFailureReason =
        thumbnailMetadata.detectors?.thumbnail_ocr?.failureReason;

      if (thumbnailMetadata.extractedText && thumbnailMetadata.extractedText.trim().length > 0) {
        addItem({
          domain: 'thumbnail',
          start: 0,
          end: 0,
          assetLocation: 'Thumbnail text overlay',
          type: 'thumbnail_text_detected',
          category: 'thumbnail_integrity',
          severity: 'info',
          confidence: thumbnailMetadata.detectors?.thumbnail_ocr?.confidence ?? 0.88,
          confidenceLevel: 'HIGH',
          provenance: 'thumbnail_inspector:ocr',
          source: 'ocr_engine',
          label: 'ℹ️ Thumbnail Text Overlay Detected',
          details: `Extracted thumbnail text: "${thumbnailMetadata.extractedText}". Density ratio: ${thumbnailMetadata.textDensityRatio || 0}.`,
          limitations: 'Local OCR extracted text tokens; visual clickbait cues and bounded contrast require human review.',
          recommendedAction: 'Ensure thumbnail text matches video topic and avoids sensational exaggeration.'
        });
      } else if (thumbOcrStatus === 'ANALYSIS_UNAVAILABLE') {
        addItem({
          domain: 'thumbnail',
          start: 0,
          end: 0,
          assetLocation: 'Thumbnail visual elements',
          type: 'thumbnail_ocr_unavailable',
          category: 'thumbnail_integrity',
          severity: 'warning',
          confidence: null,
          confidenceLevel: 'UNKNOWN',
          uncertaintyReason: 'ANALYZER_UNAVAILABLE',
          evidenceStatus: 'OBSERVED',
          provenance: 'thumbnail_inspector:local_ocr_adapter',
          source: 'thumbnail_inspector',
          label: '🟡 Thumbnail OCR Unavailable',
          details: thumbOcrFailureReason
            ? `Thumbnail OCR failed or was unavailable (${thumbOcrFailureReason}). Thumbnail text could not be inspected.`
            : 'Thumbnail OCR failed or was unavailable. Thumbnail text could not be inspected.',
          limitations: 'Thumbnail text extraction and visual clickbait cues could not be verified automatically.',
          recommendedAction: 'Review thumbnail text overlays manually before publishing.'
        });
      } else if (thumbOcrStatus === 'NO_SIGNAL_DETECTED') {
        addItem({
          domain: 'thumbnail',
          start: 0,
          end: 0,
          assetLocation: 'Thumbnail visual elements',
          type: 'thumbnail_visual_unassessed',
          category: 'thumbnail_integrity',
          severity: 'info',
          confidence: 0.95,
          confidenceLevel: 'HIGH',
          provenance: 'thumbnail_inspector:local_ocr_adapter',
          source: 'thumbnail_inspector',
          label: 'ℹ️ Thumbnail OCR: No Legible Text Detected (Clickbait Not Assessed)',
          details: 'Local thumbnail OCR completed and detected no legible text. Graphic clickbait and sensational visual cues are not assessed.',
          recommendedAction: 'Ensure thumbnail imagery truthfully represents the video.'
        });
      } else {
        // Explicitly document visual content status
        addItem({
          domain: 'thumbnail',
          start: 0,
          end: 0,
          assetLocation: 'Thumbnail visual elements',
          type: 'thumbnail_visual_unassessed',
          category: 'thumbnail_integrity',
          severity: 'info',
          confidence: 0.95,
          confidenceLevel: 'HIGH',
          provenance: 'pipeline:capability_declaration',
          source: 'thumbnail_inspector',
          label: 'ℹ️ Thumbnail Visual Content: Not Assessed',
          details: 'Visual text overlays, graphics, and clickbait cues are not assessed without visual AI models. Container format and dimensions were verified.',
          recommendedAction: 'Ensure thumbnail text and imagery truthfully represent the video.'
        });
      }
    } else if (isThumbProvided) {
      // Thumbnail was supplied, but inspection failed
      addItem({
        domain: 'thumbnail',
        start: 0,
        end: 0,
        assetLocation: 'Thumbnail file',
        type: 'thumbnail_inspection_failed',
        category: 'thumbnail_integrity',
        severity: 'warning',
        confidence: 0.95,
        confidenceLevel: 'HIGH',
        provenance: 'thumbnail_inspector:inspection_error',
        source: 'thumbnail_inspector',
        label: '🟡 Thumbnail Inspection Failed',
        details: input.thumbnailInspectionError 
          ? `Thumbnail image was supplied, but technical inspection failed: ${input.thumbnailInspectionError}`
          : 'Thumbnail image was supplied, but technical inspection failed. File may be corrupted, unreadable, or in an unsupported format.',
        recommendedAction: 'Verify the thumbnail image file is a valid, uncorrupted JPEG, PNG, or WebP image under 10 MB and re-upload.'
      });
    }

    // ==========================================
    // DOMAIN 5: CHANNEL CONTEXT INTEGRATION
    // ==========================================
    if (channelProfile) {
      // 1. Core Profile Grounding Record
      addItem({
        domain: 'channel_context',
        start: 0,
        end: 0,
        assetLocation: 'Channel Profile Context',
        type: 'channel_grounding',
        category: 'original_contribution',
        severity: 'info',
        confidence: 0.95,
        confidenceLevel: 'HIGH',
        provenance: 'profile:user_declared_baseline',
        source: 'channel_profile',
        label: `ℹ️ Grounded in Channel Context: ${channelProfile.channelTopic}`,
        details: `Analysis grounded in declared creator workflow (${channelProfile.contentType}). Typical sources: ${channelProfile.typicalSources || 'original footage'}.`,
        contextualInterpretation: `Evaluated using declared production workflow (${channelProfile.productionWorkflow}) and typical source material.`,
        recommendedAction: 'Keep channel context profile updated as production workflows evolve.'
      });

      // 2. AI Disclosure Advisory if AI usage is declared
      if (channelProfile.aiAssistedContent) {
        addItem({
          domain: 'channel_context',
          start: 0,
          end: 0,
          assetLocation: 'Channel Profile: AI Declaration',
          type: 'ai_disclosure_advisory',
          category: 'ai_disclosure',
          severity: 'info',
          confidence: 0.90,
          confidenceLevel: 'HIGH',
          provenance: 'profile:user_declared_survey',
          source: 'channel_profile',
          label: 'ℹ️ AI-Generated Content Disclosure Reminder',
          details: channelProfile.aiDisclosureDetails 
            ? `Channel profile notes AI usage: "${channelProfile.aiDisclosureDetails}". Ensure proper YouTube Studio disclosure.`
            : 'Channel profile notes use of AI-assisted generation. YouTube requires creators to disclose realistic altered/synthetic media.',
          contextualInterpretation: 'Self-reporting in YouTube Studio avoids platform penalties for synthetic media.',
          recommendedAction: 'Select "Altered content" checkbox in YouTube Studio details when publishing.'
        });
      }
    }

    // Core analyzer failure check
    const incompleteCoreAnalyzers = this.getIncompleteCoreAnalyzers(input);
    for (const detKey of incompleteCoreAnalyzers) {
      const allDet: Record<string, any> = {
        ...(input.videoResult?.detectors || {}),
        ...(input.audioResult?.detectors || {})
      };
      const det = allDet[detKey];
      const reasonSuffix = det?.failureReason ? `: ${det.failureReason}` : '';
      addItem({
        domain: 'video_audio',
        start: 0,
        end: dur,
        type: 'core_analyzer_unavailable',
        category: 'original_contribution',
        severity: 'warning',
        confidence: 0.95,
        confidenceLevel: 'HIGH',
        uncertaintyReason: 'ANALYZER_UNAVAILABLE',
        evidenceStatus: 'OBSERVED',
        provenance: `analyzer:${detKey}`,
        source: 'pipeline_integrity',
        label: `🟡 Core Analyzer Unavailable: ${detKey}`,
        details: `Required core media analysis could not be completed (${detKey}${reasonSuffix}). Automated verification cannot confirm absence of risk signals for this stream.`,
        contextualInterpretation: 'Automated detectors were unavailable or failed during local media processing.',
        limitations: 'Automated analysis was incomplete; human review required prior to publishing.',
        recommendedAction: 'Manually review media for content integrity and policy compliance.'
      });
    }

    return timeline.sort((a, b) => a.timestampStart - b.timestampStart);
  }

  /**
   * Identifies applicable required core analyzers that failed or were unavailable
   */
  public getIncompleteCoreAnalyzers(input: IntelligenceInput): string[] {
    const incomplete: string[] = [];
    const metadata = input.metadata;

    const hasVideoStream = Boolean(
      (metadata.width && metadata.width > 0 && metadata.height && metadata.height > 0) ||
      (metadata.videoCodec && metadata.videoCodec !== 'none') ||
      (metadata.resolutionLabel && !metadata.resolutionLabel.toLowerCase().includes('audio only'))
    );

    const hasAudioStream = Boolean(metadata.hasAudio);

    if (hasVideoStream) {
      const sceneDetector = input.videoResult?.detectors?.video_scene_cut;
      if (
        sceneDetector?.status === 'ANALYSIS_UNAVAILABLE' ||
        (sceneDetector?.failureReason && sceneDetector?.status !== 'DETECTED' && sceneDetector?.status !== 'NO_SIGNAL_DETECTED')
      ) {
        incomplete.push('video_scene_cut');
      }

      const repeatDetector = input.videoResult?.detectors?.video_repeated_footage;
      const repeatStatus = input.videoResult?.repeatedFootageStatus || repeatDetector?.status;
      if (
        repeatStatus === 'ANALYSIS_UNAVAILABLE' ||
        repeatDetector?.status === 'ANALYSIS_UNAVAILABLE' ||
        (repeatDetector?.failureReason && repeatStatus !== 'DETECTED' && repeatStatus !== 'NO_SIGNAL_DETECTED')
      ) {
        incomplete.push('video_repeated_footage');
      }

      const videoOcr = input.videoResult?.videoOcr;
      const videoOcrDetector = input.videoResult?.detectors?.video_ocr;
      const videoOcrStatus = videoOcr?.status || videoOcrDetector?.status;
      const videoOcrExecStatus = videoOcr?.executionStatus || videoOcrDetector?.executionStatus;
      if (
        videoOcrStatus === 'ANALYSIS_UNAVAILABLE' ||
        videoOcrStatus === 'INSUFFICIENT_EVIDENCE' ||
        (videoOcrStatus as string) === 'ERROR' ||
        videoOcrExecStatus === 'FAILED' ||
        videoOcrExecStatus === 'UNAVAILABLE'
      ) {
        incomplete.push('video_ocr');
      }
    }

    if (hasAudioStream) {
      const volumeDetector = input.audioResult?.detectors?.audio_silence_volume;
      if (
        volumeDetector?.status === 'ANALYSIS_UNAVAILABLE' ||
        (volumeDetector?.failureReason && volumeDetector?.status !== 'DETECTED' && volumeDetector?.status !== 'NO_SIGNAL_DETECTED')
      ) {
        incomplete.push('audio_silence_volume');
      }

      const repeatAudioDetector = input.audioResult?.detectors?.audio_repeated_segments;
      const repeatAudioStatus = input.audioResult?.repeatedAudioStatus || repeatAudioDetector?.status;
      if (
        repeatAudioStatus === 'ANALYSIS_UNAVAILABLE' ||
        repeatAudioDetector?.status === 'ANALYSIS_UNAVAILABLE' ||
        repeatAudioDetector?.details?.budgetExceeded === true ||
        (repeatAudioDetector?.failureReason && repeatAudioStatus !== 'DETECTED' && repeatAudioStatus !== 'NO_SIGNAL_DETECTED')
      ) {
        incomplete.push('audio_repeated_segments');
      }
    }

    return incomplete;
  }

  /**
   * Builds the comprehensive, fully explainable Risk Report separated by evidence domain
   */
  public buildReport(input: IntelligenceInput, timeline: EvidenceItem[]): RiskReport {
    const { 
      scanId, 
      metadata, 
      scanMode, 
      videoTitle, 
      videoDescription, 
      videoTags, 
      thumbnailMetadata, 
      channelProfile 
    } = input;

    const resolvedPolicy = this.resolveExecutionPolicy(input.policyContext);
    const manifest = resolvedPolicy.manifest;
    const manifestRules = manifest.rules;
    
    const dur = metadata.durationSeconds;
    const incompleteCoreAnalyzers = this.getIncompleteCoreAnalyzers(input);
    const hasCoreFailures = incompleteCoreAnalyzers.length > 0;

    // Ensure finalTimeline contains core_analyzer_unavailable items for every missing incompleteCoreAnalyzer
    const finalTimeline: EvidenceItem[] = [...timeline];
    if (hasCoreFailures) {
      const existingUnavailableProv = new Set(
        finalTimeline
          .filter(t => t.type === 'core_analyzer_unavailable')
          .map(t => t.provenance)
      );
      const missingCoreDetectors = incompleteCoreAnalyzers.filter(
        detKey => !existingUnavailableProv.has(`analyzer:${detKey}`)
      );
      if (missingCoreDetectors.length > 0) {
        const allDet: Record<string, any> = {
          ...(input.videoResult?.detectors || {}),
          ...(input.audioResult?.detectors || {})
        };
        for (const detKey of missingCoreDetectors) {
          const det = allDet[detKey];
          const reasonSuffix = det?.failureReason ? `: ${det.failureReason}` : '';
          const s = 0;
          const e = dur;
          finalTimeline.push({
            id: `ev_${scanId}_fail_${detKey}`,
            scanId,
            domain: 'video_audio',
            timestampStart: s,
            timestampEnd: e,
            timestampLabel: `${this.formatTimestamp(s)}–${this.formatTimestamp(e)}`,
            assetLocation: `${this.formatTimestamp(s)}–${this.formatTimestamp(e)}`,
            type: 'core_analyzer_unavailable',
            category: 'original_contribution',
            severity: 'warning',
            confidence: 0.95,
            confidenceLevel: 'HIGH',
            uncertaintyReason: 'ANALYZER_UNAVAILABLE',
            evidenceStatus: 'OBSERVED',
            provenance: `analyzer:${detKey}`,
            source: 'pipeline_integrity',
            label: `🟡 Core Analyzer Unavailable: ${detKey}`,
            details: `Required core media analysis could not be completed (${detKey}${reasonSuffix}). Automated verification cannot confirm absence of risk signals for this stream.`,
            contextualInterpretation: 'Automated detectors were unavailable or failed during local media processing.',
            limitations: 'Automated analysis was incomplete; human review required prior to publishing.',
            recommendedAction: 'Manually review media for content integrity and policy compliance.'
          });
        }
        finalTimeline.sort((a, b) => a.timestampStart - b.timestampStart);
      }
    }

    const highWarnings = finalTimeline.filter(t => t.severity === 'high');
    const warnings = finalTimeline.filter(t => t.severity === 'warning');

    // Evidence integrity: Do not derive original contribution from acoustic energy, silence ratio, or self-reported profiles.
    // When reliable speech/commentary transcript measurement is unavailable, apply manifest-configured unassessed defaults (null in baseline).
    const unassessedOrigRatio = manifestRules.rescanVerification.unassessedOriginalContributionRatio;
    const unassessedTransScore = manifestRules.rescanVerification.unassessedTransformationScore;
    const originalContributionRatio: number | null = unassessedOrigRatio !== null ? unassessedOrigRatio : null;
    const transformationScore: number | null = unassessedTransScore !== null ? unassessedTransScore : null;
    const originalContributionStatus: EvidenceItem['evidenceStatus'] =
      originalContributionRatio !== null ? 'OBSERVED' : 'INSUFFICIENT_EVIDENCE';
    const transformationStatus: EvidenceItem['evidenceStatus'] =
      transformationScore !== null ? 'OBSERVED' : 'NOT_ASSESSED';
    
    let reusedContentRatio = 0;
    const reusedItems = finalTimeline.filter(t => t.category === 'reused_content' && t.type !== 'core_analyzer_unavailable' && t.severity !== 'info');
    if (reusedItems.length > 0) {
      const reusedSeconds = reusedItems.reduce((acc, curr) => acc + (curr.timestampEnd - curr.timestampStart), 0);
      reusedContentRatio = Math.min(100, Math.round((reusedSeconds / Math.max(0.001, dur)) * 100));
    }

    // Determine overall risk using manifest overallRiskCriteria
    const criteria = manifestRules.overallRiskCriteria;
    const nonCoreWarnings = warnings.filter(t => t.type !== 'core_analyzer_unavailable');
    const effectiveWarningsCount = criteria.coreAnalyzerFailurePreventsLowRisk
      ? warnings.length
      : nonCoreWarnings.length;
    const coreFailuresPreventLowRisk = criteria.coreAnalyzerFailurePreventsLowRisk && hasCoreFailures;

    let overallRisk: RiskLevel = 'LOW_RISK';
    let riskSummary = '';

    if (
      highWarnings.length >= criteria.highWarningsMinCount ||
      effectiveWarningsCount >= criteria.warningsHighRiskMinCount ||
      reusedContentRatio > criteria.reusedContentHighRiskMinRatio
    ) {
      overallRisk = 'HIGH_RISK';
      riskSummary = hasCoreFailures
        ? `Potential publishing risks detected. In addition, required automated analysis was incomplete (${incompleteCoreAnalyzers.join(', ')}). Review required prior to publishing.`
        : 'Potential publishing risks detected. Specific findings require review prior to publishing.';
    } else if (effectiveWarningsCount > 0 || coreFailuresPreventLowRisk) {
      overallRisk = 'NEEDS_REVIEW';
      riskSummary = hasCoreFailures
        ? `Automated analysis incomplete: required core media analyzer(s) (${incompleteCoreAnalyzers.join(', ')}) were unavailable or failed to execute. Human review required prior to publishing.`
        : 'Moderate risk signals detected. Review highlighted segments and recommendations.';
    } else {
      overallRisk = 'LOW_RISK';
      riskSummary = 'No major risk signals detected across analyzed publishing assets. This is not a compliance determination.';
    }

    // Top Issues (Grounded in WHAT, WHERE, WHY, FIX, EVIDENCE, CONTEXT, LIMITATIONS)
    const topIssues: TopIssue[] = finalTimeline
      .filter(e => e.severity === 'warning' || e.severity === 'high')
      .map(e => ({
        id: `issue_${e.id}`,
        domain: e.domain,
        type: e.type,
        what: e.label,
        where: e.assetLocation || e.timestampLabel,
        why: e.details,
        fix: e.recommendedAction || 'Review this item against platform guidelines and add original creative context.',
        evidence: `Direct measured observation via ${e.provenance} (${e.details})`,
        context: e.contextualInterpretation || 'Standard YouTube creator baseline review.',
        recommendedAction: e.recommendedAction || 'Review before publishing.',
        confidence: e.confidenceLevel,
        limitations: e.limitations || 'Local deterministic assessment; YouTube platform checks in YouTube Studio are authoritative.',
        severity: e.severity,
        policyArea: e.category.replace('_', ' ').toUpperCase(),
        category: e.category,
        timestampSeconds: e.timestampStart,
      }));

    // ==========================================
    // DOMAIN-SEPARATED SCORECARDS
    // ==========================================
    const domainReports: Record<EvidenceDomain, DomainReport> = {
      video_audio: {
        domain: 'video_audio',
        domainLabel: 'Video & Audio Evidence',
        status: finalTimeline.some(t => t.domain === 'video_audio' && t.severity === 'high') 
          ? 'POTENTIAL_RISK_DETECTED'
          : finalTimeline.some(t => t.domain === 'video_audio' && t.severity === 'warning')
            ? 'REVIEW_RECOMMENDED'
            : hasCoreFailures
              ? 'ANALYSIS_UNAVAILABLE'
              : 'NO_MAJOR_RISK_SIGNALS_DETECTED',
        summary: hasCoreFailures
          ? `Analysis incomplete: required core media analyzer(s) (${incompleteCoreAnalyzers.join(', ')}) were unavailable. Human review required prior to publishing.`
          : metadata.hasAudio
            ? `Acoustic audio activity measured (${Math.round((1 - input.audioResult.silenceRatio) * 100)}% active). ${input.videoResult.scenesCount} scene(s) detected (${input.videoResult.averagePacingSeconds}s pacing). Speech and third-party material are unverified by automated signal analysis.`
            : 'No audio stream detected in video container. Visual-only analysis performed.',
        findingsCount: finalTimeline.filter(t => t.domain === 'video_audio' && t.severity !== 'info').length,
        confidence: hasCoreFailures ? 'LOW' : 'MEDIUM',
        limitations: hasCoreFailures
          ? 'Required core media analyzers were unavailable or failed. VideoRisk cannot verify potential risks for this stream.'
          : 'Silence and scene cut detection measure acoustic volume and visual transitions; VideoRisk does not verify speech content or query YouTube Content ID / copyright databases.',
        details: {
          hasAudio: metadata.hasAudio,
          hasMusicDetected: input.audioResult.hasMusicDetected,
          musicAnalysisStatus: input.audioResult.musicAnalysisStatus,
          speechAnalysisStatus: input.audioResult.speechAnalysisStatus,
          repeatedAudioStatus: input.audioResult.repeatedAudioStatus,
          silenceRatio: input.audioResult.silenceRatio,
          scenesCount: input.videoResult.scenesCount,
          averagePacingSeconds: input.videoResult.averagePacingSeconds,
          incompleteCoreAnalyzers: hasCoreFailures ? incompleteCoreAnalyzers : undefined,
        }
      },
      title: {
        domain: 'title',
        domainLabel: 'Title Analysis',
        status: !videoTitle 
          ? 'NOT_PROVIDED'
          : timeline.some(t => t.domain === 'title' && t.severity === 'warning')
            ? 'REVIEW_RECOMMENDED'
            : 'NO_MAJOR_RISK_SIGNALS_DETECTED',
        summary: videoTitle 
          ? `Title evaluated ("${videoTitle}"). ${timeline.filter(t => t.domain === 'title').length} signal(s) flagged.`
          : 'Title was not provided for this scan. Video-only analysis performed.',
        findingsCount: timeline.filter(t => t.domain === 'title' && t.severity !== 'info').length,
        confidence: videoTitle ? 'HIGH' : 'UNKNOWN',
        limitations: 'Title analysis evaluates against common policy trigger lexicons and coherence with video duration.'
      },
      description_tags: {
        domain: 'description_tags',
        domainLabel: 'Description & Tags',
        status: (!videoDescription && (!videoTags || videoTags.length === 0))
          ? 'NOT_PROVIDED'
          : timeline.some(t => t.domain === 'description_tags' && t.severity === 'warning')
            ? 'REVIEW_RECOMMENDED'
            : 'NO_MAJOR_RISK_SIGNALS_DETECTED',
        summary: videoDescription 
          ? `Description inspected (${videoDescription.length} characters).`
          : 'Description and tags were not provided. Video-only analysis performed.',
        findingsCount: timeline.filter(t => t.domain === 'description_tags' && t.severity !== 'info').length,
        confidence: videoDescription ? 'HIGH' : 'UNKNOWN',
        limitations: 'Evaluates text disclosures and sensitive policy terms; does not verify external outbound hyperlink targets.'
      },
      thumbnail: (() => {
        const isThumbProvided = Boolean(thumbnailMetadata || input.thumbnailProvided || input.thumbnailInspectionError);

        if (!isThumbProvided) {
          // Situation 1: No thumbnail was supplied
          return {
            domain: 'thumbnail' as const,
            domainLabel: 'Thumbnail Analysis',
            status: 'NOT_PROVIDED' as const,
            summary: 'Thumbnail image was not uploaded for this scan.',
            findingsCount: 0,
            confidence: 'UNKNOWN' as const,
            limitations: 'Validates file format, resolution, size, and aspect ratio; visual text OCR and clickbait detection are not assessed.'
          };
        }

        if (!thumbnailMetadata) {
          // Situation 2: Thumbnail was supplied but inspection failed
          const errDetail = input.thumbnailInspectionError 
            ? ` (${input.thumbnailInspectionError})` 
            : ' (corrupted, unreadable, or unsupported format).';
          return {
            domain: 'thumbnail' as const,
            domainLabel: 'Thumbnail Analysis',
            status: 'ANALYSIS_UNAVAILABLE' as const,
            summary: `Thumbnail image was supplied, but technical inspection failed${errDetail}`,
            findingsCount: timeline.filter(t => t.domain === 'thumbnail' && t.severity !== 'info').length,
            confidence: 'LOW' as const,
            limitations: 'Validates file format, resolution, size, and aspect ratio; visual text OCR and clickbait detection are not assessed.'
          };
        }

        // Situation 3 & 4: Thumbnail was supplied and supported technical properties were assessed
        const thumbWarnings = timeline.filter(t => t.domain === 'thumbnail' && t.severity === 'warning');
        const hasWarning = thumbWarnings.length > 0;
        const hasGeometryOrSizeWarning = thumbWarnings.some(t => t.type !== 'thumbnail_ocr_unavailable');
        const thumbOcrStatus =
          thumbnailMetadata.ocrAnalysisStatus ||
          thumbnailMetadata.detectors?.thumbnail_ocr?.status;
        const thumbOcrFailureReason =
          thumbnailMetadata.detectors?.thumbnail_ocr?.failureReason;
        const hasExtractedText = Boolean(
          thumbnailMetadata.extractedText && thumbnailMetadata.extractedText.trim().length > 0
        );

        if (thumbOcrStatus === 'ANALYSIS_UNAVAILABLE') {
          return {
            domain: 'thumbnail' as const,
            domainLabel: 'Thumbnail Analysis',
            status: hasGeometryOrSizeWarning ? ('REVIEW_RECOMMENDED' as const) : ('ANALYSIS_UNAVAILABLE' as const),
            summary: `Image inspected (${thumbnailMetadata.width}x${thumbnailMetadata.height}, ${thumbnailMetadata.aspectRatio}), but thumbnail OCR failed or was unavailable${thumbOcrFailureReason ? ` (${thumbOcrFailureReason})` : ''}.`,
            findingsCount: thumbWarnings.length,
            confidence: 'LOW' as const,
            limitations: 'Technical dimensions verified, but local thumbnail OCR execution was unavailable and clickbait detection is not assessed.',
            details: {
              technicalPropertiesAssessed: true,
              technicalInspection: hasGeometryOrSizeWarning ? 'REVIEW_RECOMMENDED' : 'NO_MAJOR_RISK_SIGNALS_DETECTED',
              visualAnalysisStatus: 'ANALYSIS_UNAVAILABLE',
              ocrAnalysisStatus: 'ANALYSIS_UNAVAILABLE',
              visualOcrAssessed: false,
              ocrFailureReason: thumbOcrFailureReason,
              clickbaitAssessed: false,
            }
          };
        }

        if (hasExtractedText || thumbOcrStatus === 'DETECTED') {
          return {
            domain: 'thumbnail' as const,
            domainLabel: 'Thumbnail Analysis',
            status: (hasWarning || thumbnailMetadata.visualAnalysisStatus === 'REVIEW_RECOMMENDED')
              ? ('REVIEW_RECOMMENDED' as const)
              : ('NO_MAJOR_RISK_SIGNALS_DETECTED' as const),
            summary: `Image inspected (${thumbnailMetadata.width}x${thumbnailMetadata.height}, ${thumbnailMetadata.aspectRatio}). Thumbnail text extracted via OCR; sensational clickbait cues remain unassessed.`,
            findingsCount: thumbWarnings.length,
            confidence: 'MEDIUM' as const,
            limitations: 'Validates file format, resolution, size, aspect ratio, and local OCR text extraction; clickbait detection is not assessed.',
            details: {
              technicalPropertiesAssessed: true,
              technicalInspection: hasGeometryOrSizeWarning ? 'REVIEW_RECOMMENDED' : 'NO_MAJOR_RISK_SIGNALS_DETECTED',
              visualAnalysisStatus: thumbnailMetadata.visualAnalysisStatus || 'REVIEW_RECOMMENDED',
              ocrAnalysisStatus: 'DETECTED',
              visualOcrAssessed: true,
              extractedText: thumbnailMetadata.extractedText,
              textDensityRatio: thumbnailMetadata.textDensityRatio,
              clickbaitAssessed: false,
            }
          };
        }

        if (thumbOcrStatus === 'NO_SIGNAL_DETECTED') {
          return {
            domain: 'thumbnail' as const,
            domainLabel: 'Thumbnail Analysis',
            status: hasWarning ? ('REVIEW_RECOMMENDED' as const) : ('NOT_ASSESSED' as const),
            summary: `Image inspected (${thumbnailMetadata.width}x${thumbnailMetadata.height}, ${thumbnailMetadata.aspectRatio}). Format verified and OCR detected no legible text; graphic and clickbait cues not assessed.`,
            findingsCount: thumbWarnings.length,
            confidence: hasWarning ? ('HIGH' as const) : ('MEDIUM' as const),
            limitations: 'Validates file format, resolution, size, aspect ratio, and local OCR text scan; clickbait detection is not assessed.',
            details: {
              technicalPropertiesAssessed: true,
              technicalInspection: hasGeometryOrSizeWarning ? 'REVIEW_RECOMMENDED' : 'NO_MAJOR_RISK_SIGNALS_DETECTED',
              visualAnalysisStatus: 'NOT_ASSESSED',
              ocrAnalysisStatus: 'NO_SIGNAL_DETECTED',
              visualOcrAssessed: true,
              clickbaitAssessed: false,
            }
          };
        }

        return {
          domain: 'thumbnail' as const,
          domainLabel: 'Thumbnail Analysis',
          status: hasWarning 
            ? ('REVIEW_RECOMMENDED' as const) 
            : ('NOT_ASSESSED' as const),
          summary: `Image inspected (${thumbnailMetadata.width}x${thumbnailMetadata.height}, ${thumbnailMetadata.aspectRatio}). Format and framing verified; visual text & clickbait cues not assessed.`,
          findingsCount: thumbWarnings.length,
          confidence: hasWarning ? ('HIGH' as const) : ('LOW' as const),
          limitations: 'Validates file format, resolution, size, and aspect ratio; visual text OCR and clickbait detection are not assessed.',
          details: {
            technicalPropertiesAssessed: true,
            technicalInspection: hasWarning ? 'REVIEW_RECOMMENDED' : 'NO_MAJOR_RISK_SIGNALS_DETECTED',
            visualAnalysisStatus: 'NOT_ASSESSED',
            ocrAnalysisStatus: thumbOcrStatus || 'NOT_ASSESSED',
            visualOcrAssessed: false,
            clickbaitAssessed: false,
          }
        };
      })(),
      channel_context: {
        domain: 'channel_context',
        domainLabel: 'Channel Context Profile',
        status: !channelProfile
          ? 'NOT_PROVIDED'
          : timeline.some(t => t.domain === 'channel_context' && t.severity === 'warning')
            ? 'REVIEW_RECOMMENDED'
            : 'NO_MAJOR_RISK_SIGNALS_DETECTED',
        summary: channelProfile
          ? `Grounded in Profile v${channelProfile.version} ("${channelProfile.channelTopic}", ${channelProfile.contentType}). Self-reported declarations are unverified.`
          : 'No Channel Context Profile linked. Using general YouTube creator baseline.',
        findingsCount: timeline.filter(t => t.domain === 'channel_context' && t.severity !== 'info').length,
        confidence: channelProfile ? 'MEDIUM' : 'LOW',
        limitations: 'Channel Context is user-declared; VideoRisk does not independently verify account history or self-reported claims.'
      }
    };

    // Policy Connections - Never equate "no warning detected" with "Compliant"
    const policyConnections: PolicyConnection[] = [
      {
        policyName: 'YouTube Partner Program (YPP) Reused Content',
        category: 'reused_content',
        impact: reusedContentRatio > 25 
          ? 'High Scrutiny' 
          : (channelProfile?.thirdPartyFootageUsage && channelProfile.thirdPartyFootageUsage !== 'none'
            ? 'Moderate Concern' 
            : 'No Direct Issues Detected'),
        signalsCount: finalTimeline.filter(t => t.category === 'reused_content' && t.severity !== 'info').length,
        description: 'Requires that external clips be incorporated into original commentary, critique, or education. VideoRisk does not query third-party visual catalogs; this is not a compliance determination.',
        evidenceStatus: reusedContentRatio > 25 ? 'OBSERVED' : 'INSUFFICIENT_EVIDENCE'
      },
      {
        policyName: 'Original Creator Contribution & Value Add',
        category: 'original_contribution',
        impact: (!metadata.hasAudio || input.audioResult.silenceRatio > manifestRules.silentAudioRatioThreshold) 
          ? 'Moderate Concern' 
          : 'Insufficient Evidence',
        signalsCount: finalTimeline.filter(t => t.category === 'original_contribution' && t.severity !== 'info').length,
        description: 'Evaluates creator commentary and educational value. Acoustic sound alone does not verify speech presence or original contribution.',
        evidenceStatus: (!metadata.hasAudio || input.audioResult.silenceRatio > manifestRules.silentAudioRatioThreshold) ? 'OBSERVED' : 'INSUFFICIENT_EVIDENCE'
      },
      {
        policyName: 'Inauthentic & Mass-Produced Content Policy',
        category: 'inauthentic_pattern',
        impact: finalTimeline.some(t => t.category === 'inauthentic_pattern' && t.severity !== 'info') 
          ? 'Moderate Concern' 
          : 'Not Assessed',
        signalsCount: finalTimeline.filter(t => t.category === 'inauthentic_pattern' && t.severity !== 'info').length,
        description: 'Evaluates repetitive templated video generation. Channel-wide mass production is not assessed from an isolated upload.',
        evidenceStatus: finalTimeline.some(t => t.category === 'inauthentic_pattern' && t.severity !== 'info') ? 'OBSERVED' : 'NOT_ASSESSED'
      },
      {
        policyName: 'Advertiser-Friendly Ad Suitability Guidelines',
        category: 'advertiser_friendly',
        impact: finalTimeline.some(t => t.category === 'advertiser_friendly' && t.severity !== 'info') 
          ? 'Moderate Concern' 
          : 'No Direct Issues Detected',
        signalsCount: finalTimeline.filter(t => t.category === 'advertiser_friendly' && t.severity !== 'info').length,
        description: 'Maintains ad suitability standards regarding language and sensitive themes. No policy triggers identified in analyzed text; review YouTube self-certification guidelines upon publishing.',
        evidenceStatus: 'OBSERVED'
      },
      {
        policyName: 'Copyright & Content ID Fingerprint Screening',
        category: 'reused_content',
        impact: 'Not Assessed',
        signalsCount: 0,
        description: 'VideoRisk inspects local file attributes; it does not perform Content ID fingerprinting or query private copyright databases.',
        evidenceStatus: 'NOT_ASSESSED'
      }
    ];

    // Evidence-based category risk scoring evaluated safely from manifest formulas (zero eval)
    const yppSignals = finalTimeline.filter(t => (t.category === 'reused_content' || t.category === 'inauthentic_pattern' || t.category === 'original_contribution') && t.severity !== 'info');
    const monSignals = finalTimeline.filter(t => t.domain === 'video_audio' && t.severity !== 'info');
    const advSignals = finalTimeline.filter(t => t.category === 'advertiser_friendly' && t.severity !== 'info');
    const copyrightSignals = finalTimeline.filter(t => t.type === 'repeated_visual_footage' || t.type === 'repeated_audio_segment');

    const formulaVars: CategoryFormulaVariables = {
      reusedContentRatio,
      hasSlideshowPattern: Boolean(input.videoResult.hasSlideshowPattern),
      yppSignalsCount: yppSignals.length,
      videoAudioHighCount: monSignals.filter(s => s.severity === 'high').length,
      videoAudioWarningCount: monSignals.filter(s => s.severity === 'warning').length,
      advertiserHighCount: advSignals.filter(s => s.severity === 'high').length,
      advertiserWarningCount: advSignals.filter(s => s.severity === 'warning').length,
      repeatedSegmentSignalsCount: copyrightSignals.length,
      thirdPartyFootageDeclared: Boolean(
        input.channelProfile?.thirdPartyFootageUsage && input.channelProfile.thirdPartyFootageUsage !== 'none'
      ),
    };

    const yppScore = evaluateSafeCategoryFormula(manifestRules.categoryScoringFormulas.yppMonetization, formulaVars);
    const videoMonetizationScore = evaluateSafeCategoryFormula(manifestRules.categoryScoringFormulas.videoMonetization, formulaVars);
    const advertiserScore = evaluateSafeCategoryFormula(manifestRules.categoryScoringFormulas.advertiserFriendly, formulaVars);
    const copyrightScore = evaluateSafeCategoryFormula(manifestRules.categoryScoringFormulas.copyrightSignals, formulaVars);

    const rawDetectors = {
      ...(input.videoResult.detectors || {}),
      ...(input.audioResult.detectors || {}),
      ...(input.thumbnailMetadata?.detectors || {})
    };
    if (input.thumbnailMetadata && input.thumbnailMetadata.width > 0 && input.thumbnailMetadata.height > 0 && !rawDetectors.thumbnail_geometry) {
      rawDetectors.thumbnail_geometry = {
        detectorName: 'ffprobe_stream_geometry',
        version: '1.0.0',
        status: 'DETECTED',
        executionDurationMs: 0,
        confidence: 0.99,
        limitations: 'Measures pixel width, height, and container format from decoded image stream header.'
      };
    }
    const allDetectors: Record<string, DetectorReport> | undefined = Object.keys(rawDetectors).length > 0 ? rawDetectors : undefined;

    const timings = input.benchmarkTimings;

    return {
      scanId,
      overallRisk,
      riskSummary,
      disclaimer: manifest.authoritativeDisclaimer || AUTHORITATIVE_DISCLAIMER,
      domainReports,
      riskCategories: {
        yppMonetization: {
          status: yppScore > 50 ? 'HIGH_RISK' : (yppScore > 25 ? 'NEEDS_REVIEW' : 'LOW_RISK'),
          score: yppScore,
          label: 'Channel & YPP Eligibility',
          explanation: yppScore > 25 
            ? 'Review originality, disclosures, or third-party usage declarations prior to publishing.'
            : 'No direct risk signals identified by local checks performed. This is not a compliance determination.'
        },
        videoMonetization: {
          status: videoMonetizationScore > 50 ? 'HIGH_RISK' : (videoMonetizationScore > 25 ? 'NEEDS_REVIEW' : 'LOW_RISK'),
          score: videoMonetizationScore,
          label: 'Individual Video Monetization',
          explanation: videoMonetizationScore > 25
            ? 'Review flagged elements to ensure compliance with YouTube monetization standards.'
            : 'No direct policy warnings identified by local checks performed. This is not a monetization guarantee.'
        },
        advertiserFriendly: {
          status: advertiserScore > 30 ? 'NEEDS_REVIEW' : 'LOW_RISK',
          score: advertiserScore,
          label: 'Advertiser-Friendly Suitability',
          explanation: advertiserScore > 30
            ? 'Specific keywords suggest reviewing ad suitability self-certification.'
            : 'No sensitive policy trigger keywords detected in checked metadata.'
        },
        copyrightSignals: {
          status: copyrightScore > 35 ? 'NEEDS_REVIEW' : 'LOW_RISK',
          score: copyrightScore,
          label: 'Copyright & Third-Party Signals',
          explanation: copyrightScore > 35
            ? 'Contains visual or structural signals that warrant manual review.'
            : 'No direct local copyright flags identified. VideoRisk does not perform YouTube Content ID fingerprinting or database matching.'
        }
      },
      topIssues,
      policyConnections,
      timeline: finalTimeline,
      originalContributionRatio,
      originalContributionStatus,
      reusedContentRatio,
      transformationScore,
      transformationStatus,
      metadataScore: topIssues.some(t => t.domain === 'title' || t.domain === 'description_tags') ? 65 : 95,
      thumbnailScore: thumbnailMetadata
        ? (this.isThumbnailMatchingStandardAspect(thumbnailMetadata, manifestRules.thumbnailStandardAspect) ? 90 : 60)
        : undefined,
      channelProfileSnapshot: channelProfile || undefined,
      detectors: allDetectors,
      benchmarkMetrics: {
        totalProcessingSeconds: timings?.totalProcessingSeconds ?? 0,
        inspectionMs: timings?.inspectionMs ?? 0,
        audioProcessingMs: timings?.audioProcessingMs ?? (input.audioResult.detectors?.audio_silence_volume?.executionDurationMs ?? 0),
        videoAnalysisMs: timings?.videoAnalysisMs ?? (input.videoResult.detectors?.video_scene_cut?.executionDurationMs ?? 0),
        evidenceBuildingMs: timings?.evidenceBuildingMs ?? 0,
        policyReasoningMs: timings?.policyReasoningMs ?? 0,
        framesSampled: input.videoResult.framesSampled,
        scenesDetected: input.videoResult.scenesCount,
      },
      ...(resolvedPolicy.isAttributed
        ? {
            policyVersion: resolvedPolicy.policyVersion,
            policySchemaVersion: resolvedPolicy.policySchemaVersion,
            policySnapshotChecksum: resolvedPolicy.policySnapshotChecksum,
            policyStatus: resolvedPolicy.policyStatus!,
          }
        : {})
    };
  }

  /**
export interface ComparisonOptions {
  originalScanRecord?: { status?: string; error?: string; completedStages?: string[] } | null;
  revisedScanRecord?: { status?: string; error?: string; completedStages?: string[] } | null;
  skippedDomains?: EvidenceDomain[];
  isRevisedFailed?: boolean;
}

  /**
   * Deterministic issue matching between two scans based on:
   * 1. Stable issue ID (if present and non-empty)
   * 2. Domain + Category + semantic match (same policy area, location / timestamp within threshold, or exact label)
   */
  private issuesMatch(a: TopIssue, b: TopIssue, temporalOffsetSeconds: number = 0): boolean {
    if (a.id && b.id && a.id === b.id) {
      return true;
    }
    // Must belong to the exact same domain and category
    if (a.domain !== b.domain || a.category !== b.category) {
      return false;
    }
    // Exact label match
    if (a.what === b.what) {
      return true;
    }
    // If issue type is defined on both, types MUST match
    if (a.type && b.type && a.type !== b.type) {
      return false;
    }

    // Specific keyword scrutiny issues only match if they target the exact same word
    if ((a.type === 'sensitive_title_term' || a.type === 'sensitive_description_term') && a.what !== b.what) {
      return false;
    }

    const samePolicyArea = (a.policyArea || '').trim().toLowerCase() === (b.policyArea || '').trim().toLowerCase();
    const sameWhere = (a.where || '').trim().toLowerCase() === (b.where || '').trim().toLowerCase();

    // Timestamp proximity ONLY applies to video_audio domain where time actually represents media intervals
    if (a.domain === 'video_audio') {
      const aTs = typeof a.timestampSeconds === 'number' ? a.timestampSeconds : this.getFindingTimeSpan(a).start;
      const bTs = typeof b.timestampSeconds === 'number' ? b.timestampSeconds : this.getFindingTimeSpan(b).start;
      const closeTimestamp = Math.abs((aTs + temporalOffsetSeconds) - bTs) <= 5;
      const effectiveSameWhere = Math.abs(temporalOffsetSeconds) <= 2.5 ? sameWhere : false;

      if (samePolicyArea && (effectiveSameWhere || closeTimestamp)) {
        const aPrefix = a.what.split(':')[0].trim();
        const bPrefix = b.what.split(':')[0].trim();
        if (a.type && b.type ? a.type === b.type : (aPrefix === bPrefix || effectiveSameWhere)) {
          return true;
        }
      }
      return false;
    }

    // For non-time domains (title, description_tags, thumbnail, channel_context):
    // Timestamp proximity MUST NOT be used because dummy timestamps (0) falsely match unrelated issues.
    if (a.type && b.type && a.type === b.type) {
      return true;
    }
    const aPrefix = a.what.split(':')[0].trim();
    const bPrefix = b.what.split(':')[0].trim();
    if (samePolicyArea && sameWhere && aPrefix === bPrefix) {
      return true;
    }
    return false;
  }

  /**
   * Deterministically classifies a finding in the video_audio domain as 'audio' | 'visual' | 'unknown'.
   * Enforces strict precedence:
   * 1. Definitive Visual Types always classify as 'visual' (even if evidence mentions audio).
   * 2. Definitive Audio Types always classify as 'audio' (even if evidence mentions video or lacks audio).
   * 3. Non-conflicting type substrings.
   * 4. Provenance analyzer identifiers.
   * 5. Domain-specific category (audio_clarity).
   * 6. Non-conflicting evidence signatures.
   * 7. Any ambiguous or unidentifiable finding returns 'unknown' (never guessed).
   */
  public classifyMediaFindingDomain(issue?: TopIssue): 'audio' | 'visual' | 'unknown' {
    if (!issue || issue.domain !== 'video_audio') return 'unknown';

    const type = issue.type;

    // 1. Strict Type Precedence: Known Visual Types
    const visualTypes = [
      'repeated_visual_footage',
      'slideshow_pattern_detected',
      'template_repetition',
      'scene_pacing_observation'
    ];
    if (type && visualTypes.includes(type)) {
      return 'visual';
    }
    if (type && (type.startsWith('video_') || type.startsWith('visual_'))) {
      return 'visual';
    }

    // 2. Strict Type Precedence: Known Audio Types
    const audioTypes = [
      'silent_audio_track',
      'extended_silence',
      'repeated_audio_segment',
      'acoustic_activity_unverified',
      'audio_mix_unverified',
      'audio_pacing_gap',
      'declared_narration_unverified'
    ];
    if (type && audioTypes.includes(type)) {
      return 'audio';
    }
    if (type && type.startsWith('audio_')) {
      return 'audio';
    }

    // 3. Unambiguous Substring in type
    const typeLower = (type || '').toLowerCase();
    const hasVisualTypeKw = typeLower.includes('visual') || typeLower.includes('slideshow') || typeLower.includes('scene');
    const hasAudioTypeKw = typeLower.includes('audio') || typeLower.includes('silence') || typeLower.includes('acoustic');
    if (hasVisualTypeKw && !hasAudioTypeKw) return 'visual';
    if (hasAudioTypeKw && !hasVisualTypeKw) return 'audio';

    // 4. Provenance Precedence
    const ev = (issue.evidence || '').toLowerCase();
    const hasVisualProv = ev.includes('video_processor:') || ev.includes('ffmpeg:scene_detect') || ev.startsWith('video:');
    const hasAudioProv = ev.includes('audio_processor:') || ev.includes('ffmpeg:silencedetect') || ev.includes('ffmpeg:volumedetect') || ev.startsWith('audio:');
    if (hasVisualProv && !hasAudioProv) return 'visual';
    if (hasAudioProv && !hasVisualProv) return 'audio';

    // 5. Category Precedence (only when type is non-conflicting or absent)
    if ((issue.category as string) === 'audio_clarity') {
      return 'audio';
    }

    // 6. Strict Non-Conflicting Evidence Substrings
    const hasVisualEv = ev.includes('perceptual_hash') || ev.includes('intra_scene') || ev.includes('structural_template');
    const hasAudioEv = ev.includes('pcm_energy') || ev.includes('subband_spectral') || ev.includes('decibel');
    if (hasVisualEv && !hasAudioEv) return 'visual';
    if (hasAudioEv && !hasVisualEv) return 'audio';

    // 7. Ambiguous or unknown: never guess
    return 'unknown';
  }

  /**
   * Helper to identify if a finding is audio-related with strict precedence
   */
  public isAudioFinding(issue?: TopIssue): boolean {
    return this.classifyMediaFindingDomain(issue) === 'audio';
  }

  /**
   * Helper to identify if a finding is visual-related with strict precedence
   */
  public isVisualFinding(issue?: TopIssue): boolean {
    return this.classifyMediaFindingDomain(issue) === 'visual';
  }

  /**
   * Deterministically identifies the responsible detector key for a finding.
   * Never guesses. Returns null if responsible detector cannot be safely determined.
   */
  public getResponsibleDetectorKey(issue?: TopIssue): string | null {
    if (!issue) return null;

    if (issue.domain === 'video_audio') {
      const type = issue.type;

      // 1. Definite Visual Types
      if (type === 'repeated_visual_footage') return 'video_repeated_footage';
      if (type === 'slideshow_pattern_detected') return 'video_slideshow_heuristic';
      if (type === 'template_repetition') return 'video_template_heuristic';
      if (type === 'scene_pacing_observation') return 'video_scene_cut';

      // 2. Definite Audio Types
      if (
        type === 'extended_silence' ||
        type === 'silent_audio_track' ||
        type === 'acoustic_activity_unverified' ||
        type === 'audio_mix_unverified' ||
        type === 'audio_pacing_gap' ||
        type === 'declared_narration_unverified'
      ) {
        return 'audio_silence_volume';
      }
      if (type === 'repeated_audio_segment') return 'audio_repeated_segments';
      if (type === 'speech_unverified' || type === 'missing_voiceover') return 'audio_speech_activity';
      if (type === 'untranscribed_speech') return 'audio_transcription';
      if (type === 'unlicensed_music') return 'audio_music_detection';

      // 3. Provenance-based mapping
      const ev = (issue.evidence || '').toLowerCase();
      if (ev.includes('perceptual_hash_comparator') || ev.includes('frame_repeat') || ev.startsWith('video:repeated_footage')) {
        return 'video_repeated_footage';
      }
      if (ev.includes('intra_scene_invariance') || ev.includes('slideshow')) {
        return 'video_slideshow_heuristic';
      }
      if (ev.includes('structural_template')) {
        return 'video_template_heuristic';
      }
      if (ev.includes('scene_detect') || ev.includes('pts_intervals')) {
        return 'video_scene_cut';
      }
      if (ev.includes('silencedetect') || ev.includes('volumedetect') || ev.startsWith('audio:silencedetect')) {
        return 'audio_silence_volume';
      }
      if (ev.includes('pcm_energy') || ev.includes('subband_spectral')) {
        return 'audio_repeated_segments';
      }
      if (ev.includes('acoustic_energy_modulation')) {
        return 'audio_speech_activity';
      }

      // 4. Category-based fallback
      if ((issue.category as string) === 'audio_clarity') {
        return 'audio_silence_volume';
      }

      // Ambiguous or unknown
      return null;
    }

    if (issue.domain === 'thumbnail') {
      const type = issue.type;
      if (type === 'thumbnail_aspect_ratio' || type === 'thumbnail_resolution' || type === 'thumbnail_file_size') {
        return 'thumbnail_geometry';
      }
      if (type === 'thumbnail_dark' || type === 'thumbnail_luminance') {
        return 'thumbnail_luminance';
      }
      if (type === 'thumbnail_ocr_claim' || type === 'thumbnail_text') {
        return 'thumbnail_ocr';
      }
      if (type === 'thumbnail_contrast' || type === 'thumbnail_low_contrast') {
        return 'thumbnail_contrast';
      }

      const ev = (issue.evidence || '').toLowerCase();
      if (ev.includes('stream_geometry') || ev.includes('ffprobe:dimensions') || ev.includes('ffprobe') || ev.includes('file_size') || ev.includes('stat_file_size')) {
        return 'thumbnail_geometry';
      }
      if (ev.includes('signalstats') || ev.includes('yavg') || ev.includes('luminance')) {
        return 'thumbnail_luminance';
      }
      if (ev.includes('ocr') || ev.includes('text_detect')) {
        return 'thumbnail_ocr';
      }
      if (ev.includes('contrast_evaluator') || ev.includes('overlay_contrast') || ev.includes('text_overlay_contrast')) {
        return 'thumbnail_contrast';
      }

      return null;
    }

    return null;
  }

  /**
   * Extracts start and end timestamps in seconds from TopIssue (where string or timestampSeconds)
   */
  private getFindingTimeSpan(issue?: TopIssue): { start: number; end: number } {
    let start = typeof issue?.timestampSeconds === 'number' ? issue.timestampSeconds : 0;
    let end = start;

    if (issue?.where) {
      const timeRegex = /(?:(\d{1,2}):)?(\d{1,2}):(\d{2})/g;
      const matches = Array.from(issue.where.matchAll(timeRegex));
      if (matches.length > 0) {
        const parsedSeconds: number[] = [];
        for (const m of matches) {
          const h = m[1] ? parseInt(m[1], 10) : 0;
          const min = parseInt(m[2], 10);
          const sec = parseInt(m[3], 10);
          parsedSeconds.push(h * 3600 + min * 60 + sec);
        }
        if (parsedSeconds.length === 1) {
          start = parsedSeconds[0];
          end = parsedSeconds[0];
        } else if (parsedSeconds.length >= 2) {
          start = Math.min(parsedSeconds[0], parsedSeconds[1]);
          end = Math.max(parsedSeconds[0], parsedSeconds[1]);
        }
      }
    }

    return { start, end };
  }

  /**
   * Determines if a domain detector in the revised scan has sufficient evidence
   * and completed execution to legitimately verify the absence/resolution of an issue.
   */
  /**
   * Determines if a domain detector in the revised scan has sufficient evidence
   * and completed execution to legitimately verify the absence/resolution of an issue.
   */
  public canVerifyResolution(
    domain: EvidenceDomain,
    originalReport: RiskReport,
    revisedReport: RiskReport,
    options?: ComparisonOptions,
    origIssue?: TopIssue,
    precomputedFpResult?: FingerprintComparisonResult
  ): { verifiable: boolean; reason?: string; detectorVersionMatch?: boolean } {
    let rescanManifest = this.getBaselineDefaultManifest();
    if (options?.policyManifest !== undefined && options?.policyManifest !== null) {
      const structCheck = validatePolicyManifestStructure(options.policyManifest);
      if (!structCheck.valid) {
        throw new PolicyManifestIntegrityError(
          `Invalid policyManifest for re-scan verification: ${structCheck.reason}`
        );
      }
      rescanManifest = options.policyManifest;
    }
    const requireSameMediaIdentity =
      rescanManifest.rules.rescanVerification.requireSameMediaIdentityForUnmodifiedResolution;
    const requireRiskNoSignal =
      rescanManifest.rules.rescanVerification.requireRiskSignalDetectorsNoSignalDetected;
    const detectorMappings = rescanManifest.detectorMappings;
    const riskSignalDetectors = new Set(rescanManifest.riskSignalDetectors);

    // 1. Revised scan failure / incomplete check
    if (options?.isRevisedFailed) {
      return { verifiable: false, reason: 'revised scan job failed', detectorVersionMatch: false };
    }
    if (options?.revisedScanRecord?.status === 'FAILED') {
      return { verifiable: false, reason: 'revised scan status is FAILED', detectorVersionMatch: false };
    }
    if (options?.revisedScanRecord && options.revisedScanRecord.status !== 'COMPLETED') {
      return { verifiable: false, reason: `revised scan is not completed (status: ${options.revisedScanRecord.status})`, detectorVersionMatch: false };
    }
    if (options?.revisedScanRecord?.error) {
      return { verifiable: false, reason: `revised scan error: ${options.revisedScanRecord.error}`, detectorVersionMatch: false };
    }

    const fpResult =
      precomputedFpResult ??
      evaluateFingerprintPair(
        options?.originalFingerprints,
        options?.revisedFingerprints,
        options?.originalScanRecord?.metadata,
        options?.revisedScanRecord?.metadata
      );
    let fpAssessment: { verifiable: boolean; reason?: string; excisionConfirmed?: boolean } | null = null;

    // 1b. Revised scan media validity check
    if (domain === 'video_audio') {
      // If options are provided (production & explicit options testing), revisedScanRecord & metadata are required
      if (options) {
        if (!options.revisedScanRecord) {
          return { verifiable: false, reason: 'revised scan record unavailable to verify resolution', detectorVersionMatch: false };
        }
        if (!options.revisedScanRecord.metadata) {
          return { verifiable: false, reason: 'revised media metadata unavailable to verify resolution', detectorVersionMatch: false };
        }
      }

      const revMeta = options?.revisedScanRecord?.metadata;
      if (revMeta) {
        if (typeof revMeta.durationSeconds === 'number' && (revMeta.durationSeconds <= 0 || isNaN(revMeta.durationSeconds))) {
          return { verifiable: false, reason: 'revised scan media has zero or invalid duration', detectorVersionMatch: false };
        }
        if (typeof revMeta.originalSize === 'number' && revMeta.originalSize <= 0) {
          return { verifiable: false, reason: 'revised scan media is empty (0 bytes)', detectorVersionMatch: false };
        }
        const hasVideoStream = Boolean((revMeta.width && revMeta.width > 0) || revMeta.videoCodec);
        if (this.isVisualFinding(origIssue) && !hasVideoStream) {
          return { verifiable: false, reason: 'revised scan contains no video stream to verify visual resolution', detectorVersionMatch: false };
        }
        if (this.isAudioFinding(origIssue) && !revMeta.hasAudio && !revMeta.audioCodec) {
          return { verifiable: false, reason: 'revised scan contains no audio track to verify audio issue resolution', detectorVersionMatch: false };
        }

        const { start: findingStart, end: findingEnd } = this.getFindingTimeSpan(origIssue);
        if (fpResult.fingerprintsAvailable) {
          fpAssessment = assessIssueResolutionWithFingerprints({
            fpResult,
            findingModality: this.classifyMediaFindingDomain(origIssue),
            findingStart,
            findingEnd,
            origDuration: options?.originalScanRecord?.metadata?.durationSeconds,
            revDuration: revMeta.durationSeconds,
          });
        }

        const targetTimestamp = findingEnd > findingStart ? findingEnd : (typeof origIssue?.timestampSeconds === 'number' ? origIssue.timestampSeconds : findingStart);
        const allowTargetedExcision = Boolean(fpAssessment?.verifiable && fpAssessment?.excisionConfirmed);
        if (!allowTargetedExcision) {
          if (targetTimestamp > 0 && typeof revMeta.durationSeconds === 'number' && revMeta.durationSeconds < targetTimestamp) {
            return { verifiable: false, reason: `revised scan media duration (${revMeta.durationSeconds}s) is shorter than baseline issue timestamp (${targetTimestamp}s)`, detectorVersionMatch: false };
          }
          if (targetTimestamp === 0 && findingEnd > 0 && typeof revMeta.durationSeconds === 'number' && revMeta.durationSeconds < findingEnd) {
            return { verifiable: false, reason: `revised scan media duration (${revMeta.durationSeconds}s) is shorter than baseline issue timestamp (${findingEnd}s)`, detectorVersionMatch: false };
          }
        }

        // Identical media file check: byte-for-byte identical files cannot resolve media-level defects when required by manifest
        if (requireSameMediaIdentity) {
          const origSha = options?.originalScanRecord?.metadata?.sha256;
          const revSha = revMeta.sha256;
          const isValidHex64 = (h?: string): boolean => typeof h === 'string' && /^[a-fA-F0-9]{64}$/.test(h.trim());
          if (isValidHex64(origSha) && isValidHex64(revSha) && origSha!.trim().toLowerCase() === revSha!.trim().toLowerCase()) {
            return { verifiable: false, reason: 'revised media is byte-for-byte identical to baseline (matching SHA-256); media-level findings cannot be resolved without media modifications', detectorVersionMatch: false };
          }
        }
      }
    }

    // 2. Baseline scan completeness check
    const origDomain = originalReport?.domainReports?.[domain];
    if (!origDomain) {
      return { verifiable: false, reason: 'baseline scan missing domain report', detectorVersionMatch: false };
    }
    if (options?.originalScanRecord?.status === 'FAILED') {
      return { verifiable: false, reason: 'baseline scan was incomplete/failed', detectorVersionMatch: false };
    }
    if (options?.originalScanRecord && options.originalScanRecord.status !== 'COMPLETED') {
      return { verifiable: false, reason: 'baseline scan was incomplete/failed', detectorVersionMatch: false };
    }

    // 3. Skipped detector check
    if (options?.skippedDomains && options.skippedDomains.includes(domain)) {
      return { verifiable: false, reason: `detector for ${domain} was skipped`, detectorVersionMatch: false };
    }

    // 4. Revised domain report status check
    const revDomain = revisedReport?.domainReports?.[domain];
    if (!revDomain) {
      return { verifiable: false, reason: `revised scan missing domain assessment for ${domain}`, detectorVersionMatch: false };
    }
    if (revDomain.status === 'NOT_PROVIDED') {
      return { verifiable: false, reason: `detector for ${domain} was not provided in revised scan`, detectorVersionMatch: false };
    }
    if (revDomain.status === 'NOT_ASSESSED') {
      return { verifiable: false, reason: `detector for ${domain} was not assessed`, detectorVersionMatch: false };
    }
    if (revDomain.status === 'ANALYSIS_UNAVAILABLE') {
      return { verifiable: false, reason: `analysis for ${domain} was unavailable`, detectorVersionMatch: false };
    }
    if (revDomain.status === 'INSUFFICIENT_EVIDENCE') {
      return { verifiable: false, reason: `detector for ${domain} reported insufficient evidence`, detectorVersionMatch: false };
    }
    if ((revDomain.status as string) === 'ERROR') {
      return { verifiable: false, reason: `detector for ${domain} encountered an execution error`, detectorVersionMatch: false };
    }

    // 5. Detector-level verification for domains with instrumented detectors (video_audio, thumbnail)
    if ((domain === 'video_audio' || domain === 'thumbnail') && origIssue) {
      const responsibleKey = this.getResponsibleDetectorKey(origIssue);
      if (!responsibleKey) {
        return { verifiable: false, reason: 'unable to safely determine responsible detector for finding', detectorVersionMatch: false };
      }

      // Fail-closed detector verification:
      // Report fields (e.g. evaluatedPoliciesCount) MUST NEVER authorize a bypass.
      // Explicit test-only injection is permitted ONLY when explicitly flagged in test options AND executing under an active test environment.
      const isTestEnv = (
        !isProductionEnvironment(process.env) &&
        (process.env.NODE_ENV === 'test' ||
         process.env.VIDEORISK_TEST_RUN === 'true') &&
        Boolean(process.argv && process.argv.some(arg => arg.includes('.test.') || arg.includes('/tests/') || arg.endsWith('test.ts') || arg.includes('runAllTests'))) &&
        !Boolean(process.argv && process.argv.some(arg => arg.includes('server.ts') || arg.includes('server.js')))
      );
      const isLegacyTestFixture = Boolean(
        options?._testOnlyLegacyFixture === true && isTestEnv
      );

      if (!isLegacyTestFixture) {
        const revDetectors = revisedReport.detectors;
        const allowedNames = detectorMappings[responsibleKey] || [responsibleKey];

        if (!revDetectors || typeof revDetectors !== 'object' || Object.keys(revDetectors).length === 0) {
          return { verifiable: false, reason: `responsible detector (${responsibleKey}) execution record is missing from revised scan`, detectorVersionMatch: false };
        }

        // 1. Identify responsible detector candidate
        let detectorReport: DetectorReport | undefined;

        const byKey = revDetectors[responsibleKey];
        if (byKey && typeof byKey === 'object') {
          if (byKey.detectorName && typeof byKey.detectorName === 'string' && allowedNames.includes(byKey.detectorName.trim())) {
            detectorReport = byKey;
          }
        }

        // If not matched under primary key, check alternate entries with matching allowed detectorName
        if (!detectorReport) {
          detectorReport = Object.values(revDetectors).find(d => 
            d && typeof d === 'object' && typeof d.detectorName === 'string' && allowedNames.includes(d.detectorName.trim())
          );
        }

        if (!detectorReport) {
          const hasRecordWithoutName = Boolean(byKey && typeof byKey === 'object' && (!byKey.detectorName || typeof byKey.detectorName !== 'string' || byKey.detectorName.trim() === ''));
          const hasUnapprovedName = Boolean(byKey && typeof byKey === 'object' && byKey.detectorName && !allowedNames.includes(byKey.detectorName.trim()));
          const reasonDetail = hasRecordWithoutName
            ? ': missing detectorName'
            : (hasUnapprovedName ? `: unapproved detector identity "${byKey.detectorName}"` : '');
          return { 
            verifiable: false, 
            reason: `responsible detector (${responsibleKey}) execution record is missing from revised scan${reasonDetail}`,
            detectorVersionMatch: false
          };
        }

        // 2. Validate detector status exists and is non-empty
        const rawStatus = detectorReport.status;
        if (!rawStatus || typeof rawStatus !== 'string' || (rawStatus as string).trim() === '') {
          return { 
            verifiable: false, 
            reason: `responsible detector (${responsibleKey}) execution status is missing or undefined in revised scan`,
            detectorVersionMatch: false
          };
        }

        // 3. Explicitly fail closed on known failure/unavailable/incomplete execution statuses
        if (rawStatus === 'NOT_ASSESSED') {
          return { verifiable: false, reason: `responsible detector (${responsibleKey}) was not assessed (NOT_ASSESSED) in revised scan`, detectorVersionMatch: false };
        }
        if (rawStatus === 'ANALYSIS_UNAVAILABLE') {
          return { verifiable: false, reason: `analysis for responsible detector (${responsibleKey}) was unavailable (ANALYSIS_UNAVAILABLE) in revised scan`, detectorVersionMatch: false };
        }
        if (rawStatus === 'NOT_PROVIDED') {
          return { verifiable: false, reason: `responsible detector (${responsibleKey}) was not provided (NOT_PROVIDED) in revised scan`, detectorVersionMatch: false };
        }
        if (rawStatus === 'INSUFFICIENT_EVIDENCE') {
          return { verifiable: false, reason: `responsible detector (${responsibleKey}) reported insufficient evidence (INSUFFICIENT_EVIDENCE) in revised scan`, detectorVersionMatch: false };
        }
        if ((rawStatus as string) === 'ERROR' || detectorReport.failureReason) {
          return { verifiable: false, reason: `responsible detector (${responsibleKey}) encountered an execution error (ERROR): ${detectorReport.failureReason || 'execution failure'}`, detectorVersionMatch: false };
        }

        // 4. Detector Version validation: verify compatibility when versioning is specified
        const origDetectors = originalReport.detectors;
        let origDetReport: DetectorReport | undefined;
        if (origDetectors && typeof origDetectors === 'object') {
          const origByKey = origDetectors[responsibleKey];
          if (origByKey && typeof origByKey === 'object' && origByKey.detectorName && allowedNames.includes(origByKey.detectorName.trim())) {
            origDetReport = origByKey;
          } else {
            origDetReport = Object.values(origDetectors).find(d =>
              d && typeof d === 'object' && typeof d.detectorName === 'string' && allowedNames.includes(d.detectorName.trim())
            );
          }
        }

        let versionMatch = true;
        if (detectorReport.version && typeof detectorReport.version === 'string' && detectorReport.version.trim() !== '') {
          if (origDetReport?.version && typeof origDetReport.version === 'string' && origDetReport.version.trim() !== '') {
            const origMajor = origDetReport.version.trim().split('.')[0];
            const revMajor = detectorReport.version.trim().split('.')[0];
            if (origMajor !== revMajor) {
              return {
                verifiable: false,
                reason: `responsible detector (${responsibleKey}) major version mismatch (baseline: ${origDetReport.version}, revised: ${detectorReport.version})`,
                detectorVersionMatch: false
              };
            }
          }
        } else if (origDetReport?.version && typeof origDetReport.version === 'string' && origDetReport.version.trim() !== '') {
          return {
            verifiable: false,
            reason: `responsible detector (${responsibleKey}) version missing in revised scan (baseline required: ${origDetReport.version})`,
            detectorVersionMatch: false
          };
        }

        // 5. For Risk Signal Detectors: 'DETECTED' means active risk signal was found!
        // A risk detector reporting DETECTED cannot verify that the risk is resolved (when enforced by manifest).
        if (requireRiskNoSignal && riskSignalDetectors.has(responsibleKey) && rawStatus === 'DETECTED') {
          return { verifiable: false, reason: `responsible detector (${responsibleKey}) detected active risk signals (DETECTED) in revised scan; resolution cannot be verified`, detectorVersionMatch: true };
        }

        // 6. Strict Allowlist of successful verification statuses
        // Risk signal detectors must explicitly confirm clean absence of risk signals: ['NO_SIGNAL_DETECTED'] (when enforced by manifest).
        // Non-risk signal / measurement detectors confirm successful measurement execution: ['DETECTED', 'NO_SIGNAL_DETECTED'].
        const allowedStatuses = (requireRiskNoSignal && riskSignalDetectors.has(responsibleKey))
          ? ['NO_SIGNAL_DETECTED']
          : ['DETECTED', 'NO_SIGNAL_DETECTED'];

        if (!allowedStatuses.includes(rawStatus)) {
          return { 
            verifiable: false, 
            reason: `responsible detector (${responsibleKey}) reported non-verifiable or unknown status (${rawStatus}) in revised scan`,
            detectorVersionMatch: true
          };
        }

        const shouldEnforceFpResolution = requireSameMediaIdentity || fpResult.status !== 'BYTE_IDENTICAL';
        if (domain === 'video_audio' && fpResult.fingerprintsAvailable && shouldEnforceFpResolution) {
          if (!fpAssessment) {
            const { start: findingStart, end: findingEnd } = this.getFindingTimeSpan(origIssue);
            fpAssessment = assessIssueResolutionWithFingerprints({
              fpResult,
              findingModality: this.classifyMediaFindingDomain(origIssue),
              findingStart,
              findingEnd,
              origDuration: options?.originalScanRecord?.metadata?.durationSeconds,
              revDuration: options?.revisedScanRecord?.metadata?.durationSeconds,
            });
          }
          if (!fpAssessment.verifiable) {
            return {
              verifiable: false,
              reason: fpAssessment.reason || fpResult.summary,
              detectorVersionMatch: versionMatch
            };
          }
        }

        return { verifiable: true, detectorVersionMatch: versionMatch };
      }
    }

    return { verifiable: true, detectorVersionMatch: true };
  }

  /**
   * Compares Original Scan vs Revised Re-Scan with strict evidence-backed resolution tracking
   */
  public generateComparison(
    originalReport: RiskReport, 
    revisedReport: RiskReport,
    options?: ComparisonOptions
  ): ReScanComparison {
    if (options?.policyManifest !== undefined && options?.policyManifest !== null) {
      const structCheck = validatePolicyManifestStructure(options.policyManifest);
      if (!structCheck.valid) {
        throw new PolicyManifestIntegrityError(
          `Invalid policyManifest for re-scan comparison: ${structCheck.reason}`
        );
      }
    }

    const originalSignals = (originalReport.topIssues || []).length;
    const revisedSignals = (revisedReport.topIssues || []).length;
    const signalsDelta = revisedSignals - originalSignals;

    const origIssues = originalReport.topIssues || [];
    const revIssues = revisedReport.topIssues || [];

    const resolvedIssues: string[] = [];
    const remainingIssues: string[] = [];
    const notVerifiedIssues: string[] = [];

    const fpResult = evaluateFingerprintPair(
      options?.originalFingerprints,
      options?.revisedFingerprints,
      options?.originalScanRecord?.metadata,
      options?.revisedScanRecord?.metadata
    );
    const verifiedOffset =
      fpResult.fingerprintsAvailable &&
      fpResult.versionCompatible &&
      fpResult.status !== 'UNRELATED_MEDIA' &&
      fpResult.status !== 'MISSING_OR_CORRUPTED'
        ? fpResult.detectedOffsetSeconds
        : 0;

    // Map each baseline issue to matching revised issues (accounting for verified fingerprint temporal offset)
    const origToRevMatches: number[][] = origIssues.map(origIssue => {
      const matches: number[] = [];
      revIssues.forEach((revIssue, revIdx) => {
        if (this.issuesMatch(origIssue, revIssue, verifiedOffset)) {
          matches.push(revIdx);
        }
      });
      return matches;
    });

    // Map each revised issue to matching baseline issues
    const revToOrigMatches: number[][] = revIssues.map((revIssue, revIdx) => {
      const matches: number[] = [];
      origIssues.forEach((origIssue, origIdx) => {
        if (this.issuesMatch(origIssue, revIssue, verifiedOffset)) {
          matches.push(origIdx);
        }
      });
      return matches;
    });

    const matchedRevIndices = new Set<number>();

    // Evaluate each baseline issue
    origIssues.forEach((origIssue, origIdx) => {
      const matchingRevIndices = origToRevMatches[origIdx];

      if (matchingRevIndices.length === 0) {
        // No match in revised scan: check if resolution is verifiable
        const verification = this.canVerifyResolution(origIssue.domain, originalReport, revisedReport, options, origIssue, fpResult);
        if (verification.verifiable) {
          resolvedIssues.push(origIssue.what);
        } else {
          notVerifiedIssues.push(`${origIssue.what} (NOT VERIFIED — ${verification.reason})`);
        }
      } else if (matchingRevIndices.length === 1) {
        const revIdx = matchingRevIndices[0];
        // Check if that revised issue is uniquely matched to this baseline issue
        if (revToOrigMatches[revIdx].length === 1) {
          // Clean 1-to-1 match: persisting issue
          matchedRevIndices.add(revIdx);
          remainingIssues.push(`${origIssue.where}: ${origIssue.what}`);
        } else {
          // Ambiguous: multiple baseline issues match this single revised finding
          matchedRevIndices.add(revIdx);
          notVerifiedIssues.push(`${origIssue.what} (NOT VERIFIED — ambiguous matching across baseline issues)`);
        }
      } else {
        // Ambiguous: multiple revised issues match this single baseline issue
        matchingRevIndices.forEach(idx => matchedRevIndices.add(idx));
        notVerifiedIssues.push(`${origIssue.what} (NOT VERIFIED — ambiguous matching across multiple revised issues)`);
      }
    });

    // Unmatched revised issues are NEW issues
    const newIssues: string[] = [];
    revIssues.forEach((revIssue, idx) => {
      if (!matchedRevIndices.has(idx) && revToOrigMatches[idx].length === 0) {
        newIssues.push(`${revIssue.where}: ${revIssue.what}`);
      }
    });

    const improvements: string[] = [];
    if (
      typeof originalReport.originalContributionRatio === 'number' && 
      typeof revisedReport.originalContributionRatio === 'number' &&
      revisedReport.originalContributionRatio > originalReport.originalContributionRatio
    ) {
      improvements.push(`Original commentary increased from ${originalReport.originalContributionRatio}% to ${revisedReport.originalContributionRatio}%`);
    }
    if (
      typeof originalReport.reusedContentRatio === 'number' &&
      typeof revisedReport.reusedContentRatio === 'number' &&
      revisedReport.reusedContentRatio < originalReport.reusedContentRatio
    ) {
      improvements.push(`Reused material reduced from ${originalReport.reusedContentRatio}% to ${revisedReport.reusedContentRatio}%`);
    }
    if (originalReport.overallRisk !== revisedReport.overallRisk) {
      improvements.push(`Overall risk evolved from ${originalReport.overallRisk} to ${revisedReport.overallRisk}`);
    }
    if (resolvedIssues.length > 0) {
      improvements.push(`${resolvedIssues.length} prior risk signal(s) verifiably resolved with evidence`);
    }

    // Media version identity tracking via SHA-256 & perceptual fingerprints
    const origSha = options?.originalScanRecord?.metadata?.sha256;
    const revSha = options?.revisedScanRecord?.metadata?.sha256;
    const isValidSha = (h?: string): boolean => typeof h === 'string' && /^[a-fA-F0-9]{64}$/.test(h.trim());
    const validOrig = isValidSha(origSha);
    const validRev = isValidSha(revSha);
    const hasBothHashes = Boolean(validOrig && validRev);
    const isIdenticalMedia = Boolean(hasBothHashes && origSha!.trim().toLowerCase() === revSha!.trim().toLowerCase());
    const comparisonStatus: 'IDENTICAL' | 'DIFFERENT' | 'UNVERIFIED' = hasBothHashes
      ? (isIdenticalMedia ? 'IDENTICAL' : 'DIFFERENT')
      : 'UNVERIFIED';

    const mediaIdentity = (origSha || revSha || options?.originalScanRecord?.metadata || options?.revisedScanRecord?.metadata || fpResult.fingerprintsAvailable) ? {
      originalSha256: origSha,
      revisedSha256: revSha,
      isIdenticalMedia,
      comparisonStatus,
      fingerprintVerificationStatus: fpResult.status,
      detectedOffsetSeconds: fpResult.fingerprintsAvailable ? fpResult.detectedOffsetSeconds : undefined,
      visualMatchedRatio: fpResult.visualMatchedRatio,
      audioMatchedRatio: fpResult.audioMatchedRatio,
      crossModalDisagreement: fpResult.crossModalDisagreement,
      fingerprintSummary: fpResult.fingerprintsAvailable ? fpResult.summary : undefined,
    } : undefined;

    if (mediaIdentity) {
      if (hasBothHashes) {
        if (isIdenticalMedia) {
          improvements.push('Note: Re-scan analyzed an identical media file version (matching SHA-256).');
        } else if (fpResult.fingerprintsAvailable) {
          improvements.push(`Media fingerprint verification: ${fpResult.status} — ${fpResult.summary}`);
        } else {
          improvements.push('Verified revised media file version (different SHA-256). Note: SHA-256 establishes file identity only; it does not verify visual content changes, originality, or copyright clearance.');
        }
      } else if (fpResult.fingerprintsAvailable) {
        improvements.push(`Media fingerprint verification: ${fpResult.status} — ${fpResult.summary}`);
      } else {
        improvements.push('Note: Media SHA-256 identity comparison unverified (hash missing on one version).');
      }
    }

    // Honest, factual comparison summary:
    // Never claim 'Re-scan verified' or complete pass if any issues persist, new issues appeared, or unverified findings remain.
    let comparisonSummary: string;
    if (resolvedIssues.length > 0 && remainingIssues.length === 0 && newIssues.length === 0 && notVerifiedIssues.length === 0) {
      comparisonSummary = `Re-scan verified. Resolved ${resolvedIssues.length} prior risk signal(s) with evidence.`;
    } else if (resolvedIssues.length > 0) {
      const parts: string[] = [];
      parts.push(`${resolvedIssues.length} resolved`);
      if (remainingIssues.length > 0) parts.push(`${remainingIssues.length} persisting`);
      if (newIssues.length > 0) parts.push(`${newIssues.length} new`);
      if (notVerifiedIssues.length > 0) parts.push(`${notVerifiedIssues.length} unverified`);
      comparisonSummary = `Re-scan completed with mixed results (${parts.join(', ')}). Prior findings cannot be certified as fully resolved.`;
    } else if (notVerifiedIssues.length > 0) {
      comparisonSummary = `Re-scan completed. Issue resolution could not be verified (${notVerifiedIssues.length} item(s) unverified due to insufficient evidence or unassessed detectors).`;
    } else if (remainingIssues.length > 0) {
      comparisonSummary = `Re-scan completed. Previously detected issue(s) remain present (${remainingIssues.length} issue(s) persisting).`;
    } else if (newIssues.length > 0) {
      comparisonSummary = `Re-scan completed. New issue(s) detected in the latest scan (${newIssues.length} new signal(s)).`;
    } else if (originalSignals === 0 && revisedSignals === 0) {
      comparisonSummary = 'Baseline and revised scans both show clean status. No issues required resolution.';
    } else {
      comparisonSummary = 'Re-scan completed. No prior risk issues to compare.';
    }

    return {
      originalScanId: originalReport.scanId,
      revisedScanId: revisedReport.scanId,
      originalRisk: originalReport.overallRisk,
      revisedRisk: revisedReport.overallRisk,
      originalSignalsCount: originalSignals,
      revisedSignalsCount: revisedSignals,
      signalsDelta,
      resolvedIssues,
      remainingIssues,
      newIssues,
      notVerifiedIssues,
      improvements,
      comparisonSummary,
      originalRatios: {
        originalContribution: originalReport.originalContributionRatio ?? null,
        reusedContent: originalReport.reusedContentRatio
      },
      revisedRatios: {
        originalContribution: revisedReport.originalContributionRatio ?? null,
        reusedContent: revisedReport.reusedContentRatio
      },
      mediaIdentity
    };
  }

  /**
   * Test-only helper to run comparisons for legacy mock test fixtures without instrumented detector records.
   * STRICTLY rejected in non-test production environments.
   */
  public generateComparisonForLegacyTestFixture(
    originalReport: RiskReport,
    revisedReport: RiskReport,
    options?: ComparisonOptions
  ): ReScanComparison {
    const isTestEnv = (
      !isProductionEnvironment(process.env) &&
      (process.env.NODE_ENV === 'test' ||
       process.env.VIDEORISK_TEST_RUN === 'true') &&
      Boolean(process.argv && process.argv.some(arg => arg.includes('.test.') || arg.includes('/tests/') || arg.endsWith('test.ts') || arg.includes('runAllTests'))) &&
      !Boolean(process.argv && process.argv.some(arg => arg.includes('server.ts') || arg.includes('server.js')))
    );
    if (!isTestEnv) {
      throw new Error('generateComparisonForLegacyTestFixture is forbidden in production environments');
    }
    return this.generateComparison(originalReport, revisedReport, {
      ...options,
      _testOnlyLegacyFixture: true
    });
  }
}


export const policyIntelligenceEngine = new PolicyIntelligenceEngine();
