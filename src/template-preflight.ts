import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { STANDARDS_CONFIG, validateMinVersionConfig } from './compatibility.ts'
import { isRecord, readRecord } from './files.ts'
import { GateError } from './gate.ts'
import { PACKAGE_VERSION } from './package.ts'

const REMOTE_URL_PREFIX = /^(?:https?:\/\/|file:\/\/|ssh:\/\/|git:\/\/|git\+|gh:|gl:)/
const SCP_GIT_URL = /^[^/\s@]+@[^/\s:]+:.+$/
// Non-prerelease PEP 440 versions matching Copier's get_latest_tag(use_prereleases=False).
const PEP440_RELEASE =
  /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:(?:[._-]?post(?:[._-]?(\d+))?)|-(\d+))?(?:\+([a-z0-9._-]+))?$/i

interface Pep440Release {
  readonly epoch: number
  readonly release: readonly number[]
  readonly post: number
  readonly local: readonly (number | string)[]
}

type TemplateSource =
  | { readonly kind: 'local-dir'; readonly path: string; readonly display: string }
  | { readonly kind: 'local-git'; readonly path: string; readonly display: string }
  | { readonly kind: 'remote-git'; readonly gitUrl: string; readonly display: string }

/**
 * Resolves a template source and revision using Copier's own repo/tag rules, checks
 * `.standards.json` before Copier prompts or renders, and returns the pinned `--vcs-ref`
 * for Copier to render.
 */
export function preflightTemplateSource(input: {
  readonly cwd: string
  readonly source: string
  readonly explicitVcsRef: string | undefined
  readonly usingDefaultTemplate: boolean
}): string | undefined {
  const target = classifySource(input.cwd, input.source)
  if (target.kind === 'local-dir') {
    preflightDirectory(target.path, target.display)
    return undefined
  }
  const ref = resolveTargetRef(target, input.explicitVcsRef, input.usingDefaultTemplate)
  if (target.kind === 'local-git') {
    return preflightLocalGit(target.path, ref, target.display)
  }
  return preflightRemoteGit(target.gitUrl, ref, target.display)
}

function classifySource(cwd: string, source: string): TemplateSource {
  if (REMOTE_URL_PREFIX.test(source) || SCP_GIT_URL.test(source)) {
    return { kind: 'remote-git', gitUrl: normalizeGitUrl(source), display: source }
  }
  const localDir = resolve(cwd, source)
  if (!existsSync(localDir) || !statSync(localDir).isDirectory()) {
    throw new GateError(`template "${source}" does not exist as a directory or Git URL.`)
  }
  return isGitRepoRoot(localDir)
    ? { kind: 'local-git', path: localDir, display: source }
    : { kind: 'local-dir', path: localDir, display: source }
}

function normalizeGitUrl(source: string): string {
  if (source.startsWith('git+')) return source.slice(4)
  if (source.startsWith('gh:')) return `https://github.com/${source.slice(3)}.git`
  if (source.startsWith('gl:')) return `https://gitlab.com/${source.slice(3)}.git`
  return source
}

function isGitRepoRoot(dir: string): boolean {
  const top = runGit(['-C', dir, 'rev-parse', '--show-toplevel'])
  if (top.status !== 0) return false
  const topPath = top.stdout.trim()
  if (topPath === '') return false
  return realpathSync(topPath) === realpathSync(dir)
}

function resolveTargetRef(
  target: Exclude<TemplateSource, { readonly kind: 'local-dir' }>,
  explicitVcsRef: string | undefined,
  usingDefaultTemplate: boolean,
): string {
  if (explicitVcsRef !== undefined) return explicitVcsRef
  if (usingDefaultTemplate) return `v${PACKAGE_VERSION}`
  const gitUrl = target.kind === 'local-git' ? target.path : target.gitUrl
  return latestPep440Tag(gitUrl, target.display) ?? 'HEAD'
}

