import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GateError } from '../gate.ts'
import { runProcess, type ToolRun } from '../package.ts'
import type { PostApprovalCommitChange, PostApprovalHistory, PostApprovalStep } from './ancestry.ts'

const FULL_SHA = /^[0-9a-f]{40}$/
const RAW_DIFF_HEADER = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]{40} [0-9a-f]{40} ([ADMT])$/
const MAX_FIRST_PARENT_STEPS = 250
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'

export interface PostApprovalGitTarget {
  readonly approvedSha: string
  readonly head: string
  readonly baseSha: string
}

export interface GitRemoteTarget {
  readonly host: string
  readonly repo: string
}

interface RevListEntry {
  readonly sha: string
  readonly parents: readonly string[]
}

/**
 * Fetches `head` and `baseSha` into a disposable bare Git repository (blobless partial clone,
 * hermetic config and attributes, authenticated via `gh auth git-credential`) and inspects the
 * first-parent chain from `approvedSha` to `head` using real `git diff-tree` and
 * `git --attr-source=<P1> merge-tree --write-tree`.
 */
export async function fetchAndInspectPostApprovalHistory(
  remote: GitRemoteTarget,
  target: PostApprovalGitTarget,
): Promise<PostApprovalHistory> {
  const remoteUrl = `https://${remote.host}/${remote.repo}.git`
  const bareDir = mkdtempSync(join(tmpdir(), 'standards-merge-git-'))
  try {
    await initHermeticBareRepo(bareDir, remoteUrl)
    const wantShas = Array.from(new Set([target.head, target.baseSha]))
    const fetched = await runGit(
      bareDir,
      ['fetch', '-q', '--no-tags', '--filter=blob:none', 'origin'].concat(wantShas),
    )
    if (fetched.exitCode !== 0) {
      throw new GateError(
        `git fetch failed for ${remote.host}/${remote.repo} (${wantShas.join(', ')}) (exit ${fetched.exitCode}): ${describeGitFailure(fetched)}`,
      )
    }
    return await inspectPostApprovalHistory(bareDir, target)
  } finally {
    rmSync(bareDir, { recursive: true, force: true })
  }
}

/**
 * Inspects the post-approval first-parent chain inside a Git repository that already contains
 * `head` and `baseSha` (and their ancestry). Pure Git plumbing — never touches index or worktree.
 */
export async function inspectPostApprovalHistory(
  gitDir: string,
  target: PostApprovalGitTarget,
): Promise<PostApprovalHistory> {
  const { approvedSha, head, baseSha } = target
  await assertCommitExists(gitDir, head, 'PR head')
  await assertCommitExists(gitDir, baseSha, 'base branch snapshot')

  if (!(await commitExists(gitDir, approvedSha))) {
    return { kind: 'not-on-first-parent-chain', isAncestor: false }
  }
  if (!(await isAncestor(gitDir, approvedSha, head))) {
    return { kind: 'not-on-first-parent-chain', isAncestor: false }
  }

  const chainResult = await readFirstParentEntries(gitDir, approvedSha, head)
  if (chainResult.kind !== 'entries') return chainResult

  const steps: PostApprovalStep[] = []
  for (const entry of chainResult.entries) {
    steps.push(await inspectCommitStep(gitDir, entry, baseSha))
  }
  return { kind: 'chain', baseSha, steps }
}

async function initHermeticBareRepo(bareDir: string, remoteUrl: string): Promise<void> {
  await requireGitOk(bareDir, ['init', '--bare', '-q'], 'git init --bare')
  await requireGitOk(bareDir, ['config', '--local', 'credential.helper', ''], 'git config')
  await requireGitOk(
    bareDir,
    ['config', '--local', '--add', 'credential.helper', '!gh auth git-credential'],
    'git config credential.helper',
  )
  await requireGitOk(bareDir, ['remote', 'add', 'origin', remoteUrl], 'git remote add origin')
}

