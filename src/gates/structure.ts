import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { judgeBaseline, type Produced } from '../baseline/gate.ts'
import { isRecord, listIgnored } from '../files.ts'
import {
  excludedFor,
  loadStandards,
  parseStandards,
  parseStandardsText,
  STANDARDS_FILE,
  SECTION,
  section,
  type Standards,
} from '../config/standards.ts'
import { agreeingExit, GateError, isCount } from '../gate.ts'
import { extractBinary, platformTool, verifiedArchive } from '../native-tool.ts'
import { runProcess, type ToolRun } from '../package.ts'

const STRUCTURE_BASELINE = join('.baselines', 'structure.json')
const DEFAULT_LANGUAGES = ['ts'] as const
const SHIPPED_LANGUAGES = new Set<string>(DEFAULT_LANGUAGES)
const COMPONENT_RULE = 'component-files'
const COMPONENT_SETTING = `[rules]\n${COMPONENT_RULE} = true\n`
const CONFIG = 'standards.json "structure"'
const OWNED_KEYS: Readonly<Record<string, string>> = {
  ignore: 'list ignored paths in the top-level "exclude"',
}

/**
 * `standards structure [dir] [--shrink]`: runs the pinned native `structure-lint` binary in
 * `--managed` mode and compares its findings with `<dir>/.baselines/structure.json`, or requires
 * zero findings when that file doesn't exist. A record's key is `<rule> <finding.key>` and its
 * measure comes directly from the schema v2 JSON report.
 * Every analyzer flag is rejected: they narrow rules, change output, or bypass the shared contract.
 */
export async function structure(cwd: string, args: readonly string[]): Promise<number> {
  const shrinking = args.includes('--shrink')
  const dir = scanDir(
    cwd,
    args.filter((arg) => arg !== '--shrink'),
  )
  const standards = loadStandards(dir)
  // The native walk sees only ignore files under dir. Git also applies parent rules.
  const ignored = listIgnored(standards.root, relative(standards.root, dir) || '.')
  const config = structureConfig(standards, ignored)
  const produced = await scanStructure(dir, standards.root, config.text)
  return judgeBaseline(produced, dir, join(dir, STRUCTURE_BASELINE), shrinking, (base) => {
    if (!config.componentFiles) return undefined
    const text = base.readRoot(STANDARDS_FILE)
    if (text === null) return COMPONENT_RULE
    const path = `${STANDARDS_FILE} at the comparison base`
    const previous = parseStandards(path, parseStandardsText(text, path))
    return structureConfig(previous).componentFiles ? undefined : COMPONENT_RULE
  })
}

/** Offline doctor readiness check: reports pinned version and host platform availability only. */
export function structurePreflight(dir: string): string {
  const config = structureConfig(loadStandards(dir))
  const tool = platformTool('structure-lint')
  const rules = ['default rules']
  if (config.componentFiles) rules.push(COMPONENT_RULE)
  if (config.booleanChain) rules.push('lowered long-boolean-chain limit')
  return `structure-lint ${tool.version} (${tool.platform}), managed mode, ${rules.join(', ')}`
}

/**
 * structure-lint's managed config from the `structure` section: `projects` and the `exclude` list as
 * `ignore`, both relative to the root, plus `ignored`, the root-relative paths Git ignores. structure-lint reads it
 * with `--config-root`, so the globs match repository paths whichever directory is scanned.
 * Emit the rules table before any nested options, after all top-level keys.
 */
export function structureConfig(standards: Standards, ignored: readonly string[] = []) {
  const data = section(standards, SECTION.structure, OWNED_KEYS)
  const unknown = Object.keys(data).find((key) => !STRUCTURE_KEYS.has(key))
  if (unknown !== undefined)
    throw new GateError(
      `${CONFIG} sets "${unknown}": only "projects", "booleanChain" and "componentFiles" are allowed.`,
    )
  const projects = data.projects
  if (projects !== undefined && !isPathList(projects))
    throw new GateError(
      `${CONFIG} sets "projects" to something other than a non-empty list of paths.`,
    )
  const globs = excludedFor(standards, SECTION.structure).concat(ignored.map(ignoredGlob))
  const ignore = `ignore = ${tomlList(globs)}\n`
  const scope = projects === undefined ? ignore : `projects = ${tomlList(projects)}\n${ignore}`
  if (data.componentFiles !== undefined && typeof data.componentFiles !== 'boolean')
    throw new GateError(`${CONFIG} sets "componentFiles" to something other than a boolean.`)
  const componentFiles = data.componentFiles === true
  const booleanChain = booleanChainRule(data.booleanChain)
  const text = scope + (componentFiles ? COMPONENT_SETTING : '') + booleanChain
  return { text, componentFiles, booleanChain }
}

