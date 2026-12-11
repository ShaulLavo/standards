import { randomUUID } from 'node:crypto'
import { closeSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { ToolAdapter } from '../adapter.ts'
import { agreeingExit, GateError, isCount, type Scan } from '../gate.ts'
import { isRecord } from '../files.ts'
import { jsonText, writeRootGenerated } from '../config/generated.ts'
import { addReflectionRestriction, reflectionOptIn } from '../config/oxlint-opt-in.ts'
import {
  anchoredExcludes,
  loadStandards,
  SECTION,
  section,
  type Standards,
} from '../config/standards.ts'
import { checkKeys } from '../config/tool-schema.ts'
import { binPath, ownDependency, presetPath, runTool, type ToolRun } from '../package.ts'
import { dependsOn, workspacePackages } from '../workspace.ts'

/** Generated at the standards.json root, where oxlint anchors globs and editors look for it. */
const OXLINT_CONFIG = '.oxlintrc.json'
const FIX_FLAGS = new Set(['--fix', '--fix-suggestions', '--fix-dangerously'])
// The pinned fixer can insert a newline after return and change the returned value.
// https://github.com/oxc-project/tsgolint/blob/v7.0.2008/internal/rules/no_unnecessary_boolean_literal_compare/no_unnecessary_boolean_literal_compare.go#L202
const CHECK_ONLY_RULE = 'typescript/no-unnecessary-boolean-literal-compare'
// The pinned backend reports this prerequisite with the rule's ordinary diagnostic code.
const STRICT_NULL_CHECKS_REQUIRED =
  'This rule requires the `strictNullChecks` compiler option to be turned on to function correctly.'
// tsgolint reports which tsconfig.json project each file joined only in its debug log. A file in no
// project is checked with default compiler options, where unresolved imports silently become any.
// https://github.com/oxc-project/tsgolint/blob/v7.0.2008/cmd/tsgolint/headless.go#L295-L310
const TSGOLINT_LOG_ENV = { OXC_LOG: 'debug' } as const
const TSGOLINT_LOG_LINE = /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}\.\d+ (.*)$/
const TSGOLINT_RECORD = {
  started: 'Starting tsgolint',
  assigned: 'Done assigning files to programs.',
  unmatched: '  Unmatched file: ',
} as const
// The same variable turns on Oxlint's own tracing, which the gate drops.
const OXLINT_TRACE_LINE = /^\d{4}-\d{2}-\d{2}T\S+Z\s+(?:TRACE|DEBUG|INFO)\s/
const UNMATCHED_SHOWN = 20
const TYPE_AWARE_OPTION = 'typeAware'
const TYPE_AWARE_REMEDY =
  'Use standards oxlint for type-aware rules. Direct Oxlint runs with the generated config only use non-type-aware rules'

// Enforcement the gate owns; standards.json may not override it.
const ENFORCED_OPTIONS = [
  'denyWarnings',
  'maxWarnings',
  'reportUnusedDisableDirectives',
  'respectEslintDisableDirectives',
  TYPE_AWARE_OPTION,
]

const OWNED_KEYS: Readonly<Record<string, string>> = {
  $schema: 'the generated file sets it',
  extends: 'the shared preset is chosen for you (React when a workspace package depends on react)',
  ignorePatterns: 'list ignored paths in the top-level "exclude"',
}

