import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** One fixture case: a command run inside a scratch copy of the case's `tree/` directory. */
export interface FixtureCase {
  readonly name: string
  readonly dir: string
  readonly description: string
  readonly command: readonly string[]
  readonly exitCode: number
  readonly stdout: readonly string[]
  readonly stderr: readonly string[]
}

export interface CaseResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly problems: readonly string[]
}

const REPO_ROOT = resolve(import.meta.dir, '../..')
// Generous cap: a hung gate must fail the suite, but no assertion depends on speed.
const HANG_CAP_MS = 120_000

export function loadCase(dir: string, name: string): FixtureCase {
  const raw: unknown = JSON.parse(readFileSync(join(dir, 'case.json'), 'utf8'))
  if (!isRecord(raw)) throw new Error(`${name}: case.json must be an object`)
  const command = stringList(raw.command, `${name}: command`)
  if (command.length === 0) throw new Error(`${name}: command must not be empty`)
  if (typeof raw.description !== 'string' || raw.description === '') {
    throw new Error(`${name}: description is required`)
  }
  if (!Number.isInteger(raw.exitCode)) throw new Error(`${name}: exitCode must be an integer`)
  return {
    name,
    dir,
    description: raw.description,
    command,
    exitCode: raw.exitCode as number,
    stdout: stringList(raw.stdout ?? [], `${name}: stdout`),
    stderr: stringList(raw.stderr ?? [], `${name}: stderr`),
  }
}

/** Runs the case in a scratch copy of `tree/`, so fixtures never change on disk. */
export function runCase(fixture: FixtureCase): CaseResult {
  const scratch = mkdtempSync(join(tmpdir(), 'standards-fixture-'))
  try {
    const tree = join(fixture.dir, 'tree')
    if (existsSync(tree)) cpSync(tree, scratch, { recursive: true })
    const result = Bun.spawnSync(expandCommand(fixture.command), {
      cwd: scratch,
      env: { ...process.env, STANDARDS_REPO: REPO_ROOT },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: HANG_CAP_MS,
    })
    const stdout = result.stdout.toString()
    const stderr = result.stderr.toString()
    const exitCode = result.exitCode ?? -1
    return { exitCode, stdout, stderr, problems: compare(fixture, exitCode, stdout, stderr) }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function compare(fixture: FixtureCase, exitCode: number, stdout: string, stderr: string): string[] {
  const exitProblem =
    exitCode === fixture.exitCode ? [] : [`exit code ${exitCode}, expected ${fixture.exitCode}`]
  return exitProblem
    .concat(missing('stdout', fixture.stdout, stdout))
    .concat(missing('stderr', fixture.stderr, stderr))
}

function missing(stream: string, expected: readonly string[], actual: string): string[] {
  return expected
    .filter((text) => !actual.includes(text))
    .map((text) => `${stream} lacks ${JSON.stringify(text)}`)
}

// `$STANDARDS_REPO` lets a case reach this checkout's sources without depending on its own location.
function expandCommand(command: readonly string[]): string[] {
  return command.map((part) => part.replaceAll('$STANDARDS_REPO', REPO_ROOT))
}

function stringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`${label} must be a list of strings`)
  }
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
