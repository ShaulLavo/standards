import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { agreeingExit, GateError, isCount } from '../gate.ts'
import { isRecord, listRegularFiles } from '../files.ts'
import { jsonText } from '../config/generated.ts'
import { excludeMatcher } from '../config/exclude.ts'
import {
  excludedFor,
  loadStandards,
  SECTION,
  section,
  type Standards,
} from '../config/standards.ts'
import { binPath, ownDependency, runTool, type ToolRun } from '../package.ts'
import { judgeBaseline, type Produced } from '../baseline/gate.ts'
import type { ScanRecord } from '../baseline/compare.ts'

const CONFIG = 'standards.json "dupes"'
const DUPES_BASELINE = join('.baselines', 'dupes.json')
const FINGERPRINT = 'jscpdCloneHash/v1'
const REPORT = 'jscpd-report'

// The `dupes` section owns scope and detection thresholds. Output settings are allowed because the
// adapter overrides them on the command line. Anything else could decide the verdict or skip detection.
const ALLOWED_SETTINGS = new Set([
  'path',
  'pattern',
  'ignorePattern',
  'format',
  'formatsExts',
  'formatsNames',
  'crossFormats',
  'minTokens',
  'minLines',
  'maxLines',
  'maxSize',
  'maxGapLines',
  'mode',
  'kind',
  'similarity',
  'minNodes',
  'skipLocal',
  'skipIsolated',
  'ignoreCase',
  'ignoreIdentifiers',
  'ignoreLiterals',
  'ignoreAnnotations',
  'reporters',
  'output',
  'reportName',
  'absolute',
  'silent',
  'noColors',
  'noTips',
  'blame',
])

const SETTING_REASONS: Readonly<Record<string, string>> = {
  ignore: 'list ignored paths in the top-level "exclude"',
  gitignore: 'the gate scans the files Git lists, minus "exclude"',
  noGitignore: 'the gate scans the files Git lists, minus "exclude"',
  followSymlinks: 'the gate scans the files Git lists, minus "exclude"',
  threshold: 'the baseline decides the verdict, not a duplication percentage',
  exitCode: 'the adapter owns the exit status',
  baseline: `allowances live in ${DUPES_BASELINE}`,
  updateBaseline: `allowances live in ${DUPES_BASELINE}`,
  failOnNewClones: `allowances live in ${DUPES_BASELINE}`,
  baselineFromRef: `allowances live in ${DUPES_BASELINE}`,
  changed: 'clone multiplicity needs a full scan',
  changedOnly: 'clone multiplicity needs a full scan',
}

/**
 * `standards dupes [--shrink]`: runs jscpd from the standards.json directory with its `dupes` section
 * and compares the clones with `.baselines/dupes.json` there, or requires zero clones when that file
 * doesn't exist. A record's key is jscpd's content fingerprint and its measure is how many clone pairs
 * share it. Multiplicity counts across files, so every run scans the whole configured scope. Scope and
 * thresholds belong in the section, so no other argument is accepted.
 */
export async function dupes(cwd: string, args: readonly string[]): Promise<number> {
  const rejected = args.find((arg) => arg !== '--shrink')
  if (rejected) {
    throw new GateError(
      `rejected argument ${rejected}: scope and thresholds belong in ${CONFIG}; the only option is --shrink.`,
    )
  }
  const standards = loadStandards(cwd)
  const produced = await scanDupes(standards.root, dupesConfig(standards))
  return judgeBaseline(
    produced,
    standards.root,
    join(standards.root, DUPES_BASELINE),
    args.includes('--shrink'),
  )
}

export function dupesPreflight(cwd: string): string {
  const standards = loadStandards(cwd)
  dupesConfig(standards)
  const baseline = existsSync(join(standards.root, DUPES_BASELINE))
  const mode = baseline ? `baseline ${DUPES_BASELINE}` : 'zero mode'
  return `${CONFIG} sets scope and thresholds only; ${mode}`
}

/**
 * jscpd's config from the `dupes` section. jscpd's own globs let `*` cross `/` and read the checkout
 * path as glob syntax, so the gate hands it the files itself: the regular files Git lists under
 * `path`, minus `exclude`, as absolute paths. Symlinks and submodules are not followed.
 */
