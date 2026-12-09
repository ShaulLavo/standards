import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { basename, dirname, join } from 'node:path'
import { GateError } from '../gate.ts'
import { STANDARDS_FILE, type Standards } from './standards.ts'

/** Runs `run` with `text` written to a fresh scratch file, removed afterwards whatever happens. */
export async function withScratchFile<T>(
  name: string,
  text: string,
  run: (path: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'standards-config-'))
  try {
    const path = join(dir, name)
    writeFileSync(path, text)
    return await run(path)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Writes a generated config. Unchanged bytes are left alone; changed ones are written to a temporary
 * file in the same directory and renamed over the target, so gates running in parallel never read a
 * partial file.
 */
function writeGenerated(path: string, text: string): string {
  if (existsSync(path) && readFileSync(path, 'utf8') === text) return path
  mkdirSync(dirname(path), { recursive: true })
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`)
  writeFileSync(temp, text)
  renameSync(temp, path)
  return path
}

export function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

/**
 * Writes a generated config at the root, for a tool (and the editor plugins built on it) that finds
 * its config by location and anchors globs at the config's directory. The file must be Git-ignored:
 * committed, it would drift from standards.json.
 */
export function writeRootGenerated(standards: Standards, file: string, text: string): string {
  const result = git(standards.root, ['check-ignore', '-q', '--', file])
  if (result.status === 1) {
    throw new GateError(
      `${file} is generated from ${STANDARDS_FILE} at ${standards.root} but Git does not ignore it. Add "/${file}" to .gitignore.`,
    )
  }
  if (result.status !== 0) {
    throw new GateError(
      `cannot check whether ${file} is ignored in ${standards.root}: ${result.stderr.trim()}. Run the gate inside a Git work tree.`,
    )
  }
  return writeGenerated(join(standards.root, file), text)
}

function git(cwd: string, args: readonly string[]): SpawnSyncReturns<string> {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.error) throw new GateError(`cannot run git: ${result.error.message}.`)
  return result
}
