import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { judgeBaseline, type Produced } from '../baseline/gate.ts'
import { isRecord } from '../files.ts'
import { agreeingExit, GateError, isCount } from '../gate.ts'
import { extractBinary, platformTool, verifiedArchive } from '../native-tool.ts'
import { runProcess, type ToolRun } from '../package.ts'

// `structure-lint.toml` may only select scope. Rule settings are allowances, and allowances live in a baseline.
const SCOPE_KEYS = new Set(['projects', 'ignore'])
const CONFIG_FILE = 'structure-lint.toml'
const LEGACY_CONFIG_FILE = '.unknot.json'
const EXEMPTION_FILE = '.unknot.allow'
const STRUCTURE_BASELINE = join('.baselines', 'structure.json')
const DEFAULT_LANGUAGES = ['ts'] as const
const SHIPPED_LANGUAGES = new Set<string>(DEFAULT_LANGUAGES)

interface RuleSpec {
  readonly unit: string
  readonly languages: readonly string[]
}

const RULE_SPEC: Readonly<Record<string, RuleSpec>> = {
  'module-cycle': { unit: 'edges', languages: ['ts', 'rust', 'zig'] },
  'import-cycle': { unit: 'files', languages: ['rust', 'zig'] },
  tangle: { unit: 'pair', languages: ['ts'] },
  'field-leak': { unit: 'files', languages: ['ts'] },
  'shared-state': { unit: 'files', languages: ['ts'] },
  'shallow-module': { unit: 'forwards', languages: ['ts'] },
  'wide-injection': { unit: 'collaborators', languages: ['ts'] },
  'forward-ref': { unit: 'occurrences', languages: ['ts'] },
  'prop-drilling': { unit: 'hops', languages: ['ts'] },
  'wide-component': { unit: 'hooks', languages: ['ts'] },
  'duplicate-type': { unit: 'copies', languages: ['ts'] },
  'wide-directory': { unit: 'entries', languages: ['ts', 'rust', 'go', 'zig'] },
  'long-file': { unit: 'lines', languages: ['ts', 'rust', 'go', 'zig'] },
}

