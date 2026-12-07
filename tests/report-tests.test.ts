import { describe, expect, test } from 'bun:test'
import { renderReport } from '../src/report.ts'
import { buildIngestPayload } from '../src/report-ingest.ts'
import { validateGateMetrics } from '../src/report-metrics.ts'
import { MAX_TRACKED_TEST_FILES, createTestTelemetryCollector } from '../src/report-tests.ts'
import { createLogScanner } from '../src/report-warnings.ts'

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
})