function dupesConfig(standards: Standards): string {
  const data = section(standards, SECTION.dupes, SETTING_REASONS)
  const setting = Object.keys(data).find((key) => !ALLOWED_SETTINGS.has(key))
  if (setting !== undefined)
    throw new GateError(
      `${CONFIG} sets "${setting}": standards dupes does not accept this setting.`,
    )
  const paths = data.path === undefined ? ['.'] : data.path
  if (!Array.isArray(paths) || !paths.every((entry) => typeof entry === 'string'))
    throw new GateError(`${CONFIG} sets "path" to something other than a list of paths.`)
  const scopes = paths.map((entry) => relative(standards.root, resolve(standards.root, entry)))
  const missing = paths.find((entry) => !existsSync(resolve(standards.root, entry)))
  if (missing !== undefined)
    throw new GateError(`${CONFIG} "path" lists "${missing}", which does not exist.`)
  const excluded = excludeMatcher(excludedFor(standards, SECTION.dupes))
  const files = listRegularFiles(standards.root).filter(
    (file) => scopes.some((scope) => inScope(file, scope)) && !excluded(file),
  )
  if (files.length === 0)
    throw new GateError(`${CONFIG} "path" and the top-level "exclude" leave no files to scan.`)
  return jsonText(
    Object.assign({}, data, { path: files.map((file) => join(standards.root, file)) }),
  )
}

function inScope(file: string, scope: string): boolean {
  return scope === '' || file === scope || file.startsWith(`${scope}/`)
}

async function scanDupes(root: string, configText: string): Promise<Produced> {
  const tool = ownDependency('jscpd')
  const output = mkdtempSync(join(tmpdir(), 'standards-jscpd-'))
  try {
    const config = join(output, 'jscpd.json')
    writeFileSync(config, configText)
    const enforced = ['-c', config, '-r', 'sarif,json', '-o', output]
    const flags = [
      '--report-name',
      REPORT,
      '--absolute',
      '--exit-code',
      '1',
      '--no-colors',
      '--no-tips',
    ]
    const run = await runTool('jscpd', binPath(tool, 'jscpd'), enforced.concat(flags), root)
    return parseReports(run, output, root, tool.version)
  } finally {
    rmSync(output, { recursive: true, force: true })
  }
}

interface Clone {
  readonly fingerprint: string
  readonly locations: readonly string[]
}

function parseReports(run: ToolRun, output: string, cwd: string, version: string): Produced {
  const sarifPath = join(output, `${REPORT}.sarif`)
  const jsonPath = join(output, `${REPORT}.json`)
  if (!existsSync(sarifPath) || !existsSync(jsonPath)) {
    const printed = (run.stdout + run.stderr).trim()
    throw new GateError(
      `jscpd failed with exit code ${run.exitCode} and wrote no report:\n${printed}`,
    )
  }
  rejectUnexpectedOutput(run, version)
  const summary = summaryOf(readReport(jsonPath))
  const clones = clonesOf(readReport(sarifPath), cwd)
  if (clones.length !== summary.clones) {
    throw new GateError(
      `jscpd's reports disagree: the SARIF report lists ${clones.length} clones and the summary counts ${summary.clones}.`,
    )
  }
  agreeingExit('jscpd', run.exitCode, clones.length)
  const records = groupClones(clones)
  return {
    command: 'dupes',
    tool: `jscpd ${version}`,
    unit: 'files',
    scan: {
      inputs: summary.sources,
      coverage: 'full',
      records: records.map((group) => group.record),
    },
    details: new Map(records.map((group) => [group.record.key, group.detail])),
  }
}

/**
 * The lines a clean jscpd run prints. jscpd reports configuration problems, and settings that switch an
 * analysis off, as warnings while still writing a clean report, so any other line makes the run untrustworthy.
 */
const EXPECTED_OUTPUT = [
  /^Using config from /,
  /^(SARIF|JSON) report saved to /,
  /^Duplications detection: /,
  /^time: /,
  // A scan with no files: the summary's zero source count fails it with the zero-input diagnostic.
  /^Warning: jscpd analyzed no files/,
]

/**
 * Advisories a jscpd release prints about a setting that still runs the analysis, by exact text. Keyed to
 * the version, so a jscpd update allows none until each one is read and listed again.
 */
