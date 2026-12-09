import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { judgeBaseline, type Produced } from '../src/baseline/gate.ts'
import { EXIT, GateError, verdict } from '../src/gate.ts'
import {
  consumeGateNote,
  readReportDir,
  resetGateNote,
  type ComplexityHotspot,
  type GateRecord,
} from '../src/report.ts'
import { buildIngestPayload, ingestReport, type IngestReportPayload } from '../src/report-ingest.ts'
import {
  validateGateMetrics,
  validateProducerAttempt,
  validateProducerJob,
} from '../src/report-metrics.ts'
import {
  REPO_ROOT,
  parseJsonOrRaw,
  readRequestBody,
  runCliAsync as runCliWithHome,
  type CliRun,
} from './report-helpers.ts'

const HEAD_SHA = '1234567890abcdef1234567890abcdef12345678'
const scratch = mkdtempSync(join(tmpdir(), 'standards-ingest-'))

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function runCliAsync(
  args: readonly string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<CliRun> {
  return runCliWithHome(args, cwd, scratch, extraEnv)
}

interface CapturedRequest {
  readonly method: string
  readonly url: string
  readonly authorization: string | undefined
  readonly body: unknown
}

interface HttpServerHandle {
  readonly baseUrl: string
  readonly requests: CapturedRequest[]
  close(): Promise<void>
}

async function startMockServer(
  handler: (req: IncomingMessage, res: ServerResponse, captured: CapturedRequest) => void,
): Promise<HttpServerHandle> {
  const requests: CapturedRequest[] = []
  const server = createServer((req, res) => {
    void handleCapturedRequest(req, res, requests, handler)
  })
  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.closeAllConnections()
        server.close((error) => {
          if (error) rejectClose(error)
          else resolveClose()
        })
      }),
  }
}

async function handleCapturedRequest(
  req: IncomingMessage,
  res: ServerResponse,
  requests: CapturedRequest[],
  handler: (req: IncomingMessage, res: ServerResponse, captured: CapturedRequest) => void,
): Promise<void> {
  const rawBody = await readRequestBody(req)
  const captured: CapturedRequest = {
    method: req.method ?? 'GET',
    url: req.url ?? '/',
    authorization: req.headers.authorization,
    body: rawBody === '' ? undefined : parseJsonOrRaw(rawBody),
  }
  requests.push(captured)
  handler(req, res, captured)
}

function startMockGitHubCommentServer(commentId: number): Promise<HttpServerHandle> {
  return startMockServer((req, res) => {
    if (req.method === 'GET' && req.url?.includes('/comments')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('[]')
      return
    }
    if (req.method === 'GET' && req.url?.includes('/pulls/42')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ head: { sha: HEAD_SHA } }))
      return
    }
    if (req.method === 'POST' && req.url?.includes('/comments')) {
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: commentId,
          html_url: `https://github.com/example/widget/pull/42#issuecomment-${commentId}`,
        }),
      )
      return
    }
    res.writeHead(404)
    res.end()
  })
}

function writeGateFile(dir: string, file: string, record: unknown): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), `${JSON.stringify(record)}\n`)
}

