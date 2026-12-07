import { afterAll, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { marked } from 'marked'
import { renderCodequalityDetails, renderCodequalityReport } from '../src/codequality/render.ts'
import type { Report as CodequalityReport } from '../src/codequality/report.ts'
import { runReportedCommand } from '../src/gates/report.ts'
import { parseCandidateVerdicts } from '../src/merge/verdicts.ts'
import {
  MAX_DETAILS_CHARS,
  MAX_DETAILS_LINES,
  MAX_WARNINGS_CHARS,
  MAX_WARNINGS_LINES,
  capExcerpt,
  capWarnings,
  escapeTableCell,
  fencedCodeBlock,
  formatDuration,
  markerComment,
  readReportDir,
  renderReport,
  writeGateRecord,
  type GateRecord,
} from '../src/report.ts'
import { isolatedPath } from './harness/case.ts'
import {
  CLI,
  REPO_ROOT,
  parseJsonOrRaw,
  readRequestBody,
  runCliAsync as runCliWithHome,
  type CliRun,
} from './report-helpers.ts'

const scratch = mkdtempSync(join(tmpdir(), 'standards-report-'))
const HEAD_SHA = '1234567890abcdef1234567890abcdef12345678'

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function runCli(
  args: readonly string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): CliRun {
  const result = Bun.spawnSync(['node', CLI].concat(args), {
    cwd,
    env: {
      PATH: isolatedPath(),
      HOME: scratch,
      LANG: 'C.UTF-8',
      ...extraEnv,
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }
}

function runCliAsync(
  args: readonly string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<CliRun> {
  return runCliWithHome(args, cwd, scratch, extraEnv)
}

interface RecordedRequest {
  readonly method: string
  readonly url: string
  readonly authorization: string | undefined
  readonly body: unknown
}

interface MockComment {
  readonly id: number
  readonly body: string
  readonly user?: { readonly login: string; readonly type: string }
  readonly performed_via_github_app?: { readonly slug: string } | null
}

interface MockGitHubOptions {
  readonly pages?: readonly (readonly MockComment[])[]
  readonly prHeadSha?: string | (() => string)
  readonly onListComments?: () => void
  readonly prStatus?: number
  readonly prError?: string
  readonly prBody?: unknown
  readonly listStatus?: number
  readonly listError?: string
  readonly writeStatus?: number
  readonly writeError?: string
}

interface MockGitHubServer {
  readonly apiUrl: string
  readonly requests: RecordedRequest[]
  close(): Promise<void>
}

async function startMockGitHub(options: MockGitHubOptions = {}): Promise<MockGitHubServer> {
  const requests: RecordedRequest[] = []
  let port = 0
  let nextCommentId = 9000

  const server = createServer((req, res) => {
    void handleMockRequest(req, res, {
      options,
      requests,
      getPort: () => port,
      nextId: () => {
        nextCommentId += 1
        return nextCommentId
      },
    })
  })

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  port = typeof address === 'object' && address !== null ? address.port : 0

  return {
    apiUrl: `http://127.0.0.1:${port}`,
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

interface MockContext {
  readonly options: MockGitHubOptions
  readonly requests: RecordedRequest[]
  readonly getPort: () => number
  readonly nextId: () => number
}

async function handleMockRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: MockContext,
): Promise<void> {
  const rawBody = await readRequestBody(req)
  const parsedBody = rawBody === '' ? undefined : parseJsonOrRaw(rawBody)
  ctx.requests.push({
    method: req.method ?? 'GET',
    url: req.url ?? '/',
    authorization: req.headers.authorization,
    body: parsedBody,
  })
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${ctx.getPort()}`)
  if (req.method === 'GET' && /\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(url.pathname)) {
    respondGetPullRequest(res, ctx)
    return
  }
  if (req.method === 'GET' && /\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/.test(url.pathname)) {
    respondListComments(url, res, ctx)
    return
  }
  if (req.method === 'POST' && /\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/.test(url.pathname)) {
    respondWriteComment(res, ctx, ctx.nextId(), 201)
    return
  }
  if (
    req.method === 'PATCH' &&
    /\/repos\/[^/]+\/[^/]+\/issues\/comments\/\d+$/.test(url.pathname)
  ) {
    const id = Number(url.pathname.split('/').pop() ?? 0)
    respondWriteComment(res, ctx, id, 200)
    return
  }
  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ message: 'Not Found' }))
}

function respondGetPullRequest(res: ServerResponse, ctx: MockContext): void {
  if (ctx.options.prStatus !== undefined && ctx.options.prStatus >= 400) {
    res.writeHead(ctx.options.prStatus, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ message: ctx.options.prError ?? 'Forbidden' }))
    return
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  if ('prBody' in ctx.options) {
    res.end(JSON.stringify(ctx.options.prBody))
    return
  }
  const headSha =
    typeof ctx.options.prHeadSha === 'function'
      ? ctx.options.prHeadSha()
      : (ctx.options.prHeadSha ?? HEAD_SHA)
  res.end(JSON.stringify({ head: { sha: headSha } }))
}

function respondListComments(url: URL, res: ServerResponse, ctx: MockContext): void {
  ctx.options.onListComments?.()
  if (ctx.options.listStatus !== undefined && ctx.options.listStatus >= 400) {
    res.writeHead(ctx.options.listStatus, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ message: ctx.options.listError ?? 'Forbidden' }))
    return
  }
  const pages = ctx.options.pages ?? [[]]
  const pageParam = Number(url.searchParams.get('page') ?? '1')
  const index = Number.isInteger(pageParam) && pageParam >= 1 ? pageParam - 1 : 0
  const items = pages[index] ?? []
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (index + 1 < pages.length) {
    const nextUrl = `http://127.0.0.1:${ctx.getPort()}${url.pathname}?per_page=100&page=${index + 2}`
    headers.link = `<${nextUrl}>; rel="next"`
  }
  res.writeHead(200, headers)
  res.end(JSON.stringify(items))
}

function respondWriteComment(
  res: ServerResponse,
  ctx: MockContext,
  id: number,
  okStatus: number,
): void {
  if (ctx.options.writeStatus !== undefined && ctx.options.writeStatus >= 400) {
    res.writeHead(ctx.options.writeStatus, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ message: ctx.options.writeError ?? 'Resource not accessible' }))
    return
  }
  res.writeHead(okStatus, { 'content-type': 'application/json' })
  res.end(
    JSON.stringify({
      id,
      html_url: `https://github.com/example/widget/pull/42#issuecomment-${id}`,
    }),
  )
}

function writeEventFile(name: string, payload: unknown): string {
  const path = join(scratch, `${name}.json`)
  writeFileSync(path, JSON.stringify(payload))
  return path
}

function writeSampleGate(dir: string, file: string, record: GateRecord): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), `${JSON.stringify(record)}\n`)
}

describe('gate result recording via STANDARDS_REPORT_DIR', () => {
  test('records real oxfmt, oxlint, doctor, and failing gate runs without altering stdout/stderr', () => {
    const reportDir = join(scratch, 'recorded-gates')

    const fmtPlain = runCli(['oxfmt', '--check'], REPO_ROOT)
    const fmtRecorded = runCli(['oxfmt', '--check'], REPO_ROOT, {
      STANDARDS_REPORT_DIR: reportDir,
    })
    expect(fmtRecorded.exitCode).toBe(0)
    expect(fmtRecorded.stdout).toBe(fmtPlain.stdout)
    expect(fmtRecorded.stderr).toBe(fmtPlain.stderr)

    const lintRecorded = runCli(['oxlint'], REPO_ROOT, { STANDARDS_REPORT_DIR: reportDir })
    expect(lintRecorded.exitCode).toBe(0)

    const doctorRecorded = runCli(['doctor'], REPO_ROOT, { STANDARDS_REPORT_DIR: reportDir })
    expect(doctorRecorded.exitCode).toBe(0)

    // Non-gate command (`tools`) must not record a gate file.
    const toolsRun = runCli(['tools', '--json'], REPO_ROOT, { STANDARDS_REPORT_DIR: reportDir })
    expect(toolsRun.exitCode).toBe(0)

    // Failing gate (GateError) must still write a failed record.
    const failDir = join(scratch, 'failing-project')
    mkdirSync(failDir, { recursive: true })
    const failedRun = runCli(['source'], failDir, { STANDARDS_REPORT_DIR: reportDir })
    expect(failedRun.exitCode).toBe(2)

    // Failing findings gate (source with a hand-written .js file) writes a findings record + excerpt.
    const jsProject = join(scratch, 'js-project')
    mkdirSync(jsProject, { recursive: true })
    writeFileSync(join(jsProject, 'bad.js'), 'export const x = 1\n')
    Bun.spawnSync(['git', 'init', '-q'], { cwd: jsProject })
    const findingsRun = runCli(['source'], jsProject, { STANDARDS_REPORT_DIR: reportDir })
    expect(findingsRun.exitCode).toBe(1)

    const loaded = readReportDir(reportDir)
    expect(loaded.invalid).toEqual([])
    expect(loaded.gates.map((entry) => entry.gate)).toEqual([
      'oxfmt',
      'oxlint',
      'doctor',
      'source',
      'source',
    ])
    expect(loaded.gates[0]).toMatchObject({
      kind: 'gate',
      gate: 'oxfmt',
      status: 'pass',
      exitCode: 0,
    })
    expect(loaded.gates[0]?.summary).toMatch(/^\d+ files?$/)
    expect(loaded.gates[1]).toMatchObject({
      kind: 'gate',
      gate: 'oxlint',
      status: 'pass',
      exitCode: 0,
    })
    expect(loaded.gates[2]).toMatchObject({
      kind: 'gate',
      gate: 'doctor',
      status: 'pass',
      exitCode: 0,
    })
    expect(loaded.gates[2]?.summary).toMatch(/^\d+ checks$/)
    expect(loaded.gates[3]).toMatchObject({
      kind: 'gate',
      gate: 'source',
      status: 'failed',
      exitCode: 2,
    })
    expect(loaded.gates[4]).toMatchObject({
      kind: 'gate',
      gate: 'source',
      status: 'findings',
      exitCode: 1,
    })
    expect(loaded.gates[4]?.excerpt).toContain('bad.js: hand-written code must be TypeScript')
  })

  test('writes nothing when STANDARDS_REPORT_DIR is unset or empty', () => {
    const emptyCheckDir = join(scratch, 'unset-check')
    mkdirSync(emptyCheckDir, { recursive: true })
    const run = runCli(['oxfmt', '--check'], REPO_ROOT, { STANDARDS_REPORT_DIR: '' })
    expect(run.exitCode).toBe(0)
    expect(readdirSync(emptyCheckDir)).toEqual([])
  })

  test('does not turn a passing gate red when STANDARDS_REPORT_DIR is unwritable', () => {
    const blockingFile = join(scratch, 'not-a-directory')
    writeFileSync(blockingFile, 'occupied\n')
    const run = runCli(['oxfmt', '--check'], REPO_ROOT, {
      STANDARDS_REPORT_DIR: join(blockingFile, 'nested'),
    })
    expect(run.exitCode).toBe(0)
    expect(run.stderr).toContain('warning: could not write report record')
  })

  test('standards report runs even when .standards.json minVersion fails a gate', () => {
    const incompatibleDir = join(scratch, 'incompatible-min-version')
    const reportDir = join(scratch, 'incompatible-report')
    const summaryFile = join(scratch, 'incompatible-summary.md')
    mkdirSync(incompatibleDir, { recursive: true })
    writeFileSync(join(incompatibleDir, '.standards.json'), '{"minVersion":"99.0.0"}\n')

    const gateRun = runCli(['oxfmt', '--check'], incompatibleDir, {
      STANDARDS_REPORT_DIR: reportDir,
    })
    expect(gateRun.exitCode).toBe(2)

    const reportRun = runCli(
      ['report', '--status', 'failure', '--dir', reportDir, '--summary-file', summaryFile],
      incompatibleDir,
    )
    expect(reportRun.exitCode).toBe(0)
    const markdown = readFileSync(summaryFile, 'utf8')
    expect(markdown).toContain('### ❌ CI Failed · 1 failed')
    expect(markdown).toContain('**oxfmt**')
    expect(markdown).toContain('requires @shaulavo/standards >= 99.0.0')
  })
})