const ADVISORIES: Readonly<Record<string, readonly string[]>> = {
  '5.4.3': [
    // `similarity: 1` runs the similar-function search; only jscpd 5.4.0 and older turned it off.
    'Warning: --similarity 1 reports functions with the same structure; up to jscpd 5.4.0 a ratio of 1 turned the search off, so leave the option out to keep it off',
  ],
}

function rejectUnexpectedOutput(run: ToolRun, version: string): void {
  const advisories = ADVISORIES[version] ?? []
  const lines = (run.stdout + '\n' + run.stderr).split('\n').map((line) => line.trim())
  const unexpected = lines.filter(
    (line) =>
      line !== '' &&
      !advisories.includes(line) &&
      !EXPECTED_OUTPUT.some((pattern) => pattern.test(line)),
  )
  if (unexpected.length === 0) return
  throw new GateError(`jscpd reported a problem with this run:\n${unexpected.join('\n')}`)
}

function readReport(path: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (isRecord(value)) return value
  } catch {
    // Reported below with the same message as a non-object report.
  }
  throw new GateError(`jscpd wrote a truncated or malformed report: ${path.split('/').pop()}.`)
}

/** The JSON report's summary: how many files jscpd read and how many clones it found. */
function summaryOf(report: Record<string, unknown>): { sources: number; clones: number } {
  const statistics = report.statistics
  const total = isRecord(statistics) ? statistics.total : undefined
  const sources = isRecord(total) ? total.sources : undefined
  const clones = isRecord(total) ? total.clones : undefined
  if (isCount(sources) && isCount(clones)) return { sources, clones }
  throw new GateError('jscpd wrote a JSON report without its summary of sources and clones.')
}

function clonesOf(report: Record<string, unknown>, cwd: string): Clone[] {
  const runs = report.runs
  const results = Array.isArray(runs) && isRecord(runs[0]) ? runs[0].results : undefined
  if (!Array.isArray(runs) || runs.length !== 1 || !Array.isArray(results)) {
    throw malformedSarif('it needs exactly one run with a list of results')
  }
  return results.map((result) => cloneOf(result, cwd))
}

function cloneOf(result: unknown, cwd: string): Clone {
  const fingerprints = isRecord(result) ? result.partialFingerprints : undefined
  const fingerprint = isRecord(fingerprints) ? fingerprints[FINGERPRINT] : undefined
  if (typeof fingerprint !== 'string' || fingerprint === '')
    throw malformedSarif(`a clone has no ${FINGERPRINT} fingerprint`)
  const places = isRecord(result) ? [result.locations, result.relatedLocations] : []
  if (!places.every(Array.isArray)) throw malformedSarif('a clone has no locations')
  const locations = (places as unknown[][]).flat().map((place) => locationOf(place, cwd))
  return { fingerprint, locations }
}

function locationOf(place: unknown, cwd: string): string {
  const physical = isRecord(place) ? place.physicalLocation : undefined
  const artifact = isRecord(physical) ? physical.artifactLocation : undefined
  const region = isRecord(physical) ? physical.region : undefined
  const uri = isRecord(artifact) ? artifact.uri : undefined
  const start = isRecord(region) ? region.startLine : undefined
  const end = isRecord(region) ? region.endLine : undefined
  if (typeof uri !== 'string' || !isCount(start) || !isCount(end))
    throw malformedSarif('a clone location has no file and line range')
  const file = isAbsolute(uri) ? relative(cwd, uri) : uri
  return `${file}:${start}-${end}`
}

function malformedSarif(detail: string): GateError {
  return new GateError(`jscpd's SARIF report is malformed: ${detail}.`)
}

/** One record per fingerprint, in first-seen order. Its measure is the number of clone pairs. */
function groupClones(clones: readonly Clone[]): { record: ScanRecord; detail: string }[] {
  const groups = new Map<string, Set<string>>()
  const counts = new Map<string, number>()
  for (const clone of clones) {
    counts.set(clone.fingerprint, (counts.get(clone.fingerprint) ?? 0) + 1)
    const seen = groups.get(clone.fingerprint) ?? new Set<string>()
    for (const location of clone.locations) seen.add(location)
    groups.set(clone.fingerprint, seen)
  }
  return Array.from(groups, ([key, locations]) => ({
    record: { key, measure: counts.get(key) ?? 0 },
    detail: Array.from(locations, (location) => `  at ${location}`).join('\n'),
  }))
}
