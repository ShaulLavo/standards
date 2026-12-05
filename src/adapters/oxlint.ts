import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ToolAdapter } from '../adapter.ts'
import { agreeingExit, GateError, isCount, type Scan } from '../gate.ts'
import { isRecord } from '../files.ts'
import {
  OXLINT_CONFIG,
  oxlintChain,
  reaches,
  requireBase,
  type LoadedConfig,
} from '../oxlint-config.ts'
import { binPath, ownDependency, runTool, type ToolRun } from '../package.ts'
import { dependsOn, workspacePackages } from '../workspace.ts'

// Enforcement the shared base sets in `options`; a consumer config may not override it.
const ENFORCED_OPTIONS = [
  'denyWarnings',
  'maxWarnings',
  'reportUnusedDisableDirectives',
  'respectEslintDisableDirectives',
]

export const oxlint: ToolAdapter = {
  name: 'oxlint',
  rejected: [
    { flags: ['-c', '--config'], reason: `the adapter always loads ./${OXLINT_CONFIG}` },
    {
      flags: ['-A', '--allow'],
      reason: 'turn rules off in the config, with a reason, not on the command line',
    },
    { flags: ['--quiet', '--silent'], reason: 'diagnostics are never hidden' },
    { flags: ['--max-warnings'], reason: 'warnings are always denied' },
    {
      flags: ['--report-unused-disable-directives', '--report-unused-disable-directives-severity'],
      reason: 'stale disable directives are always errors',
    },
    {
      flags: ['--disable-unicorn-plugin', '--disable-oxc-plugin', '--disable-typescript-plugin'],
      reason: 'plugins come from the shared config',
    },
    { flags: ['--no-error-on-unmatched-pattern'], reason: 'a scan with no files must fail' },
    {
      flags: ['-f', '--format'],
      reason: 'the adapter reads the JSON report to count scanned files',
    },
    {
      flags: [
        '--print-config',
        '--rules',
        '--init',
        '--lsp',
        '--debug',
        '-h',
        '--help',
        '-V',
        '--version',
      ],
      reason: 'it does not run a lint',
    },
  ],
  preflight(cwd) {
    const chain = oxlintChain(cwd)
    requireBase(chain, cwd)
    rejectEnforcedOptions(chain)
    requireReactPreset(cwd, chain)
    return `${OXLINT_CONFIG} extends the shared ${reaches(chain, 'react') ? 'React' : 'base'} preset`
  },
  async scan(cwd, args) {
    const tool = ownDependency('oxlint')
    const config = join(cwd, OXLINT_CONFIG)
    const enforced = [
      '-c',
      config,
      '--format=json',
      '--deny-warnings',
      '--report-unused-disable-directives-severity=error',
    ]
    const run = await runTool('oxlint', binPath(tool, 'oxlint'), enforced.concat(args), cwd)
    return parseReport(run, `oxlint ${tool.version}`)
  },
}

function rejectEnforcedOptions(chain: readonly LoadedConfig[]): void {
  for (const config of chain.filter((entry) => entry.local)) {
    const options = config.data.options
    const key = isRecord(options) ? ENFORCED_OPTIONS.find((name) => name in options) : undefined
    if (key)
      throw new GateError(
        `${config.path} sets options.${key}, which the shared base enforces. Remove it.`,
      )
  }
}

/**
 * The config used from `cwd` lints every workspace package, because an explicit config turns off nested ones.
 * A package's own config is used when lint runs from that package, so both must reach the React preset.
 */
