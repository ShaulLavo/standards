import { existsSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, sep } from 'node:path'
import type { ToolAdapter } from '../adapter.ts'
import { optionNames } from '../args.ts'
import { isRecord } from '../files.ts'
import { agreeingExit, GateError, type Scan } from '../gate.ts'
import { binPath, findInstalled, runTool, type InstalledPackage, type ToolRun } from '../package.ts'
import { dependsOn, tsconfigPaths, workspacePackages } from '../workspace.ts'

const NATIVE_PREVIEW = '@typescript/native-preview'
const PROJECT_FLAGS = ['p', 'project']

export const tsc: ToolAdapter = {
  name: 'tsc',
  // tsc reads `-noCheck`, `--nocheck` and `--NOCHECK` as one option.
  syntax: 'tsc',
  rejected: [
    {
      flags: ['-b', '--build'],
      reason: 'the adapter checks one project; run it once per tsconfig with -p',
    },
    { flags: ['-w', '--watch'], reason: 'it never finishes' },
    { flags: ['--noCheck'], reason: 'it turns type checking off' },
    { flags: ['--pretty'], reason: 'the adapter parses plain output' },
    {
      flags: [
        '--listFilesOnly',
        '--showConfig',
        '--init',
        '--all',
        '-h',
        '--help',
        '-v',
        '--version',
      ],
      reason: 'it does not type-check',
    },
  ],
  preflight(cwd, args) {
    rejectNativePreview(cwd)
    const roots = compilerRoots(cwd, args)
    const versions = new Set(roots.map((root) => consumerTypeScript(root).version))
    return `typescript ${[...versions].join(', ')} (ts-go)`
  },
  async scan(cwd, args) {
    const { config, rest } = selectProject(cwd, args)
    const typescript = consumerTypeScript(dirname(config))
    const bin = binPath(typescript, 'tsc')
    await rejectResolvedNoCheck(bin, ['-p', config].concat(rest), cwd)
    const enforced = ['-p', config, '--pretty', 'false', '--listFiles', '--diagnostics', '--noEmit']
    const run = await runTool('tsc', bin, enforced.concat(rest), cwd)
    return parseReport(run, `tsc ${typescript.version}`)
  },
}

function compilerRoots(cwd: string, args: readonly string[] | undefined): string[] {
  if (args !== undefined) return [dirname(selectProject(cwd, args).config)]
  const projects = tsconfigPaths(cwd)
  return projects.length ? projects.map((file) => dirname(join(cwd, file))) : [cwd]
}

function selectProject(cwd: string, args: readonly string[]) {
  const { project, rest } = splitProject(args)
  rejectLooseArgs(rest)
  return { config: projectConfig(cwd, project ?? defaultProject(cwd)), rest }
}

function rejectNativePreview(cwd: string): void {
  const preview = workspacePackages(cwd).find((pkg) => dependsOn(pkg.manifest, NATIVE_PREVIEW))
  if (preview) {
    throw new GateError(
      `${preview.name} depends on ${NATIVE_PREVIEW} (tsgo), which is superseded. Depend on typescript 7 or later instead.`,
    )
  }
}

/** Match an editor's project-local compiler, including an install hoisted to the root. */
function consumerTypeScript(projectDir: string): InstalledPackage {
  const typescript = findInstalled('typescript', projectDir)
  if (!typescript)
    throw new GateError(
      'typescript is not installed in this project. Add typescript 7 or later as a devDependency.',
    )
  const major = Number.parseInt(typescript.version, 10)
  if (!(major >= 7)) {
    throw new GateError(
      `TypeScript ${typescript.version} is the JavaScript compiler. standards tsc requires TypeScript 7 or later (ts-go).`,
    )
  }
  return typescript
}

function defaultProject(cwd: string): string {
  const configs = tsconfigPaths(cwd)
  if (configs.length > 1) {
    throw new GateError(
      `multiple workspace tsconfigs. Run standards tsc -p <path> for each of ${configs.join(', ')}.`,
    )
  }
  return configs[0] ?? 'tsconfig.json'
}

function splitProject(args: readonly string[]): { project?: string; rest: string[] } {
  const isProject = (arg: string): boolean =>
    optionNames(arg, 'tsc').some((name) => PROJECT_FLAGS.includes(name))
  const index = args.findIndex(isProject)
  if (index === -1) return { rest: args.slice() }
  const project = args[index + 1]
  if (project === undefined) throw new GateError(`${args[index]} needs a tsconfig path.`)
  const rest = args.slice(0, index).concat(args.slice(index + 2))
  const repeated = rest.find(isProject)
  if (repeated) throw new GateError(`rejected argument ${repeated}: pass one tsconfig per run.`)
  return { project, rest }
}

/**
 * `noCheck` in a tsconfig, or in one it extends, turns type checking off as surely as the flag does.
 * `--showConfig` resolves the same project and arguments the check runs with, response files included.
 */
