import { afterAll, beforeAll, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { policy } from '../release-helpers.ts'
import { envSetting } from '../../src/env.ts'

// The packed tarball, installed into clean consumers the way users install it. Each consumer also
// depends on competing tool packages whose binaries fail with a marker, so a
// gate that runs anything but the copy this package pins fails the test. The tarball packs the dist/
// that `bun run check` already built, without lifecycle scripts, so checking it never builds twice.
const REPO_ROOT = resolve(import.meta.dir, '../..')
const INSTALL_CAP_MS = 300_000
const scratch = mkdtempSync(join(tmpdir(), 'standards-packaging-'))
// The release workflow names an empty directory here to keep the tarball these tests checked, and
// publishes exactly that file instead of packing again.
const packDir = envSetting('STANDARDS_PACK_DIR') ?? join(scratch, 'pack')
let tarball = ''

const TSGOLINT_PACKAGE = 'oxlint-tsgolint'
const COMPETING_TOOLS = ['oxlint', TSGOLINT_PACKAGE, 'oxfmt', 'knip', 'jscpd', 'unknot']
const COMPETITOR_MARKER = 'competing binary ran'
const BOOLEAN_COMPARE_RULE = 'no-unnecessary-boolean-literal-compare'
const BOOLEAN_COMPARE_DIAGNOSTIC = `typescript(${BOOLEAN_COMPARE_RULE})`
const BOOLEAN_FIXTURE = 'src/flag.ts'
const FIX_MODES = ['--fix', '--fix-suggestions', '--fix-dangerously']

interface Consumer {
  readonly name: string
  readonly dir: string
  readonly install: readonly string[]
}

const CONSUMERS: readonly Consumer[] = [
  {
    name: 'bun, isolated linker',
    dir: 'bun-isolated',
    install: ['bun', 'install', '--linker', 'isolated'],
  },
  {
    name: 'bun, hoisted linker',
    dir: 'bun-hoisted',
    install: ['bun', 'install', '--linker', 'hoisted'],
  },
  { name: 'npm', dir: 'npm', install: ['npm', 'install', '--no-audit', '--no-fund'] },
]

interface Run {
  readonly exitCode: number
  readonly output: string
}

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'STANDARDS_REPORT_DIR' || value === undefined) continue
    env[key] = value
  }
  return env
}

