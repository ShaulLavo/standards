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

const SHAS = {
  approved: fixtures.shas.approved,
  commonBase: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  baseTip1: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  baseTip2: 'cccccccccccccccccccccccccccccccccccccccc',
  merge1: 'dddddddddddddddddddddddddddddddddddddddd',
  merge2: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
  mdCommit: 'ffffffffffffffffffffffffffffffffffffffff',
  codeCommit: '1212121212121212121212121212121212121212',
  rogueBranch: '3434343434343434343434343434343434343434',
  blobPr: '5151515151515151515151515151515151515151',
  blobBase1: '5252525252525252525252525252525252525252',
  blobBase2: '5353535353535353535353535353535353535353',
  blobEvil: '5454545454545454545454545454545454545454',
  blobMdPr: '5555555555555555555555555555555555555555',
  blobMdBase: '5656565656565656565656565656565656565656',
  blobMdMerged: '5757575757575757575757575757575757575757',
} as const

interface TestFile {
  readonly filename: string
  readonly status: string
  readonly sha?: string
  readonly previous_filename?: string
}

interface TestCommit {
  readonly sha: string
  readonly parents?: readonly { readonly sha: string }[]
}

const FILE_PR: TestFile = { filename: 'src/pr.ts', status: 'modified', sha: SHAS.blobPr }
const FILE_BASE1: TestFile = { filename: 'src/base.ts', status: 'modified', sha: SHAS.blobBase1 }
const FILE_BASE2: TestFile = { filename: 'src/base2.ts', status: 'added', sha: SHAS.blobBase2 }
const FILE_EVIL: TestFile = { filename: 'src/evil.ts', status: 'added', sha: SHAS.blobEvil }
const FILE_MD: TestFile = { filename: 'docs/notes.markdown', status: 'added', sha: SHAS.blobMdPr }

function commitNode(sha: string, parentShas?: readonly string[]): TestCommit {
  if (parentShas === undefined) return { sha }
  return { sha, parents: parentShas.map((parent) => ({ sha: parent })) }
}

function aheadCompare(
  mergeBaseSha: string | undefined,
  commits: readonly TestCommit[],
  files: readonly TestFile[],
  totalCommits = commits.length,
): Record<string, unknown> {
  return {
    status: 'ahead',
    ahead_by: totalCommits,
    behind_by: 0,
    total_commits: totalCommits,
    ...(mergeBaseSha === undefined ? {} : { merge_base_commit: { sha: mergeBaseSha } }),
    commits,
    files,
  }
}

function divergedCompare(
  mergeBaseSha: string,
  commits: readonly TestCommit[],
  files: readonly TestFile[],
  behindBy = 1,
  totalCommits = commits.length,
): Record<string, unknown> {
  return {
    status: 'diverged',
    ahead_by: totalCommits,
    behind_by: behindBy,
    total_commits: totalCommits,
    merge_base_commit: { sha: mergeBaseSha },
    commits,
    files,
  }
}

function ancestorCompare(sha: string, behindBy = 0): Record<string, unknown> {
  return {
    status: behindBy === 0 ? 'identical' : 'behind',
    ahead_by: 0,
    behind_by: behindBy,
    total_commits: 0,
    merge_base_commit: { sha },
    commits: [],
    files: [],
  }
}

function prObject(head: string, base = 'main'): Record<string, unknown> {
  return { number: 42, state: 'open', draft: false, head: { sha: head }, base: { ref: base } }
}

interface MergeStepSpec {
  readonly baseRef?: string
  readonly mergeSha: string
  readonly firstParent: string
  readonly secondParent: string
  readonly mergeBase: string
  readonly baseFiles: readonly TestFile[]
  readonly prFiles: readonly TestFile[]
  readonly p1ToMFiles?: readonly TestFile[]
  readonly p2ToMFiles?: readonly TestFile[]
  readonly behindBase?: number
}