describe('structured gate metrics and provenance', () => {
  test('populates verdict metrics and GITHUB_JOB / GITHUB_RUN_ATTEMPT on gate runs', async () => {
    const reportDir = join(scratch, 'verdict-metrics')
    const fmt = await runCliAsync(['oxfmt', '--check'], REPO_ROOT, {
      STANDARDS_REPORT_DIR: reportDir,
      GITHUB_JOB: 'quality-check',
      GITHUB_RUN_ATTEMPT: '2',
    })
    expect(fmt.exitCode).toBe(0)

    const jsProject = join(scratch, 'verdict-js-findings')
    mkdirSync(jsProject, { recursive: true })
    writeFileSync(join(jsProject, 'bad.js'), 'export const bad = 1\n')
    Bun.spawnSync(['git', 'init', '-q'], { cwd: jsProject })
    const sourceFindings = await runCliAsync(['source'], jsProject, {
      STANDARDS_REPORT_DIR: reportDir,
      GITHUB_JOB: 'source-job',
      GITHUB_RUN_ATTEMPT: 'not-a-number',
    })
    expect(sourceFindings.exitCode).toBe(1)

    const loaded = readReportDir(reportDir)
    expect(loaded.invalid).toEqual([])
    expect(loaded.gates).toHaveLength(2)

    const fmtGate = loaded.gates[0]
    expect(fmtGate?.gate).toBe('oxfmt')
    expect(fmtGate?.producerJob).toBe('quality-check')
    expect(fmtGate?.producerAttempt).toBe(2)
    expect(fmtGate?.metrics?.inputs).toBeGreaterThan(0)
    expect(fmtGate?.metrics?.unit).toBe('files')
    expect(fmtGate?.metrics?.findings).toBe(0)

    const sourceGate = loaded.gates[1]
    expect(sourceGate?.gate).toBe('source')
    expect(sourceGate?.producerJob).toBe('source-job')
    expect(sourceGate?.producerAttempt).toBeUndefined()
    expect(sourceGate?.metrics).toEqual({ inputs: 1, unit: 'files', findings: 1 })
  })

  test('standards report record supports --metrics-json, --metrics-file, --producer-job, and --producer-attempt', async () => {
    const dir = join(scratch, 'record-metrics-dir')
    const metricsFile = join(scratch, 'custom-metrics.json')
    writeFileSync(
      metricsFile,
      JSON.stringify({
        inputs: 12,
        unit: 'benchmarks',
        findings: 0,
        artifacts: [{ name: 'bundle.js', scope: 'head', bytes: 4096, gzipBytes: 1200 }],
      }),
    )

    const inlineRun = await runCliAsync(
      [
        'report',
        'record',
        '--gate',
        'unit',
        '--status',
        'pass',
        '--summary',
        '50 passed',
        '--metrics-json',
        '{"inputs":50,"unit":"tests","findings":0}',
        '--producer-job',
        'test-linux',
        '--producer-attempt',
        '3',
        '--dir',
        dir,
      ],
      REPO_ROOT,
      { GITHUB_JOB: 'ignored-job', GITHUB_RUN_ATTEMPT: '1' },
    )
    expect(inlineRun.exitCode).toBe(0)

    const fileRun = await runCliAsync(
      [
        'report',
        'record',
        '--gate',
        'bench',
        '--status',
        'pass',
        '--summary',
        '12 benchmarks',
        '--metrics-file',
        metricsFile,
        '--dir',
        dir,
      ],
      REPO_ROOT,
      { GITHUB_JOB: 'bench-job', GITHUB_RUN_ATTEMPT: '2' },
    )
    expect(fileRun.exitCode).toBe(0)

    const loaded = readReportDir(dir)
    expect(loaded.invalid).toEqual([])
    expect(loaded.gates).toHaveLength(2)
    expect(loaded.gates[0]).toMatchObject({
      gate: 'unit',
      producerJob: 'test-linux',
      producerAttempt: 3,
      metrics: { inputs: 50, unit: 'tests', findings: 0 },
    })
    expect(loaded.gates[1]).toMatchObject({
      gate: 'bench',
      producerJob: 'bench-job',
      producerAttempt: 2,
      metrics: {
        inputs: 12,
        unit: 'benchmarks',
        findings: 0,
        artifacts: [{ name: 'bundle.js', scope: 'head', bytes: 4096, gzipBytes: 1200 }],
      },
    })
  })

  test('rejects invalid metrics and provenance shapes in readReportDir, direct validators, and report record', async () => {
    expect(validateGateMetrics({ inputs: Number.NaN }).ok).toBe(false)
    expect(validateGateMetrics({ findings: Number.POSITIVE_INFINITY }).ok).toBe(false)
    expect(validateGateMetrics({ inputs: -1 }).ok).toBe(false)
    expect(validateGateMetrics({ unit: '  ' }).ok).toBe(false)
    expect(validateProducerJob('').ok).toBe(false)
    expect(validateProducerAttempt(0).ok).toBe(false)
    expect(validateProducerAttempt(Number.NaN).ok).toBe(false)
    expect(validateProducerAttempt(Number.POSITIVE_INFINITY).ok).toBe(false)

    const dir = join(scratch, 'invalid-metrics-records')
    const base = {
      kind: 'gate',
      gate: 'oxlint',
      status: 'pass',
      exitCode: 0,
      durationMs: 10,
      timestamp: 100,
    }
    writeGateFile(dir, '01-neg-inputs.json', { ...base, metrics: { inputs: -5 } })
    writeGateFile(dir, '02-float-findings.json', { ...base, metrics: { findings: 1.5 } })
    writeGateFile(dir, '03-bad-scope-kind.json', {
      ...base,
      metrics: {
        complexity: [
          {
            scopeKind: 'file',
            scopeName: 'a.ts',
            files: 1,
            functions: 1,
            cognitiveMax: 1,
            cognitiveP95: 1,
            cyclomaticMax: 1,
            cyclomaticP95: 1,
          },
        ],
      },
    })
    writeGateFile(dir, '04-bad-artifact-scope.json', {
      ...base,
      metrics: { artifacts: [{ name: 'a.js', scope: 'other', bytes: 10 }] },
    })
    writeGateFile(dir, '05-neg-gzip.json', {
      ...base,
      metrics: { artifacts: [{ name: 'a.js', scope: 'head', bytes: 10, gzipBytes: -1 }] },
    })
    writeGateFile(dir, '06-bad-job.json', { ...base, producerJob: '   ' })
    writeGateFile(dir, '07-zero-attempt.json', { ...base, producerAttempt: 0 })
    writeGateFile(dir, '08-valid.json', {
      ...base,
      producerJob: 'check',
      producerAttempt: 1,
      metrics: { inputs: 3, unit: 'files', findings: 0 },
    })

    const loaded = readReportDir(dir)
    expect(loaded.gates).toHaveLength(1)
    expect(loaded.invalid).toHaveLength(7)

    const badCases: readonly (readonly [readonly string[], string])[] = [
      [
        [
          'report',
          'record',
          '--gate',
          'x',
          '--status',
          'pass',
          '--summary',
          'ok',
          '--metrics-json',
          '{"inputs":1}',
          '--metrics-file',
          'a.json',
        ],
        'either --metrics-json or --metrics-file',
      ],
      [
        [
          'report',
          'record',
          '--gate',
          'x',
          '--status',
          'pass',
          '--summary',
          'ok',
          '--metrics-json',
          '{not-json',
        ],
        'invalid --metrics-json',
      ],
      [
        [
          'report',
          'record',
          '--gate',
          'x',
          '--status',
          'pass',
          '--summary',
          'ok',
          '--metrics-json',
          '{"unknown":1}',
        ],
        'unknown key "unknown"',
      ],
      [
        [
          'report',
          'record',
          '--gate',
          'x',
          '--status',
          'pass',
          '--summary',
          'ok',
          '--producer-attempt',
          '0',
        ],
        'invalid --producer-attempt',
      ],
    ]
    for (const [args, expected] of badCases) {
      const run = await runCliAsync(args, REPO_ROOT)
      expect(run.exitCode).toBe(2)
      expect(run.stderr).toContain(expected)
    }
  })

  test('validates complexity medians, hotspots, baselineAllowed, and suppressions strictly', () => {
    const validHotspot: ComplexityHotspot = {
      path: 'src/engine.ts',
      name: 'run / inner',
      kind: 'arrow',
      line: 42,
      area: 'production',
      module: 'src',
      language: 'TypeScript',
      cognitive: 18,
      cyclomatic: 9,
    }
    const baseSnapshot = {
      scopeKind: 'overall' as const,
      scopeName: 'all',
      files: 10,
      functions: 40,
      cognitiveMax: 18,
      cognitiveP95: 12,
      cyclomaticMax: 9,
      cyclomaticP95: 6,
    }

    // Backwards compatibility: complexity snapshot without medians stays valid.
    const withoutMedians = validateGateMetrics(
      { complexity: [baseSnapshot] },
      { rejectUnknownKeys: true },
    )
    expect(withoutMedians).toEqual({ ok: true, value: { complexity: [baseSnapshot] } })

    // Full valid metrics with medians, normalized hotspot path, baselineAllowed, and suppressions.
    const fullValid = validateGateMetrics(
      {
        inputs: 10,
        unit: 'files',
        findings: 1,
        baselineAllowed: 4,
        suppressions: 3,
        complexity: [{ ...baseSnapshot, cognitiveMedian: 2, cyclomaticMedian: 3 }],
        hotspots: [
          {
            ...validHotspot,
            path: './src/engine.ts',
            name: ' run / inner ',
            kind: ' arrow ',
            module: ' src ',
            language: ' TypeScript ',
          },
          {
            ...validHotspot,
            path: './ spaced.ts',
            module: '(root)',
          },
        ],
      },
      { rejectUnknownKeys: true },
    )
    expect(fullValid).toEqual({
      ok: true,
      value: {
        inputs: 10,
        unit: 'files',
        findings: 1,
        baselineAllowed: 4,
        suppressions: 3,
        complexity: [{ ...baseSnapshot, cognitiveMedian: 2, cyclomaticMedian: 3 }],
        hotspots: [validHotspot, { ...validHotspot, path: ' spaced.ts', module: '(root)' }],
      },
    })
    if (fullValid.ok) {
      expect(validateGateMetrics(fullValid.value, { rejectUnknownKeys: true })).toEqual(fullValid)
    }

    // Hotspot area caps: exact boundary (25 production + 10 combined tests/tooling) passes;
    // one above either cap fails.
    const makeHotspot = (index: number, area: ComplexityHotspot['area']): ComplexityHotspot => ({
      ...validHotspot,
      path: `${area === 'production' ? 'src' : area}/fn-${index}.ts`,
      name: `fn${index}`,
      area,
      module: area === 'production' ? 'src' : area,
    })
    const maxProd = Array.from({ length: 25 }, (_, index) => makeHotspot(index, 'production'))
    const maxNonProd = Array.from({ length: 6 }, (_, index) => makeHotspot(index, 'tests')).concat(
      Array.from({ length: 4 }, (_, index) => makeHotspot(index, 'tooling')),
    )
    expect(
      validateGateMetrics({ hotspots: maxProd.concat(maxNonProd) }, { rejectUnknownKeys: true }).ok,
    ).toBe(true)
    expect(
      validateGateMetrics(
        { hotspots: maxProd.concat(makeHotspot(25, 'production')) },
        { rejectUnknownKeys: true },
      ).ok,
    ).toBe(false)
    expect(
      validateGateMetrics(
        { hotspots: maxNonProd.concat(makeHotspot(10, 'tooling')) },
        { rejectUnknownKeys: true },
      ).ok,
    ).toBe(false)

    // Zero counts are accepted.
    expect(validateGateMetrics({ baselineAllowed: 0, suppressions: 0 }).ok).toBe(true)

    const invalidCases: readonly unknown[] = [
      { baselineAllowed: -1 },
      { baselineAllowed: 1.5 },
      { baselineAllowed: Number.NaN },
      { baselineAllowed: '2' },
      { suppressions: -1 },
      { suppressions: 0.5 },
      { suppressions: Number.POSITIVE_INFINITY },
      { suppressions: '0' },
      { complexity: [{ ...baseSnapshot, cognitiveMedian: -1 }] },
      { complexity: [{ ...baseSnapshot, cognitiveMedian: 1.2 }] },
      { complexity: [{ ...baseSnapshot, cyclomaticMedian: -1 }] },
      { complexity: [{ ...baseSnapshot, cyclomaticMedian: Number.NaN }] },
      { complexity: [{ ...baseSnapshot, extra: 1 }] },
      { hotspots: 'not-an-array' },
      { hotspots: [null] },
      { hotspots: [{ ...validHotspot, extra: true }] },
      { hotspots: [{ ...validHotspot, path: '' }] },
      { hotspots: [{ ...validHotspot, path: '   ' }] },
      { hotspots: [{ ...validHotspot, path: '.' }] },
      { hotspots: [{ ...validHotspot, path: './' }] },
      { hotspots: [{ ...validHotspot, path: './.' }] },
      { hotspots: [{ ...validHotspot, path: '..' }] },
      { hotspots: [{ ...validHotspot, path: '../escape.ts' }] },
      { hotspots: [{ ...validHotspot, path: '..\\escape.ts' }] },
      { hotspots: [{ ...validHotspot, path: 'src/../' }] },
      { hotspots: [{ ...validHotspot, path: 'src/../engine.ts' }] },
      { hotspots: [{ ...validHotspot, path: 'src/./engine.ts' }] },
      { hotspots: [{ ...validHotspot, path: 'src//engine.ts' }] },
      { hotspots: [{ ...validHotspot, path: 'src/' }] },
      { hotspots: [{ ...validHotspot, path: '/abs/engine.ts' }] },
      { hotspots: [{ ...validHotspot, path: '.\\src\\engine.ts' }] },
      { hotspots: [{ ...validHotspot, path: 'a\\b.ts' }] },
      { hotspots: [{ ...validHotspot, path: 'C:\\src\\engine.ts' }] },
      { hotspots: [{ ...validHotspot, path: 'C:/src/engine.ts' }] },
      { hotspots: [{ ...validHotspot, path: 'C:engine.ts' }] },
      { hotspots: [{ ...validHotspot, path: './C:/src/engine.ts' }] },
      { hotspots: [{ ...validHotspot, path: './C:engine.ts' }] },
      { hotspots: [{ ...validHotspot, path: '././C:/src/engine.ts' }] },
      { hotspots: [{ ...validHotspot, path: '\\\\host\\share\\engine.ts' }] },
      { hotspots: [{ ...validHotspot, path: 'src/a\nb.ts' }] },
      { hotspots: [{ ...validHotspot, path: 'src/a\0b.ts' }] },
      { hotspots: [{ ...validHotspot, name: '   ' }] },
      { hotspots: [{ ...validHotspot, kind: '' }] },
      { hotspots: [{ ...validHotspot, module: '' }] },
      { hotspots: [{ ...validHotspot, language: ' ' }] },
      { hotspots: [{ ...validHotspot, line: 0 }] },
      { hotspots: [{ ...validHotspot, line: -3 }] },
      { hotspots: [{ ...validHotspot, line: 2.5 }] },
      { hotspots: [{ ...validHotspot, area: 'vendor' }] },
      { hotspots: [{ ...validHotspot, cognitive: -1 }] },
      { hotspots: [{ ...validHotspot, cognitive: 1.5 }] },
      { hotspots: [{ ...validHotspot, cyclomatic: -1 }] },
      { hotspots: [{ ...validHotspot, cyclomatic: Number.POSITIVE_INFINITY }] },
    ]
    for (const candidate of invalidCases) {
      const checked = validateGateMetrics(candidate, { rejectUnknownKeys: true })
      expect(checked.ok, JSON.stringify(candidate)).toBe(false)
    }

    expect(() =>
      verdict('dupes', {
        tool: 'jscpd',
        inputs: 1,
        unit: 'files',
        findings: 0,
        report: '',
        baselineAllowed: -1,
      }),
    ).toThrow(GateError)
    expect(() =>
      verdict('suppressions', {
        tool: 'suppressions',
        inputs: 1,
        unit: 'files',
        findings: 0,
        report: '',
        suppressions: 1.5,
      }),
    ).toThrow(GateError)
  })

  const GITHUB_CI_ENV_KEYS = [
    'GITHUB_ACTIONS',
    'GITHUB_EVENT_NAME',
    'GITHUB_SHA',
    'GITHUB_EVENT_PATH',
  ] as const

  function restoreEnv(saved: ReadonlyMap<string, string | undefined>): void {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key]
        continue
      }
      process.env[key] = value
    }
  }

  function withoutGitHubEnv<T>(fn: () => T): T {
    const saved = new Map<string, string | undefined>()
    for (const key of GITHUB_CI_ENV_KEYS) {
      saved.set(key, process.env[key])
      delete process.env[key]
    }
    try {
      return fn()
    } finally {
      restoreEnv(saved)
    }
  }

  test('judgeBaseline records baselineAllowed in baseline and zero modes and omits it on zero-input failure', () => {
    withoutGitHubEnv(() => {
      const repo = join(scratch, 'baseline-allowed-metrics')
      const baselineFile = join(repo, '.baselines', 'dupes.json')
      mkdirSync(join(repo, '.baselines'), { recursive: true })
      writeFileSync(
        baselineFile,
        `${JSON.stringify({
          entries: [
            { key: 'dup-a', allowance: 2, reason: 'tracked debt a' },
            { key: 'dup-b', allowance: 1, reason: 'tracked debt b' },
          ],
        })}\n`,
      )
      const gitEnv = {
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      }
      for (const gitArgs of [
        ['init', '-q', '-b', 'main'],
        ['add', '-A'],
        ['commit', '-q', '-m', 'base'],
        ['update-ref', 'refs/remotes/origin/main', 'HEAD'],
      ]) {
        const res = Bun.spawnSync(['git'].concat(gitArgs), { cwd: repo, env: gitEnv })
        expect(res.exitCode).toBe(0)
      }

      // Baseline mode with 2 allowed records and 1 unlisted finding -> baselineAllowed = 2.
      const mixedProduced: Produced = {
        command: 'dupes',
        tool: 'jscpd 5.4.3',
        unit: 'files',
        scan: {
          inputs: 5,
          coverage: 'full',
          records: [
            { key: 'dup-a', measure: 2 },
            { key: 'dup-b', measure: 1 },
            { key: 'dup-new', measure: 1 },
          ],
        },
        details: new Map(),
      }
      resetGateNote()
      const mixedExit = judgeBaseline(mixedProduced, repo, baselineFile, false)
      const mixedNote = consumeGateNote()
      expect(mixedExit).toBe(EXIT.findings)
      expect(mixedNote?.metrics).toEqual({
        inputs: 5,
        unit: 'files',
        findings: 1,
        baselineAllowed: 2,
      })

      // Zero mode (no baseline file) -> baselineAllowed = 0.
      const zeroProduced: Produced = {
        command: 'dupes',
        tool: 'jscpd 5.4.3',
        unit: 'files',
        scan: { inputs: 4, coverage: 'full', records: [] },
        details: new Map(),
      }
      resetGateNote()
      const zeroExit = judgeBaseline(
        zeroProduced,
        repo,
        join(repo, '.baselines', 'missing.json'),
        false,
      )
      const zeroNote = consumeGateNote()
      expect(zeroExit).toBe(EXIT.pass)
      expect(zeroNote?.metrics).toEqual({
        inputs: 4,
        unit: 'files',
        findings: 0,
        baselineAllowed: 0,
      })

      // Zero-input scan failure -> baselineAllowed must NOT be emitted.
      const emptyProduced: Produced = {
        command: 'dupes',
        tool: 'jscpd 5.4.3',
        unit: 'files',
        scan: { inputs: 0, coverage: 'full', records: [] },
        details: new Map(),
      }
      resetGateNote()
      const emptyExit = judgeBaseline(emptyProduced, repo, baselineFile, false)
      const emptyNote = consumeGateNote()
      expect(emptyExit).toBe(EXIT.failed)
      expect(emptyNote?.metrics).toEqual({ inputs: 0, unit: 'files', findings: 0 })
      expect(emptyNote?.metrics?.baselineAllowed).toBeUndefined()

      // Base-policy enforcement: entries missing at base or raised above base are NOT counted
      // as allowed debt, while valid base-permitted entries still are.
      writeFileSync(
        baselineFile,
        `${JSON.stringify({
          entries: [
            { key: 'dup-a', allowance: 2, reason: 'unchanged valid debt' },
            { key: 'dup-b', allowance: 2, reason: 'illegally raised from 1 to 2' },
            { key: 'dup-added', allowance: 1, reason: 'missing at comparison base' },
          ],
        })}\n`,
      )
      const policyProduced: Produced = {
        command: 'dupes',
        tool: 'jscpd 5.4.3',
        unit: 'files',
        scan: {
          inputs: 6,
          coverage: 'full',
          records: [
            { key: 'dup-a', measure: 2 },
            { key: 'dup-b', measure: 2 },
            { key: 'dup-added', measure: 1 },
            { key: 'dup-unlisted', measure: 1 },
          ],
        },
        details: new Map(),
      }
      resetGateNote()
      const policyExit = judgeBaseline(policyProduced, repo, baselineFile, false)
      const policyNote = consumeGateNote()
      expect(policyExit).toBe(EXIT.findings)
      expect(policyNote?.metrics).toEqual({
        inputs: 6,
        unit: 'files',
        findings: 3,
        baselineAllowed: 1,
      })

      // Shrinking evaluates against the post-shrink baseline: lowering a raised allowance back
      // to its base allowance restores it as allowed debt.
      const shrinkProduced: Produced = {
        command: 'dupes',
        tool: 'jscpd 5.4.3',
        unit: 'files',
        scan: {
          inputs: 6,
          coverage: 'full',
          records: [
            { key: 'dup-a', measure: 2 },
            { key: 'dup-b', measure: 1 },
          ],
        },
        details: new Map(),
      }
      resetGateNote()
      const shrinkExit = judgeBaseline(shrinkProduced, repo, baselineFile, true)
      const shrinkNote = consumeGateNote()
      expect(shrinkExit).toBe(EXIT.pass)
      expect(shrinkNote?.metrics).toEqual({
        inputs: 6,
        unit: 'files',
        findings: 0,
        baselineAllowed: 2,
      })
    })
  })

  test('standards report record rejects hotspot arrays exceeding area caps', async () => {
    const dir = join(scratch, 'record-hotspot-cap')
    const baseHotspot = {
      path: 'src/a.ts',
      name: 'fn',
      kind: 'function',
      line: 1,
      area: 'production',
      module: 'src',
      language: 'TypeScript',
      cognitive: 5,
      cyclomatic: 3,
    }
    const tooManyProd = Array.from({ length: 26 }, (_, index) => ({
      ...baseHotspot,
      path: `src/f${index}.ts`,
    }))
    const prodRun = await runCliAsync(
      [
        'report',
        'record',
        '--gate',
        'codequality',
        '--status',
        'pass',
        '--summary',
        'too many hotspots',
        '--metrics-json',
        JSON.stringify({ hotspots: tooManyProd }),
        '--dir',
        dir,
      ],
      REPO_ROOT,
    )
    expect(prodRun.exitCode).toBe(2)
    expect(prodRun.stderr).toContain('at most 25 production entries')

    const tooManyNonProd = Array.from({ length: 11 }, (_, index) => ({
      ...baseHotspot,
      path: `tests/t${index}.test.ts`,
      area: 'tests',
      module: 'tests',
    }))
    const nonProdRun = await runCliAsync(
      [
        'report',
        'record',
        '--gate',
        'codequality',
        '--status',
        'pass',
        '--summary',
        'too many test hotspots',
        '--metrics-json',
        JSON.stringify({ hotspots: tooManyNonProd }),
        '--dir',
        dir,
      ],
      REPO_ROOT,
    )
    expect(nonProdRun.exitCode).toBe(2)
    expect(nonProdRun.stderr).toContain('at most 10 non-production entries')

    for (const badPath of ['./C:/src/task.ts', './C:task.ts']) {
      const driveRun = await runCliAsync(
        [
          'report',
          'record',
          '--gate',
          'codequality',
          '--status',
          'pass',
          '--summary',
          'drive path',
          '--metrics-json',
          JSON.stringify({ hotspots: [{ ...baseHotspot, path: badPath }] }),
          '--dir',
          dir,
        ],
        REPO_ROOT,
      )
      expect(driveRun.exitCode, badPath).toBe(2)
      expect(driveRun.stderr, badPath).toContain('relative source file path')
    }
  })

  test('suppressions gate records metrics.suppressions for clean and mixed directive runs', async () => {
    const cleanProject = join(scratch, 'suppressions-clean')
    const cleanReport = join(scratch, 'suppressions-clean-report')
    mkdirSync(cleanProject, { recursive: true })
    writeFileSync(join(cleanProject, 'index.ts'), 'export const value = 1\n')
    writeFileSync(join(cleanProject, 'standards.json'), '{}\n')
    Bun.spawnSync(['git', 'init', '-q'], { cwd: cleanProject })

    const cleanRun = await runCliAsync(['suppressions'], cleanProject, {
      STANDARDS_REPORT_DIR: cleanReport,
    })
    expect(cleanRun.exitCode).toBe(0)
    const cleanLoaded = readReportDir(cleanReport)
    expect(cleanLoaded.invalid).toEqual([])
    expect(cleanLoaded.gates[0]?.metrics).toEqual({
      inputs: 1,
      unit: 'files',
      findings: 0,
      suppressions: 0,
    })

    const mixedProject = join(scratch, 'suppressions-mixed')
    const mixedReport = join(scratch, 'suppressions-mixed-report')
    mkdirSync(mixedProject, { recursive: true })
    writeFileSync(
      join(mixedProject, 'index.ts'),
      [
        '// oxlint-disable-next-line no-console -- CLI entry logs directly',
        'console.log(1)',
        '// oxlint-disable-next-line no-console',
        'console.log(2)',
        '',
      ].join('\n'),
    )
    writeFileSync(join(mixedProject, 'standards.json'), '{}\n')
    Bun.spawnSync(['git', 'init', '-q'], { cwd: mixedProject })

    const mixedRun = await runCliAsync(['suppressions'], mixedProject, {
      STANDARDS_REPORT_DIR: mixedReport,
    })
    expect(mixedRun.exitCode).toBe(1)
    const mixedLoaded = readReportDir(mixedReport)
    expect(mixedLoaded.invalid).toEqual([])
    expect(mixedLoaded.gates[0]?.metrics).toEqual({
      inputs: 1,
      unit: 'files',
      findings: 1,
      suppressions: 2,
    })
  })

  test('buildIngestPayload preserves complexity medians, hotspots, baselineAllowed, and suppressions', () => {
    const hotspot: ComplexityHotspot = {
      path: 'src/core.ts',
      name: 'parse / loop',
      kind: 'function',
      line: 18,
      area: 'production',
      module: 'src',
      language: 'TypeScript',
      cognitive: 14,
      cyclomatic: 7,
    }
    const gates: GateRecord[] = [
      {
        kind: 'gate',
        gate: 'codequality',
        status: 'pass',
        exitCode: 0,
        durationMs: 250,
        timestamp: 2000,
        summary: 'private summary',
        details: 'private details',
        metrics: {
          inputs: 8,
          unit: 'files',
          complexity: [
            {
              scopeKind: 'overall',
              scopeName: 'all',
              files: 8,
              functions: 20,
              cognitiveMax: 14,
              cognitiveMedian: 3,
              cognitiveP95: 10,
              cyclomaticMax: 7,
              cyclomaticMedian: 2,
              cyclomaticP95: 5,
            },
          ],
          hotspots: [hotspot],
        },
      },
      {
        kind: 'gate',
        gate: 'dupes',
        status: 'pass',
        exitCode: 0,
        durationMs: 120,
        timestamp: 2100,
        metrics: { inputs: 8, unit: 'files', findings: 0, baselineAllowed: 3 },
      },
      {
        kind: 'gate',
        gate: 'suppressions',
        status: 'pass',
        exitCode: 0,
        durationMs: 40,
        timestamp: 2200,
        metrics: { inputs: 8, unit: 'files', findings: 0, suppressions: 5 },
      },
    ]

    const payload = buildIngestPayload({
      reportSource: 'check',
      status: 'success',
      gates,
    })
    expect(payload.gates[0]?.metrics?.complexity?.[0]).toEqual({
      scopeKind: 'overall',
      scopeName: 'all',
      files: 8,
      functions: 20,
      cognitiveMax: 14,
      cognitiveMedian: 3,
      cognitiveP95: 10,
      cyclomaticMax: 7,
      cyclomaticMedian: 2,
      cyclomaticP95: 5,
    })
    expect(payload.gates[0]?.metrics?.hotspots).toEqual([hotspot])
    expect(payload.gates[1]?.metrics?.baselineAllowed).toBe(3)
    expect(payload.gates[2]?.metrics?.suppressions).toBe(5)
    expect('summary' in (payload.gates[0] as unknown as Record<string, unknown>)).toBe(false)
    expect('details' in (payload.gates[0] as unknown as Record<string, unknown>)).toBe(false)
  })
})

