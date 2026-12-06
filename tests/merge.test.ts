import { afterAll, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { evaluateMerge, type RawMergeInputs } from '../src/merge/guard.ts'

const CLI = resolve(import.meta.dir, '../dist/cli.js')
const RECORDED_PATH = join(import.meta.dir, 'merge/recorded.json')
const scratch = mkdtempSync(join(tmpdir(), 'standards-merge-'))

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

interface ExpectedDecision {
  readonly verdict: 'allow' | 'refuse' | 'invalid'
  readonly head?: string
  readonly approvedSha?: string
  readonly requiredChecks?: readonly string[]
  readonly contains?: readonly string[]
}

interface CaseOverrides extends Partial<RawMergeInputs> {
  readonly rollupHead?: string
  readonly rollupNodes?: readonly unknown[]
  readonly rollupHasNextPage?: boolean
}

interface RecordedCase {
  readonly name: string
  readonly overrides: CaseOverrides
  readonly expect: ExpectedDecision
}

interface RecordedFixtures {
  readonly shas: { readonly approved: string; readonly head: string; readonly other: string }
  readonly defaults: RawMergeInputs
  readonly cases: readonly RecordedCase[]
}

const fixtures = JSON.parse(readFileSync(RECORDED_PATH, 'utf8')) as RecordedFixtures

function rollupPage(
  oid: string,
  nodes: readonly unknown[],
  hasNextPage = false,
): Record<string, unknown> {
  return {
    data: {
      repository: {
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  oid,
                  statusCheckRollup: {
                    state: 'SUCCESS',
                    contexts: {
                      pageInfo: { hasNextPage, endCursor: 'MQ' },
                      nodes,
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
  }
}

function defaultRollupNodes(): readonly unknown[] {
  const page = fixtures.defaults.statusCheckRollup as {
    data: {
      repository: {
        pullRequest: {
          commits: {
            nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: unknown[] } } } }]
          }
        }
      }
    }
  }
  return page.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.nodes
}

function buildInputs(overrides: CaseOverrides): RawMergeInputs {
  const { rollupHead, rollupNodes, rollupHasNextPage, ...rest } = overrides
  const statusCheckRollup =
    rest.statusCheckRollup ??
    (rollupHead !== undefined || rollupNodes !== undefined || rollupHasNextPage !== undefined
      ? rollupPage(
          rollupHead ?? fixtures.shas.approved,
          rollupNodes ?? defaultRollupNodes(),
          rollupHasNextPage ?? false,
        )
      : fixtures.defaults.statusCheckRollup)
  return { ...fixtures.defaults, ...rest, statusCheckRollup }
}

for (const entry of fixtures.cases) {
  test(`recorded fixture: ${entry.name}`, () => {
    const decision = evaluateMerge(buildInputs(entry.overrides))
    expect(decision.verdict).toBe(entry.expect.verdict)
    if (decision.verdict === 'allow') {
      if (entry.expect.head !== undefined) expect(decision.head).toBe(entry.expect.head)
      if (entry.expect.approvedSha !== undefined)
        expect(decision.approvedSha).toBe(entry.expect.approvedSha)
      if (entry.expect.requiredChecks !== undefined) {
        expect(decision.requiredChecks).toEqual(entry.expect.requiredChecks)
      }
      return
    }
    const text =
      decision.verdict === 'refuse' ? decision.reasons.join('\n') : decision.errors.join('\n')
    for (const needle of entry.expect.contains ?? []) {
      expect(text).toContain(needle)
    }
  })
}

test('recorded fixture: compare response hitting 300-file cap fails closed as invalid', () => {
  const manyFiles = Array.from({ length: 300 }, (_, index) => ({
    filename: `docs/page-${index}.md`,
    status: 'modified',
  }))
  const decision = evaluateMerge(
    buildInputs({
      pullRequest: {
        number: 42,
        state: 'open',
        draft: false,
        head: { sha: fixtures.shas.head },
        base: { ref: 'main' },
      },
      rollupHead: fixtures.shas.head,
      compare: {
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        total_commits: 1,
        commits: [{ sha: fixtures.shas.head }],
        files: manyFiles,
      },
    }),
  )
  expect(decision.verdict).toBe('invalid')
  if (decision.verdict === 'invalid') {
    expect(decision.errors.join('\n')).toContain('300 files')
  }
})

interface MockGhRoute {
  readonly exitCode?: number
  readonly stdout?: unknown
  readonly stderr?: string
}

interface CliRun {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly calls: readonly (readonly string[])[]
}

