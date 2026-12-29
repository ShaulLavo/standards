import { afterAll, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { inspectPostApprovalHistory } from '../src/merge/git.ts'
import { evaluateMerge, type RawMergeInputs } from '../src/merge/guard.ts'

const CLI = resolve(import.meta.dir, '../dist/cli.js')
const RECORDED_PATH = join(import.meta.dir, 'merge/recorded.json')
const REAL_GIT = Bun.which('git') ?? 'git'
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

function reviewForSha(sha: string): Record<string, unknown> {
  return {
    data: {
      repository: {
        pullRequest: {
          reviews: {
            pageInfo: { hasNextPage: false, endCursor: 'MQ' },
            nodes: [
              {
                databaseId: 101,
                state: 'COMMENTED',
                authorAssociation: 'OWNER',
                submittedAt: '2026-12-06T10:00:00Z',
                lastEditedAt: null,
                author: { login: 'maintainer' },
                commit: null,
                body: `Looks good.\n\nVerdict: APPROVE @ ${sha}\n`,
              },
            ],
          },
        },
      },
    },
  }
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

test('pure guard rejects malformed, cyclic, broken-linkage, or mode-violating history', () => {
  const approved = fixtures.shas.approved
  const head = fixtures.shas.head
  const baseSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const pr = { number: 42, state: 'open', draft: false, head: { sha: head }, base: { ref: 'main' } }

  const badMode = evaluateMerge(
    buildInputs({
      pullRequest: pr,
      rollupHead: head,
      postApprovalHistory: {
        kind: 'chain',
        baseSha,
        steps: [
          {
            kind: 'single',
            sha: head,
            parent: approved,
            changes: [{ path: 'README.md', oldMode: '100644', newMode: '120000' }],
          },
        ],
      },
    }),
  )
  expect(badMode.verdict).toBe('refuse')
  if (badMode.verdict === 'refuse') {
    expect(badMode.reasons.join('\n')).toContain('non-regular file mode')
    expect(badMode.reasons.join('\n')).toContain('README.md')
  }

  const brokenLinkage = evaluateMerge(
    buildInputs({
      pullRequest: pr,
      rollupHead: head,
      postApprovalHistory: {
        kind: 'chain',
        baseSha,
        steps: [
          {
            kind: 'single',
            sha: head,
            parent: fixtures.shas.other,
            changes: [{ path: 'README.md', oldMode: '100644', newMode: '100644' }],
          },
        ],
      },
    }),
  )
  expect(brokenLinkage.verdict).toBe('invalid')
  if (brokenLinkage.verdict === 'invalid') {
    expect(brokenLinkage.errors.join('\n')).toContain('expected first parent')
  }

  const missingExpectedTree = evaluateMerge(
    buildInputs({
      pullRequest: pr,
      rollupHead: head,
      postApprovalHistory: {
        kind: 'chain',
        baseSha,
        steps: [
          {
            kind: 'merge',
            sha: head,
            firstParent: approved,
            secondParent: baseSha,
            secondParentReachableFromBase: true,
            mergeTreeStatus: 'clean',
            actualTree: baseSha,
          },
        ],
      },
    }),
  )
  expect(missingExpectedTree.verdict).toBe('invalid')
  if (missingExpectedTree.verdict === 'invalid') {
    expect(missingExpectedTree.errors.join('\n')).toContain('expectedTree')
  }
})

/** Lightweight real Git repository harness for testing merge-tree and diff-tree verification. */
class TestGitRepo {
  readonly workDir: string
  readonly bareDir: string

  constructor(name: string) {
    const root = mkdtempSync(join(scratch, `git-${name}-`))
    this.workDir = join(root, 'work')
    this.bareDir = join(root, 'origin.git')
    mkdirSync(this.workDir, { recursive: true })
    this.git(['init', '-q'], this.workDir)
    this.git(['config', 'user.email', 'test@example.com'])
    this.git(['config', 'user.name', 'Test User'])
    this.git(['config', 'commit.gpgsign', 'false'])
    this.git(['init', '--bare', '-q', this.bareDir], root)
    this.git(['config', 'uploadpack.allowFilter', 'true'], this.bareDir)
    this.git(['config', 'uploadpack.allowAnySHA1InWant', 'true'], this.bareDir)
    this.git(['remote', 'add', 'origin', this.bareDir])
  }

  git(args: readonly string[], cwd = this.workDir): string {
    const run = Bun.spawnSync([REAL_GIT].concat(args), {
      cwd,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (run.exitCode !== 0) {
      throw new Error(
        `git ${args.join(' ')} failed (${run.exitCode}): ${run.stderr.toString()}${run.stdout.toString()}`,
      )
    }
    return run.stdout.toString().trim()
  }

  write(relPath: string, content: string, mode?: number): void {
    const abs = join(this.workDir, relPath)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
    if (mode !== undefined) chmodSync(abs, mode)
  }

  symlink(relPath: string, target: string): void {
    const abs = join(this.workDir, relPath)
    mkdirSync(dirname(abs), { recursive: true })
    rmSync(abs, { force: true })
    symlinkSync(target, abs)
  }

  commitAll(message: string): string {
    this.git(['add', '-A'])
    this.git(['commit', '-q', '-m', message])
    return this.revParse('HEAD')
  }

  revParse(ref: string): string {
    return this.git(['rev-parse', ref])
  }

  pushAll(): void {
    this.git(['push', '-q', '--all', 'origin'])
  }
}

async function evaluateRealRepo(
  repo: TestGitRepo,
  approvedSha: string,
  head: string,
  baseSha: string,
  baseRef = 'main',
) {
  const history = await inspectPostApprovalHistory(repo.workDir, { approvedSha, head, baseSha })
  return evaluateMerge(
    buildInputs({
      pullRequest: {
        number: 42,
        state: 'open',
        draft: false,
        head: { sha: head },
        base: { ref: baseRef },
      },
      reviews: reviewForSha(approvedSha),
      rollupHead: head,
      postApprovalHistory: history,
    }),
  )
}

function setupBaseAndPr(name: string): {
  readonly repo: TestGitRepo
  readonly approved: string
  readonly baseTip: string
} {
  const repo = new TestGitRepo(name)
  repo.write('src/app.ts', 'line1\nline2\nline3\nline4\nline5\n')
  repo.write('README.md', '# Widget\n\nline1\nline2\nline3\n')
  repo.commitAll('initial')
  repo.git(['branch', '-M', 'main'])

  repo.git(['checkout', '-q', '-b', 'feat'])
  repo.write('src/pr.ts', 'export const pr = 1\n')
  const approved = repo.commitAll('pr feature')

  repo.git(['checkout', '-q', 'main'])
  repo.write('src/base.ts', 'export const base = 1\n')
  const baseTip = repo.commitAll('base update')

  repo.git(['checkout', '-q', 'feat'])
  return { repo, approved, baseTip }
}

async function mergeMainAndEvaluate(repo: TestGitRepo, approved: string, baseTip: string) {
  repo.git(['checkout', '-q', 'feat'])
  repo.git(['merge', '-q', '--no-edit', 'main'])
  return evaluateRealRepo(repo, approved, repo.revParse('HEAD'), baseTip)
}

test('real git: clean disjoint base merge allows merge and binds verifiedBaseSha', async () => {
  const { repo, approved, baseTip } = setupBaseAndPr('clean-disjoint')
  const decision = await mergeMainAndEvaluate(repo, approved, baseTip)
  expect(decision.verdict).toBe('allow')
  if (decision.verdict === 'allow') {
    expect(decision.approvedSha).toBe(approved)
    expect(decision.head).toBe(repo.revParse('HEAD'))
    expect(decision.verifiedBaseSha).toBe(baseTip)
    expect(decision.postApprovalSummary).toBe('followed by clean base merge')
  }
})

test('real git: clean 3-way same-file base merge allows merge', async () => {
  const repo = new TestGitRepo('clean-3way')
  repo.write('src/app.ts', 'a\nb\nc\nd\ne\nf\ng\n')
  repo.commitAll('init')
  repo.git(['branch', '-M', 'main'])

  repo.git(['checkout', '-q', '-b', 'feat'])
  repo.write('src/app.ts', 'a-pr\nb\nc\nd\ne\nf\ng\n')
  const approved = repo.commitAll('pr top edit')

  repo.git(['checkout', '-q', 'main'])
  repo.write('src/app.ts', 'a\nb\nc\nd\ne\nf\ng-base\n')
  const baseTip = repo.commitAll('base bottom edit')

  const decision = await mergeMainAndEvaluate(repo, approved, baseTip)
  expect(decision.verdict).toBe('allow')
})

test('real git: clean base merge preserving mode-only executable change and symlink allows merge', async () => {
  const repo = new TestGitRepo('mode-and-symlink')
  repo.write('scripts/run.sh', '#!/bin/sh\necho hi\n', 0o644)
  repo.commitAll('init')
  repo.git(['branch', '-M', 'main'])

  repo.git(['checkout', '-q', '-b', 'feat'])
  repo.write('src/pr.ts', 'export const pr = 1\n')
  const approved = repo.commitAll('pr work')

  repo.git(['checkout', '-q', 'main'])
  chmodSync(join(repo.workDir, 'scripts/run.sh'), 0o755)
  repo.symlink('scripts/latest.sh', 'run.sh')
  const baseTip = repo.commitAll('base mode-only + symlink')
  expect(repo.git(['ls-tree', baseTip, 'scripts/run.sh'])).toStartWith('100755 ')
  expect(repo.git(['ls-tree', baseTip, 'scripts/latest.sh'])).toStartWith('120000 ')

  const decision = await mergeMainAndEvaluate(repo, approved, baseTip)
  expect(decision.verdict).toBe('allow')
})

test('real git: sequential base merges and interleaved Markdown-only commits allow merge', async () => {
  const { repo, approved } = setupBaseAndPr('sequential-and-md')
  repo.git(['merge', '-q', '--no-edit', 'main'])
  repo.write('docs/guide.markdown', '# Guide\n')
  repo.commitAll('docs update')

  repo.git(['checkout', '-q', 'main'])
  repo.write('src/base2.ts', 'export const base2 = 2\n')
  const baseTip2 = repo.commitAll('second base update')

  const decision = await mergeMainAndEvaluate(repo, approved, baseTip2)
  expect(decision.verdict).toBe('allow')
  if (decision.verdict === 'allow') {
    expect(decision.postApprovalSummary).toBe(
      'followed by 2 clean base merges and Markdown-only commit',
    )
    expect(decision.verifiedBaseSha).toBe(baseTip2)
  }
})

test('real git: criss-cross merge with recursive virtual merge base allows clean merge', async () => {
  const repo = new TestGitRepo('criss-cross')
  repo.write('a.ts', '1\n')
  repo.write('b.ts', '1\n')
  repo.commitAll('root')
  repo.git(['branch', '-M', 'main'])
  repo.git(['checkout', '-q', '-b', 'feat'])
  repo.write('a.ts', '2\n')
  const a1 = repo.commitAll('feat a1')

  repo.git(['checkout', '-q', 'main'])
  repo.write('b.ts', '2\n')
  const b1 = repo.commitAll('main b1')

  repo.git(['checkout', '-q', 'feat'])
  repo.git(['merge', '-q', '--no-edit', b1])
  repo.write('c.ts', 'pr\n')
  const approved = repo.commitAll('feat after criss-cross 1')

  repo.git(['checkout', '-q', 'main'])
  repo.git(['merge', '-q', '--no-edit', a1])
  repo.write('d.ts', 'base\n')
  const baseTip = repo.commitAll('main after criss-cross 2')

  const decision = await mergeMainAndEvaluate(repo, approved, baseTip)
  expect(decision.verdict).toBe('allow')
})

test('real git: ancestry-only empty-delta base merge allows merge when tree matches', async () => {
  const repo = new TestGitRepo('empty-delta-merge')
  repo.write('src/app.ts', 'export const a = 1\n')
  const baseTip = repo.commitAll('init')
  repo.git(['branch', '-M', 'main'])

  repo.git(['checkout', '-q', '-b', 'feat'])
  repo.write('src/pr.ts', 'export const pr = 1\n')
  const approved = repo.commitAll('pr work')

  // Create a 2-parent merge commit with P2 already an ancestor of P1 and identical tree
  const tree = repo.revParse(`${approved}^{tree}`)
  const head = repo.git([
    'commit-tree',
    tree,
    '-p',
    approved,
    '-p',
    baseTip,
    '-m',
    'redundant merge',
  ])

  const decision = await evaluateRealRepo(repo, approved, head, baseTip)
  expect(decision.verdict).toBe('allow')
})

test('real git: manually resolved conflict (code OR Markdown) refuses merge', async () => {
  const repo = new TestGitRepo('conflict-md')
  repo.write('README.md', '# Title\noriginal line\n')
  repo.commitAll('init')
  repo.git(['branch', '-M', 'main'])

  repo.git(['checkout', '-q', '-b', 'feat'])
  repo.write('README.md', '# Title\npr line\n')
  const approved = repo.commitAll('pr md edit')

  repo.git(['checkout', '-q', 'main'])
  repo.write('README.md', '# Title\nbase line\n')
  const baseTip = repo.commitAll('base md edit')

  repo.git(['checkout', '-q', 'feat'])
  const mergeRun = Bun.spawnSync([REAL_GIT, 'merge', '--no-edit', 'main'], { cwd: repo.workDir })
  expect(mergeRun.exitCode).not.toBe(0)
  repo.write('README.md', '# Title\nmanual resolution\n')
  const head = repo.commitAll('resolved md conflict')

  const decision = await evaluateRealRepo(repo, approved, head, baseTip)
  expect(decision.verdict).toBe('refuse')
  if (decision.verdict === 'refuse') {
    expect(decision.reasons.join('\n')).toContain('is not conflict-free')
    expect(decision.reasons.join('\n')).toContain('README.md')
  }
})

test('real git: evil merges (code edit, Markdown edit, mode flip, -s ours) all refuse', async () => {
  const variants: readonly {
    readonly name: string
    readonly tamper: (repo: TestGitRepo) => void
  }[] = [
    {
      name: 'sneaky-code',
      tamper: (repo) => {
        repo.git(['merge', '-q', '--no-commit', '--no-ff', 'main'])
        repo.write('src/evil.ts', 'export const evil = true\n')
        repo.commitAll('evil code merge')
      },
    },
    {
      name: 'sneaky-md',
      tamper: (repo) => {
        repo.git(['merge', '-q', '--no-commit', '--no-ff', 'main'])
        repo.write('README.md', '# tampered during merge\n')
        repo.commitAll('evil md merge')
      },
    },
    {
      name: 'sneaky-mode',
      tamper: (repo) => {
        repo.git(['merge', '-q', '--no-commit', '--no-ff', 'main'])
        chmodSync(join(repo.workDir, 'src/base.ts'), 0o755)
        repo.commitAll('evil mode merge')
        expect(repo.git(['ls-tree', 'HEAD', 'src/base.ts'])).toStartWith('100755 ')
      },
    },
    {
      name: 'ours-drop',
      tamper: (repo) => {
        repo.git(['merge', '-q', '-s', 'ours', '--no-edit', 'main'])
      },
    },
  ]

  for (const variant of variants) {
    const { repo, approved, baseTip } = setupBaseAndPr(`evil-${variant.name}`)
    variant.tamper(repo)
    const head = repo.revParse('HEAD')
    const decision = await evaluateRealRepo(repo, approved, head, baseTip)
    expect(decision.verdict).toBe('refuse')
    if (decision.verdict === 'refuse') {
      expect(decision.reasons.join('\n')).toContain('does not match clean git merge-tree result')
    }
  }
})

test('real git: non-base second parent, swapped parents, octopus merge, and unrelated histories refuse', async () => {
  const { repo, approved, baseTip } = setupBaseAndPr('non-base')
  repo.git(['checkout', '-q', '-b', 'rogue', 'main~1'])
  repo.write('src/rogue.ts', 'export const rogue = 1\n')
  const rogueTip = repo.commitAll('rogue work')
  repo.git(['checkout', '-q', 'feat'])
  repo.git(['merge', '-q', '--no-edit', rogueTip])
  const rogueMerge = repo.revParse('HEAD')

  const nonBase = await evaluateRealRepo(repo, approved, rogueMerge, baseTip)
  expect(nonBase.verdict).toBe('refuse')
  if (nonBase.verdict === 'refuse') {
    expect(nonBase.reasons.join('\n')).toContain('not reachable from base branch')
  }

  const swappedCase = setupBaseAndPr('swapped')
  swappedCase.repo.git(['checkout', '-q', 'main'])
  swappedCase.repo.git(['merge', '-q', '--no-edit', 'feat'])
  const swappedHead = swappedCase.repo.revParse('HEAD')
  const swapped = await evaluateRealRepo(
    swappedCase.repo,
    swappedCase.approved,
    swappedHead,
    swappedCase.baseTip,
  )
  expect(swapped.verdict).toBe('refuse')
  if (swapped.verdict === 'refuse') {
    expect(swapped.reasons.join('\n')).toContain('not on the first-parent chain')
  }

  const octo = setupBaseAndPr('octopus')
  octo.repo.git(['checkout', '-q', '-b', 'side', 'main~1'])
  octo.repo.write('src/side.ts', 'export const side = 1\n')
  const sideTip = octo.repo.commitAll('side commit')
  octo.repo.git(['checkout', '-q', 'feat'])
  octo.repo.git(['merge', '-q', '--no-edit', 'main', sideTip])
  const octoHead = octo.repo.revParse('HEAD')
  const octoDecision = await evaluateRealRepo(octo.repo, octo.approved, octoHead, octo.baseTip)
  expect(octoDecision.verdict).toBe('refuse')
  if (octoDecision.verdict === 'refuse') {
    expect(octoDecision.reasons.join('\n')).toContain('has 3 parents')
  }

  const unrel = setupBaseAndPr('unrelated')
  unrel.repo.git(['checkout', '-q', '--orphan', 'orphan-base'])
  unrel.repo.git(['rm', '-rf', '-q', '.'])
  unrel.repo.write('src/orphan.ts', 'export const o = 1\n')
  const orphanBase = unrel.repo.commitAll('orphan root')
  unrel.repo.git(['checkout', '-q', 'feat'])
  unrel.repo.git(['merge', '-q', '--allow-unrelated-histories', '--no-edit', orphanBase])
  const unrelHead = unrel.repo.revParse('HEAD')
  const unrelDecision = await evaluateRealRepo(unrel.repo, unrel.approved, unrelHead, orphanBase)
  expect(unrelDecision.verdict).toBe('refuse')
  if (unrelDecision.verdict === 'refuse') {
    expect(unrelDecision.reasons.join('\n')).toContain('no common ancestor')
  }
})

test('real git: rename across Markdown boundary, Markdown mode change, and revert-code linear commits refuse', async () => {
  const renameCase = setupBaseAndPr('rename-boundary')
  mkdirSync(join(renameCase.repo.workDir, 'docs'), { recursive: true })
  renameCase.repo.git(['mv', 'src/pr.ts', 'docs/pr.md'])
  const head1 = renameCase.repo.commitAll('rename code to md')
  const dec1 = await evaluateRealRepo(
    renameCase.repo,
    renameCase.approved,
    head1,
    renameCase.baseTip,
  )
  expect(dec1.verdict).toBe('refuse')
  if (dec1.verdict === 'refuse') {
    expect(dec1.reasons.join('\n')).toContain('src/pr.ts')
  }

  const mdToCode = setupBaseAndPr('md-to-code')
  mdToCode.repo.git(['mv', 'README.md', 'src/readme.ts'])
  const head2 = mdToCode.repo.commitAll('rename md to code')
  const dec2 = await evaluateRealRepo(mdToCode.repo, mdToCode.approved, head2, mdToCode.baseTip)
  expect(dec2.verdict).toBe('refuse')
  if (dec2.verdict === 'refuse') {
    expect(dec2.reasons.join('\n')).toContain('src/readme.ts')
  }

  const symlinkMd = setupBaseAndPr('md-symlink')
  symlinkMd.repo.symlink('docs/link.md', '../src/app.ts')
  const head3 = symlinkMd.repo.commitAll('symlink at md path')
  const dec3 = await evaluateRealRepo(symlinkMd.repo, symlinkMd.approved, head3, symlinkMd.baseTip)
  expect(dec3.verdict).toBe('refuse')
  if (dec3.verdict === 'refuse') {
    expect(dec3.reasons.join('\n')).toContain('non-regular file mode')
    expect(dec3.reasons.join('\n')).toContain('docs/link.md')
  }

  // Linear commit editing code followed by revert commit must still refuse under per-commit policy
  const revertCase = setupBaseAndPr('linear-revert')
  revertCase.repo.write('src/pr.ts', 'export const pr = 2\n')
  revertCase.repo.commitAll('edit code')
  revertCase.repo.write('src/pr.ts', 'export const pr = 1\n')
  const head4 = revertCase.repo.commitAll('revert code')
  const dec4 = await evaluateRealRepo(
    revertCase.repo,
    revertCase.approved,
    head4,
    revertCase.baseTip,
  )
  expect(dec4.verdict).toBe('refuse')
  if (dec4.verdict === 'refuse') {
    expect(dec4.reasons.join('\n')).toContain('src/pr.ts')
  }
})

test('real git: clean Git replay across base rename relocation allows exact tree and refuses tampered relocation', async () => {
  const repo = new TestGitRepo('base-rename-relocation')
  repo.write('before/widget.ts', 'export const a = 1\nexport const b = 2\nexport const c = 3\n')
  repo.commitAll('init')
  repo.git(['branch', '-M', 'main'])

  repo.git(['checkout', '-q', '-b', 'feat'])
  repo.write('before/widget.ts', 'export const a = 10\nexport const b = 2\nexport const c = 3\n')
  const approved = repo.commitAll('pr edit before/widget.ts')

  repo.git(['checkout', '-q', 'main'])
  mkdirSync(join(repo.workDir, 'after'), { recursive: true })
  repo.git(['mv', 'before/widget.ts', 'after/widget.ts'])
  const baseTip = repo.commitAll('base renames widget')

  const cleanDecision = await mergeMainAndEvaluate(repo, approved, baseTip)
  expect(cleanDecision.verdict).toBe('allow')

  // Tampering with the relocated file during the merge must still fail bit-for-bit tree equality
  repo.git(['reset', '--hard', '-q', approved])
  repo.git(['merge', '-q', '--no-commit', '--no-ff', 'main'])
  repo.write('after/widget.ts', 'export const a = 10\nexport const b = 999\nexport const c = 3\n')
  const tamperedHead = repo.commitAll('tampered relocated merge')
  const tamperedDecision = await evaluateRealRepo(repo, approved, tamperedHead, baseTip)
  expect(tamperedDecision.verdict).toBe('refuse')
  if (tamperedDecision.verdict === 'refuse') {
    expect(tamperedDecision.reasons.join('\n')).toContain(
      'does not match clean git merge-tree result',
    )
  }
})

interface MockGhRoute {
  readonly exitCode?: number
  readonly stdout?: unknown
  readonly stderr?: string
}

type MockGhEntry = MockGhRoute | readonly MockGhRoute[]

interface CliRun {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly calls: readonly (readonly string[])[]
}

interface CliRunOptions {
  readonly bareOriginDir?: string
  readonly host?: string
  readonly extraEnv?: Readonly<Record<string, string>>
}

/**
 * Runs the built CLI against a fake `gh` script and (when `bareOriginDir` is supplied) a thin
 * `git` shim that rewrites only `https://<host>/example/widget.git` to `file://<bareOriginDir>`
 * before execing the real system `git` binary.
 */
function runMergeCli(
  name: string,
  args: readonly string[],
  routes: Readonly<Record<string, MockGhEntry>>,
  options: CliRunOptions = {},
): CliRun {
  const binDir = mkdtempSync(join(scratch, `${name}-`))
  const routesFile = join(binDir, 'routes.json')
  const countsDir = join(binDir, 'counts')
  const logFile = join(binDir, 'calls.jsonl')
  mkdirSync(countsDir, { recursive: true })
  writeFileSync(routesFile, JSON.stringify(routes))

  const fakeGh = join(binDir, 'gh')
  writeFileSync(
    fakeGh,
    `#!/usr/bin/env node
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
if (args[0] === 'auth' && args[1] === 'git-credential') process.exit(0)
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n')
const routes = JSON.parse(fs.readFileSync(${JSON.stringify(routesFile)}, 'utf8'))
const isGraphql = args[0] === 'api' && args[1] === '--hostname' && args[3] === 'graphql'
const key = isGraphql
  ? 'api --hostname ' + args[2] + ' graphql ' + (args.join(' ').includes('reviews(first:') ? 'reviews' : 'rollup')
  : args.join(' ')
const entry = routes[key]
if (!entry) {
  process.stderr.write('unexpected gh call: ' + key + '\\n')
  process.exit(99)
}
const countFile = path.join(${JSON.stringify(countsDir)}, crypto.createHash('sha1').update(key).digest('hex'))
const prior = fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8').length : 0
fs.appendFileSync(countFile, '1')
const route = Array.isArray(entry) ? entry[Math.min(prior, entry.length - 1)] : entry
if (route.stdout !== undefined) {
  process.stdout.write(typeof route.stdout === 'string' ? route.stdout : JSON.stringify(route.stdout))
}
if (route.stderr) process.stderr.write(route.stderr)
process.exit(route.exitCode ?? 0)
`,
  )
  chmodSync(fakeGh, 0o755)

  if (options.bareOriginDir !== undefined) {
    const fakeGit = join(binDir, 'git')
    const remoteUrl = `https://${options.host ?? 'github.com'}/example/widget.git`
    const fileUrl = `file://${options.bareOriginDir}`
    writeFileSync(
      fakeGit,
      `#!/usr/bin/env node
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2).map((arg) =>
  arg === ${JSON.stringify(remoteUrl)} ? ${JSON.stringify(fileUrl)} : arg
)
const res = spawnSync(${JSON.stringify(REAL_GIT)}, args, { stdio: 'inherit' })
process.exit(res.status ?? 1)
`,
    )
    chmodSync(fakeGit, 0o755)
  }

  const result = Bun.spawnSync(['node', CLI, 'merge'].concat(args), {
    cwd: binDir,
    env: {
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      HOME: binDir,
      ...options.extraEnv,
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
  overrides: Readonly<Record<string, MockGhEntry>> = {},
  baseRef = 'main',
  approvedSha = fixtures.shas.approved,
  host = 'github.com',
): Record<string, MockGhEntry> {
  const encodedBase = encodeURIComponent(baseRef)
  const api = `api --hostname ${host}`
  return {
    'repo view --json nameWithOwner,url': {
      stdout: { nameWithOwner: repo, url: `https://${host}/${repo}` },
    },
    [`repo view ${repo} --json nameWithOwner,url`]: {
      stdout: { nameWithOwner: repo, url: `https://${host}/${repo}` },
    },
    [`${api} repos/${repo}/pulls/${pr}`]: {
      stdout: {
        number: pr,
        state: 'open',
        draft: false,
        head: { sha: head },
        base: { ref: baseRef },
      },
    },
    [`${api} graphql reviews`]: {
      stdout: [reviewForSha(approvedSha)],
    },
    [`${api} --paginate --slurp repos/${repo}/issues/${pr}/comments?per_page=100`]: {
      stdout: [[]],
    },
    [`${api} repos/${repo}/collaborators/maintainer/permission`]: {
      stdout: { permission: 'admin' },
    },
    [`${api} repos/${repo}/branches/${encodedBase}/protection/required_status_checks`]: {
      stdout: fixtures.defaults.branchProtectionChecks,
    },
    [`${api} --paginate --slurp repos/${repo}/rules/branches/${encodedBase}?per_page=100`]: {
      stdout: [[]],
    },
    [`${api} graphql rollup`]: {
      stdout: [rollupPage(head, defaultRollupNodes())],
    },
    ...overrides,
  }
}

function refPayload(branch: string, sha: string): Record<string, unknown> {
  return { ref: `refs/heads/${branch}`, object: { type: 'commit', sha } }
}

test('CLI executes gh pr merge with explicit host/repo and --match-head-commit when all rules pass', () => {
  const head = fixtures.shas.approved
  const routes = baseRoutes('example/widget', 42, head, {
    [`pr merge 42 --repo github.com/example/widget --squash --match-head-commit ${head}`]: {
      stdout: 'Merged PR #42\n',
    },
  })
  const run = runMergeCli('allow-merge', ['42'], routes)
  expect(run.exitCode).toBe(0)
  expect(run.stdout).toContain(
    `Running: gh pr merge 42 --repo github.com/example/widget --squash --match-head-commit ${head}`,
  )
  expect(run.calls).toContainEqual([
    'pr',
    'merge',
    '42',
    '--repo',
    'github.com/example/widget',
    '--squash',
    '--match-head-commit',
    head,
  ])
})

test('CLI --dry-run with --repo prints exact pinned gh pr merge command without executing it', () => {
  const head = fixtures.shas.approved
  const routes = baseRoutes('example/widget', 42, head)
  const run = runMergeCli('dry-run', ['42', '--repo', 'example/widget', '--dry-run'], routes)
  expect(run.exitCode).toBe(0)
  expect(run.stdout).toContain(
    `dry-run: gh pr merge 42 --repo github.com/example/widget --squash --match-head-commit ${head}`,
  )
  expect(run.calls.some((call) => call[0] === 'pr' && call[1] === 'merge')).toBe(false)
})

test('CLI handles branch protection 404 cleanly when rulesets define required checks', () => {
  const head = fixtures.shas.approved
  const routes = baseRoutes('example/widget', 42, head, {
    'api --hostname github.com repos/example/widget/branches/main/protection/required_status_checks':
      {
        exitCode: 1,
        stdout: { message: 'Branch not protected', status: '404' },
        stderr: 'gh: Branch not protected (HTTP 404)\n',
      },
    'api --hostname github.com --paginate --slurp repos/example/widget/rules/branches/main?per_page=100':
      {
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
    'api --hostname github.com --paginate --slurp repos/example/widget/rules/branches/main?per_page=100':
      {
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
    'api --hostname github.com repos/example/widget/collaborators/maintainer/permission': {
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
    'api --hostname github.com repos/example/widget/branches/main/protection/required_status_checks':
      {
        exitCode: 1,
        stdout: { message: 'Must have admin rights to Repository.', status: '403' },
        stderr: 'gh: Must have admin rights to Repository. (HTTP 403)\n',
      },
  })
  const run = runMergeCli('protection-403', ['42', '--repo', 'example/widget', '--dry-run'], routes)
  expect(run.exitCode).toBe(2)
  expect(run.stderr).toContain('Must have admin rights to Repository.')
})

test('CLI fails closed (exit 2) on malformed JSON from gh api', () => {
  const head = fixtures.shas.approved
  const routes = baseRoutes('example/widget', 42, head, {
    'api --hostname github.com repos/example/widget/pulls/42': { stdout: '{truncated' },
  })
  const run = runMergeCli('malformed-json', ['42', '--repo', 'example/widget'], routes)
  expect(run.exitCode).toBe(2)
  expect(run.stderr).toContain('truncated or malformed JSON')
})

test('CLI fails closed (exit 2) when gh pr merge aborts on head mismatch', () => {
  const head = fixtures.shas.approved
  const routes = baseRoutes('example/widget', 42, head, {
    [`pr merge 42 --repo github.com/example/widget --squash --match-head-commit ${head}`]: {
      exitCode: 1,
      stderr: 'Pull Request head commit did not match\n',
    },
  })
  const run = runMergeCli('merge-race', ['42', '--repo', 'example/widget'], routes)
  expect(run.exitCode).toBe(2)
  expect(run.stderr).toContain('gh pr merge failed')
  expect(run.stderr).toContain('head commit did not match')
})

// These cases build real Git histories and run the CLI against local bare remotes.
function testGitCli(name: string, run: () => void) {
  test(name, run, 60_000)
}

testGitCli('CLI refuses (exit 1) and never calls gh pr merge on code commit after approval', () => {
  const { repo, approved, baseTip } = setupBaseAndPr('cli-code-after')
  repo.write('src/change.ts', 'export const changed = true\n')
  const head = repo.commitAll('code after approval')
  repo.pushAll()

  const routes = baseRoutes(
    'example/widget',
    42,
    head,
    {
      'api --hostname github.com repos/example/widget/git/ref/heads/main': {
        stdout: refPayload('main', baseTip),
      },
    },
    'main',
    approved,
  )
  const run = runMergeCli('code-after-approval', ['42', '--repo', 'example/widget'], routes, {
    bareOriginDir: repo.bareDir,
  })
  expect(run.exitCode).toBe(1)
  expect(run.stderr).toContain('modifies non-Markdown file(s)')
  expect(run.stderr).toContain('src/change.ts')
  expect(run.calls.some((call) => call[0] === 'pr' && call[1] === 'merge')).toBe(false)
})

testGitCli('CLI reports a clean post-approval merge on a slash-named base branch', () => {
  const { repo, approved, baseTip } = setupBaseAndPr('cli-slash-base')
  repo.git(['branch', 'release/1.0', baseTip])
  repo.git(['merge', '-q', '--no-edit', 'release/1.0'])
  const head = repo.revParse('HEAD')
  repo.pushAll()

  const routes = baseRoutes(
    'example/widget',
    42,
    head,
    {
      'api --hostname github.com repos/example/widget/git/ref/heads/release/1.0': {
        stdout: refPayload('release/1.0', baseTip),
      },
    },
    'release/1.0',
    approved,
  )
  const run = runMergeCli(
    'clean-base-merge',
    ['42', '--repo', 'example/widget', '--dry-run'],
    routes,
    { bareOriginDir: repo.bareDir },
  )
  expect(run.exitCode).toBe(0)
  expect(run.stdout).toContain(`approved @ ${approved}, followed by clean base merge`)
  expect(run.stdout).toContain(
    `dry-run: gh pr merge 42 --repo github.com/example/widget --squash --match-head-commit ${head}`,
  )
})

testGitCli('CLI refuses (exit 1) evil base merge and never calls gh pr merge', () => {
  const { repo, approved, baseTip } = setupBaseAndPr('cli-evil-merge')
  repo.git(['merge', '-q', '--no-commit', '--no-ff', 'main'])
  repo.write('src/evil.ts', 'export const evil = 1\n')
  const head = repo.commitAll('evil merge')
  repo.pushAll()

  const routes = baseRoutes(
    'example/widget',
    42,
    head,
    {
      'api --hostname github.com repos/example/widget/git/ref/heads/main': {
        stdout: refPayload('main', baseTip),
      },
    },
    'main',
    approved,
  )
  const run = runMergeCli('evil-base-merge', ['42', '--repo', 'example/widget'], routes, {
    bareOriginDir: repo.bareDir,
  })
  expect(run.exitCode).toBe(1)
  expect(run.stderr).toContain('does not match clean git merge-tree result')
  expect(run.calls.some((call) => call[0] === 'pr' && call[1] === 'merge')).toBe(false)
})

testGitCli('CLI bare-fetch honors committed .gitattributes and ignores XDG attributes', () => {
  // 1. Ambient XDG attributes must NOT turn a real conflict into a clean merge
  const ambientRepo = new TestGitRepo('cli-ambient-attrs')
  ambientRepo.write('normal.txt', 'base\n')
  ambientRepo.commitAll('init')
  ambientRepo.git(['branch', '-M', 'main'])
  ambientRepo.git(['checkout', '-q', '-b', 'feat'])
  ambientRepo.write('normal.txt', 'base\nfeat\n')
  const approved1 = ambientRepo.commitAll('feat edit')
  ambientRepo.git(['checkout', '-q', 'main'])
  ambientRepo.write('normal.txt', 'base\nmain\n')
  const baseTip1 = ambientRepo.commitAll('main edit')
  ambientRepo.git(['checkout', '-q', 'feat'])
  const conflictMerge = Bun.spawnSync([REAL_GIT, 'merge', '--no-edit', 'main'], {
    cwd: ambientRepo.workDir,
  })
  expect(conflictMerge.exitCode).not.toBe(0)
  ambientRepo.write('normal.txt', 'base\nfeat\nmain\n')
  const head1 = ambientRepo.commitAll('union-resolved conflict')
  ambientRepo.pushAll()

  const xdgDir = mkdtempSync(join(scratch, 'xdg-attrs-'))
  mkdirSync(join(xdgDir, 'git'), { recursive: true })
  writeFileSync(join(xdgDir, 'git/attributes'), 'normal.txt merge=union\n')

  const ambientRoutes = baseRoutes(
    'example/widget',
    42,
    head1,
    {
      'api --hostname github.com repos/example/widget/git/ref/heads/main': {
        stdout: refPayload('main', baseTip1),
      },
    },
    'main',
    approved1,
  )
  const ambientRun = runMergeCli(
    'ambient-attrs',
    ['42', '--repo', 'example/widget'],
    ambientRoutes,
    {
      bareOriginDir: ambientRepo.bareDir,
      extraEnv: { XDG_CONFIG_HOME: xdgDir },
    },
  )
  expect(ambientRun.exitCode).toBe(1)
  expect(ambientRun.stderr).toContain('is not conflict-free')
  expect(ambientRun.stderr).toContain('normal.txt')

  // 2. Committed .gitattributes (`merge=union`) MUST be honored through the bare-fetch path
  const committedRepo = new TestGitRepo('cli-committed-attrs')
  committedRepo.write('.gitattributes', 'changelog.txt merge=union\n')
  committedRepo.write('changelog.txt', 'base\n')
  committedRepo.commitAll('init with union attribute')
  committedRepo.git(['branch', '-M', 'main'])
  committedRepo.git(['checkout', '-q', '-b', 'feat'])
  committedRepo.write('changelog.txt', 'base\nfeat\n')
  const approved2 = committedRepo.commitAll('feat changelog')
  committedRepo.git(['checkout', '-q', 'main'])
  committedRepo.write('changelog.txt', 'base\nmain\n')
  const baseTip2 = committedRepo.commitAll('main changelog')
  committedRepo.git(['checkout', '-q', 'feat'])
  committedRepo.git(['merge', '-q', '--no-edit', 'main'])
  const head2 = committedRepo.revParse('HEAD')
  committedRepo.pushAll()

  const committedRoutes = baseRoutes(
    'example/widget',
    42,
    head2,
    {
      'api --hostname github.com repos/example/widget/git/ref/heads/main': {
        stdout: refPayload('main', baseTip2),
      },
    },
    'main',
    approved2,
  )
  const committedRun = runMergeCli(
    'committed-attrs',
    ['42', '--repo', 'example/widget', '--dry-run'],
    committedRoutes,
    { bareOriginDir: committedRepo.bareDir, extraEnv: { XDG_CONFIG_HOME: xdgDir } },
  )
  expect(committedRun.exitCode).toBe(0)
  expect(committedRun.stdout).toContain(`approved @ ${approved2}, followed by clean base merge`)
})

testGitCli('CLI uses one Enterprise host and repo for API, fetch and merge', () => {
  const { repo, approved, baseTip } = setupBaseAndPr('cli-ghe-host')
  repo.git(['merge', '-q', '--no-edit', 'main'])
  const head = repo.revParse('HEAD')
  repo.pushAll()

  const host = 'ghe.example.com'
  const routes = baseRoutes(
    'example/widget',
    42,
    head,
    {
      [`api --hostname ${host} repos/example/widget/git/ref/heads/main`]: {
        stdout: refPayload('main', baseTip),
      },
      [`pr merge 42 --repo ${host}/example/widget --squash --match-head-commit ${head}`]: {
        stdout: 'Merged PR #42\n',
      },
    },
    'main',
    approved,
    host,
  )
  // Checkout-resolved (no --repo flag): gh repo view provides Enterprise URL, pinning all calls to ghe.example.com
  const inferredRun = runMergeCli('ghe-inferred', ['42'], routes, {
    bareOriginDir: repo.bareDir,
    host,
  })
  expect(inferredRun.exitCode).toBe(0)
  expect(inferredRun.calls).toContainEqual([
    'pr',
    'merge',
    '42',
    '--repo',
    `${host}/example/widget`,
    '--squash',
    '--match-head-commit',
    head,
  ])

  // Explicit --repo ghe.example.com/example/widget also pins every API, fetch, and merge call to ghe.example.com
  const explicitRun = runMergeCli(
    'ghe-explicit',
    ['42', '--repo', `${host}/example/widget`, '--dry-run'],
    routes,
    { bareOriginDir: repo.bareDir, host },
  )
  expect(explicitRun.exitCode).toBe(0)
  expect(explicitRun.stdout).toContain(
    `dry-run: gh pr merge 42 --repo ${host}/example/widget --squash --match-head-commit ${head}`,
  )

  // Hostless --repo example/widget resolves via gh repo view (preserving single Enterprise host config)
  const hostlessRun = runMergeCli(
    'ghe-hostless',
    ['42', '--repo', 'example/widget', '--dry-run'],
    routes,
    { bareOriginDir: repo.bareDir, host },
  )
  expect(hostlessRun.exitCode).toBe(0)
  expect(hostlessRun.calls).toContainEqual([
    'repo',
    'view',
    'example/widget',
    '--json',
    'nameWithOwner,url',
  ])
  expect(hostlessRun.stdout).toContain(
    `dry-run: gh pr merge 42 --repo ${host}/example/widget --squash --match-head-commit ${head}`,
  )

  // Reject www.-prefixed and port-qualified hosts so API, Git fetch, and gh pr merge never diverge
  const wwwRun = runMergeCli(
    'www-host',
    ['42', '--repo', `www.${host}/example/widget`, '--dry-run'],
    routes,
  )
  expect(wwwRun.exitCode).toBe(2)
  expect(wwwRun.stderr).toContain('omit leading "www."')

  const portRun = runMergeCli(
    'port-host',
    ['42', '--repo', `${host}:8443/example/widget`, '--dry-run'],
    routes,
  )
  expect(portRun.exitCode).toBe(2)
  expect(portRun.stderr).toContain('port numbers are not supported')

  const wwwViewRoutes = baseRoutes(
    'example/widget',
    42,
    head,
    {
      'repo view --json nameWithOwner,url': {
        stdout: { nameWithOwner: 'example/widget', url: `https://www.${host}/example/widget` },
      },
    },
    'main',
    approved,
    host,
  )
  const wwwViewRun = runMergeCli('www-repo-view', ['42', '--dry-run'], wwwViewRoutes)
  expect(wwwViewRun.exitCode).toBe(2)
  expect(wwwViewRun.stderr).toContain('omit leading "www."')
})

testGitCli('CLI rechecks fast-forwards, retargets, rewrites and malformed identical bases', () => {
  const { repo, approved, baseTip } = setupBaseAndPr('cli-recheck')
  repo.git(['merge', '-q', '--no-edit', 'main'])
  const head = repo.revParse('HEAD')
  repo.git(['checkout', '-q', 'main'])
  repo.write('src/later.ts', 'export const later = 1\n')
  const baseTipNext = repo.commitAll('base fast-forward')
  repo.pushAll()

  // 1. Base fast-forwards cleanly before squash -> allowed
  const ffRoutes = baseRoutes(
    'example/widget',
    42,
    head,
    {
      'api --hostname github.com repos/example/widget/git/ref/heads/main': [
        { stdout: refPayload('main', baseTip) },
        { stdout: refPayload('main', baseTipNext) },
      ],
      [`api --hostname github.com repos/example/widget/compare/${baseTip}...${baseTipNext}`]: {
        stdout: {
          status: 'ahead',
          behind_by: 0,
          merge_base_commit: { sha: baseTip },
        },
      },
      [`pr merge 42 --repo github.com/example/widget --squash --match-head-commit ${head}`]: {
        stdout: 'Merged PR #42\n',
      },
    },
    'main',
    approved,
  )
  const ffRun = runMergeCli('base-ff', ['42', '--repo', 'example/widget'], ffRoutes, {
    bareOriginDir: repo.bareDir,
  })
  expect(ffRun.exitCode).toBe(0)
  expect(ffRun.calls).toContainEqual([
    'pr',
    'merge',
    '42',
    '--repo',
    'github.com/example/widget',
    '--squash',
    '--match-head-commit',
    head,
  ])

  // 2. PR retargeted from main to other before squash -> refused, never merges
  const retargetRoutes = baseRoutes(
    'example/widget',
    42,
    head,
    {
      'api --hostname github.com repos/example/widget/pulls/42': [
        {
          stdout: {
            number: 42,
            state: 'open',
            draft: false,
            head: { sha: head },
            base: { ref: 'main' },
          },
        },
        {
          stdout: {
            number: 42,
            state: 'open',
            draft: false,
            head: { sha: head },
            base: { ref: 'other' },
          },
        },
      ],
      'api --hostname github.com repos/example/widget/git/ref/heads/main': {
        stdout: refPayload('main', baseTip),
      },
    },
    'main',
    approved,
  )
  const retargetRun = runMergeCli(
    'base-retarget',
    ['42', '--repo', 'example/widget'],
    retargetRoutes,
    { bareOriginDir: repo.bareDir },
  )
  expect(retargetRun.exitCode).toBe(1)
  expect(retargetRun.stderr).toContain('base branch retargeted from "main" to "other"')
  expect(retargetRun.calls.some((call) => call[0] === 'pr' && call[1] === 'merge')).toBe(false)

  // 3. Base branch rewritten / force-pushed before squash -> refused, never merges
  const rewrittenSha = '9999999999999999999999999999999999999999'
  const rewriteRoutes = baseRoutes(
    'example/widget',
    42,
    head,
    {
      'api --hostname github.com repos/example/widget/git/ref/heads/main': [
        { stdout: refPayload('main', baseTip) },
        { stdout: refPayload('main', rewrittenSha) },
      ],
      [`api --hostname github.com repos/example/widget/compare/${baseTip}...${rewrittenSha}`]: {
        stdout: {
          status: 'diverged',
          behind_by: 1,
          merge_base_commit: { sha: approved },
        },
      },
    },
    'main',
    approved,
  )
  const rewriteRun = runMergeCli(
    'base-rewrite',
    ['42', '--repo', 'example/widget'],
    rewriteRoutes,
    { bareOriginDir: repo.bareDir },
  )
  expect(rewriteRun.exitCode).toBe(1)
  expect(rewriteRun.stderr).toContain('base branch "main" was rewritten')
  expect(rewriteRun.calls.some((call) => call[0] === 'pr' && call[1] === 'merge')).toBe(false)

  // 4. Compare returning "identical" for distinct base SHAs fails closed as invalid (exit 2)
  const identicalRoutes = baseRoutes(
    'example/widget',
    42,
    head,
    {
      'api --hostname github.com repos/example/widget/git/ref/heads/main': [
        { stdout: refPayload('main', baseTip) },
        { stdout: refPayload('main', rewrittenSha) },
      ],
      [`api --hostname github.com repos/example/widget/compare/${baseTip}...${rewrittenSha}`]: {
        stdout: {
          status: 'identical',
          behind_by: 0,
          merge_base_commit: { sha: baseTip },
        },
      },
    },
    'main',
    approved,
  )
  const identicalRun = runMergeCli(
    'base-identical-malformed',
    ['42', '--repo', 'example/widget'],
    identicalRoutes,
    { bareOriginDir: repo.bareDir },
  )
  expect(identicalRun.exitCode).toBe(2)
  expect(identicalRun.stderr).toContain('is malformed')
  expect(identicalRun.calls.some((call) => call[0] === 'pr' && call[1] === 'merge')).toBe(false)
})
