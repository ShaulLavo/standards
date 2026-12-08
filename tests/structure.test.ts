import { afterAll, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { judgeBaseline } from '../src/baseline/gate.ts'
import { CONTRACT_CHECKS } from '../src/gates/contract.ts'
import { parseReport, structurePreflight } from '../src/gates/structure.ts'
import { isolatedPath } from './harness/case.ts'

// `standards structure` against the real pinned `structure-lint` release. The first run downloads
// the archive into a scratch cache and verifies its SHA-256; later runs reuse that cached archive.
const CLI = resolve(import.meta.dir, '../dist/cli.js')
const DOWNLOAD_CAP_MS = 120_000
const scratch = mkdtempSync(join(tmpdir(), 'standards-structure-'))
const cache = join(scratch, 'cache')

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

function writeFiles(dir: string, files: Readonly<Record<string, string>>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
}

function initGitRepo(dir: string): void {
  const env = {
    PATH: isolatedPath(),
    HOME: scratch,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  }
  const runGit = (args: string[]) => {
    const res = Bun.spawnSync(['git'].concat(args), {
      cwd: dir,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${res.stderr.toString()}`)
    }
  }
  runGit(['init', '-q', '-b', 'main'])
  runGit(['add', '-A'])
  runGit(['commit', '-q', '-m', 'base'])
  runGit(['update-ref', 'refs/remotes/origin/main', 'HEAD'])
}

function runStructure(cwd: string, extraArgs: readonly string[] = []) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(['node', CLI, 'structure'].concat(extraArgs), {
    cwd,
    env: { PATH: isolatedPath(), HOME: scratch, XDG_CACHE_HOME: cache },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() }
}

const TS_CONFIG = JSON.stringify(
  { compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', strict: true } },
  null,
  2,
)

test(
  'downloads and verifies the pinned archive, then passes a clean TypeScript project',
  () => {
    const dir = join(scratch, 'clean')
    writeFiles(dir, {
      'tsconfig.json': TS_CONFIG,
      'src/a.ts': "import { b } from './b.ts'\nexport const a = b + 1\n",
      'src/b.ts': 'export const b = 41\n',
    })
    const result = runStructure(dir)
    expect(result).toMatchObject({ exitCode: 0 })
    expect(result.stdout).toContain(
      'standards structure: structure-lint 0.1.4 checked 2 files, no findings.',
    )
    expect(existsSync(join(cache, 'standards'))).toBe(true)
  },
  DOWNLOAD_CAP_MS,
)

test(
  'structure-lint.toml may select scope with ignore patterns',
  () => {
    const dir = join(scratch, 'config-scope')
    writeFiles(dir, {
      'tsconfig.json': TS_CONFIG,
      'structure-lint.toml': 'ignore = ["src/legacy/**"]\n',
      'src/ok.ts': 'export const ok = 1\n',
      'src/legacy/a/x.ts': "import { y } from '../b/y.ts'\nexport const x = y + 1\n",
      'src/legacy/b/y.ts': "import { x } from '../a/x.ts'\nexport const y = x + 1\n",
    })
    const result = runStructure(dir)
    expect(result).toMatchObject({ exitCode: 0 })
    expect(result.stdout).toContain('structure-lint 0.1.4 checked 1 file, no findings.')
  },
  DOWNLOAD_CAP_MS,
)

test(
  'a directory with zero TypeScript sources fails closed with exit 2 and leaves baseline untouched',
  () => {
    const dir = join(scratch, 'zero-inputs')
    const baseline = `${JSON.stringify({ entries: [{ key: 'long-file src/a.ts', allowance: 1600, reason: 'existing file' }] }, null, 2)}\n`
    writeFiles(dir, {
      'README.md': '# empty\n',
      '.baselines/structure.json': baseline,
    })
    initGitRepo(dir)
    const result = runStructure(dir, ['--shrink'])
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain('structure-lint failed with exit code 2')
    expect(readFileSync(join(dir, '.baselines/structure.json'), 'utf8')).toBe(baseline)
  },
  DOWNLOAD_CAP_MS,
)

test(
  'module-cycle reports monotonic cross-module file edge measure, allows pure line shifts, and rejects same-key edge growth',
  () => {
    const dir = join(scratch, 'module-cycle-baseline')
    writeFiles(dir, {
      'tsconfig.json': TS_CONFIG,
      'src/a/one.ts': "import { b } from '../b/one.ts'\nexport const a = b + 1\n",
      'src/b/one.ts': "import { a } from '../a/one.ts'\nexport const b = a + 1\n",
    })
    const unbaselined = runStructure(dir)
    expect(unbaselined.exitCode).toBe(1)
    expect(unbaselined.stdout).toContain(
      'module-cycle src/a <-> src/b: measures 2 and has no baseline entry',
    )

    // Seed baseline allowing the 2 cross-module file edges.
    writeFiles(dir, {
      '.baselines/structure.json': `${JSON.stringify(
        {
          entries: [
            {
              key: 'module-cycle src/a <-> src/b',
              allowance: 2,
              reason: 'modules merge in next refactor',
            },
          ],
        },
        null,
        2,
      )}\n`,
    })
    initGitRepo(dir)
    const allowed = runStructure(dir)
    expect(allowed.exitCode).toBe(0)
    expect(allowed.stdout).toContain('1 allowed by .baselines/structure.json')
    expect(allowed.stdout).toContain(
      'standards structure: structure-lint 0.1.4 checked 2 files, no findings.',
    )

    // Pure line shift inside the cycle keeps the same key and edge measure -> still passes.
    writeFiles(dir, {
      'src/a/one.ts':
        "\n\n// shifted comment\nimport { b } from '../b/one.ts'\nexport const a = b + 1\n",
    })
    const shifted = runStructure(dir)
    expect(shifted.exitCode).toBe(0)

    // Adding a new cross-module file edge inside the same SCC grows measure from 2 -> 3 -> fails.
    writeFiles(dir, {
      'src/a/two.ts': "import { b } from '../b/one.ts'\nexport const a2 = b + 2\n",
    })
    const grown = runStructure(dir)
    expect(grown.exitCode).toBe(1)
    expect(grown.stdout).toContain(
      'module-cycle src/a <-> src/b: measures 3, above its allowance of 2',
    )
  },
  DOWNLOAD_CAP_MS,
)

test(
  '--shrink lowers shrinkable duplicate-type copy counts cleanly and preserves baseline on broken inherited tsconfig',
  () => {
    const dir = join(scratch, 'shrink-duplicate-type')
    const sharedType =
      'export interface UserProfile {\n  id: string\n  name: string\n  email: string\n  role: string\n}\n'
    writeFiles(dir, {
      'tsconfig.json': TS_CONFIG,
      'src/a.ts': sharedType,
      'src/b.ts': sharedType,
      'src/c.ts': sharedType,
    })

    // Discover the exact shrinkable duplicate-type key from the real binary output.
    const initial = runStructure(dir)
    expect(initial.exitCode).toBe(1)
    const match = /(duplicate-type \S+): measures 3 and has no baseline entry/.exec(initial.stdout)
    expect(match).not.toBeNull()
    const key = match?.[1] ?? ''

    writeFiles(dir, {
      '.baselines/structure.json': `${JSON.stringify(
        {
          entries: [{ key, allowance: 3, reason: 'deduplicate user profile type across modules' }],
        },
        null,
        2,
      )}\n`,
    })
    initGitRepo(dir)
    expect(runStructure(dir).exitCode).toBe(0)

    // Removing one copy drops copies 3 -> 2 while keeping the same shrinkable key.
    rmSync(join(dir, 'src/c.ts'))
    const shrunk = runStructure(dir, ['--shrink'])
    expect(shrunk.exitCode).toBe(0)
    const updatedBaseline = readFileSync(join(dir, '.baselines/structure.json'), 'utf8')
    expect(updatedBaseline).toContain('"allowance": 2')
    expect(updatedBaseline).toContain(`"key": "${key}"`)

    // A broken inherited tsconfig exits 2 and must leave the baseline untouched even under --shrink.
    writeFiles(dir, {
      'tsconfig.json': JSON.stringify({ extends: './missing-base.json' }, null, 2),
    })
    const broken = runStructure(dir, ['--shrink'])
    expect(broken.exitCode).toBe(2)
    expect(broken.stderr).toContain('structure-lint failed with exit code 2')
    expect(readFileSync(join(dir, '.baselines/structure.json'), 'utf8')).toBe(updatedBaseline)
  },
  DOWNLOAD_CAP_MS,
)

test(
  'scattered-string-domain reports TypeScript cross-file site counts and ratchets cleanly with --shrink',
  () => {
    const dir = join(scratch, 'scattered-string-domain-ts')
    writeFiles(dir, {
      'package.json': JSON.stringify({ name: 'domain-demo' }, null, 2),
      'tsconfig.json': TS_CONFIG,
      'src/a.ts': [
        'export type Kind = "open" | "closed"',
        'export function route(kind: Kind): number {',
        '  switch (kind) {',
        '    case "open":',
        '      return 1',
        '    case "closed":',
        '      return 2',
        '  }',
        '}',
        '',
      ].join('\n'),
      'src/b.ts': [
        'export function describe(kind: string): string {',
        '  if (kind === "open") return "active"',
        '  return kind === "open" ? "active" : "idle"',
        '}',
        '',
      ].join('\n'),
    })

    const initial = runStructure(dir)
    expect(initial.exitCode).toBe(1)
    expect(initial.stdout).toContain(
      'scattered-string-domain .::open: measures 3 and has no baseline entry',
    )

    writeFiles(dir, {
      '.baselines/structure.json': `${JSON.stringify(
        {
          entries: [
            {
              key: 'scattered-string-domain .::open',
              allowance: 3,
              reason: 'migrate Kind union to as const object',
            },
          ],
        },
        null,
        2,
      )}\n`,
    })
    initGitRepo(dir)
    expect(runStructure(dir).exitCode).toBe(0)

    // Remove one comparison site (3 -> 2) while preserving the cluster and cross-file spread.
    writeFiles(dir, {
      'src/b.ts': [
        'export function describe(kind: string): string {',
        '  return kind === "open" ? "active" : "idle"',
        '}',
        '',
      ].join('\n'),
    })
    const shrunk = runStructure(dir, ['--shrink'])
    expect(shrunk.exitCode).toBe(0)
    const updatedBaseline = readFileSync(join(dir, '.baselines/structure.json'), 'utf8')
    expect(updatedBaseline).toContain('"key": "scattered-string-domain .::open"')
    expect(updatedBaseline).toContain('"allowance": 2')
  },
  DOWNLOAD_CAP_MS,
)

function renderNumericSwitchTs(count: number): string {
  const cases = Array.from({ length: count }, (_, idx) => `    case ${idx}: return 's${idx}'`)
  return ['export function label(code: number): string {', '  switch (code) {']
    .concat(cases, ["    default: return 'other'", '  }', '}', ''])
    .join('\n')
}

function renderAtomicsSitesTs(count: number): string {
  const ops = Array.from({ length: count }, (_, idx) => `  Atomics.store(buf, 0, ${idx + 1})`)
  return ['export function signal(buf: Int32Array): void {'].concat(ops, ['}', '']).join('\n')
}

test(
  'magic-atomic-literal and magic-numeric-branch enforce threshold crossing, over-allowance growth, partial shrink, and threshold drop',
  () => {
    const growthDir = join(scratch, 'magic-numbers-growth')
    writeFiles(growthDir, {
      'tsconfig.json': TS_CONFIG,
      'src/state.ts': renderNumericSwitchTs(2),
      'src/atomics.ts': renderAtomicsSitesTs(0),
    })
    expect(runStructure(growthDir).exitCode).toBe(0)

    // Crossing the 3-literal numeric branch threshold (2 -> 3) and adding raw Atomics literals fails unbaselined.
    writeFiles(growthDir, {
      'src/state.ts': renderNumericSwitchTs(3),
      'src/atomics.ts': renderAtomicsSitesTs(2),
    })
    const unbaselined = runStructure(growthDir)
    expect(unbaselined.exitCode).toBe(1)
    expect(unbaselined.stdout).toContain(
      'magic-numeric-branch src/state.ts: measures 3 and has no baseline entry',
    )
    expect(unbaselined.stdout).toContain(
      'magic-atomic-literal src/atomics.ts: measures 2 and has no baseline entry',
    )

    writeFiles(growthDir, {
      '.baselines/structure.json': `${JSON.stringify(
        {
          entries: [
            {
              key: 'magic-atomic-literal src/atomics.ts',
              allowance: 2,
              reason: 'replace raw Atomics literals with named state constants',
            },
            {
              key: 'magic-numeric-branch src/state.ts',
              allowance: 3,
              reason: 'replace numeric switch literals with named state constants',
            },
          ],
        },
        null,
        2,
      )}\n`,
    })
    initGitRepo(growthDir)
    expect(runStructure(growthDir).exitCode).toBe(0)

    // Growing above allowance (3 -> 4 for branch, 2 -> 3 for Atomics) fails.
    writeFiles(growthDir, {
      'src/state.ts': renderNumericSwitchTs(4),
      'src/atomics.ts': renderAtomicsSitesTs(3),
    })
    const grown = runStructure(growthDir)
    expect(grown.exitCode).toBe(1)
    expect(grown.stdout).toContain(
      'magic-numeric-branch src/state.ts: measures 4, above its allowance of 3',
    )
    expect(grown.stdout).toContain(
      'magic-atomic-literal src/atomics.ts: measures 3, above its allowance of 2',
    )

    // Partial shrink (4 -> 3, 3 -> 2) and threshold drop (3 -> absent, 2 -> absent) ratchet cleanly.
    const shrinkDir = join(scratch, 'magic-numbers-shrink')
    writeFiles(shrinkDir, {
      'tsconfig.json': TS_CONFIG,
      'src/state.ts': renderNumericSwitchTs(4),
      'src/atomics.ts': renderAtomicsSitesTs(3),
      '.baselines/structure.json': `${JSON.stringify(
        {
          entries: [
            {
              key: 'magic-atomic-literal src/atomics.ts',
              allowance: 3,
              reason: 'replace raw Atomics literals with named state constants',
            },
            {
              key: 'magic-numeric-branch src/state.ts',
              allowance: 4,
              reason: 'replace numeric switch literals with named state constants',
            },
          ],
        },
        null,
        2,
      )}\n`,
    })
    initGitRepo(shrinkDir)
    expect(runStructure(shrinkDir).exitCode).toBe(0)

    writeFiles(shrinkDir, {
      'src/state.ts': renderNumericSwitchTs(3),
      'src/atomics.ts': renderAtomicsSitesTs(2),
    })
    expect(runStructure(shrinkDir, ['--shrink']).exitCode).toBe(0)
    const partial = JSON.parse(readFileSync(join(shrinkDir, '.baselines/structure.json'), 'utf8'))
    expect(partial.entries).toEqual([
      {
        key: 'magic-atomic-literal src/atomics.ts',
        allowance: 2,
        reason: 'replace raw Atomics literals with named state constants',
      },
      {
        key: 'magic-numeric-branch src/state.ts',
        allowance: 3,
        reason: 'replace numeric switch literals with named state constants',
      },
    ])

    writeFiles(shrinkDir, {
      'src/state.ts': renderNumericSwitchTs(2),
      'src/atomics.ts': renderAtomicsSitesTs(0),
    })
    expect(runStructure(shrinkDir, ['--shrink']).exitCode).toBe(0)
    const cleared = JSON.parse(readFileSync(join(shrinkDir, '.baselines/structure.json'), 'utf8'))
    expect(cleared.entries).toEqual([])
  },
  DOWNLOAD_CAP_MS,
)

// Report shapes the real binary never prints, verified directly against `parseReport` and `judgeBaseline`.
function validReport(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema_version: 2,
    tool: { name: 'structure-lint', version: '0.1.0' },
    complete: true,
    files: 2,
    languages: { ts: 2 },
    unresolved_internal: 0,
    unresolved_imports: [],
    external_unresolved: 0,
    opaque_includes: 0,
    findings: [],
    ...overrides,
  })
}

const VALID_FINDING = {
  rule: 'module-cycle',
  language: 'ts',
  key: 'src/a <-> src/b',
  measure: 2,
  unit: 'edges',
  title: '2 modules import each other across 2 file edges',
  at: 'src/a/one.ts:1',
  notes: ['upward import: src/a/one.ts:1 -> src/b/one.ts'],
  body: ['layers, lowest first: src/b ◀ src/a'],
}

test('parseReport accepts valid schema v2 clean and finding reports', () => {
  const clean = parseReport(
    { exitCode: 0, stdout: validReport(), stderr: '' },
    'structure-lint 0.1.0',
  )
  expect(clean.scan).toEqual({ inputs: 2, coverage: 'full', records: [] })

  const withFinding = parseReport(
    { exitCode: 1, stdout: validReport({ findings: [VALID_FINDING] }), stderr: '' },
    'structure-lint 0.1.0',
  )
  expect(withFinding.scan.records).toEqual([{ key: 'module-cycle src/a <-> src/b', measure: 2 }])
})

test.each([
  ['fatal exit code', 4, '', 'panic: boom', 'structure-lint failed with exit code 4'],
  ['malformed JSON', 0, '{truncated', '', 'truncated or malformed JSON report'],
  [
    'wrong schema_version',
    0,
    validReport({ schema_version: 1 }),
    '',
    'schema_version 1, expected 2',
  ],
  ['incomplete scan', 0, validReport({ complete: false }), '', 'incomplete scan'],
  [
    'unresolved internal imports',
    0,
    validReport({ unresolved_internal: 1 }),
    '',
    'unresolved internal imports',
  ],
  [
    'zero files',
    0,
    validReport({ files: 0, languages: { ts: 0 } }),
    '',
    'invalid scanned file count',
  ],
  ['negative file count', 0, validReport({ files: -1 }), '', 'invalid scanned file count'],
  ['missing languages map', 0, validReport({ languages: null }), '', 'without a "languages" map'],
  [
    'out-of-scope language in map',
    0,
    validReport({ languages: { ts: 1, rust: 1 } }),
    '',
    'outside the requested scope',
  ],
  [
    'language count sum mismatch',
    0,
    validReport({ files: 3, languages: { ts: 2 } }),
    '',
    'language file counts sum to 2, but report.files is 3',
  ],
  ['non-object finding', 1, validReport({ findings: ['bad'] }), '', 'finding missing a valid'],
  [
    'finding missing fields',
    1,
    validReport({ findings: [{ rule: 'long-file', key: 'a.ts' }] }),
    '',
    'finding missing a valid',
  ],
  [
    'finding with empty key',
    1,
    validReport({ findings: [{ ...VALID_FINDING, key: '' }] }),
    '',
    'finding missing a valid',
  ],
  [
    'finding with whitespace-only key',
    1,
    validReport({ findings: [{ ...VALID_FINDING, key: '   ' }] }),
    '',
    'finding missing a valid',
  ],
  [
    'finding with zero measure',
    1,
    validReport({ findings: [{ ...VALID_FINDING, measure: 0 }] }),
    '',
    'finding missing a valid',
  ],
  [
    'out-of-scope finding language',
    1,
    validReport({ findings: [{ ...VALID_FINDING, language: 'rust' }] }),
    '',
    'out-of-scope language',
  ],
  [
    'missing requested language in map',
    0,
    validReport({ files: 2, languages: {} }),
    '',
    'missing requested language "ts"',
  ],
  ['null findings list', 0, validReport({ findings: null }), '', 'without a "findings" list'],
  [
    'finding for zero-file language',
    1,
    validReport({ files: 2, languages: { ts: 0 } }),
    '',
    'invalid file count for language "ts"',
  ],
  [
    'findings with exit 0',
    0,
    validReport({ findings: [VALID_FINDING] }),
    '',
    'exited 0 but reported 1 findings',
  ],
  [
    'no findings with exit 1',
    1,
    validReport({ findings: [] }),
    '',
    'exited 1 but reported 0 findings',
  ],
])('%s fails closed', (_name, exitCode, stdout, stderr, message) => {
  expect(() => parseReport({ exitCode, stdout, stderr }, 'structure-lint 0.1.0')).toThrow(message)
})

test('requesting an unshipped language fails closed', () => {
  expect(() =>
    parseReport({ exitCode: 0, stdout: validReport(), stderr: '' }, 'structure-lint 0.1.0', [
      'rust',
    ]),
  ).toThrow('does not ship language "rust"')
})

test('repeated finding keys fail closed at judgeBaseline without touching an existing baseline', () => {
  const dir = join(scratch, 'repeated-key')
  const baseline = `${JSON.stringify({ entries: [{ key: 'module-cycle src/a <-> src/b', allowance: 2, reason: 'existing' }] }, null, 2)}\n`
  writeFiles(dir, { '.baselines/structure.json': baseline })
  initGitRepo(dir)
  const produced = parseReport(
    { exitCode: 1, stdout: validReport({ findings: [VALID_FINDING, VALID_FINDING] }), stderr: '' },
    'structure-lint 0.1.0',
  )
  expect(() => judgeBaseline(produced, dir, join(dir, '.baselines/structure.json'), true)).toThrow(
    'the scan lists it more than once',
  )
  expect(readFileSync(join(dir, '.baselines/structure.json'), 'utf8')).toBe(baseline)
})

test('blank finding key fails closed before judgeBaseline --shrink and leaves baseline unchanged', () => {
  const dir = join(scratch, 'blank-key-shrink')
  const baseline = `${JSON.stringify({ entries: [{ key: 'long-file src/a.ts', allowance: 1600, reason: 'existing file' }] }, null, 2)}\n`
  writeFiles(dir, { '.baselines/structure.json': baseline })
  initGitRepo(dir)
  const runShrink = () => {
    const produced = parseReport(
      {
        exitCode: 1,
        stdout: validReport({ findings: [{ ...VALID_FINDING, key: '' }] }),
        stderr: '',
      },
      'structure-lint 0.1.0',
    )
    return judgeBaseline(produced, dir, join(dir, '.baselines/structure.json'), true)
  }
  expect(runShrink).toThrow('finding missing a valid')
  expect(readFileSync(join(dir, '.baselines/structure.json'), 'utf8')).toBe(baseline)
})

test(
  'structurePreflight reports pinned readiness offline and --managed enforces scope-only structure-lint.toml',
  () => {
    expect(structurePreflight(scratch)).toContain('structure-lint 0.1.4')
    expect(structurePreflight(scratch)).toContain('managed mode, default rules')

    const emptyKeyDir = join(scratch, 'empty-toml-key')
    writeFiles(emptyKeyDir, {
      'tsconfig.json': TS_CONFIG,
      'src/a.ts': 'export const a = 1\n',
      'structure-lint.toml': '"" = 1\n',
    })
    const emptyKey = runStructure(emptyKeyDir)
    expect(emptyKey.exitCode).toBe(2)
    expect(emptyKey.stderr).toContain('structure-lint.toml sets ""')

    const badProjectsDir = join(scratch, 'bad-projects-type')
    writeFiles(badProjectsDir, {
      'tsconfig.json': TS_CONFIG,
      'src/a.ts': 'export const a = 1\n',
      'structure-lint.toml': 'projects = 1\n',
    })
    const badProjects = runStructure(badProjectsDir)
    expect(badProjects.exitCode).toBe(2)
    expect(badProjects.stderr).toContain('structure-lint failed with exit code 2')

    const badIgnoreDir = join(scratch, 'bad-ignore-type')
    writeFiles(badIgnoreDir, {
      'tsconfig.json': TS_CONFIG,
      'src/a.ts': 'export const a = 1\n',
      'structure-lint.toml': 'ignore = ["src/legacy/**", 2]\n',
    })
    const badIgnore = runStructure(badIgnoreDir)
    expect(badIgnore.exitCode).toBe(2)
    expect(badIgnore.stderr).toContain('structure-lint failed with exit code 2')

    const emptyProjectsDir = join(scratch, 'empty-projects-list')
    writeFiles(emptyProjectsDir, {
      'tsconfig.json': TS_CONFIG,
      'src/a.ts': 'export const a = 1\n',
      'structure-lint.toml': 'projects = []\n',
    })
    const emptyProjects = runStructure(emptyProjectsDir)
    expect(emptyProjects.exitCode).toBe(2)
    expect(emptyProjects.stderr).toContain('structure-lint.toml "projects" must not be empty')

    const emptyIgnoreDir = join(scratch, 'empty-ignore-list')
    writeFiles(emptyIgnoreDir, {
      'tsconfig.json': TS_CONFIG,
      'src/a.ts': 'export const a = 1\n',
      'structure-lint.toml': 'ignore = []\n',
    })
    expect(runStructure(emptyIgnoreDir).exitCode).toBe(0)

    const danglingDir = join(scratch, 'dangling-config-symlink')
    writeFiles(danglingDir, { 'tsconfig.json': TS_CONFIG, 'src/a.ts': 'export const a = 1\n' })
    symlinkSync(join(danglingDir, 'missing.toml'), join(danglingDir, 'structure-lint.toml'))
    expect(runStructure(danglingDir).exitCode).toBe(2)

    const invalidUtf8Dir = join(scratch, 'invalid-utf8-config')
    writeFiles(invalidUtf8Dir, { 'tsconfig.json': TS_CONFIG, 'src/a.ts': 'export const a = 1\n' })
    writeFileSync(
      join(invalidUtf8Dir, 'structure-lint.toml'),
      Buffer.concat([Buffer.from([0x23, 0x20, 0xff, 0x0a]), Buffer.from('ignore = []\n')]),
    )
    expect(runStructure(invalidUtf8Dir).exitCode).toBe(2)

    const fileArgDir = join(scratch, 'file-as-scan-dir')
    writeFiles(fileArgDir, { 'src/a.ts': 'export const a = 1\n' })
    const fileResult = runStructure(fileArgDir, ['src/a.ts'])
    expect(fileResult.exitCode).toBe(2)
    expect(fileResult.stderr).toContain('is not a directory')
  },
  DOWNLOAD_CAP_MS,
)

test('owned-tools reports direct unknot dependency as retired rather than supplied by standards', () => {
  const dir = join(scratch, 'retired-unknot-only')
  writeFiles(dir, {
    'package.json': JSON.stringify({ name: 'consumer', devDependencies: { unknot: '0.1.2' } }),
  })
  const check = CONTRACT_CHECKS.find((entry) => entry.label === 'owned-tools')
  expect(check).toBeDefined()
  let message = ''
  try {
    check?.run(dir)
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  expect(message).toContain(
    'retired tools replaced by @shaulavo/standards native binaries: package.json (unknot)',
  )
  expect(message).not.toContain('so versions come from @shaulavo/standards')
})