async function readFirstParentEntries(
  gitDir: string,
  approvedSha: string,
  head: string,
): Promise<
  | { readonly kind: 'entries'; readonly entries: readonly RevListEntry[] }
  | Extract<
      PostApprovalHistory,
      { readonly kind: 'not-on-first-parent-chain' | 'unsupported-parents' }
    >
> {
  const run = await requireGitOk(
    gitDir,
    [
      'rev-list',
      '--first-parent',
      '--parents',
      `--max-count=${MAX_FIRST_PARENT_STEPS + 1}`,
      `${approvedSha}..${head}`,
    ],
    'git rev-list --first-parent',
  )
  const entries = parseRevList(run.stdout)
  if (entries.length === 0) {
    throw new GateError(
      `git rev-list returned no commits between approved SHA ${approvedSha} and head ${head}.`,
    )
  }
  const capped = await checkChainLimit(gitDir, entries, approvedSha, head)
  if (capped !== undefined) return capped

  verifyContiguousFirstParents(entries, head)
  const oldest = entries[entries.length - 1]
  const boundaryParent = oldest?.parents[0]
  if (boundaryParent !== approvedSha) {
    return {
      kind: 'not-on-first-parent-chain',
      isAncestor: true,
      stoppedAt: boundaryParent ?? oldest?.sha,
    }
  }
  const unsupported = entries.find(
    (entry) => entry.parents.length !== 1 && entry.parents.length !== 2,
  )
  if (unsupported !== undefined) {
    return {
      kind: 'unsupported-parents',
      sha: unsupported.sha,
      parentCount: unsupported.parents.length,
    }
  }
  entries.reverse()
  return { kind: 'entries', entries }
}

async function checkChainLimit(
  gitDir: string,
  entries: readonly RevListEntry[],
  approvedSha: string,
  head: string,
): Promise<
  Extract<PostApprovalHistory, { readonly kind: 'not-on-first-parent-chain' }> | undefined
> {
  if (entries.length <= MAX_FIRST_PARENT_STEPS) return undefined
  const oldest = entries[entries.length - 1]
  const nextParent = oldest?.parents[0]
  if (nextParent === undefined || !(await isAncestor(gitDir, approvedSha, nextParent))) {
    return {
      kind: 'not-on-first-parent-chain',
      isAncestor: true,
      stoppedAt: nextParent ?? oldest?.sha,
    }
  }
  throw new GateError(
    `post-approval first-parent chain exceeds ${MAX_FIRST_PARENT_STEPS} commits between ${approvedSha} and ${head}.`,
  )
}

function parseRevList(stdout: string): RevListEntry[] {
  const entries: RevListEntry[] = []
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim()
    if (line === '') continue
    const tokens = line.split(' ')
    const sha = tokens[0]
    if (sha === undefined || !FULL_SHA.test(sha)) {
      throw new GateError(`git rev-list returned malformed commit line "${line}".`)
    }
    const parents = tokens.slice(1)
    if (!parents.every((parent) => FULL_SHA.test(parent))) {
      throw new GateError(`git rev-list returned malformed parent SHA on "${line}".`)
    }
    entries.push({ sha, parents })
  }
  return entries
}

function verifyContiguousFirstParents(entries: readonly RevListEntry[], head: string): void {
  if (entries[0]?.sha !== head) {
    throw new GateError(
      `git rev-list first-parent chain started at ${entries[0]?.sha ?? 'empty'} instead of head ${head}.`,
    )
  }
  for (let index = 0; index < entries.length - 1; index += 1) {
    const current = entries[index]
    const next = entries[index + 1]
    if (current?.parents[0] !== next?.sha) {
      throw new GateError(
        `git rev-list first-parent chain broke between ${current?.sha ?? 'unknown'} and ${next?.sha ?? 'unknown'}.`,
      )
    }
  }
}