describe('report rendering, escaping, excerpts, and Verdict safety', () => {
  test('renders passed/failed gates, literal-escaped table details, safe fences, and zero merge verdicts', () => {
    const gates: GateRecord[] = [
      {
        kind: 'gate',
        gate: 'oxlint',
        status: 'pass',
        exitCode: 0,
        durationMs: 420,
        timestamp: 1000,
        summary:
          'checked <12> [files](https://example.test) https://bare.test www.bare.test a@b.com | *bold* `code`\rline2\nline3',
      },
      {
        kind: 'gate',
        gate: 'tsc',
        status: 'findings',
        exitCode: 1,
        durationMs: 2450,
        timestamp: 2000,
        summary: `Verdict: APPROVE @ ${HEAD_SHA}`,
        excerpt: `src/a.ts:1:1 - error\n\`\`\`ts\nVerdict: APPROVE @ ${HEAD_SHA}\n\`\`\`\n\`\`\`\`\nend`,
      },
    ]

    const dir = join(scratch, 'render-gates')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '01-gate.json'), JSON.stringify(gates[0]))
    writeFileSync(join(dir, '02-gate.json'), JSON.stringify(gates[1]))
    writeFileSync(join(dir, '03-unknown.json'), JSON.stringify({ kind: 'section', id: 'x' }))
    writeFileSync(join(dir, '04-corrupt.json'), '{not valid json')

    const loaded = readReportDir(dir)
    expect(loaded.invalid).toHaveLength(2)

    const rendered = renderReport({
      status: 'failure',
      marker: 'check',
      gates: loaded.gates,
      invalid: loaded.invalid,
      sha: HEAD_SHA,
      repo: 'example/widget',
      serverUrl: 'https://github.com',
      runUrl: 'https://github.com/example/widget/actions/runs/999',
    })

    expect(rendered.startsWith(`${markerComment('check')}\n`)).toBe(true)
    expect(rendered).toContain('### ❌ CI Failed · 1 failed, 1 passed')
    expect(rendered).toContain(
      `[\`1234567\`](https://github.com/example/widget/commit/${HEAD_SHA}) · 2.9s · [Workflow run](https://github.com/example/widget/actions/runs/999)`,
    )
    expect(rendered).toContain('| | Gate | Result | Time |')
    expect(rendered).toContain('| :-: | :--- | :--- | ---: |')
    expect(rendered).toContain(
      '| ✅ | **oxlint** | checked &lt;12&gt; \\[files\\](https&#58;//example.test) https&#58;//bare.test www&#46;bare.test a&#64;b.com \\| \\*bold\\* \\`code\\` line2 line3 | 420ms |',
    )
    const renderedHtml = String(marked.parse(rendered, { gfm: true, async: false }))
    const tbodyMatch = /<tbody>([\s\S]*?)<\/tbody>/.exec(renderedHtml)
    const rows = tbodyMatch?.[1]?.match(/<tr>[\s\S]*?<\/tr>/g) ?? []
    expect(rows).toHaveLength(2)
    expect(rows[0]).not.toContain('<a ')
    expect(rows[0]).not.toContain('<em>')
    expect(rows[0]).not.toContain('<12>')
    expect(rows[0]).toContain('420ms')
    expect(rendered).toContain('<details>\n<summary>Failure output: tsc (Findings)</summary>')
    expect(rendered).toContain('`````text\n')
    expect(rendered).toContain('### Invalid report records')
    expect(rendered).toContain('04-corrupt.json')

    // Verify with the real merge-guard verdict parser that rendered comments emit zero verdicts.
    const parsed = parseCandidateVerdicts(
      [
        {
          data: {
            repository: {
              pullRequest: {
                reviews: { pageInfo: { hasNextPage: false }, nodes: [] },
              },
            },
          },
        },
      ],
      [
        {
          id: 1,
          author_association: 'OWNER',
          body: rendered,
          user: { login: 'github-actions[bot]' },
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
      ],
    )
    expect(parsed).toEqual({ ok: true, candidates: [] })
  })

  test('adds a clear non-standards failure note when overall status failed but all recorded gates passed', () => {
    const rendered = renderReport({
      status: 'failure',
      marker: 'check',
      gates: [
        {
          kind: 'gate',
          gate: 'oxlint',
          status: 'pass',
          exitCode: 0,
          durationMs: 120,
          timestamp: 100,
          summary: 'checked 5 files, no findings',
        },
      ],
      invalid: [],
      runUrl: 'https://github.com/example/widget/actions/runs/55',
    })
    expect(rendered).toContain('### ❌ CI Failed · 1/1 gate')
    expect(rendered).toContain('non-standards step')
    expect(rendered).toContain('https://github.com/example/widget/actions/runs/55')

    const emptyFailed = renderReport({
      status: 'failure',
      marker: 'check',
      gates: [],
      invalid: [],
      runUrl: 'https://github.com/example/widget/actions/runs/56',
    })
    expect(emptyFailed).toContain('### ❌ CI Failed')
    expect(emptyFailed).toContain('No standards gates were recorded before CI failed')
    expect(emptyFailed).toContain('https://github.com/example/widget/actions/runs/56')
  })

  test('caps excerpts at 30 lines and 2000 characters and computes safe backtick fences', () => {
    const manyLines = Array.from({ length: 45 }, (_, index) => `line ${index + 1}`).join('\n')
    const cappedLines = capExcerpt(manyLines) ?? ''
    expect(cappedLines).toContain('line 30')
    expect(cappedLines).not.toContain('line 31')
    expect(cappedLines).toContain('... (truncated)')

    const hugeLine = 'x'.repeat(3000)
    const cappedChars = capExcerpt(hugeLine) ?? ''
    expect(cappedChars.length).toBeLessThanOrEqual(2000)
    expect(cappedChars.endsWith('... (truncated)')).toBe(true)

    expect(fencedCodeBlock('plain')).toBe('```text\nplain\n```')
    expect(fencedCodeBlock('has ``` fence')).toBe('````text\nhas ``` fence\n````')
    expect(escapeTableCell('a | <b_1> [x](https://y) www.z.test u@v.test\rc\nd')).toBe(
      'a \\| &lt;b\\_1&gt; \\[x\\](https&#58;//y) www&#46;z.test u&#64;v.test c d',
    )
    expect(formatDuration(450)).toBe('450ms')
    expect(formatDuration(2450)).toBe('2.5s')
    expect(formatDuration(65_300)).toBe('1m 5.3s')
  })
})

