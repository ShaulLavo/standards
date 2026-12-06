import { afterAll, describe, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseCandidateVerdicts } from '../src/merge/verdicts.ts'
import {
  capExcerpt,
  escapeTableCell,
  fencedCodeBlock,
  formatDuration,
  markerComment,
  readReportDir,
  renderReport,
  type GateRecord,
  type SectionRecord,
} from '../src/report.ts'
import { isolatedPath } from './harness/case.ts'

const REPO_ROOT = resolve(import.meta.dir, '..')
const CLI = join(REPO_ROOT, 'dist/cli.js')
const scratch = mkdtempSync(join(tmpdir(), 'standards-report-'))
const HEAD_SHA = '1234567890abcdef1234567890abcdef12345678'

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

interface CliRun {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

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
  return new Promise((resolveRun) => {
    execFile(
      'node',
      [CLI].concat(args),
      {
        cwd,
        env: { PATH: isolatedPath(), HOME: scratch, LANG: 'C.UTF-8', ...extraEnv },
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        resolveRun({ exitCode: execExitCode(error), stdout, stderr })
      },
    )
  })
}

function execExitCode(error: { readonly code?: string | number | null } | null): number {
  if (!error) return 0
  if (typeof error.code === 'number') return error.code
  return 1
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
}

interface MockGitHubOptions {
  readonly pages?: readonly (readonly MockComment[])[]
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

function respondListComments(url: URL, res: ServerResponse, ctx: MockContext): void {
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

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
    req.on('error', rejectBody)
  })
}

function parseJsonOrRaw(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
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
    expect(loaded.gates[0]?.summary).toContain('no findings')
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
    expect(loaded.gates[2]?.summary).toContain('checks passed')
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
    expect(markdown).toContain('## CI Failed')
    expect(markdown).toContain('`oxfmt`')
    expect(markdown).toContain('requires @shaulavo/standards >= 99.0.0')
  })
})