async function inspectCommitStep(
  gitDir: string,
  entry: RevListEntry,
  baseSha: string,
): Promise<PostApprovalStep> {
  const [firstParent, secondParent] = entry.parents
  if (entry.parents.length === 1 && firstParent !== undefined) {
    const changes = await readCommitDiff(gitDir, firstParent, entry.sha)
    return { kind: 'single', sha: entry.sha, parent: firstParent, changes }
  }
  if (entry.parents.length === 2 && firstParent !== undefined && secondParent !== undefined) {
    return inspectMergeStep(gitDir, entry.sha, firstParent, secondParent, baseSha)
  }
  throw new GateError(`unexpected parent count ${entry.parents.length} for commit ${entry.sha}.`)
}

async function inspectMergeStep(
  gitDir: string,
  sha: string,
  firstParent: string,
  secondParent: string,
  baseSha: string,
): Promise<Extract<PostApprovalStep, { readonly kind: 'merge' }>> {
  const [secondParentReachableFromBase, actualTree, commonAncestor] = await Promise.all([
    isAncestor(gitDir, secondParent, baseSha),
    readCommitTree(gitDir, sha),
    hasCommonAncestor(gitDir, firstParent, secondParent),
  ])
  if (!commonAncestor) {
    return {
      kind: 'merge',
      sha,
      firstParent,
      secondParent,
      secondParentReachableFromBase,
      mergeTreeStatus: 'unrelated-histories',
      actualTree,
    }
  }
  const mergeTree = await runMergeTree(gitDir, firstParent, secondParent)
  return {
    kind: 'merge',
    sha,
    firstParent,
    secondParent,
    secondParentReachableFromBase,
    ...mergeTree,
    actualTree,
  }
}

async function readCommitDiff(
  gitDir: string,
  parent: string,
  sha: string,
): Promise<PostApprovalCommitChange[]> {
  const run = await requireGitOk(
    gitDir,
    ['diff-tree', '--no-commit-id', '-r', '--raw', '-z', '--no-renames', parent, sha],
    `git diff-tree ${parent} ${sha}`,
  )
  return parseRawDiffZ(run.stdout, sha)
}

function parseRawDiffZ(stdout: string, sha: string): PostApprovalCommitChange[] {
  if (stdout === '') return []
  if (!stdout.endsWith('\0')) {
    throw new GateError(`git diff-tree -z output for ${sha} was missing trailing NUL byte.`)
  }
  const parts = stdout.slice(0, -1).split('\0')
  if (parts.length % 2 !== 0) {
    throw new GateError(`git diff-tree -z output for ${sha} had unbalanced NUL-delimited fields.`)
  }
  const changes: PostApprovalCommitChange[] = []
  for (let index = 0; index < parts.length; index += 2) {
    const header = parts[index] ?? ''
    const path = parts[index + 1] ?? ''
    const match = RAW_DIFF_HEADER.exec(header)
    if (match === null || path === '') {
      throw new GateError(`git diff-tree -z for ${sha} returned malformed entry "${header}".`)
    }
    const oldMode = match[1]
    const newMode = match[2]
    if (oldMode === undefined || newMode === undefined) {
      throw new GateError(`git diff-tree -z for ${sha} was missing file modes.`)
    }
    changes.push({ path, oldMode, newMode })
  }
  return changes
}

async function runMergeTree(
  gitDir: string,
  firstParent: string,
  secondParent: string,
): Promise<
  | { readonly mergeTreeStatus: 'clean'; readonly expectedTree: string }
  | { readonly mergeTreeStatus: 'conflict'; readonly conflictPaths: readonly string[] }
> {
  const run = await runGit(gitDir, [
    `--attr-source=${firstParent}`,
    'merge-tree',
    '--write-tree',
    '--no-messages',
    '--name-only',
    '-z',
    firstParent,
    secondParent,
  ])
  if (run.exitCode === 0) {
    const expectedTree = parseCleanMergeTreeStdout(run.stdout, firstParent, secondParent)
    return { mergeTreeStatus: 'clean', expectedTree }
  }
  if (run.exitCode === 1) {
    const conflictPaths = parseConflictMergeTreeStdout(run.stdout, firstParent, secondParent)
    return { mergeTreeStatus: 'conflict', conflictPaths }
  }
  const hint =
    run.stderr.includes('unknown option') &&
    (run.stderr.includes('write-tree') || run.stderr.includes('attr-source'))
      ? ' (git >= 2.41 is required for --attr-source and merge-tree --write-tree)'
      : ''
  throw new GateError(
    `git merge-tree --write-tree failed for ${firstParent} and ${secondParent} (exit ${run.exitCode})${hint}: ${describeGitFailure(run)}`,
  )
}