export const oxlint: ToolAdapter = {
  name: 'oxlint',
  rejected: [
    {
      flags: ['-c', '--config'],
      reason: `the adapter generates ${OXLINT_CONFIG} from standards.json. ${TYPE_AWARE_REMEDY}`,
    },
    {
      flags: ['--tsconfig'],
      reason:
        "the type-aware backend ignores --tsconfig. Use the project's tsconfig.json and extend shared settings from it",
    },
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
        '--type-check-only',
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
    const { preset } = writeOxlintConfig(loadStandards(cwd))
    return `${OXLINT_CONFIG} generated from standards.json over the shared ${preset === 'react' ? 'React' : 'base'} preset`
  },
  async scan(cwd, args) {
    const tool = ownDependency('oxlint')
    const generated = writeOxlintConfig(loadStandards(cwd))
    const bin = binPath(tool, 'oxlint')
    const env = { ...process.env, ...TSGOLINT_LOG_ENV, OXLINT_TSGOLINT_PATH: tsgolintPath() }
    const run = (flags: readonly string[], path = generated.path, unused = 'error') =>
      runTool(
        'oxlint',
        bin,
        [
          '-c',
          path,
          '--type-aware',
          '--format=json',
          '--deny-warnings',
          `--report-unused-disable-directives-severity=${unused}`,
        ].concat(flags),
        cwd,
        env,
        { keepStderrLine: keepOxlintStderr },
      )
    const toolName = `oxlint ${tool.version}`
    const checkArgs = withoutFixFlags(args)
    const report = (lint: ToolRun, options?: { readonly beforeFix: true }) =>
      parseReport(lint, toolName, cwd, options)
    if (checkArgs.length === args.length) return report(await run(args))
    const check = report(await run(checkArgs), { beforeFix: true })
    if (check.inputs === 0) return check
    await withFixConfig(generated, async (path) => {
      report(await run(fixPassArgs(args), path, 'off'))
    })
    return report(await run(checkArgs))
  },
}

function withoutFixFlags(args: readonly string[]): string[] {
  const separator = args.indexOf('--')
  return args.filter((arg, index) => (separator !== -1 && index > separator) || !FIX_FLAGS.has(arg))
}

function fixPassArgs(args: readonly string[]): string[] {
  const separator = args.indexOf('--')
  const allow = ['--allow', CHECK_ONLY_RULE]
  if (separator === -1) return args.concat(allow)
  return args.slice(0, separator).concat(allow, args.slice(separator))
}

async function withFixConfig(
  generated: GeneratedOxlintConfig,
  run: (path: string) => Promise<void>,
): Promise<void> {
  // Keep the project's relative globs and plugin paths anchored at the generated config's directory.
  const path = join(dirname(generated.path), `.standards-oxlint-fix-${randomUUID()}.json`)
  const overrides = Array.isArray(generated.config.overrides) ? generated.config.overrides : []
  // CLI filters only affect base rules. The last override also wins over consumer file overrides.
  const config = {
    ...generated.config,
    overrides: overrides.concat({ files: ['**/*'], rules: { [CHECK_ONLY_RULE]: 'off' } }),
  }
  let file: number | undefined
  try {
    try {
      file = openSync(path, 'wx')
      writeFileSync(file, jsonText(config))
    } catch (error) {
      throw new GateError(`cannot write the temporary Oxlint fix config: ${String(error)}`)
    }
    await run(path)
  } finally {
    if (file !== undefined) {
      closeSync(file)
      rmSync(path, { force: true })
    }
  }
}

function tsgolintPath(): string {
  const tool = ownDependency('oxlint-tsgolint')
  const platform = `${process.platform}-${process.arch}`
  const resolve = createRequire(join(tool.dir, 'package.json')).resolve
  const binary = process.platform === 'win32' ? 'tsgolint.exe' : 'tsgolint'
  // Use the same platform package as the npm launcher, but give Oxlint the native executable directly.
  try {
    return resolve(`@oxlint-tsgolint/${platform}/${binary}`)
  } catch {
    throw new GateError(
      `${tool.name} ${tool.version} is missing its native tsgolint executable for ${platform}. Reinstall dependencies with optional packages enabled.`,
    )
  }
}

/** The native `oxlint` config and the restriction selected by standards. */
export function oxlintSection(standards: Standards): {
  data: Record<string, unknown>
  reflection: boolean
} {
  const { optIn, ...data } = section(standards, SECTION.oxlint, OWNED_KEYS)
  checkKeys(standards, SECTION.oxlint, data)
  const options = data.options
  const key = isRecord(options) ? ENFORCED_OPTIONS.find((name) => name in options) : undefined
  if (key !== undefined) {
    const remedy = key === TYPE_AWARE_OPTION ? ` ${TYPE_AWARE_REMEDY}.` : ''
    throw new GateError(
      `${standards.path}: "oxlint.options.${key}" is not allowed: the gate enforces it.${remedy}`,
    )
  }
  return { data, reflection: reflectionOptIn(standards.path, optIn, data) }
}

