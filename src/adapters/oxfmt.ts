import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import ignore from 'ignore'
import type { ToolAdapter } from '../adapter.ts'
import { agreeingExit, GateError, type Scan } from '../gate.ts'
import { listFiles, readRecord } from '../files.ts'
import { binPath, ownDependency, presetPath, runTool, type ToolRun } from '../package.ts'
import { dependencyNames } from '../workspace.ts'

/** The consumer's ignore list, in .gitignore syntax. It is the only formatter setting a consumer owns. */
const OXFMT_IGNORE = '.oxfmtignore'

const PRETTIER_FILE = /^(?:\.prettierrc(?:\..+)?|prettier\.config\.[^/]+|\.prettierignore)$/
const PRETTIER_PACKAGE =
  /^(?:prettier|eslint-plugin-prettier|prettier-plugin-.+|@[^/]+\/prettier-plugin-.*|@prettier\/.+)$/
const LOCAL_OXFMT_CONFIG = /^(?:\.oxfmtrc\.jsonc?|oxfmt\.config\.[^/]+)$/

export const oxfmt: ToolAdapter = {
  name: 'oxfmt',
  rejected: [
    { flags: ['-c', '--config'], reason: 'the adapter always uses the shared config' },
    {
      flags: ['--ignore-path'],
      reason: `the adapter passes .gitignore and ${OXFMT_IGNORE}; list ignores there`,
    },
    { flags: ['--no-error-on-unmatched-pattern'], reason: 'a scan with no files must fail' },
    { flags: ['--list-different'], reason: 'it prints no file count; use --check' },
    {
      flags: [
        '--init',
        '--migrate',
        '--lsp',
        '--stdin-filepath',
        '-h',
        '--help',
        '-V',
        '--version',
      ],
      reason: 'it does not format the project',
    },
  ],
  preflight(cwd) {
    const files = ownedFiles(cwd)
    rejectPrettier(cwd, files)
    rejectLocalConfig(files)
    return `no Prettier; formatting uses the shared config${existsSync(join(cwd, OXFMT_IGNORE)) ? ` and ${OXFMT_IGNORE}` : ''}`
  },
  async scan(cwd, args) {
    const tool = ownDependency('oxfmt')
    const ignores = ['.gitignore', OXFMT_IGNORE]
      .filter((file) => existsSync(join(cwd, file)))
      .flatMap((file) => ['--ignore-path', file])
    const enforced = ['-c', presetPath('oxfmt', 'base.json'), '--disable-nested-config'].concat(
      ignores,
    )
    const run = await runTool('oxfmt', binPath(tool, 'oxfmt'), enforced.concat(args), cwd)
    return parseReport(run, `oxfmt ${tool.version}`)
  },
}

/** Files Git doesn't ignore, minus the vendored and fixture paths the consumer lists in .oxfmtignore. */
function ownedFiles(cwd: string): string[] {
  const path = join(cwd, OXFMT_IGNORE)
  const listed = existsSync(path) ? ignore().add(readFileSync(path, 'utf8')) : ignore()
  return listFiles(cwd).filter((file) => !listed.ignores(file))
}

function rejectPrettier(cwd: string, files: readonly string[]): void {
  const config = files.find((file) => PRETTIER_FILE.test(basename(file)))
  if (config)
    throw new GateError(`${config} is a Prettier file. Oxfmt is the only formatter; delete it.`)
  for (const file of files.filter((entry) => basename(entry) === 'package.json')) {
    const manifest = readRecord(join(cwd, file))
    if ('prettier' in manifest)
      throw new GateError(`${file} has a "prettier" key. Oxfmt is the only formatter; remove it.`)
    const dependency = dependencyNames(manifest).find((name) => PRETTIER_PACKAGE.test(name))
    if (dependency)
      throw new GateError(
        `${file} depends on ${dependency}. Oxfmt is the only formatter; remove it.`,
      )
  }
}

function rejectLocalConfig(files: readonly string[]): void {
  const config = files.find((file) => LOCAL_OXFMT_CONFIG.test(basename(file)))
  if (!config) return
  throw new GateError(
    `${config} would be ignored: standards oxfmt always uses the shared config. Delete it and list ignored paths in ${OXFMT_IGNORE}.`,
  )
}

// The whole summary line, so output cut part-way through it is not read as a count.
const FINISHED = /^Finished in \S+ on (\d+) files? using \d+ threads?\.$/m
const UNFORMATTED = /^Format issues found in above (\d+) files?\. Run without `--check` to fix\.$/m
const NO_TARGETS = 'Expected at least one target file'

function parseReport(run: ToolRun, tool: string): Scan {
  const output = (run.stdout + run.stderr).trim()
  if (run.exitCode === 2 && output.includes(NO_TARGETS))
    return { tool, inputs: 0, unit: 'files', findings: 0, report: '' }
  if (run.exitCode !== 0 && run.exitCode !== 1)
    throw new GateError(`oxfmt failed with exit code ${run.exitCode}:\n${output}`)
  const finished = FINISHED.exec(run.stdout)
  if (!finished)
    throw new GateError(
      `oxfmt output ended without its "Finished ... on N files" summary:\n${output}`,
    )
  const unformatted = UNFORMATTED.exec(run.stdout)
  const inputs = Number(finished[1])
  const findings = unformatted ? Number(unformatted[1]) : 0
  if (findings > inputs)
    throw new GateError(`oxfmt counted ${findings} unformatted files out of ${inputs}:\n${output}`)
  agreeingExit('oxfmt', run.exitCode, findings)
  return { tool, inputs, unit: 'files', findings, report: findings > 0 ? output : '' }
}
