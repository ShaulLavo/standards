import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ToolAdapter } from '../adapter.ts'
import { GateError, isCount, type Scan } from '../gate.ts'
import { isRecord } from '../files.ts'
import { EVIDENCE_PREFIX } from '../knip-reporter.ts'
import { binPath, ownDependency, runTool, siblingModule, type ToolRun } from '../package.ts'

const CONFIG_FILES = ['knip.json', 'knip.jsonc']

export const knip: ToolAdapter = {
  name: 'knip',
  rejected: [
    { flags: ['-c', '--config'], reason: 'the adapter always loads ./knip.json' },
    { flags: ['-D', '--directory'], reason: 'run the command from the project directory instead' },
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
      reason: 'narrowing issue types belongs in knip.json, where it is reviewed',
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
    return `${relativeConfig(cwd)} found`
  },
  async scan(cwd, args) {
    const tool = ownDependency('knip')
    const enforced = [
      '-c',
      join(cwd, relativeConfig(cwd)),
      '--no-progress',
      '--treat-config-hints-as-errors',
      '--treat-tag-hints-as-errors',
      '--reporter',
      'symbols',
      '--reporter',
      siblingModule('knip-reporter'),
    ]
    const run = await runTool('knip', binPath(tool, 'knip'), enforced.concat(args), cwd)
    return parseReport(run, `knip ${tool.version}`)
  },
}

function relativeConfig(cwd: string): string {
  const found = CONFIG_FILES.find((file) => existsSync(join(cwd, file)))
  if (!found)
    throw new GateError(
      `missing knip.json in ${cwd}. Knip has no shared config; the project lists its entries there.`,
    )
  return found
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
  if ((run.exitCode === 1) !== findings > 0) {
    throw new GateError(
      `knip exited ${run.exitCode} but counted ${findings} issues and hints; its report is inconsistent.`,
    )
  }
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