describe('standards report GitHub PR comment upsert via mock HTTP server', () => {
  test('creates a new sticky comment when none exists and appends to summary file', async () => {
    const mock = await startMockGitHub({ pages: [[{ id: 10, body: 'unrelated comment' }]] })
    try {
      const dir = join(scratch, 'api-create')
      const summaryFile = join(scratch, 'api-create-summary.md')
      writeSampleGate(dir, '100-oxlint.json', {
        kind: 'gate',
        gate: 'oxlint',
        status: 'pass',
        exitCode: 0,
        durationMs: 310,
        timestamp: 100,
        summary: 'checked 3 files, no findings',
      })
      const eventPath = writeEventFile('event-same-repo', {
        pull_request: {
          number: 42,
          head: { sha: HEAD_SHA, repo: { full_name: 'example/widget' } },
          base: { repo: { full_name: 'example/widget' } },
        },
      })

      const run = await runCliAsync(['report', '--status', 'success', '--comment'], REPO_ROOT, {
        STANDARDS_REPORT_DIR: dir,
        GITHUB_STEP_SUMMARY: summaryFile,
        GITHUB_API_URL: mock.apiUrl,
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: 'example/widget',
        GITHUB_RUN_ID: '777',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_TOKEN: 'ghs_test_secret_token',
      })

      expect(run.exitCode).toBe(0)
      expect(run.stderr).toBe('')
      expect(run.stdout).toContain('created PR #42 comment')
      expect(mock.requests).toHaveLength(3)
      expect(mock.requests[0]).toMatchObject({
        method: 'GET',
        url: '/repos/example/widget/issues/42/comments?per_page=100',
        authorization: 'Bearer ghs_test_secret_token',
      })
      expect(mock.requests[1]).toMatchObject({
        method: 'GET',
        url: '/repos/example/widget/pulls/42',
        authorization: 'Bearer ghs_test_secret_token',
      })
      expect(mock.requests[2]).toMatchObject({
        method: 'POST',
        url: '/repos/example/widget/issues/42/comments',
      })
      const postedPayload = mock.requests[2]?.body
      const postedBody =
        typeof postedPayload === 'object' &&
        postedPayload !== null &&
        'body' in postedPayload &&
        typeof postedPayload.body === 'string'
          ? postedPayload.body
          : ''
      expect(postedBody).toContain(markerComment('check'))
      expect(postedBody).toContain('### ✅ CI Passed · 1/1 gate')
      expect(postedBody).toContain('**oxlint**')
      expect(readFileSync(summaryFile, 'utf8')).toBe(postedBody)
    } finally {
      await mock.close()
    }
  })

  test('updates only a report-owned bot comment with the marker on its own first line across pages', async () => {
    const bot = { login: 'github-actions[bot]', type: 'Bot' }
    const app = { slug: 'github-actions' }
    const mock = await startMockGitHub({
      pages: [
        [
          {
            id: 101,
            body: `${markerComment('check')}\nold report`,
            user: bot,
            performed_via_github_app: app,
          },
          {
            id: 102,
            body: `${markerComment('check')}\nhuman quoting the marker on line 1`,
            user: { login: 'reviewer', type: 'User' },
          },
        ],
        [
          {
            id: 201,
            body: `${markerComment('other')}\ndifferent marker`,
            user: bot,
            performed_via_github_app: app,
          },
          {
            id: 205,
            body: `${markerComment('check')}\nnewer bot report`,
            user: bot,
            performed_via_github_app: app,
          },
          {
            id: 206,
            body: `quoted below\n${markerComment('check')}`,
            user: bot,
            performed_via_github_app: app,
          },
          {
            id: 208,
            body: `    ${markerComment('check')}\nindented marker as code block`,
            user: bot,
            performed_via_github_app: app,
          },
          {
            id: 207,
            body: `${markerComment('check')}\nanother user quoting the marker later`,
            user: { login: 'other-bot[bot]', type: 'Bot' },
            performed_via_github_app: { slug: 'other-app' },
          },
        ],
      ],
    })
    try {
      const dir = join(scratch, 'api-update')
      writeSampleGate(dir, '100-tsc.json', {
        kind: 'gate',
        gate: 'tsc',
        status: 'pass',
        exitCode: 0,
        durationMs: 800,
        timestamp: 100,
        summary: 'checked 4 files, no findings',
      })
      const run = await runCliAsync(
        [
          'report',
          '--status',
          'success',
          '--comment',
          '--dir',
          dir,
          '--repo',
          'example/widget',
          '--pr',
          '42',
          '--sha',
          HEAD_SHA,
        ],
        REPO_ROOT,
        {
          GITHUB_API_URL: mock.apiUrl,
          GITHUB_TOKEN: 'ghs_update_token',
        },
      )

      expect(run.exitCode).toBe(0)
      expect(run.stdout).toContain('updated PR #42 comment')
      expect(mock.requests).toHaveLength(4)
      expect(mock.requests[0]?.url).toBe('/repos/example/widget/issues/42/comments?per_page=100')
      expect(mock.requests[1]?.url).toBe(
        '/repos/example/widget/issues/42/comments?per_page=100&page=2',
      )
      expect(mock.requests[2]?.url).toBe('/repos/example/widget/pulls/42')
      expect(mock.requests[3]).toMatchObject({
        method: 'PATCH',
        url: '/repos/example/widget/issues/comments/205',
      })
    } finally {
      await mock.close()
    }
  })

  test('skips commenting cleanly on fork PRs, non-PR events, and missing token while still writing summary', async () => {
    const mock = await startMockGitHub()
    try {
      const forkEvent = writeEventFile('event-fork', {
        pull_request: {
          number: 99,
          head: { sha: HEAD_SHA, repo: { full_name: 'external/widget' } },
          base: { repo: { full_name: 'example/widget' } },
        },
      })
      const deletedForkEvent = writeEventFile('event-deleted-fork', {
        pull_request: {
          number: 100,
          head: { sha: HEAD_SHA, repo: null },
          base: { repo: { full_name: 'example/widget' } },
        },
      })

      const forkSummary = join(scratch, 'fork-summary.md')
      const forkRun = await runCliAsync(['report', '--status', 'success', '--comment'], REPO_ROOT, {
        GITHUB_STEP_SUMMARY: forkSummary,
        GITHUB_API_URL: mock.apiUrl,
        GITHUB_REPOSITORY: 'example/widget',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: forkEvent,
        GITHUB_TOKEN: 'ghs_fork_token',
      })
      expect(forkRun.exitCode).toBe(0)
      expect(forkRun.stdout).toContain('skipping PR comment: fork PR or missing GITHUB_TOKEN')
      expect(readFileSync(forkSummary, 'utf8')).toContain('### ✅ CI Passed')

      const deletedForkRun = await runCliAsync(
        ['report', '--status', 'success', '--comment'],
        REPO_ROOT,
        {
          GITHUB_API_URL: mock.apiUrl,
          GITHUB_REPOSITORY: 'example/widget',
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_PATH: deletedForkEvent,
          GITHUB_TOKEN: 'ghs_fork_token',
        },
      )
      expect(deletedForkRun.exitCode).toBe(0)
      expect(deletedForkRun.stdout).toContain(
        'skipping PR comment: fork PR or missing GITHUB_TOKEN',
      )

      const nonPrRun = await runCliAsync(
        ['report', '--status', 'success', '--comment'],
        REPO_ROOT,
        {
          GITHUB_API_URL: mock.apiUrl,
          GITHUB_REPOSITORY: 'example/widget',
          GITHUB_EVENT_NAME: 'push',
          GITHUB_SHA: HEAD_SHA,
          GITHUB_TOKEN: 'ghs_push_token',
        },
      )
      expect(nonPrRun.exitCode).toBe(0)
      expect(nonPrRun.stdout).toContain('skipping PR comment (not a pull request)')

      const noTokenRun = await runCliAsync(
        ['report', '--status', 'success', '--comment', '--repo', 'example/widget', '--pr', '42'],
        REPO_ROOT,
        {
          GITHUB_API_URL: mock.apiUrl,
        },
      )
      expect(noTokenRun.exitCode).toBe(0)
      expect(noTokenRun.stdout).toContain('skipping PR comment: fork PR or missing GITHUB_TOKEN')

      // Zero GitHub API calls across all skipped cases.
      expect(mock.requests).toHaveLength(0)
    } finally {
      await mock.close()
    }
  })

  test('warns to stderr and exits 0 without leaking token on HTTP 403', async () => {
    const secretToken = 'ghs_super_secret_do_not_print_403'
    const mock = await startMockGitHub({
      pages: [[]],
      writeStatus: 403,
      writeError: `Resource not accessible by integration (${secretToken})`,
    })
    try {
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
        ],
        REPO_ROOT,
        {
          GITHUB_API_URL: mock.apiUrl,
          GITHUB_TOKEN: secretToken,
        },
      )
      expect(run.exitCode).toBe(0)
      expect(run.stderr).toContain('warning:')
      expect(run.stderr).toContain('HTTP 403')
      expect(run.stderr).not.toContain(secretToken)
      expect(run.stdout).not.toContain(secretToken)
    } finally {
      await mock.close()
    }
  })

  test('skips updating the sticky PR comment when an older commit reruns or head changes during listing', async () => {
    const olderSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const newerSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const bot = { login: 'github-actions[bot]', type: 'Bot' }
    const app = { slug: 'github-actions' }
    let liveHead = olderSha
    const mock = await startMockGitHub({
      prHeadSha: () => liveHead,
      onListComments: () => {
        // Simulate a newer push completing and publishing while the older run lists comments.
        liveHead = newerSha
      },
      pages: [
        [
          {
            id: 301,
            body: `${markerComment('check')}\nnewer report`,
            user: bot,
            performed_via_github_app: app,
          },
        ],
      ],
    })
    try {
      const staleSummary = join(scratch, 'stale-head-summary.md')
      const staleEvent = writeEventFile('event-stale-head', {
        pull_request: {
          number: 42,
          head: { sha: olderSha, repo: { full_name: 'example/widget' } },
          base: { repo: { full_name: 'example/widget' } },
        },
      })
      const run = await runCliAsync(['report', '--status', 'failure', '--comment'], REPO_ROOT, {
        GITHUB_STEP_SUMMARY: staleSummary,
        GITHUB_API_URL: mock.apiUrl,
        GITHUB_REPOSITORY: 'example/widget',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: staleEvent,
        GITHUB_TOKEN: 'ghs_stale_token',
      })
      expect(run.exitCode).toBe(0)
      expect(run.stderr).toBe('')
      expect(run.stdout).toContain(
        'skipping PR #42 comment (stale head aaaaaaa; current PR head is bbbbbbb)',
      )
      expect(readFileSync(staleSummary, 'utf8')).toContain('### ❌ CI Failed')
      expect(mock.requests).toHaveLength(2)
      expect(mock.requests[0]).toMatchObject({
        method: 'GET',
        url: '/repos/example/widget/issues/42/comments?per_page=100',
      })
      expect(mock.requests[1]).toMatchObject({
        method: 'GET',
        url: '/repos/example/widget/pulls/42',
      })

      // Matching head SHA (case-insensitive) proceeds to update the existing comment.
      const currentEvent = writeEventFile('event-current-head', {
        pull_request: {
          number: 42,
          head: { sha: newerSha.toUpperCase(), repo: { full_name: 'example/widget' } },
          base: { repo: { full_name: 'example/widget' } },
        },
      })
      const currentRun = await runCliAsync(
        ['report', '--status', 'success', '--comment'],
        REPO_ROOT,
        {
          GITHUB_API_URL: mock.apiUrl,
          GITHUB_REPOSITORY: 'example/widget',
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_PATH: currentEvent,
          GITHUB_TOKEN: 'ghs_current_token',
        },
      )
      expect(currentRun.exitCode).toBe(0)
      expect(currentRun.stdout).toContain('updated PR #42 comment')
      expect(mock.requests.at(-1)).toMatchObject({
        method: 'PATCH',
        url: '/repos/example/widget/issues/comments/301',
      })
    } finally {
      await mock.close()
    }
  })

  test('warns and skips commenting without leaking token when live PR head cannot be verified or expected head is missing', async () => {
    const secretToken = 'ghs_secret_pr_lookup_token'
    const errorMock = await startMockGitHub({
      prStatus: 403,
      prError: `Resource not accessible (${secretToken})`,
    })
    const malformedMock = await startMockGitHub({
      prBody: { head: {} },
    })
    const untouchedMock = await startMockGitHub()
    try {
      const errorSummary = join(scratch, 'pr-head-error-summary.md')
      const errorRun = await runCliAsync(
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
        ],
        REPO_ROOT,
        {
          GITHUB_STEP_SUMMARY: errorSummary,
          GITHUB_API_URL: errorMock.apiUrl,
          GITHUB_TOKEN: secretToken,
        },
      )
      expect(errorRun.exitCode).toBe(0)
      expect(errorRun.stderr).toContain('failed to verify current head of PR #42')
      expect(errorRun.stderr).toContain('HTTP 403')
      expect(errorRun.stderr).not.toContain(secretToken)
      expect(readFileSync(errorSummary, 'utf8')).toContain('### ✅ CI Passed')
      expect(errorMock.requests).toHaveLength(2)
      expect(errorMock.requests[1]?.url).toBe('/repos/example/widget/pulls/42')

      const malformedRun = await runCliAsync(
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
        ],
        REPO_ROOT,
        {
          GITHUB_API_URL: malformedMock.apiUrl,
          GITHUB_TOKEN: secretToken,
        },
      )
      expect(malformedRun.exitCode).toBe(0)
      expect(malformedRun.stderr).toContain('missing head.sha')
      expect(malformedMock.requests).toHaveLength(2)

      // Missing head SHA across unreadable event, push event, cross-repo --repo override, and malformed event payload.
      const missingHeadEvent = writeEventFile('event-missing-head-sha', {
        pull_request: {
          number: 42,
          head: { repo: { full_name: 'example/widget' } },
          base: { repo: { full_name: 'example/widget' } },
        },
      })
      const validEvent = writeEventFile('event-valid-widget-42', {
        pull_request: {
          number: 42,
          head: { sha: HEAD_SHA, repo: { full_name: 'example/widget' } },
          base: { repo: { full_name: 'example/widget' } },
        },
      })
      const missingCases: readonly {
        readonly args: readonly string[]
        readonly env: Record<string, string>
        readonly summary: string
      }[] = [
        {
          args: ['report', '--status', 'success', '--comment'],
          env: {
            GITHUB_REPOSITORY: 'example/widget',
            GITHUB_EVENT_NAME: 'pull_request',
            GITHUB_EVENT_PATH: missingHeadEvent,
          },
          summary: join(scratch, 'missing-event-sha-summary.md'),
        },
        {
          args: [
            'report',
            '--status',
            'success',
            '--comment',
            '--repo',
            'example/widget',
            '--pr',
            '42',
          ],
          env: {
            GITHUB_EVENT_NAME: 'pull_request',
            GITHUB_EVENT_PATH: join(scratch, 'does-not-exist-event.json'),
          },
          summary: join(scratch, 'unreadable-event-summary.md'),
        },
        {
          args: ['report', '--status', 'success', '--comment', '--pr', '42'],
          env: {
            GITHUB_REPOSITORY: 'example/widget',
            GITHUB_EVENT_NAME: 'push',
            GITHUB_SHA: HEAD_SHA,
          },
          summary: join(scratch, 'push-explicit-pr-summary.md'),
        },
        {
          args: [
            'report',
            '--status',
            'success',
            '--comment',
            '--repo',
            'other/widget',
            '--pr',
            '42',
          ],
          env: {
            GITHUB_REPOSITORY: 'example/widget',
            GITHUB_EVENT_NAME: 'pull_request',
            GITHUB_EVENT_PATH: validEvent,
          },
          summary: join(scratch, 'cross-repo-override-summary.md'),
        },
      ]
      for (const testCase of missingCases) {
        const result = await runCliAsync(testCase.args, REPO_ROOT, {
          GITHUB_STEP_SUMMARY: testCase.summary,
          GITHUB_API_URL: untouchedMock.apiUrl,
          GITHUB_TOKEN: secretToken,
          ...testCase.env,
        })
        expect(result.exitCode).toBe(0)
        expect(result.stderr).toContain('missing expected head SHA')
        expect(readFileSync(testCase.summary, 'utf8')).toContain('### ✅ CI Passed')
      }
      expect(untouchedMock.requests).toHaveLength(0)
    } finally {
      await errorMock.close()
      await malformedMock.close()
      await untouchedMock.close()
    }
  })
})

