import { existsSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { relative } from 'node:path'
import { GateError } from '../gate.ts'
import { readRecord } from '../files.ts'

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
  const path = relative(realpathSync(top), realpathSync(file)).split('\\').join('/')
  const listed = git(cwd, ['ls-tree', '--name-only', base, '--', path])
  if (listed === undefined)
    throw new GateError(`cannot list ${path} at the comparison base ${base}.`)
  if (listed === '') return null
  const text = git(cwd, ['cat-file', 'blob', `${base}:${path}`], false)
  if (text === undefined) throw new GateError(`cannot read ${path} at the comparison base ${base}.`)
  return text
}

function resolveBase(cwd: string, env: Env): string {
  if (git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']) === undefined) {
    throw new GateError(
      'baseline mode compares against Git history, and this repository has no commit yet.',
    )
  }
  const event = env.GITHUB_ACTIONS === 'true' ? env.GITHUB_EVENT_NAME : undefined
  if (event === 'pull_request') return pullRequestBase(cwd)
  if (event === 'push') return pushBase(cwd, env)
  return localBase(cwd)
}

function pullRequestBase(cwd: string): string {
  const parents = (git(cwd, ['rev-list', '--parents', '-n', '1', 'HEAD']) ?? '').split(' ').slice(1)
  const first = parents[0]
  if (parents.length >= 2 && first !== undefined) return first
  throw new GateError(
    "HEAD is not the pull request's merge commit with both parents fetched. Check out the merge commit (actions/checkout's default) with fetch-depth: 2.",
  )
}

function pushBase(cwd: string, env: Env): string {
  const before = pushedFrom(env)
  if (before === undefined) {
    const parent = git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^'])
    if (parent !== undefined) return parent
    throw new GateError(
      'this push created a branch, so the comparison base is HEAD^, which is not fetched. Check out with fetch-depth: 2.',
    )
  }
  if (git(cwd, ['cat-file', '-e', `${before}^{commit}`]) !== undefined) return before
  throw new GateError(
    `the comparison base of this push, ${before}, is not fetched. Run: git fetch --depth=1 origin ${before}`,
  )
}

/** The commit a push started from, or undefined for a push that created the branch. */
function pushedFrom(env: Env): string | undefined {
  const path = env.GITHUB_EVENT_PATH
  if (path === undefined || !existsSync(path)) {
    throw new GateError(
      'GITHUB_EVENT_PATH does not name the push event, so the comparison base is unknown.',
    )
  }
  const before = readRecord(path).before
  if (typeof before !== 'string' || /^0+$/.test(before)) return undefined
  return before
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
