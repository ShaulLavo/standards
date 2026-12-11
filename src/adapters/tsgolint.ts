import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { GateError } from '../gate.ts'

// tsgolint reports which tsconfig.json project each file joined only in its debug log, which
// OXC_LOG=debug turns on. A file in no project is checked with default compiler options, where
// unresolved imports silently become any.
// https://github.com/oxc-project/tsgolint/blob/v7.0.2008/cmd/tsgolint/headless.go#L295-L310
// Oxlint runs tsgolint with its own stderr, and the same variable would turn on Oxlint's tracing,
// whose long lines interleave with tsgolint's. A launcher sets the variable for tsgolint alone and
// sends its stderr to a separate log. The launcher first writes STARTED, because Oxlint starts
// tsgolint only when it lints a JavaScript or TypeScript file, never for Vue, Astro or Svelte
// files alone.
const STARTED = 'standards: tsgolint started'
const LOG_LEVEL = 'debug'
const LOG_LINE = /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}\.\d+ (.*)$/
const ASSIGNED = /^Done assigning files to programs\. Total programs: \d+\. Unmatched files: (\d+)$/
const UNMATCHED = '  Unmatched file: '
const ERROR = 'ERROR'
const UNMATCHED_SHOWN = 20
const LAUNCHER_MODE = 0o755

export interface TsgolintLog {
  /** The executable Oxlint runs as tsgolint. */
  readonly launcher: string
  /** Empties the log before an Oxlint run. */
  reset(): void
  read(): string
  dispose(): void
}

/** Writes a launcher that runs `executable` with its debug log captured in a private file. */
export function createTsgolintLog(executable: string): TsgolintLog {
  let dir: string
  try {
    dir = mkdtempSync(join(tmpdir(), 'standards-tsgolint-'))
  } catch (error) {
    throw new GateError(`cannot create the tsgolint launcher directory: ${String(error)}`)
  }
  const log = join(dir, 'tsgolint.log')
  const windows = process.platform === 'win32'
  const launcher = join(dir, windows ? 'tsgolint.cmd' : 'tsgolint')
  const dispose = () => rmSync(dir, { recursive: true, force: true })
  try {
    writeFileSync(log, '')
    writeFileSync(launcher, windows ? cmdLauncher(executable, log) : shLauncher(executable, log))
    chmodSync(launcher, LAUNCHER_MODE)
  } catch (error) {
    dispose()
    throw new GateError(`cannot write the tsgolint launcher: ${String(error)}`)
  }
  return {
    launcher,
    reset: () => writeFileSync(log, ''),
    read: () => readFileSync(log, 'utf8'),
    dispose,
  }
}

function shLauncher(executable: string, log: string): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  return [
    '#!/bin/sh',
    `echo '${STARTED}' >>${quote(log)}`,
    `OXC_LOG=${LOG_LEVEL} exec ${quote(executable)} "$@" 2>>${quote(log)}`,
    '',
  ].join('\n')
}

function cmdLauncher(executable: string, log: string): string {
  // cmd expands %name% even inside quotes, so a literal percent sign is doubled.
  const quote = (value: string) => `"${value.replaceAll('%', '%%')}"`
  return [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    `echo ${STARTED}>>${quote(log)}`,
    `set OXC_LOG=${LOG_LEVEL}`,
    `${quote(executable)} %* 2>>${quote(log)}`,
    'exit /b %ERRORLEVEL%',
    '',
  ].join('\r\n')
}

function logLines(log: string): string[] {
  return log.split(/\r?\n/)
}

/** tsgolint's own errors and any unformatted output such as a panic, for failure messages. */
export function tsgolintErrors(log: string): string {
  const lines = logLines(log).filter((line) => {
    if (line.trim() === '' || line === STARTED) return false
    const record = LOG_LINE.exec(line)?.[1]
    return record === undefined || record.startsWith(ERROR)
  })
  return lines.length === 0 ? '' : `\ntsgolint:\n${lines.join('\n')}`
}

/**
 * Fails unless tsgolint placed every linted file in a tsconfig.json project. A run where Oxlint
 * never started tsgolint passes, since no type-aware rule ran.
 */
export function checkTsgolintProjects(log: string, cwd: string): void {
  const lines = logLines(log)
  if (!lines.includes(STARTED)) return
  const records = lines.flatMap((line) => {
    const record = LOG_LINE.exec(line)?.[1]
    return record === undefined ? [] : [record]
  })
  const summaries = records.flatMap((record) => ASSIGNED.exec(record)?.[1] ?? [])
  const summary = summaries.length === 1 ? summaries[0] : undefined
  if (summary === undefined)
    throw new GateError(
      `tsgolint reported which tsconfig.json project each linted file belongs to ${summaries.length} time(s) instead of once, so the gate cannot confirm the type-aware rules saw real types.${tsgolintErrors(log)}`,
    )
  const expected = Number(summary)
  const unmatched = records
    .filter((record) => record.startsWith(UNMATCHED))
    .map((record) => relative(cwd, record.slice(UNMATCHED.length)))
  if (unmatched.length !== expected)
    throw new GateError(
      `tsgolint counted ${expected} file(s) outside every tsconfig.json project but listed ${unmatched.length}.${tsgolintErrors(log)}`,
    )
  if (expected === 0) return
  unmatched.sort()
  const hidden = expected - UNMATCHED_SHOWN
  const more = hidden > 0 ? [`... and ${hidden} more`] : []
  throw new GateError(
    [
      `${expected} linted file(s) belong to no tsconfig.json project. The type-aware rules would check them with default compiler options, where unresolved imports become any:`,
    ]
      .concat(
        unmatched.slice(0, UNMATCHED_SHOWN).map((file) => `  ${file}`),
        more,
      )
      .concat(
        'Include each file in the tsconfig.json nearest to it, in a project that tsconfig.json references, or in a solution tsconfig.json above it. Otherwise list it in the top-level "exclude" of standards.json.',
      )
      .join('\n'),
  )
}
