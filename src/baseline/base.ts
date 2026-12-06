import { existsSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { GateError } from '../gate.ts'
import { isRecord, readRecord } from '../files.ts'

type Env = Readonly<Record<string, string | undefined>>

/**
 * Reads a baseline file as it was at the comparison base, or null when it didn't exist there.
 * The base is resolved for the scanned tree and never falls back to HEAD:
 * - a pull request's merge commit: its first parent;
 * - a push: the commit before the push, or HEAD^ for a new branch;
 * - anywhere else: the merge base of HEAD and origin/main.
 */
export function readAtBase(cwd: string, file: string, env: Env = process.env): string | null {
  const top = git(cwd, ['rev-parse', '--show-toplevel'])
  if (top === undefined)
    throw new GateError(`baseline mode needs a Git repository; ${cwd} is not in one.`)
  const base = resolveBase(cwd, env)
  const realTop = realpathSync(top)
  const path = repoRelativePath(realTop, top, cwd, file).split('\\').join('/')
  const listed = git(realTop, ['ls-tree', '--full-tree', '--name-only', base, '--', path])
  if (listed === undefined)
    throw new GateError(`cannot list ${path} at the comparison base ${base}.`)
  if (listed === '') return null
  const text = git(realTop, ['cat-file', 'blob', `${base}:${path}`], false)
  if (text === undefined) throw new GateError(`cannot read ${path} at the comparison base ${base}.`)
  return text
}

function repoRelativePath(realTop: string, top: string, cwd: string, file: string): string {
  if (!isAbsolute(file)) {
    const target = resolve(realpathSync(cwd), file)
    return requireWithinRepo(realTop, target, file)
  }
  const clean = resolve(file)
  const direct = withinRepo(realTop, clean)
  if (direct !== undefined) return direct
  const logical = withinRepo(resolve(top), clean)
  if (logical !== undefined) return logical
  return requireWithinRepo(realTop, resolveViaExistingAncestor(clean), file)
}

function withinRepo(root: string, target: string): string | undefined {
  const rel = relative(root, target)
  if (rel === '' || rel === '.' || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\'))
    return undefined
  return rel
}

function requireWithinRepo(root: string, target: string, original: string): string {
  const rel = withinRepo(root, target)
  if (rel === undefined)
    throw new GateError(`baseline path ${original} is outside repository root ${root}.`)
  return rel
}

function resolveViaExistingAncestor(absPath: string): string {
  const tail: string[] = []
  let current = absPath
  while (true) {
    const parent = dirname(current)
    if (parent === current) throw new GateError(`cannot resolve baseline path ${absPath}.`)
    tail.push(basename(current))
    current = parent
    const real = tryRealpath(current)
    if (real !== undefined) return join(real, ...tail.toReversed())
  }
}

function tryRealpath(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch (error) {
    if (isMissingAncestorError(error)) return undefined
    throw error
  }
}

function isMissingAncestorError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  return error.code === 'ENOENT' || error.code === 'ENOTDIR'
}

function resolveBase(cwd: string, env: Env): string {
  const head = git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  if (head === undefined) {
    throw new GateError(
      'baseline mode compares against Git history, and this repository has no commit yet.',
    )
  }
  const event = env.GITHUB_ACTIONS === 'true' ? env.GITHUB_EVENT_NAME : undefined
  if (event === 'pull_request') return pullRequestBase(cwd, head, env)
  if (event === 'push') return pushBase(cwd, head, env)
  return localBase(cwd)
}

// A full commit ID, SHA-1 or SHA-256. Anything shorter or symbolic could name another commit.
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const FETCH_PULL_REQUEST =
  "Check out the pull request's merge commit (actions/checkout's default) with fetch-depth: 2."

/**
 * The synthetic merge commit's first parent. HEAD must be that merge commit (GITHUB_SHA) and its second
 * parent the pull request's head, so a checkout of the branch itself, even a merge, is never read as one.
 */
function pullRequestBase(cwd: string, head: string, env: Env): string {
  const merge = eventCommit(env.GITHUB_SHA, 'GITHUB_SHA')
  if (head !== merge) {
    throw new GateError(
      `HEAD is ${head}, not the pull request's merge commit ${merge}. ${FETCH_PULL_REQUEST}`,
    )
  }
  const pullRequest = eventPayload(env).pull_request
  const branchHead =
    isRecord(pullRequest) && isRecord(pullRequest.head) ? pullRequest.head.sha : undefined
  const expected = eventCommit(branchHead, "the event's pull_request.head.sha")
  const parents = (git(cwd, ['rev-list', '--parents', '-n', '1', 'HEAD']) ?? '').split(' ').slice(1)
  const [first, second] = parents
  if (parents.length === 2 && first !== undefined && second === expected) return first
  throw new GateError(
    `HEAD ${head} is not a fetched merge of the pull request's head ${expected}. ${FETCH_PULL_REQUEST}`,
  )
}

/**
 * The commit before the push, which must be a fetched ancestor of HEAD; HEAD^ when the push created the
 * branch. A force push has no such commit, so it fails rather than comparing with some other commit.
 */
function pushBase(cwd: string, head: string, env: Env): string {
  const after = eventCommit(env.GITHUB_SHA, 'GITHUB_SHA')
  if (head !== after)
    throw new GateError(`HEAD is ${head}, not the pushed commit ${after}. Check out GITHUB_SHA.`)
  const before = eventCommit(eventPayload(env).before, "the push event's before")
  if (/^0+$/.test(before)) return newBranchBase(cwd)
  // Git counts a commit as its own ancestor, so a push from HEAD to HEAD would compare a tree with itself.
  if (before === head) {
    throw new GateError(
      `the push event's before is HEAD itself (${head}), so the comparison base is unknown.`,
    )
  }
  if (git(cwd, ['merge-base', '--is-ancestor', before, 'HEAD']) !== undefined) return before
  throw new GateError(
    `the push's previous commit ${before} is not a fetched ancestor of HEAD. Fetch it and the pushed history: git fetch --no-tags origin ${before} && git fetch --no-tags --unshallow origin. A force push has no comparison base; push new commits instead.`,
  )
}

function newBranchBase(cwd: string): string {
  const parent = git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^'])
  if (parent !== undefined) return parent
  throw new GateError(
    'this push created a branch, so the comparison base is HEAD^, which is not fetched. Check out with fetch-depth: 2.',
  )
}

function eventCommit(value: unknown, name: string): string {
  if (typeof value === 'string' && COMMIT_ID.test(value)) return value
  throw new GateError(
    `${name} is ${JSON.stringify(value) ?? 'missing'}, not a full commit ID, so the comparison base is unknown.`,
  )
}

function eventPayload(env: Env): Record<string, unknown> {
  const path = env.GITHUB_EVENT_PATH
  if (path === undefined || !existsSync(path)) {
    throw new GateError(
      'GITHUB_EVENT_PATH does not name the event payload, so the comparison base is unknown.',
    )
  }
  return readRecord(path)
}

function localBase(cwd: string): string {
  if (git(cwd, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main']) === undefined) {
    throw new GateError(
      'there is no origin/main to find the comparison base with. Run: git fetch origin main',
    )
  }
  const base = git(cwd, ['merge-base', 'HEAD', 'refs/remotes/origin/main'])
  if (base !== undefined) return base
  throw new GateError(
    'HEAD and origin/main share no fetched history, so the comparison base is unknown. Run: git fetch --unshallow origin main',
  )
}

/** Runs git and returns its output, trimmed unless asked not to, or undefined when it fails. */
function git(cwd: string, args: readonly string[], trim = true): string | undefined {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.error) throw new GateError(`cannot run git: ${result.error.message}.`)
  if (result.status !== 0) return undefined
  return trim ? result.stdout.trim() : result.stdout
}
