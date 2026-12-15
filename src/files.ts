import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser/lib/esm/main.js'
import { GateError } from './gate.ts'

/** Reads a JSON or JSONC file. A missing or malformed file is a fail-closed error. */
export function readJsonc(path: string): unknown {
  if (!existsSync(path)) throw new GateError(`${path} does not exist.`)
  return parseJsonc(readFileSync(path, 'utf8'), path)
}

export function parseJsonc(text: string, path: string): unknown {
  const errors: ParseError[] = []
  const value: unknown = parse(text, errors, { allowTrailingComma: true })
  const first = errors[0]
  if (first)
    throw new GateError(
      `cannot parse ${path}: ${printParseErrorCode(first.error)} at offset ${first.offset}.`,
    )
  return value
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readRecord(path: string): Record<string, unknown> {
  const value = readJsonc(path)
  if (!isRecord(value)) throw new GateError(`${path} must contain a JSON object.`)
  return value
}

const GIT_LISTING_BUFFER = 1024 * 1024 * 1024

/** Tracked and untracked files that Git doesn't ignore, relative to `cwd`. */
export function listFiles(cwd: string): string[] {
  const result = spawnSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    // Large monorepos list tens of megabytes of paths.
    { cwd, encoding: 'utf8', maxBuffer: GIT_LISTING_BUFFER },
  )
  if (result.error) throw new GateError(`cannot run git to list files: ${result.error.message}.`)
  if (result.status !== 0) {
    throw new GateError(
      `cannot list files with git in ${cwd}: ${result.stderr.trim()}. Run the gate inside a Git work tree.`,
    )
  }
  // Deleted but still tracked files are listed too; they have nothing to scan.
  return result.stdout.split('\0').filter((file) => file !== '' && existsSync(join(cwd, file)))
}

/**
 * Untracked paths under `scope` (relative to `root`) that Git ignores, relative to `root`. A wholly
 * ignored directory is one entry ending in "/". Gates that walk the tree themselves exclude these,
 * so every gate scans what Git would add.
 */
export function listIgnored(root: string, scope: string): string[] {
  const result = spawnSync(
    'git',
    [
      '--literal-pathspecs',
      'ls-files',
      '-z',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
      '--',
      scope,
    ],
    { cwd: root, maxBuffer: GIT_LISTING_BUFFER },
  )
  if (result.error)
    throw new GateError(`cannot run git to list ignored files: ${result.error.message}.`)
  if (result.status !== 0) {
    throw new GateError(
      `cannot list ignored files with git in ${root}: ${result.stderr.toString().trim()}.`,
    )
  }
  return splitPaths(result.stdout).map(decodePath)
}

function splitPaths(listing: Buffer): Buffer[] {
  const paths: Buffer[] = []
  let start = 0
  for (let end = listing.indexOf(0); end !== -1; end = listing.indexOf(0, start)) {
    if (end > start) paths.push(listing.subarray(start, end))
    start = end + 1
  }
  return paths
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** A Git-listed path as text; a name that isn't UTF-8 can't be matched exactly, so it fails. */
function decodePath(path: Buffer): string {
  try {
    return UTF8.decode(path)
  } catch {
    throw new GateError(
      `Git ignores a path that isn't valid UTF-8 (${JSON.stringify(path.toString('latin1'))}); rename it or delete it.`,
    )
  }
}

/**
 * `listFiles` minus symlinks, files below a symlinked directory and submodule checkouts: the regular
 * files an analyzer handed an explicit file list should read, so nothing it follows escapes the
 * caller's filter.
 */
export function listRegularFiles(cwd: string): string[] {
  const linked = new Map<string, boolean>()
  const symlinked = (dir: string): boolean => {
    if (dir === '.') return false
    const known = linked.get(dir)
    if (known !== undefined) return known
    const result = lstatSync(join(cwd, dir)).isSymbolicLink() || symlinked(dirname(dir))
    linked.set(dir, result)
    return result
  }
  return listFiles(cwd).filter(
    (file) => lstatSync(join(cwd, file)).isFile() && !symlinked(dirname(file)),
  )
}
