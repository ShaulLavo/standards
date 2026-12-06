import { afterAll, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseReport } from '../src/gates/actionlint.ts'
import { isolatedPath } from './harness/case.ts'

// `standards actionlint` against the real pinned release. The first run downloads the archive into a
// scratch cache and the later ones reuse it; the hermetic failure paths are fixture cases.
const CLI = resolve(import.meta.dir, '../dist/cli.js')
const DOWNLOAD_CAP_MS = 120_000
const scratch = mkdtempSync(join(tmpdir(), 'standards-actionlint-'))
const cache = join(scratch, 'cache')

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const CLEAN = `on: push
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - run: echo ok
`

function project(name: string, workflows: Record<string, string>): string {
  const dir = join(scratch, name)
  mkdirSync(join(dir, '.github/workflows'), { recursive: true })
  for (const [file, text] of Object.entries(workflows)) {
    writeFileSync(join(dir, '.github/workflows', file), text)
  }
  Bun.spawnSync(['git', 'init', '-q'], { cwd: dir })
  return dir
}

function actionlint(cwd: string): { exitCode: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync(['node', CLI, 'actionlint'], {
    cwd,
    env: { PATH: isolatedPath(), HOME: scratch, XDG_CACHE_HOME: cache },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }
}

test(
  'downloads and verifies the pinned archive, then passes a clean workflow',
  () => {
    const result = actionlint(project('clean', { 'ci.yml': CLEAN }))
    expect(result).toMatchObject({ exitCode: 0 })
    expect(result.stdout).toContain(
      'standards actionlint: actionlint 1.7.12 checked 1 workflow file, no findings.',
    )
    expect(existsSync(join(cache, 'standards'))).toBe(true)
  },
  DOWNLOAD_CAP_MS,
)

test(
  'a workflow problem fails with its location',
  () => {
    const broken = CLEAN.replace(
      'runs-on: ubuntu-24.04',
      'runs-on: ubuntu-24.04\n    timeout-minutes: soon',
    )
    const result = actionlint(project('broken', { 'ci.yml': broken }))
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain(
      '.github/workflows/ci.yml:7:22: expecting a single ${{...}} expression or float number literal',
    )
    expect(result.stderr).toContain('checked 1 workflow file and found 1 problem')
  },
  DOWNLOAD_CAP_MS,
)

test(
  'a repository without workflow files fails',
  () => {
    const result = actionlint(project('empty', {}))
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain('scanned zero workflow files (actionlint 1.7.12)')
  },
  DOWNLOAD_CAP_MS,
)

// Report shapes the pinned binary doesn't print, so only a direct call can reach them.
const ONE_FILE =
  'verbose: Collected 1 YAML files\nverbose: Found total 0 errors in 0 ms for a.yml\n'
const PROBLEM = '[{"message": "m", "filepath": "a.yml", "line": 1, "column": 1, "kind": "k"}]'

test('interleaved verbose prefix lines still count every finished workflow file', () => {
  const interleaved = [
    'verbose: Collected 2 YAML files',
    'verbose: verbose: Rule "shellcheck" was disabled since shellcheck command name was empty',
    'Found total 0 errors in 0 ms for .github/workflows/ci.yml',
    'verbose: Found total 0 errors in 0 ms for .github/workflows/check.yml',
  ].join('\n')
  expect(
    parseReport({ exitCode: 0, stdout: '[]', stderr: interleaved }, 'actionlint 1.7.12'),
  ).toMatchObject({ inputs: 2, findings: 0 })
})

test.each([
  ['a fatal error', 3, '', ONE_FILE, 'actionlint failed with exit code 3'],
  ['malformed JSON', 0, '[{', ONE_FILE, 'actionlint printed a truncated or malformed JSON report'],
  [
    'a problem without fields',
    1,
    '[{"message": "x"}]',
    ONE_FILE,
    'actionlint printed a problem without',
  ],
  ['no collected count', 0, '[]', '', 'actionlint did not report how many files it collected'],
  [
    'an unfinished file',
    0,
    '[]',
    ONE_FILE.replace('1 YAML', '2 YAML'),
    'actionlint finished 1 of the 2 files',
  ],
  ['findings with exit 0', 0, PROBLEM, ONE_FILE, 'actionlint exited 0 but reported 1 findings'],
])('%s fails closed', (_name, exitCode, stdout, stderr, message) => {
  expect(() => parseReport({ exitCode, stdout, stderr }, 'actionlint 1.7.12')).toThrow(message)
})
