import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { agreeingExit, GateError, verdict, type Scan } from '../gate.ts'
import { isRecord } from '../files.ts'
import { runProcess, type ToolRun } from '../package.ts'
import { NATIVE_TOOLS, type NativeTool } from './tools.ts'

const NO_WORKFLOWS = 'no YAML file was found'
const COLLECTED = /^verbose: Collected (\d+) YAML files?$/m
// actionlint prints `"verbose: "` and the line body in separate writes without a lock, so a
// concurrent goroutine can shift `"verbose: "` onto a neighbouring line.
const FINISHED = /^(?:verbose: )*Found total \d+ errors? in \d+ ms for (.+)$/gm

interface Problem {
  readonly message: string
  readonly filepath: string
  readonly line: number
  readonly column: number
  readonly kind: string
}

/**
 * `standards actionlint`: lints the repository's GitHub workflows with the pinned actionlint. The archive is
 * downloaded once into the user cache and its digest is checked before every run. The ShellCheck and
 * pyflakes integrations are off, because they would run whatever version is on PATH. Settings and narrow
 * ignores belong in `.github/actionlint.yaml`, so the command takes no arguments.
 */
export async function actionlint(cwd: string, args: readonly string[]): Promise<number> {
  if (args.length > 0) {
    throw new GateError(
      `rejected argument ${args[0]}: settings and ignores belong in .github/actionlint.yaml.`,
    )
  }
  const tool = platformTool()
  const archive = await verifiedArchive(tool)
  const dir = mkdtempSync(join(tmpdir(), 'standards-actionlint-'))
  try {
    const bin = extract(archive, tool, dir)
    const flags = ['-format', '{{json .}}', '-verbose', '-no-color', '-shellcheck=', '-pyflakes=']
    // Single-threaded Go scheduling prevents worker goroutines from interleaving verbose stderr lines.
    const run = await runProcess('actionlint', bin, flags, cwd, { ...process.env, GOMAXPROCS: '1' })
    return verdict('actionlint', parseReport(run, `actionlint ${tool.version}`))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function platformTool(): NativeTool {
  const platform = `${process.platform}-${process.arch}`
  const tool = NATIVE_TOOLS.find(
    (entry) => entry.name === 'actionlint' && entry.platform === platform,
  )
  if (tool) return tool
  throw new GateError(`no pinned actionlint archive for ${platform}.`)
}

/** The cached archive, downloaded first if needed. Its digest must match the pin either way. */
async function verifiedArchive(tool: NativeTool): Promise<string> {
  const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'standards')
  const path = join(cache, basename(tool.url))
  if (existsSync(path)) {
    if (sha256(readFileSync(path)) === tool.sha256) return path
    throw new GateError(
      `the cached archive ${path} does not match the pinned sha256 ${tool.sha256}. Delete it and run again.`,
    )
  }
  const bytes = await download(tool.url)
  const digest = sha256(bytes)
  if (digest !== tool.sha256) {
    throw new GateError(
      `${tool.url} has sha256 ${digest}, but ${tool.name} ${tool.version} is pinned to ${tool.sha256}.`,
    )
  }
  mkdirSync(cache, { recursive: true })
  // Written under another name first, so an interrupted run never leaves a partial archive behind.
  const partial = `${path}.${process.pid}.partial`
  writeFileSync(partial, bytes)
  renameSync(partial, path)
  return path
}

async function download(url: string): Promise<Uint8Array> {
  const response = await fetch(url).catch((error: unknown) => {
    throw new GateError(
      `cannot download ${url}: ${error instanceof Error ? error.message : error}.`,
    )
  })
  if (!response.ok) throw new GateError(`cannot download ${url}: HTTP ${response.status}.`)
  return new Uint8Array(await response.arrayBuffer())
}

function extract(archive: string, tool: NativeTool, dir: string): string {
  const result = spawnSync('tar', ['-xzf', archive, '-C', dir, tool.bin], { encoding: 'utf8' })
  const bin = join(dir, tool.bin)
  if (result.status === 0 && existsSync(bin)) return bin
  throw new GateError(
    `cannot extract ${tool.bin} from ${archive}: ${result.stderr || result.error?.message}`,
  )
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Turns an actionlint run into a Scan. Exported for tests: the pinned binary only ever prints well-formed reports. */
export function parseReport(run: ToolRun, tool: string): Scan {
  if (run.exitCode === 3 && run.stderr.includes(NO_WORKFLOWS)) {
    return { tool, inputs: 0, unit: 'workflow files', findings: 0, report: '' }
  }
  const output = (run.stdout + run.stderr).trim()
  if (run.exitCode !== 0 && run.exitCode !== 1)
    throw new GateError(`actionlint failed with exit code ${run.exitCode}:\n${output}`)
  const files = lintedFiles(run.stderr, output)
  const problems = parseProblems(run.stdout)
  agreeingExit('actionlint', run.exitCode, problems.length)
  const report = problems.map(
    (problem) =>
      `${problem.filepath}:${problem.line}:${problem.column}: ${problem.message} [${problem.kind}]`,
  )
  return {
    tool,
    inputs: files,
    unit: 'workflow files',
    findings: problems.length,
    report: report.join('\n'),
  }
}

/** The files actionlint finished, which must be every file it collected. */
function lintedFiles(stderr: string, output: string): number {
  const collected = Number(COLLECTED.exec(stderr)?.[1])
  const finished = new Set(Array.from(stderr.matchAll(FINISHED), (match) => match[1])).size
  if (!Number.isSafeInteger(collected))
    throw new GateError(`actionlint did not report how many files it collected:\n${output}`)
  if (finished !== collected)
    throw new GateError(
      `actionlint finished ${finished} of the ${collected} files it collected:\n${output}`,
    )
  return finished
}

function parseProblems(stdout: string): Problem[] {
  let value: unknown
  try {
    value = JSON.parse(stdout)
  } catch {
    throw new GateError('actionlint printed a truncated or malformed JSON report.')
  }
  if (Array.isArray(value) && value.every(isProblem)) return value
  throw new GateError('actionlint printed a problem without a message, file, position and kind.')
}

function isProblem(value: unknown): value is Problem {
  if (!isRecord(value)) return false
  const texts = ['message', 'filepath', 'kind'].every((key) => typeof value[key] === 'string')
  return texts && typeof value.line === 'number' && typeof value.column === 'number'
}