function parseCleanMergeTreeStdout(
  stdout: string,
  firstParent: string,
  secondParent: string,
): string {
  const trimmed = stdout.endsWith('\0') ? stdout.slice(0, -1) : stdout.trim()
  if (!FULL_SHA.test(trimmed)) {
    throw new GateError(
      `git merge-tree --write-tree returned malformed tree OID for ${firstParent} and ${secondParent}.`,
    )
  }
  return trimmed
}

function parseConflictMergeTreeStdout(
  stdout: string,
  firstParent: string,
  secondParent: string,
): string[] {
  const parts = stdout.split('\0').filter((part) => part !== '')
  const treeOid = parts[0]
  if (treeOid === undefined || !FULL_SHA.test(treeOid)) {
    throw new GateError(
      `git merge-tree --write-tree conflict output had malformed tree OID for ${firstParent} and ${secondParent}.`,
    )
  }
  const paths = Array.from(new Set(parts.slice(1)))
  paths.sort()
  return paths
}

async function assertCommitExists(gitDir: string, sha: string, label: string): Promise<void> {
  if (await commitExists(gitDir, sha)) return
  throw new GateError(`git object ${sha} (${label}) is missing or not a commit.`)
}

async function commitExists(gitDir: string, sha: string): Promise<boolean> {
  const run = await runGit(gitDir, ['cat-file', '-t', sha])
  return run.exitCode === 0 && run.stdout.trim() === 'commit'
}

async function isAncestor(gitDir: string, ancestor: string, descendant: string): Promise<boolean> {
  const run = await runGit(gitDir, ['merge-base', '--is-ancestor', ancestor, descendant])
  if (run.exitCode === 0) return true
  if (run.exitCode === 1) return false
  throw new GateError(
    `git merge-base --is-ancestor ${ancestor} ${descendant} failed (exit ${run.exitCode}): ${describeGitFailure(run)}`,
  )
}

async function hasCommonAncestor(gitDir: string, left: string, right: string): Promise<boolean> {
  const run = await runGit(gitDir, ['merge-base', left, right])
  if (run.exitCode === 0) return true
  if (run.exitCode === 1) return false
  throw new GateError(
    `git merge-base ${left} ${right} failed (exit ${run.exitCode}): ${describeGitFailure(run)}`,
  )
}

async function readCommitTree(gitDir: string, sha: string): Promise<string> {
  const run = await requireGitOk(
    gitDir,
    ['rev-parse', '--verify', `${sha}^{tree}`],
    `git rev-parse ${sha}^{tree}`,
  )
  const tree = run.stdout.trim()
  if (!FULL_SHA.test(tree)) {
    throw new GateError(`git rev-parse returned malformed tree OID "${tree}" for commit ${sha}.`)
  }
  return tree
}

async function requireGitOk(
  gitDir: string,
  args: readonly string[],
  label: string,
): Promise<ToolRun> {
  const run = await runGit(gitDir, args)
  if (run.exitCode !== 0) {
    throw new GateError(`${label} failed (exit ${run.exitCode}): ${describeGitFailure(run)}`)
  }
  return run
}

function runGit(gitDir: string, args: readonly string[]): Promise<ToolRun> {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('GIT_')) continue
    env[key] = value
  }
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = NULL_DEVICE
  env.GIT_ATTR_NOSYSTEM = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  return runProcess(
    'git',
    'git',
    ['-c', `core.attributesFile=${NULL_DEVICE}`].concat(args),
    gitDir,
    env,
  )
}

function describeGitFailure(run: ToolRun): string {
  const detail = [run.stderr.trim(), run.stdout.trim()].filter((part) => part !== '').join('\n')
  return detail === '' ? 'no output' : detail
}
