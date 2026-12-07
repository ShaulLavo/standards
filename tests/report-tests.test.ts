import { afterAll, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readReportDir, renderReport } from '../src/report.ts'
import { buildIngestPayload } from '../src/report-ingest.ts'
import { validateGateMetrics } from '../src/report-metrics.ts'
import { MAX_TRACKED_TEST_FILES, createTestTelemetryCollector } from '../src/report-tests.ts'
import { createLogScanner } from '../src/report-warnings.ts'
import { CLI, REPO_ROOT } from './report-helpers.ts'

const scratch = mkdtempSync(join(tmpdir(), 'standards-report-tests-'))

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function scanTests(text: string) {
  const collector = createTestTelemetryCollector()
  const scanner = createLogScanner({ subscribers: [collector] })
  scanner.pushChunk('combined', text)
  scanner.endStream('combined')
  const scan = scanner.finalize()
  return { scan, telemetry: collector.finalize(scan.scanIncompleteReason !== undefined) }
}

describe('test runner telemetry extraction', () => {
  test('parses bun test counts, group file durations, and reconciled inputs', () => {
    const log = [
      '##[group]tests/fast.test.ts:',
      '(pass) fast a [1.50ms]',
      '✓ fast b [2.50ms]',
      '##[endgroup]',
      'tests/slow.test.ts:',
      '(pass) slow case [1250.40ms]',
      '(skip) skipped case [0.00ms]',
      '(todo) planned case',
      ' 3 pass',
      ' 1 skip',
      ' 1 todo',
      ' 0 fail',
      'Ran 5 tests across 2 files. [1.30s]',
    ].join('\n')

    const { telemetry } = scanTests(log)
    expect(telemetry.derivedInputsCount).toBe(5)
    expect(telemetry.tests).toEqual({
      passed: 3,
      failed: 0,
      skipped: 1,
      todo: 1,
      slowest: [
        { path: 'tests/slow.test.ts', durationMs: 1250 },
        { path: 'tests/fast.test.ts', durationMs: 4 },
      ],
    })
  })

  test('sums multi-package Vitest Turbo output without merging identical relative paths', () => {
    const log = [
      '@pkg/a:test:  ✓ test/index.test.ts (10 tests) 1400ms',
      '@pkg/b:test:  ✓ test/index.test.ts (5 tests) 2.5s',
      '@pkg/a:test:       Tests  9 passed | 1 skipped (10)',
      '@pkg/b:test:       Tests  4 passed | 1 todo (5)',
    ].join('\n')

    const { telemetry } = scanTests(log)
    expect(telemetry.derivedInputsCount).toBe(15)
    expect(telemetry.tests).toEqual({
      passed: 13,
      failed: 0,
      skipped: 1,
      todo: 1,
      slowest: [
        { path: '@pkg/b:test test/index.test.ts', durationMs: 2500 },
        { path: '@pkg/a:test test/index.test.ts', durationMs: 1400 },
      ],
    })
  })

  test('handles Playwright passed, all-skipped, flaky, failed-without-duration, and refuses partial totals when did-not-run or interrupted', () => {
    const passedRun = scanTests(
      [
        'Running 134 tests using 2 workers',
        '  ✓  1 [chromium] › e2e/editor.spec.ts:10:5 › renders (3.4s)',
        '  ✓  2 [chromium] › e2e/editor.spec.ts:22:5 › types (600ms)',
        '  ↻  3 [chromium] › e2e/collab.spec.ts:5:3 › syncs (1.2s)',
        '  5 skipped',
        '  2 flaky',
        '  127 passed (2.7m)',
      ].join('\n'),
    ).telemetry
    expect(passedRun.derivedInputsCount).toBe(134)
    expect(passedRun.tests).toEqual({
      passed: 127,
      failed: 0,
      skipped: 5,
      retried: 2,
      slowest: [
        { path: 'e2e/editor.spec.ts', durationMs: 4000 },
        { path: 'e2e/collab.spec.ts', durationMs: 1200 },
      ],
    })

    // All-skipped Playwright run with duration on skipped line still commits.
    const allSkipped = scanTests('  4 skipped (1.2s)\n').telemetry
    expect(allSkipped.derivedInputsCount).toBe(4)
    expect(allSkipped.tests).toEqual({ passed: 0, failed: 0, skipped: 4, retried: 0 })

    // Failed run with `did not run` omits derivedInputsCount so partial counts are never published as complete.
    const partialFailed = scanTests(
      ['Running 10 tests using 2 workers', '  1 failed', '  9 did not run'].join('\n'),
    ).telemetry
    expect(partialFailed.derivedInputsCount).toBeUndefined()
    expect(partialFailed.tests).toEqual({ passed: 0, failed: 1, skipped: 0, retried: 0 })
  })

  test('parses cargo test and keeps plain go test counts unknown while capturing slowest packages', () => {
    const cargo = scanTests(
      [
        '     Running unittests src/lib.rs (target/debug/deps/demo-123)',
        'test result: ok. 42 passed; 0 failed; 3 ignored; 0 measured; 0 filtered out; finished in 1.25s',
        '   Doc-tests demo',
        'test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.40s',
      ].join('\n'),
    ).telemetry
    expect(cargo.derivedInputsCount).toBe(50)
    expect(cargo.tests).toEqual({
      passed: 47,
      failed: 0,
      skipped: 3,
      slowest: [
        { path: 'src/lib.rs', durationMs: 1250 },
        { path: 'doc-tests:demo', durationMs: 400 },
      ],
    })

    // Plain go test (no -v) records slowest packages only and leaves counts undefined.
    const goPlain = scanTests(
      [
        'ok  \tgithub.com/example/pkg/a\t0.723s',
        'ok  \tgithub.com/example/pkg/b\t9.771s',
        'ok  \tgithub.com/example/pkg/c\t(cached)',
      ].join('\n'),
    ).telemetry
    expect(goPlain.derivedInputsCount).toBeUndefined()
    expect(goPlain.tests).toEqual({
      slowest: [
        { path: 'github.com/example/pkg/b', durationMs: 9771 },
        { path: 'github.com/example/pkg/a', durationMs: 723 },
      ],
    })

    // Verbose go test -v populates passed/failed/skipped counts.
    const goVerbose = scanTests(
      [
        '--- PASS: TestA (0.10s)',
        '--- SKIP: TestB (0.00s)',
        'ok  \tgithub.com/example/pkg/a\t0.150s',
      ].join('\n'),
    ).telemetry
    expect(goVerbose.derivedInputsCount).toBe(2)
    expect(goVerbose.tests).toEqual({
      passed: 1,
      failed: 0,
      skipped: 1,
      slowest: [{ path: 'github.com/example/pkg/a', durationMs: 150 }],
    })
  })

  test('omits derived inputs on incomplete scan and omits slowest when >2000 files are tracked', () => {
    const oversized = `${'x'.repeat(20_000)}\n 4 pass\n 0 fail\nRan 4 tests across 1 file. [10.00ms]\n`
    const { scan, telemetry } = scanTests(oversized)
    expect(scan.scanIncompleteReason).toBeDefined()
    expect(telemetry.derivedInputsCount).toBeUndefined()
    expect(telemetry.tests?.passed).toBe(4)

    const manyFiles = Array.from(
      { length: MAX_TRACKED_TEST_FILES + 5 },
      (_, i) => `ok  \tgithub.com/example/p${i}\t0.010s`,
    ).join('\n')
    const capped = scanTests(manyFiles).telemetry
    expect(capped.slowestOmittedDueToCap).toBe(true)
    expect(capped.tests).toBeUndefined()
  })

  test('projects only skipped/todo/retried to ingest wire and renders slowest tests table safely', () => {
    expect(
      validateGateMetrics(
        {
          tests: {
            passed: 10,
            failed: 0,
            skipped: 2,
            retried: 1,
            slowest: [{ path: 'tests/a.test.ts', durationMs: 950 }],
          },
        },
        { rejectUnknownKeys: true },
      ).ok,
    ).toBe(true)

    const payload = buildIngestPayload({
      reportSource: 'workflow-rollup',
      status: 'success',
      gates: [
        {
          kind: 'gate',
          gate: 'unit',
          status: 'pass',
          exitCode: 0,
          durationMs: 2500,
          timestamp: 1000,
          summary: 'unit tests passed',
          metrics: {
            inputs: 12,
            unit: 'tests',
            tests: {
              passed: 10,
              failed: 0,
              skipped: 2,
              retried: 1,
              slowest: [{ path: 'tests/slow|pipe.test.ts', durationMs: 1800 }],
            },
          },
        },
      ],
    })
    expect(payload.gates[0]?.metrics).toEqual({
      inputs: 12,
      unit: 'tests',
      tests: { skipped: 2, retried: 1 },
    })
    expect(JSON.stringify(payload)).not.toContain('slowest')
    expect(JSON.stringify(payload)).not.toContain('passed')

    const rendered = renderReport({
      status: 'success',
      marker: 'check',
      gates: [
        {
          kind: 'gate',
          gate: 'unit',
          status: 'pass',
          exitCode: 0,
          durationMs: 2500,
          timestamp: 1000,
          summary: 'unit tests passed',
          metrics: {
            tests: {
              passed: 10,
              failed: 0,
              skipped: 2,
              retried: 1,
              slowest: [{ path: 'tests/slow|pipe.test.ts', durationMs: 1800 }],
            },
          },
        },
      ],
      invalid: [],
    })
    expect(rendered).toContain(
      '| ✅ | **unit** | unit tests passed · 2 skipped, 1 retried | 2.5s |',
    )
    expect(rendered).toContain('<summary>Slowest tests: unit</summary>')
    expect(rendered).toContain('| tests/slow\\|pipe.test.ts | 1.8s |')
  })

  test('preserves Turbo indentation for Bun and Playwright footers, supports Bun ::group:: and _test.ts, and Playwright rows without project brackets', () => {
    // Turbo-prefixed Bun output with native ::group:: / ::endgroup:: and both .test.ts and _test.ts.
    const turboBun = scanTests(
      [
        'pkg:test: ::group::tests/a.test.ts:',
        'pkg:test: ✓ alpha [12.00ms]',
        'pkg:test: ::endgroup::',
        'pkg:test: tests/b_test.ts:',
        'pkg:test: ✓ beta [45.00ms]',
        'pkg:test:  1 pass',
        'pkg:test:  1 skip',
        'pkg:test:  1 todo',
        'pkg:test:  0 fail',
        'pkg:test: Ran 3 tests across 2 files. [60.00ms]',
      ].join('\n'),
    ).telemetry
    expect(turboBun.derivedInputsCount).toBe(3)
    expect(turboBun.tests).toEqual({
      passed: 1,
      failed: 0,
      skipped: 1,
      todo: 1,
      slowest: [
        { path: 'pkg:test tests/b_test.ts', durationMs: 45 },
        { path: 'pkg:test tests/a.test.ts', durationMs: 12 },
      ],
    })

    // Turbo-prefixed Playwright list output without optional [project] › prefix.
    const turboPw = scanTests(
      [
        'pkg:e2e: Running 3 tests using 1 worker',
        'pkg:e2e:   ✓  1 e2e/status.spec.ts:2:1 › active (31ms)',
        'pkg:e2e:   1 flaky',
        'pkg:e2e:   1 skipped',
        'pkg:e2e:   1 passed (1.2s)',
      ].join('\n'),
    ).telemetry
    expect(turboPw.derivedInputsCount).toBe(3)
    expect(turboPw.tests).toEqual({
      passed: 1,
      failed: 0,
      skipped: 1,
      retried: 1,
      slowest: [{ path: 'pkg:e2e e2e/status.spec.ts', durationMs: 31 }],
    })
  })

  test('omits derived inputs for partial Playwright runs and truncated go test -v logs, and reconciles sequential runs on a reused prefix', () => {
    const partialPw = scanTests(
      ['Running 10 tests using 2 workers', '  1 failed'].join('\n'),
    ).telemetry
    expect(partialPw.derivedInputsCount).toBeUndefined()
    expect(partialPw.tests).toEqual({ passed: 0, failed: 1, skipped: 0, retried: 0 })

    // Unfinished Playwright run with no footer poisons complete gate inputs even if another runner finishes.
    const unfinishedMixed = scanTests(
      [
        'web:e2e: Running 10 tests using 2 workers',
        'web:e2e:   ✓  1 e2e/a.spec.ts:2:1 › ok (25ms)',
        'unit:test:      Tests  1 passed (1)',
      ].join('\n'),
    ).telemetry
    expect(unfinishedMixed.derivedInputsCount).toBeUndefined()
    expect(unfinishedMixed.tests?.passed).toBe(1)

    // Sequential Playwright runs on the same prefix close the first run before starting the second.
    const sequentialPw = scanTests(
      [
        'web:e2e: Running 1 test using 1 worker',
        'web:e2e:   1 failed',
        'web:e2e: Running 1 test using 1 worker',
        'web:e2e:   1 passed (100ms)',
      ].join('\n'),
    ).telemetry
    expect(sequentialPw.derivedInputsCount).toBe(2)
    expect(sequentialPw.tests).toEqual({ passed: 1, failed: 1, skipped: 0, retried: 0 })

    const truncatedGo = scanTests('--- PASS: TestFirst (0.01s)\n').telemetry
    expect(truncatedGo.derivedInputsCount).toBeUndefined()
    expect(truncatedGo.tests).toEqual({ passed: 1, failed: 0, skipped: 0 })
  })

  test('keys file timings by stream and full untruncated path, and keeps scope allocation lazy for unrecognized prefixes', () => {
    // Same path on stdout and stderr stays distinct rather than summing into one 300ms row.
    const collector = createTestTelemetryCollector()
    const scanner = createLogScanner({ subscribers: [collector] })
    scanner.pushChunk('stdout', ' ✓ test/a.test.ts (1 test) 100ms\n')
    scanner.pushChunk('stderr', ' ✓ test/a.test.ts (1 test) 200ms\n')
    scanner.endStream('stdout')
    scanner.endStream('stderr')
    const scan = scanner.finalize()
    const split = collector.finalize(scan.scanIncompleteReason !== undefined)
    expect(split.tests?.slowest).toEqual([
      { path: 'test/a.test.ts', durationMs: 200 },
      { path: 'test/a.test.ts', durationMs: 100 },
    ])

    // 2,001 distinct long paths sharing the same 253-char prefix trip the 2,000-file cap.
    const sharedPrefix = `${'a'.repeat(250)}/`
    const longPaths = Array.from(
      { length: MAX_TRACKED_TEST_FILES + 1 },
      (_, i) => `ok  \t${sharedPrefix}pkg-${i}\t0.010s`,
    ).join('\n')
    const longCapped = scanTests(longPaths).telemetry
    expect(longCapped.slowestOmittedDueToCap).toBe(true)
    expect(longCapped.tests).toBeUndefined()

    // 7,500 unrecognized Turbo task lines including parenthesized "Running lint (cached)" allocate zero scopes.
    const noiseCollector = createTestTelemetryCollector()
    const noiseScanner = createLogScanner({ subscribers: [noiseCollector] })
    for (let i = 0; i < 2_500; i += 1) {
      noiseScanner.pushChunk('combined', `pkg-${i}:build: compiling\n`)
      noiseScanner.pushChunk('combined', `pkg-${i}:build: Running build step\n`)
      noiseScanner.pushChunk('combined', `pkg-${i}:build: Running lint (cached)\n`)
    }
    noiseScanner.pushChunk('combined', 'Running 1 test using 1 worker\n')
    noiseScanner.pushChunk('combined', '  ✓  1 e2e/status.spec.ts:2:1 › active (31ms)\n')
    noiseScanner.pushChunk('combined', '  1 passed (100ms)\n')
    noiseScanner.endStream('combined')
    const noiseScan = noiseScanner.finalize()
    const noiseResult = noiseCollector.finalize(noiseScan.scanIncompleteReason !== undefined)
    expect(noiseResult.slowestOmittedDueToCap).toBe(false)
    expect(noiseResult.derivedInputsCount).toBe(1)
    expect(noiseResult.tests?.slowest).toEqual([{ path: 'e2e/status.spec.ts', durationMs: 31 }])

    // Native Cargo pairs multiple targets and results in FIFO order regardless of stderr-first or stdout-first delivery.
    const cargoStderr = [
      '     Running unittests src/lib.rs (target/debug/deps/demo-123)',
      '     Running tests/integration.rs (target/debug/deps/integration-456)',
      '   Doc-tests demo',
    ].join('\n')
    const cargoStdout = [
      'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.12s',
      'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.60s',
      'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.05s',
    ].join('\n')
    for (const order of ['stderr-first', 'stdout-first'] as const) {
      const cargoCollector = createTestTelemetryCollector()
      const cargoScanner = createLogScanner({ subscribers: [cargoCollector] })
      if (order === 'stderr-first') {
        cargoScanner.pushChunk('stderr', `${cargoStderr}\n`)
        cargoScanner.pushChunk('stdout', `${cargoStdout}\n`)
      } else {
        cargoScanner.pushChunk('stdout', `${cargoStdout}\n`)
        cargoScanner.pushChunk('stderr', `${cargoStderr}\n`)
      }
      cargoScanner.endStream('stderr')
      cargoScanner.endStream('stdout')
      const cargoScan = cargoScanner.finalize()
      const cargoResult = cargoCollector.finalize(cargoScan.scanIncompleteReason !== undefined)
      expect(cargoResult.derivedInputsCount).toBe(3)
      expect(cargoResult.tests?.slowest).toEqual([
        { path: 'tests/integration.rs', durationMs: 600 },
        { path: 'src/lib.rs', durationMs: 120 },
        { path: 'doc-tests:demo', durationMs: 50 },
      ])
    }

    // Chronological Cargo log with harness = false, Cargo 1.100.1 build/out layout, examples layout, and non-.rs path.
    const cargoCustomChronological = scanTests(
      [
        '     Running tests/a_custom.rs (target/debug/build/demo/111/out/a_custom)',
        '     Running tests/y_non_rs.rust (target/debug/build/demo/222/out/y_non_rs)',
        'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.22s',
        '     Running examples/demo_ex.rs (target/debug/examples/demo_ex-333)',
        'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.15s',
        '     Running tests/z_standard.rs (target/debug/deps/z_standard-444)',
        'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.34s',
        '   Doc-tests demo',
        'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s',
      ].join('\n'),
    ).telemetry
    expect(cargoCustomChronological.derivedInputsCount).toBe(4)
    expect(cargoCustomChronological.tests?.slowest).toEqual([
      { path: 'tests/z_standard.rs', durationMs: 340 },
      { path: 'tests/y_non_rs.rust', durationMs: 220 },
      { path: 'examples/demo_ex.rs', durationMs: 150 },
      { path: 'doc-tests:demo', durationMs: 0 },
    ])

    // Split stdout/stderr with 1,001 matched Cargo targets + 1 Playwright test preserves derived inputs and slowest.
    const manySplitCollector = createTestTelemetryCollector()
    const manySplitScanner = createLogScanner({ subscribers: [manySplitCollector] })
    for (let i = 0; i < 1_001; i += 1) {
      manySplitScanner.pushChunk(
        'stderr',
        `     Running tests/t_${i}.rs (target/debug/build/demo/h${i}/out/t_${i})\n`,
      )
      manySplitScanner.pushChunk(
        'stdout',
        'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s\n',
      )
    }
    manySplitScanner.pushChunk('stdout', 'Running 1 test using 1 worker\n')
    manySplitScanner.pushChunk('stdout', '  ✓  1 e2e/slow.spec.ts:2:1 › active (250ms)\n')
    manySplitScanner.pushChunk('stdout', '  1 passed (300ms)\n')
    manySplitScanner.endStream('stderr')
    manySplitScanner.endStream('stdout')
    const manySplitScan = manySplitScanner.finalize()
    const manySplit = manySplitCollector.finalize(manySplitScan.scanIncompleteReason !== undefined)
    expect(manySplit.slowestOmittedDueToCap).toBe(false)
    expect(manySplit.derivedInputsCount).toBe(1_002)
    expect(manySplit.tests?.slowest?.[0]).toEqual({ path: 'e2e/slow.spec.ts', durationMs: 250 })

    // Overflowing Cargo split queue (2,001 repeated runs) stays local to Cargo in BOTH delivery orders
    // and never drops unrelated Playwright timings or flips the distinct-file cap.
    const repeatedHeadings =
      '     Running tests/repeated.rs (target/debug/build/demo/h1/out/repeated)\n'.repeat(
        MAX_TRACKED_TEST_FILES + 1,
      )
    const repeatedResults =
      'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s\n'.repeat(
        MAX_TRACKED_TEST_FILES + 1,
      )
    for (const order of ['targets-first', 'results-first'] as const) {
      const overCollector = createTestTelemetryCollector()
      const overScanner = createLogScanner({ subscribers: [overCollector] })
      if (order === 'targets-first') {
        overScanner.pushChunk('stderr', repeatedHeadings)
        overScanner.pushChunk('stdout', repeatedResults)
      } else {
        overScanner.pushChunk('stdout', repeatedResults)
        overScanner.pushChunk('stderr', repeatedHeadings)
      }
      overScanner.pushChunk('stdout', 'Running 1 test using 1 worker\n')
      overScanner.pushChunk('stdout', '  ✓  1 e2e/slow.spec.ts:2:1 › active (250ms)\n')
      overScanner.pushChunk('stdout', '  1 passed (300ms)\n')
      overScanner.endStream('stderr')
      overScanner.endStream('stdout')
      const overScan = overScanner.finalize()
      const over = overCollector.finalize(overScan.scanIncompleteReason !== undefined)
      expect(over.slowestOmittedDueToCap).toBe(false)
      expect(over.derivedInputsCount).toBe(MAX_TRACKED_TEST_FILES + 2)
      expect(over.tests?.slowest).toEqual([{ path: 'e2e/slow.spec.ts', durationMs: 250 }])
    }

    // Split stdout/stderr Cargo run with a harness = false target omits ambiguous timings instead of shifting them.
    const splitAmbiguousCollector = createTestTelemetryCollector()
    const splitAmbiguousScanner = createLogScanner({ subscribers: [splitAmbiguousCollector] })
    splitAmbiguousScanner.pushChunk(
      'stderr',
      [
        '     Running tests/a_custom.rs (target/debug/deps/a_custom-111)',
        '     Running tests/z_standard.rs (target/debug/deps/z_standard-333)',
      ].join('\n') + '\n',
    )
    splitAmbiguousScanner.pushChunk(
      'stdout',
      'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.34s\n',
    )
    splitAmbiguousScanner.endStream('stderr')
    splitAmbiguousScanner.endStream('stdout')
    const splitAmbiguousScan = splitAmbiguousScanner.finalize()
    const splitAmbiguous = splitAmbiguousCollector.finalize(
      splitAmbiguousScan.scanIncompleteReason !== undefined,
    )
    expect(splitAmbiguous.derivedInputsCount).toBe(1)
    expect(splitAmbiguous.tests?.slowest).toBeUndefined()

    // Preserving Turbo indentation for telemetry keeps indented prefixed warnings recognized.
    const turboWarn = scanTests(
      [
        'pkg:build:   warning: dependency is deprecated',
        'pkg:build:   [WARN] source map unavailable',
      ].join('\n'),
    ).scan
    expect(turboWarn.totalWarnings).toBe(2)
  })

  test('report record --log-file survives closed stderr pipe when emitting the 2000-file cap note', async () => {
    const dir = join(scratch, 'closed-stderr-record')
    const logPath = join(scratch, 'many-go-pkgs.log')
    const lines = Array.from(
      { length: MAX_TRACKED_TEST_FILES + 1 },
      (_, i) => `ok  \tgithub.com/example/pkg${i}\t0.010s`,
    ).join('\n')
    writeFileSync(logPath, `${lines}\n`)

    const proc = spawn(
      'bash',
      [
        '-c',
        `set +e; node "$1" report record --gate go --status pass --summary checked --log-file "$2" --dir "$3" 2>&1 >/dev/null | head -c 0; printf '%s' "\${PIPESTATUS[0]}"`,
        '--',
        CLI,
        logPath,
        dir,
      ],
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const stdoutChunks: Buffer[] = []
    proc.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    await new Promise<void>((resolveDone, rejectDone) => {
      proc.once('error', rejectDone)
      proc.once('close', () => resolveDone())
    })
    expect(Buffer.concat(stdoutChunks).toString('utf8')).toBe('0')
    expect(readReportDir(dir).gates).toHaveLength(1)
  })
})