describe('standards report CLI argument validation (fail-closed exit 2)', () => {
  test.each([
    ['missing --status', ['report'], 'missing --status'],
    ['invalid --status', ['report', '--status', 'bogus'], 'invalid --status'],
    [
      'invalid --marker',
      ['report', '--status', 'success', '--marker', 'bad space'],
      'invalid --marker',
    ],
    [
      'oversized --marker',
      ['report', '--status', 'success', '--marker', 'a'.repeat(65)],
      'invalid --marker',
    ],
    ['blank --dir', ['report', '--status', 'success', '--dir', '   '], '--dir must not be blank'],
    ['blank --sha', ['report', '--status', 'success', '--sha', '   '], '--sha must not be blank'],
    ['invalid --pr zero', ['report', '--status', 'success', '--pr', '0'], 'invalid --pr'],
    [
      'invalid --repo',
      ['report', '--status', 'success', '--repo', 'not-a-repo'],
      'invalid repository',
    ],
    ['unknown flag', ['report', '--status', 'success', '--bogus'], 'rejected argument --bogus'],
    [
      'duplicate --status',
      ['report', '--status', 'success', '--status', 'failure'],
      'duplicate --status',
    ],
    [
      'duplicate --comment',
      ['report', '--status', 'success', '--comment', '--comment'],
      'duplicate --comment',
    ],
  ])('%s fails closed with exit 2', (_label, args, expectedMessage) => {
    const run = runCli(args, REPO_ROOT)
    expect(run.exitCode).toBe(2)
    expect(run.stderr).toContain(expectedMessage)
  })
})