/** Runs the built CLI against a fake `gh` script that serves recorded JSON responses and logs every call. */
function runMergeCli(
  name: string,
  args: readonly string[],
  routes: Readonly<Record<string, MockGhRoute>>,
): CliRun {
  const binDir = mkdtempSync(join(scratch, `${name}-`))
  const routesFile = join(binDir, 'routes.json')
  const logFile = join(binDir, 'calls.jsonl')
  writeFileSync(routesFile, JSON.stringify(routes))
  const fakeGh = join(binDir, 'gh')
  writeFileSync(
    fakeGh,
    `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n')
const routes = JSON.parse(fs.readFileSync(${JSON.stringify(routesFile)}, 'utf8'))
const key = args[0] === 'api' && args[1] === 'graphql'
  ? (args.join(' ').includes('reviews(first:') ? 'api graphql reviews' : 'api graphql rollup')
  : args.join(' ')
const route = routes[key]
if (!route) {
  process.stderr.write('unexpected gh call: ' + key + '\\n')
  process.exit(99)
}
if (route.stdout !== undefined) {
  process.stdout.write(typeof route.stdout === 'string' ? route.stdout : JSON.stringify(route.stdout))
}
if (route.stderr) process.stderr.write(route.stderr)
process.exit(route.exitCode ?? 0)
`,
  )
  chmodSync(fakeGh, 0o755)
  const result = Bun.spawnSync(['node', CLI, 'merge'].concat(args), {
    cwd: binDir,
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      HOME: binDir,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    calls: readCalls(logFile),
  }
}

function readCalls(logFile: string): string[][] {
  try {
    return readFileSync(logFile, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as string[])
  } catch {
    return []
  }
}

function baseRoutes(
  repo: string,
  pr: number,
  head: string,
  overrides: Readonly<Record<string, MockGhRoute>> = {},
): Record<string, MockGhRoute> {
  return {
    'repo view --json nameWithOwner': { stdout: { nameWithOwner: repo } },
    [`api repos/${repo}/pulls/${pr}`]: {
      stdout: {
        number: pr,
        state: 'open',
        draft: false,
        head: { sha: head },
        base: { ref: 'main' },
      },
    },
    'api graphql reviews': {
      stdout: [fixtures.defaults.reviews],
    },
    [`api --paginate --slurp repos/${repo}/issues/${pr}/comments?per_page=100`]: {
      stdout: [[]],
    },
    [`api repos/${repo}/collaborators/maintainer/permission`]: {
      stdout: { permission: 'admin' },
    },
    [`api repos/${repo}/branches/main/protection/required_status_checks`]: {
      stdout: fixtures.defaults.branchProtectionChecks,
    },
    [`api --paginate --slurp repos/${repo}/rules/branches/main?per_page=100`]: {
      stdout: [[]],
    },
    'api graphql rollup': {
      stdout: [rollupPage(head, defaultRollupNodes())],
    },
    ...overrides,
  }
}

test('CLI executes gh pr merge --squash --match-head-commit <head> when all rules pass', () => {
  const head = fixtures.shas.approved
  const routes = baseRoutes('example/widget', 42, head, {
    [`pr merge 42 --squash --match-head-commit ${head}`]: { stdout: 'Merged PR #42\n' },
  })
  const run = runMergeCli('allow-merge', ['42'], routes)
  expect(run.exitCode).toBe(0)
  expect(run.stdout).toContain(`Running: gh pr merge 42 --squash --match-head-commit ${head}`)
  expect(run.calls).toContainEqual(['pr', 'merge', '42', '--squash', '--match-head-commit', head])
})

test('CLI --dry-run with --repo prints exact gh pr merge command without executing it', () => {
  const head = fixtures.shas.approved
  const routes = baseRoutes('example/widget', 42, head)
  const run = runMergeCli('dry-run', ['42', '--repo', 'example/widget', '--dry-run'], routes)
  expect(run.exitCode).toBe(0)
  expect(run.stdout).toContain(
    `dry-run: gh pr merge 42 --repo example/widget --squash --match-head-commit ${head}`,
  )
  expect(run.calls.some((call) => call[0] === 'pr' && call[1] === 'merge')).toBe(false)
})

test('CLI handles branch protection 404 cleanly when rulesets define required checks', () => {
  const head = fixtures.shas.approved
  const routes = baseRoutes('example/widget', 42, head, {
    'api repos/example/widget/branches/main/protection/required_status_checks': {
      exitCode: 1,
      stdout: { message: 'Branch not protected', status: '404' },
      stderr: 'gh: Branch not protected (HTTP 404)\n',
    },
    'api --paginate --slurp repos/example/widget/rules/branches/main?per_page=100': {
      stdout: [
        [
          {
            type: 'required_status_checks',
            parameters: {
              required_status_checks: [{ context: 'check / check', integration_id: 15368 }],
            },
          },
        ],
      ],
    },
  })
  const run = runMergeCli('rulesets-only', ['42', '--repo', 'example/widget', '--dry-run'], routes)
  expect(run.exitCode).toBe(0)
  expect(run.stdout).toContain('passed merge guard')
})

test('CLI refuses (exit 1) and never calls gh pr merge on a merge-queue base branch', () => {
  const head = fixtures.shas.approved
  const routes = baseRoutes('example/widget', 42, head, {
    'api --paginate --slurp repos/example/widget/rules/branches/main?per_page=100': {
      stdout: [[{ type: 'merge_queue', parameters: { merge_method: 'SQUASH' } }]],
    },
  })
  const run = runMergeCli('merge-queue', ['42', '--repo', 'example/widget'], routes)
  expect(run.exitCode).toBe(1)
  expect(run.stderr).toContain('uses a merge queue')
  expect(run.calls.some((call) => call[0] === 'pr' && call[1] === 'merge')).toBe(false)
})

test('CLI fails closed (exit 2) when collaborator permission lookup fails', () => {
  const head = fixtures.shas.approved
  const routes = baseRoutes('example/widget', 42, head, {
    'api repos/example/widget/collaborators/maintainer/permission': {
      exitCode: 1,
      stdout: { message: 'Must have push access to view repository collaborators.', status: '403' },
      stderr: 'gh: Must have push access to view repository collaborators. (HTTP 403)\n',
    },
  })
  const run = runMergeCli('perm-403', ['42', '--repo', 'example/widget', '--dry-run'], routes)
  expect(run.exitCode).toBe(2)
  expect(run.stderr).toContain('collaborators/maintainer/permission failed')
})

test('CLI fails closed (exit 2) when branch protection returns HTTP 403', () => {
  const head = fixtures.shas.approved
  const routes = baseRoutes('example/widget', 42, head, {
    'api repos/example/widget/branches/main/protection/required_status_checks': {
      exitCode: 1,
      stdout: { message: 'Must have admin rights to Repository.', status: '403' },
      stderr: 'gh: Must have admin rights to Repository. (HTTP 403)\n',
    },
  })
  const run = runMergeCli('protection-403', ['42', '--repo', 'example/widget', '--dry-run'], routes)
  expect(run.exitCode).toBe(2)
  expect(run.stderr).toContain('Must have admin rights to Repository.')
})

test('CLI refuses (exit 1) and never calls gh pr merge on code commit after approval', () => {
  const approved = fixtures.shas.approved
  const head = fixtures.shas.head
  const routes = baseRoutes('example/widget', 42, head, {
    [`api repos/example/widget/compare/${approved}...${head}`]: {
      stdout: {
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        total_commits: 1,
        merge_base_commit: { sha: approved },
        commits: [{ sha: head }],
        files: [{ filename: 'src/change.ts', status: 'modified' }],
      },
    },
  })
  const run = runMergeCli('code-after-approval', ['42', '--repo', 'example/widget'], routes)
  expect(run.exitCode).toBe(1)
  expect(run.stderr).toContain('non-Markdown files changed')
  expect(run.stderr).toContain('src/change.ts')
  expect(run.calls.some((call) => call[0] === 'pr' && call[1] === 'merge')).toBe(false)
})

test('CLI fails closed (exit 2) on malformed JSON from gh api', () => {
  const head = fixtures.shas.approved
  const routes = baseRoutes('example/widget', 42, head, {
    'api repos/example/widget/pulls/42': { stdout: '{truncated' },
  })
  const run = runMergeCli('malformed-json', ['42', '--repo', 'example/widget'], routes)
  expect(run.exitCode).toBe(2)
  expect(run.stderr).toContain('truncated or malformed JSON')
})

test('CLI fails closed (exit 2) when gh pr merge aborts on head mismatch', () => {
  const head = fixtures.shas.approved
  const routes = baseRoutes('example/widget', 42, head, {
    [`pr merge 42 --repo example/widget --squash --match-head-commit ${head}`]: {
      exitCode: 1,
      stderr: 'Pull Request head commit did not match\n',
    },
  })
  const run = runMergeCli('merge-race', ['42', '--repo', 'example/widget'], routes)
  expect(run.exitCode).toBe(2)
  expect(run.stderr).toContain('gh pr merge failed')
  expect(run.stderr).toContain('head commit did not match')
})