function mergeStepComparisons(spec: MergeStepSpec): Record<string, unknown> {
  const baseRef = spec.baseRef ?? 'main'
  const secondNode = commitNode(spec.secondParent, [spec.mergeBase])
  const firstNode = commitNode(spec.firstParent, [spec.mergeBase])
  const mergeNode = commitNode(spec.mergeSha, [spec.firstParent, spec.secondParent])
  return {
    [`refs/heads/${baseRef}...${spec.secondParent}`]: ancestorCompare(
      spec.secondParent,
      spec.behindBase ?? 0,
    ),
    [`${spec.firstParent}...${spec.secondParent}`]: divergedCompare(
      spec.mergeBase,
      [secondNode],
      spec.baseFiles,
    ),
    [`${spec.secondParent}...${spec.firstParent}`]: divergedCompare(
      spec.mergeBase,
      [firstNode],
      spec.prFiles,
    ),
    [`${spec.firstParent}...${spec.mergeSha}`]: aheadCompare(
      spec.firstParent,
      [secondNode, mergeNode],
      spec.p1ToMFiles ?? spec.baseFiles,
    ),
    [`${spec.secondParent}...${spec.mergeSha}`]: aheadCompare(
      spec.secondParent,
      [firstNode, mergeNode],
      spec.p2ToMFiles ?? spec.prFiles,
    ),
  }
}

function singleMergeInputs(
  overrides: {
    readonly baseRef?: string
    readonly topCompare?: Record<string, unknown>
    readonly comparisons?: Record<string, unknown>
    readonly p1ToMFiles?: readonly TestFile[]
    readonly p2ToMFiles?: readonly TestFile[]
    readonly baseFiles?: readonly TestFile[]
    readonly prFiles?: readonly TestFile[]
    readonly behindBase?: number
  } = {},
): RawMergeInputs {
  const baseRef = overrides.baseRef ?? 'main'
  const defaultComparisons = mergeStepComparisons({
    baseRef,
    mergeSha: SHAS.merge1,
    firstParent: SHAS.approved,
    secondParent: SHAS.baseTip1,
    mergeBase: SHAS.commonBase,
    baseFiles: overrides.baseFiles ?? [FILE_BASE1],
    prFiles: overrides.prFiles ?? [FILE_PR],
    p1ToMFiles: overrides.p1ToMFiles,
    p2ToMFiles: overrides.p2ToMFiles,
    behindBase: overrides.behindBase,
  })
  const comparisons = { ...defaultComparisons, ...overrides.comparisons }
  const topCompare =
    overrides.topCompare ??
    (comparisons[`${SHAS.approved}...${SHAS.merge1}`] as Record<string, unknown>)
  return buildInputs({
    pullRequest: prObject(SHAS.merge1, baseRef),
    rollupHead: SHAS.merge1,
    compare: topCompare,
    comparisons,
  })
}

function interleavedChainInputs(
  order: 'single-then-merge' | 'merge-then-single',
  singleSha: string,
  singleFile: TestFile,
): RawMergeInputs {
  if (order === 'single-then-merge') {
    const comparisons = {
      [`${SHAS.approved}...${singleSha}`]: aheadCompare(
        SHAS.approved,
        [commitNode(singleSha, [SHAS.approved])],
        [singleFile],
      ),
      ...mergeStepComparisons({
        mergeSha: SHAS.merge1,
        firstParent: singleSha,
        secondParent: SHAS.baseTip1,
        mergeBase: SHAS.commonBase,
        baseFiles: [FILE_BASE1],
        prFiles: [FILE_PR, singleFile],
      }),
    }
    return buildInputs({
      pullRequest: prObject(SHAS.merge1),
      rollupHead: SHAS.merge1,
      compare: aheadCompare(
        SHAS.approved,
        [
          commitNode(singleSha, [SHAS.approved]),
          commitNode(SHAS.baseTip1, [SHAS.commonBase]),
          commitNode(SHAS.merge1, [singleSha, SHAS.baseTip1]),
        ],
        [singleFile, FILE_BASE1],
      ),
      comparisons,
    })
  }
  const comparisons = {
    ...mergeStepComparisons({
      mergeSha: SHAS.merge1,
      firstParent: SHAS.approved,
      secondParent: SHAS.baseTip1,
      mergeBase: SHAS.commonBase,
      baseFiles: [FILE_BASE1],
      prFiles: [FILE_PR],
    }),
    [`${SHAS.merge1}...${singleSha}`]: aheadCompare(
      SHAS.merge1,
      [commitNode(singleSha, [SHAS.merge1])],
      [singleFile],
    ),
  }
  return buildInputs({
    pullRequest: prObject(singleSha),
    rollupHead: singleSha,
    compare: aheadCompare(
      SHAS.approved,
      [
        commitNode(SHAS.baseTip1, [SHAS.commonBase]),
        commitNode(SHAS.merge1, [SHAS.approved, SHAS.baseTip1]),
        commitNode(singleSha, [SHAS.merge1]),
      ],
      [FILE_BASE1, singleFile],
    ),
    comparisons,
  })
}

