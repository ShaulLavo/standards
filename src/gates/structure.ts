import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { EXIT, GateError, isCount, verdict, type Scan } from '../gate.ts'
import { isRecord, readRecord } from '../files.ts'
import { binPath, ownDependency, runTool, type ToolRun } from '../package.ts'

// `.unknot.json` may only select scope. Rule settings are allowances, and allowances live in a baseline.
const SCOPE_KEYS = new Set(['projects', 'ignore'])
// Unknot reads its allow file only from the directory it scans.
const EXEMPTION_FILE = '.unknot.allow'
const NO_SOURCES = 'no TypeScript or JavaScript sources'

/**
 * `standards structure [dir]`: runs Unknot with its default rules and requires zero findings.
 * Every Unknot flag is rejected: they write or apply allowances, narrow the rules or change the output.
 */
export async function structure(cwd: string, args: readonly string[]): Promise<number> {
  const dir = scanDir(cwd, args)
  structurePreflight(dir)
  return verdict('structure', await scanStructure(dir))
}

export function structurePreflight(dir: string): string {
  if (existsSync(join(dir, EXEMPTION_FILE))) {
    throw new GateError(
      `${EXEMPTION_FILE} is an exemption file. standards structure requires zero findings; fix them instead.`,
    )
  }
  const config = join(dir, '.unknot.json')
  if (!existsSync(config)) return 'Unknot default rules, no exemption files'
  const key = Object.keys(readRecord(config)).find((name) => !SCOPE_KEYS.has(name))
  if (key)
    throw new GateError(
      `.unknot.json sets "${key}". It may only select scope ("projects", "ignore").`,
    )
  return 'Unknot default rules, .unknot.json selects scope only'
}

function scanDir(cwd: string, args: readonly string[]): string {
  const flag = args.find((arg) => arg.startsWith('-'))
  if (flag)
    throw new GateError(`rejected argument ${flag}: standards structure only accepts a directory.`)
  if (args.length > 1)
    throw new GateError(
      `rejected arguments ${args.join(' ')}: standards structure accepts one directory.`,
    )
  const dir = resolve(cwd, args[0] ?? '.')
  if (!existsSync(dir)) throw new GateError(`${dir} does not exist.`)
  return dir
}

async function scanStructure(dir: string): Promise<Scan> {
  const tool = ownDependency('unknot')
  const run = await runTool('unknot', binPath(tool, 'unknot'), [dir, '--json'], dir)
  return parseReport(run, `unknot ${tool.version}`)
}

interface Finding {
  readonly rule: string
  readonly title: string
  readonly at: string
  readonly notes?: readonly string[]
}

function parseReport(run: ToolRun, tool: string): Scan {
  const output = (run.stdout + run.stderr).trim()
  if (run.exitCode === EXIT.failed && run.stderr.includes(NO_SOURCES)) {
    return { tool, inputs: 0, unit: 'files', findings: 0, report: '' }
  }
  if (run.exitCode !== 0 && run.exitCode !== 1)
    throw new GateError(`unknot failed with exit code ${run.exitCode}:\n${output}`)
  const report = parseJson(run.stdout)
  const files = report.files
  const findings = report.findings
  if (!isCount(files) || !Array.isArray(findings)) {
    throw new GateError(
      'unknot printed a JSON report without a "files" count and a "findings" list.',
    )
  }
  if (!findings.every(isFinding))
    throw new GateError('unknot printed a finding without a rule, title and location.')
  const shown = findings.map(render)
  if ((run.exitCode === 1) !== shown.length > 0) {
    throw new GateError(
      `unknot exited ${run.exitCode} with ${shown.length} findings; its report is inconsistent.`,
    )
  }
  return { tool, inputs: files, unit: 'files', findings: shown.length, report: shown.join('\n') }
}

function parseJson(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text)
    if (isRecord(value)) return value
  } catch {
    // Reported below with the same message as a non-object value.
  }
  throw new GateError('unknot printed a truncated or malformed JSON report.')
}

function isFinding(value: unknown): value is Finding {
  if (!isRecord(value)) return false
  const notes = value.notes
  const validNotes =
    notes === undefined || (Array.isArray(notes) && notes.every((note) => typeof note === 'string'))
  return validNotes && ['rule', 'title', 'at'].every((key) => typeof value[key] === 'string')
}

function render(finding: Finding): string {
  const notes = (finding.notes ?? []).map((note) => `\n  note: ${note}`).join('')
  return `${finding.at}: error[${finding.rule}]: ${finding.title}${notes}`
}
