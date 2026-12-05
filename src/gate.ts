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
}

export function verdict(command: string, scan: Scan): number {
  if (scan.report.trim() !== '')
    process.stdout.write(scan.report.endsWith('\n') ? scan.report : `${scan.report}\n`)
  if (scan.inputs === 0) {
    process.stderr.write(
      `standards ${command}: scanned zero ${scan.unit} (${scan.tool}). Check the paths, scope and ignore patterns.\n`,
    )
    return EXIT.failed
  }
  const checked = `checked ${count(scan.inputs, scan.unit)}`
  const scanned = scan.tool === command ? checked : `${scan.tool} ${checked}`
  if (scan.findings > 0) {
    process.stderr.write(
      `standards ${command}: ${scanned} and found ${count(scan.findings, 'problems')}.\n`,
    )
    return EXIT.findings
  }
  process.stdout.write(`standards ${command}: ${scanned}, no findings.\n`)
  return EXIT.pass
}

function count(n: number, unit: string): string {
  if (n !== 1) return `${n} ${unit}`
  return `1 ${unit.endsWith('s') ? unit.slice(0, -1) : unit}`
}