function cliRoutesForComparisons(
  repo: string,
  head: string,
  baseRef: string,
  topCompare: unknown,
  comparisons: Readonly<Record<string, unknown>>,
): Record<string, MockGhRoute> {
  const encodedBase = encodeURIComponent(baseRef)
  const extra: Record<string, MockGhRoute> = {
    [`api repos/${repo}/pulls/42`]: { stdout: prObject(head, baseRef) },
    [`api repos/${repo}/branches/${encodedBase}/protection/required_status_checks`]: {
      stdout: fixtures.defaults.branchProtectionChecks,
    },
    [`api --paginate --slurp repos/${repo}/rules/branches/${encodedBase}?per_page=100`]: {
      stdout: [[]],
    },
    [`api repos/${repo}/compare/${SHAS.approved}...${head}`]: { stdout: topCompare },
  }
  for (const [key, payload] of Object.entries(comparisons)) {
    const [left = '', right = ''] = key.split('...')
    const route = `api repos/${repo}/compare/${encodeURIComponent(left)}...${encodeURIComponent(right)}`
    if (extra[route] === undefined) extra[route] = { stdout: payload }
  }
  return baseRoutes(repo, 42, head, extra)
}

test('base update: clean 2-parent merge from base after approval allows merge', () => {
  const decision = evaluateMerge(singleMergeInputs())
  expect(decision.verdict).toBe('allow')
  if (decision.verdict === 'allow') {
    expect(decision.head).toBe(SHAS.merge1)
    expect(decision.approvedSha).toBe(SHAS.approved)
    expect(decision.postApprovalSummary).toBe('followed by clean base merge')
  }

  const renamedBase: TestFile = {
    filename: 'src/new.ts',
    previous_filename: 'src/old.ts',
    status: 'renamed',
    sha: SHAS.blobBase2,
  }
  const cleanRename = evaluateMerge(singleMergeInputs({ baseFiles: [renamedBase] }))
  expect(cleanRename.verdict).toBe('allow')

  const conflictingRename = evaluateMerge(
    singleMergeInputs({
      baseFiles: [renamedBase],
      prFiles: [{ filename: 'src/old.ts', status: 'modified', sha: SHAS.blobPr }],
    }),
  )
  expect(conflictingRename.verdict).toBe('refuse')
  if (conflictingRename.verdict === 'refuse') {
    expect(conflictingRename.reasons.join('\n')).toContain('src/old.ts')
    expect(conflictingRename.reasons.join('\n')).toContain('modified on both PR and base branch')
  }
})

test('base update: clean merge from older base commit (status behind) with overlapping Markdown allows merge', () => {
  const decision = evaluateMerge(
    singleMergeInputs({
      behindBase: 4,
      baseFiles: [FILE_BASE1, { filename: 'README.md', status: 'modified', sha: SHAS.blobMdBase }],
      prFiles: [FILE_PR, { filename: 'README.md', status: 'modified', sha: SHAS.blobMdPr }],
      p1ToMFiles: [
        FILE_BASE1,
        { filename: 'README.md', status: 'modified', sha: SHAS.blobMdMerged },
      ],
      p2ToMFiles: [FILE_PR, { filename: 'README.md', status: 'modified', sha: SHAS.blobMdMerged }],
    }),
  )
  expect(decision.verdict).toBe('allow')
})

test('base update: multiple sequential clean base merges allow merge', () => {
  const step1 = mergeStepComparisons({
    mergeSha: SHAS.merge1,
    firstParent: SHAS.approved,
    secondParent: SHAS.baseTip1,
    mergeBase: SHAS.commonBase,
    baseFiles: [FILE_BASE1],
    prFiles: [FILE_PR],
    behindBase: 1,
  })
  const step2 = mergeStepComparisons({
    mergeSha: SHAS.merge2,
    firstParent: SHAS.merge1,
    secondParent: SHAS.baseTip2,
    mergeBase: SHAS.baseTip1,
    baseFiles: [FILE_BASE2],
    prFiles: [FILE_PR],
  })
  const decision = evaluateMerge(
    buildInputs({
      pullRequest: prObject(SHAS.merge2),
      rollupHead: SHAS.merge2,
      compare: aheadCompare(
        SHAS.approved,
        [
          commitNode(SHAS.baseTip1, [SHAS.commonBase]),
          commitNode(SHAS.merge1, [SHAS.approved, SHAS.baseTip1]),
          commitNode(SHAS.baseTip2, [SHAS.baseTip1]),
          commitNode(SHAS.merge2, [SHAS.merge1, SHAS.baseTip2]),
        ],
        [FILE_BASE1, FILE_BASE2],
      ),
      comparisons: { ...step1, ...step2 },
    }),
  )
  expect(decision.verdict).toBe('allow')
  if (decision.verdict === 'allow') {
    expect(decision.postApprovalSummary).toBe('followed by 2 clean base merges')
  }
})

