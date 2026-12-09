import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser/lib/esm/main.js'
import { GateError } from './gate.ts'

/** Reads a JSON or JSONC file. A missing or malformed file is a fail-closed error. */
export function readJsonc(path: string): unknown {
  if (!existsSync(path)) throw new GateError(`${path} does not exist.`)
  const errors: ParseError[] = []
  const value: unknown = parse(readFileSync(path, 'utf8'), errors, { allowTrailingComma: true })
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

/** Tracked and untracked files that Git doesn't ignore, relative to `cwd`. */
export function listFiles(cwd: string): string[] {
  const result = spawnSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    {
      cwd,
      encoding: 'utf8',
    },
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
 * `listFiles` minus symlinks and submodule checkouts: the regular files an analyzer handed an explicit
 * file list should read, so nothing it recurses into or follows escapes the caller's filter.
 */
export function listRegularFiles(cwd: string): string[] {
  return listFiles(cwd).filter((file) => lstatSync(join(cwd, file)).isFile())
}