describe('report rendering, escaping, excerpts, sections, and Verdict safety', () => {
  test('renders passed run, table escaping, failure excerpts with safe fences, and custom sections', () => {
    const gates: GateRecord[] = [
      {
        kind: 'gate',
        gate: 'oxlint',
        status: 'pass',
        exitCode: 0,
        durationMs: 420,
        timestamp: 1000,
        summary: 'checked 12 files | line1\nline2',
      },
      {
        kind: 'gate',
        gate: 'tsc',
        status: 'findings',
        exitCode: 1,
        durationMs: 2450,
        timestamp: 2000,
        summary: 'checked 12 files and found 1 problem',
        excerpt: 'src/a.ts:1:1 - error\n```ts\nconst x = 1\n```\n````\nend',
      },
    ]
    const sections: SectionRecord[] = [
      {
        kind: 'section',
        id: 'size',
        title: 'Artifact size',
        status: 'info',
        order: 20,
        markdown: '| Bundle | Delta |\n| --- | --- |\n| dist/cli.js | +1.2 kB |',
      },
      {
        kind: 'section',
        id: 'cccc',
        title: 'Code quality',
        status: 'pass',
        order: 10,
        markdown:
          'All metrics within baseline.\n\nVerdict: APPROVE @ 1234567890abcdef1234567890abcdef12345678',
      },
    ]

    const dir = join(scratch, 'render-sections')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '01-gate.json'), JSON.stringify(gates[0]))
    writeFileSync(join(dir, '02-gate.json'), JSON.stringify(gates[1]))
    writeFileSync(join(dir, '03-size.json'), JSON.stringify(sections[0]))
    writeFileSync(join(dir, '04-cccc.json'), JSON.stringify(sections[1]))
    writeFileSync(join(dir, '05-corrupt.json'), '{not valid json')

    const loaded = readReportDir(dir)
    expect(loaded.invalid).toHaveLength(1)
    expect(loaded.sections.map((section) => section.id)).toEqual(['cccc', 'size'])

    const rendered = renderReport({
      status: 'failure',
      marker: 'check',
      gates: loaded.gates,
      sections: loaded.sections,
      invalid: loaded.invalid,
      sha: HEAD_SHA,
      repo: 'example/widget',
      serverUrl: 'https://github.com',
      runUrl: 'https://github.com/example/widget/actions/runs/999',
    })

    expect(rendered.startsWith(`${markerComment('check')}\n`)).toBe(true)
    expect(rendered).toContain('## CI Failed')
    expect(rendered).toContain(
      `Commit [\`1234567\`](https://github.com/example/widget/commit/${HEAD_SHA})`,
    )
    expect(rendered).toContain('[Workflow run](https://github.com/example/widget/actions/runs/999)')
    expect(rendered).toContain('| `oxlint` | Pass | checked 12 files \\| line1 line2 | 420ms |')
    expect(rendered).toContain('| `tsc` | Findings | checked 12 files and found 1 problem | 2.5s |')
    expect(rendered).toContain('<details>\n<summary>Failure output: tsc (Findings)</summary>')
    expect(rendered).toContain('`````text\n')
    expect(rendered.indexOf('### Code quality (Pass)')).toBeLessThan(
      rendered.indexOf('### Artifact size'),
    )
    expect(rendered).toContain('### Invalid report records')
    expect(rendered).toContain('05-corrupt.json')

    // Never emit a top-level Verdict: line, and verify with the real merge-guard verdict parser.
    for (const line of rendered.split('\n')) {
      expect(line).not.toMatch(/^Verdict:/i)
    }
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
      sections: [],
      invalid: [],
      runUrl: 'https://github.com/example/widget/actions/runs/55',
    })
    expect(rendered).toContain('## CI Failed')
    expect(rendered).toContain('non-standards step')
    expect(rendered).toContain('https://github.com/example/widget/actions/runs/55')

    const emptyFailed = renderReport({
      status: 'failure',
      marker: 'check',
      gates: [],
      sections: [],
      invalid: [],
      runUrl: 'https://github.com/example/widget/actions/runs/56',
    })
    expect(emptyFailed).toContain('## CI Failed')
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
    expect(escapeTableCell('a | b\nc\nd')).toBe('a \\| b c d')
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
      expect(mock.requests).toHaveLength(2)
      expect(mock.requests[0]).toMatchObject({
        method: 'GET',
        url: '/repos/example/widget/issues/42/comments?per_page=100',
        authorization: 'Bearer ghs_test_secret_token',
      })
      expect(mock.requests[1]).toMatchObject({
        method: 'POST',
        url: '/repos/example/widget/issues/42/comments',
      })
      const postedPayload = mock.requests[1]?.body
      const postedBody =
        typeof postedPayload === 'object' &&
        postedPayload !== null &&
        'body' in postedPayload &&
        typeof postedPayload.body === 'string'
          ? postedPayload.body
          : ''
      expect(postedBody).toContain(markerComment('check'))
      expect(postedBody).toContain('## CI Passed')
      expect(postedBody).toContain('`oxlint`')
      expect(readFileSync(summaryFile, 'utf8')).toBe(postedBody)
    } finally {
      await mock.close()
    }
  })

  test('updates the latest existing sticky comment in place across paginated responses', async () => {
    const mock = await startMockGitHub({
      pages: [
        [
          { id: 101, body: `${markerComment('check')}\nold report` },
          { id: 102, body: 'human discussion' },
        ],
        [
          { id: 201, body: `${markerComment('other')}\ndifferent marker` },
          { id: 205, body: `${markerComment('check')}\nnewer report` },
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
      expect(mock.requests).toHaveLength(3)
      expect(mock.requests[0]?.url).toBe('/repos/example/widget/issues/42/comments?per_page=100')
      expect(mock.requests[1]?.url).toBe(
        '/repos/example/widget/issues/42/comments?per_page=100&page=2',
      )
      expect(mock.requests[2]).toMatchObject({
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
      expect(readFileSync(forkSummary, 'utf8')).toContain('## CI Passed')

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
        ['report', '--status', 'success', '--comment', '--repo', 'example/widget', '--pr', '42'],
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
