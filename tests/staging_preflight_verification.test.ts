import assert from 'node:assert';
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  enforceTestDatabaseIsolation,
  getDefaultTestDatabasePath,
} from '../src/server/storage/testIsolation';

process.env.VIDEORISK_TEST_RUN = 'true';
if (!process.env.DATABASE_PATH && !process.env.TEST_DATABASE_PATH) {
  process.env.TEST_DATABASE_PATH = getDefaultTestDatabasePath();
}
enforceTestDatabaseIsolation();

import {
  detectPlaceholderValue,
  runStagingPreflight,
} from '../scripts/staging-preflight';
import { apiRouter } from '../src/server/routes/api';

function copyFileIntoFixture(srcRoot: string, destRoot: string, relPath: string): void {
  const src = path.join(srcRoot, relPath);
  const dest = path.join(destRoot, relPath);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

export async function runStagingPreflightVerificationTests(): Promise<void> {
  console.log('\n=====================================================================');
  console.log('--- STAGING DEPLOYMENT PREFLIGHT & SAFETY GATE VERIFICATION TESTS ---');
  console.log('=====================================================================\n');

  const alnumSuffix = `${Date.now()}${crypto.randomBytes(4).toString('hex')}`;
  const suffix = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `vrisk_preflight_test_${suffix}_`));
  const repoRoot = process.cwd();

  let passed = 0;
  const check = (cond: boolean, label: string) => {
    assert.ok(cond, label);
    passed++;
    console.log(`  ✅ PASS: ${label}`);
  };

  try {
    // -----------------------------------------------------------------
    // A. OFFLINE PREFLIGHT AGAINST CURRENT REPO (NO REAL CREDENTIALS)
    // -----------------------------------------------------------------
    const cleanOfflineEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      CI: 'true',
    };
    const offlineResult = runStagingPreflight({
      mode: 'offline',
      rootDir: repoRoot,
      env: cleanOfflineEnv,
    });
    check(
      offlineResult.passed &&
        offlineResult.deploymentExecuted === false &&
        offlineResult.notVerifiedCloudHost.length >= 6,
      'A.1 Offline repo preflight passes cleanly with zero real credentials and deploymentExecuted=false'
    );

    // -----------------------------------------------------------------
    // A.2 MISSING VARS, PLACEHOLDERS & SECRET REDACTION IN STAGING-ENV MODE
    // -----------------------------------------------------------------
    const missingEnvRes = runStagingPreflight({
      mode: 'staging-env',
      rootDir: repoRoot,
      env: {
        NODE_ENV: 'production',
        DEPLOYMENT_ENV: 'staging',
      },
    });
    check(
      !missingEnvRes.passed &&
        missingEnvRes.missingVariables.includes('APP_BASE_URL') &&
        missingEnvRes.missingVariables.includes('MEDIA_TOKEN_SECRET') &&
        missingEnvRes.missingVariables.includes('STRIPE_SECRET_KEY') &&
        missingEnvRes.missingVariables.includes('STRIPE_WEBHOOK_SECRET') &&
        missingEnvRes.missingVariables.includes('DATABASE_PATH'),
      'A.2 staging-env mode fails closed when required Staging variables are missing'
    );

    const syntheticSecretA = `sk_test_SyntheticSecretNeverPrint_${suffix}`;
    const syntheticSecretB = `whsec_SyntheticWebhookNeverPrint${alnumSuffix}`;
    const syntheticMediaSecret = `replace_with_32_plus_char_random_hex_secret_${suffix}`;

    const placeholderEnvRes = runStagingPreflight({
      mode: 'staging-env',
      rootDir: repoRoot,
      env: {
        NODE_ENV: 'production',
        DEPLOYMENT_ENV: 'staging',
        PORT: '3000',
        APP_BASE_URL: 'https://staging.example.com',
        MEDIA_TOKEN_SECRET: syntheticMediaSecret,
        PAYMENT_PROVIDER: 'stripe',
        PAYMENT_MODE: 'test',
        STRIPE_SECRET_KEY: syntheticSecretA,
        STRIPE_WEBHOOK_SECRET: syntheticSecretB,
        DATABASE_PATH: '/app/data/videorisk.db',
      },
    });
    const serializedPlaceholderRes = JSON.stringify(placeholderEnvRes);
    check(
      !placeholderEnvRes.passed &&
        placeholderEnvRes.placeholderVariables.includes('APP_BASE_URL') &&
        placeholderEnvRes.placeholderVariables.includes('MEDIA_TOKEN_SECRET') &&
        detectPlaceholderValue('sk_test_<placeholder>') !== null &&
        !serializedPlaceholderRes.includes(syntheticSecretA) &&
        !serializedPlaceholderRes.includes(syntheticSecretB) &&
        !serializedPlaceholderRes.includes(syntheticMediaSecret),
      'A.3 Placeholder values rejected and raw secrets never exposed in error output'
    );

    const syntheticValidStagingRes = runStagingPreflight({
      mode: 'staging-env',
      rootDir: repoRoot,
      env: {
        NODE_ENV: 'production',
        DEPLOYMENT_ENV: 'staging',
        PORT: '3000',
        APP_BASE_URL: 'https://staging.videorisk.invalid',
        MEDIA_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
        PAYMENT_PROVIDER: 'stripe',
        PAYMENT_MODE: 'test',
        STRIPE_SECRET_KEY: `sk_test_syntheticFixtureKey987654_${suffix}`,
        STRIPE_WEBHOOK_SECRET: `whsec_syntheticFixtureWhsec987654${alnumSuffix}`,
        DATABASE_PATH: path.join(tempRoot, 'app_data', 'videorisk.db'),
        TRUST_PROXY: '1',
      },
    });
    check(
      syntheticValidStagingRes.passed,
      'A.4 Valid non-placeholder synthetic Staging config passes staging-env preflight'
    );

    // Staging vs Production cross-contamination guards
    const prodCrossRes = runStagingPreflight({
      mode: 'staging-env',
      rootDir: repoRoot,
      env: {
        NODE_ENV: 'production',
        DEPLOYMENT_ENV: 'production',
        PORT: '3000',
        APP_BASE_URL: 'https://staging.videorisk.invalid',
        MEDIA_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
        PAYMENT_PROVIDER: 'stripe',
        PAYMENT_MODE: 'live',
        STRIPE_SECRET_KEY: `sk_live_ForbiddenInStaging_${suffix}`,
        STRIPE_WEBHOOK_SECRET: `whsec_syntheticFixtureWhsec987654${alnumSuffix}`,
        DATABASE_PATH: path.join(tempRoot, 'app_data', 'videorisk.db'),
        VERCEL_ENV: 'production',
      },
    });
    check(
      !prodCrossRes.passed &&
        !JSON.stringify(prodCrossRes).includes(`sk_live_ForbiddenInStaging_${suffix}`),
      'A.5 Staging preflight blocks production DEPLOYMENT_ENV, live payment mode, sk_live_, and VERCEL_ENV=production without exposing key'
    );

    // -----------------------------------------------------------------
    // B. PERSISTENT STORAGE SAFETY CHECKS (TEMP DIRS ONLY)
    // -----------------------------------------------------------------
    const safeDataDir = path.join(tempRoot, 'safe_data');
    const safeUploadsDir = path.join(tempRoot, 'safe_uploads');
    fs.mkdirSync(safeDataDir, { mode: 0o750 });
    fs.mkdirSync(safeUploadsDir, { mode: 0o750 });
    fs.chmodSync(safeDataDir, 0o750);
    fs.chmodSync(safeUploadsDir, 0o750);

    const safeStorageRes = runStagingPreflight({
      mode: 'offline',
      rootDir: repoRoot,
      env: cleanOfflineEnv,
      storageCheck: {
        dataDir: safeDataDir,
        uploadsDir: safeUploadsDir,
        databasePath: path.join(safeDataDir, 'videorisk.db'),
      },
    });
    check(safeStorageRes.passed, 'B.1 Non-symlink 0750 temporary storage directories pass preflight');

    // Symlink dir, world-writable dir, :memory: DB, and production DB collision
    const symlinkUploads = path.join(tempRoot, 'symlink_uploads');
    fs.symlinkSync(safeUploadsDir, symlinkUploads);
    const worldWritableDir = path.join(tempRoot, 'world_writable_data');
    fs.mkdirSync(worldWritableDir);
    fs.chmodSync(worldWritableDir, 0o777);

    const prodDbTarget = path.join(tempRoot, 'prod_volume', 'videorisk.db');
    const unsafeStorageRes = runStagingPreflight({
      mode: 'staging-env',
      rootDir: repoRoot,
      env: {
        NODE_ENV: 'production',
        DEPLOYMENT_ENV: 'staging',
        PORT: '3000',
        APP_BASE_URL: 'https://staging.videorisk.invalid',
        MEDIA_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
        PAYMENT_PROVIDER: 'stripe',
        PAYMENT_MODE: 'test',
        STRIPE_SECRET_KEY: `sk_test_syntheticFixtureKey987654_${suffix}`,
        STRIPE_WEBHOOK_SECRET: `whsec_syntheticFixtureWhsec987654${alnumSuffix}`,
        DATABASE_PATH: prodDbTarget,
        PRODUCTION_DATABASE_PATH: prodDbTarget,
      },
      storageCheck: {
        dataDir: worldWritableDir,
        uploadsDir: symlinkUploads,
      },
    });
    const unsafeCodes = new Set(unsafeStorageRes.findings.filter((f) => f.status === 'FAIL').map((f) => f.code));
    check(
      !unsafeStorageRes.passed &&
        unsafeCodes.has('STORAGE_WORLD_WRITABLE') &&
        unsafeCodes.has('STORAGE_SYMLINK_REJECTED') &&
        unsafeCodes.has('STAGING_TARGETS_PRODUCTION_DB'),
      'B.2 World-writable dir, symlink uploads dir, and production DB collision all fail closed'
    );

    const memoryDbRes = runStagingPreflight({
      mode: 'offline',
      rootDir: repoRoot,
      env: { DATABASE_PATH: ':memory:' },
    });
    check(
      !memoryDbRes.passed &&
        memoryDbRes.findings.some((f) => f.status === 'FAIL' && f.code === 'MEMORY_DB_FORBIDDEN_IN_STAGING'),
      'B.3 In-memory SQLite DATABASE_PATH fails closed'
    );

    // -----------------------------------------------------------------
    // C. DOCKER RUNTIME & READINESS DIFFERENTIATION VERIFICATION
    // -----------------------------------------------------------------
    const envKeys = [
      'NODE_ENV',
      'DEPLOYMENT_ENV',
      'APP_BASE_URL',
      'MEDIA_TOKEN_SECRET',
      'STRIPE_SECRET_KEY',
      'STRIPE_WEBHOOK_SECRET',
      'SMTP_HOST',
      'SMTP_PASS',
      'PAYMENT_MODE',
      'PAYMENT_PROVIDER',
    ];
    const prevEnv: Record<string, string | undefined> = {};
    for (const k of envKeys) prevEnv[k] = process.env[k];

    try {
      process.env.NODE_ENV = 'production';
      process.env.DEPLOYMENT_ENV = 'staging';
      process.env.APP_BASE_URL = 'https://staging.videorisk.invalid';
      process.env.MEDIA_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
      process.env.PAYMENT_PROVIDER = 'stripe';
      process.env.PAYMENT_MODE = 'test';
      delete process.env.STRIPE_SECRET_KEY;
      delete process.env.STRIPE_WEBHOOK_SECRET;
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_PASS;

      const app = express();
      app.use('/api', apiRouter);
      const server = await new Promise<Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      try {
        const addr = server.address() as any;
        const liveRes = await fetch(`http://127.0.0.1:${addr.port}/api/health/liveness`);
        const readyRes = await fetch(`http://127.0.0.1:${addr.port}/api/health/readiness`);
        const readyBody = await readyRes.json();

        check(
          liveRes.status === 200 &&
            readyRes.status === 200 &&
            readyBody.coreReadiness === 'healthy' &&
            readyBody.checks?.database?.status === 'healthy' &&
            readyBody.checks?.storage?.status === 'healthy' &&
            readyBody.checks?.mediaSecurity?.status === 'healthy' &&
            readyBody.checks?.billing?.status === 'degraded' &&
            readyBody.checks?.billing?.details?.checkoutAvailable === false &&
            readyBody.checks?.billing?.details?.webhooksAvailable === false,
          'C.1 Liveness/Readiness distinguishes healthy core DB/storage/mediaSecurity from degraded billing when Stripe/SMTP secrets are missing'
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      for (const k of envKeys) {
        if (prevEnv[k] === undefined) delete process.env[k];
        else process.env[k] = prevEnv[k];
      }
    }

    // -----------------------------------------------------------------
    // D & E. ISOLATED REPO CLONE FAILURE TESTS (BAD DOCKERFILE, MISSING BACKUP DOCS)
    // -----------------------------------------------------------------
    const clonedRepo = path.join(tempRoot, 'bad_repo_fixture');
    for (const rel of [
      '.env.example',
      '.dockerignore',
      'Dockerfile',
      'server.ts',
      'src/server/routes/api.ts',
      'docs/STAGING_DEPLOYMENT_RUNBOOK.md',
      'docs/STAGING_READINESS_CHECKLIST.md',
      'docs/BACKUP_RESTORE_TEST_PLAN.md',
    ]) {
      copyFileIntoFixture(repoRoot, clonedRepo, rel);
    }

    // Break Dockerfile (root user), TLS docs, and Backup Bundle docs inside isolated fixture
    fs.writeFileSync(
      path.join(clonedRepo, 'Dockerfile'),
      'FROM node:22-bookworm-slim\nUSER root\nCMD ["node","dist-server/server.mjs"]\n'
    );
    fs.writeFileSync(
      path.join(clonedRepo, 'docs/BACKUP_RESTORE_TEST_PLAN.md'),
      '# Broken plan missing bundle artifacts\n'
    );
    fs.writeFileSync(
      path.join(clonedRepo, 'docs/STAGING_DEPLOYMENT_RUNBOOK.md'),
      '# Broken runbook\n'
    );

    const brokenFixtureRes = runStagingPreflight({
      mode: 'offline',
      rootDir: clonedRepo,
      env: cleanOfflineEnv,
    });
    const brokenCodes = new Set(brokenFixtureRes.findings.filter((f) => f.status === 'FAIL').map((f) => f.code));
    check(
      !brokenFixtureRes.passed &&
        brokenCodes.has('DOCKERFILE_SPEC_INVALID') &&
        brokenCodes.has('STORAGE_DOCS_INCONSISTENT') &&
        brokenCodes.has('SECURITY_OR_TLS_DOC_MISMATCH') &&
        brokenCodes.has('BACKUP_BUNDLE_ALIGNMENT_MISSING'),
      'D/E Broken Dockerfile (USER root), missing TLS docs, inconsistent storage docs, and missing backup bundle refs fail closed'
    );

    console.log(
      `\n🎉 STAGING PREFLIGHT & SAFETY GATE TESTS PASSED: ${passed}/${passed} assertions passed!`
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    assert.strictEqual(fs.existsSync(tempRoot), false, 'Temporary preflight test directory cleaned up');
  }
}

const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith(path.join('tests', 'staging_preflight_verification.test.ts'));
if (isDirectExecution) {
  runStagingPreflightVerificationTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ STAGING PREFLIGHT VERIFICATION TEST FAILED:', err);
      process.exit(1);
    });
}
