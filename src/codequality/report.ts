/**
 * Strict parser and validator for cccc JSON reports.
 * Ported from ShaulLavo/waffle (`scripts/codequality-report.ts`, commits `bae48ee` and `03b5e11`).
 */
export interface FunctionReport {
  readonly name: string
  readonly kind: string
  readonly line: number
  readonly cognitive: number
  readonly cyclomatic: number
  readonly children?: readonly FunctionReport[]
}

export interface FileReport {
  readonly path: string
  readonly cognitive: number
  readonly cyclomatic: number
  readonly functions: readonly FunctionReport[]
  readonly parse_errors?: readonly string[]
}

interface MetricSummary {
  readonly sum: number
  readonly max: number
  readonly median: number
  readonly p90: number
  readonly p95: number
}

interface Summary {
  readonly file_count: number
  readonly function_count: number
  readonly parse_error_count: number
  readonly parse_error_file_count: number
  readonly parse_error_files?: readonly string[]
  readonly cognitive: MetricSummary
  readonly cyclomatic: MetricSummary
}

export interface Report {
  readonly files: readonly FileReport[]
  readonly summary: Summary
}

export interface FunctionEntry {
  readonly path: string
  readonly name: string
  readonly kind: string
  readonly line: number
  readonly cognitive: number
  readonly cyclomatic: number
  readonly ancestors: readonly {
    readonly name: string
    readonly kind: string
    readonly line: number
  }[]
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (!isObject(value)) throw new Error(`Invalid cccc report: ${label} must be an object`)
  return value
}

function requireArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`Invalid cccc report: ${label} must be an array`)
  return value
}

function requireInteger(value: unknown, label: string, minimum = 0): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`Invalid cccc report: ${label} must be an integer >= ${minimum}`)
  }
}

function requireString(value: unknown, label: string): void {
  if (typeof value !== 'string') {
    throw new Error(`Invalid cccc report: ${label} must be a string`)
  }
}

function optionalStrings(value: unknown, label: string): void {
  if (value === undefined) return
  requireArray(value, label).forEach((entry, index) => requireString(entry, `${label}[${index}]`))
}

function validateFunction(value: unknown, label: string): void {
  const entry = requireObject(value, label)
  requireString(entry.name, `${label}.name`)
  requireString(entry.kind, `${label}.kind`)
  requireInteger(entry.line, `${label}.line`, 1)
  requireInteger(entry.cognitive, `${label}.cognitive`)
  requireInteger(entry.cyclomatic, `${label}.cyclomatic`)
  if (entry.children !== undefined) {
    requireArray(entry.children, `${label}.children`).forEach((child, index) =>
      validateFunction(child, `${label}.children[${index}]`),
    )
  }
}

function validateFile(value: unknown, label: string): void {
  const file = requireObject(value, label)
  requireString(file.path, `${label}.path`)
  requireInteger(file.cognitive, `${label}.cognitive`)
  requireInteger(file.cyclomatic, `${label}.cyclomatic`)
  requireArray(file.functions, `${label}.functions`).forEach((entry, index) =>
    validateFunction(entry, `${label}.functions[${index}]`),
  )
  optionalStrings(file.parse_errors, `${label}.parse_errors`)
}

function validateMetric(value: unknown, label: string): void {
  const metric = requireObject(value, label)
  for (const key of ['sum', 'max', 'median', 'p90', 'p95']) {
    requireInteger(metric[key], `${label}.${key}`)
  }
}

function assertReport(value: unknown): asserts value is Report {
  const report = requireObject(value, 'report')
  requireArray(report.files, 'files').forEach((file, index) =>
    validateFile(file, `files[${index}]`),
  )
  const summary = requireObject(report.summary, 'summary')
  for (const key of [
    'file_count',
    'function_count',
    'parse_error_count',
    'parse_error_file_count',
  ]) {
    requireInteger(summary[key], `summary.${key}`)
  }
  optionalStrings(summary.parse_error_files, 'summary.parse_error_files')
  validateMetric(summary.cognitive, 'summary.cognitive')
  validateMetric(summary.cyclomatic, 'summary.cyclomatic')
}

function addFunctions(
  entries: FunctionEntry[],
  path: string,
  functions: readonly FunctionReport[],
  ancestors: FunctionEntry['ancestors'],
): void {
  for (const entry of functions) {
    entries.push({
      path,
      name: entry.name,
      kind: entry.kind,
      line: entry.line,
      cognitive: entry.cognitive,
      cyclomatic: entry.cyclomatic,
      ancestors,
    })
    addFunctions(
      entries,
      path,
      entry.children ?? [],
      ancestors.concat({ name: entry.name, kind: entry.kind, line: entry.line }),
    )
  }
}

/** Flattens nested functions depth-first in parent-before-child order with normalized paths. */
export function flattenFunctions(report: Pick<Report, 'files'>): FunctionEntry[] {
  const entries: FunctionEntry[] = []
  for (const file of report.files) {
    addFunctions(entries, file.path.replace(/^(?:\.\/)+/, ''), file.functions, [])
  }
  return entries
}

function verifyMetric(metric: MetricSummary, values: readonly number[], label: string): void {
  const sorted = values.toSorted((left, right) => left - right)
  const percentile = (percent: number) => sorted[Math.ceil((percent / 100) * sorted.length) - 1]
  const expected: MetricSummary = {
    sum: sorted.reduce((total, value) => total + value, 0),
    max: sorted[sorted.length - 1] ?? 0,
    median: percentile(50) ?? 0,
    p90: percentile(90) ?? 0,
    p95: percentile(95) ?? 0,
  }
  for (const key of ['sum', 'max', 'median', 'p90', 'p95'] as const) {
    if (metric[key] !== expected[key]) {
      throw new Error(`Incomplete cccc report: summary.${label}.${key} does not match functions`)
    }
  }
}

function verifyComplete(report: Report): void {
  const summary = report.summary
  if (summary.parse_error_count > 0 || summary.parse_error_file_count > 0) {
    throw new Error('Incomplete cccc report: analyzer reported parse errors')
  }
  const errorFiles = report.files.filter((file) => (file.parse_errors?.length ?? 0) > 0)
  if (errorFiles.length > 0 || (summary.parse_error_files?.length ?? 0) > 0) {
    throw new Error('Incomplete cccc report: files contain parse errors')
  }
  const functions = flattenFunctions(report)
  if (report.files.length === 0 || functions.length === 0) {
    throw new Error('Empty cccc report: expected at least one file and one function')
  }
  if (summary.file_count !== report.files.length || summary.function_count !== functions.length) {
    throw new Error(
      'Incomplete cccc report: summary counts do not match files and nested functions',
    )
  }
  verifyMetric(
    summary.cognitive,
    functions.map((entry) => entry.cognitive),
    'cognitive',
  )
  verifyMetric(
    summary.cyclomatic,
    functions.map((entry) => entry.cyclomatic),
    'cyclomatic',
  )
}

/** Parses and strictly validates a cccc JSON report, failing closed on partial or errored scans. */
export function parseReport(text: string): Report {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new Error('Invalid cccc JSON', { cause: error })
  }
  assertReport(value)
  verifyComplete(value)
  return value
}