describe('standards report OIDC metrics ingest', () => {
  test('exchanges OIDC JWT, ingests decoupled from --comment, and strips summary/excerpt/details from wire payload', async () => {
    const issuedJwt = 'eyJhbGciOiJSUzI1NiJ9.mock_oidc_jwt_payload.sig'
    const oidcRequestToken = 'gh_actions_oidc_request_secret'
    const oidcServer = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ value: issuedJwt }))
    })
    const ingestServer = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    try {
      const dir = join(scratch, 'ingest-oidc-ok')
      const summaryFile = join(scratch, 'ingest-oidc-summary.md')
      writeGateFile(dir, '01-oxlint.json', {
        kind: 'gate',
        gate: 'oxlint',
        status: 'findings',
        exitCode: 1,
        durationMs: 320,
        timestamp: 1_700_000_000_000,
        summary: 'SENSITIVE_SUMMARY_TEXT',
        excerpt: 'SENSITIVE_EXCERPT_TOKEN=abc',
        details: 'SENSITIVE_DETAILS_TABLE',
        producerJob: 'check',
        producerAttempt: 2,
        metrics: { inputs: 14, unit: 'files', findings: 2 },
      })

      const run = await runCliAsync(
        [
          'report',
          '--status',
          'failure',
          '--dir',
          dir,
          '--summary-file',
          summaryFile,
          '--marker',
          'pr-marker',
          '--report-source',
          'workflow-rollup',
        ],
        REPO_ROOT,
        {
          STANDARDS_INGEST_URL: `${ingestServer.baseUrl}/v1/reports`,
          ACTIONS_ID_TOKEN_REQUEST_URL: `${oidcServer.baseUrl}/oidc?api-version=2.0`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidcRequestToken,
          GITHUB_JOB: 'ignored-because-report-source-set',
        },
      )

      expect(run.exitCode).toBe(0)
      expect(run.stderr).toBe('')
      expect(run.stdout).toContain('ingested 1 gate (workflow-rollup)')
      expect(readFileSync(summaryFile, 'utf8')).toContain('SENSITIVE\\_SUMMARY\\_TEXT')

      expect(oidcServer.requests).toHaveLength(1)
      const oidcReq = oidcServer.requests[0]
      expect(oidcReq?.method).toBe('GET')
      expect(oidcReq?.authorization).toBe(`Bearer ${oidcRequestToken}`)
      const oidcParsedUrl = new URL(oidcReq?.url ?? '/', oidcServer.baseUrl)
      expect(oidcParsedUrl.searchParams.get('api-version')).toBe('2.0')
      expect(oidcParsedUrl.searchParams.get('audience')).toBe(ingestServer.baseUrl)

      expect(ingestServer.requests).toHaveLength(1)
      const ingestReq = ingestServer.requests[0]
      expect(ingestReq?.method).toBe('POST')
      expect(ingestReq?.url).toBe('/v1/reports')
      expect(ingestReq?.authorization).toBe(`Bearer ${issuedJwt}`)

      const rawWire = JSON.stringify(ingestReq?.body)
      expect(rawWire).not.toContain('SENSITIVE_SUMMARY_TEXT')
      expect(rawWire).not.toContain('SENSITIVE_EXCERPT_TOKEN')
      expect(rawWire).not.toContain('SENSITIVE_DETAILS_TABLE')

      const payload = ingestReq?.body as IngestReportPayload
      expect(payload).toEqual({
        schemaVersion: 1,
        reportSource: 'workflow-rollup',
        status: 'failure',
        createdAt: 1_700_000_000_000,
        gates: [
          {
            gate: 'oxlint',
            status: 'findings',
            exitCode: 1,
            durationMs: 320,
            timestamp: 1_700_000_000_000,
            producerJob: 'check',
            producerAttempt: 2,
            metrics: { inputs: 14, unit: 'files', findings: 2 },
          },
        ],
      })
      expect('marker' in (payload as unknown as Record<string, unknown>)).toBe(false)
      const firstGate = payload.gates[0] as unknown as Record<string, unknown>
      expect('summary' in firstGate).toBe(false)
      expect('excerpt' in firstGate).toBe(false)
      expect('details' in firstGate).toBe(false)

      // Setting a different --marker changes comment identity only and does not alter the wire payload.
      const altMarkerRun = await runCliAsync(
        [
          'report',
          '--status',
          'failure',
          '--dir',
          dir,
          '--marker',
          'other-marker',
          '--report-source',
          'workflow-rollup',
        ],
        REPO_ROOT,
        {
          STANDARDS_INGEST_URL: `${ingestServer.baseUrl}/v1/reports`,
          ACTIONS_ID_TOKEN_REQUEST_URL: `${oidcServer.baseUrl}/oidc?api-version=2.0`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidcRequestToken,
        },
      )
      expect(altMarkerRun.exitCode).toBe(0)
      expect(ingestServer.requests[1]?.body).toEqual(payload)
    } finally {
      await oidcServer.close()
      await ingestServer.close()
    }
  })

  test('supports custom --ingest-audience, honors STANDARDS_REPORT_SOURCE, and falls back to GITHUB_JOB or default', async () => {
    const oidcServer = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ value: 'jwt_custom_aud' }))
    })
    const ingestServer = await startMockServer((_req, res) => {
      res.writeHead(204)
      res.end()
    })
    try {
      const envSourceRun = await runCliAsync(
        ['report', '--status', 'success', '--ingest-url', `${ingestServer.baseUrl}/v1/reports`],
        REPO_ROOT,
        {
          ACTIONS_ID_TOKEN_REQUEST_URL: `${oidcServer.baseUrl}/token`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req_tok',
          STANDARDS_REPORT_SOURCE: 'caller-var-source',
          GITHUB_JOB: 'matrix-linux',
        },
      )
      expect(envSourceRun.exitCode).toBe(0)
      const envSourceBody = ingestServer.requests[0]?.body as IngestReportPayload
      expect(envSourceBody.reportSource).toBe('caller-var-source')

      const run = await runCliAsync(
        [
          'report',
          '--status',
          'success',
          '--ingest-url',
          `${ingestServer.baseUrl}/v1/reports`,
          '--ingest-audience',
          'https://custom.audience.example',
        ],
        REPO_ROOT,
        {
          ACTIONS_ID_TOKEN_REQUEST_URL: `${oidcServer.baseUrl}/token`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req_tok',
          GITHUB_JOB: 'matrix-linux',
        },
      )
      expect(run.exitCode).toBe(0)
      const oidcUrl = new URL(oidcServer.requests[1]?.url ?? '/', oidcServer.baseUrl)
      expect(oidcUrl.searchParams.get('audience')).toBe('https://custom.audience.example')
      const body = ingestServer.requests[1]?.body as IngestReportPayload
      expect(body.reportSource).toBe('matrix-linux')

      // Falls back to "default" when neither --report-source, STANDARDS_REPORT_SOURCE, nor GITHUB_JOB is set.
      const defaultSourceRun = await runCliAsync(
        [
          'report',
          '--status',
          'success',
          '--ingest-url',
          `${ingestServer.baseUrl}/v1/reports`,
          '--ingest-token',
          'default_src_token',
        ],
        REPO_ROOT,
      )
      expect(defaultSourceRun.exitCode).toBe(0)
      const defaultBody = ingestServer.requests[2]?.body as IngestReportPayload
      expect(defaultBody.reportSource).toBe('default')
    } finally {
      await oidcServer.close()
      await ingestServer.close()
    }
  })

  test('skips cleanly when OIDC env vars are absent, URL scheme is rejected, or URL contains userinfo', async () => {
    const ingestServer = await startMockServer((_req, res) => {
      res.writeHead(200)
      res.end()
    })
    try {
      const missingOidcSummary = join(scratch, 'missing-oidc-summary.md')
      const missingOidc = await runCliAsync(
        ['report', '--status', 'success', '--summary-file', missingOidcSummary],
        REPO_ROOT,
        { STANDARDS_INGEST_URL: `${ingestServer.baseUrl}/v1/reports` },
      )
      expect(missingOidc.exitCode).toBe(0)
      expect(missingOidc.stderr).toContain('warning: skipping metrics ingest')
      expect(missingOidc.stderr).toContain('OIDC')
      expect(readFileSync(missingOidcSummary, 'utf8')).toContain('### ✅ CI Passed')

      const badSchemeSummary = join(scratch, 'bad-scheme-summary.md')
      const badScheme = await runCliAsync(
        [
          'report',
          '--status',
          'success',
          '--summary-file',
          badSchemeSummary,
          '--ingest-url',
          'http://example.com/v1/reports',
          '--ingest-token',
          'explicit_secret_tok',
        ],
        REPO_ROOT,
      )
      expect(badScheme.exitCode).toBe(0)
      expect(badScheme.stderr).toContain('warning: skipping metrics ingest')
      expect(badScheme.stderr).toContain('https://')
      expect(badScheme.stderr).not.toContain('explicit_secret_tok')
      expect(readFileSync(badSchemeSummary, 'utf8')).toContain('### ✅ CI Passed')

      const userinfoUrl = ingestServer.baseUrl.replace('http://', 'http://user:super_secret_pass@')
      const userinfoRun = await runCliAsync(
        [
          'report',
          '--status',
          'success',
          '--ingest-url',
          `${userinfoUrl}/v1/reports`,
          '--ingest-token',
          'tok_userinfo',
        ],
        REPO_ROOT,
      )
      expect(userinfoRun.exitCode).toBe(0)
      expect(userinfoRun.stderr).toContain('warning: skipping metrics ingest')
      expect(userinfoRun.stderr).toContain('must not contain credentials')
      expect(userinfoRun.stderr).not.toContain('super_secret_pass')

      const oidcUserinfoRun = await runCliAsync(
        ['report', '--status', 'success', '--ingest-url', `${ingestServer.baseUrl}/v1/reports`],
        REPO_ROOT,
        {
          ACTIONS_ID_TOKEN_REQUEST_URL: `${userinfoUrl}/oidc`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc_tok',
        },
      )
      expect(oidcUserinfoRun.exitCode).toBe(0)
      expect(oidcUserinfoRun.stderr).toContain(
        'ACTIONS_ID_TOKEN_REQUEST_URL must not contain credentials',
      )
      expect(oidcUserinfoRun.stderr).not.toContain('super_secret_pass')

      expect(ingestServer.requests).toHaveLength(0)
    } finally {
      await ingestServer.close()
    }
  })

  test('refuses 3xx redirects on both OIDC and ingest POST without retrying or following to target', async () => {
    const redirectTarget = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ value: 'should_never_be_reached' }))
    })
    const oidcRedirect = await startMockServer((_req, res) => {
      res.writeHead(307, { location: `${redirectTarget.baseUrl}/stolen-oidc` })
      res.end('redirect body SECRET_REDIRECT_DETAIL')
    })
    const ingestRedirect = await startMockServer((_req, res) => {
      res.writeHead(308, { location: `${redirectTarget.baseUrl}/stolen-ingest` })
      res.end('redirect body SECRET_REDIRECT_DETAIL')
    })
    try {
      const oidcRun = await runCliAsync(
        ['report', '--status', 'success', '--ingest-url', `${redirectTarget.baseUrl}/v1/reports`],
        REPO_ROOT,
        {
          ACTIONS_ID_TOKEN_REQUEST_URL: `${oidcRedirect.baseUrl}/oidc`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc_redirect_secret',
        },
      )
      expect(oidcRun.exitCode).toBe(0)
      expect(oidcRedirect.requests).toHaveLength(1)
      expect(redirectTarget.requests).toHaveLength(0)
      expect(oidcRun.stderr).toContain('OIDC token request redirect refused (HTTP 307)')
      expect(oidcRun.stderr).not.toContain('SECRET_REDIRECT_DETAIL')
      expect(oidcRun.stderr).not.toContain('oidc_redirect_secret')

      const postRun = await runCliAsync(
        [
          'report',
          '--status',
          'success',
          '--ingest-url',
          `${ingestRedirect.baseUrl}/v1/reports`,
          '--ingest-token',
          'ingest_redirect_secret',
        ],
        REPO_ROOT,
      )
      expect(postRun.exitCode).toBe(0)
      expect(ingestRedirect.requests).toHaveLength(1)
      expect(redirectTarget.requests).toHaveLength(0)
      expect(postRun.stderr).toContain('ingest POST redirect refused (HTTP 308)')
      expect(postRun.stderr).not.toContain('SECRET_REDIRECT_DETAIL')
      expect(postRun.stderr).not.toContain('ingest_redirect_secret')
    } finally {
      await redirectTarget.close()
      await oidcRedirect.close()
      await ingestRedirect.close()
    }
  })

  test('keeps remote response text and malformed OIDC JSON snippets out of warnings, and retries a stalled 5xx body', async () => {
    let server5xxCalls = 0
    const stalled5xxServer = await startMockServer((_req, res) => {
      server5xxCalls += 1
      if (server5xxCalls === 1) {
        // Flush 503 headers and intentionally leave the body open so the client must cancel it instead of waiting.
        res.writeHead(503, { 'content-type': 'application/json' })
        res.flushHeaders()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })

    const secretBearer = 'tok_super_secret_401_value'
    const transformedSecret = Buffer.from(secretBearer).toString('base64')
    const rejectServer = await startMockServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          message: `REMOTE_ERROR_DETAIL ${secretBearer} ${transformedSecret}`,
        }),
      )
    })

    const malformedOidc = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"value":"eyJ_unparsed_issued_jwt_secret')
    })

    try {
      const retryRun = await runCliAsync(
        [
          'report',
          '--status',
          'success',
          '--ingest-url',
          `${stalled5xxServer.baseUrl}/v1/reports`,
          '--ingest-token',
          'retry_ok_token',
        ],
        REPO_ROOT,
      )
      expect(retryRun.exitCode).toBe(0)
      expect(retryRun.stderr).toBe('')
      expect(stalled5xxServer.requests).toHaveLength(2)

      const rejectRun = await runCliAsync(
        [
          'report',
          '--status',
          'success',
          '--ingest-url',
          `${rejectServer.baseUrl}/v1/reports`,
          '--ingest-token',
          secretBearer,
        ],
        REPO_ROOT,
      )
      expect(rejectRun.exitCode).toBe(0)
      expect(rejectServer.requests).toHaveLength(1)
      expect(rejectRun.stderr).toContain('warning: metrics ingest failed')
      expect(rejectRun.stderr).toContain('ingest POST failed (HTTP 401)')
      expect(rejectRun.stderr).not.toContain('REMOTE_ERROR_DETAIL')
      expect(rejectRun.stderr).not.toContain(secretBearer)
      expect(rejectRun.stderr).not.toContain(transformedSecret)
      expect(rejectRun.stdout).not.toContain(secretBearer)

      const badOidcRun = await runCliAsync(
        ['report', '--status', 'success', '--ingest-url', `${stalled5xxServer.baseUrl}/v1/reports`],
        REPO_ROOT,
        {
          ACTIONS_ID_TOKEN_REQUEST_URL: `${malformedOidc.baseUrl}/oidc`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc_req_tok_bad_json',
        },
      )
      expect(badOidcRun.exitCode).toBe(0)
      expect(malformedOidc.requests).toHaveLength(1)
      expect(badOidcRun.stderr).toContain('OIDC token response is not valid JSON')
      expect(badOidcRun.stderr).not.toContain('eyJ_unparsed_issued_jwt_secret')
      expect(badOidcRun.stderr).not.toContain('oidc_req_tok_bad_json')
    } finally {
      await stalled5xxServer.close()
      await rejectServer.close()
      await malformedOidc.close()
    }
  })

  test('shares a single retry allowance across OIDC and ingest POST stages', async () => {
    let oidcCalls = 0
    const flakyOidc = await startMockServer((_req, res) => {
      oidcCalls += 1
      if (oidcCalls === 1) {
        res.writeHead(503)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ value: 'jwt_after_oidc_retry' }))
    })
    let postCalls = 0
    const flakyPost = await startMockServer((_req, res) => {
      postCalls += 1
      if (postCalls === 1) {
        res.writeHead(503)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    try {
      const outcome = await ingestReport({
        ingestUrl: `${flakyPost.baseUrl}/v1/reports`,
        reportSource: 'check',
        status: 'success',
        gates: [],
        env: {
          ACTIONS_ID_TOKEN_REQUEST_URL: `${flakyOidc.baseUrl}/oidc`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc_req_shared_retry',
        },
        timeoutMs: 5000,
        retryDelayMs: 10,
        writeStdout: () => {},
        writeStderr: () => {},
      })
      expect(outcome).toEqual({
        ok: false,
        skipped: false,
        reason: 'ingest POST failed (HTTP 503)',
      })
      // OIDC consumed the single retry (2 calls), so ingest POST must not retry (1 call).
      expect(flakyOidc.requests).toHaveLength(2)
      expect(flakyPost.requests).toHaveLength(1)
    } finally {
      await flakyOidc.close()
      await flakyPost.close()
    }
  })

  test('preserves step summary and PR comment on blank optional ingest flags and env vars', async () => {
    const ingestServer = await startMockServer((_req, res) => {
      res.writeHead(200)
      res.end()
    })
    const mockGitHub = await startMockGitHubCommentServer(501)
    try {
      const blankCases: readonly (readonly [
        string,
        readonly string[],
        Record<string, string>,
        RegExp,
      ])[] = [
        ['ws-url', ['--ingest-url', '   '], {}, /skipping metrics ingest \(blank --ingest-url\)/],
        ['empty-eq-url', ['--ingest-url='], {}, /skipping metrics ingest \(blank --ingest-url\)/],
        [
          'ws-audience',
          ['--ingest-url', `${ingestServer.baseUrl}/v1/reports`, '--ingest-audience', '   '],
          {},
          /skipping metrics ingest \(blank --ingest-audience\)/,
        ],
        [
          'ws-source',
          ['--ingest-url', `${ingestServer.baseUrl}/v1/reports`, '--report-source', '  '],
          {},
          /skipping metrics ingest \(blank --report-source\)/,
        ],
        [
          'ws-token',
          ['--ingest-url', `${ingestServer.baseUrl}/v1/reports`, '--ingest-token', '   '],
          {},
          /skipping metrics ingest \(blank --ingest-token\)/,
        ],
        ['ws-env-url', [], { STANDARDS_INGEST_URL: '   ' }, /^$/],
      ]

      for (const [label, extraArgs, extraEnv, expectedWarn] of blankCases) {
        const summaryFile = join(scratch, `blank-${label}-summary.md`)
        const run = await runCliAsync(
          [
            'report',
            '--status',
            'success',
            '--comment',
            '--repo',
            'example/widget',
            '--pr',
            '42',
            '--sha',
            HEAD_SHA,
            '--summary-file',
            summaryFile,
          ].concat(extraArgs),
          REPO_ROOT,
          {
            GITHUB_API_URL: mockGitHub.baseUrl,
            GITHUB_TOKEN: 'ghs_blank_test_token',
            ...extraEnv,
          },
        )
        expect(run.exitCode).toBe(0)
        expect(readFileSync(summaryFile, 'utf8')).toContain('### ✅ CI Passed')
        expect(run.stdout).toContain('created PR #42 comment')
        expect(run.stderr).toMatch(expectedWarn)
      }

      expect(ingestServer.requests).toHaveLength(0)

      // Core report flag syntax validation still fails closed.
      const missingValue = await runCliAsync(
        ['report', '--status', 'success', '--ingest-url'],
        REPO_ROOT,
      )
      expect(missingValue.exitCode).toBe(2)
      expect(missingValue.stderr).toContain('--ingest-url needs a value')
      const blankDir = await runCliAsync(
        ['report', '--status', 'success', '--dir', '   '],
        REPO_ROOT,
      )
      expect(blankDir.exitCode).toBe(2)
      expect(blankDir.stderr).toContain('--dir must not be blank')
    } finally {
      await ingestServer.close()
      await mockGitHub.close()
    }
  })

  test('redacts OIDC request token and issued JWT on failure and preserves step summary + PR comment', async () => {
    const oidcReqSecret = 'oidc_req_secret_xyz'
    const issuedJwt = 'jwt_secret_abc_123'
    const githubToken = 'ghs_comment_token_789'

    const oidcServer = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ value: issuedJwt }))
    })
    const failingIngest = await startMockServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: `rejected ${issuedJwt} and ${oidcReqSecret}` }))
    })
    const mockGitHub = await startMockGitHubCommentServer(500)

    try {
      const summaryFile = join(scratch, 'preserved-summary.md')
      const run = await runCliAsync(
        [
          'report',
          '--status',
          'success',
          '--comment',
          '--repo',
          'example/widget',
          '--pr',
          '42',
          '--sha',
          HEAD_SHA,
          '--summary-file',
          summaryFile,
        ],
        REPO_ROOT,
        {
          GITHUB_API_URL: mockGitHub.baseUrl,
          GITHUB_TOKEN: githubToken,
          STANDARDS_INGEST_URL: `${failingIngest.baseUrl}/v1/reports`,
          ACTIONS_ID_TOKEN_REQUEST_URL: `${oidcServer.baseUrl}/oidc?sig=secret_sig`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidcReqSecret,
        },
      )

      expect(run.exitCode).toBe(0)
      expect(readFileSync(summaryFile, 'utf8')).toContain('### ✅ CI Passed')
      expect(run.stdout).toContain('created PR #42 comment')
      expect(mockGitHub.requests.some((req) => req.method === 'POST')).toBe(true)

      // 500 is retried once (2 attempts total), then fails open without leaking tokens or remote body.
      expect(failingIngest.requests).toHaveLength(2)
      expect(run.stderr).toContain('warning: metrics ingest failed')
      expect(run.stderr).toContain('ingest POST failed (HTTP 500)')
      expect(run.stderr).not.toContain(issuedJwt)
      expect(run.stderr).not.toContain(oidcReqSecret)
      expect(run.stderr).not.toContain(githubToken)
    } finally {
      await oidcServer.close()
      await failingIngest.close()
      await mockGitHub.close()
    }
  })

  test('enforces one shared timeout deadline across OIDC, retry, and ingest POST', async () => {
    let oidcAttempts = 0
    const oidcServer = await startMockServer((_req, res) => {
      oidcAttempts += 1
      if (oidcAttempts === 1) {
        res.writeHead(503)
        res.end()
        return
      }
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ value: 'jwt_combined_deadline_secret' }))
      }, 25)
    })
    const hangingPost = await startMockServer((_req, _res) => {
      // Intentionally never respond so the shared deadline aborts the POST stage.
    })
    const originalFetch = globalThis.fetch
    const observedSignals: (AbortSignal | null | undefined)[] = []
    globalThis.fetch = ((
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      observedSignals.push(init?.signal)
      return originalFetch(input, init)
    }) as typeof fetch
    try {
      const stderrLines: string[] = []
      const stdoutLines: string[] = []
      const sampleGates: GateRecord[] = [
        {
          kind: 'gate',
          gate: 'oxlint',
          status: 'pass',
          exitCode: 0,
          durationMs: 50,
          timestamp: 1000,
          summary: 'never sent',
        },
      ]
      const payload = buildIngestPayload({
        reportSource: 'check',
        status: 'success',
        gates: sampleGates,
      })
      expect(payload.createdAt).toBe(1000)
      expect('marker' in (payload as unknown as Record<string, unknown>)).toBe(false)

      const outcome = await ingestReport({
        ingestUrl: `${hangingPost.baseUrl}/v1/reports`,
        reportSource: 'check',
        status: 'success',
        gates: sampleGates,
        env: {
          ACTIONS_ID_TOKEN_REQUEST_URL: `${oidcServer.baseUrl}/oidc`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'timeout_oidc_secret_999',
        },
        timeoutMs: 250,
        retryDelayMs: 20,
        writeStdout: (text) => stdoutLines.push(text),
        writeStderr: (text) => stderrLines.push(text),
      })

      expect(outcome.ok).toBe(false)
      expect(oidcServer.requests).toHaveLength(2)
      expect(hangingPost.requests).toHaveLength(1)
      expect(observedSignals).toHaveLength(3)
      expect(observedSignals[0]).toBeInstanceOf(AbortSignal)
      expect(observedSignals[1]).toBe(observedSignals[0])
      expect(observedSignals[2]).toBe(observedSignals[0])
      expect(observedSignals[0]?.aborted).toBe(true)
      expect(stdoutLines).toEqual([])
      expect(stderrLines).toHaveLength(1)
      expect(stderrLines[0]).toContain('ingest POST timed out after 250ms')
      expect(stderrLines[0]).not.toContain('timeout_oidc_secret_999')
      expect(stderrLines[0]).not.toContain('jwt_combined_deadline_secret')
    } finally {
      globalThis.fetch = originalFetch
      await oidcServer.close()
      await hangingPost.close()
    }
  })

  test('reusable check.yml forwards caller vars for ingest URL, audience, and report source without adding permissions', () => {
    const workflow = parseYaml(
      readFileSync(join(REPO_ROOT, '.github/workflows/check.yml'), 'utf8'),
    ) as {
      jobs: {
        check: {
          permissions?: unknown
          steps: readonly {
            name?: string
            if?: string
            'continue-on-error'?: boolean
            'timeout-minutes'?: number
            run?: string
            env?: Record<string, string>
          }[]
        }
      }
    }
    expect(workflow.jobs.check.permissions).toBeUndefined()
    for (const stepName of [
      'Code quality',
      'Fallback code quality summary',
      'Upload code quality report',
      'Report',
    ]) {
      const step = workflow.jobs.check.steps.find((item) => item.name === stepName)
      expect(step?.['continue-on-error'], `${stepName} continue-on-error`).toBe(true)
      expect(typeof step?.['timeout-minutes'], `${stepName} timeout-minutes`).toBe('number')
    }
    const fallbackStep = workflow.jobs.check.steps.find(
      (step) => step.name === 'Fallback code quality summary',
    )
    expect(fallbackStep?.if).toBe(
      "always() && inputs.codequality && steps.codequality.outcome != 'skipped'",
    )
    const uploadStep = workflow.jobs.check.steps.find(
      (step) => step.name === 'Upload code quality report',
    )
    expect(uploadStep?.if).toBe(
      "always() && inputs.codequality && steps.codequality.outcome == 'success'",
    )
    const reportStep = workflow.jobs.check.steps.find((step) => step.name === 'Report')
    expect((reportStep?.['timeout-minutes'] ?? 0) * 60).toBeGreaterThan(240)
    expect(reportStep?.run).toContain('if ! timeout 240 "$standards_bin" "${args[@]}"; then')
    expect(reportStep?.run).toContain('if ! timeout 240 node dist/cli.js "${args[@]}"; then')
    expect(reportStep?.env?.STANDARDS_INGEST_URL).toBe(
      '${{ inputs.ingest-url || vars.STANDARDS_INGEST_URL }}',
    )
    expect(reportStep?.env?.STANDARDS_INGEST_AUDIENCE).toBe(
      '${{ inputs.ingest-audience || vars.STANDARDS_INGEST_AUDIENCE }}',
    )
    expect(reportStep?.env?.STANDARDS_REPORT_SOURCE).toBe(
      '${{ inputs.report-source || vars.STANDARDS_REPORT_SOURCE }}',
    )
  })

  test('validates metrics.warnings and strips free-text record.warnings from ingest payloads', () => {
    expect(validateGateMetrics({ warnings: 0 }, { rejectUnknownKeys: true })).toEqual({
      ok: true,
      value: { warnings: 0 },
    })
    expect(validateGateMetrics({ warnings: 4 }, { rejectUnknownKeys: true })).toEqual({
      ok: true,
      value: { warnings: 4 },
    })
    for (const bad of [null, -1, 1.5, Number.NaN, '2']) {
      expect(validateGateMetrics({ warnings: bad }).ok).toBe(false)
    }

    const payload = buildIngestPayload({
      reportSource: 'workflow-rollup',
      status: 'success',
      gates: [
        {
          kind: 'gate',
          gate: 'build',
          status: 'pass',
          exitCode: 0,
          durationMs: 1200,
          timestamp: 1000,
          summary: 'built',
          warnings: 'SECRET_WARNING_BODY_MUST_STAY_LOCAL',
          metrics: { warnings: 3 },
        },
      ],
    })
    expect(payload.gates[0]?.metrics).toEqual({ warnings: 3 })
    expect(JSON.stringify(payload)).not.toContain('SECRET_WARNING_BODY_MUST_STAY_LOCAL')
  })
})
