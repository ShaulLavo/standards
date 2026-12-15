#!/usr/bin/env node
import { runAdapter } from './adapter.ts'
import { knip } from './adapters/knip.ts'
import { oxfmt } from './adapters/oxfmt.ts'
import { oxlint } from './adapters/oxlint.ts'
import { tsc } from './adapters/tsc.ts'
import { checkStandards } from './config/standards.ts'
import { EXIT, GateError } from './gate.ts'
import { actionlint } from './gates/actionlint.ts'
import { audit } from './gates/audit.ts'
import { codequality } from './gates/codequality.ts'
import { doctor } from './gates/doctor.ts'
import { dupes } from './gates/dupes.ts'
import { merge } from './gates/merge.ts'
import { newProject } from './gates/new.ts'
import { publint } from './gates/publint.ts'
import { release } from './gates/release.ts'
import { report } from './gates/report.ts'
import { rust } from './gates/rust.ts'
import { size } from './gates/size.ts'
import { skills } from './gates/skills.ts'
import { source } from './gates/source.ts'
import { structure } from './gates/structure.ts'
import { suppressions } from './gates/suppressions.ts'
import { sync } from './gates/sync.ts'
import { tools } from './gates/tools.ts'
import { consumeGateNote, gateStatusFromExit, resetGateNote, writeGateRecord } from './report.ts'
import { envProducerAttempt, envProducerJob } from './report-metrics.ts'

type Command = (cwd: string, args: readonly string[]) => number | Promise<number>

const COMMANDS: Record<string, Command> = {
  oxlint: (cwd, args) => runAdapter(oxlint, cwd, args),
  oxfmt: (cwd, args) => runAdapter(oxfmt, cwd, args),
  knip: (cwd, args) => runAdapter(knip, cwd, args),
  tsc: (cwd, args) => runAdapter(tsc, cwd, args),
  source,
  suppressions,
  dupes,
  structure,
  publint,
  actionlint,
  audit,
  rust,
  codequality,
  size,
  doctor,
  merge,
  new: newProject,
  release,
  report,
  skills,
  sync,
  tools,
}

// `structure` loads the standards.json of the directory it scans, which may be another checkout.
const SKIP_STANDARDS_CHECK = new Set(['release', 'tools', 'new', 'report', 'structure'])
const SKIP_REPORT_RECORD = new Set(['release', 'tools', 'merge', 'new', 'report', 'sync'])

const USAGE = `Usage: standards <command> [arguments]

Tool adapters (native arguments pass through, except ones that weaken enforcement):
  oxlint        lint with the shared preset and the standards.json "oxlint" section
  oxfmt         format with the shared style and the standards.json "oxfmt" section
  knip          find unused code with the standards.json "knip" section, hints as errors
  tsc           type-check a tsconfig with TypeScript 7 or later

Gates:
  source        no hand-written .js, .mjs or .cjs   [--allow <pattern>]...
  suppressions  every disable directive has a reason [--forbid <rules>]...
  dupes         jscpd clones within the baseline     [--shrink]
  structure     structure-lint findings within the baseline  [dir] [--shrink]
  publint       package metadata of a packed tarball <file.tgz>
  actionlint    lint .github/workflows
  audit         advisory dependency vulnerability audit (bun/cargo/go)  [--fail-on <level>] [--eco <eco>]...
  rust          cargo fmt, locked clippy (-D warnings, allow reason), and pinned cargo-machete
  codequality   complexity scorecard via pinned cccc [--base <ref>] [--report-dir <dir>]
  size          measure or compare artifact sizes    <measure|report> [options]
  doctor        run every preflight and repo-contract check together
  sync          write every config generated from standards.json (for editors and hooks)
  merge         verify approval and checks, then squash-merge  <pr> [--repo [<host>/]<owner>/<repo>] [--dry-run]
  new           create a new project from the template  <dir> [--preset ts-library]
  release       audit and prepare releases           <prepare|verify|manifest> [options]
  report        summarize recorded gates, run a wrapped command, or record custom rows  --status <success|failure|cancelled> [--comment] | run ... | record ...
  skills        validate skill manifests/frontmatter or install skills  <validate|install> [options]
  tools         native tools this package owns       [--json]
`

async function main(argv: readonly string[]): Promise<number> {
  const [name, ...args] = argv
  const command = name === undefined ? undefined : COMMANDS[name]
  if (name === undefined || !command) {
    process.stderr.write(
      name === undefined ? USAGE : `standards: unknown command "${name}".\n\n${USAGE}`,
    )
    return EXIT.failed
  }
  const startedAt = Date.now()
  resetGateNote()
  try {
    const cwd = process.cwd()
    if (!SKIP_STANDARDS_CHECK.has(name)) checkStandards(cwd)
    const exitCode = await command(cwd, args)
    recordCompletion(name, exitCode, startedAt)
    return exitCode
  } catch (error) {
    if (!(error instanceof GateError)) throw error
    process.stderr.write(`standards ${name}: ${error.message}\n`)
    recordGateError(name, error.message, startedAt)
    return EXIT.failed
  }
}

function recordCompletion(name: string, exitCode: number, startedAt: number): void {
  const note = consumeGateNote()
  if (SKIP_REPORT_RECORD.has(name)) return
  tryWriteGateRecord(name, {
    gate: name,
    status: gateStatusFromExit(exitCode),
    exitCode,
    durationMs: Date.now() - startedAt,
    timestamp: Date.now(),
    summary: note?.summary,
    excerpt: note?.excerpt,
    details: note?.details,
    metrics: note?.metrics,
    producerJob: note?.producerJob ?? envProducerJob(),
    producerAttempt: note?.producerAttempt ?? envProducerAttempt(),
  })
}

function recordGateError(name: string, message: string, startedAt: number): void {
  resetGateNote()
  if (SKIP_REPORT_RECORD.has(name)) return
  const firstLine = message.split(/\r?\n/)[0]?.trim() ?? message.trim()
  tryWriteGateRecord(name, {
    gate: name,
    status: 'failed',
    exitCode: EXIT.failed,
    durationMs: Date.now() - startedAt,
    timestamp: Date.now(),
    summary: firstLine,
    excerpt: message,
    producerJob: envProducerJob(),
    producerAttempt: envProducerAttempt(),
  })
}

function tryWriteGateRecord(name: string, record: Parameters<typeof writeGateRecord>[1]): void {
  try {
    writeGateRecord(process.env.STANDARDS_REPORT_DIR, record)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    process.stderr.write(`standards ${name}: warning: could not write report record (${detail}).\n`)
  }
}

process.exitCode = await main(process.argv.slice(2))
