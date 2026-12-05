import assert from 'assert';
import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { runVisualDuplicateBenchmark } from './visual_duplicate_benchmark.test';

const execFileAsync = promisify(execFile);

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export async function runVisualBenchmarkCleanupRegressionTests(): Promise<void> {
  console.log('================================================================');
  console.log('--- VISUAL BENCHMARK FIXTURE CLEANUP REGRESSION SUITE ---');
  console.log('================================================================\n');

  const sourceBenchmarkDir = path.resolve(process.cwd(), 'tests', 'fixtures', 'visual_benchmark');
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vr-visual-bm-cleanup-'));

  try {
    // -------------------------------------------------------------------------
    // Case 1 & 3 & 5: Pre-existing fixtures remain untouched after a successful
    // run, newly generated fixtures are cleaned up, and all 8 cases pass.
    // -------------------------------------------------------------------------
    console.log('[1. Pre-existing fixture preservation & generated fixture cleanup on success]');
    const dirSuccess = path.join(tempRoot, 'success_run');
    fs.mkdirSync(dirSuccess, { recursive: true });

    const preExistingCase1 = path.join(dirSuccess, 'case1_identical_repeat.mp4');
    const sourceCase1 = path.join(sourceBenchmarkDir, 'case1_identical_repeat.mp4');
    if (fs.existsSync(sourceCase1)) {
      fs.copyFileSync(sourceCase1, preExistingCase1);
    } else {
      await execFileAsync('ffmpeg', [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10:duration=2[v1];color=c=black:size=320x240:rate=10:duration=2[v2];testsrc=size=320x240:rate=10:duration=2[v3];[v1][v2][v3]concat=n=3:v=1:a=0',
        '-c:v', 'libx264',
        preExistingCase1
      ]);
    }
    const case1HashBefore = sha256File(preExistingCase1);

    const summary = await runVisualDuplicateBenchmark({ benchmarkDir: dirSuccess });
    assert.strictEqual(summary.totalCases, 8, 'All 8 benchmark cases executed');
    assert.strictEqual(summary.syntheticRegression?.allPassed, true, 'All 8 benchmark cases passed');
    assert.strictEqual(summary.falsePositives, 0, 'Zero false positives');
    assert.strictEqual(summary.falseNegatives, 0, 'Zero false negatives');

    assert.strictEqual(fs.existsSync(preExistingCase1), true, 'Pre-existing fixture still exists after successful run');
    assert.strictEqual(sha256File(preExistingCase1), case1HashBefore, 'Pre-existing fixture bytes remained identical');

    const remainingAfterSuccess = fs.readdirSync(dirSuccess).sort();
    assert.deepStrictEqual(
      remainingAfterSuccess,
      ['case1_identical_repeat.mp4'],
      `Only pre-existing fixture remains; all newly generated fixtures were cleaned up (found: ${remainingAfterSuccess.join(', ')})`
    );
    console.log('  ✅ PASS: Pre-existing fixture preserved and newly generated fixtures cleaned up on success\n');

    // -------------------------------------------------------------------------
    // Case 2: Pre-existing fixture remains on disk and generated fixtures are
    // cleaned up even when an assertion / post-case check fails inside try.
    // -------------------------------------------------------------------------
    console.log('[2. Pre-existing fixture preservation & cleanup on failed assertion]');
    const dirFailedAssert = path.join(tempRoot, 'failed_assert_run');
    fs.mkdirSync(dirFailedAssert, { recursive: true });
    const preExistingOnFail = path.join(dirFailedAssert, 'case1_identical_repeat.mp4');
    fs.copyFileSync(preExistingCase1, preExistingOnFail);

    let caughtAssertFailure = false;
    try {
      await runVisualDuplicateBenchmark({
        benchmarkDir: dirFailedAssert,
        onBeforeFinally: () => {
          throw new Error('Simulated benchmark assertion failure');
        }
      });
    } catch (err: any) {
      caughtAssertFailure = String(err?.message || '').includes('Simulated benchmark assertion failure');
    }

    assert.strictEqual(caughtAssertFailure, true, 'Simulated assertion failure propagated as expected');
    assert.strictEqual(fs.existsSync(preExistingOnFail), true, 'Pre-existing fixture preserved after failed assertion');
    assert.strictEqual(sha256File(preExistingOnFail), case1HashBefore, 'Pre-existing fixture bytes unchanged after failed assertion');
    assert.deepStrictEqual(
      fs.readdirSync(dirFailedAssert).sort(),
      ['case1_identical_repeat.mp4'],
      'All newly generated fixtures were cleaned up after failed assertion'
    );
    console.log('  ✅ PASS: Pre-existing fixture preserved and generated fixtures cleaned up on failed assertion\n');

    // -------------------------------------------------------------------------
    // Case 4: Partial fixture left behind by a failed FFmpeg generation is
    // cleaned up safely, while pre-existing fixtures are never deleted.
    // -------------------------------------------------------------------------
    console.log('[3. Partial file cleanup on failed FFmpeg execution]');
    const dirPartialFfmpeg = path.join(tempRoot, 'failed_ffmpeg_run');
    fs.mkdirSync(dirPartialFfmpeg, { recursive: true });
    const preExistingOnFfmpegFail = path.join(dirPartialFfmpeg, 'case1_identical_repeat.mp4');
    fs.copyFileSync(preExistingCase1, preExistingOnFfmpegFail);

    const expectedPartialCase2 = path.join(dirPartialFfmpeg, 'case2_brightness_shift_repeat.mp4');
    let caughtFfmpegFailure = false;
    try {
      await runVisualDuplicateBenchmark({
        benchmarkDir: dirPartialFfmpeg,
        ffmpegRunner: async (args: string[]) => {
          const outPath = args[args.length - 1];
          // Write partial/corrupt output bytes before failing
          fs.writeFileSync(outPath, Buffer.from('PARTIAL_CORRUPT_MP4_HEADER_BYTES'));
          throw new Error('Simulated FFmpeg encoding failure');
        }
      });
    } catch (err: any) {
      caughtFfmpegFailure = String(err?.message || '').includes('Simulated FFmpeg encoding failure');
    }

    assert.strictEqual(caughtFfmpegFailure, true, 'Simulated FFmpeg failure propagated as expected');
    assert.strictEqual(fs.existsSync(expectedPartialCase2), false, 'Partial file left by failed FFmpeg execution was cleaned up');
    assert.strictEqual(fs.existsSync(preExistingOnFfmpegFail), true, 'Pre-existing fixture was NOT deleted when FFmpeg failed');
    assert.strictEqual(sha256File(preExistingOnFfmpegFail), case1HashBefore, 'Pre-existing fixture bytes remained untouched');
    assert.deepStrictEqual(
      fs.readdirSync(dirPartialFfmpeg).sort(),
      ['case1_identical_repeat.mp4'],
      'No orphaned or partial files remain in benchmark directory after failed FFmpeg'
    );
    console.log('  ✅ PASS: Partial FFmpeg output cleaned up while pre-existing fixture stayed intact\n');

    console.log('🎉 ALL VISUAL BENCHMARK FIXTURE CLEANUP REGRESSION TESTS PASSED!');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && process.argv[1].endsWith('visual_benchmark_cleanup_regression.test.ts')) {
  runVisualBenchmarkCleanupRegressionTests().then(() => {
    process.exit(0);
  }).catch((err) => {
    console.error('❌ VISUAL BENCHMARK FIXTURE CLEANUP REGRESSION FAILED:', err);
    process.exit(1);
  });
}
