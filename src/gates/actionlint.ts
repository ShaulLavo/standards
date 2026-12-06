import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isRecord } from '../files.ts'
import { agreeingExit, GateError, verdict, type Scan } from '../gate.ts'
import { extractBinary, platformTool, verifiedArchive } from '../native-tool.ts'
import { runProcess, type ToolRun } from '../package.ts'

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
  const tool = platformTool('actionlint')
  const archive = await verifiedArchive(tool)
  const dir = mkdtempSync(join(tmpdir(), 'standards-actionlint-'))
  try {
    const bin = extractBinary(archive, tool, dir)
    const flags = ['-format', '{{json .}}', '-verbose', '-no-color', '-shellcheck=', '-pyflakes=']
    const run = await runProcess('actionlint', bin, flags, cwd)
    return verdict('actionlint', parseReport(run, `actionlint ${tool.version}`))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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