test('base update: Markdown-only commit and clean base merge allow merge in either order', () => {
  for (const order of ['single-then-merge', 'merge-then-single'] as const) {
    const decision = evaluateMerge(interleavedChainInputs(order, SHAS.mdCommit, FILE_MD))
    expect(decision.verdict).toBe('allow')
    if (decision.verdict === 'allow') {
      expect(decision.postApprovalSummary).toBe(
        'followed by clean base merge and Markdown-only commit',
      )
    }
  }
})

test('base update: evil merges hiding edits in untouched, PR, base, dropped-base, or mode-changed files refuse', () => {
  const untouched = evaluateMerge(
    singleMergeInputs({ p1ToMFiles: [FILE_BASE1, FILE_EVIL], p2ToMFiles: [FILE_PR, FILE_EVIL] }),
  )
  expect(untouched.verdict).toBe('refuse')
  if (untouched.verdict === 'refuse') {
    expect(untouched.reasons.join('\n')).toContain('src/evil.ts')
    expect(untouched.reasons.join('\n')).toContain('not introduced by base parent')
  }

  const alteredPr: TestFile = { filename: 'src/pr.ts', status: 'modified', sha: SHAS.blobEvil }
  const sneakedPr = evaluateMerge(
    singleMergeInputs({ p1ToMFiles: [FILE_BASE1, alteredPr], p2ToMFiles: [alteredPr] }),
  )
  expect(sneakedPr.verdict).toBe('refuse')
  if (sneakedPr.verdict === 'refuse') {
    expect(sneakedPr.reasons.join('\n')).toContain('src/pr.ts')
    expect(sneakedPr.reasons.join('\n')).toContain('altered non-Markdown file(s)')
  }

  const alteredBase: TestFile = { filename: 'src/base.ts', status: 'modified', sha: SHAS.blobEvil }
  const sneakedBase = evaluateMerge(
    singleMergeInputs({ p1ToMFiles: [alteredBase], p2ToMFiles: [FILE_PR, alteredBase] }),
  )
  expect(sneakedBase.verdict).toBe('refuse')
  if (sneakedBase.verdict === 'refuse') {
    expect(sneakedBase.reasons.join('\n')).toContain('src/base.ts')
  }

  const droppedBase = evaluateMerge(
    singleMergeInputs({ p1ToMFiles: [], p2ToMFiles: [FILE_PR, FILE_BASE1] }),
  )
  expect(droppedBase.verdict).toBe('refuse')
  if (droppedBase.verdict === 'refuse') {
    expect(droppedBase.reasons.join('\n')).toContain('omits non-Markdown file(s) from base')
    expect(droppedBase.reasons.join('\n')).toContain('src/base.ts')
  }

  const modeChanged = evaluateMerge(
    singleMergeInputs({
      p2ToMFiles: [FILE_PR, { filename: 'src/base.ts', status: 'changed', sha: SHAS.blobBase1 }],
    }),
  )
  expect(modeChanged.verdict).toBe('refuse')
  if (modeChanged.verdict === 'refuse') {
    expect(modeChanged.reasons.join('\n')).toContain('src/base.ts')
  }
})

test('base update: merge commit from non-base branch refuses (diverged, ahead, or 404)', () => {
  const key = `refs/heads/main...${SHAS.baseTip1}`
  const cases: readonly Record<string, unknown>[] = [
    divergedCompare(SHAS.commonBase, [commitNode(SHAS.baseTip1, [SHAS.commonBase])], [FILE_BASE1]),
    aheadCompare(SHAS.commonBase, [commitNode(SHAS.baseTip1, [SHAS.commonBase])], [FILE_BASE1]),
    { status: '404', message: 'No common ancestor between refs/heads/main and tip.' },
  ]
  for (const reachability of cases) {
    const decision = evaluateMerge(singleMergeInputs({ comparisons: { [key]: reachability } }))
    expect(decision.verdict).toBe('refuse')
    if (decision.verdict === 'refuse') {
      expect(decision.reasons.join('\n')).toContain('not reachable from base branch "main"')
    }
  }
})

