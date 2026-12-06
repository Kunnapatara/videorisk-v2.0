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
  runStagingPreflightCli,
  type StagingPreflightResult,
} from '../scripts/staging-preflight';
import { apiRouter } from '../src/server/routes/api';

function copyFileIntoFixture(srcRoot: string, destRoot: string, relPath: string): void {
  const src = path.join(srcRoot, relPath);
  const dest = path.join(destRoot, relPath);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function captureCliJson(args: string[], env: NodeJS.ProcessEnv): { exitCode: number; result: StagingPreflightResult; rawOutput: string } {
  const originalLog = console.log;
  const captured: string[] = [];
  console.log = (...items: unknown[]) => {
    captured.push(items.map((i) => String(i)).join(' '));
  };
  try {
    const exitCode = runStagingPreflightCli(args, env);
    const rawOutput = captured.join('\n');
    const result = JSON.parse(rawOutput) as StagingPreflightResult;
    return { exitCode, result, rawOutput };
  } finally {
    console.log = originalLog;
  }
}

export async function runStagingPreflightVerificationTests(): Promise<void> {
  console.log('\n=====================================================================');
  console.log('--- STAGING DEPLOYMENT PREFLIGHT & SAFETY GATE VERIFICATION TESTS ---');
  console.log('=====================================================================\n');

  const alnumSuffix = `${Date.now()}${crypto.randomBytes(4).toString('hex')}`;
  const suffix = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `vrisk_preflight_test_${suffix}_`));
  const repoRoot = process.cwd();
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const currentGid = typeof process.getgid === 'function' ? process.getgid() : undefined;
  const isRoot = currentUid === 0;

  let passed = 0;
  const check = (cond: boolean, label: string) => {
    assert.ok(cond, label);
    passed++;
    console.log(`  ✅ PASS: ${label}`);
  };

  try {
    // Prepare reusable clean 0750 temporary host-like directories (never touches real app storage)
    const cliDataDir = path.join(tempRoot, 'host_staging_data');
    const cliUploadsDir = path.join(tempRoot, 'host_staging_uploads');
    fs.mkdirSync(cliDataDir, { mode: 0o750 });
    fs.mkdirSync(cliUploadsDir, { mode: 0o750 });
    fs.chmodSync(cliDataDir, 0o750);
    fs.chmodSync(cliUploadsDir, 0o750);
    let expectedHostUid = currentUid ?? 1000;
    let expectedHostGid = currentGid ?? 1000;
    if (isRoot) {
      fs.chownSync(cliDataDir, 1000, 1000);
      fs.chownSync(cliUploadsDir, 1000, 1000);
      expectedHostUid = 1000;
      expectedHostGid = 1000;
    }

    const validStagingEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      DEPLOYMENT_ENV: 'staging',
      PORT: '3000',
      APP_BASE_URL: 'https://staging.videorisk.invalid',
      MEDIA_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
      PAYMENT_PROVIDER: 'stripe',
      PAYMENT_MODE: 'test',
      STRIPE_SECRET_KEY: `sk_test_syntheticFixtureKey987654_${suffix}`,
      STRIPE_WEBHOOK_SECRET: `whsec_syntheticFixtureWhsec987654${alnumSuffix}`,
      SMTP_HOST: 'smtp.videorisk.invalid',
      SMTP_PORT: '587',
      SMTP_SECURE: 'false',
      SMTP_USER: `smtp_user_${alnumSuffix}`,
      SMTP_PASS: `SmtpSyntheticPassNeverExpose_${suffix}`,
      SMTP_FROM: 'VideoRisk Staging <no-reply@videorisk.invalid>',
      DATABASE_PATH: path.join(cliDataDir, 'videorisk.db'),
      TRUST_PROXY: '1',
    };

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
        offlineResult.verifiedHostStorage.length === 0 &&
        offlineResult.notVerifiedCloudHost.length >= 6,
      'A.1 Offline repo preflight passes cleanly with zero real credentials and deploymentExecuted=false'
    );

    const offlineCli = captureCliJson(['--mode=offline', '--json'], cleanOfflineEnv);
    check(
      offlineCli.exitCode === 0 &&
        offlineCli.result.passed &&
        offlineCli.result.deploymentExecuted === false &&
        offlineCli.result.storageVerification.required === false,
      'A.1b CLI --mode=offline --json continues to pass without real storage directories'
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
      storageCheck: {
        dataDir: cliDataDir,
        uploadsDir: cliUploadsDir,
        expectedUid: expectedHostUid,
        expectedGid: expectedHostGid,
      },
    });
    check(
      !missingEnvRes.passed &&
        missingEnvRes.deploymentExecuted === false &&
        missingEnvRes.missingVariables.includes('APP_BASE_URL') &&
        missingEnvRes.missingVariables.includes('TRUST_PROXY') &&
        missingEnvRes.missingVariables.includes('MEDIA_TOKEN_SECRET') &&
        missingEnvRes.missingVariables.includes('STRIPE_SECRET_KEY') &&
        missingEnvRes.missingVariables.includes('STRIPE_WEBHOOK_SECRET') &&
        missingEnvRes.missingVariables.includes('DATABASE_PATH'),
      'A.2 staging-env mode fails closed when required Staging variables (including TRUST_PROXY) are missing'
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
        TRUST_PROXY: '1',
        MEDIA_TOKEN_SECRET: syntheticMediaSecret,
        PAYMENT_PROVIDER: 'stripe',
        PAYMENT_MODE: 'test',
        STRIPE_SECRET_KEY: syntheticSecretA,
        STRIPE_WEBHOOK_SECRET: syntheticSecretB,
        DATABASE_PATH: '/app/data/videorisk.db',
      },
      storageCheck: {
        dataDir: cliDataDir,
        uploadsDir: cliUploadsDir,
        expectedUid: expectedHostUid,
        expectedGid: expectedHostGid,
      },
    });
    const serializedPlaceholderRes = JSON.stringify(placeholderEnvRes);
    check(
      !placeholderEnvRes.passed &&
        placeholderEnvRes.deploymentExecuted === false &&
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
      env: validStagingEnv,
      storageCheck: {
        dataDir: cliDataDir,
        uploadsDir: cliUploadsDir,
        expectedUid: expectedHostUid,
        expectedGid: expectedHostGid,
      },
    });
    check(
      syntheticValidStagingRes.passed &&
        syntheticValidStagingRes.deploymentExecuted === false &&
        syntheticValidStagingRes.storageVerification.dataDirVerified &&
        syntheticValidStagingRes.storageVerification.uploadsDirVerified &&
        syntheticValidStagingRes.storageVerification.expectedUid === expectedHostUid &&
        syntheticValidStagingRes.storageVerification.expectedGid === expectedHostGid &&
        syntheticValidStagingRes.verifiedHostStorage.length === 1,
      'A.4 Valid non-placeholder synthetic Staging config with 0750 host storage passes staging-env preflight'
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
        TRUST_PROXY: '1',
        MEDIA_TOKEN_SECRET: crypto.randomBytes(32).toString('hex'),
        PAYMENT_PROVIDER: 'stripe',
        PAYMENT_MODE: 'live',
        STRIPE_SECRET_KEY: `sk_live_ForbiddenInStaging_${suffix}`,
        STRIPE_WEBHOOK_SECRET: `whsec_syntheticFixtureWhsec987654${alnumSuffix}`,
        DATABASE_PATH: path.join(tempRoot, 'app_data', 'videorisk.db'),
        VERCEL_ENV: 'production',
      },
      storageCheck: {
        dataDir: cliDataDir,
        uploadsDir: cliUploadsDir,
        expectedUid: expectedHostUid,
        expectedGid: expectedHostGid,
      },
    });
    check(
      !prodCrossRes.passed &&
        prodCrossRes.deploymentExecuted === false &&
        !JSON.stringify(prodCrossRes).includes(`sk_live_ForbiddenInStaging_${suffix}`),
      'A.5 Staging preflight blocks production DEPLOYMENT_ENV, live payment mode, sk_live_, and VERCEL_ENV=production without exposing key'
    );

    // A.6 Staging requires explicit non-disabled TRUST_PROXY (rejects unset, empty, and 'false'; accepts '1', 'loopback', CIDR)
    for (const [label, tpVal] of [
      ['unset', undefined],
      ['empty', ''],
      ['false', 'false'],
    ] as Array<[string, string | undefined]>) {
      const envCopy: NodeJS.ProcessEnv = { ...validStagingEnv };
      if (tpVal === undefined) delete envCopy.TRUST_PROXY;
      else envCopy.TRUST_PROXY = tpVal;
      const disabledTpRes = runStagingPreflight({
        mode: 'staging-env',
        rootDir: repoRoot,
        env: envCopy,
        storageCheck: {
          dataDir: cliDataDir,
          uploadsDir: cliUploadsDir,
          expectedUid: expectedHostUid,
          expectedGid: expectedHostGid,
        },
      });
      check(
        !disabledTpRes.passed &&
          disabledTpRes.findings.some((f) => f.status === 'FAIL' && f.variable === 'TRUST_PROXY'),
        `A.6 (${label}) staging-env rejects disabled TRUST_PROXY`
      );
    }
    for (const validTp of ['1', 'loopback', '127.0.0.1/32, 10.0.0.0/8']) {
      const enabledTpRes = runStagingPreflight({
        mode: 'staging-env',
        rootDir: repoRoot,
        env: { ...validStagingEnv, TRUST_PROXY: validTp },
        storageCheck: {
          dataDir: cliDataDir,
          uploadsDir: cliUploadsDir,
          expectedUid: expectedHostUid,
          expectedGid: expectedHostGid,
        },
      });
      check(
        enabledTpRes.passed,
        `A.6b staging-env preserves supported TRUST_PROXY format '${validTp}'`
      );
    }

    // -----------------------------------------------------------------
    // B. PERSISTENT STORAGE SAFETY CHECKS (TEMP DIRS & CLI ARGS ONLY)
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
    check(
      safeStorageRes.passed && safeStorageRes.deploymentExecuted === false,
      'B.1 Non-symlink 0750 temporary storage directories pass preflight'
    );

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
        expectedUid: expectedHostUid,
        expectedGid: expectedHostGid,
      },
    });
    const unsafeCodes = new Set(unsafeStorageRes.findings.filter((f) => f.status === 'FAIL').map((f) => f.code));
    check(
      !unsafeStorageRes.passed &&
        unsafeStorageRes.deploymentExecuted === false &&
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
        memoryDbRes.deploymentExecuted === false &&
        memoryDbRes.findings.some((f) => f.status === 'FAIL' && f.code === 'MEMORY_DB_FORBIDDEN_IN_STAGING'),
      'B.3 In-memory SQLite DATABASE_PATH fails closed'
    );

    // B.4 CLI --mode=staging-env valid 0750 directories with expected UID/GID & JSON secret redaction
    const validCliArgs = [
      '--mode=staging-env',
      `--data-dir=${cliDataDir}`,
      `--uploads-dir=${cliUploadsDir}`,
      ...(isRoot ? [] : [`--expected-uid=${expectedHostUid}`, `--expected-gid=${expectedHostGid}`]),
      '--json',
    ];
    const validCli = captureCliJson(validCliArgs, validStagingEnv);
    check(
      validCli.exitCode === 0 &&
        validCli.result.passed &&
        validCli.result.deploymentExecuted === false &&
        validCli.result.storageVerification.required === true &&
        validCli.result.storageVerification.dataDirVerified === true &&
        validCli.result.storageVerification.uploadsDirVerified === true &&
        validCli.result.storageVerification.expectedUid === expectedHostUid &&
        validCli.result.storageVerification.expectedGid === expectedHostGid &&
        !validCli.rawOutput.includes(validStagingEnv.MEDIA_TOKEN_SECRET!) &&
        !validCli.rawOutput.includes(validStagingEnv.STRIPE_SECRET_KEY!) &&
        !validCli.rawOutput.includes(validStagingEnv.STRIPE_WEBHOOK_SECRET!) &&
        !validCli.rawOutput.includes(validStagingEnv.SMTP_PASS!),
      'B.4 CLI --mode=staging-env passes for valid 0750 directories owned by expected UID/GID and leaks zero secrets in JSON'
    );

    // B.5 Missing --data-dir fails closed
    const missingDataCli = captureCliJson(
      [
        '--mode=staging-env',
        `--uploads-dir=${cliUploadsDir}`,
        `--expected-uid=${expectedHostUid}`,
        `--expected-gid=${expectedHostGid}`,
        '--json',
      ],
      validStagingEnv
    );
    check(
      missingDataCli.exitCode === 1 &&
        !missingDataCli.result.passed &&
        missingDataCli.result.deploymentExecuted === false &&
        missingDataCli.result.findings.some((f) => f.status === 'FAIL' && f.code === 'MISSING_STAGING_DATA_DIR'),
      'B.5 CLI --mode=staging-env fails closed when --data-dir is missing'
    );

    // B.6 Missing --uploads-dir fails closed
    const missingUploadsCli = captureCliJson(
      [
        '--mode=staging-env',
        `--data-dir=${cliDataDir}`,
        `--expected-uid=${expectedHostUid}`,
        `--expected-gid=${expectedHostGid}`,
        '--json',
      ],
      validStagingEnv
    );
    check(
      missingUploadsCli.exitCode === 1 &&
        !missingUploadsCli.result.passed &&
        missingUploadsCli.result.deploymentExecuted === false &&
        missingUploadsCli.result.findings.some((f) => f.status === 'FAIL' && f.code === 'MISSING_STAGING_UPLOADS_DIR'),
      'B.6 CLI --mode=staging-env fails closed when --uploads-dir is missing'
    );

    // B.7 Nonexistent directory fails closed
    const missingPathCli = captureCliJson(
      [
        '--mode=staging-env',
        `--data-dir=${path.join(tempRoot, 'does_not_exist_data')}`,
        `--uploads-dir=${cliUploadsDir}`,
        `--expected-uid=${expectedHostUid}`,
        `--expected-gid=${expectedHostGid}`,
        '--json',
      ],
      validStagingEnv
    );
    check(
      missingPathCli.exitCode === 1 &&
        !missingPathCli.result.passed &&
        missingPathCli.result.deploymentExecuted === false &&
        missingPathCli.result.findings.some((f) => f.status === 'FAIL' && f.code === 'STORAGE_DIR_MISSING'),
      'B.7 CLI --mode=staging-env fails closed when a storage directory does not exist'
    );

    // B.8 Relative paths fail closed
    const relativePathCli = captureCliJson(
      [
        '--mode=staging-env',
        '--data-dir=relative/data',
        '--uploads-dir=./relative_uploads',
        `--expected-uid=${expectedHostUid}`,
        `--expected-gid=${expectedHostGid}`,
        '--json',
      ],
      validStagingEnv
    );
    check(
      relativePathCli.exitCode === 1 &&
        !relativePathCli.result.passed &&
        relativePathCli.result.deploymentExecuted === false &&
        relativePathCli.result.findings.filter((f) => f.status === 'FAIL' && f.code === 'RELATIVE_STORAGE_PATH_REJECTED').length === 2,
      'B.8 CLI --mode=staging-env rejects relative storage paths fail closed'
    );

    // B.9 Symlink & world-writable rejected via CLI
    const badPermCli = captureCliJson(
      [
        '--mode=staging-env',
        `--data-dir=${worldWritableDir}`,
        `--uploads-dir=${symlinkUploads}`,
        `--expected-uid=${expectedHostUid}`,
        `--expected-gid=${expectedHostGid}`,
        '--json',
      ],
      validStagingEnv
    );
    const badPermCodes = new Set(badPermCli.result.findings.filter((f) => f.status === 'FAIL').map((f) => f.code));
    check(
      badPermCli.exitCode === 1 &&
        !badPermCli.result.passed &&
        badPermCli.result.deploymentExecuted === false &&
        badPermCodes.has('STORAGE_WORLD_WRITABLE') &&
        badPermCodes.has('STORAGE_SYMLINK_REJECTED'),
      'B.9 CLI --mode=staging-env rejects world-writable (0777) and symlink directories'
    );

    // B.10 Incorrect UID ownership fails closed (tests actual UID 0 vs default 1000 when running as root, or expectedUid mismatch otherwise)
    const wrongUidArgs = isRoot
      ? ['--mode=staging-env', `--data-dir=${safeDataDir}`, `--uploads-dir=${cliUploadsDir}`, '--json']
      : [
          '--mode=staging-env',
          `--data-dir=${cliDataDir}`,
          `--uploads-dir=${cliUploadsDir}`,
          `--expected-uid=${(currentUid ?? 1000) + 1}`,
          `--expected-gid=${expectedHostGid}`,
          '--json',
        ];
    const wrongUidCli = captureCliJson(wrongUidArgs, validStagingEnv);
    check(
      wrongUidCli.exitCode === 1 &&
        !wrongUidCli.result.passed &&
        wrongUidCli.result.deploymentExecuted === false &&
        wrongUidCli.result.findings.some((f) => f.status === 'FAIL' && f.code === 'STORAGE_UID_MISMATCH') &&
        !wrongUidCli.rawOutput.includes(validStagingEnv.MEDIA_TOKEN_SECRET!) &&
        !wrongUidCli.rawOutput.includes(validStagingEnv.STRIPE_SECRET_KEY!),
      'B.10 CLI --mode=staging-env fails closed on UID mismatch without revealing secrets'
    );

    // B.11 Strict GID validation (default 1000 in staging-env + wrong GID rejection)
    const wrongGidDir = path.join(tempRoot, 'wrong_gid_data');
    fs.mkdirSync(wrongGidDir, { mode: 0o750 });
    fs.chmodSync(wrongGidDir, 0o750);
    if (isRoot) {
      // UID matches 1000, GID intentionally wrong (0 or 65534)
      fs.chownSync(wrongGidDir, 1000, 65534);
    }
    const wrongGidCli = captureCliJson(
      isRoot
        ? ['--mode=staging-env', `--data-dir=${wrongGidDir}`, `--uploads-dir=${cliUploadsDir}`, '--json']
        : [
            '--mode=staging-env',
            `--data-dir=${cliDataDir}`,
            `--uploads-dir=${cliUploadsDir}`,
            `--expected-uid=${expectedHostUid}`,
            `--expected-gid=${expectedHostGid + 1}`,
            '--json',
          ],
      validStagingEnv
    );
    check(
      wrongGidCli.exitCode === 1 &&
        !wrongGidCli.result.passed &&
        wrongGidCli.result.findings.some((f) => f.status === 'FAIL' && f.code === 'STORAGE_GID_MISMATCH'),
      'B.11 CLI --mode=staging-env fails closed on wrong GID (default 1000 / --expected-gid)'
    );

    // B.12 Explicit 0700 support & strict rejection of 0755, 0770, 0775, and 0000 (even under root)
    const mode0700Data = path.join(tempRoot, 'mode_0700_data');
    const mode0700Uploads = path.join(tempRoot, 'mode_0700_uploads');
    fs.mkdirSync(mode0700Data, { mode: 0o700 });
    fs.mkdirSync(mode0700Uploads, { mode: 0o700 });
    fs.chmodSync(mode0700Data, 0o700);
    fs.chmodSync(mode0700Uploads, 0o700);
    if (isRoot) {
      fs.chownSync(mode0700Data, 1000, 1000);
      fs.chownSync(mode0700Uploads, 1000, 1000);
    }
    const mode0700Res = runStagingPreflight({
      mode: 'staging-env',
      rootDir: repoRoot,
      env: validStagingEnv,
      storageCheck: {
        dataDir: mode0700Data,
        uploadsDir: mode0700Uploads,
        expectedUid: expectedHostUid,
        expectedGid: expectedHostGid,
      },
    });
    check(
      mode0700Res.passed &&
        mode0700Res.storageVerification.dataDirVerified &&
        mode0700Res.storageVerification.uploadsDirVerified,
      'B.12 Correct UID/GID with 0700 passes strict staging storage permission policy'
    );

    for (const [modeLabel, modeVal, expectedCode] of [
      ['0755', 0o755, 'STORAGE_UNSAFE_PERMISSIONS'],
      ['0770', 0o770, 'STORAGE_UNSAFE_PERMISSIONS'],
      ['0775', 0o775, 'STORAGE_UNSAFE_PERMISSIONS'],
      ['0000', 0o000, 'STORAGE_OWNER_NOT_RWX'],
    ] as Array<[string, number, string]>) {
      const badModeDir = path.join(tempRoot, `bad_mode_${modeLabel}`);
      fs.mkdirSync(badModeDir);
      if (isRoot) {
        fs.chownSync(badModeDir, 1000, 1000);
      }
      fs.chmodSync(badModeDir, modeVal);
      try {
        const badModeRes = runStagingPreflight({
          mode: 'staging-env',
          rootDir: repoRoot,
          env: validStagingEnv,
          storageCheck: {
            dataDir: badModeDir,
            uploadsDir: cliUploadsDir,
            expectedUid: expectedHostUid,
            expectedGid: expectedHostGid,
          },
        });
        check(
          !badModeRes.passed &&
            badModeRes.findings.some((f) => f.status === 'FAIL' && f.code === expectedCode),
          `B.13 Strict staging storage policy rejects mode ${modeLabel} (${expectedCode})`
        );
      } finally {
        fs.chmodSync(badModeDir, 0o750);
      }
    }

    if (isRoot) {
      check(
        validCli.result.findings.some((f) => f.status === 'INFO' && f.code === 'STORAGE_ROOT_DAC_BYPASS_AVOIDED'),
        'B.14 Under root execution, preflight records STORAGE_ROOT_DAC_BYPASS_AVOIDED and does not rely on fs.accessSync() false confidence'
      );
    }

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
