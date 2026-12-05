import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { agreeingExit, EXIT, GateError, isCount } from '../gate.ts'
import { isRecord, readRecord } from '../files.ts'
import { binPath, ownDependency, runTool, type ToolRun } from '../package.ts'
import { judgeBaseline, type Produced } from '../baseline/gate.ts'

// `.unknot.json` may only select scope. Rule settings are allowances, and allowances live in a baseline.
const SCOPE_KEYS = new Set(['projects', 'ignore'])
// Unknot reads its allow file only from the directory it scans.
const EXEMPTION_FILE = '.unknot.allow'
const NO_SOURCES = 'no TypeScript or JavaScript sources'
const STRUCTURE_BASELINE = join('.baselines', 'structure.json')

// How each rule's measure reads from its title. A rule that only marks presence measures 1. A rule
// missing here fails the run, so an Unknot update that adds one can't slip past the baseline.
const MEASURES: Readonly<Record<string, RegExp | null>> = {
  'module-cycle': /^(\d+) modules? import each other/,
  'import-cycle': /^(\d+) files? import each other/,
  tangle: null,
  'field-leak': /: (\d+) files? in \d+ modules?$/,
  'shallow-module': / has (\d+) functions? that only pass their arguments on$/,
  'wide-injection': / depends on (\d+) collaborators/,
  'forward-ref': null,
  'prop-drilling': / passes through (\d+) components? that never use it$/,
  'wide-directory': / it holds (\d+) files and directories/,
  'long-file': / it has (\d+) lines/,
}

/**
 * `standards structure [dir] [--shrink]`: runs Unknot with its default rules and compares its findings
 * with `<dir>/.baselines/structure.json`, or requires zero findings when that file doesn't exist. A
 * record's key is the rule and Unknot's own key for the finding (the file, for file rules), and its
 * measure is the value the rule measured, such as a long file's line count.
 * Every Unknot flag is rejected: they write or apply allowances, narrow the rules or change the output.
 */
export async function structure(cwd: string, args: readonly string[]): Promise<number> {
  const shrinking = args.includes('--shrink')
  const dir = scanDir(
    cwd,
    args.filter((arg) => arg !== '--shrink'),
  )
  structurePreflight(dir)
  const produced = await scanStructure(dir)
  return judgeBaseline(produced, dir, join(dir, STRUCTURE_BASELINE), shrinking)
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
    throw new GateError(
      `rejected argument ${flag}: standards structure only accepts a directory and --shrink.`,
    )
  if (args.length > 1)
    throw new GateError(
      `rejected arguments ${args.join(' ')}: standards structure accepts one directory.`,
    )
  const dir = resolve(cwd, args[0] ?? '.')
  if (!existsSync(dir)) throw new GateError(`${dir} does not exist.`)
  return dir
}

async function scanStructure(dir: string): Promise<Produced> {
  const tool = ownDependency('unknot')
  const run = await runTool('unknot', binPath(tool, 'unknot'), [dir, '--json'], dir)
  return parseReport(run, `unknot ${tool.version}`)
}

interface Finding {
  readonly rule: string
  readonly key: string
  readonly title: string
  readonly at: string
  readonly notes?: readonly string[]
}

function parseReport(run: ToolRun, tool: string): Produced {
  const output = (run.stdout + run.stderr).trim()
  if (run.exitCode === EXIT.failed && run.stderr.includes(NO_SOURCES)) return produced(tool, 0, [])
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
    throw new GateError('unknot printed a finding without a rule, key, title and location.')
  agreeingExit('unknot', run.exitCode, findings.length)
  return produced(tool, files, findings)
}

function produced(tool: string, files: number, findings: readonly Finding[]): Produced {
  const details = new Map<string, string>()
  for (const finding of findings) {
    const key = `${finding.rule} ${finding.key}`
    if (details.has(key)) throw new GateError(`unknot reported "${key}" more than once.`)
    details.set(key, render(finding))
  }
  const records = findings.map((finding) => ({
    key: `${finding.rule} ${finding.key}`,
    measure: measureOf(finding),
  }))
  return {
    command: 'structure',
    tool,
    unit: 'files',
    scan: { inputs: files, coverage: 'full', records },
    details,
  }
}

function measureOf(finding: Finding): number {
  const pattern = MEASURES[finding.rule]
  if (pattern === undefined) {
    throw new GateError(
      `unknot reported rule ${finding.rule}, which standards structure has no measure for.`,
    )
  }
  if (pattern === null) return 1
  const value = Number(pattern.exec(finding.title)?.[1])
  if (Number.isSafeInteger(value) && value > 0) return value
  throw new GateError(
    `unknot reported a ${finding.rule} finding without its measure: ${finding.title}`,
  )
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
  return validNotes && ['rule', 'key', 'title', 'at'].every((key) => typeof value[key] === 'string')
}

function render(finding: Finding): string {
  const notes = (finding.notes ?? []).map((note) => `\n  note: ${note}`).join('')
  return `${finding.at}: error[${finding.rule}]: ${finding.title}${notes}`
}