test('base update: octopus merge, swapped parents, overlapping non-Markdown file, and inconsistent merge base refuse', () => {
  const octopus = evaluateMerge(
    singleMergeInputs({
      topCompare: aheadCompare(
        SHAS.approved,
        [
          commitNode(SHAS.baseTip1, [SHAS.commonBase]),
          commitNode(SHAS.rogueBranch, [SHAS.commonBase]),
          commitNode(SHAS.merge1, [SHAS.approved, SHAS.baseTip1, SHAS.rogueBranch]),
        ],
        [FILE_BASE1],
      ),
    }),
  )
  expect(octopus.verdict).toBe('refuse')
  if (octopus.verdict === 'refuse') expect(octopus.reasons.join('\n')).toContain('has 3 parents')

  const swapped = evaluateMerge(
    singleMergeInputs({
      topCompare: aheadCompare(
        SHAS.approved,
        [
          commitNode(SHAS.baseTip1, [SHAS.commonBase]),
          commitNode(SHAS.merge1, [SHAS.baseTip1, SHAS.approved]),
        ],
        [FILE_BASE1],
      ),
    }),
  )
  expect(swapped.verdict).toBe('refuse')
  if (swapped.verdict === 'refuse') {
    expect(swapped.reasons.join('\n')).toContain('not on the first-parent chain')
  }

  const overlapping = evaluateMerge(
    singleMergeInputs({
      baseFiles: [{ filename: 'src/shared.ts', status: 'modified', sha: SHAS.blobBase1 }],
      prFiles: [{ filename: 'src/shared.ts', status: 'modified', sha: SHAS.blobPr }],
    }),
  )
  expect(overlapping.verdict).toBe('refuse')
  if (overlapping.verdict === 'refuse') {
    expect(overlapping.reasons.join('\n')).toContain('modified on both PR and base branch "main"')
    expect(overlapping.reasons.join('\n')).toContain('src/shared.ts')
  }

  const badMergeBase = evaluateMerge(
    singleMergeInputs({
      comparisons: {
        [`${SHAS.approved}...${SHAS.baseTip1}`]: divergedCompare(
          SHAS.rogueBranch,
          [commitNode(SHAS.baseTip1, [SHAS.rogueBranch])],
          [FILE_BASE1],
        ),
      },
    }),
  )
  expect(badMergeBase.verdict).toBe('refuse')
  if (badMergeBase.verdict === 'refuse') {
    expect(badMergeBase.reasons.join('\n')).toContain('inconsistent merge bases')
  }
})

test('base update: non-Markdown single-parent commit interleaved with base merge refuses in either order', () => {
  for (const order of ['single-then-merge', 'merge-then-single'] as const) {
    const decision = evaluateMerge(interleavedChainInputs(order, SHAS.codeCommit, FILE_EVIL))
    expect(decision.verdict).toBe('refuse')
    if (decision.verdict === 'refuse') {
      expect(decision.reasons.join('\n')).toContain('src/evil.ts')
      expect(decision.reasons.join('\n')).toContain(SHAS.codeCommit)
    }
  }
})

test('base update: rebased branch breaking approved SHA ancestry refuses even when head is a merge', () => {
  const decision = evaluateMerge(
    singleMergeInputs({
      topCompare: divergedCompare(
        SHAS.commonBase,
        [
          commitNode(SHAS.baseTip1, [SHAS.commonBase]),
          commitNode(SHAS.merge1, [SHAS.rogueBranch, SHAS.baseTip1]),
        ],
        [FILE_BASE1],
      ),
    }),
  )
  expect(decision.verdict).toBe('refuse')
  if (decision.verdict === 'refuse') {
    expect(decision.reasons.join('\n')).toContain('is not an ancestor of head')
    expect(decision.reasons.join('\n')).toContain('diverged')
  }
})