function run(command: readonly string[], cwd: string): Run {
  const result = Bun.spawnSync(command.slice(), {
    cwd,
    env: childEnv(),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return { exitCode: result.exitCode, output: result.stdout.toString() + result.stderr.toString() }
}

function expectRun(command: readonly string[], cwd: string, exitCode: number, text: string): void {
  const result = run(command, cwd)
  expect({
    exitCode: result.exitCode,
    hasText: result.output.includes(text),
    output: result.output,
  }).toMatchObject({
    exitCode,
    hasText: true,
  })
}

function write(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

function consumerFiles(): Record<string, string> {
  const preset = (name: string): string => `@shaulavo/standards/config/tsconfig/${name}.json`
  return {
    'package.json': json({
      name: 'consumer',
      private: true,
      type: 'module',
      scripts: { check: 'standards oxlint' },
      dependencies: { react: '19.3.1' },
      devDependencies: {
        '@shaulavo/standards': `file:${tarball}`,
        '@types/bun': '1.4.5',
        '@types/node': '24.19.4',
        '@types/react': '19.3.3',
        jscpd: `file:${competitor('jscpd')}`,
        knip: `file:${competitor('knip')}`,
        oxfmt: `file:${competitor('oxfmt')}`,
        oxlint: `file:${competitor('oxlint')}`,
        [TSGOLINT_PACKAGE]: `file:${competitor(TSGOLINT_PACKAGE)}`,
        typescript: '7.0.2',
        unknot: `file:${competitor('unknot')}`,
      },
    }),
    '.gitignore': 'node_modules/\n/.oxlintrc.json\n/.oxfmtrc.json\n',
    'standards.json': json({
      exclude: ['generated/**'],
      oxlint: {
        optIn: ['string-keyed-reflection'],
        overrides: [
          { files: [BOOLEAN_FIXTURE], rules: { [`typescript/${BOOLEAN_COMPARE_RULE}`]: 'error' } },
        ],
      },
      knip: {
        entry: ['src/main.tsx', 'tools/run.ts'],
        project: ['src/**/*.{ts,tsx}', 'tools/**/*.ts'],
        // Knip counts itself as used, so only the other competitors need ignoring.
        ignoreDependencies: ['oxlint', TSGOLINT_PACKAGE, 'oxfmt', 'jscpd', 'unknot'],
      },
      dupes: { path: ['src', 'tools'], minLines: 5, minTokens: 30 },
    }),
    'AGENTS.md': '# Consumer\n\n## Verification map\n\n- **Routine:** `bun run check`\n',
    'renovate.json': json({ extends: ['github>ShaulLavo/standards//renovate/default'] }),
    'tsconfig.json': json({ extends: preset('bun'), include: ['src'] }),
    'tsconfig.dom.json': json({ extends: preset('dom'), include: ['src'] }),
    // Type-aware lint finds a file's project through the tsconfig.json nearest to it.
    'tools/tsconfig.json': json({ extends: preset('nodenext'), include: ['.'] }),
    'src/Counter.tsx':
      "import { useState } from 'react'\n\nexport function Counter() {\n  const [count, setCount] = useState(0)\n  return <button onClick={() => setCount(count + 1)}>{count}</button>\n}\n",
    'src/main.tsx': "import { Counter } from './Counter.tsx'\n\nexport const app = <Counter />\n",
    'tools/run.ts': `import * as fc from '@shaulavo/standards/dist/fast-check.js'

fc.assert(fc.property(fc.integer(), (n) => Number.isInteger(n)))
`,
  }
}

function competitor(tool: string): string {
  return join(scratch, 'competitors', tool)
}

function toolCommand(tool: string): string {
  return tool === TSGOLINT_PACKAGE ? 'tsgolint' : tool
}

/** A package with the tool's name and binary that fails loudly when anything runs it. */
function writeCompetitor(tool: string): void {
  write(competitor(tool), {
    'package.json': json({
      name: tool,
      version: '0.0.0-competitor',
      bin: { [toolCommand(tool)]: 'bin.mjs' },
    }),
    'bin.mjs': `#!/usr/bin/env node\nconsole.error('${COMPETITOR_MARKER}: ${tool}')\nprocess.exit(3)\n`,
  })
}

beforeAll(() => {
  if (!existsSync(join(REPO_ROOT, 'dist/cli.js'))) throw new Error('build first: bun run build')
  mkdirSync(packDir, { recursive: true })
  if (readdirSync(packDir).length > 0) throw new Error(`${packDir} must be empty`)
  const pack = run(['npm', 'pack', '--ignore-scripts', '--pack-destination', packDir], REPO_ROOT)
  if (pack.exitCode !== 0) throw new Error(`npm pack failed:\n${pack.output}`)
  const name = readdirSync(packDir).find((file) => file.endsWith('.tgz'))
  if (!name) throw new Error(`npm pack wrote no tarball:\n${pack.output}`)
  tarball = join(packDir, name)
  for (const tool of COMPETING_TOOLS) writeCompetitor(tool)
}, INSTALL_CAP_MS)

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
}, INSTALL_CAP_MS)

test('publint passes on the packed tarball', () => {
  expectRun(
    ['node', join(REPO_ROOT, 'dist/cli.js'), 'publint', tarball],
    REPO_ROOT,
    0,
    'standards publint: publint 0.3.25 checked',
  )
})

for (const consumer of CONSUMERS) {
  test(
    `packed tarball in a clean consumer: ${consumer.name}`,
    () => checkConsumer(consumer),
    INSTALL_CAP_MS,
  )
}

function checkConsumer(consumer: Consumer): void {
  const dir = join(scratch, consumer.dir)
  write(dir, consumerFiles())
  symlinkSync('AGENTS.md', join(dir, 'CLAUDE.md'))
  expectRun(['git', 'init', '-q'], dir, 0, '')
  expectRun(consumer.install, dir, 0, '')
  const standards = join(dir, 'node_modules/.bin/standards')
  // The project's own binaries are the competitors, so the gates below prove they run the pinned copies.
  for (const tool of COMPETING_TOOLS) {
    expectRun(
      [join(dir, 'node_modules/.bin', toolCommand(tool)), '--version'],
      dir,
      3,
      COMPETITOR_MARKER,
    )
  }
  expectRun(['bun', 'tools/run.ts'], dir, 0, '')
  expectRun(
    ['node', '--input-type=module', '-e', readFileSync(join(dir, 'tools/run.ts'), 'utf8')],
    dir,
    0,
    '',
  )
  checkOxlint(dir, standards)
  checkTypedOxlint(dir, standards)
  checkOxfmt(dir, standards)
  for (const config of ['tsconfig.json', 'tsconfig.dom.json', 'tools/tsconfig.json']) {
    expectRun([standards, 'tsc', '-p', config], dir, 0, 'tsc 7.0.2 checked')
  }
  expectRun([standards, 'knip'], dir, 0, 'knip 6.48.0 checked')
  expectRun([standards, 'dupes'], dir, 0, 'jscpd 5.4.3 checked')
  expectRun([standards, 'structure'], dir, 0, 'structure-lint 0.1.9 checked')
  expectRun([standards, 'source'], dir, 0, 'no findings')
  expectRun([standards, 'suppressions'], dir, 0, 'no findings')
  // Competing tools in devDependencies are caught by doctor's owned-tools contract check.
  expectRun([standards, 'doctor'], dir, 1, 'docs/repo-contract.md#shared-config')
  stripCompetingDevDependencies(dir)
  expectRun([standards, 'doctor'], dir, 0, 'checks passed.')
  checkReport(dir, standards)
  checkRelease(dir, standards)
}

function checkRelease(dir: string, standards: string) {
  const project = join(dir, 'release-case')
  write(project, {
    'package.json': json({ name: 'sample', version: '0.2.20' }),
    'standards.json': json({ release: policy }),
    'version.txt': 'v0.2.20',
  })
  expectRun(['git', 'init', '-q'], project, 0, '')
  expectRun(['git', 'add', '.'], project, 0, '')
  expectRun(
    [
      'git',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      'commit',
      '-qm',
      'fixture',
      '--no-gpg-sign',
    ],
    project,
    0,
    '',
  )
  expectRun([standards, 'release', 'prepare', '--dry-run'], project, 0, 'v0.2.21')
  expectRun([standards, 'release', 'prepare'], project, 0, 'v0.2.21')
  expectRun(
    [standards, 'release', 'verify', '--working-tree', '--json'],
    project,
    0,
    '"eligible":true',
  )
}

function checkReport(dir: string, standards: string): void {
  const reportDir = join(dir, '.standards-report')
  const summaryFile = join(dir, 'summary.md')
  const logFile = join(dir, 'custom.log')
  writeFileSync(logFile, 'ok\ngo: warning: packaged record warning\n')

  expectRun(
    [
      standards,
      'report',
      'run',
      '--gate',
      'build',
      '--summary',
      'built',
      '--dir',
      reportDir,
      '--',
      'node',
      '-e',
      "console.error('[INEFFECTIVE_DYNAMIC_IMPORT] src/a.ts is dynamically and statically imported')",
    ],
    dir,
    0,
    '[INEFFECTIVE_DYNAMIC_IMPORT]',
  )
  expectRun(
    [
      standards,
      'report',
      'record',
      '--gate',
      'custom',
      '--status',
      'pass',
      '--summary',
      'recorded',
      '--log-file',
      logFile,
      '--dir',
      reportDir,
    ],
    dir,
    0,
    '',
  )
  expectRun(
    [standards, 'report', '--status', 'success', '--dir', reportDir, '--summary-file', summaryFile],
    dir,
    0,
    '',
  )
  const summary = readFileSync(summaryFile, 'utf8')
  expect(summary).toContain('2/2 gates · 2 warnings')
  expect(summary).toContain('<summary>Warnings: build (1)</summary>')
  expect(summary).toContain('<summary>Warnings: custom (1)</summary>')
  rmSync(reportDir, { recursive: true, force: true })
  rmSync(summaryFile, { force: true })
  rmSync(logFile, { force: true })
}

function stripCompetingDevDependencies(dir: string): void {
  const path = join(dir, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as {
    devDependencies: Record<string, string>
  }
  for (const tool of COMPETING_TOOLS) {
    delete manifest.devDependencies[tool]
  }
  writeFileSync(path, json(manifest))
}

function checkOxlint(dir: string, standards: string): void {
  expectRun([standards, 'oxlint'], dir, 0, 'oxlint 1.96.0 checked 3 files, no findings')
  write(dir, {
    'src/Bad.tsx':
      "import { useState } from 'react'\n\nexport function Bad() {\n  const [n, setN] = useState(0)\n  setN(n + 1)\n  return <p>{n}</p>\n}\n",
  })
  expectRun([standards, 'oxlint'], dir, 1, 'oxc-react-compiler(set-state-in-render)')
  rmSync(join(dir, 'src/Bad.tsx'))
  write(dir, {
    'src/cache.ts':
      'export function ensure(state: { cache?: Map<string, string> }) {\n  state.cache ??= new Map()\n}\n',
  })
  expectRun([standards, 'oxlint'], dir, 1, 'eslint-js(no-restricted-syntax)')
  rmSync(join(dir, 'src/cache.ts'))
  write(dir, {
    'src/label.ts':
      "export function relabel(state: object) {\n  Reflect.set(state, 'label', 'new')\n}\n",
  })
  expectRun(
    [standards, 'oxlint'],
    dir,
    1,
    'Use typed properties instead of string-keyed reflection',
  )
  expectRun(
    [standards, 'oxlint', '--fix', 'src/label.ts'],
    dir,
    1,
    'Use typed properties instead of string-keyed reflection',
  )
  rmSync(join(dir, 'src/label.ts'))
}

function checkTypedOxlint(dir: string, standards: string): void {
  const path = BOOLEAN_FIXTURE
  const command = [standards, 'oxlint', path]
  write(dir, { [path]: 'export const enabled = (flag: boolean | null) => flag === true\n' })
  expectRun(command, dir, 0, 'checked 1 file, no findings')
  const source = 'export function enabled(flag: boolean) {\n  return true ===\n    flag\n}\n'
  write(dir, { [path]: source })
  expectRun(command, dir, 1, BOOLEAN_COMPARE_DIAGNOSTIC)
  const execute = [
    'bun',
    '-e',
    [
      `import { enabled } from './${path}'`,
      'const on = enabled(true)',
      'const off = enabled(false)',
      'console.log(`enabled(true)=${on}, enabled(false)=${off}`)',
      'if (on !== true || off !== false) process.exitCode = 1',
    ].join('\n'),
  ]
  const outcomes = FIX_MODES.map((mode) => {
    write(dir, { [path]: source })
    const fix = run(
      [standards, 'oxlint', mode, '--deny', `typescript/${BOOLEAN_COMPARE_RULE}`, '--', path],
      dir,
    )
    const execution = run(execute, dir)
    const check = run(command, dir)
    return { mode, fix: ruleVerdict(fix), execution, check: ruleVerdict(check) }
  })
  const reportedRule = { exitCode: 1, reportedRule: true }
  expect(outcomes).toEqual(
    FIX_MODES.map((mode) => ({
      mode,
      fix: reportedRule,
      execution: { exitCode: 0, output: 'enabled(true)=true, enabled(false)=false\n' },
      check: reportedRule,
    })),
  )
  write(dir, { [path]: "export const kind = 'text' as 'text'\n" })
  expectRun(command.concat('--fix'), dir, 0, 'checked 1 file, no findings')
  expect(readFileSync(join(dir, path), 'utf8')).toBe("export const kind = 'text' as const\n")
  rmSync(join(dir, path))
}

function ruleVerdict(run: Run): { exitCode: number; reportedRule: boolean } {
  return { exitCode: run.exitCode, reportedRule: run.output.includes(BOOLEAN_COMPARE_DIAGNOSTIC) }
}

/** An `exclude` glob must keep an unformatted file out of both the check and the write mode. */
function checkOxfmt(dir: string, standards: string): void {
  // Write mode first brings the generated config files to the shared style.
  expectRun([standards, 'oxfmt'], dir, 0, 'oxfmt 0.81.0 checked')
  const unformatted = 'export const generated = "unformatted";\n'
  write(dir, { 'generated/out.ts': unformatted })
  expectRun([standards, 'oxfmt', '--check'], dir, 0, 'no findings')
  expectRun([standards, 'oxfmt'], dir, 0, 'no findings')
  expect(readFileSync(join(dir, 'generated/out.ts'), 'utf8')).toBe(unformatted)
  write(dir, { 'src/style.ts': unformatted })
  expectRun([standards, 'oxfmt', '--check'], dir, 1, 'src/style.ts')
  rmSync(join(dir, 'src/style.ts'))
}