const STRUCTURE_KEYS = new Set(['projects', 'booleanChain', 'componentFiles'])
const BOOLEAN_CHAIN_OPERANDS = { min: 2, max: 10 } as const

/**
 * The `long-boolean-chain` options table for `structure.booleanChain`, or nothing when it is unset
 * and structure-lint's default applies. A repository may only lower the limit below the default.
 */
function booleanChainRule(value: unknown): string {
  if (value === undefined) return ''
  if (!isBooleanChain(value))
    throw new GateError(
      `${CONFIG} sets "booleanChain" to something other than { "maxOperands": <integer from ${BOOLEAN_CHAIN_OPERANDS.min} to ${BOOLEAN_CHAIN_OPERANDS.max}> }.`,
    )
  return `[rules.long-boolean-chain]\nmax = ${value.maxOperands}\n`
}

function isBooleanChain(value: unknown): value is { maxOperands: number } {
  if (!isRecord(value)) return false
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== 'maxOperands') return false
  const max = value.maxOperands
  if (typeof max !== 'number' || !Number.isInteger(max)) return false
  return max >= BOOLEAN_CHAIN_OPERANDS.min && max <= BOOLEAN_CHAIN_OPERANDS.max
}

function isPathList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => typeof entry === 'string' && entry.trim() !== '')
  )
}

/**
 * A path Git ignores as a structure-lint glob: glob characters escaped. A directory (listed with a
 * trailing "/") names the directory itself, which covers everything below it and keeps discovery
 * out of it.
 */
function ignoredGlob(path: string): string {
  return path.replace(/[*?[\]{}!\\]/g, '\\$&').replace(/\/$/, '')
}

/**
 * A TOML array of strings. JSON string escapes are valid TOML basic strings; TOML also forbids a raw
 * DEL, which JSON leaves alone.
 */
function tomlList(items: readonly string[]): string {
  return `[${items.map((item) => JSON.stringify(item).replaceAll('\x7f', '\\u007F')).join(', ')}]`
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
  // Resolved by the file system, not lexically, so `link/..` is the link target's parent as Git and
  // structure-lint see it.
  const arg = args[0] ?? '.'
  const given = isAbsolute(arg) ? arg : `${cwd}${sep}${arg}`
  if (!existsSync(given)) throw new GateError(`${resolve(cwd, arg)} does not exist.`)
  const dir = realpathSync.native(given)
  if (!statSync(dir).isDirectory()) throw new GateError(`${dir} is not a directory.`)
  return dir
}

async function scanStructure(dir: string, root: string, configText: string): Promise<Produced> {
  const tool = platformTool('structure-lint')
  const archive = await verifiedArchive(tool)
  const tempDir = mkdtempSync(join(tmpdir(), 'standards-structure-lint-'))
  try {
    const bin = extractBinary(archive, tool, tempDir)
    const config = join(tempDir, 'structure-lint.toml')
    writeFileSync(config, configText)
    const managed = ['--managed', '--lang', DEFAULT_LANGUAGES.join(','), '--json']
    const scope = ['--config', config, '--config-root', root]
    const run = await runProcess('structure-lint', bin, [dir].concat(managed, scope), dir)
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
 * Turns a `structure-lint --managed --json` run into a baseline `Produced` scan. Exported for unit
 * tests covering malformed, incomplete, or inconsistent report shapes the real binary never emits.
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
    if (!isCount(count) || count <= 0) {
      throw new GateError(
        `structure-lint reported an invalid file count for language "${lang}": ${String(count)}.`,
      )
    }
    parsed[lang] = count
    total += count
  }
  for (const lang of requestedSet) {
    if (parsed[lang] === undefined) {
      throw new GateError(`structure-lint report is missing requested language "${lang}".`)
    }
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
  if (!requestedSet.has(finding.language)) {
    throw new GateError(
      `structure-lint reported rule ${finding.rule} for out-of-scope language "${finding.language}".`,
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
  return `  ${finding.title} at ${finding.at}${notes}${body}`
}