test('base update: truncated or missing merge proof metadata fails closed as invalid', () => {
  const baseInputs = singleMergeInputs()
  const missingMap = evaluateMerge({ ...baseInputs, comparisons: undefined })
  expect(missingMap.verdict).toBe('invalid')
  if (missingMap.verdict === 'invalid') {
    expect(missingMap.errors.join('\n')).toContain('missing comparisons map')
  }

  const manyFiles = Array.from({ length: 300 }, (_, index) => ({
    filename: `src/file-${index}.ts`,
    status: 'modified',
    sha: SHAS.blobBase1,
  }))
  const truncatedFiles = evaluateMerge(singleMergeInputs({ p1ToMFiles: manyFiles }))
  expect(truncatedFiles.verdict).toBe('invalid')
  if (truncatedFiles.verdict === 'invalid') {
    expect(truncatedFiles.errors.join('\n')).toContain('300 files')
  }

  const truncatedCommits = evaluateMerge(
    singleMergeInputs({
      comparisons: {
        [`${SHAS.approved}...${SHAS.baseTip1}`]: divergedCompare(
          SHAS.commonBase,
          [commitNode(SHAS.baseTip1, [SHAS.commonBase])],
          [FILE_BASE1],
          1,
          260,
        ),
      },
    }),
  )
  expect(truncatedCommits.verdict).toBe('invalid')
  if (truncatedCommits.verdict === 'invalid') {
    expect(truncatedCommits.errors.join('\n')).toContain('250 commits')
  }

  const missingParents = evaluateMerge(
    singleMergeInputs({
      topCompare: aheadCompare(
        SHAS.approved,
        [commitNode(SHAS.baseTip1, [SHAS.commonBase]), commitNode(SHAS.merge1)],
        [FILE_BASE1],
      ),
    }),
  )
  expect(missingParents.verdict).toBe('invalid')
  if (missingParents.verdict === 'invalid') {
    expect(missingParents.errors.join('\n')).toContain('missing parents metadata')
  }

  const missingFileSha = evaluateMerge(
    singleMergeInputs({ p1ToMFiles: [{ filename: 'src/base.ts', status: 'modified' }] }),
  )
  expect(missingFileSha.verdict).toBe('invalid')
  if (missingFileSha.verdict === 'invalid') {
    expect(missingFileSha.errors.join('\n')).toContain('.sha must be a 40-character hex SHA')
  }
})

test('CLI allows clean base merge on slash-named base branch and prints post-approval summary', () => {
  const fixture = singleMergeInputs({ baseRef: 'release/1.0' })
  const routes = cliRoutesForComparisons(
    'example/widget',
    SHAS.merge1,
    'release/1.0',
    fixture.compare,
    fixture.comparisons as Record<string, unknown>,
  )
  const run = runMergeCli(
    'clean-base-merge',
    ['42', '--repo', 'example/widget', '--dry-run'],
    routes,
  )
  expect(run.exitCode).toBe(0)
  expect(run.stdout).toContain(`approved @ ${SHAS.approved}, followed by clean base merge`)
  expect(run.stdout).toContain(
    `dry-run: gh pr merge 42 --repo example/widget --squash --match-head-commit ${SHAS.merge1}`,
  )
  const topCompareCalls = run.calls.filter(
    (call) =>
      call.join(' ') === `api repos/example/widget/compare/${SHAS.approved}...${SHAS.merge1}`,
  )
  expect(topCompareCalls).toHaveLength(1)
})

test('CLI allows clean base merge plus Markdown-only commit and prints combined summary', () => {
  const fixture = interleavedChainInputs('merge-then-single', SHAS.mdCommit, FILE_MD)
  const routes = cliRoutesForComparisons(
    'example/widget',
    SHAS.mdCommit,
    'main',
    fixture.compare,
    fixture.comparisons as Record<string, unknown>,
  )
  const run = runMergeCli(
    'base-merge-plus-md',
    ['42', '--repo', 'example/widget', '--dry-run'],
    routes,
  )
  expect(run.exitCode).toBe(0)
  expect(run.stdout).toContain(
    `approved @ ${SHAS.approved}, followed by clean base merge and Markdown-only commit`,
  )
})

test('CLI refuses (exit 1) evil base merge and never calls gh pr merge', () => {
  const fixture = singleMergeInputs({
    p1ToMFiles: [FILE_BASE1, FILE_EVIL],
    p2ToMFiles: [FILE_PR, FILE_EVIL],
  })
  const routes = cliRoutesForComparisons(
    'example/widget',
    SHAS.merge1,
    'main',
    fixture.compare,
    fixture.comparisons as Record<string, unknown>,
  )
  const run = runMergeCli('evil-base-merge', ['42', '--repo', 'example/widget'], routes)
  expect(run.exitCode).toBe(1)
  expect(run.stderr).toContain('src/evil.ts')
  expect(run.calls.some((call) => call[0] === 'pr' && call[1] === 'merge')).toBe(false)
})