async function rejectResolvedNoCheck(
  bin: string,
  args: readonly string[],
  cwd: string,
): Promise<void> {
  const run = await runTool('tsc', bin, args.concat('--showConfig'), cwd)
  const output = [run.stdout.trim(), run.stderr.trim()].filter((text) => text !== '').join('\n')
  if (run.exitCode !== 0)
    throw new GateError(`tsc --showConfig failed with exit code ${run.exitCode}:\n${output}`)
  const options = showConfigOptions(run.stdout)
  if (options === undefined)
    throw new GateError(`tsc --showConfig printed no compilerOptions:\n${output}`)
  if (options.noCheck !== undefined && options.noCheck !== false) {
    throw new GateError(
      'the resolved tsconfig sets noCheck, which turns type checking off. Remove it from the tsconfig chain.',
    )
  }
}

function showConfigOptions(text: string): Record<string, unknown> | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(value) || !isRecord(value.compilerOptions)) return undefined
  return value.compilerOptions
}

/**
 * File arguments make tsc ignore tsconfig.json, and an explicit `false` turns a compiler check off.
 * Both belong in the tsconfig, where they are reviewed.
 */
function rejectLooseArgs(args: readonly string[]): void {
  for (const [index, arg] of args.entries()) {
    if (arg.startsWith('-') && arg.includes('='))
      throw new GateError(
        `rejected argument ${arg}: tsc has no --option=value form. Pass the value as the next argument.`,
      )
    if (arg.startsWith('@'))
      throw new GateError(
        `rejected argument ${arg}: response files hide arguments from review. Set options in the tsconfig.`,
      )
    if (arg.toLowerCase() === 'false')
      throw new GateError(
        `rejected argument ${args[index - 1] ?? ''} false: set compiler options in the tsconfig.`,
      )
    const previous = args[index - 1]
    const isValue = previous !== undefined && previous.startsWith('-')
    if (!arg.startsWith('-') && !isValue) {
      throw new GateError(
        `rejected argument ${arg}: file arguments make tsc ignore the tsconfig. Use -p <tsconfig>.`,
      )
    }
  }
}

function projectConfig(cwd: string, project: string): string {
  const path = isAbsolute(project) ? project : join(cwd, project)
  const config =
    existsSync(path) && statSync(path).isDirectory() ? join(path, 'tsconfig.json') : path
  if (!existsSync(config))
    throw new GateError(
      `missing ${project}. standards tsc always type-checks an explicit tsconfig.`,
    )
  return config
}

const ERROR_LINE = /error TS\d+:/
const COUNT = /^\d+$/
const MEMORY = /^\d+K$/
const TIME = /^\d+(?:\.\d+)?s$/
// The `--diagnostics` summary tsc 7 prints, in order. Each field is required and must hold its kind of value.
const SUMMARY_FIELDS: readonly (readonly [string, RegExp])[] = [
  ['Files', COUNT],
  ['Lines', COUNT],
  ['Identifiers', COUNT],
  ['Symbols', COUNT],
  ['Types', COUNT],
  ['Instantiations', COUNT],
  ['Memory used', MEMORY],
  ['Memory allocs', COUNT],
  ['Config time', TIME],
  ['Parse time', TIME],
  ['Bind time', TIME],
  ['Check time', TIME],
  ['Emit time', TIME],
  ['Total time', TIME],
]
const SUMMARY_LINE = /^([A-Z][A-Za-z ]*):\s+(\S+)$/

function parseReport(run: ToolRun, tool: string): Scan {
  const lines = run.stdout.trimEnd().split('\n')
  const summaryStart = lines.findLastIndex((line) => line.startsWith('Files:'))
  const body = summaryStart === -1 ? lines : lines.slice(0, summaryStart)
  // `--listFiles` prints absolute paths; files under node_modules are libraries and default libs, not project inputs.
  const listed = body.filter((line) => isAbsolute(line) && existsSync(line))
  const inputs = listed.filter((line) => !line.split(sep).includes('node_modules')).length
  const report = body
    .filter((line) => !listed.includes(line))
    .join('\n')
    .trim()
  const output = [report, run.stderr.trim()].filter((text) => text !== '').join('\n')
  if (run.exitCode > 2) throw new GateError(`tsc failed with exit code ${run.exitCode}:\n${output}`)
  const summary = summaryStart === -1 ? undefined : parseSummary(lines.slice(summaryStart))
  if (!summary)
    throw new GateError(`tsc output ended without its full --diagnostics summary:\n${output}`)
  if (summary.files !== listed.length) {
    throw new GateError(
      `tsc listed ${listed.length} files but its summary counts ${summary.files}; its report is inconsistent:\n${output}`,
    )
  }
  const errors = body.filter((line) => ERROR_LINE.test(line)).length
  // tsc exits 1 when it found errors, or 2 when it found errors but still emitted.
  agreeingExit('tsc', run.exitCode, errors, [1, 2])
  return { tool, inputs, unit: 'files', findings: errors, report: errors > 0 ? output : '' }
}

/** The summary must be exactly the known fields, in order, each with a well-formed value. */
function parseSummary(lines: readonly string[]): { files: number } | undefined {
  if (lines.length !== SUMMARY_FIELDS.length) return undefined
  const valid = SUMMARY_FIELDS.every(([name, value], index) => {
    const match = SUMMARY_LINE.exec(lines[index] ?? '')
    return match?.[1] === name && value.test(match[2] ?? '')
  })
  if (!valid) return undefined
  return { files: Number(SUMMARY_LINE.exec(lines[0] ?? '')?.[2]) }
}