interface GeneratedOxlintConfig {
  readonly path: string
  readonly preset: string
  readonly config: Record<string, unknown>
}

/**
 * Writes the root `.oxlintrc.json`: the shared preset, the `oxlint` section and the exclude list.
 * A workspace that depends on react gets the React preset, so every package is linted with it.
 */
export function writeOxlintConfig(standards: Standards): GeneratedOxlintConfig {
  const { data, reflection } = oxlintSection(standards)
  const react = workspacePackages(standards.root).some((pkg) => dependsOn(pkg.manifest, 'react'))
  const preset = react ? 'react' : 'base'
  const nativeConfig = reflection ? addReflectionRestriction(standards.path, data) : data
  const config = Object.assign(
    { extends: [presetPath('oxlint', `${preset}.json`)] },
    nativeConfig,
    { ignorePatterns: anchoredExcludes(standards, SECTION.oxlint) },
  )
  return { path: writeRootGenerated(standards, OXLINT_CONFIG, jsonText(config)), preset, config }
}

interface OxlintDiagnostic {
  readonly message: string
  readonly code?: string
  readonly severity: string
  readonly help?: string
  readonly filename: string
  readonly labels?: readonly { readonly span: { readonly line: number; readonly column: number } }[]
}

function parseReport(
  run: ToolRun,
  tool: string,
  cwd: string,
  options?: { readonly beforeFix: true },
): Scan {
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
  // Warnings are denied, so the exit code must agree with the diagnostics list. A scan of zero files fails in verdict.
  if (files > 0) agreeingExit('oxlint', run.exitCode, diagnostics.length)
  checkTypeScriptProjects(run.stderr, cwd)
  if (options?.beforeFix) checkFixPrerequisites(diagnostics)
  const shown = diagnostics.map(render)
  return { tool, inputs: files, unit: 'files', findings: shown.length, report: shown.join('\n') }
}

/** Keeps Oxlint's ordinary stderr and tsgolint's project assignment, and drops both debug logs. */
function keepOxlintStderr(line: string): boolean {
  const plain = stripVTControlCharacters(line)
  const record = TSGOLINT_LOG_LINE.exec(plain)?.[1]
  if (record === undefined) return !OXLINT_TRACE_LINE.test(plain)
  return Object.values(TSGOLINT_RECORD).some((prefix) => record.startsWith(prefix))
}

function checkTypeScriptProjects(stderr: string, cwd: string): void {
  const records = stderr.split('\n').flatMap((line) => {
    const record = TSGOLINT_LOG_LINE.exec(stripVTControlCharacters(line))?.[1]
    return record === undefined ? [] : [record]
  })
  if (!records.includes(TSGOLINT_RECORD.started)) return
  if (!records.some((record) => record.startsWith(TSGOLINT_RECORD.assigned)))
    throw new GateError(
      'tsgolint did not report which tsconfig.json project each file belongs to, so the gate cannot confirm the type-aware rules saw real types.',
    )
  const unmatched = records
    .filter((record) => record.startsWith(TSGOLINT_RECORD.unmatched))
    .map((record) => relative(cwd, record.slice(TSGOLINT_RECORD.unmatched.length)))
  if (unmatched.length === 0) return
  unmatched.sort()
  const hidden = unmatched.length - UNMATCHED_SHOWN
  const more = hidden > 0 ? [`... and ${hidden} more`] : []
  throw new GateError(
    [
      `${unmatched.length} linted file(s) belong to no tsconfig.json project. The type-aware rules would check them with default compiler options, where unresolved imports become any:`,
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

function checkFixPrerequisites(diagnostics: readonly OxlintDiagnostic[]): void {
  const prerequisite = diagnostics.find(({ message }) => message === STRICT_NULL_CHECKS_REQUIRED)
  if (!prerequisite) return
  throw new GateError(
    `cannot apply fixes: missing type-aware lint prerequisite.\n${render(prerequisite)}\nEnable strictNullChecks in the relevant tsconfig.json and retry with standards oxlint.`,
  )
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
