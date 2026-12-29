import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { relative } from 'node:path'
import { GateError, verdict } from '../gate.ts'
import { isRecord } from '../files.ts'
import { comparisonBase, FS_ERROR_CODE } from './base.ts'
import {
  compareWithStats,
  shrink,
  validateScan,
  type Diagnostic,
  type ScanResult,
  type ValidScan,
} from './compare.ts'

/** A producer's validated result, plus what the gate prints about each record. */
export interface Produced {
  readonly command: string
  /** The analyzer and its version, such as `jscpd 5.4.3`. */
  readonly tool: string
  readonly unit: string
  readonly scan: ScanResult
  /** Where each record was found, printed under its diagnostic. */
  readonly details: ReadonlyMap<string, string>
}

// Diagnostics about a record, as opposed to a baseline entry, print where the record was found.
const RECORD_CODES = new Set(['unlisted', 'over-allowance'])

/**
 * Compares a producer's scan with its baseline and prints the verdict. An invalid scan or zero inputs fail
 * before anything else. Without a baseline file every record fails and no Git history is read. `--shrink`
 * computes the new file in memory, compares with it against the base, and replaces the file only once that
 * comparison reached a verdict, so a run that can't be trusted leaves the file as it was.
 */
export function judgeBaseline(
  produced: Produced,
  cwd: string,
  baselinePath: string,
  shrinking: boolean,
  initialRule?: (base: ReturnType<typeof comparisonBase>) => string | undefined,
): number {
  const display = relative(cwd, baselinePath) || baselinePath
  const checked = validateScan(produced.scan)
  if ('invalid' in checked) return rejectScan(produced, checked.invalid)
  const { scan } = checked
  const text = readBaseline(baselinePath, display)
  const current = shrinking && text !== null ? shrunk(scan, text, display) : text
  const base = current === null ? undefined : comparisonBase(cwd)
  const previous = base?.readBaseline(baselinePath) ?? null
  const rule = base && initialRule?.(base)
  const { comparison: result, allowed } = compareWithStats(scan, current, previous, rule)
  if (result.verdict === 'invalid') throw new GateError(invalidMessage(display, result.diagnostics))
  if (current !== null && current !== text) replaceFile(baselinePath, current, display)
  const note = current !== null && allowed > 0 ? `${allowed} allowed by ${display}` : ''
  const report = result.diagnostics.map((item) => render(item, produced.details)).concat(note)
  return verdict(produced.command, scanOf(produced, result.diagnostics, report.join('\n'), allowed))
}

/** The baseline text, or null only when no file exists at the path. Any other read failure fails closed. */
function readBaseline(path: string, display: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (isRecord(error) && error.code === FS_ERROR_CODE.ENOENT) return null
    throw new GateError(`cannot read ${display}: ${errorMessage(error)}.`)
  }
}

/** Zero inputs fail with the shared zero-input verdict; any other scan problem means exit 2. */
function rejectScan(produced: Produced, problems: readonly Diagnostic[]): number {
  if (problems.some((item) => item.code === 'zero-inputs'))
    return verdict(produced.command, scanOf(produced, [], ''))
  throw new GateError(invalidMessage('the scan', problems))
}

function shrunk(scan: ValidScan, text: string, display: string): string {
  const result = shrink(scan, text)
  if ('comparison' in result)
    throw new GateError(invalidMessage(display, result.comparison.diagnostics))
  return result.text
}

/** Writes beside the file and renames over it, so the baseline is never left half written. */
function replaceFile(path: string, text: string, display: string): void {
  const partial = `${path}.${process.pid}.partial`
  try {
    writeFileSync(partial, text)
    renameSync(partial, path)
  } catch (error) {
    rmSync(partial, { force: true })
    throw new GateError(`cannot write ${display}: ${errorMessage(error)}.`)
  }
  process.stdout.write(`Shrank ${display}.\n`)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function scanOf(
  produced: Produced,
  problems: readonly Diagnostic[],
  report: string,
  baselineAllowed?: number,
) {
  return {
    tool: produced.tool,
    inputs: produced.scan.inputs,
    unit: produced.unit,
    findings: problems.length,
    report: report.trim(),
    ...(baselineAllowed !== undefined ? { baselineAllowed } : {}),
  }
}

function isRecordProblem(item: Diagnostic): boolean {
  return RECORD_CODES.has(item.code)
}

function render(item: Diagnostic, details: ReadonlyMap<string, string>): string {
  const where = isRecordProblem(item) && item.key !== undefined ? details.get(item.key) : undefined
  return where === undefined ? item.message : `${item.message}\n${where}`
}

function invalidMessage(subject: string, diagnostics: readonly Diagnostic[]): string {
  const lines = diagnostics.map((item) => `  ${item.message}`)
  return [`cannot compare with ${subject}:`].concat(lines).join('\n')
}
