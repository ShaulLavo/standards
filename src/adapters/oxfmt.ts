import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { ToolAdapter } from '../adapter.ts'
import { agreeingExit, GateError, type Scan } from '../gate.ts'
import { listFiles, readRecord } from '../files.ts'
import { jsonText, writeRootGenerated } from '../config/generated.ts'
import {
  anchoredExcludes,
  excludedFor,
  loadStandards,
  SECTION,
  section,
  type Standards,
} from '../config/standards.ts'
import { excludeMatcher } from '../config/exclude.ts'
import { checkKeys } from '../config/tool-schema.ts'
import { binPath, ownDependency, presetPath, runTool, type ToolRun } from '../package.ts'
import { dependencyNames } from '../workspace.ts'

/** Generated at the standards.json root, where oxfmt anchors globs and editors look for it. */
const OXFMT_CONFIG = '.oxfmtrc.json'

const PRETTIER_FILE = /^(?:\.prettierrc(?:\..+)?|prettier\.config\.[^/]+|\.prettierignore)$/
const PRETTIER_PACKAGE =
  /^(?:prettier|eslint-plugin-prettier|prettier-plugin-.+|@[^/]+\/prettier-plugin-.*|@prettier\/.+)$/

const OWNED_KEYS: Readonly<Record<string, string>> = {
  $schema: 'the generated file sets it',
  ignorePatterns: 'list ignored paths in the top-level "exclude"',
}

export const oxfmt: ToolAdapter = {
  name: 'oxfmt',
  rejected: [
    {
      flags: ['-c', '--config'],
      reason: `the adapter generates ${OXFMT_CONFIG} from standards.json`,
    },
    {
      flags: ['--ignore-path'],
      reason: 'the adapter passes .gitignore; list other ignores in the standards.json "exclude"',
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
    const standards = loadStandards(cwd)
    const overrides = writeOxfmtConfig(standards).overrides
    rejectPrettier(standards.root, ownedFiles(standards))
    const style = overrides.length > 0 ? ` with ${overrides.join(', ')} overridden` : ''
    return `no Prettier; ${OXFMT_CONFIG} generated from standards.json over the shared style${style}`
  },
  async scan(cwd, args) {
    const tool = ownDependency('oxfmt')
    const standards = loadStandards(cwd)
    const { path } = writeOxfmtConfig(standards)
    // Explicit, so oxfmt never falls back to a .prettierignore.
    const ignores = Array.from(new Set([standards.root, cwd]), (dir) => join(dir, '.gitignore'))
      .filter((file) => existsSync(file))
      .flatMap((file) => ['--ignore-path', file])
    const enforced = ['-c', path, '--disable-nested-config'].concat(ignores)
    const run = await runTool('oxfmt', binPath(tool, 'oxfmt'), enforced.concat(args), cwd)
    return parseReport(run, `oxfmt ${tool.version}`)
  },
}

/** Writes the root `.oxfmtrc.json`: the shared style, the `oxfmt` section's explicit overrides, and the exclude list. */
export function writeOxfmtConfig(standards: Standards): { path: string; overrides: string[] } {
  const data = section(standards, SECTION.oxfmt, OWNED_KEYS)
  checkKeys(standards, SECTION.oxfmt, data)
  const shared = readRecord(presetPath('oxfmt', 'base.json'))
  delete shared.$schema
  const config = Object.assign(shared, data, {
    ignorePatterns: anchoredExcludes(standards, SECTION.oxfmt),
  })
  const path = writeRootGenerated(standards, OXFMT_CONFIG, jsonText(config))
  return { path, overrides: Object.keys(data) }
}

/** Files Git doesn't ignore under the root, minus the excluded ones. */
function ownedFiles(standards: Standards): string[] {
  const excluded = excludeMatcher(excludedFor(standards, SECTION.oxfmt))
  return listFiles(standards.root).filter((file) => !excluded(file))
}

function rejectPrettier(root: string, files: readonly string[]): void {
  const config = files.find((file) => PRETTIER_FILE.test(basename(file)))
  if (config)
    throw new GateError(`${config} is a Prettier file. Oxfmt is the only formatter; delete it.`)
  for (const file of files.filter((entry) => basename(entry) === 'package.json')) {
    const manifest = readRecord(join(root, file))
    if ('prettier' in manifest)
      throw new GateError(`${file} has a "prettier" key. Oxfmt is the only formatter; remove it.`)
    const dependency = dependencyNames(manifest).find((name) => PRETTIER_PACKAGE.test(name))
    if (dependency)
      throw new GateError(
        `${file} depends on ${dependency}. Oxfmt is the only formatter; remove it.`,
      )
  }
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
