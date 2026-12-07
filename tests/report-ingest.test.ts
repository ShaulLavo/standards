import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readReportDir, type GateRecord } from '../src/report.ts'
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

  test('populates overall, area, language, and module complexity snapshots in codequality', async () => {
    const reportDir = join(scratch, 'cq-metrics-report')
    const projectDir = join(scratch, 'cq-metrics-src')
    mkdirSync(join(projectDir, 'src'), { recursive: true })
    mkdirSync(join(projectDir, 'tests'), { recursive: true })
    writeFileSync(
      join(projectDir, 'src/math.ts'),
      'export function clamp(x: number): number {\n  if (x < 0) return 0\n  if (x > 10) return 10\n  return x\n}\n',
    )
    writeFileSync(
      join(projectDir, 'tests/math.test.ts'),
      'export function runTest(): number {\n  return 1\n}\n',
    )

    const cq = await runCliAsync(['codequality', '--root', projectDir], REPO_ROOT, {
      STANDARDS_REPORT_DIR: reportDir,
      GITHUB_JOB: 'check',
      GITHUB_RUN_ATTEMPT: '1',
    })
    expect(cq.exitCode).toBe(0)

    const loaded = readReportDir(reportDir)
    expect(loaded.invalid).toEqual([])
    expect(loaded.gates).toHaveLength(1)
    const gate = loaded.gates[0]
    expect(gate?.producerJob).toBe('check')
    expect(gate?.producerAttempt).toBe(1)
    expect(gate?.metrics?.inputs).toBe(2)
    expect(gate?.metrics?.unit).toBe('files')

    const snapshots = gate?.metrics?.complexity ?? []
    expect(snapshots).toContainEqual({
      scopeKind: 'overall',
      scopeName: 'all',
      files: 2,
      functions: 2,
      cognitiveMax: expect.any(Number),
      cognitiveP95: expect.any(Number),
      cyclomaticMax: expect.any(Number),
      cyclomaticP95: expect.any(Number),
    })
    expect(snapshots.some((s) => s.scopeKind === 'area' && s.scopeName === 'production')).toBe(true)
    expect(snapshots.some((s) => s.scopeKind === 'area' && s.scopeName === 'tests')).toBe(true)
    expect(snapshots.some((s) => s.scopeKind === 'language' && s.scopeName === 'TypeScript')).toBe(
      true,
    )
    expect(snapshots.some((s) => s.scopeKind === 'module' && s.scopeName === 'src')).toBe(true)
    expect(snapshots.some((s) => s.scopeKind === 'module' && s.scopeName === 'tests')).toBe(true)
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
        marker: 'pr-marker',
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
      const firstGate = payload.gates[0] as unknown as Record<string, unknown>
      expect('summary' in firstGate).toBe(false)
      expect('excerpt' in firstGate).toBe(false)
      expect('details' in firstGate).toBe(false)
    } finally {
      await oidcServer.close()
      await ingestServer.close()
    }
  })

  test('supports custom --ingest-audience and defaults reportSource to GITHUB_JOB or default', async () => {
    const oidcServer = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ value: 'jwt_custom_aud' }))
    })
    const ingestServer = await startMockServer((_req, res) => {
      res.writeHead(204)
      res.end()
    })
    try {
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
      const oidcUrl = new URL(oidcServer.requests[0]?.url ?? '/', oidcServer.baseUrl)
      expect(oidcUrl.searchParams.get('audience')).toBe('https://custom.audience.example')
      const body = ingestServer.requests[0]?.body as IngestReportPayload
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
      const defaultBody = ingestServer.requests[1]?.body as IngestReportPayload
      expect(defaultBody.reportSource).toBe('default')
    } finally {
      await oidcServer.close()
      await ingestServer.close()
    }
  })

  test('skips cleanly when OIDC env vars are absent or ingest URL scheme is rejected', async () => {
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

      expect(ingestServer.requests).toHaveLength(0)
    } finally {
      await ingestServer.close()
    }
  })

  test('retries once on 5xx and succeeds on attempt 2, and does not retry on 4xx while redacting tokens', async () => {
    let server5xxCalls = 0
    const retryServer = await startMockServer((_req, res) => {
      server5xxCalls += 1
      if (server5xxCalls === 1) {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: 'temporarily unavailable' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })

    const secretBearer = 'tok_super_secret_401_value'
    const rejectServer = await startMockServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ message: `invalid token ${secretBearer}` }))
    })

    try {
      const retryRun = await runCliAsync(
        [
          'report',
          '--status',
          'success',
          '--ingest-url',
          `${retryServer.baseUrl}/v1/reports`,
          '--ingest-token',
          'retry_ok_token',
        ],
        REPO_ROOT,
      )
      expect(retryRun.exitCode).toBe(0)
      expect(retryRun.stderr).toBe('')
      expect(retryServer.requests).toHaveLength(2)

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
      expect(rejectRun.stderr).toContain('HTTP 401')
      expect(rejectRun.stderr).toContain('[REDACTED]')
      expect(rejectRun.stderr).not.toContain(secretBearer)
      expect(rejectRun.stdout).not.toContain(secretBearer)
    } finally {
      await retryServer.close()
      await rejectServer.close()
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
    const mockGitHub = await startMockServer((req, res) => {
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
            id: 500,
            html_url: 'https://github.com/example/widget/pull/42#issuecomment-500',
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })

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

      // 500 is retried once (2 attempts total), then fails open with redacted warning.
      expect(failingIngest.requests).toHaveLength(2)
      expect(run.stderr).toContain('warning: metrics ingest failed')
      expect(run.stderr).toContain('HTTP 500')
      expect(run.stderr).not.toContain(issuedJwt)
      expect(run.stderr).not.toContain(oidcReqSecret)
      expect(run.stderr).not.toContain(githubToken)
    } finally {
      await oidcServer.close()
      await failingIngest.close()
      await mockGitHub.close()
    }
  })

  test('fails open cleanly on timeout without retrying past the deadline', async () => {
    const hangingServer = await startMockServer((_req, _res) => {
      // Intentionally never respond to trigger AbortSignal.timeout.
    })
    try {
      const stderrLines: string[] = []
      const stdoutLines: string[] = []
      const secretToken = 'timeout_secret_token_999'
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
        marker: 'check',
        status: 'success',
        gates: sampleGates,
      })
      expect(payload.createdAt).toBe(1000)

      const outcome = await ingestReport({
        ingestUrl: `${hangingServer.baseUrl}/v1/reports`,
        token: secretToken,
        reportSource: 'check',
        marker: 'check',
        status: 'success',
        gates: sampleGates,
        timeoutMs: 150,
        retryDelayMs: 25,
        writeStdout: (text) => stdoutLines.push(text),
        writeStderr: (text) => stderrLines.push(text),
      })

      expect(outcome.ok).toBe(false)
      expect(hangingServer.requests).toHaveLength(1)
      expect(stdoutLines).toEqual([])
      expect(stderrLines).toHaveLength(1)
      expect(stderrLines[0]).toContain('timed out after 150ms')
      expect(stderrLines[0]).not.toContain(secretToken)
    } finally {
      await hangingServer.close()
    }
  })
})
