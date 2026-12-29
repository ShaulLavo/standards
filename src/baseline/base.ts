import { existsSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path, { join } from 'node:path'
import { GateError } from '../gate.ts'
import { isRecord, readRecord } from '../files.ts'

type Env = Readonly<Record<string, string | undefined>>
type PathOps = Pick<typeof path, 'isAbsolute' | 'relative' | 'resolve' | 'sep'>

/**
 * Resolve once so the baseline and configuration come from the same commit.
 * The base is resolved for the scanned tree and never falls back to HEAD:
 * - a pull request's merge commit: its first parent;
 * - a push: the commit before the push, or HEAD^ for a new branch;
 * - anywhere else: the merge base of HEAD and origin's default branch (origin/HEAD or origin/main).
 */
export function comparisonBase(cwd: string, env: Env = process.env) {
  const top = git(cwd, ['rev-parse', '--show-toplevel'])
  if (top === undefined)
    throw new GateError(`baseline mode needs a Git repository; ${cwd} is not in one.`)
  const base = resolveBase(cwd, env)
  const realTop = realpathSync.native(top)
  return {
    readBaseline: (file: string) => readBlob(realTop, base, baselinePath(realTop, cwd, file)),
    readRoot: (gitPath: string) => readBlob(realTop, base, gitPath),
  }
}

function baselinePath(realTop: string, cwd: string, file: string) {
  const rawPath = joinRawPath(realpathSync.native(cwd), file)
  const resolved = resolvePathAllowMissing(rawPath)
  const rel = requireWithinRepo(realTop, resolved, file)
  return rel.split('\\').join('/')
}

function readBlob(realTop: string, base: string, gitPath: string): string | null {
  const listed = git(realTop, ['ls-tree', '--full-tree', '--name-only', base, '--', gitPath])
  if (listed === undefined)
    throw new GateError(`cannot list ${gitPath} at the comparison base ${base}.`)
  if (listed === '') return null
  const text = git(realTop, ['cat-file', 'blob', `${base}:${gitPath}`], false)
  if (text === undefined)
    throw new GateError(`cannot read ${gitPath} at the comparison base ${base}.`)
  return text
}

export function joinRawPath(baseDir: string, file: string, ops: PathOps = path): string {
  if (ops.isAbsolute(file)) return file
  if (ops.sep === '\\' && /^[A-Za-z]:/.test(file)) {
    if (/^[A-Za-z]:/.test(baseDir) && file[0]!.toUpperCase() === baseDir[0]!.toUpperCase()) {
      const rest = file.slice(2)
      return rest === '' ? baseDir : `${baseDir}${ops.sep}${rest}`
    }
    return ops.resolve(baseDir, file)
  }
  return `${baseDir}${ops.sep}${file}`
}

export function requireWithinRepo(
  root: string,
  target: string,
  original: string,
  ops: PathOps = path,
): string {
  const rel = ops.relative(root, target)
  const outside =
    rel === '' ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith(`..${ops.sep}`) ||
    ops.isAbsolute(rel)
  if (outside) throw new GateError(`baseline path ${original} is outside repository root ${root}.`)
  return rel
}

function resolvePathAllowMissing(rawPath: string): string {
  const direct = tryRealpath(rawPath)
  if (direct !== undefined) return direct
  const tail: string[] = []
  let current = rawPath
  while (true) {
    const split = splitRawLast(current)
    if (split === undefined) throw new GateError(`cannot resolve baseline path ${rawPath}.`)
    tail.push(split.base)
    current = split.parent
    const real = tryRealpath(current)
    if (real !== undefined) return join(real, ...tail.toReversed())
  }
}

// Peels off the final path element without lexically collapsing earlier `..` segments.
function splitRawLast(raw: string): { parent: string; base: string } | undefined {
  const root = path.parse(raw).root
  let rest = raw.slice(root.length)
  while (rest.length > 0 && isSeparator(rest[rest.length - 1])) {
    rest = rest.slice(0, -1)
  }
  if (rest.length === 0) return undefined
  let sepIdx = -1
  for (let i = rest.length - 1; i >= 0; i--) {
    if (isSeparator(rest[i])) {
      sepIdx = i
      break
    }
  }
  if (sepIdx < 0) return { parent: root, base: rest }
  let prefix = rest.slice(0, sepIdx)
  while (prefix.length > 0 && isSeparator(prefix[prefix.length - 1])) {
    prefix = prefix.slice(0, -1)
  }
  return { parent: `${root}${prefix}`, base: rest.slice(sepIdx + 1) }
}

function isSeparator(ch: string | undefined): boolean {
  return ch === '/' || ch === path.sep
}

function tryRealpath(target: string): string | undefined {
  try {
    return realpathSync.native(target)
  } catch (error) {
    if (isMissingOrNotDirError(error)) return undefined
    throw error
  }
}

export const FS_ERROR_CODE = {
  ENOENT: 'ENOENT',
  ENOTDIR: 'ENOTDIR',
} as const

function isMissingOrNotDirError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  return error.code === FS_ERROR_CODE.ENOENT || error.code === FS_ERROR_CODE.ENOTDIR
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

const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

interface LocalDefaultRef {
  readonly commit: string
  readonly label: string
  readonly fetchAdvice: string
}

function localBase(cwd: string): string {
  const ref = resolveLocalDefaultRef(cwd)
  if (ref === undefined) {
    throw new GateError(
      'there is no origin/main to find the comparison base with. Run: git fetch origin main',
    )
  }
  const base = git(cwd, ['merge-base', 'HEAD', ref.commit])
  if (base !== undefined) return base
  throw new GateError(
    `HEAD and ${ref.label} share no fetched history, so the comparison base is unknown. Run: ${ref.fetchAdvice}`,
  )
}

function resolveLocalDefaultRef(cwd: string): LocalDefaultRef | undefined {
  const originHead = resolveOriginHead(cwd)
  if (originHead !== undefined) return originHead
  const mainCommit = git(cwd, ['show-ref', '--verify', '--hash', '--', 'refs/remotes/origin/main'])
  if (mainCommit !== undefined) {
    return {
      commit: mainCommit,
      label: 'origin/main',
      fetchAdvice: 'git fetch --unshallow origin main',
    }
  }
  return undefined
}

function resolveOriginHead(cwd: string): LocalDefaultRef | undefined {
  const rawBytes = gitBytes(cwd, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])
  if (rawBytes === undefined) return undefined
  const targetBytes = stripLineEndingBytes(rawBytes)
  const prefix = Buffer.from('refs/remotes/origin/')
  if (
    targetBytes.length <= prefix.length ||
    !targetBytes.subarray(0, prefix.length).equals(prefix)
  ) {
    return undefined
  }
  // Resolve refs/remotes/origin/HEAD directly inside Git so non-UTF-8 tracking ref names
  // stay byte-exact and never pass through decoded CLI arguments.
  const commit = git(cwd, ['show-ref', '--verify', '--hash', '--', 'refs/remotes/origin/HEAD'])
  if (commit === undefined) return undefined
  const branch = decodeStrictUtf8(targetBytes.subarray(prefix.length))
  if (branch === undefined) {
    return { commit, label: 'origin/HEAD', fetchAdvice: 'git fetch --unshallow origin' }
  }
  return {
    commit,
    label: `origin/${branch}`,
    fetchAdvice: `git fetch --unshallow origin ${branch}`,
  }
}

function decodeStrictUtf8(bytes: Uint8Array): string | undefined {
  try {
    return UTF8_STRICT.decode(bytes)
  } catch {
    return undefined
  }
}

function stripLineEndingBytes(bytes: Buffer): Buffer {
  if (bytes.length >= 2 && bytes[bytes.length - 2] === 0x0d && bytes[bytes.length - 1] === 0x0a) {
    return bytes.subarray(0, -2)
  }
  if (bytes.length >= 1 && bytes[bytes.length - 1] === 0x0a) {
    return bytes.subarray(0, -1)
  }
  return bytes
}

function gitBytes(cwd: string, args: readonly string[]): Buffer | undefined {
  const result = spawnSync('git', args, { cwd })
  if (result.error) throw new GateError(`cannot run git: ${result.error.message}.`)
  if (result.status !== 0) return undefined
  return result.stdout
}

/** Runs git and returns its output, trimmed unless asked not to, or undefined when it fails. */
function git(cwd: string, args: readonly string[], trim = true): string | undefined {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.error) throw new GateError(`cannot run git: ${result.error.message}.`)
  if (result.status !== 0) return undefined
  return trim ? result.stdout.trim() : result.stdout
}
