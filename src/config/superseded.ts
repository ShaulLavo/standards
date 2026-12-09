import { spawnSync } from 'node:child_process'
import { basename, dirname } from 'node:path'
import { GateError } from '../gate.ts'

/**
 * Config files standards.json replaces, by the names the native tools discover, each mapped to the
 * standards.json key that holds its settings now.
 */
const SUPERSEDED: readonly (readonly [RegExp, string])[] = [
  [/^\.oxlintrc\.jsonc?$/, 'oxlint'],
  [/^\.oxfmtrc\.jsonc?$/, 'oxfmt'],
  [/^\.oxfmtignore$/, 'exclude'],
  [/^\.?knip\.jsonc?$/, 'knip'],
  [/^\.jscpd\.json$/, 'dupes'],
  [/^cccc\.toml$/, 'codequality'],
  [/^structure-lint\.toml$/, 'structure'],
  [/^\.unknot\.json$/, 'structure'],
  [/^\.standards\.json$/, 'minVersion'],
  [/^standards\.json$/, 'the root standards.json'],
]

/** Config files written as code: only the root copy is a project config; elsewhere it is source. */
const ROOT_ONLY: readonly (readonly [RegExp, string])[] = [
  [/^oxlint\.config\.[^/]+$/, 'oxlint'],
  [/^oxfmt\.config\.[^/]+$/, 'oxfmt'],
  [/^knip\.config\.[^/]+$|^knip\.[cm]?[jt]s$/, 'knip'],
]

/** Root files the gates generate from standards.json; Git ignores them by design. */
const GENERATED = new Set(['.oxlintrc.json', '.oxfmtrc.json'])

/**
 * Fails when Git tracks, or would add, a config file that standards.json replaces, including a second
 * standards.json below the root. The one exemption is an inactive tree: a directory under an entry
 * every tool honors that ends in `/**`, so its whole subtree is excluded, as test fixtures are. There,
 * no in-scope source sits where a tool or editor would discover the file. A file-only glob, or
 * excluding the config file itself, is no exemption.
 */
export function rejectSuperseded(root: string, excluded: readonly string[]): void {
  const found = supersededFiles(root, excluded, ['--cached', '--others', '--exclude-standard'])
  const first = found.find((file) => file !== 'standards.json')
  if (first === undefined) return
  throw new GateError(
    `${first} is superseded by standards.json: move its settings to "${supersededKey(first)}" and delete it.`,
  )
}

/**
 * Git-ignored files standards.json replaces. Gates pass their config explicitly, but an editor may
 * still pick one of these up, so `doctor` names them.
 */
export function ignoredLeftovers(root: string, excluded: readonly string[]): string[] {
  return supersededFiles(root, excluded, [
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
  ]).filter((file) => !GENERATED.has(file) && file !== 'standards.json')
}

function supersededFiles(
  root: string,
  excluded: readonly string[],
  listing: readonly string[],
): string[] {
  const result = spawnSync('git', ['ls-files', '-z'].concat(listing), {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
  if (result.error) throw new GateError(`cannot run git: ${result.error.message}.`)
  if (result.status !== 0)
    throw new GateError(`cannot list files with git in ${root}: ${result.stderr.trim()}.`)
  // A "<dir>/**" entry excludes everything below <dir>, so <dir> itself, or any directory under
  // it, is an inactive tree. A root file never is.
  const subtrees = excluded
    .filter((glob) => glob.endsWith('/**'))
    .map((glob) => glob.slice(0, -'/**'.length).split('/'))
  return result.stdout
    .split('\0')
    .filter((file) => file !== '' && !inactiveDir(subtrees, dirname(file)))
    .filter((file) => supersededKey(file) !== undefined)
}

function inactiveDir(subtrees: readonly (readonly string[])[], dir: string): boolean {
  if (dir === '.') return false
  const segments = dir.split('/')
  return subtrees.some((glob) =>
    segments.some((_, index) => matchSegments(glob, segments.slice(0, index + 1))),
  )
}

/**
 * Matches a portable glob, split on "/", against path segments: "**" spans any number of segments
 * and "*" stays within one. Literal, so a segment keeps its spaces, unlike gitignore matching.
 */
function matchSegments(glob: readonly string[], segments: readonly string[]): boolean {
  const [head, ...rest] = glob
  if (head === undefined) return segments.length === 0
  if (head === '**')
    return (
      segments.some((_, skip) => matchSegments(rest, segments.slice(skip))) ||
      matchSegments(rest, [])
    )
  const [first, ...others] = segments
  return first !== undefined && segmentPattern(head).test(first) && matchSegments(rest, others)
}

function segmentPattern(segment: string): RegExp {
  const literal = segment.split('*').map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&'))
  return new RegExp(`^${literal.join('[^/]*')}$`)
}

function supersededKey(file: string): string | undefined {
  const patterns = file.includes('/') ? SUPERSEDED : SUPERSEDED.concat(ROOT_ONLY)
  return patterns.find(([pattern]) => pattern.test(basename(file)))?.[1]
}
