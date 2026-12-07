import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { EXIT, GateError } from '../gate.ts'
import { recordGateNote } from '../report.ts'
import {
  extractArtifactSizes,
  measureArtifacts,
  readSizeFile,
  renderSizeTable,
  summarizeSizes,
} from '../size.ts'

const USAGE = `Usage:
  standards size measure [--gzip] [--json] [--out <file>] [--step-summary] [--title <heading>] <path|label=path>...
  standards size report [--step-summary] [--title <heading>] <head.json> [base.json]
`

/** `standards size`: measures artifact sizes or renders a merge-base delta table (no byte caps). */
export async function size(cwd: string, args: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = args
  if (subcommand === '--help' || subcommand === '-h') {
    process.stdout.write(USAGE)
    return EXIT.pass
  }
  if (subcommand === 'measure') return runMeasure(cwd, rest)
  if (subcommand === 'report') return runReport(cwd, rest)
  throw new GateError(
    subcommand === undefined
      ? `missing subcommand.\n\n${USAGE.trim()}`
      : `unknown subcommand "${subcommand}".\n\n${USAGE.trim()}`,
  )
}

async function runMeasure(cwd: string, args: readonly string[]): Promise<number> {
  const parsed = parseMeasureArgs(args)
  const sizes = await measureArtifacts(cwd, parsed.specs, { gzip: parsed.gzip })
  const record = Object.fromEntries(sizes)
  const json = `${JSON.stringify(record, null, 2)}\n`
  if (parsed.out !== undefined) {
    const outPath = resolve(cwd, parsed.out)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, json)
  }
  const table = renderSizeTable(sizes, undefined, parsed.title)
  if (parsed.stepSummary) appendStepSummary(table)
  recordGateNote({
    summary: summarizeSizes(sizes),
    details: table,
    metrics: { artifacts: extractArtifactSizes(sizes, 'measure') },
  })
  if (parsed.json) {
    process.stdout.write(json)
  } else {
    process.stdout.write(`${table}\n`)
  }
  return EXIT.pass
}

function runReport(cwd: string, args: readonly string[]): number {
  const parsed = parseReportArgs(args)
  const head = readSizeFile(resolve(cwd, parsed.headPath))
  const base =
    parsed.basePath !== undefined ? readSizeFile(resolve(cwd, parsed.basePath)) : undefined
  const table = renderSizeTable(head, base, parsed.title)
  if (parsed.stepSummary) appendStepSummary(table)
  const artifacts = extractArtifactSizes(head, 'head').concat(
    base !== undefined ? extractArtifactSizes(base, 'base') : [],
  )
  recordGateNote({
    summary: summarizeSizes(head, base),
    details: table,
    metrics: { artifacts },
  })
  process.stdout.write(`${table}\n`)
  return EXIT.pass
}

function appendStepSummary(markdown: string): void {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY?.trim()
  if (!summaryPath) return
  appendFileSync(summaryPath, `\n${markdown}\n`)
}

function parseMeasureArgs(args: readonly string[]): {
  readonly gzip: boolean
  readonly json: boolean
  readonly out?: string
  readonly stepSummary: boolean
  readonly title?: string
  readonly specs: readonly string[]
} {
  try {
    const { values, positionals } = parseArgs({
      args: Array.from(args),
      options: {
        gzip: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        out: { type: 'string' },
        'step-summary': { type: 'boolean', default: false },
        title: { type: 'string' },
      },
      allowPositionals: true,
      strict: true,
    })
    return {
      gzip: Boolean(values.gzip),
      json: Boolean(values.json),
      out: values.out,
      stepSummary: Boolean(values['step-summary']),
      title: values.title,
      specs: positionals,
    }
  } catch (error) {
    throw new GateError(error instanceof Error ? error.message : String(error))
  }
}

function parseReportArgs(args: readonly string[]): {
  readonly headPath: string
  readonly basePath?: string
  readonly stepSummary: boolean
  readonly title?: string
} {
  try {
    const { values, positionals } = parseArgs({
      args: Array.from(args),
      options: {
        'step-summary': { type: 'boolean', default: false },
        title: { type: 'string' },
      },
      allowPositionals: true,
      strict: true,
    })
    if (positionals.length < 1 || positionals.length > 2) {
      throw new GateError('size report expects <head.json> [base.json].')
    }
    return {
      headPath: positionals[0] ?? '',
      basePath: positionals[1],
      stepSummary: Boolean(values['step-summary']),
      title: values.title,
    }
  } catch (error) {
    if (error instanceof GateError) throw error
    throw new GateError(error instanceof Error ? error.message : String(error))
  }
}