/**
 * `standards structure [dir] [--shrink]`: runs the pinned native `structure-lint` binary with its
 * default rules and compares its findings with `<dir>/.baselines/structure.json`, or requires zero
 * findings when that file doesn't exist. A record's key is `<rule> <finding.key>` and its measure
 * comes directly from the schema v2 JSON report.
 * Every analyzer flag is rejected: they narrow rules, change output, or bypass the shared contract.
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
  const tool = platformTool('structure-lint')
  if (entryExists(join(dir, EXEMPTION_FILE))) {
    throw new GateError(
      `${EXEMPTION_FILE} is an exemption file. standards structure requires zero findings; fix them instead.`,
    )
  }
  if (entryExists(join(dir, LEGACY_CONFIG_FILE))) {
    throw new GateError(
      `${LEGACY_CONFIG_FILE} is no longer read by structure-lint. Migrate scope settings ("projects", "ignore") to ${CONFIG_FILE} and remove ${LEGACY_CONFIG_FILE}.`,
    )
  }
  const config = join(dir, CONFIG_FILE)
  if (!entryExists(config)) {
    return `structure-lint ${tool.version} (${tool.platform}), default rules, no exemption files`
  }
  const parsed = readTomlRecord(config)
  for (const [name, value] of Object.entries(parsed)) {
    validateScopeSetting(name, value)
  }
  return `structure-lint ${tool.version} (${tool.platform}), default rules, ${CONFIG_FILE} selects scope only`
}

function entryExists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined
}

function validateScopeSetting(name: string, value: unknown): void {
  if (!SCOPE_KEYS.has(name)) {
    throw new GateError(
      `${CONFIG_FILE} sets "${name}". It may only select scope ("projects", "ignore").`,
    )
  }
  if (!isStringList(value)) {
    throw new GateError(`${CONFIG_FILE} "${name}" must be an array of strings.`)
  }
  if (name === 'projects' && value.length === 0) {
    throw new GateError(`${CONFIG_FILE} "projects" must not be empty.`)
  }
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function readTomlRecord(path: string): Record<string, unknown> {
  let text: string
  try {
    text = UTF8_DECODER.decode(readFileSync(path))
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new GateError(`cannot read ${CONFIG_FILE}: ${detail}`)
  }
  let raw: unknown
  try {
    raw = parseToml(text)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new GateError(`${CONFIG_FILE} is not valid TOML: ${detail}`)
  }
  if (isRecord(raw)) return raw
  throw new GateError(`${CONFIG_FILE} must be a TOML table.`)
}

function scanDir(cwd: string, args: readonly string[]): string {
  const flag = args.find((arg) => arg.startsWith('-'))
  if (flag) {
    throw new GateError(
      `rejected argument ${flag}: standards structure only accepts a directory and --shrink.`,
    )
  }
  if (args.length > 1) {
    throw new GateError(
      `rejected arguments ${args.join(' ')}: standards structure accepts one directory.`,
    )
  }
  const dir = resolve(cwd, args[0] ?? '.')
  if (!existsSync(dir)) throw new GateError(`${dir} does not exist.`)
  if (!statSync(dir).isDirectory()) throw new GateError(`${dir} is not a directory.`)
  return dir
}

async function scanStructure(dir: string): Promise<Produced> {
  const tool = platformTool('structure-lint')
  const archive = await verifiedArchive(tool)
  const tempDir = mkdtempSync(join(tmpdir(), 'standards-structure-lint-'))
  try {
    const bin = extractBinary(archive, tool, tempDir)
    const run = await runProcess(
      'structure-lint',
      bin,
      [dir, '--lang', DEFAULT_LANGUAGES.join(','), '--json'],
      dir,
    )
    return parseReport(run, `structure-lint ${tool.version}`, DEFAULT_LANGUAGES)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

interface Finding {
  readonly rule: string
  readonly language: string
  readonly key: string
  readonly measure: number
  readonly unit: string
  readonly title: string
  readonly at: string
  readonly notes?: readonly string[]
  readonly body?: readonly string[]
}

/**
 * Turns a `structure-lint --json` run into a baseline `Produced` scan. Exported for unit tests
 * covering malformed, incomplete, or inconsistent report shapes the real binary never emits.
 */
export function parseReport(
  run: ToolRun,
  tool: string,
  requestedLanguages: readonly string[] = DEFAULT_LANGUAGES,
): Produced {
  const requestedSet = validateRequestedLanguages(requestedLanguages)
  const output = (run.stdout + run.stderr).trim()
  if (run.exitCode !== 0 && run.exitCode !== 1) {
    throw new GateError(`structure-lint failed with exit code ${run.exitCode}:\n${output}`)
  }
  const report = parseJson(run.stdout)
  if (report.schema_version !== 2) {
    throw new GateError(
      `structure-lint reported schema_version ${String(report.schema_version)}, expected 2.`,
    )
  }
  if (report.complete !== true) {
    throw new GateError('structure-lint reported an incomplete scan (complete !== true).')
  }
  if (report.unresolved_internal !== 0) {
    throw new GateError(
      `structure-lint reported ${String(report.unresolved_internal)} unresolved internal imports.`,
    )
  }
  const files = report.files
  if (!isCount(files) || files <= 0) {
    throw new GateError(`structure-lint reported an invalid scanned file count (${String(files)}).`)
  }
  const languages = parseLanguages(report.languages, requestedSet, files)
  const findings = parseFindings(report.findings, requestedSet, languages)
  agreeingExit('structure-lint', run.exitCode, findings.length)
  return produced(tool, files, findings)
}

function validateRequestedLanguages(requested: readonly string[]): Set<string> {
  if (requested.length === 0) {
    throw new GateError('standards structure requires at least one requested language.')
  }
  const out = new Set<string>()
  for (const lang of requested) {
    if (!SHIPPED_LANGUAGES.has(lang)) {
      throw new GateError(`standards structure does not ship language "${lang}" yet.`)
    }
    out.add(lang)
  }
  return out
}

