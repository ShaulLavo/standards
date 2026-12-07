import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readReportDir, renderReport, type GateRecord } from '../src/report.ts'
import { buildIngestPayload, ingestReport } from '../src/report-ingest.ts'
import { validateGateMetrics } from '../src/report-metrics.ts'
import { REPO_ROOT, runCliAsync } from './report-helpers.ts'

const scratch = mkdtempSync(join(tmpdir(), 'standards-timings-'))

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function startJsonServer(
  responder: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ readonly url: string; close(): Promise<void> }> {
  return new Promise((resolveStart) => {
    const server = createServer(responder)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0
      resolveStart({
        url: `http://127.0.0.1:${port}/v1/reports`,
        close: () =>
          new Promise<void>((resolveClose, rejectClose) => {
            server.closeAllConnections()
            server.close((error) => {
              if (error) rejectClose(error)
              else resolveClose()
            })
          }),
      })
    })
  })
}

describe('comparable gate timing deltas and cache status', () => {
  test('renders notable deltas only for single fresh executions and suppresses duplicate/carried/noise rows', () => {
    const gates: readonly GateRecord[] = [
      // Notable regression: 15s vs 10s baseline (+50%)
      {
        kind: 'gate',
        gate: 'build',
        status: 'pass',
        exitCode: 0,
        durationMs: 15_000,
        timestamp: 1000,
        summary: 'built',
        producerAttempt: 2,
        metrics: { cache: 'miss' },
      },
      // Notable speedup: 6s vs 10s baseline (-40%)
      {
        kind: 'gate',
        gate: 'lint',
        status: 'pass',
        exitCode: 0,
        durationMs: 6_000,
        timestamp: 1001,
        summary: 'clean',
        producerAttempt: 2,
        metrics: { cache: 'hit' },
      },
      // Below noise threshold (<20% or <1s): no delta rendered
      {
        kind: 'gate',
        gate: 'fast',
        status: 'pass',
        exitCode: 0,
        durationMs: 800,
        timestamp: 1002,
        summary: 'ok',
        producerAttempt: 2,
      },
      // Carried-over earlier attempt: delta suppressed
      {
        kind: 'gate',
        gate: 'carried',
        status: 'pass',
        exitCode: 0,
        durationMs: 20_000,
        timestamp: 1003,
        summary: 'cached attempt',
        producerAttempt: 1,
      },
      // Duplicate gate names (shards): deltas suppressed on both rows
      {
        kind: 'gate',
        gate: 'shard',
        status: 'pass',
        exitCode: 0,
        durationMs: 5_000,
        timestamp: 1004,
        summary: 'shard 1',
        producerAttempt: 2,
      },
      {
        kind: 'gate',
        gate: 'shard',
        status: 'pass',
        exitCode: 0,
        durationMs: 5_000,
        timestamp: 1005,
        summary: 'shard 2',
        producerAttempt: 2,
      },
    ]

    const rendered = renderReport({
      status: 'success',
      marker: 'check',
      gates,
      invalid: [],
      currentAttempt: 2,
      baselineGateP50Ms: {
        build: 10_000,
        lint: 10_000,
        fast: 200,
        carried: 5_000,
        shard: 10_000,
      },
    })

    expect(rendered).toContain('| ✅ | **build** | built · cache: miss | 15.0s (+50%) |')
    expect(rendered).toContain('| ✅ | **lint** | clean · cache: hit | 6.0s (-40%) |')
    expect(rendered).toContain('| ✅ | **fast** | ok | 800ms |')
    expect(rendered).toContain('| ✅ | **carried** | cached attempt | 20.0s |')
    expect(rendered).toContain('| ✅ | **shard** | shard 1 | 5.0s |')
    expect(rendered).toContain('| ✅ | **shard** | shard 2 | 5.0s |')
    // No sum-of-medians total delta in metadata line.
    expect(rendered).not.toContain('vs main')
  })

  test('auto-detects Turborepo and go test cache status, honors explicit --cache override, and forwards cache to ingest', async () => {
    expect(validateGateMetrics({ cache: 'partial' }, { rejectUnknownKeys: true })).toEqual({
      ok: true,
      value: { cache: 'partial' },
    })
    expect(validateGateMetrics({ cache: null }).ok).toBe(false)
    expect(validateGateMetrics({ cache: 'warm' }).ok).toBe(false)

    const dir = join(scratch, 'cache-detect-dir')
    const turboRun = await runCliAsync(
      [
        'report',
        'run',
        '--gate',
        'turbo-build',
        '--dir',
        dir,
        '--',
        'node',
        '-e',
        "console.log('Cached:    5 cached, 10 total')",
      ],
      REPO_ROOT,
      scratch,
    )
    expect(turboRun.exitCode).toBe(0)

    const goRun = await runCliAsync(
      [
        'report',
        'run',
        '--gate',
        'go-tests',
        '--dir',
        dir,
        '--',
        'node',
        '-e',
        "console.log('ok  \\tgithub.com/example/a\\t(cached)\\nok  \\tgithub.com/example/b\\t(cached)')",
      ],
      REPO_ROOT,
      scratch,
    )
    expect(goRun.exitCode).toBe(0)

    // Explicit --cache overrides auto-detection.
    const overrideRun = await runCliAsync(
      [
        'report',
        'run',
        '--gate',
        'override',
        '--cache',
        'miss',
        '--dir',
        dir,
        '--',
        'node',
        '-e',
        "console.log('>>> FULL TURBO')",
      ],
      REPO_ROOT,
      scratch,
    )
    expect(overrideRun.exitCode).toBe(0)

    const loaded = readReportDir(dir)
    expect(loaded.gates.map((g) => [g.gate, g.metrics?.cache])).toEqual([
      ['turbo-build', 'partial'],
      ['go-tests', 'hit'],
      ['override', 'miss'],
    ])
    const payload = buildIngestPayload({
      reportSource: 'workflow-rollup',
      status: 'success',
      gates: loaded.gates,
    })
    expect(payload.gates.map((g) => g.metrics?.cache)).toEqual(['partial', 'hit', 'miss'])
  })

  test('parses baselineGateP50Ms from ingest response (bounded at 64 KiB) and supports --baseline-timings override', async () => {
    const okServer = await startJsonServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true,"baselineGateP50Ms":{"build":10000,"__proto__":2000}}')
    })
    const bigServer = await startJsonServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({ ok: true, pad: 'x'.repeat(70_000), baselineGateP50Ms: { build: 100 } }),
      )
    })
    try {
      const outcome = await ingestReport({
        ingestUrl: okServer.url,
        token: 'tok-1',
        reportSource: 'check',
        status: 'success',
        gates: [],
        writeStdout: () => {},
        writeStderr: () => {},
      })
      expect(outcome.ok).toBe(true)
      if (outcome.ok) {
        expect(outcome.baselineGateP50Ms?.build).toBe(10_000)
        expect(outcome.baselineGateP50Ms?.['__proto__']).toBe(2_000)
      }

      // Oversized >64 KiB ingest response still succeeds fail-open with undefined baselines.
      const bigOutcome = await ingestReport({
        ingestUrl: bigServer.url,
        token: 'tok-1',
        reportSource: 'check',
        status: 'success',
        gates: [],
        writeStdout: () => {},
        writeStderr: () => {},
      })
      expect(bigOutcome.ok).toBe(true)
      if (bigOutcome.ok) {
        expect(bigOutcome.baselineGateP50Ms).toBeUndefined()
      }

      // End-to-end `standards report` runs ingest before rendering and renders remote delta,
      // while explicit `--baseline-timings` overrides remote baselines.
      const reportDir = join(scratch, 'e2e-timings-dir')
      mkdirSync(reportDir, { recursive: true })
      const rec = await runCliAsync(
        [
          'report',
          'record',
          '--gate',
          'build',
          '--status',
          'pass',
          '--summary',
          'built',
          '--duration-ms',
          '15000',
          '--dir',
          reportDir,
        ],
        REPO_ROOT,
        scratch,
      )
      expect(rec.exitCode).toBe(0)

      const remoteSummary = join(scratch, 'remote-summary.md')
      const remoteRep = await runCliAsync(
        [
          'report',
          '--status',
          'success',
          '--dir',
          reportDir,
          '--summary-file',
          remoteSummary,
          '--ingest-url',
          okServer.url,
          '--ingest-token',
          'tok-1',
        ],
        REPO_ROOT,
        scratch,
      )
      expect(remoteRep.exitCode).toBe(0)
      expect(readFileSync(remoteSummary, 'utf8')).toContain('| 15.0s (+50%) |')

      const baselineFile = join(scratch, 'baselines.json')
      writeFileSync(baselineFile, JSON.stringify({ build: 30_000 }))
      const localSummary = join(scratch, 'local-summary.md')
      const localRep = await runCliAsync(
        [
          'report',
          '--status',
          'success',
          '--dir',
          reportDir,
          '--summary-file',
          localSummary,
          '--baseline-timings',
          baselineFile,
          '--ingest-url',
          okServer.url,
          '--ingest-token',
          'tok-1',
        ],
        REPO_ROOT,
        scratch,
      )
      expect(localRep.exitCode).toBe(0)
      expect(readFileSync(localSummary, 'utf8')).toContain('| 15.0s (-50%) |')
    } finally {
      await okServer.close()
      await bigServer.close()
    }
  })

  test('applies delta thresholds before rounding and skips unmeasured durations', async () => {
    const dir = join(scratch, 'threshold-and-unmeasured-dir')
    const cases: readonly (readonly [string, string | undefined])[] = [
      ['slow-near', '11960'],
      ['fast-near', '8010'],
      ['fractional-near', '5997'],
      ['unmeasured', undefined],
      ['measured-zero', '0'],
    ]
    for (const [gate, durationMs] of cases) {
      const args = [
        'report',
        'record',
        '--gate',
        gate,
        '--status',
        'pass',
        '--summary',
        'ok',
        '--dir',
        dir,
      ].concat(durationMs !== undefined ? ['--duration-ms', durationMs] : [])
      const rec = await runCliAsync(args, REPO_ROOT, scratch)
      expect(rec.exitCode).toBe(0)
    }

    const baselineFile = join(scratch, 'fractional-baselines.json')
    writeFileSync(
      baselineFile,
      JSON.stringify({
        'slow-near': 10_000,
        'fast-near': 10_000,
        'fractional-near': 4997.4,
        unmeasured: 10_000,
        'measured-zero': 10_000,
      }),
    )
    const summaryFile = join(scratch, 'threshold-summary.md')
    const rep = await runCliAsync(
      [
        'report',
        '--status',
        'success',
        '--dir',
        dir,
        '--summary-file',
        summaryFile,
        '--baseline-timings',
        baselineFile,
      ],
      REPO_ROOT,
      scratch,
    )
    expect(rep.exitCode).toBe(0)
    const summary = readFileSync(summaryFile, 'utf8')
    expect(summary).toContain('| ✅ | **slow-near** | ok | 12.0s |')
    expect(summary).toContain('| ✅ | **fast-near** | ok | 8.0s |')
    expect(summary).toContain('| ✅ | **fractional-near** | ok | 6.0s |')
    expect(summary).toContain('| ✅ | **unmeasured** | ok | 0ms |')
    expect(summary).toContain('| ✅ | **measured-zero** | ok | 0ms (-100%) |')

    // Ingest payload carries durationMeasured: false only for unmeasured rows.
    const loaded = readReportDir(dir)
    const payload = buildIngestPayload({
      reportSource: 'check',
      status: 'success',
      gates: loaded.gates,
    })
    const byGate = new Map(payload.gates.map((g) => [g.gate, g]))
    expect(byGate.get('unmeasured')?.durationMeasured).toBe(false)
    expect(byGate.get('measured-zero')?.durationMeasured).toBeUndefined()

    // Fractional 9999.5 median from ingest keeps an 8000ms run below the 20% threshold,
    // and failed spawns / signaled runs (`durationMeasured: false`) suppress `-100%`.
    const spawnDir = join(scratch, 'spawn-and-fractional-dir')
    const spawnRun = await runCliAsync(
      [
        'report',
        'run',
        '--gate',
        'missing-bin',
        '--dir',
        spawnDir,
        '--',
        'definitely-nonexistent-binary-for-standards-test',
      ],
      REPO_ROOT,
      scratch,
    )
    expect(spawnRun.exitCode).toBe(2)
    const signaledRun = await runCliAsync(
      [
        'report',
        'run',
        '--gate',
        'interrupted',
        '--dir',
        spawnDir,
        '--',
        'sh',
        '-c',
        'kill -TERM $$',
      ],
      REPO_ROOT,
      scratch,
    )
    expect(signaledRun.exitCode).toBe(143)
    const fastRun = await runCliAsync(
      [
        'report',
        'record',
        '--gate',
        'lint',
        '--status',
        'pass',
        '--summary',
        'ok',
        '--duration-ms',
        '8000',
        '--dir',
        spawnDir,
      ],
      REPO_ROOT,
      scratch,
    )
    expect(fastRun.exitCode).toBe(0)
    const fractionalServer = await startJsonServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        '{"ok":true,"baselineGateP50Ms":{"missing-bin":10000,"interrupted":10000,"lint":9999.5}}',
      )
    })
    try {
      const summaryOut = join(scratch, 'spawn-fractional-summary.md')
      const repOut = await runCliAsync(
        [
          'report',
          '--status',
          'failure',
          '--dir',
          spawnDir,
          '--summary-file',
          summaryOut,
          '--ingest-url',
          fractionalServer.url,
          '--ingest-token',
          'tok-1',
        ],
        REPO_ROOT,
        scratch,
      )
      expect(repOut.exitCode).toBe(0)
      const rendered = readFileSync(summaryOut, 'utf8')
      expect(rendered).toContain('| ✅ | **lint** | ok | 8.0s |')
      expect(rendered).toContain('| ⚠️ | **interrupted** | killed by SIGTERM |')
      expect(rendered).not.toContain('(-100%)')
      const spawnLoaded = readReportDir(spawnDir)
      const signaledRecord = spawnLoaded.gates.find((g) => g.gate === 'interrupted')
      expect(signaledRecord?.durationMeasured).toBe(false)
    } finally {
      await fractionalServer.close()
    }
  })

  test('requires native Go package footer lines for cache detection and rejects file-based cache conflicts without report dir', async () => {
    const dir = join(scratch, 'go-footer-and-conflict-dir')
    const logPath = join(scratch, 'go-cached-with-noise.log')
    writeFileSync(
      logPath,
      [
        '=== RUN   TestNoise',
        'ok request 0.20s remaining',
        'FAIL\texample.org/fake\t(cached)',
        '--- PASS: TestNoise (0.00s)',
        'PASS',
        'ok  \texample.org/real\t(cached)\tcoverage: 82.4% of statements',
        '',
      ].join('\n'),
    )
    const rec = await runCliAsync(
      [
        'report',
        'record',
        '--gate',
        'go-tests',
        '--status',
        'pass',
        '--summary',
        'passed',
        '--log-file',
        logPath,
        '--dir',
        dir,
      ],
      REPO_ROOT,
      scratch,
    )
    expect(rec.exitCode).toBe(0)
    const loaded = readReportDir(dir)
    expect(loaded.gates[0]?.metrics?.cache).toBe('hit')

    // Native Go untimed failure footers ([build failed] / [setup failed]) prevent a false cache hit
    // and are not added to slowest timing samples.
    const buildFailDir = join(scratch, 'go-build-fail-dir')
    const buildFailLog = join(scratch, 'go-build-fail.log')
    writeFileSync(
      buildFailLog,
      [
        'ok  \texample.org/cached\t(cached)',
        'FAIL\texample.org/broken [build failed]',
        'FAIL\texample.org/setup [setup failed]',
        '',
      ].join('\n'),
    )
    const buildFailRec = await runCliAsync(
      [
        'report',
        'record',
        '--gate',
        'go-build-fail',
        '--status',
        'failed',
        '--summary',
        'build failed',
        '--log-file',
        buildFailLog,
        '--dir',
        buildFailDir,
      ],
      REPO_ROOT,
      scratch,
    )
    expect(buildFailRec.exitCode).toBe(0)
    const buildFailLoaded = readReportDir(buildFailDir)
    expect(buildFailLoaded.gates[0]?.metrics?.cache).toBe('partial')
    expect(buildFailLoaded.gates[0]?.metrics?.tests?.slowest).toBeUndefined()

    const metricsFile = join(scratch, 'conflict-metrics.json')
    writeFileSync(metricsFile, JSON.stringify({ cache: 'hit' }))
    for (const args of [
      [
        'report',
        'record',
        '--gate',
        'build',
        '--status',
        'pass',
        '--summary',
        'ok',
        '--cache',
        'miss',
        '--metrics-file',
        metricsFile,
      ],
      [
        'report',
        'record',
        '--gate',
        'build',
        '--status',
        'pass',
        '--summary',
        'ok',
        '--metrics-file',
        metricsFile,
        '--cache',
        'miss',
      ],
    ]) {
      const conflict = await runCliAsync(args, REPO_ROOT, scratch, { STANDARDS_REPORT_DIR: '' })
      expect(conflict.exitCode).toBe(2)
      expect(conflict.stderr).toContain('pass either --cache or metrics.cache, not both')
    }
  })
})
