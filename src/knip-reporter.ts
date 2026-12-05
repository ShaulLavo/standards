/**
 * A Knip reporter that prints one evidence line after Knip's own report: how many files Knip
 * processed and how many issues and hints it found. `standards knip` reads and strips the line.
 */
export const EVIDENCE_PREFIX = 'standards-knip-evidence '

interface ReporterOptions {
  readonly counters: Readonly<Record<string, number>>
  readonly configurationHints: { readonly size: number } | readonly unknown[]
  readonly tagHints: { readonly size: number } | readonly unknown[]
  readonly hasConfigLoadErrors?: boolean
}

const NOT_ISSUES = new Set(['processed', 'total'])

export default function report(options: ReporterOptions): void {
  const issues = Object.entries(options.counters)
    .filter(([key]) => !NOT_ISSUES.has(key))
    .reduce((sum, [, value]) => sum + value, 0)
  const evidence = {
    processed: options.counters.processed ?? 0,
    issues,
    hints: size(options.configurationHints) + size(options.tagHints),
    configErrors: options.hasConfigLoadErrors === true,
  }
  process.stdout.write(`${EVIDENCE_PREFIX}${JSON.stringify(evidence)}\n`)
}

function size(hints: { readonly size: number } | readonly unknown[]): number {
  return 'length' in hints ? hints.length : hints.size
}
