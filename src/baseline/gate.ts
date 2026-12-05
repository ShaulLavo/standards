import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { relative } from 'node:path'
import { GateError, verdict } from '../gate.ts'
import { readAtBase } from './base.ts'
import { compare, shrink, type Diagnostic, type ScanResult } from './compare.ts'

/** A producer's validated result, plus what the gate prints about each record. */
export interface Produced {
  readonly command: string
  /** The analyzer and its version, such as `jscpd 5.4.2`. */
  readonly tool: string
  readonly unit: string
  readonly scan: ScanResult
  /** Where each record was found, printed under its diagnostic. */
  readonly details: ReadonlyMap<string, string>
}

// Diagnostics about a record, as opposed to a baseline entry, print where the record was found.
const RECORD_CODES = new Set(['unlisted', 'over-allowance'])

/**
 * Compares a producer's scan with its baseline and prints the verdict. Zero inputs fail before any
 * comparison. Without a baseline file every record fails and no Git history is read.
 */
export function judgeBaseline(
  produced: Produced,
  cwd: string,
  baselinePath: string,
  shrinking: boolean,
): number {
  const { scan } = produced
  const display = relative(cwd, baselinePath) || baselinePath
  if (scan.inputs === 0) return verdict(produced.command, scanOf(produced, [], ''))
  const text = existsSync(baselinePath) ? readFileSync(baselinePath, 'utf8') : null
  const current = shrinking && text !== null ? shrinkFile(scan, text, baselinePath, display) : text
  const base = current === null ? null : readAtBase(cwd, baselinePath)
  const result = compare(scan, current, base)
  if (result.verdict === 'invalid') throw new GateError(invalidMessage(display, result.diagnostics))
  const allowed = scan.records.length - result.diagnostics.filter(isRecordProblem).length
  const note = current !== null && allowed > 0 ? `${allowed} allowed by ${display}` : ''
  const report = result.diagnostics.map((item) => render(item, produced.details)).concat(note)
  return verdict(produced.command, scanOf(produced, result.diagnostics, report.join('\n')))
}

function shrinkFile(scan: ScanResult, text: string, path: string, display: string): string {
  const shrunk = shrink(scan, text)
  if ('comparison' in shrunk)
    throw new GateError(invalidMessage(display, shrunk.comparison.diagnostics))
  if (shrunk.text === text) return text
  writeFileSync(path, shrunk.text)
  process.stdout.write(`Shrank ${display}.\n`)
  return shrunk.text
}

function scanOf(produced: Produced, problems: readonly Diagnostic[], report: string) {
  return {
    tool: produced.tool,
    inputs: produced.scan.inputs,
    unit: produced.unit,
    findings: problems.length,
    report: report.trim(),
  }
}

function isRecordProblem(item: Diagnostic): boolean {
  return RECORD_CODES.has(item.code)
}

function render(item: Diagnostic, details: ReadonlyMap<string, string>): string {
  const where = isRecordProblem(item) && item.key !== undefined ? details.get(item.key) : undefined
  return where === undefined ? item.message : `${item.message}\n${where}`
}

function invalidMessage(display: string, diagnostics: readonly Diagnostic[]): string {
  const lines = diagnostics.map((item) => `  ${item.message}`)
  return [`cannot compare with ${display}:`].concat(lines).join('\n')
}
