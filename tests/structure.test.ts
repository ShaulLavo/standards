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
import { parseStandards, readStandardsFile } from '../src/config/standards.ts'
import { parseReport, structureConfig, structurePreflight } from '../src/gates/structure.ts'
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

/** A Git work tree with a default standards.json and nothing committed yet. */
function startRepo(dir: string): void {
  writeFiles(dir, { 'standards.json': '{}\n' })
  git(dir, ['init', '-q', '-b', 'main'])
}

function initGitRepo(dir: string): void {
  if (!existsSync(join(dir, 'standards.json'))) writeFiles(dir, { 'standards.json': '{}\n' })
  git(dir, ['init', '-q', '-b', 'main'])
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', 'base'])
  git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
}

function git(dir: string, args: readonly string[]): void {
  const env = {
    PATH: isolatedPath(),
    HOME: scratch,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  }
  const res = Bun.spawnSync(['git'].concat(args), {
    cwd: dir,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (res.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr.toString()}`)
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
    initGitRepo(dir)
    const result = runStructure(dir)
    expect(result).toMatchObject({ exitCode: 0 })
    expect(result.stdout).toContain(
      'standards structure: structure-lint 0.1.9 checked 2 files, no findings.',
    )
    expect(existsSync(join(cache, 'standards'))).toBe(true)
  },
  DOWNLOAD_CAP_MS,
)

test(
  'the top-level exclude matches root-relative paths when a subdirectory is scanned',
  () => {
    const dir = join(scratch, 'config-scope')
    writeFiles(dir, {
      'standards.json': JSON.stringify({ exclude: ['pkg/src/legacy/**'] }),
      'pkg/tsconfig.json': TS_CONFIG,
      'pkg/src/ok.ts': 'export const ok = 1\n',
      'pkg/src/legacy/a/x.ts': "import { y } from '../b/y.ts'\nexport const x = y + 1\n",
      'pkg/src/legacy/b/y.ts': "import { x } from '../a/x.ts'\nexport const y = x + 1\n",
    })
    initGitRepo(dir)
    const result = runStructure(dir, ['pkg'])
    expect(result).toMatchObject({ exitCode: 0 })
    expect(result.stdout).toContain('structure-lint 0.1.9 checked 1 file, no findings.')
  },
  DOWNLOAD_CAP_MS,
)

test(
  'a scan directory resolves through symlinks the way the file system does',
  () => {
    const dir = join(scratch, 'symlinked-scan')
    writeFiles(dir, {
      'one/tsconfig.json': TS_CONFIG,
      'one/a.ts': 'export const a = 1\n',
      'one/generated/b.ts': 'export const b = 1\n',
      'two/c.ts': 'export const c = 1\n',
    })
    symlinkSync('one/generated', join(dir, 'alias'))
    initGitRepo(dir)
    const viaLink = runStructure(dir, ['alias/..'])
    expect(viaLink).toMatchObject({ exitCode: 0 })
    expect(viaLink.stdout).toBe(runStructure(dir, ['one']).stdout)
  },
  DOWNLOAD_CAP_MS,
)

test(
  'a scan reads standards.json from the scanned checkout, not from the caller',
  () => {
    const caller = join(scratch, 'caller-too-new')
    initGitRepo(caller)
    writeFiles(caller, { 'standards.json': JSON.stringify({ minVersion: '99.0.0' }) })
    const result = runStructure(caller, [join(scratch, 'clean')])
    expect(result).toMatchObject({ exitCode: 0 })
  },
  DOWNLOAD_CAP_MS,
)

test(
  'a scan skips untracked files Git ignores, by rules from any .gitignore, and fails on a wholly ignored scan root',
  () => {
    const dir = join(scratch, 'git-ignored')
    writeFiles(dir, {
      '.gitignore': '/pkg/staged/\n/pkg/keep/\n',
      'pkg/.gitignore': '!/keep/\n',
      'pkg/tsconfig.json': TS_CONFIG,
      'pkg/src/a.ts': 'export const a = 1\n',
      ':(route)/tsconfig.json': TS_CONFIG,
      ':(route)/r.ts': 'export const r = 1\n',
    })
    initGitRepo(dir)
    // Written after the commit, so Git never tracked them: a copy a build staged under an ignored
    // directory, and a file a nested .gitignore takes back out of an ignored one.
    writeFiles(dir, {
      'pkg/staged/copy.ts': 'export const copy = 1\n',
      'pkg/keep/needed.ts': 'export const needed = 1\n',
    })
    const scoped = runStructure(dir, ['pkg'])
    expect(scoped).toMatchObject({ exitCode: 0 })
    expect(scoped.stdout).toContain('checked 2 files, no findings.')
    // A directory name that looks like pathspec magic is still a literal path.
    expect(runStructure(dir, [':(route)']).stdout).toContain('checked 1 file, no findings.')

    // Git keeps tracked files under an ignore rule, so they stay in scope; untracked ones drop out.
    writeFiles(dir, {
      '.gitignore': '/pkg/\n/gen/\n',
      'gen/tsconfig.json': TS_CONFIG,
      'gen/g.ts': 'export const g = 1\n',
    })
    expect(runStructure(dir, ['pkg']).stdout).toContain('checked 1 file, no findings.')
    const ignoredRoot = runStructure(dir, ['gen'])
    expect(ignoredRoot.exitCode).toBe(2)
    expect(ignoredRoot.stderr).toContain('structure-lint failed with exit code 2')
    expect(ignoredRoot.stderr).toContain('"files": 0')

    // An ignored name that isn't UTF-8 can't be excluded exactly, so the scan fails closed.
    writeFileSync(Buffer.concat([Buffer.from(join(dir, 'pkg', 'bad')), Buffer.from([0xff])]), '')
    const undecodable = runStructure(dir, ['pkg'])
    expect(undecodable.exitCode).toBe(2)
    expect(undecodable.stderr).toContain("isn't valid UTF-8")

    // A name that starts with U+FEFF is a different file; decoding keeps the mark, so ignoring it
    // can't hide the tracked file without it.
    const bom = join(scratch, 'git-ignored-bom')
    writeFiles(bom, { 'tsconfig.json': TS_CONFIG, 'drop.ts': renderNumericSwitchTs(3) })
    initGitRepo(bom)
    writeFiles(bom, {
      '\uFEFFdrop.ts': '',
      '.git/info/exclude': '# Git drops a BOM that starts the file\n\uFEFFdrop.ts\n',
    })
    const marked = runStructure(bom)
    expect(marked.exitCode).toBe(1)
    expect(marked.stdout).toContain('magic-numeric-branch')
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
    startRepo(dir)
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
      'standards structure: structure-lint 0.1.9 checked 2 files, no findings.',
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
    startRepo(dir)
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

    startRepo(dir)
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

function renderByteWidthSitesTs(count: number): string {
  const views = Array.from({ length: count }, () => '  new Int32Array(buf, 0, size / 4)')
  return ['export function map(buf: ArrayBuffer, size: number): void {']
    .concat(views, ['}', ''])
    .join('\n')
}

function renderChainTs(operands: number): string {
  const chain = Array.from({ length: operands }, (_, idx) => `a > ${idx}`).join(' && ')
  return `export const ok = (a: number) => ${chain}\n`
}

test(
  'component files require exact counts on activation and only shrink afterwards',
  () => {
    const dir = join(scratch, 'component-files')
    const source = 'src/card.tsx'
    const baseline = '.baselines/structure.json'
    const card = 'export const Card = () => <section/>'
    const pair = card + '\nexport const Icon = memo(() => <svg/>)'
    const extra = pair + '\nfunction label() {return "name"}'
    const entry = { key: 'component-files src/card.tsx', allowance: 2, reason: 'Split the card' }
    writeFiles(dir, { [source]: extra })
    initGitRepo(dir)
    writeFiles(dir, {
      'standards.json': '{"structure":{"componentFiles":true}}',
      [baseline]: JSON.stringify({ entries: [{ ...entry, allowance: 3 }] }),
    })
    const padded = runStructure(dir)
    expect(padded.exitCode).toBe(1)
    expect(padded.stdout).toContain('below its allowance of 3')
    expect(structurePreflight(dir)).toContain('default rules, component-files')
    expect(structurePreflight(dir)).not.toContain('long-boolean-chain')
    writeFiles(dir, { [baseline]: JSON.stringify({ entries: [entry] }) })
    const activation = runStructure(dir)
    expect(activation.exitCode).toBe(0)
    expect(activation.stdout).toContain('1 allowed by .baselines/structure.json')
    initGitRepo(dir)

    const worse = extra + '\nconst useTheme = () => null'
    writeFiles(dir, { [source]: worse })
    expect(runStructure(dir).stdout).toContain('measures 3, above its allowance of 2')
    writeFiles(dir, { [baseline]: JSON.stringify({ entries: [{ ...entry, allowance: 3 }] }) })
    expect(runStructure(dir).stdout).toContain('above 2 at the comparison base')

    writeFiles(dir, { [source]: pair, [baseline]: JSON.stringify({ entries: [entry] }) })
    expect(runStructure(dir).stdout).toContain('below its allowance of 2')
    expect(runStructure(dir, ['--shrink']).exitCode).toBe(0)
    const reduced = readFileSync(join(dir, baseline), 'utf8')
    expect(JSON.parse(reduced).entries).toEqual([{ ...entry, allowance: 1 }])
    expect(runStructure(dir, ['--shrink']).exitCode).toBe(0)
    expect(readFileSync(join(dir, baseline), 'utf8')).toBe(reduced)
    writeFiles(dir, { [source]: card })
    expect(runStructure(dir, ['--shrink']).exitCode).toBe(0)
    expect(JSON.parse(readFileSync(join(dir, baseline), 'utf8')).entries).toEqual([])
  },
  DOWNLOAD_CAP_MS,
)

test(
  'component files activation leaves unrelated rules and repository metadata alone',
  () => {
    const dir = join(scratch, 'component-metadata')
    const baseline = '.baselines/structure.json'
    const entry = { key: 'component-files src/views.tsx', allowance: 1, reason: 'Split views' }
    const cycle = { key: 'module-cycle src/a <-> src/b', allowance: 2, reason: 'Merge modules' }
    writeFiles(dir, {
      'standards.json': '{"structure":{"componentFiles":false}}',
      'src/views.tsx': 'export const A = () => <a/>; export const B = () => <b/>',
      [baseline]: JSON.stringify({ entries: [], staged: [cycle] }),
    })
    initGitRepo(dir)
    const metadata = { staged: { label: 'local' }, entries: [] }
    writeFiles(dir, { [baseline]: JSON.stringify(metadata) })
    expect(runStructure(dir, ['--shrink']).exitCode).toBe(0)
    expect(JSON.parse(readFileSync(join(dir, baseline), 'utf8'))).toEqual(metadata)
    writeFiles(dir, {
      'standards.json': '{"structure":{"componentFiles":true}}',
      [baseline]: JSON.stringify({ entries: [entry] }),
    })
    expect(runStructure(dir).exitCode).toBe(0)
    writeFiles(dir, {
      'tsconfig.json': TS_CONFIG,
      'src/a/one.ts': "import { b } from '../b/one.ts'\nexport const a = b + 1\n",
      'src/b/one.ts': "import { a } from '../a/one.ts'\nexport const b = a + 1\n",
      [baseline]: JSON.stringify({ entries: [entry, cycle] }),
    })
    const result = runStructure(dir)
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toContain(
      cycle.key + ': the entry is not in the baseline at the comparison base',
    )
    expect(result.stdout).toContain('1 allowed by .baselines/structure.json')
  },
  DOWNLOAD_CAP_MS,
)

test(
  'component files activation needs a comparison commit and reads the root config for subdirectories',
  () => {
    const dir = join(scratch, 'component-root')
    const baseline = 'pkg/.baselines/structure.json'
    const entry = { key: 'component-files src/pair.tsx', allowance: 1, reason: 'Separate views' }
    writeFiles(dir, {
      'pkg/src/pair.tsx': 'export const A = () => <a/>; export const B = () => <b/>',
    })
    git(dir, ['init', '-q', '-b', 'main'])
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-q', '-m', 'base without configuration'])
    writeFiles(dir, {
      'standards.json': '{"structure":{"componentFiles":true}}',
      [baseline]: JSON.stringify({ entries: [entry] }),
    })
    expect(runStructure(dir, ['pkg']).exitCode).toBe(2)
    git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
    expect(runStructure(dir, ['pkg']).exitCode).toBe(0)
    rmSync(join(dir, baseline))
    initGitRepo(dir)
    writeFiles(dir, { [baseline]: JSON.stringify({ entries: [entry] }) })
    const late = runStructure(dir, ['pkg'])
    expect(late.exitCode).toBe(1)
    expect(late.stdout).toContain('not in the baseline at the comparison base')
  },
  DOWNLOAD_CAP_MS,
)

test(
  'long-boolean-chain reads tests and applies structure.booleanChain.maxOperands',
  () => {
    const dir = join(scratch, 'boolean-chain')
    writeFiles(dir, {
      'tsconfig.json': TS_CONFIG,
      'src/guards.ts': renderChainTs(7),
      'tests/guards.test.ts': renderChainTs(11),
    })
    startRepo(dir)
    const atDefault = runStructure(dir)
    expect(atDefault.exitCode).toBe(1)
    expect(atDefault.stdout).toContain(
      'long-boolean-chain tests/guards.test.ts: measures 1 and has no baseline entry',
    )
    expect(atDefault.stdout).not.toContain('long-boolean-chain src/guards.ts')

    writeFiles(dir, { 'standards.json': '{"structure": {"booleanChain": {"maxOperands": 6}}}\n' })
    const lowered = runStructure(dir)
    expect(lowered.exitCode).toBe(1)
    expect(lowered.stdout).toContain(
      'long-boolean-chain src/guards.ts: measures 1 and has no baseline entry',
    )
    expect(lowered.stdout).toContain('long-boolean-chain tests/guards.test.ts')

    writeFiles(dir, { 'standards.json': '{"structure": {"booleanChain": {"maxOperands": 11}}}\n' })
    const raised = runStructure(dir)
    expect(raised.exitCode).toBe(2)
    expect(raised.stderr).toContain('sets "booleanChain" to something other than')
  },
  DOWNLOAD_CAP_MS,
)

test(
  'magic-atomic-literal, magic-byte-width and magic-numeric-branch enforce threshold crossing, over-allowance growth, partial shrink, and threshold drop',
  () => {
    const growthDir = join(scratch, 'magic-numbers-growth')
    writeFiles(growthDir, {
      'tsconfig.json': TS_CONFIG,
      'src/state.ts': renderNumericSwitchTs(2),
      'src/atomics.ts': renderAtomicsSitesTs(0),
      'src/views.ts': renderByteWidthSitesTs(0),
    })
    startRepo(growthDir)
    expect(runStructure(growthDir).exitCode).toBe(0)

    // Crossing the 3-literal numeric branch threshold (2 -> 3) and adding raw Atomics or byte-width literals fails unbaselined.
    writeFiles(growthDir, {
      'src/state.ts': renderNumericSwitchTs(3),
      'src/atomics.ts': renderAtomicsSitesTs(2),
      'src/views.ts': renderByteWidthSitesTs(2),
    })
    const unbaselined = runStructure(growthDir)
    expect(unbaselined.exitCode).toBe(1)
    expect(unbaselined.stdout).toContain(
      'magic-numeric-branch src/state.ts: measures 3 and has no baseline entry',
    )
    expect(unbaselined.stdout).toContain(
      'magic-atomic-literal src/atomics.ts: measures 2 and has no baseline entry',
    )
    expect(unbaselined.stdout).toContain(
      'magic-byte-width src/views.ts: measures 2 and has no baseline entry',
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
              key: 'magic-byte-width src/views.ts',
              allowance: 2,
              reason: 'replace raw byte widths with BYTES_PER_ELEMENT',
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

    // Growing above allowance (3 -> 4 for branch, 2 -> 3 for Atomics and byte widths) fails.
    writeFiles(growthDir, {
      'src/state.ts': renderNumericSwitchTs(4),
      'src/atomics.ts': renderAtomicsSitesTs(3),
      'src/views.ts': renderByteWidthSitesTs(3),
    })
    const grown = runStructure(growthDir)
    expect(grown.exitCode).toBe(1)
    expect(grown.stdout).toContain(
      'magic-numeric-branch src/state.ts: measures 4, above its allowance of 3',
    )
    expect(grown.stdout).toContain(
      'magic-atomic-literal src/atomics.ts: measures 3, above its allowance of 2',
    )
    expect(grown.stdout).toContain(
      'magic-byte-width src/views.ts: measures 3, above its allowance of 2',
    )

    // Partial shrink (4 -> 3, 3 -> 2) and threshold drop (3 -> absent, 2 -> absent) ratchet cleanly.
    const shrinkDir = join(scratch, 'magic-numbers-shrink')
    writeFiles(shrinkDir, {
      'tsconfig.json': TS_CONFIG,
      'src/state.ts': renderNumericSwitchTs(4),
      'src/atomics.ts': renderAtomicsSitesTs(3),
      'src/views.ts': renderByteWidthSitesTs(3),
      '.baselines/structure.json': `${JSON.stringify(
        {
          entries: [
            {
              key: 'magic-atomic-literal src/atomics.ts',
              allowance: 3,
              reason: 'replace raw Atomics literals with named state constants',
            },
            {
              key: 'magic-byte-width src/views.ts',
              allowance: 3,
              reason: 'replace raw byte widths with BYTES_PER_ELEMENT',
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
      'src/views.ts': renderByteWidthSitesTs(2),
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
        key: 'magic-byte-width src/views.ts',
        allowance: 2,
        reason: 'replace raw byte widths with BYTES_PER_ELEMENT',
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
      'src/views.ts': renderByteWidthSitesTs(0),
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
  'structurePreflight reports pinned readiness offline and rejects a structure section it would not honor',
  () => {
    const ready = join(scratch, 'preflight-ready')
    initGitRepo(ready)
    expect(structurePreflight(ready)).toContain('structure-lint 0.1.9')
    expect(structurePreflight(ready)).toContain('managed mode, default rules')

    const badProjects = join(scratch, 'preflight-bad-projects')
    writeFiles(badProjects, { 'standards.json': JSON.stringify({ structure: { projects: 1 } }) })
    initGitRepo(badProjects)
    expect(() => structurePreflight(badProjects)).toThrow(
      'sets "projects" to something other than a non-empty list of paths',
    )

    const fileArgDir = join(scratch, 'file-as-scan-dir')
    writeFiles(fileArgDir, { 'src/a.ts': 'export const a = 1\n' })
    initGitRepo(fileArgDir)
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

interface CorpusCase {
  readonly name: string
  readonly standards: string
  readonly projects?: readonly string[]
  readonly ignore?: readonly string[]
  readonly error?: string
  readonly rule?: string
}

function tomlList(items: readonly string[]): string {
  return `[${items.map((item) => JSON.stringify(item)).join(', ')}]`
}

// The Go wrapper runs the same corpus (go/tools/standards_test.go), so both accept and reject the
// same standards.json files and render the same structure-lint config.
const CORPUS = JSON.parse(
  readFileSync(resolve(import.meta.dir, '../go/tools/testdata/standards-corpus.json'), 'utf8'),
) as { readonly cases: readonly CorpusCase[] }

test.each(CORPUS.cases.map((entry) => [entry.name, entry] as const))(
  'standards.json corpus: %s',
  (_name, entry) => {
    const dir = mkdtempSync(join(scratch, 'corpus-'))
    const path = join(dir, 'standards.json')
    writeFileSync(path, entry.standards)
    const render = () => structureConfig(parseStandards(path, readStandardsFile(path))).text
    if (entry.error !== undefined) {
      expect(render).toThrow(entry.error)
      return
    }
    const projects = entry.projects === undefined ? '' : `projects = ${tomlList(entry.projects)}\n`
    const ignore = `ignore = ${tomlList(entry.ignore ?? [])}\n`
    expect(render()).toBe(projects + ignore + (entry.rule ?? ''))
  },
)
