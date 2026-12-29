/**
 * The baseline comparison: a pure function of a validated scan, the baseline file and the baseline file at
 * the comparison base. It does no I/O. The JSON corpus in tests/comparison/ pins its verdicts and
 * diagnostics, and every implementation of the comparison must pass that corpus.
 */

/** `full`: the producer scanned everything its baseline covers. `partial`: complete measures for a subset of keys. */
type Coverage = 'full' | 'partial'

/** One finding: the producer's stable identity for it and its measure, such as a clone's multiplicity. */
export interface ScanRecord {
  readonly key: string
  readonly measure: number
}

/** What a producer proved: how many inputs the analyzer processed, the coverage, and every record. */
declare const validated: unique symbol

/** A ScanResult that passed `validateScan`. Only that function makes one. */
export type ValidScan = ScanResult & { readonly [validated]: true }

export interface ScanResult {
  readonly inputs: number
  readonly coverage: Coverage
  readonly records: readonly ScanRecord[]
}

/** `invalid`: no trustworthy verdict (exit 2). `findings`: the scan or the baseline breaks the rules (exit 1). */
type Verdict = 'pass' | 'findings' | 'invalid'

type DiagnosticCode =
  | 'invalid-scan'
  | 'duplicate-record'
  | 'zero-inputs'
  | 'malformed'
  | 'duplicate-key'
  | 'partial-shrink'
  | 'unlisted'
  | 'over-allowance'
  | 'not-at-base'
  | 'raised'
  | 'stale'

export interface Diagnostic {
  readonly code: DiagnosticCode
  readonly key?: string
  readonly message: string
}

export interface Comparison {
  readonly verdict: Verdict
  readonly diagnostics: readonly Diagnostic[]
}

export interface ComparisonWithStats {
  readonly comparison: Comparison
  readonly allowed: number
}

/** A baseline entry. Fields other than these three belong to the consumer and are kept as they are. */
interface Entry {
  readonly key: string
  readonly allowance: number
  readonly fields: Readonly<Record<string, unknown>>
}

interface Baseline {
  readonly fields: Readonly<Record<string, unknown>>
  readonly entries: readonly Entry[]
  readonly staged?: readonly Entry[]
}

type Parsed = { readonly baseline: Baseline } | { readonly invalid: readonly Diagnostic[] }

/**
 * Compares a scan with its baseline. `baseline` and `baseBaseline` are file contents, or null when the file
 * is absent. With no baseline (zero mode) every record is a finding and the base is never read.
 */
export function compare(
  scan: ValidScan,
  baseline: string | null,
  baseBaseline: string | null,
): Comparison {
  return compareWithStats(scan, baseline, baseBaseline).comparison
}

/**
 * Like `compare`, also returning how many scanned records are permitted by both the current
 * baseline and the comparison base (excluding unlisted, over-allowance, not-at-base, and raised debt).
 */
export function compareWithStats(
  scan: ValidScan,
  baseline: string | null,
  baseBaseline: string | null,
  inactiveRules?: readonly string[],
): ComparisonWithStats {
  if (baseline === null) return { comparison: judge(scan.records.map(unlisted)), allowed: 0 }
  const current = parseBaseline(baseline, '', inactiveRules)
  if ('invalid' in current) return { comparison: invalid(current.invalid), allowed: 0 }
  const base =
    baseBaseline === null ? emptyBaseline() : parseBaseline(baseBaseline, BASE, inactiveRules)
  if ('invalid' in base) return { comparison: invalid(base.invalid), allowed: 0 }
  const allowances = new Map(current.baseline.entries.map((entry) => [entry.key, entry.allowance]))
  const measures = new Map(scan.records.map((record) => [record.key, record.measure]))
  const baseAllowances = new Map(base.baseline.entries.map((entry) => [entry.key, entry.allowance]))
  const recordProblems = scan.records.flatMap((record) => checkRecord(record, allowances))
  const entryProblems = current.baseline.entries.flatMap((entry) =>
    checkGrowth(entry, baseAllowances).concat(
      scan.coverage === 'full' ? checkStale(entry, measures) : [],
    ),
  )
  // The first data PR can introduce an inactive rule. After that, even
  // staged counts must stay within the reviewed limits for that rule.
  if (current.baseline.staged) {
    const known = new Set(base.baseline.entries.map(ruleName))
    const reviewed = current.baseline.staged.filter((entry) => known.has(ruleName(entry)))
    for (const entry of reviewed) entryProblems.push(...checkGrowth(entry, baseAllowances))
  }
  const allowed = scan.records.filter((record) =>
    isAllowedRecord(record, allowances, baseAllowances),
  ).length
  return { comparison: judge(recordProblems.concat(entryProblems)), allowed }
}

