import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Runs the setup action's toolchain selection step, as written in action.yml, against literal inputs.
const ACTION = resolve(import.meta.dir, '../../actions/setup/action.yml')
const scratch = mkdtempSync(join(tmpdir(), 'standards-setup-'))

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

interface Step {
  readonly name?: string
  readonly run?: string
}

function selectScript(): string {
  const action = Bun.YAML.parse(readFileSync(ACTION, 'utf8')) as { runs: { steps: Step[] } }
  const step = action.runs.steps.find((candidate) => candidate.name === 'Select toolchains')
  if (step?.run === undefined) throw new Error('action.yml has no "Select toolchains" run step')
  return step.run
}

function select(toolchains: string): { exitCode: number; output: string; selected: string } {
  const outputFile = join(scratch, 'github-output')
  writeFileSync(outputFile, '')
  // Files named after the toolchains make any glob expansion of the input visible.
  writeFileSync(join(scratch, 'bun'), '')
  writeFileSync(join(scratch, 'node'), '')
  writeFileSync(join(scratch, 'go'), '')
  writeFileSync(join(scratch, 'rust'), '')
  const result = Bun.spawnSync(['bash', '-c', selectScript()], {
    cwd: scratch,
    env: { PATH: process.env.PATH ?? '', TOOLCHAINS: toolchains, GITHUB_OUTPUT: outputFile },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    exitCode: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString(),
    selected: readFileSync(outputFile, 'utf8').trim().split('\n').join(' '),
  }
}

test.each([
  ['bun node', 'bun=true node=true go=false rust=false'],
  ['bun, node', 'bun=true node=true go=false rust=false'],
  ['node', 'bun=false node=true go=false rust=false'],
  ['go', 'bun=false node=false go=true rust=false'],
  ['rust', 'bun=false node=false go=false rust=true'],
  ['bun node go', 'bun=true node=true go=true rust=false'],
  ['bun node rust', 'bun=true node=true go=false rust=true'],
  ['bun\nnode', 'bun=true node=true go=false rust=false'],
  ['bun,,node,go,rust', 'bun=true node=true go=true rust=true'],
])('selects %j', (input, selected) => {
  expect(select(input)).toMatchObject({ exitCode: 0, selected })
})

test.each([
  ['*', "Unsupported toolchain '*'"],
  ['bun ?ode', "Unsupported toolchain '?ode'"],
  ['bun ruby', "Unsupported toolchain 'ruby'"],
  ['', 'selects no toolchain'],
  [' , ', 'selects no toolchain'],
])('rejects %j', (input, message) => {
  const result = select(input)
  expect(result.exitCode).toBe(1)
  expect(result.output).toContain(message)
  expect(result.selected).toBe('')
})