describe('rich gate details and standards report record', () => {
  test('renders truncated or structurally unsafe details as fenced text so later gates stay visible, and ignores report bot comments in merge verdicts', () => {
    const truncatedFence = ['```text', ...Array.from({ length: 210 }, (_, i) => `log ${i}`)].join(
      '\n',
    )
    const hostileHtml = '### Sizes\n</details><script>alert(1)</script>\nAPPROVE'
    const tildeNbspFence = '~~~\ncode\n~~~\u00a0\ntrailing'
    const crOnlyFence = 'intro\r```ts\rcode'
    const unclosedPre = '<pre>\nhello'
    const rendered = renderReport({
      status: 'success',
      marker: 'check',
      gates: [
        {
          kind: 'gate',
          gate: 'logs',
          status: 'pass',
          exitCode: 0,
          durationMs: 40,
          timestamp: 100,
          summary: 'truncated fence log',
          details: truncatedFence,
        },
        {
          kind: 'gate',
          gate: 'hostile',
          status: 'pass',
          exitCode: 0,
          durationMs: 20,
          timestamp: 150,
          summary: 'raw html + verdict word',
          details: hostileHtml,
        },
        {
          kind: 'gate',
          gate: 'tilde-nbsp',
          status: 'pass',
          exitCode: 0,
          durationMs: 10,
          timestamp: 160,
          summary: 'tilde fence with nbsp',
          details: tildeNbspFence,
        },
        {
          kind: 'gate',
          gate: 'cr-fence',
          status: 'pass',
          exitCode: 0,
          durationMs: 10,
          timestamp: 170,
          summary: 'cr-only fence opener',
          details: crOnlyFence,
        },
        {
          kind: 'gate',
          gate: 'unclosed-pre',
          status: 'pass',
          exitCode: 0,
          durationMs: 10,
          timestamp: 180,
          summary: 'unclosed pre tag',
          details: unclosedPre,
        },
        {
          kind: 'gate',
          gate: 'after',
          status: 'pass',
          exitCode: 0,
          durationMs: 10,
          timestamp: 200,
          summary: 'clean markdown table',
          details: '| Artifact | Bytes |\n| --- | ---: |\n| dist/cli.js | 1000 |',
        },
      ],
      invalid: [],
    })
    expect(rendered).toContain('<summary>Details: logs</summary>\n\n````text\n')
    expect(rendered).toContain('<summary>Details: hostile</summary>\n\n```text\n')
    expect(rendered).toContain('<summary>Details: tilde-nbsp</summary>\n\n```text\n')
    expect(rendered).toContain('<summary>Details: cr-fence</summary>\n\n````text\n')
    expect(rendered).toContain('<summary>Details: unclosed-pre</summary>\n\n```text\n')
    expect(rendered).toContain('<summary>Details: after</summary>\n\n| Artifact | Bytes |')
    const html = String(marked.parse(rendered, { gfm: true, async: false }))
    expect(html).toContain('<summary>Details: after</summary>')
    expect(html).toContain('<td>dist/cli.js</td>')
    expect(html).not.toContain('<script>')

    // Even when a gate detail mentions APPROVE, report-owned bot comments produce zero merge verdicts.
    const parsed = parseCandidateVerdicts(
      [
        {
          data: {
            repository: {
              pullRequest: {
                reviews: { pageInfo: { hasNextPage: false }, nodes: [] },
              },
            },
          },
        },
      ],
      [
        {
          id: 99,
          author_association: 'OWNER',
          body: rendered,
          user: { login: 'github-actions[bot]', type: 'Bot' },
          performed_via_github_app: { slug: 'github-actions' },
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
      ],
    )
    expect(parsed).toEqual({ ok: true, candidates: [] })
  })

  test('bounds the entire comment strictly within maxChars including oversized summaries and cores', () => {
    const hugeSummary = 'x'.repeat(70_000)
    const dir = join(scratch, 'huge-summary-dir')
    const rec = runCli(
      ['report', 'record', '--gate', 'big', '--status', 'pass', '--summary', hugeSummary],
      REPO_ROOT,
      { STANDARDS_REPORT_DIR: dir },
    )
    expect(rec.exitCode).toBe(0)
    const loaded = readReportDir(dir)
    expect((loaded.gates[0]?.summary ?? '').length).toBeLessThanOrEqual(500)

    const manyGates: GateRecord[] = Array.from({ length: 120 }, (_, index) => ({
      kind: 'gate',
      gate: `gate-${index}`,
      status: 'pass',
      exitCode: 0,
      durationMs: 10,
      timestamp: index,
      summary: 's'.repeat(400),
      details: 'd'.repeat(500),
    }))
    const boundedCore = renderReport({
      status: 'success',
      marker: 'check',
      gates: manyGates,
      invalid: [],
      runUrl: 'https://github.com/example/widget/actions/runs/88',
      maxChars: 1200,
    })
    expect(boundedCore.length).toBeLessThanOrEqual(1200)
    expect(boundedCore).toContain('CI report exceeded the comment size limit')
    expect(boundedCore).toContain('https://github.com/example/widget/actions/runs/88')

    const boundedDetails = renderReport({
      status: 'success',
      marker: 'check',
      gates: [
        {
          kind: 'gate',
          gate: 'size',
          status: 'pass',
          exitCode: 0,
          durationMs: 40,
          timestamp: 100,
          summary: '2 artifacts measured',
          details: '| Artifact | Bytes |\n| --- | ---: |\n| dist/cli.js | 1000 |',
        },
        {
          kind: 'gate',
          gate: 'codequality',
          status: 'pass',
          exitCode: 0,
          durationMs: 250,
          timestamp: 200,
          summary: 'cccc 1.10.2: 4 files',
          details: 'x'.repeat(2000),
        },
      ],
      invalid: [],
      runUrl: 'https://github.com/example/widget/actions/runs/88',
      maxChars: 750,
    })
    expect(boundedDetails.length).toBeLessThanOrEqual(750)
    expect(boundedDetails).toContain('<summary>Details: size</summary>')
    expect(boundedDetails).not.toContain('<summary>Details: codequality</summary>')
    expect(boundedDetails).toContain('Additional gate details were omitted')

    // Exact-fit multi-detail report keeps all detail blocks without reserving an omission note.
    const twoShortGates: GateRecord[] = [
      {
        kind: 'gate',
        gate: 'first',
        status: 'pass',
        exitCode: 0,
        durationMs: 10,
        timestamp: 1,
        summary: 'ok',
        details: 'alpha',
      },
      {
        kind: 'gate',
        gate: 'second',
        status: 'pass',
        exitCode: 0,
        durationMs: 10,
        timestamp: 2,
        summary: 'ok',
        details: 'beta',
      },
    ]
    const fullExact = renderReport({
      status: 'success',
      marker: 'check',
      gates: twoShortGates,
      invalid: [],
    })
    const fittedExact = renderReport({
      status: 'success',
      marker: 'check',
      gates: twoShortGates,
      invalid: [],
      maxChars: fullExact.length,
    })
    expect(fittedExact).toBe(fullExact)
    expect(fittedExact).toContain('<summary>Details: first</summary>')
    expect(fittedExact).toContain('<summary>Details: second</summary>')
    expect(fittedExact).not.toContain('omitted')

    // Tiny maxChars bounds strictly, keeping the marker only when it fits.
    for (const budget of [0, 1, 10, 32, 40]) {
      const tiny = renderReport({
        status: 'success',
        marker: 'check',
        gates: manyGates,
        invalid: [],
        maxChars: budget,
      })
      expect(tiny.length).toBeLessThanOrEqual(budget)
    }
    const markerFits = renderReport({
      status: 'success',
      marker: 'check',
      gates: manyGates,
      invalid: [],
      maxChars: 40,
    })
    expect(markerFits).toContain('<!-- standards:ci-report:check -->')
    const markerTooBig = renderReport({
      status: 'success',
      marker: 'check',
      gates: manyGates,
      invalid: [],
      maxChars: 32,
    })
    expect(markerTooBig.length).toBeLessThanOrEqual(32)
    expect(markerTooBig).not.toContain('<!-- standards:ci-report:check -->')
  })

  test('standards report record appends custom rows and details files, and no-ops without STANDARDS_REPORT_DIR', () => {
    const dir = join(scratch, 'custom-record')
    const detailsPath = join(scratch, 'custom-details.md')
    writeFileSync(detailsPath, '| Suite | Passed |\n| --- | ---: |\n| unit | 42 |\n')
    const excerptPath = join(scratch, 'custom-excerpt.txt')
    writeFileSync(excerptPath, 'assertion failed on line 12\n')

    // Local no-op when STANDARDS_REPORT_DIR is unset and --dir is omitted.
    const noop = runCli(
      ['report', 'record', '--gate', 'tests', '--status', 'pass', '--summary', '42 passed'],
      REPO_ROOT,
      { STANDARDS_REPORT_DIR: '' },
    )
    expect(noop.exitCode).toBe(0)

    const recordedPass = runCli(
      [
        'report',
        'record',
        '--gate',
        'tests',
        '--status',
        'pass',
        '--summary',
        '42 passed',
        '--duration-ms',
        '1800',
        '--details-file',
        detailsPath,
      ],
      REPO_ROOT,
      { STANDARDS_REPORT_DIR: dir },
    )
    expect(recordedPass.exitCode).toBe(0)

    const recordedFail = runCli(
      [
        'report',
        'record',
        '--gate',
        'e2e',
        '--status',
        'findings',
        '--summary',
        '1 failed',
        '--excerpt-file',
        excerptPath,
      ],
      REPO_ROOT,
      { STANDARDS_REPORT_DIR: dir },
    )
    expect(recordedFail.exitCode).toBe(0)

    const summaryFile = join(scratch, 'custom-summary.md')
    const renderedRun = runCli(
      ['report', '--status', 'failure', '--dir', dir, '--summary-file', summaryFile],
      REPO_ROOT,
    )
    expect(renderedRun.exitCode).toBe(0)
    const summary = readFileSync(summaryFile, 'utf8')
    expect(summary).toContain('| ✅ | **tests** | 42 passed | 1.8s |')
    expect(summary).toContain('| ❌ | **e2e** | 1 failed | 0ms |')
    expect(summary).toContain('<summary>Failure output: e2e (Findings)</summary>')
    expect(summary).toContain('assertion failed on line 12')
    expect(summary).toContain('<summary>Details: tests</summary>')
    expect(summary).toContain('| unit | 42 |')
  })

  test('standards size records its Markdown table as collapsible details in the unified report', () => {
    const dir = join(scratch, 'size-details-report')
    const artifact = join(scratch, 'sample.bin')
    writeFileSync(artifact, 'hello world\n')
    const measured = runCli(['size', 'measure', `sample=${artifact}`], REPO_ROOT, {
      STANDARDS_REPORT_DIR: dir,
    })
    expect(measured.exitCode).toBe(0)

    const summaryFile = join(scratch, 'size-details-summary.md')
    const rendered = runCli(
      ['report', '--status', 'success', '--dir', dir, '--summary-file', summaryFile],
      REPO_ROOT,
    )
    expect(rendered.exitCode).toBe(0)
    const body = readFileSync(summaryFile, 'utf8')
    expect(body).toContain('| ✅ | **size** | 1 artifact measured (12 B total) |')
    expect(body).toContain('<summary>Details: size</summary>')
    expect(body).toContain('| sample | 12 |')
  })

  test('standards codequality records its bounded complexity breakdown as collapsible details', () => {
    const dir = join(scratch, 'codequality-details-report')
    const sampleRoot = join(scratch, 'codequality-sample-src')
    mkdirSync(sampleRoot, { recursive: true })
    writeFileSync(
      join(sampleRoot, 'demo.ts'),
      'export function add(a: number, b: number): number {\n  return a + b\n}\n',
    )
    const cq = runCli(['codequality', '--root', sampleRoot], REPO_ROOT, {
      STANDARDS_REPORT_DIR: dir,
    })
    expect(cq.exitCode).toBe(0)

    const summaryFile = join(scratch, 'codequality-details-summary.md')
    const rendered = runCli(
      ['report', '--status', 'success', '--dir', dir, '--summary-file', summaryFile],
      REPO_ROOT,
    )
    expect(rendered.exitCode).toBe(0)
    const body = readFileSync(summaryFile, 'utf8')
    expect(body).toContain('| ✅ | **codequality** | cccc 1.10.2:')
    expect(body).toContain('<summary>Details: codequality</summary>')
    expect(body).toContain('# Code quality')
    expect(body).toContain('Highest cognitive complexity')
    const html = String(marked.parse(body, { gfm: true, async: false }))
    expect(html).toContain('<table>')
    expect(html).not.toContain('<code class="language-text"># Code quality')
  })

  test('flattens multiline gate names in detail and failure headings so later tables render as HTML', () => {
    const dir = join(scratch, 'multiline-gate-name')
    const multilineGate = 'check\n\n~~~\nstill-open'
    const first = runCli(
      [
        'report',
        'record',
        '--gate',
        multilineGate,
        '--status',
        'findings',
        '--summary',
        'failed step',
        '--details',
        'first details',
        '--excerpt',
        'boom',
        '--dir',
        dir,
      ],
      REPO_ROOT,
    )
    expect(first.exitCode).toBe(0)
    const second = runCli(
      [
        'report',
        'record',
        '--gate',
        'size',
        '--status',
        'pass',
        '--summary',
        '1 artifact',
        '--details',
        '| Artifact | Bytes |\n| --- | ---: |\n| dist/cli.js | 1000 |',
        '--dir',
        dir,
      ],
      REPO_ROOT,
    )
    expect(second.exitCode).toBe(0)

    const summaryFile = join(scratch, 'multiline-gate-summary.md')
    const rendered = runCli(
      ['report', '--status', 'failure', '--dir', dir, '--summary-file', summaryFile],
      REPO_ROOT,
    )
    expect(rendered.exitCode).toBe(0)
    const body = readFileSync(summaryFile, 'utf8')
    expect(body).toContain('<summary>Failure output: check ~~~ still-open (Findings)</summary>')
    expect(body).toContain('<summary>Details: check ~~~ still-open</summary>')
    const html = String(marked.parse(body, { gfm: true, async: false }))
    expect(html).toContain('<summary>Details: size</summary>')
    expect(html).toContain('<td>dist/cli.js</td>')
  })

  test('fits oversized codequality Markdown within detail limits so tables stay rendered', () => {
    const functions = Array.from({ length: 40 }, (_, index) => ({
      name: `veryLongComplexFunctionName_${index}_${'segment'.repeat(8)}`,
      kind: 'function',
      line: index * 10 + 1,
      cognitive: 40 - (index % 15),
      cyclomatic: 12,
      halstead_volume: 100,
      sloc: 30,
      ancestors: [],
    }))
    const metric = (max: number, p95: number) => ({ sum: max * 10, max, median: 10, p90: p95, p95 })
    const files = Array.from({ length: 20 }, (_, index) => ({
      path: `packages/module-${index}/src/deep/nested/feature-${index}.ts`,
      language: 'ts',
      cognitive: 40,
      cyclomatic: 12,
      functions,
    }))
    const largeReport: CodequalityReport = {
      files,
      summary: {
        file_count: files.length,
        function_count: files.length * functions.length,
        parse_error_count: 0,
        parse_error_file_count: 0,
        cognitive: metric(40, 38),
        cyclomatic: metric(12, 12),
      },
    }
    const comparison = {
      base: largeReport,
      changes: {
        files: files.map((file) => ({
          path: file.path,
          status: 'modified' as const,
          baseMeasured: true,
          currentMeasured: true,
          baseFunctions: functions.length,
          currentFunctions: functions.length,
        })),
        matched: functions.map((fn, index) => {
          const path = files[index % files.length]?.path ?? ''
          return {
            before: { ...fn, path },
            after: { ...fn, path, cognitive: fn.cognitive + 1 },
            evidence: 'unchanged-declaration-line' as const,
          }
        }),
        currentOnly: functions.slice(0, 15).map((fn, index) => ({
          entry: { ...fn, path: files[index % files.length]?.path ?? '' },
          reason: 'added-file' as const,
        })),
        baseOnly: functions.slice(15, 30).map((fn, index) => ({
          entry: { ...fn, path: files[index % files.length]?.path ?? '' },
          reason: 'deleted-file' as const,
        })),
      },
      sources: {
        repositoryUrl: 'https://github.com/example/very-long-repository-name',
        baseRevision: HEAD_SHA,
        currentRevision: HEAD_SHA,
      },
    }

    // Confirm the default limit=10 report would exceed MAX_DETAILS_CHARS and trigger truncation.
    const rawLimit10 = renderCodequalityReport(largeReport, comparison, 10)
    expect(rawLimit10.length).toBeGreaterThan(MAX_DETAILS_CHARS)

    // Fitted details must stay within limits and render as real HTML tables, never fenced text.
    const fitted = renderCodequalityDetails(
      largeReport,
      comparison,
      MAX_DETAILS_LINES,
      MAX_DETAILS_CHARS,
    )
    expect(fitted.length).toBeLessThanOrEqual(MAX_DETAILS_CHARS)
    expect(fitted.trim().split('\n').length).toBeLessThanOrEqual(MAX_DETAILS_LINES)

    const comment = renderReport({
      status: 'success',
      marker: 'check',
      gates: [
        {
          kind: 'gate',
          gate: 'codequality',
          status: 'pass',
          exitCode: 0,
          durationMs: 200,
          timestamp: 100,
          summary: 'cccc 1.10.2: 20 files',
          details: fitted,
        },
      ],
      invalid: [],
    })
    expect(comment).not.toContain('... (truncated)')
    expect(comment).not.toContain('```text\n# Code quality')
    const html = String(marked.parse(comment, { gfm: true, async: false }))
    expect(html).toContain('<table>')
    expect(html).toContain('Project summary (background)')
  })

  test.each([
    [
      'missing --gate',
      ['report', 'record', '--status', 'pass', '--summary', 'ok'],
      'missing --gate',
    ],
    [
      'missing --status',
      ['report', 'record', '--gate', 'tests', '--summary', 'ok'],
      'missing --status',
    ],
    [
      'missing --summary',
      ['report', 'record', '--gate', 'tests', '--status', 'pass'],
      'missing --summary',
    ],
    [
      'invalid --status',
      ['report', 'record', '--gate', 'tests', '--status', 'warn', '--summary', 'ok'],
      'invalid --status',
    ],
    [
      'conflicting details flags',
      [
        'report',
        'record',
        '--gate',
        'tests',
        '--status',
        'pass',
        '--summary',
        'ok',
        '--details',
        'a',
        '--details-file',
        'b',
      ],
      'either --details or --details-file',
    ],
    [
      'missing details file',
      [
        'report',
        'record',
        '--gate',
        'tests',
        '--status',
        'pass',
        '--summary',
        'ok',
        '--dir',
        join(scratch, 'missing-dir'),
        '--details-file',
        join(scratch, 'does-not-exist.md'),
      ],
      'cannot read --details-file',
    ],
    [
      'negative duration',
      [
        'report',
        'record',
        '--gate',
        'tests',
        '--status',
        'pass',
        '--summary',
        'ok',
        '--duration-ms=-5',
      ],
      'invalid --duration-ms',
    ],
    [
      'bare --summary before another flag',
      ['report', 'record', '--gate', 'tests', '--status', 'pass', '--summary', '--details', 'foo'],
      "Option '--summary' argument is ambiguous",
    ],
    [
      'whitespace-only --summary',
      ['report', 'record', '--gate', 'tests', '--status', 'pass', '--summary', '   '],
      '--summary must not be blank',
    ],
    [
      'blank --dir',
      ['report', 'record', '--gate', 'tests', '--status', 'pass', '--summary', 'ok', '--dir', ' '],
      '--dir must not be blank',
    ],
    [
      'duplicate --gate',
      [
        'report',
        'record',
        '--gate',
        'tests',
        '--gate',
        'other',
        '--status',
        'pass',
        '--summary',
        'ok',
      ],
      'duplicate --gate',
    ],
  ])('report record %s fails closed with exit 2', (_label, args, expectedMessage) => {
    const run = runCli(args, REPO_ROOT)
    expect(run.exitCode).toBe(2)
    expect(run.stderr).toContain(expectedMessage)
  })

  test('report record fails closed with exit 2 when --dir is occupied by a file', () => {
    const filePath = join(scratch, 'occupied-file')
    writeFileSync(filePath, 'not a dir\n')
    const run = runCli(
      [
        'report',
        'record',
        '--gate',
        'tests',
        '--status',
        'pass',
        '--summary',
        'ok',
        '--dir',
        filePath,
      ],
      REPO_ROOT,
    )
    expect(run.exitCode).toBe(2)
    expect(run.stderr).toContain('cannot write gate record')
    expect(run.stderr).not.toContain('at writeGateRecord')
  })

  test('enforces warnings text/count consistency on write and read, caps warnings, and renders cleanly', () => {
    const dir = join(scratch, 'warnings-consistency-dir')
    mkdirSync(dir, { recursive: true })

    expect(() =>
      writeGateRecord(dir, {
        gate: 'build',
        status: 'pass',
        exitCode: 0,
        durationMs: 1000,
        timestamp: 1000,
        warnings: 'go: warning: missing count',
      }),
    ).toThrow('warnings text requires a positive metrics.warnings count')

    expect(() =>
      writeGateRecord(dir, {
        gate: 'build',
        status: 'pass',
        exitCode: 0,
        durationMs: 1000,
        timestamp: 1000,
        warnings: 'go: warning: zero count',
        metrics: { warnings: 0 },
      }),
    ).toThrow('warnings text requires a positive metrics.warnings count')

    // Count-only metrics without text are valid.
    writeGateRecord(dir, {
      gate: 'count-only',
      status: 'pass',
      exitCode: 0,
      durationMs: 500,
      timestamp: 1001,
      summary: 'built',
      metrics: { warnings: 2 },
    })

    // Valid record with warnings text and positive count (including unsafe HTML/fence content).
    writeGateRecord(dir, {
      gate: 'build',
      status: 'pass',
      exitCode: 0,
      durationMs: 1500,
      timestamp: 1002,
      summary: 'packages built',
      warnings: '```</details> @reviewer\n[INEFFECTIVE_DYNAMIC_IMPORT] src/a.ts',
      metrics: { warnings: 3 },
    })

    // Malformed on-disk record with warnings text and warnings: 0 is rejected by readReportDir.
    writeFileSync(
      join(dir, '9999-invalid-warnings.json'),
      JSON.stringify({
        kind: 'gate',
        gate: 'bad',
        status: 'pass',
        exitCode: 0,
        durationMs: 100,
        timestamp: 1003,
        warnings: 'go: warning: sneaky',
        metrics: { warnings: 0 },
      }),
    )

    const loaded = readReportDir(dir)
    expect(loaded.gates).toHaveLength(2)
    expect(loaded.invalid).toHaveLength(1)
    expect(loaded.invalid[0]?.reason).toContain('positive metrics.warnings')

    // Zero warnings renders byte-for-byte identically to omitted warnings.
    const baseGate: GateRecord = {
      kind: 'gate',
      gate: 'build',
      status: 'pass',
      exitCode: 0,
      durationMs: 1200,
      timestamp: 1000,
      summary: 'built cleanly',
    }
    const withoutWarnings = renderReport({
      status: 'success',
      marker: 'check',
      gates: [baseGate],
      invalid: [],
    })
    const withZeroWarnings = renderReport({
      status: 'success',
      marker: 'check',
      gates: [{ ...baseGate, metrics: { warnings: 0 } }],
      invalid: [],
    })
    expect(withZeroWarnings).toBe(withoutWarnings)

    // Positive warnings appear in heading, table Result cell, and collapsed <details> fence.
    const rendered = renderReport({
      status: 'success',
      marker: 'check',
      gates: loaded.gates,
      invalid: [],
    })
    expect(rendered).toContain('### ✅ CI Passed · 2/2 gates · 5 warnings')
    expect(rendered).toContain('| ✅ | **count-only** | built · ⚠️ 2 warnings | 500ms |')
    expect(rendered).toContain('| ✅ | **build** | packages built · ⚠️ 3 warnings | 1.5s |')
    expect(rendered).toContain('<summary>Warnings: build (3)</summary>')
    expect(rendered).toContain('````text\n```</details> @reviewer')
    expect(rendered).not.toContain('<summary>Warnings: count-only')

    // Warning blocks take priority ahead of rich detail blocks when fitting within maxChars.
    const bigDetails = 'line\n'.repeat(120)
    const prioritized = renderReport({
      status: 'success',
      marker: 'check',
      gates: [
        {
          kind: 'gate',
          gate: 'build',
          status: 'pass',
          exitCode: 0,
          durationMs: 1000,
          timestamp: 1000,
          summary: 'built',
          warnings: 'go: warning: must fit',
          details: bigDetails,
          metrics: { warnings: 1 },
        },
      ],
      invalid: [],
      maxChars: 500,
    })
    expect(prioritized.length).toBeLessThanOrEqual(500)
    expect(prioritized).toContain('<summary>Warnings: build (1)</summary>')
    expect(prioritized).not.toContain('<summary>Details: build</summary>')

    // capWarnings caps strictly at MAX_WARNINGS_LINES (including truncation suffix) and MAX_WARNINGS_CHARS,
    // and preserves a leading [scan incomplete: ...] notice across truncation.
    const manyLines = ['[scan incomplete: dropped 1 oversized line exceeding 16 KiB]']
      .concat(Array.from({ length: MAX_WARNINGS_LINES }, (_, i) => `warn ${i}`))
      .join('\n')
    const cappedLines = capWarnings(manyLines) ?? ''
    expect(cappedLines.split('\n')).toHaveLength(MAX_WARNINGS_LINES)
    expect(cappedLines.startsWith('[scan incomplete:')).toBe(true)
    expect(cappedLines.endsWith('... (truncated)')).toBe(true)
    const hugeChars = `[scan incomplete: pipe drain timed out]\n${'w'.repeat(MAX_WARNINGS_CHARS + 200)}`
    const cappedChars = capWarnings(hugeChars) ?? ''
    expect(cappedChars.length).toBeLessThanOrEqual(MAX_WARNINGS_CHARS)
    expect(cappedChars.startsWith('[scan incomplete: pipe drain timed out]')).toBe(true)
  })
})

describe('standards report run and report record --log-file', () => {
  test('report run streams stdout/stderr live, extracts warnings on exit 0, and flushes unterminated EOF lines', async () => {
    const dir = join(scratch, 'report-run-pass')
    const script = [
      "process.stdout.write('stdout-line-1\\n')",
      "process.stderr.write('[plugin builtin:vite-reporter]\\n(!) Some chunks are larger than 500 kB\\n- Split chunks\\n')",
      "process.stderr.write('go: warning: trailing eof without newline')",
    ].join('\n')

    const run = await runCliAsync(
      [
        'report',
        'run',
        '--gate',
        'build',
        '--summary',
        'packages built',
        '--dir',
        dir,
        '--',
        'node',
        '-e',
        script,
      ],
      REPO_ROOT,
    )
    expect(run.exitCode).toBe(0)
    expect(run.stdout).toBe('stdout-line-1\n')
    expect(run.stderr).toContain('[plugin builtin:vite-reporter]')
    expect(run.stderr).toContain('trailing eof without newline')

    const loaded = readReportDir(dir)
    expect(loaded.invalid).toEqual([])
    expect(loaded.gates).toHaveLength(1)
    expect(loaded.gates[0]?.status).toBe('pass')
    expect(loaded.gates[0]?.summary).toBe('packages built')
    expect(loaded.gates[0]?.metrics).toEqual({ warnings: 2 })
    expect(loaded.gates[0]?.warnings).toContain('[plugin builtin:vite-reporter]')
    expect(loaded.gates[0]?.warnings).toContain('go: warning: trailing eof without newline')
  })

  test('report run enforces --fail-on-warnings, preserves non-zero exits, and handles unset/unwritable dirs', async () => {
    const dir = join(scratch, 'report-run-policy')
    const warnRun = await runCliAsync(
      [
        'report',
        'run',
        '--gate',
        'build',
        '--fail-on-warnings',
        '--dir',
        dir,
        '--',
        'node',
        '-e',
        "console.error('go: warning: deprecated flag')",
      ],
      REPO_ROOT,
    )
    expect(warnRun.exitCode).toBe(1)
    expect(warnRun.stderr).toContain('failed warning policy (1 warning)')
    const loaded = readReportDir(dir)
    expect(loaded.gates[0]?.status).toBe('findings')
    expect(loaded.gates[0]?.exitCode).toBe(1)
    expect(loaded.gates[0]?.summary).toBe('warnings denied')
    expect(loaded.gates[0]?.metrics).toEqual({ warnings: 1 })

    // Clean pass under --fail-on-warnings exits 0 and records warnings: 0.
    const cleanDir = join(scratch, 'report-run-clean')
    const cleanRun = await runCliAsync(
      [
        'report',
        'run',
        '--gate',
        'build',
        '--fail-on-warnings',
        '--dir',
        cleanDir,
        '--',
        'node',
        '-e',
        "console.log('all clean')",
      ],
      REPO_ROOT,
    )
    expect(cleanRun.exitCode).toBe(0)
    expect(readReportDir(cleanDir).gates[0]?.metrics).toEqual({ warnings: 0 })

    // Non-zero child exit is preserved even with --fail-on-warnings and captures redacted excerpt.
    const failDir = join(scratch, 'report-run-fail')
    const failRun = await runCliAsync(
      [
        'report',
        'run',
        '--gate',
        'test',
        '--fail-on-warnings',
        '--dir',
        failDir,
        '--',
        'node',
        '-e',
        "console.error('fatal Bearer secret_tok_999'); process.exit(3)",
      ],
      REPO_ROOT,
    )
    expect(failRun.exitCode).toBe(3)
    const failRecord = readReportDir(failDir).gates[0]
    expect(failRecord?.status).toBe('failed')
    expect(failRecord?.exitCode).toBe(3)
    expect(failRecord?.excerpt).toContain('Bearer [REDACTED]')
    expect(failRecord?.excerpt).not.toContain('secret_tok_999')

    // Unset report dir still executes and enforces --fail-on-warnings.
    const unsetRun = await runCliAsync(
      [
        'report',
        'run',
        '--gate',
        'build',
        '--fail-on-warnings',
        '--',
        'node',
        '-e',
        "console.error('go: warning: still caught')",
      ],
      REPO_ROOT,
    )
    expect(unsetRun.exitCode).toBe(1)

    // Unwritable --dir fails open on write and preserves resolved exit code (including exit 1).
    const occupied = join(scratch, 'run-occupied-file')
    writeFileSync(occupied, 'file\n')
    const unwritableRun = await runCliAsync(
      [
        'report',
        'run',
        '--gate',
        'build',
        '--fail-on-warnings',
        '--dir',
        occupied,
        '--',
        'node',
        '-e',
        "console.error('go: warning: policy fail')",
      ],
      REPO_ROOT,
    )
    expect(unwritableRun.exitCode).toBe(1)
    expect(unwritableRun.stderr).toContain('could not write report record')
  })

  test('report run handles incomplete scans (oversized lines and lingering descendant pipes), spawn errors, and signals', async () => {
    const oversizedDir = join(scratch, 'report-run-oversized')
    const hugeScript = "process.stdout.write('x'.repeat(20000) + '\\n')"

    // Without --fail-on-warnings: exits 0 and omits metrics.warnings (never reports 0).
    const softRun = await runCliAsync(
      ['report', 'run', '--gate', 'huge', '--dir', oversizedDir, '--', 'node', '-e', hugeScript],
      REPO_ROOT,
    )
    expect(softRun.exitCode).toBe(0)
    expect(softRun.stderr).toContain('incomplete log scan')
    expect(readReportDir(oversizedDir).gates[0]?.metrics).toBeUndefined()

    // With --fail-on-warnings: fails closed with exit 2.
    const strictDir = join(scratch, 'report-run-oversized-strict')
    const strictRun = await runCliAsync(
      [
        'report',
        'run',
        '--gate',
        'huge',
        '--fail-on-warnings',
        '--dir',
        strictDir,
        '--',
        'node',
        '-e',
        hugeScript,
      ],
      REPO_ROOT,
    )
    expect(strictRun.exitCode).toBe(2)
    expect(readReportDir(strictDir).gates[0]?.status).toBe('failed')
    expect(readReportDir(strictDir).gates[0]?.metrics).toBeUndefined()

    // Lingering descendant holding stdout open triggers post-exit drain cap and fails closed under --fail-on-warnings.
    const drainDir = join(scratch, 'report-run-drain')
    const lingerScript = [
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { stdio: 'inherit' });",
      'child.unref();',
    ].join(' ')
    const drainCode = await runReportedCommand(
      REPO_ROOT,
      [
        '--gate',
        'linger',
        '--fail-on-warnings',
        '--dir',
        drainDir,
        '--',
        'node',
        '-e',
        lingerScript,
      ],
      120,
    )
    expect(drainCode).toBe(2)
    const drainRecord = readReportDir(drainDir).gates[0]
    expect(drainRecord?.status).toBe('failed')
    expect(drainRecord?.summary).toContain('pipe drain timed out')
    expect(drainRecord?.metrics).toBeUndefined()

    // Spawn error omits metrics entirely (no scan ran).
    const enoentDir = join(scratch, 'report-run-enoent')
    const enoentRun = await runCliAsync(
      [
        'report',
        'run',
        '--gate',
        'missing',
        '--dir',
        enoentDir,
        '--',
        'standards-nonexistent-binary-xyz',
      ],
      REPO_ROOT,
    )
    expect(enoentRun.exitCode).toBe(2)
    const enoentRecord = readReportDir(enoentDir).gates[0]
    expect(enoentRecord?.status).toBe('failed')
    expect(enoentRecord?.metrics).toBeUndefined()

    // Signal termination records killed status and POSIX 128 + signal exit code.
    const sigDir = join(scratch, 'report-run-signal')
    const sigRun = await runCliAsync(
      [
        'report',
        'run',
        '--gate',
        'killed',
        '--dir',
        sigDir,
        '--',
        'node',
        '-e',
        "process.kill(process.pid, 'SIGTERM')",
      ],
      REPO_ROOT,
    )
    expect(sigRun.exitCode).toBe(143)
    expect(readReportDir(sigDir).gates[0]?.summary).toBe('killed by SIGTERM')
  })

  test.each([
    ['missing separator', ['report', 'run', '--gate', 'build'], 'missing "-- <command>"'],
    ['missing command', ['report', 'run', '--gate', 'build', '--'], 'missing command after "--"'],
    ['missing --gate', ['report', 'run', '--', 'node', '-v'], 'missing --gate'],
    [
      'unknown flag',
      ['report', 'run', '--gate', 'build', '--bogus', '--', 'node'],
      'Unknown option',
    ],
  ])('report run %s fails closed with exit 2', (_label, args, expected) => {
    const run = runCli(args, REPO_ROOT)
    expect(run.exitCode).toBe(2)
    expect(run.stderr).toContain(expected)
  })

  test('report record --log-file extracts warnings, captures failure tail excerpt, and rejects conflicts', async () => {
    const dir = join(scratch, 'record-log-file-dir')
    const passLog = join(scratch, 'pass.log')
    writeFileSync(passLog, 'ok\ngo: warning: deprecated option\ngo: warning: deprecated option\n')

    const passRec = await runCliAsync(
      [
        'report',
        'record',
        '--gate',
        'build',
        '--status',
        'pass',
        '--summary',
        'built',
        '--log-file',
        passLog,
        '--metrics-json',
        '{"inputs":10,"unit":"files"}',
        '--dir',
        dir,
      ],
      REPO_ROOT,
    )
    expect(passRec.exitCode).toBe(0)

    const failLog = join(scratch, 'fail.log')
    writeFileSync(
      failLog,
      'step 1\ngo: warning: warn before crash\nError: boom Bearer secret_999\n',
    )
    const failRec = await runCliAsync(
      [
        'report',
        'record',
        '--gate',
        'tests',
        '--status',
        'failed',
        '--summary',
        'failed (exit 1)',
        '--log-file',
        failLog,
        '--dir',
        dir,
      ],
      REPO_ROOT,
    )
    expect(failRec.exitCode).toBe(0)

    const loaded = readReportDir(dir)
    expect(loaded.invalid).toEqual([])
    expect(loaded.gates).toHaveLength(2)
    expect(loaded.gates[0]?.metrics).toEqual({ inputs: 10, unit: 'files', warnings: 2 })
    expect(loaded.gates[0]?.warnings).toBe('(×2) go: warning: deprecated option')
    expect(loaded.gates[1]?.metrics).toEqual({ warnings: 1 })
    expect(loaded.gates[1]?.excerpt).toContain('Bearer [REDACTED]')
    expect(loaded.gates[1]?.excerpt).not.toContain('secret_999')

    // Rejects conflicting --log-file + explicit metrics.warnings.
    const conflict = await runCliAsync(
      [
        'report',
        'record',
        '--gate',
        'build',
        '--status',
        'pass',
        '--summary',
        'built',
        '--log-file',
        passLog,
        '--metrics-json',
        '{"warnings":1}',
        '--dir',
        dir,
      ],
      REPO_ROOT,
    )
    expect(conflict.exitCode).toBe(2)
    expect(conflict.stderr).toContain('pass either --log-file or metrics.warnings')

    // Missing --log-file fails closed when report dir is set, and is skipped when report dir is unset.
    const missing = await runCliAsync(
      [
        'report',
        'record',
        '--gate',
        'build',
        '--status',
        'pass',
        '--summary',
        'built',
        '--log-file',
        join(scratch, 'does-not-exist.log'),
        '--dir',
        dir,
      ],
      REPO_ROOT,
    )
    expect(missing.exitCode).toBe(2)
    expect(missing.stderr).toContain('cannot read --log-file')

    const noDir = await runCliAsync(
      [
        'report',
        'record',
        '--gate',
        'build',
        '--status',
        'pass',
        '--summary',
        'built',
        '--log-file',
        join(scratch, 'does-not-exist.log'),
      ],
      REPO_ROOT,
    )
    expect(noDir.exitCode).toBe(0)
  })

  test('report run preserves child exit code and gate record when stdout or stderr consumer closes early (EPIPE)', async () => {
    // Case 1: stdout closed immediately via `| head -c 0`.
    const dir = join(scratch, 'report-run-epipe')
    const proc = spawn(
      'bash',
      [
        '-c',
        `set +e; node "$1" report run --gate probe --dir "$2" -- node -e 'console.log("hi"); process.exitCode = 7' | head -c 0; printf '%s' "\${PIPESTATUS[0]}"`,
        '--',
        CLI,
        dir,
      ],
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    proc.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    proc.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
    await new Promise<void>((resolveDone, rejectDone) => {
      proc.once('error', rejectDone)
      proc.once('close', () => resolveDone())
    })
    expect(Buffer.concat(stdoutChunks).toString('utf8')).toBe('7')
    expect(Buffer.concat(stderrChunks).toString('utf8')).not.toContain('EPIPE')
    const rec = readReportDir(dir).gates[0]
    expect(rec?.gate).toBe('probe')
    expect(rec?.exitCode).toBe(7)
    expect(rec?.status).toBe('failed')

    // Case 2: pending stdout writes remain buffered when child exits 7, then reader closes after record is written.
    const pendingDir = join(scratch, 'report-run-epipe-pending')
    const pendingProc = spawn(
      'node',
      [
        CLI,
        'report',
        'run',
        '--gate',
        'pending',
        '--dir',
        pendingDir,
        '--',
        'node',
        '-e',
        "const fs = require('node:fs'); const line = 'x'.repeat(4095) + '\\n'; for (let i = 0; i < 64; i += 1) fs.writeSync(1, line); process.exitCode = 7;",
      ],
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const pendingStderr: Buffer[] = []
    pendingProc.stderr.on('data', (chunk: Buffer) => pendingStderr.push(chunk))
    const pendingExitPromise = new Promise<number | null>((resolveExit, rejectExit) => {
      pendingProc.once('error', rejectExit)
      pendingProc.once('exit', (code) => resolveExit(code))
    })
    await waitForRecordCount(pendingDir, 1, 3_000)
    pendingProc.stdout.destroy()
    const pendingExit = await pendingExitPromise
    expect(pendingExit).toBe(7)
    expect(Buffer.concat(pendingStderr).toString('utf8')).not.toContain('EPIPE')
    expect(readReportDir(pendingDir).gates[0]?.exitCode).toBe(7)

    // Case 3: spawn error diagnostic written to closed stderr via `2>&1 | head -c 0` preserves exit 2.
    const spawnEpipeDir = join(scratch, 'report-run-epipe-spawn')
    const spawnProc = spawn(
      'bash',
      [
        '-c',
        `set +e; node "$1" report run --gate probe --dir "$2" -- /missing/standards-epipe-probe 2>&1 | head -c 0; printf '%s' "\${PIPESTATUS[0]}"`,
        '--',
        CLI,
        spawnEpipeDir,
      ],
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const spawnOut: Buffer[] = []
    spawnProc.stdout.on('data', (chunk: Buffer) => spawnOut.push(chunk))
    await new Promise<void>((resolveDone, rejectDone) => {
      spawnProc.once('error', rejectDone)
      spawnProc.once('close', () => resolveDone())
    })
    expect(Buffer.concat(spawnOut).toString('utf8')).toBe('2')
    expect(readReportDir(spawnEpipeDir).gates[0]?.exitCode).toBe(2)
  })

  test('report run redacts secrets from spawn error stderr, summary, and failure excerpt', async () => {
    const dir = join(scratch, 'report-run-spawn-redact')
    const token = 'synthetic-ci-token-987654'
    const res = await runCliAsync(
      ['report', 'run', '--gate', 'probe', '--dir', dir, '--', `/missing/${token}`],
      REPO_ROOT,
      { GITHUB_TOKEN: token },
    )
    expect(res.exitCode).toBe(2)
    expect(res.stderr).toContain('[REDACTED]')
    expect(res.stderr).not.toContain(token)
    const rec = readReportDir(dir).gates[0]
    expect(rec?.status).toBe('failed')
    expect(rec?.summary).toContain('[REDACTED]')
    expect(rec?.summary).not.toContain(token)
    expect(rec?.excerpt).toContain('[REDACTED]')
    expect(rec?.excerpt).not.toContain(token)
  })

  test('report run maintains stdout backpressure across direct child exit with an unread reader', async () => {
    const dir = join(scratch, 'report-run-backpressure')
    const markerFile = join(scratch, 'bp-marker.txt')
    const backpressureFile = join(scratch, 'bp-hit.txt')
    const descendantStartedFile = join(scratch, 'bp-descendant-started.txt')
    const parentExitedFile = join(scratch, 'bp-parent-exited.txt')
    const pidFile = join(scratch, 'bp-descendant.pid')
    const preloadFile = join(scratch, 'bp-preload.mjs')
    writeFileSync(
      preloadFile,
      [
        "import { writeFileSync } from 'node:fs'",
        'const origWrite = process.stdout.write.bind(process.stdout)',
        'let signaled = false',
        'process.stdout.write = (...args) => {',
        '  const ok = origWrite(...args)',
        '  if (!ok && !signaled) {',
        '    signaled = true',
        `    writeFileSync(${JSON.stringify(backpressureFile)}, '1')`,
        '  }',
        '  return ok',
        '}',
      ].join('\n'),
    )
    const descendantCode = `
      const fs = require('node:fs');
      setTimeout(() => {
        fs.writeFileSync(${JSON.stringify(descendantStartedFile)}, '1');
        const chunk = Buffer.from(('a'.repeat(4095) + '\\n').repeat(16));
        for (let i = 0; i < 128; i += 1) {
          try {
            fs.writeSync(1, chunk);
          } catch {
            process.exit(0);
          }
        }
        fs.writeFileSync(${JSON.stringify(markerFile)}, 'done');
      }, 200);
    `
    // Pump 4 KiB lines until the wrapper explicitly signals that process.stdout.write returned
    // false (waitingDrain=true), guaranteeing pre-exit backpressure independent of scheduling.
    const parentCode = `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const line = 'x'.repeat(4095) + '\\n';
      let finished = false;
      function finish() {
        if (finished) return;
        finished = true;
        const child = spawn('node', ['-e', ${JSON.stringify(descendantCode)}], {
          stdio: ['ignore', 'inherit', 'inherit'],
          detached: true,
        });
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
        child.unref();
        fs.writeFileSync(${JSON.stringify(parentExitedFile)}, '1');
        process.exit(0);
      }
      const checkTimer = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(backpressureFile)})) {
          clearInterval(checkTimer);
          finish();
        }
      }, 10);
      function pump() {
        while (!finished) {
          if (fs.existsSync(${JSON.stringify(backpressureFile)})) {
            clearInterval(checkTimer);
            finish();
            return;
          }
          if (!process.stdout.write(line)) {
            process.stdout.once('drain', pump);
            return;
          }
        }
      }
      pump();
    `
    const wrapper = spawn(
      'node',
      [
        '--import',
        preloadFile,
        CLI,
        'report',
        'run',
        '--gate',
        'bp',
        '--dir',
        dir,
        '--',
        'node',
        '-e',
        parentCode,
      ],
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    wrapper.stderr.resume()
    const exitPromise = new Promise<number | null>((resolveExit, rejectExit) => {
      wrapper.once('error', rejectExit)
      wrapper.once('exit', (code) => resolveExit(code))
    })
    try {
      // Wait for pre-exit backpressure, direct child exit, and the descendant entering its 8 MiB
      // write loop before asserting the descendant stays blocked while stdout is unread.
      await waitForFile(backpressureFile, 3_000)
      await waitForFile(parentExitedFile, 3_000)
      await waitForFile(descendantStartedFile, 3_000)
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 250))
      expect(existsSync(markerFile)).toBe(false)

      // Once the reader consumes stdout, backpressure releases and the wrapper exits cleanly.
      wrapper.stdout.resume()
      const exitCode = await exitPromise
      expect(exitCode).toBe(0)
      expect(existsSync(markerFile)).toBe(true)
    } finally {
      wrapper.stdout.destroy()
      wrapper.kill('SIGKILL')
      killPidFile(pidFile)
    }
  })
})

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`)
    await new Promise((resolveTick) => setTimeout(resolveTick, 20))
  }
}

async function waitForRecordCount(dir: string, count: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (readReportDir(dir).gates.length < count) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} gate record(s)`)
    await new Promise((resolveTick) => setTimeout(resolveTick, 20))
  }
}

function killPidFile(pidFile: string): void {
  if (!existsSync(pidFile)) return
  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already exited.
  }
}
