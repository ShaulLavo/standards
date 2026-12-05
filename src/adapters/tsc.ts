import { existsSync, statSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import type { ToolAdapter } from '../adapter.ts'
import { GateError, type Scan } from '../gate.ts'
import { binPath, findInstalled, runTool, type InstalledPackage, type ToolRun } from '../package.ts'
import { dependsOn, workspacePackages } from '../workspace.ts'

const NATIVE_PREVIEW = '@typescript/native-preview'
const PROJECT_FLAGS = ['-p', '--project']

export const tsc: ToolAdapter = {
  name: 'tsc',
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
  preflight(cwd) {
    const typescript = consumerTypeScript(cwd)
    return `typescript ${typescript.version} (ts-go)`
  },
  async scan(cwd, args) {
    const { project, rest } = splitProject(args)
    rejectLooseArgs(rest)
    const config = projectConfig(cwd, project)
    const typescript = consumerTypeScript(cwd)
    const enforced = ['-p', config, '--pretty', 'false', '--listFiles', '--diagnostics', '--noEmit']
    const run = await runTool('tsc', binPath(typescript, 'tsc'), enforced.concat(rest), cwd)
    return parseReport(run, `tsc ${typescript.version}`)
  },
}

/** TypeScript stays a consumer devDependency so editors find it; the gate only accepts ts-go (7 or later). */
function consumerTypeScript(cwd: string): InstalledPackage {
  const preview = workspacePackages(cwd).find((pkg) => dependsOn(pkg.manifest, NATIVE_PREVIEW))
  if (preview) {
    throw new GateError(
      `${preview.name} depends on ${NATIVE_PREVIEW} (tsgo), which is superseded. Depend on typescript 7 or later instead.`,
    )
  }
  const typescript = findInstalled('typescript', cwd)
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

function splitProject(args: readonly string[]): { project: string; rest: string[] } {
  const index = args.findIndex((arg) => PROJECT_FLAGS.includes(arg))
  if (index === -1) return { project: 'tsconfig.json', rest: args.slice() }
  const project = args[index + 1]
  if (project === undefined) throw new GateError(`${args[index]} needs a tsconfig path.`)
  return { project, rest: args.slice(0, index).concat(args.slice(index + 2)) }
}

/**
 * File arguments make tsc ignore tsconfig.json, and an explicit `false` turns a compiler check off.
 * Both belong in the tsconfig, where they are reviewed.
 */
function rejectLooseArgs(args: readonly string[]): void {
  args.forEach((arg, index) => {
    if (arg === 'false')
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
  })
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

const FILES_SUMMARY = /^Files:\s+(\d+)$/m
const ERROR_LINE = /error TS\d+:/

function parseReport(run: ToolRun, tool: string): Scan {
  const lines = run.stdout.split('\n')
  // `--listFiles` prints absolute paths; files under node_modules are libraries and default libs, not project inputs.
  const listed = lines.filter((line) => isAbsolute(line) && existsSync(line))
  const inputs = listed.filter((line) => !line.split(sep).includes('node_modules')).length
  const report = lines
    .filter((line) => !listed.includes(line) && !isStatistic(line))
    .join('\n')
    .trim()
  const output = [report, run.stderr.trim()].filter((text) => text !== '').join('\n')
  if (run.exitCode > 2) throw new GateError(`tsc failed with exit code ${run.exitCode}:\n${output}`)
  if (!FILES_SUMMARY.test(run.stdout))
    throw new GateError(`tsc output ended without its "Files:" summary:\n${output}`)
  const errors = lines.filter((line) => ERROR_LINE.test(line)).length
  if ((run.exitCode !== 0) !== errors > 0) {
    throw new GateError(
      `tsc exited ${run.exitCode} with ${errors} errors; its report is inconsistent:\n${output}`,
    )
  }
  return { tool, inputs, unit: 'files', findings: errors, report: errors > 0 ? output : '' }
}

function isStatistic(line: string): boolean {
  return /^[A-Z][A-Za-z ]+:\s+\S+$/.test(line)
}