function ruleName(entry: Entry): string {
  return entry.key.split(' ', 1)[0]!
}

function isAllowedRecord(
  record: ScanRecord,
  allowances: ReadonlyMap<string, number>,
  baseAllowances: ReadonlyMap<string, number>,
): boolean {
  const allowance = allowances.get(record.key)
  const baseAllowance = baseAllowances.get(record.key)
  if (allowance === undefined || baseAllowance === undefined) return false
  return allowance <= baseAllowance && record.measure <= allowance
}

export type Shrunk = { readonly text: string } | { readonly comparison: Comparison }

/**
 * `--shrink`: deletes entries whose record is gone and lowers allowances to the measure. It never adds or
 * raises anything, keeps every consumer-owned field and the entry order, and refuses a partial scan, whose
 * missing keys say nothing about the code. Shrinking its own output changes nothing.
 */
export function shrink(scan: ValidScan, baseline: string): Shrunk {
  if (scan.coverage !== 'full') {
    const message =
      '--shrink needs a full-coverage scan; a partial scan cannot show which entries are stale'
    return { comparison: invalid([{ code: 'partial-shrink', message }]) }
  }
  const parsed = parseBaseline(baseline, '')
  if ('invalid' in parsed) return { comparison: invalid(parsed.invalid) }
  const measures = new Map(scan.records.map((record) => [record.key, record.measure]))
  const entries = parsed.baseline.entries
    .filter((entry) => measures.has(entry.key))
    .map((entry) => lowered(entry, measures.get(entry.key) ?? entry.allowance))
  return { text: `${JSON.stringify({ ...parsed.baseline.fields, entries }, null, 2)}\n` }
}

const BASE = ' at the comparison base'

function lowered(entry: Entry, measure: number): Readonly<Record<string, unknown>> {
  if (measure >= entry.allowance) return entry.fields
  return { ...entry.fields, allowance: measure }
}

function checkRecord(record: ScanRecord, allowances: ReadonlyMap<string, number>): Diagnostic[] {
  const allowance = allowances.get(record.key)
  if (allowance === undefined) return [unlisted(record)]
  if (record.measure <= allowance) return []
  return [
    {
      code: 'over-allowance',
      key: record.key,
      message: `${record.key}: measures ${record.measure}, above its allowance of ${allowance}`,
    },
  ]
}

function checkGrowth(entry: Entry, baseAllowances: ReadonlyMap<string, number>): Diagnostic[] {
  const base = baseAllowances.get(entry.key)
  if (base === undefined) {
    return [
      {
        code: 'not-at-base',
        key: entry.key,
        message: `${entry.key}: the entry is not in the baseline${BASE}; a baseline never gains entries`,
      },
    ]
  }
  if (entry.allowance <= base) return []
  return [
    {
      code: 'raised',
      key: entry.key,
      message: `${entry.key}: allowance ${entry.allowance} is above ${base}${BASE}; allowances only shrink`,
    },
  ]
}

function checkStale(entry: Entry, measures: ReadonlyMap<string, number>): Diagnostic[] {
  const measure = measures.get(entry.key)
  if (measure === undefined) {
    return [
      {
        code: 'stale',
        key: entry.key,
        message: `${entry.key}: no longer found; delete the entry (--shrink does it)`,
      },
    ]
  }
  if (measure >= entry.allowance) return []
  return [
    {
      code: 'stale',
      key: entry.key,
      message: `${entry.key}: measures ${measure}, below its allowance of ${entry.allowance}; lower it (--shrink does it)`,
    },
  ]
}

function unlisted(record: ScanRecord): Diagnostic {
  return {
    code: 'unlisted',
    key: record.key,
    message: `${record.key}: measures ${record.measure} and has no baseline entry`,
  }
}

/**
 * The scan is the boundary between a producer and the comparison, so its contract is checked here, once,
 * for every producer: an input count above zero, a known coverage, and records with a non-empty key, a
 * positive integer measure and no key twice. `compare` and `shrink` take only the scan this returns.
 */
export function validateScan(scan: ScanResult): { scan: ValidScan } | { invalid: Diagnostic[] } {
  const problems = scanProblems(scan)
  if (problems.length > 0) return { invalid: problems }
  return { scan: scan as ValidScan }
}

