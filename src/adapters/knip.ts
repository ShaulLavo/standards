import type { ToolAdapter } from '../adapter.ts'
import { optionNames } from '../args.ts'
import { agreeingExit, GateError, isCount, type Scan } from '../gate.ts'
import { isRecord } from '../files.ts'
import { EVIDENCE_PREFIX } from '../knip-reporter.ts'
import { jsonText, withScratchFile } from '../config/generated.ts'
import { fromRoot, loadStandards, SECTION, section, type Standards } from '../config/standards.ts'
import { binPath, ownDependency, runTool, siblingModule, type ToolRun } from '../package.ts'

const WORKSPACE_FLAGS = new Set(['-W', '--workspace'])

export const knip: ToolAdapter = {
  name: 'knip',
  rejected: [
    { flags: ['-c', '--config'], reason: 'the adapter generates the config from standards.json' },
    { flags: ['-D', '--directory'], reason: 'knip always runs from the standards.json directory' },
    {
      flags: [
        '--no-config-hints',
        '--no-tag-hints',
        '--treat-config-hints-as-errors',
        '--treat-tag-hints-as-errors',
      ],
      reason: 'hints are always errors',
    },
    {
      flags: ['-p', '--production', '-s', '--strict'],
      reason:
        'production and strict modes skip devDependencies and test files, which hides their issues',
    },
    { flags: ['--no-exit-code', '--max-issues'], reason: 'any issue fails the run' },
    { flags: ['--max-show-issues'], reason: 'issues are never hidden' },
    {
      flags: [
        '--include',
        '--exclude',
        '--dependencies',
        '--exports',
        '--files',
        '--cycles',
        '--tags',
      ],
      reason:
        'narrowing issue types belongs in the standards.json "knip" section, where it is reviewed',
    },
    {
      flags: ['--reporter', '--reporter-options', '--preprocessor', '--preprocessor-options'],
      reason: 'the adapter owns the reporters it reads evidence from',
    },
    {
      flags: ['-w', '--watch', '-h', '--help', '-V', '--version'],
      reason: 'it does not run a single check',
    },
  ],
  preflight(cwd) {
    knipConfig(loadStandards(cwd))
    return 'config from the standards.json "knip" section'
  },
  async scan(cwd, args) {
    const tool = ownDependency('knip')
    const standards = loadStandards(cwd)
    return withScratchFile('knip.json', knipConfig(standards), async (config) => {
      const enforced = [
        '-c',
        config,
        '--no-progress',
        '--treat-config-hints-as-errors',
        '--treat-tag-hints-as-errors',
        '--reporter',
        'symbols',
        '--reporter',
        siblingModule('knip-reporter'),
      ].concat(workspaceFilter(standards, cwd, args))
      const run = await runTool(
        'knip',
        binPath(tool, 'knip'),
        enforced.concat(args),
        standards.root,
      )
      return parseReport(run, `knip ${tool.version}`)
    })
  },
}

/** Knip's own config, verbatim from the `knip` section. */
const OWNED_KEYS: Readonly<Record<string, string>> = {
  $schema: 'standards.json names its schema once, at the top level',
}

function knipConfig(standards: Standards): string {
  return jsonText(section(standards, SECTION.knip, OWNED_KEYS))
}

/** Run from a workspace below the root, knip checks only that workspace unless one is named. */
function workspaceFilter(standards: Standards, cwd: string, args: readonly string[]): string[] {
  const named = args.some((arg) =>
    optionNames(arg, 'getopt').some((name) => WORKSPACE_FLAGS.has(name)),
  )
  const dir = fromRoot(standards, cwd)
  return named || dir === '.' ? [] : ['--workspace', dir]
}

interface Evidence {
  readonly processed: number
  readonly issues: number
  readonly hints: number
  readonly configErrors: boolean
}

function parseReport(run: ToolRun, tool: string): Scan {
  const lines = run.stdout.split('\n')
  const evidenceLine = lines.find((line) => line.startsWith(EVIDENCE_PREFIX))
  const report = lines
    .filter((line) => !line.startsWith(EVIDENCE_PREFIX))
    .join('\n')
    .trim()
  const output = [report, run.stderr.trim()].filter((text) => text !== '').join('\n')
  if (run.exitCode !== 0 && run.exitCode !== 1)
    throw new GateError(`knip failed with exit code ${run.exitCode}:\n${output}`)
  if (!evidenceLine) throw new GateError(`knip output ended before its evidence line:\n${output}`)
  const evidence = parseEvidence(evidenceLine.slice(EVIDENCE_PREFIX.length))
  if (evidence.configErrors)
    throw new GateError(`knip could not load its configuration:\n${output}`)
  const findings = evidence.issues + evidence.hints
  agreeingExit('knip', run.exitCode, findings)
  return {
    tool,
    inputs: evidence.processed,
    unit: 'files',
    findings,
    report: findings > 0 ? output : '',
  }
}

function parseEvidence(text: string): Evidence {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new GateError('knip printed a truncated evidence line.')
  }
  if (!isRecord(value)) throw new GateError('knip printed a malformed evidence line.')
  const { processed, issues, hints, configErrors } = value
  if (
    !isCount(processed) ||
    !isCount(issues) ||
    !isCount(hints) ||
    typeof configErrors !== 'boolean'
  ) {
    throw new GateError('knip printed a malformed evidence line.')
  }
  return { processed, issues, hints, configErrors }
}
