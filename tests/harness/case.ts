import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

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
export const HANG_CAP_MS = 120_000
// Every process a case starts inherits this variable, which finds descendants that left its process group.
const MARKER = 'STANDARDS_FIXTURE_RUN'

export function loadCase(dir: string, name: string): FixtureCase {
  const raw: unknown = JSON.parse(readFileSync(join(dir, 'case.json'), 'utf8'))
  if (!isRecord(raw)) throw new Error(`${name}: case.json must be an object`)
  const command = stringList(raw.command, `${name}: command`)
  if (command.length === 0) throw new Error(`${name}: command must not be empty`)
  if (typeof raw.description !== 'string' || raw.description.trim() === '') {
    throw new Error(`${name}: description is required`)
  }
  const exitCode = raw.exitCode
  if (typeof exitCode !== 'number' || !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) {
    throw new Error(`${name}: exitCode must be an integer from 0 to 255`)
  }
  const stdout = expectedText(raw.stdout, `${name}: stdout`)
  const stderr = expectedText(raw.stderr, `${name}: stderr`)
  // A failure case must name what the gate said, or any crash would satisfy it.
  if (exitCode !== 0 && stdout.length + stderr.length === 0) {
    throw new Error(`${name}: a nonzero exitCode needs at least one expected diagnostic`)
  }
  rejectSymlinks(join(dir, 'tree'), name)
  return { name, dir, description: raw.description, command, exitCode, stdout, stderr }
}

/** Runs the case in a scratch copy of `tree/`, so fixtures never change on disk. */
export async function runCase(fixture: FixtureCase, timeoutMs = HANG_CAP_MS): Promise<CaseResult> {
  const scratch = mkdtempSync(join(tmpdir(), 'standards-fixture-'))
  const work = join(scratch, 'work')
  const home = join(scratch, 'home')
  mkdirSync(home)
  try {
    const tree = join(fixture.dir, 'tree')
    if (existsSync(tree)) cpSync(tree, work, { recursive: true })
    if (!existsSync(work)) mkdirSync(work)
    return await execute(fixture, work, caseEnv(scratch, home, randomUUID()), timeoutMs)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function execute(
  fixture: FixtureCase,
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<CaseResult> {
  // `detached` gives the case its own process group, so the whole tree can be stopped.
  const child = Bun.spawn(expandCommand(fixture.command), {
    detached: true,
    cwd,
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const runId = env[MARKER] ?? ''
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    stopRun(child.pid, runId)
  }, timeoutMs)
  const exitCode = await child.exited
  clearTimeout(timer)
  // Stopping leftovers also closes any pipe they held, so reading output can't hang.
  const leftover = stopRun(child.pid, runId)
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  const abnormal = abnormalExit(timedOut, child.signalCode, timeoutMs).concat(
    leftover && !timedOut ? ['left processes running after exit'] : [],
  )
  const problems = abnormal.length > 0 ? abnormal : compare(fixture, exitCode, stdout, stderr)
  return { exitCode, stdout, stderr, problems }
}

function abnormalExit(timedOut: boolean, signalCode: string | number | null, timeoutMs: number): string[] {
  if (timedOut) return [`timed out after ${timeoutMs} ms`]
  if (signalCode) return [`killed by ${signalCode}`]
  return []
}

/** Kills everything the case left running and reports whether anything was. */
function stopRun(pid: number, runId: string): boolean {
  const group = killQuietly(-pid)
  // A descendant can leave the process group (setsid); on Linux its inherited marker still finds it.
  const strays = markedProcesses(runId).filter((stray) => killQuietly(stray))
  return group || strays.length > 0
}

function killQuietly(pid: number): boolean {
  try {
    process.kill(pid, 'SIGKILL')
    return true
  } catch {
    return false
  }
}

function markedProcesses(runId: string): number[] {
  if (!existsSync('/proc')) return []
  const needle = `${MARKER}=${runId}`
  return readdirSync('/proc')
    .filter((entry) => /^[0-9]+$/.test(entry))
    .filter((entry) => readEnviron(entry).split('\0').includes(needle))
    .map(Number)
}

function readEnviron(pid: string): string {
  try {
    return readFileSync(`/proc/${pid}/environ`, 'latin1')
  } catch {
    return ''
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

/**
 * A deliberate environment: nothing from the caller's shell leaks in, Git can't find a
 * repository above the scratch directory, and user-level tool config resolves to an empty home.
 */
function caseEnv(scratch: string, home: string, runId: string): Record<string, string> {
  return {
    [MARKER]: runId,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    TMPDIR: scratch,
    LANG: 'C.UTF-8',
    STANDARDS_REPO: REPO_ROOT,
    GIT_CEILING_DIRECTORIES: dirname(scratch),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
  }
}

// `$STANDARDS_REPO` lets a case reach this checkout's sources without depending on its own location.
function expandCommand(command: readonly string[]): string[] {
  return command.map((part) => part.replaceAll('$STANDARDS_REPO', REPO_ROOT))
}

// A symlink in a copied tree could point back at the fixture and let a case modify it.
function rejectSymlinks(dir: string, name: string): void {
  if (!lstatExists(dir)) return
  if (lstatSync(dir).isSymbolicLink()) throw new Error(`${name}: tree is a symlink; fixtures may not contain links`)
  for (const entry of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    if (lstatSync(join(dir, entry)).isSymbolicLink()) {
      throw new Error(`${name}: tree/${entry} is a symlink; fixtures may not contain links`)
    }
  }
}

function lstatExists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined
}

function expectedText(value: unknown, label: string): string[] {
  const list = stringList(value ?? [], label)
  if (list.some((text) => text.trim() === '')) throw new Error(`${label} may not contain blank entries`)
  return list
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
