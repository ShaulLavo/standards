import { recordGateNote } from './report.ts'

/** Exit codes shared by every command. */
export const EXIT = {
  pass: 0,
  findings: 1,
  // The gate could not reach a trustworthy verdict: bad setup, a rejected argument, zero inputs or a broken analyzer.
  failed: 2,
} as const

/** A fail-closed stop. The message is printed as the command's diagnostic. */
export class GateError extends Error {
  override readonly name = 'GateError'
}

/** What one analyzer run proved: how many inputs it actually processed and what it found. */
export interface Scan {
  readonly tool: string
  readonly inputs: number
  readonly unit: string
  readonly findings: number
  readonly report: string
  readonly baselineAllowed?: number
  readonly suppressions?: number
}

/** A file or finding count an analyzer reported: a non-negative integer. */
export function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * The rule every analyzer report passes before it becomes a Scan. The adapter first validates each field it
 * reads or prints, then the tool's exit status must agree with that count. Exit 0 means no findings, and a
 * findings status means at least one. Anything else is an untrustworthy report.
 */
export function agreeingExit(
  tool: string,
  exitCode: number,
  findings: number,
  findingExits: readonly number[] = [EXIT.findings],
): void {
  const agrees = findings === 0 ? exitCode === 0 : findingExits.includes(exitCode)
  if (agrees) return
  throw new GateError(
    `${tool} exited ${exitCode} but reported ${findings} findings; its report is inconsistent.`,
  )
}

export function verdict(command: string, scan: Scan): number {
  // Adapters validate their own output; this guards every gate against a count no tool can report.
  if (!isCount(scan.inputs) || !isCount(scan.findings)) {
    throw new GateError(
      `${scan.tool} reported ${scan.inputs} ${scan.unit} and ${scan.findings} findings, which are not counts.`,
    )
  }
  if (scan.baselineAllowed !== undefined && !isCount(scan.baselineAllowed)) {
    throw new GateError(
      `${scan.tool} reported baselineAllowed=${scan.baselineAllowed}, which is not a count.`,
    )
  }
  if (scan.suppressions !== undefined && !isCount(scan.suppressions)) {
    throw new GateError(
      `${scan.tool} reported suppressions=${scan.suppressions}, which is not a count.`,
    )
  }
  const unit = scan.unit.trim()
  const metrics = {
    inputs: scan.inputs,
    ...(unit !== '' ? { unit } : {}),
    findings: scan.findings,
    ...(scan.baselineAllowed !== undefined ? { baselineAllowed: scan.baselineAllowed } : {}),
    ...(scan.suppressions !== undefined ? { suppressions: scan.suppressions } : {}),
  }
  if (scan.report.trim() !== '')
    process.stdout.write(scan.report.endsWith('\n') ? scan.report : `${scan.report}\n`)
  if (scan.inputs === 0) {
    recordGateNote({
      summary: `0 ${scan.unit} scanned`,
      excerpt: scan.report,
      metrics,
    })
    process.stderr.write(
      `standards ${command}: scanned zero ${scan.unit} (${scan.tool}). Check the paths, scope and ignore patterns.\n`,
    )
    return EXIT.failed
  }
  const checked = `checked ${count(scan.inputs, scan.unit)}`
  const scanned = scan.tool === command ? checked : `${scan.tool} ${checked}`
  if (scan.findings > 0) {
    recordGateNote({
      summary: `${count(scan.findings, 'problems')} (${count(scan.inputs, scan.unit)})`,
      excerpt: scan.report,
      metrics,
    })
    process.stderr.write(
      `standards ${command}: ${scanned} and found ${count(scan.findings, 'problems')}.\n`,
    )
    return EXIT.findings
  }
  recordGateNote({ summary: count(scan.inputs, scan.unit), metrics })
  process.stdout.write(`standards ${command}: ${scanned}, no findings.\n`)
  return EXIT.pass
}

function count(n: number, unit: string): string {
  if (n !== 1) return `${n} ${unit}`
  return `1 ${unit.endsWith('s') ? unit.slice(0, -1) : unit}`
}