function requireReactPreset(cwd: string, chain: readonly LoadedConfig[]): void {
  const reactPackages = workspacePackages(cwd).filter((pkg) => dependsOn(pkg.manifest, 'react'))
  const first = reactPackages[0]
  if (first && !reaches(chain, 'react')) {
    throw new GateError(
      `${describe(first.dir, first.name)} depends on react, but ${OXLINT_CONFIG} does not extend ./node_modules/@shaulavo/standards/config/oxlint/react.json.`,
    )
  }
  for (const pkg of reactPackages.filter(
    (entry) => entry.dir !== '.' && existsSync(join(cwd, entry.dir, OXLINT_CONFIG)),
  )) {
    if (!reaches(oxlintChain(join(cwd, pkg.dir)), 'react')) {
      throw new GateError(
        `${describe(pkg.dir, pkg.name)} depends on react, but ${pkg.dir}/${OXLINT_CONFIG} does not reach the shared react.json.`,
      )
    }
  }
}

function describe(dir: string, name: string): string {
  return dir === '.' ? `package ${name}` : `workspace package ${name} (${dir})`
}

interface OxlintDiagnostic {
  readonly message: string
  readonly code?: string
  readonly severity: string
  readonly help?: string
  readonly filename: string
  readonly labels?: readonly { readonly span: { readonly line: number; readonly column: number } }[]
}

function parseReport(run: ToolRun, tool: string): Scan {
  if (run.exitCode !== 0 && run.exitCode !== 1) {
    throw new GateError(
      `oxlint failed with exit code ${run.exitCode}:\n${(run.stderr + run.stdout).trim()}`,
    )
  }
  const report = parseJson(run)
  const diagnostics = report.diagnostics
  const files = report.number_of_files
  if (!Array.isArray(diagnostics) || !isCount(files)) {
    throw new GateError(
      'oxlint printed a JSON report without a "diagnostics" list and a "number_of_files" count.',
    )
  }
  if (!diagnostics.every(isDiagnostic))
    throw new GateError(
      'oxlint printed a malformed diagnostic: it needs a message, severity and file name, and well-formed code, help and labels.',
    )
  const shown = diagnostics.map(render)
  // Warnings are denied, so the exit code must agree with the diagnostics list. A scan of zero files fails in verdict.
  if (files > 0) agreeingExit('oxlint', run.exitCode, shown.length)
  return { tool, inputs: files, unit: 'files', findings: shown.length, report: shown.join('\n') }
}

function parseJson(run: ToolRun): Record<string, unknown> {
  // With no files to lint, oxlint prints a notice line before the report.
  const start = run.stdout.search(/^\{/m)
  if (start === -1) {
    throw new GateError(`oxlint failed without a report:\n${(run.stderr + run.stdout).trim()}`)
  }
  try {
    const value: unknown = JSON.parse(run.stdout.slice(start))
    if (isRecord(value)) return value
  } catch {
    // Reported below with the same message as a non-object value.
  }
  throw new GateError('oxlint printed a truncated or malformed JSON report.')
}

/** Checks every field `render` prints, so a malformed diagnostic fails instead of printing as a finding. */
function isDiagnostic(value: unknown): value is OxlintDiagnostic {
  if (!isRecord(value)) return false
  const required = ['message', 'severity', 'filename'].every(
    (key) => typeof value[key] === 'string',
  )
  const optional = ['code', 'help'].every(
    (key) => value[key] === undefined || typeof value[key] === 'string',
  )
  return required && optional && (value.labels === undefined || isLabelList(value.labels))
}

function isLabelList(labels: unknown): boolean {
  if (!Array.isArray(labels)) return false
  return labels.every((label) => isRecord(label) && isRecord(label.span) && isPosition(label.span))
}

function isPosition(span: Record<string, unknown>): boolean {
  return isCount(span.line) && span.line > 0 && isCount(span.column) && span.column > 0
}

function render(diagnostic: OxlintDiagnostic): string {
  const span = diagnostic.labels?.[0]?.span
  const at = span ? `${diagnostic.filename}:${span.line}:${span.column}` : diagnostic.filename
  const code = diagnostic.code ? ` ${diagnostic.code}` : ''
  const help = diagnostic.help ? `\n  help: ${diagnostic.help}` : ''
  return `${at}: ${diagnostic.severity}${code}: ${diagnostic.message}${help}`
}
