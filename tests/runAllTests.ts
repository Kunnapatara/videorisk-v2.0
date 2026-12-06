import path from 'path';
import fs from 'fs';
import { enforceTestDatabaseIsolation, verifyStorageTestDatabase } from '../src/server/storage/testIsolation';

// ----------------------------------------------------------------------------
// TEST RUNNER DATABASE ISOLATION:
// Explicitly establish dedicated test database BEFORE importing storage or routes.
// Guarantees automated tests cannot silently use or wipe production videorisk.db!
// ----------------------------------------------------------------------------
process.env.VIDEORISK_TEST_RUN = 'true';
const testDbResolution = enforceTestDatabaseIsolation();

async function main() {
  console.log('######################################################');
  console.log('# VIDEORISK.COM — MASTER VERIFICATION TEST SUITE     #');
  console.log('# Security, Isolation, Context & Capability Proofs   #');
  console.log('######################################################');
  console.log(`[Database Isolation] Active Test Database: ${testDbResolution.resolvedPath} (${testDbResolution.source})\n`);

  const startTime = Date.now();

  try {
    // Dynamically import test suites and storage AFTER DATABASE_PATH is locked to test db
    const { storage } = await import('../src/server/storage');

    // Verify the resolved database path before any test performs storage mutations
    verifyStorageTestDatabase((storage as any).dbPath, testDbResolution.resolvedPath);

    const { runAuthAndOwnershipTests } = await import('./auth_and_ownership.test');
    const { runProductCapabilitiesTests } = await import('./product_capabilities.test');
    const { runPersistenceAndBillingHardeningTests } = await import('./persistence_and_billing_hardening.test');
    const { runStorageFailClosedTests } = await import('./storage_fail_closed.test');
    const { runFreeCreditHardeningTests } = await import('./free_credit_hardening.test');
    const { runEvidenceIntegrityHardeningTests } = await import('./evidence_integrity_hardening.test');
    const { runSqliteStorageAndQueueTests } = await import('./sqlite_storage_and_queue.test');
    const { runPasswordRecoveryTests } = await import('./password_recovery.test');
    const { runSecurityRetentionAndE2ETests } = await import('./security_retention_and_e2e.test');
    const { runLeaseFencingAndHeartbeatTests } = await import('./lease_fencing_and_heartbeat.test');
    const { runScanDeletionAndMediaCleanupTests } = await import('./scan_deletion_and_media_cleanup.test');
    const { runRateLimitingAndAbuseProtectionTests } = await import('./rate_limiting_and_abuse_protection.test');
    const { runComprehensiveDefectAndPipelineTests } = await import('./comprehensive_defect_and_pipeline_verification.test');
    const { runVisualDuplicateBenchmark } = await import('./visual_duplicate_benchmark.test');
    const { runP1DefectRemediationTests } = await import('./p1_defect_remediation.test');
    const { runPhase1StripeReliabilityAndLifecycleTests } = await import('./phase1_stripe_reliability_and_lifecycle.test');
    const { runPhase2DetectionValidationTests } = await import('./phase2_detection_validation.test');
    const { runPhase3ChannelIntelligenceTests } = await import('./phase3_channel_intelligence.test');
    const { runEvidenceIntegrityRegressionTests } = await import('./evidence_integrity_regression.test');
    const { runGroundTruthBenchmark } = await import('./ground_truth_benchmark');
    const { runPricingAndMembershipJourneyTests } = await import('./pricing_and_membership_journey.test');

    // Narrowly scoped cleanup of test-specific rate limits (never deletes real/unrelated records)
    await storage.rateLimits.clearRateLimits?.();

    // Run Suite 1
    await runAuthAndOwnershipTests();

    // Run Suite 2
    await runProductCapabilitiesTests();

    // Run Suite 3
    await runPersistenceAndBillingHardeningTests();

    // Run Suite 4: Storage Fail-Closed
    await runStorageFailClosedTests();

    // Run Suite 5: Free Credit Claim Hardening
    await runFreeCreditHardeningTests();

    // Run Suite 6: Evidence Integrity Hardening & Credit Refund
    await runEvidenceIntegrityHardeningTests();

    // Run Suite 7: Durable SQLite Storage & Job Queue
    await runSqliteStorageAndQueueTests();

    // Run Suite 8: Secure Password Recovery
    await runPasswordRecoveryTests();

    // Run Suite 9: Security, Retention & Real Media E2E
    await runSecurityRetentionAndE2ETests();

    // Run Suite 10: Lease Fencing, Heartbeat & Stale Worker Protection
    await runLeaseFencingAndHeartbeatTests();

    // Run Suite 11: Scan Deletion & Billing Configuration
    await runScanDeletionAndMediaCleanupTests();

    // Run Suite 12: Route-Level Rate Limiting & Abuse Protection
    await runRateLimitingAndAbuseProtectionTests();

    // Run Suite 13: Comprehensive Defect & Pipeline Verification
    await runComprehensiveDefectAndPipelineTests();

    // Run Suite 14: Visual Duplicate & Slideshow Benchmark
    await runVisualDuplicateBenchmark();

    // Run Suite 15: Priority 1 Defect Remediation
    await runP1DefectRemediationTests();

    // Run Suite 16: Phase 1 Stripe Reliability & Lifecycle
    await runPhase1StripeReliabilityAndLifecycleTests();

    // Run Suite 17: Phase 2 Detection Validation & Benchmarks
    await runPhase2DetectionValidationTests();

    // Run Suite 18: Phase 3 Channel Intelligence
    await runPhase3ChannelIntelligenceTests();

    // Run Suite 19: Evidence Integrity & Regression Verification
    await runEvidenceIntegrityRegressionTests();

    // Run Suite 20: Ground-Truth Benchmark & Evidence Validation
    await runGroundTruthBenchmark();

    // Run Suite 21: Customer-Facing Pricing & Membership Journey
    await runPricingAndMembershipJourneyTests();

    // Run Suite 22: Phase 1–3 Integrity Enforcement (Re-scan, Concurrency, Gradient Mirroring)
    const { runPhase123IntegrityEnforcementTests } = await import('./phase1_2_3_integrity_enforcement.test');
    await runPhase123IntegrityEnforcementTests();

    // Run Suite 23: Canonical Production Predicate & Server Mode Enforcement
    const { runServerProductionPredicateTests } = await import('./server_production_predicate.test');
    await runServerProductionPredicateTests();

    // Run Suite 24: Group A & B Production Security Remediation (Storage, Whisper, Reset Token)
    const { runGroupABSecurityRemediationTests } = await import('./security_remediation_group_ab.test');
    await runGroupABSecurityRemediationTests();

    // Run Suite 25: Production Readiness Remediation (SMTP Email, devResetToken Contract, Staging Stripe Config)
    const { runProductionReadinessTests } = await import('./production_readiness_remediation.test');
    await runProductionReadinessTests();

    // Run Suite 26: Analytics Foundation Completion (Migration 010, Event Service, Funnel & Security)
    const { runAnalyticsFoundationTests } = await import('./analytics_foundation.test');
    await runAnalyticsFoundationTests();

    // Run Suite 27: Owner Identity, Admin Authorization & Unlimited-Credit Owner Testing Mode
    const { runOwnerTestingAndAdminAuthTests } = await import('./owner_testing_and_admin_auth.test');
    await runOwnerTestingAndAdminAuthTests();

    // Run Suite 28: Upload Response Handling, Backend JSON Consistency & Media Resilience
    const { runUploadResponseAndMediaResilienceTests } = await import('./upload_response_and_media_resilience.test');
    await runUploadResponseAndMediaResilienceTests();

    // Run Suite 29: Purchase Analytics Payment Evidence & Subscription Separation
    const { runPurchaseAnalyticsPaymentEvidenceTests } = await import('./purchase_analytics_payment_evidence.test');
    await runPurchaseAnalyticsPaymentEvidenceTests();

    // Run Suite 30: Configuration Integrity Remediation (Workstreams 1-8)
    const { runConfigIntegrityRemediationTests } = await import('./config_integrity_remediation.test');
    await runConfigIntegrityRemediationTests();

    // Run Suite 31: Phase 1 Launch Blockers (Operational Metrics Admin, Security Headers, Legal Pages, Account Deletion, Retention)
    const { runLaunchBlockersPhase1Tests } = await import('./launch_blockers_phase1.test');
    await runLaunchBlockersPhase1Tests();

    // Run Suite 32: Phase 2A Product Intelligence Foundation (Fingerprints, Evidence, Detection History, Additive Migrations)
    const { runPhase2AIntelligenceFoundationTests } = await import('./phase2a_intelligence_foundation.test');
    await runPhase2AIntelligenceFoundationTests();

    // Run Suite 33: Moat Foundation Completion (Policy Versioning, Outcome Feedback, Lifecycle & Retention)
    const { runMoatFoundationCompletionTests } = await import('./moat_foundation_completion.test');
    await runMoatFoundationCompletionTests();

    // Run Suite 34: Commercial & Security Verification Matrix
    const { runCommercialSecurityVerificationTests } = await import('./commercial_security_verification.test');
    await runCommercialSecurityVerificationTests();

    // Run Suite 35: Retention Queue Lookup Fail-Safe Regression (Tests A-F)
    const { runRetentionQueueLookupFailsafeTests } = await import('./retention_queue_lookup_failsafe.test');
    await runRetentionQueueLookupFailsafeTests();

    // Run Suite 36: Backup Inventory, Rotation Planner & Recovery Verification
    const { runBackupRotationAndRecoveryVerificationTests } = await import('./backup_rotation_and_recovery_verification.test');
    await runBackupRotationAndRecoveryVerificationTests();

    // Run Suite 37: Graceful Shutdown, Worker Drain & SQLite WAL Checkpoint Close
    const { runGracefulShutdownLifecycleTests } = await import('./graceful_shutdown_lifecycle.test');
    await runGracefulShutdownLifecycleTests();

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`\n🎉 ALL AUTOMATED VERIFICATION SUITES COMPLETED SUCCESSFULLY in ${elapsed}s!`);
    process.exit(0);
  } catch (err: any) {
    console.error('\n❌ MASTER VERIFICATION RUN FAILED:', err);
    process.exit(1);
  }
}

main();
