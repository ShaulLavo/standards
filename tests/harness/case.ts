import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path'

/** One fixture case: a command run inside a scratch copy of the case's `tree/` directory. */
export interface FixtureCase {
  readonly name: string
  readonly dir: string
  readonly description: string
  readonly command: readonly string[]
  readonly exitCode: number
  readonly stdout: readonly string[]
  readonly stderr: readonly string[]
  /** Symlinks to create in the scratch tree, path to target, before the command runs. */
  readonly links: Readonly<Record<string, string>>
  /** Whether to initialize a Git repository in the scratch tree first. */
  readonly git: boolean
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
  if (
    typeof exitCode !== 'number' ||
    !Number.isInteger(exitCode) ||
    exitCode < 0 ||
    exitCode > 255
  ) {
    throw new Error(`${name}: exitCode must be an integer from 0 to 255`)
  }
  const stdout = expectedText(raw.stdout, `${name}: stdout`)
  const stderr = expectedText(raw.stderr, `${name}: stderr`)
  // A failure case must name what the gate said, or any crash would satisfy it.
  if (exitCode !== 0 && stdout.length + stderr.length === 0) {
    throw new Error(`${name}: a nonzero exitCode needs at least one expected diagnostic`)
  }
  rejectSymlinks(join(dir, 'tree'), name)
  const links = linkSpecs(raw.links, name)
  if (raw.git !== undefined && typeof raw.git !== 'boolean')
    throw new Error(`${name}: git must be a boolean`)
  return {
    name,
    dir,
    description: raw.description,
    command,
    exitCode,
    stdout,
    stderr,
    links,
    git: raw.git === true,
  }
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
    const env = caseEnv(scratch, home, randomUUID())
    prepare(fixture, work, env)
    return await execute(fixture, work, env, timeoutMs)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function prepare(fixture: FixtureCase, work: string, env: Record<string, string>): void {
  const realWork = realpathSync(work)
  for (const [path, target] of Object.entries(fixture.links)) {
    createFixtureLink(fixture.name, work, realWork, path, target)
  }
  verifyRelativeLinksStayInsideWork(fixture, work, realWork)
  if (!fixture.git) return
  const init = spawnSync('git', ['init', '-q'], { cwd: work, env, encoding: 'utf8' })
  if (init.status !== 0) throw new Error(`${fixture.name}: git init failed: ${init.stderr}`)
}

function createFixtureLink(
  name: string,
  work: string,
  realWork: string,
  linkPath: string,
  target: string,
): void {
  const dest = join(work, linkPath)
  const parent = dirname(dest)
  assertAncestorsInsideWork(name, work, realWork, linkPath)
  mkdirSync(parent, { recursive: true })
  if (!isPathInside(realpathSync(parent), realWork)) {
    throw new Error(`${name}: link ${linkPath} parent escapes scratch directory`)
  }
  if (target.includes('$STANDARDS_REPO')) {
    const resolvedTarget = resolve(expand(target))
    if (!isPathInside(resolvedTarget, REPO_ROOT)) {
      throw new Error(`${name}: link ${linkPath} target escapes $STANDARDS_REPO`)
    }
    symlinkSync(resolvedTarget, dest)
    return
  }
  const candidate = resolve(parent, target)
  if (!isPathInside(deepestRealpath(candidate), realWork)) {
    throw new Error(`${name}: link ${linkPath} target "${target}" escapes scratch directory`)
  }
  symlinkSync(target, dest)
}

function assertAncestorsInsideWork(
  name: string,
  work: string,
  realWork: string,
  linkPath: string,
): void {
  const parts = normalize(linkPath).split(sep).slice(0, -1)
  let current = work
  for (const part of parts) {
    if (part === '' || part === '.') continue
    current = join(current, part)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (!stat) return
    if (stat.isSymbolicLink() || !isPathInside(realpathSync(current), realWork)) {
      throw new Error(`${name}: link ${linkPath} traverses symlinked parent "${part}"`)
    }
  }
}

function verifyRelativeLinksStayInsideWork(
  fixture: FixtureCase,
  work: string,
  realWork: string,
): void {
  for (const [linkPath, target] of Object.entries(fixture.links)) {
    if (target.includes('$STANDARDS_REPO')) continue
    const dest = join(work, linkPath)
    const candidate = resolve(dirname(dest), target)
    if (!isPathInside(deepestRealpath(candidate), realWork)) {
      throw new Error(
        `${fixture.name}: link ${linkPath} target "${target}" escapes scratch directory`,
      )
    }
    if (existsSync(dest) && !isPathInside(realpathSync(dest), realWork)) {
      throw new Error(
        `${fixture.name}: link ${linkPath} target "${target}" escapes scratch directory`,
      )
    }
  }
}

function deepestRealpath(targetPath: string): string {
  let current = resolve(targetPath)
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return existsSync(current) ? realpathSync(current) : current
}

function isPathInside(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root + sep)
}