function parseLanguages(
  value: unknown,
  requestedSet: ReadonlySet<string>,
  expectedFiles: number,
): Readonly<Record<string, number>> {
  if (!isRecord(value)) {
    throw new GateError('structure-lint printed a JSON report without a "languages" map.')
  }
  const parsed: Record<string, number> = {}
  let total = 0
  for (const [lang, count] of Object.entries(value)) {
    if (!requestedSet.has(lang)) {
      throw new GateError(`structure-lint reported language "${lang}" outside the requested scope.`)
    }
    if (!isCount(count)) {
      throw new GateError(
        `structure-lint reported an invalid file count for language "${lang}": ${String(count)}.`,
      )
    }
    parsed[lang] = count
    total += count
  }
  if (total !== expectedFiles) {
    throw new GateError(
      `structure-lint language file counts sum to ${total}, but report.files is ${expectedFiles}.`,
    )
  }
  return parsed
}

function parseFindings(
  value: unknown,
  requestedSet: ReadonlySet<string>,
  languages: Readonly<Record<string, number>>,
): Finding[] {
  if (!Array.isArray(value)) {
    throw new GateError('structure-lint printed a JSON report without a "findings" list.')
  }
  const findings: Finding[] = []
  for (const item of value) {
    if (!isFinding(item)) {
      throw new GateError(
        'structure-lint printed a finding missing a valid rule, language, key, measure, unit, title, or location.',
      )
    }
    validateFinding(item, requestedSet, languages)
    findings.push(item)
  }
  return findings
}

function validateFinding(
  finding: Finding,
  requestedSet: ReadonlySet<string>,
  languages: Readonly<Record<string, number>>,
): void {
  const spec = RULE_SPEC[finding.rule]
  if (spec === undefined) {
    throw new GateError(
      `structure-lint reported rule ${finding.rule}, which standards structure has no spec for.`,
    )
  }
  if (finding.unit !== spec.unit) {
    throw new GateError(
      `structure-lint reported rule ${finding.rule} with unit "${finding.unit}", expected "${spec.unit}".`,
    )
  }
  if (!spec.languages.includes(finding.language) || !requestedSet.has(finding.language)) {
    throw new GateError(
      `structure-lint reported rule ${finding.rule} for unsupported or out-of-scope language "${finding.language}".`,
    )
  }
  if ((languages[finding.language] ?? 0) <= 0) {
    throw new GateError(
      `structure-lint reported a ${finding.rule} finding for "${finding.language}", which has zero scanned files.`,
    )
  }
}

function produced(tool: string, files: number, findings: readonly Finding[]): Produced {
  // A repeated key fails at the comparison boundary; the details map only labels records.
  const details = new Map(
    findings.map((finding) => [`${finding.rule} ${finding.key}`, render(finding)]),
  )
  const records = findings.map((finding) => ({
    key: `${finding.rule} ${finding.key}`,
    measure: finding.measure,
  }))
  return {
    command: 'structure',
    tool,
    unit: 'files',
    scan: { inputs: files, coverage: 'full', records },
    details,
  }
}

function parseJson(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text)
    if (isRecord(value)) return value
  } catch {
    // Reported below with the same message as a non-object value.
  }
  throw new GateError('structure-lint printed a truncated or malformed JSON report.')
}

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function isFinding(value: unknown): value is Finding {
  if (!isRecord(value)) return false
  const validNotes = value.notes === undefined || isStringList(value.notes)
  const validBody = value.body === undefined || isStringList(value.body)
  const validMeasure =
    typeof value.measure === 'number' && Number.isSafeInteger(value.measure) && value.measure > 0
  const validStrings = ['rule', 'language', 'key', 'unit', 'title', 'at'].every((field) =>
    isNonBlankString(value[field]),
  )
  return validNotes && validBody && validMeasure && validStrings
}

function render(finding: Finding): string {
  const notes = (finding.notes ?? []).map((note) => `\n  note: ${note}`).join('')
  const body = (finding.body ?? []).map((line) => `\n  ${line}`).join('')
  return `${finding.at}: error[${finding.rule}]: ${finding.title}${notes}${body}`
}