function scanProblems(scan: ScanResult): Diagnostic[] {
  const shape = [
    isCount(scan.inputs) ? undefined : 'the scan needs an "inputs" count',
    scan.coverage === 'full' || scan.coverage === 'partial'
      ? undefined
      : 'the scan needs a "coverage" of "full" or "partial"',
    Array.isArray(scan.records) ? undefined : 'the scan needs a "records" list',
  ]
    .filter((message) => message !== undefined)
    .map((message): Diagnostic => ({ code: 'invalid-scan', message }))
  if (shape.length > 0) return shape
  if (scan.inputs === 0) {
    const message = 'the scan processed zero inputs; check the paths, scope and ignore patterns'
    return [{ code: 'zero-inputs', message }]
  }
  const records = scan.records.flatMap((record, index) => recordProblems(record, index + 1))
  if (records.length > 0) return records
  return duplicateKeys(scan.records).map((key) => ({
    code: 'duplicate-record',
    key,
    message: `${key}: the scan lists it more than once`,
  }))
}

function recordProblems(record: unknown, position: number): Diagnostic[] {
  const at = `scan record ${position}`
  if (!isRecord(record)) return [{ code: 'invalid-scan', message: `${at} must be an object` }]
  const missing = [
    typeof record.key === 'string' && record.key !== '' ? undefined : 'a non-empty "key"',
    isAllowance(record.measure) ? undefined : 'a "measure" that is a positive integer',
  ].filter((need) => need !== undefined)
  return missing.map((need) => ({ code: 'invalid-scan', message: `${at} needs ${need}` }))
}

function isCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function judge(diagnostics: readonly Diagnostic[]): Comparison {
  return { verdict: diagnostics.length === 0 ? 'pass' : 'findings', diagnostics }
}

function invalid(diagnostics: readonly Diagnostic[]): Comparison {
  return { verdict: 'invalid', diagnostics }
}

function emptyBaseline(): Parsed {
  return { baseline: { fields: {}, entries: [] } }
}

/** Parses a baseline file and reports every problem in it, so one run lists everything to fix. */
function parseBaseline(text: string, where: string, inactiveRules?: readonly string[]): Parsed {
  const value = parseJson(text)
  if (value === NOT_JSON) return malformed(`the baseline${where} is not valid JSON`)
  if (!isRecord(value) || !Array.isArray(value.entries)) {
    return malformed(`the baseline${where} must be a JSON object with an "entries" list`)
  }
  // Only structure opts in. Staged data never grants an allowance in the
  // working tree. At the comparison base it sets a ceiling for activation.
  const staged = inactiveRules === undefined || value.staged === undefined ? [] : value.staged
  if (!Array.isArray(staged)) return malformed(`the baseline${where} needs a "staged" list`)
  const rows = staged.length ? value.entries.concat(staged) : value.entries
  const problems = rows.flatMap((item, index) => entryProblems(item, index + 1, where))
  if (problems.length > 0) return { invalid: problems }
  const entries = (rows as Record<string, unknown>[]).map((fields): Entry => ({
    key: fields.key as string,
    allowance: fields.allowance as number,
    fields,
  }))
  const duplicates = duplicateKeys(entries).map((key): Diagnostic => ({
    code: 'duplicate-key',
    key,
    message: `${key}: listed more than once in the baseline${where}`,
  }))
  if (duplicates.length > 0) return { invalid: duplicates }
  if (!staged.length || where === BASE) return { baseline: { fields: value, entries } }
  const pending = entries.splice(value.entries.length)
  const active = pending.find((entry) => !inactiveRules?.includes(ruleName(entry)))
  if (active)
    return malformed(
      `${active.key}: only inactive rules can be staged. Move active findings to entries.`,
    )
  return { baseline: { fields: value, entries, staged: pending } }
}

function isReason(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value === value.trim() &&
    !/[\r\n\u2028\u2029]/.test(value)
  )
}

function entryProblems(item: unknown, position: number, where: string): Diagnostic[] {
  const at = `baseline${where} entry ${position}`
  if (!isRecord(item)) return [malformedDiagnostic(`${at} must be an object`)]
  const missing = [
    typeof item.key === 'string' && item.key !== '' ? undefined : 'a non-empty "key"',
    isAllowance(item.allowance) ? undefined : 'an "allowance" that is a positive integer',
    isReason(item.reason) ? undefined : 'a trimmed, single-line, non-empty "reason"',
  ].filter((need) => need !== undefined)
  return missing.map((need) => malformedDiagnostic(`${at} needs ${need}`))
}

function duplicateKeys(entries: readonly { readonly key: string }[]): string[] {
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const entry of entries) {
    if (seen.has(entry.key)) repeated.add(entry.key)
    seen.add(entry.key)
  }
  return Array.from(repeated)
}

const NOT_JSON = Symbol('not JSON')

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return NOT_JSON
  }
}

function malformed(message: string): Parsed {
  return { invalid: [malformedDiagnostic(message)] }
}

function malformedDiagnostic(message: string): Diagnostic {
  return { code: 'malformed', message }
}

/** A positive integer: every allowance and every measure. */
function isAllowance(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