/**
 * A link stands in for an installed package, such as `node_modules/@shaulavo/standards` pointing at this
 * checkout, or a relative symlink inside the scratch tree such as `CLAUDE.md -> AGENTS.md`.
 */
function linkSpecs(value: unknown, name: string): Record<string, string> {
  if (value === undefined) return {}
  if (!isRecord(value)) throw new Error(`${name}: links must map paths to targets`)
  for (const [path, target] of Object.entries(value)) {
    if (path === '' || isAbsolute(path) || normalize(path).split(sep).includes('..')) {
      throw new Error(`${name}: link ${path} must be a relative path inside the tree`)
    }
    if (typeof target !== 'string' || !isAllowedLinkTarget(path, target)) {
      throw new Error(`${name}: link ${path} must target $STANDARDS_REPO or a path inside it`)
    }
  }
  return value as Record<string, string>
}

function isAllowedLinkTarget(linkPath: string, target: string): boolean {
  if (target.includes('$STANDARDS_REPO')) {
    if (target !== '$STANDARDS_REPO' && !target.startsWith('$STANDARDS_REPO/')) return false
    const expanded = resolve(expand(target))
    return isPathInside(expanded, REPO_ROOT)
  }
  if (target === '' || isAbsolute(target)) return false
  if (normalize(target).split(sep).includes('..')) return false
  const relativeTarget = normalize(join(dirname(linkPath), target))
  return relativeTarget !== '' && relativeTarget !== '.' && !relativeTarget.startsWith('..')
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

function abnormalExit(
  timedOut: boolean,
  signalCode: string | number | null,
  timeoutMs: number,
): string[] {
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

const resolvedPaths = new Map<string, string>()

/**
 * Prepends the real Node and Bun binary directories ahead of `basePath` so version-manager shims
 * (mise, asdf, volta) do not break or prompt when a test isolates `HOME` to a scratch directory.
 */
export function isolatedPath(basePath = process.env.PATH ?? '/usr/bin:/bin'): string {
  const cached = resolvedPaths.get(basePath)
  if (cached !== undefined) return cached
  const prefixes: string[] = []
  const probeEnv: NodeJS.ProcessEnv = { ...process.env, PATH: basePath }
  delete probeEnv.NODE_OPTIONS
  const node = spawnSync('node', ['-p', 'process.execPath'], {
    encoding: 'utf8',
    env: probeEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const nodePath = node.status === 0 ? node.stdout.trim() : ''
  if (nodePath !== '' && isAbsolute(nodePath)) prefixes.push(dirname(nodePath))
  const runtimeDir = dirname(process.execPath)
  if (!prefixes.includes(runtimeDir)) prefixes.push(runtimeDir)
  const existing = basePath.split(delimiter).filter((entry) => entry !== '')
  const merged = prefixes
    .concat(existing.filter((entry) => !prefixes.includes(entry)))
    .join(delimiter)
  resolvedPaths.set(basePath, merged)
  return merged
}

/**
 * A deliberate environment: nothing from the caller's shell leaks in, Git can't find a
 * repository above the scratch directory, and user-level tool config resolves to an empty home.
 */
function caseEnv(scratch: string, home: string, runId: string): Record<string, string> {
  return {
    [MARKER]: runId,
    PATH: isolatedPath(),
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
  return command.map(expand)
}

function expand(text: string): string {
  return text.replaceAll('$STANDARDS_REPO', REPO_ROOT)
}

// A symlink in a copied tree could point back at the fixture and let a case modify it.
function rejectSymlinks(dir: string, name: string): void {
  if (!lstatExists(dir)) return
  if (lstatSync(dir).isSymbolicLink())
    throw new Error(`${name}: tree is a symlink; fixtures may not contain links`)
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
  if (list.some((text) => text.trim() === ''))
    throw new Error(`${label} may not contain blank entries`)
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