function preflightDirectory(dir: string, display: string): void {
  const subdir = readDirectorySubdir(dir)
  const manifestRel = subdir ? `${subdir}/${STANDARDS_CONFIG}` : STANDARDS_CONFIG
  const manifestPath = join(dir, manifestRel)
  if (!existsSync(manifestPath)) {
    throw new GateError(`template ${display} is missing ${manifestRel}.`)
  }
  validateMinVersionConfig(readRecord(manifestPath), manifestPath)
}

function preflightLocalGit(repoDir: string, ref: string, display: string): string {
  if (ref === 'HEAD' && isDirtyWorktree(repoDir)) {
    preflightDirectory(repoDir, `${display} (HEAD)`)
    return 'HEAD'
  }
  const commit = resolveLocalCommit(repoDir, ref, display)
  preflightGitCommit(repoDir, commit, `${display} (${ref})`)
  return isLocalTag(repoDir, ref) ? ref : commit
}

function preflightRemoteGit(gitUrl: string, ref: string, display: string): string {
  const tempDir = mkdtempSync(join(tmpdir(), 'standards-preflight-'))
  try {
    const init = runGit(['-C', tempDir, 'init', '-q'])
    if (init.status !== 0) {
      throw new GateError(`git init failed during preflight: ${(init.stderr + init.stdout).trim()}`)
    }
    const fetched = runGit([
      '-C',
      tempDir,
      'fetch',
      '--quiet',
      '--depth',
      '1',
      '--no-tags',
      '--',
      gitUrl,
      ref,
    ])
    if (fetched.status !== 0) {
      throw new GateError(
        `failed to fetch template ${display} at ${ref}: ${(fetched.stderr + fetched.stdout).trim()}`,
      )
    }
    const commit = resolveLocalCommit(tempDir, 'FETCH_HEAD', `${display} (${ref})`)
    preflightGitCommit(tempDir, commit, `${display} (${ref})`)
    return isRemoteTag(gitUrl, ref) ? ref : commit
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

function preflightGitCommit(repoDir: string, commit: string, label: string): void {
  const subdir = readGitSubdir(repoDir, commit)
  const manifestRel = subdir ? `${subdir}/${STANDARDS_CONFIG}` : STANDARDS_CONFIG
  const shown = runGit(['-C', repoDir, 'show', `${commit}:${manifestRel}`])
  if (shown.status !== 0) {
    throw new GateError(
      `template ${label} is missing ${manifestRel}: ${(shown.stderr + shown.stdout).trim()}`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(shown.stdout)
  } catch {
    throw new GateError(`cannot parse ${label} ${manifestRel}.`)
  }
  validateMinVersionConfig(parsed, `${label} ${manifestRel}`)
}

function resolveLocalCommit(repoDir: string, ref: string, display: string): string {
  const resolved = runGit(['-C', repoDir, 'rev-parse', '--verify', `${ref}^{commit}`])
  if (resolved.status !== 0) {
    throw new GateError(
      `cannot resolve template revision "${ref}" in ${display}: ${(resolved.stderr + resolved.stdout).trim()}`,
    )
  }
  return resolved.stdout.trim()
}

function isDirtyWorktree(repoDir: string): boolean {
  const status = runGit(['-C', repoDir, 'status', '--porcelain'])
  return status.status === 0 && status.stdout.trim() !== ''
}

function isLocalTag(repoDir: string, ref: string): boolean {
  return runGit(['-C', repoDir, 'show-ref', '--verify', '--quiet', `refs/tags/${ref}`]).status === 0
}

function isRemoteTag(gitUrl: string, ref: string): boolean {
  const ls = runGit(['ls-remote', '--tags', '--refs', '--', gitUrl, `refs/tags/${ref}`])
  return ls.status === 0 && ls.stdout.trim() !== ''
}

function readDirectorySubdir(dir: string): string {
  for (const name of ['copier.yml', 'copier.yaml']) {
    const filePath = join(dir, name)
    if (!existsSync(filePath)) continue
    return extractSubdirectory(readFileSync(filePath, 'utf8'))
  }
  return ''
}

function readGitSubdir(repoDir: string, commit: string): string {
  for (const name of ['copier.yml', 'copier.yaml']) {
    const shown = runGit(['-C', repoDir, 'show', `${commit}:${name}`])
    if (shown.status !== 0) continue
    return extractSubdirectory(shown.stdout)
  }
  return ''
}

function extractSubdirectory(yamlSource: string): string {
  const parsed: unknown = parseYaml(yamlSource)
  if (!isRecord(parsed)) return ''
  const raw = parsed._subdirectory
  if (typeof raw !== 'string') return ''
  return raw.replace(/^\/+|\/+$/g, '')
}

function latestPep440Tag(gitUrl: string, display: string): string | undefined {
  const ls = runGit(['ls-remote', '--tags', '--refs', '--', gitUrl])
  if (ls.status !== 0) {
    throw new GateError(
      `failed to inspect template tags for ${display}: ${(ls.stderr + ls.stdout).trim()}`,
    )
  }
  const candidates = ls.stdout
    .split('\n')
    .flatMap((line) => parseTagLine(line))
    .toSorted((left, right) => comparePep440(right.version, left.version))
  return candidates[0]?.tag
}

function parseTagLine(line: string): { readonly tag: string; readonly version: Pep440Release }[] {
  const tab = line.indexOf('\t')
  if (tab === -1) return []
  const ref = line.slice(tab + 1).trim()
  if (!ref.startsWith('refs/tags/')) return []
  const tag = ref.slice('refs/tags/'.length)
  const version = parsePep440Release(tag)
  return version ? [{ tag, version }] : []
}

/** Parses non-prerelease PEP 440 version tags (`[N!]N(.N)*[.postN][+local]`). */
function parsePep440Release(raw: string): Pep440Release | undefined {
  const match = PEP440_RELEASE.exec(raw.trim())
  if (!match) return undefined
  const epoch = match[1] === undefined ? 0 : Number(match[1])
  const release = trimTrailingZeros((match[2] ?? '').split('.').map(Number))
  const post = parsePostNumber(match[0], match[3], match[4])
  const local = match[5] === undefined ? [] : parseLocalSegments(match[5])
  return { epoch, release, post, local }
}

function parsePostNumber(
  full: string,
  explicitPost: string | undefined,
  implicitPost: string | undefined,
): number {
  if (explicitPost !== undefined) return Number(explicitPost)
  if (implicitPost !== undefined) return Number(implicitPost)
  return /post/i.test(full) ? 0 : -1
}

function trimTrailingZeros(parts: readonly number[]): number[] {
  let end = parts.length
  while (end > 1 && parts[end - 1] === 0) end -= 1
  return parts.slice(0, end)
}

function parseLocalSegments(raw: string): (number | string)[] {
  return raw.split(/[._-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : part.toLowerCase()))
}

function comparePep440(left: Pep440Release, right: Pep440Release): number {
  if (left.epoch !== right.epoch) return left.epoch - right.epoch
  const releaseDiff = compareNumberTuple(left.release, right.release)
  if (releaseDiff !== 0) return releaseDiff
  if (left.post !== right.post) return left.post - right.post
  return compareLocalTuple(left.local, right.local)
}

function compareNumberTuple(left: readonly number[], right: readonly number[]): number {
  const limit = Math.max(left.length, right.length)
  for (let index = 0; index < limit; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

function compareLocalTuple(
  left: readonly (number | string)[],
  right: readonly (number | string)[],
): number {
  if (left.length === 0 && right.length === 0) return 0
  if (left.length === 0) return -1
  if (right.length === 0) return 1
  const limit = Math.min(left.length, right.length)
  for (let index = 0; index < limit; index += 1) {
    const diff = compareLocalSegment(left[index] ?? '', right[index] ?? '')
    if (diff !== 0) return diff
  }
  return left.length - right.length
}

function compareLocalSegment(left: number | string, right: number | string): number {
  if (left === right) return 0
  if (typeof left === 'number' && typeof right === 'number') return left - right
  if (typeof left === 'number') return 1
  if (typeof right === 'number') return -1
  return left < right ? -1 : 1
}

function runGit(args: readonly string[]): {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
} {
  const result = spawnSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}
