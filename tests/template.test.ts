import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareSemver, parseSemver } from '../src/compatibility.ts'
import { readRecord } from '../src/files.ts'
import {
  REPO_ROOT,
  cleanGitEnv,
  commitTemplateChange,
  createTaggedTemplateRepo,
  ensureCopierBin,
  mustRun,
  packStandardsTarball,
  runAsyncCmd,
  runCmd,
  withPrependedPath,
} from './copier.ts'

const CAP_MS = 180_000
const TEMPLATE_STANDARDS = readFileSync(join(REPO_ROOT, 'template/standards.json.jinja'), 'utf8')

/** The shipped standards.json template with a different minVersion or one more exclude entry. */
function templateStandards(change: {
  readonly minVersion?: string
  readonly exclude?: string
}): string {
  const minVersion = change.minVersion ?? '0.1.2'
  const withVersion = TEMPLATE_STANDARDS.replace(
    '"minVersion": "0.1.2"',
    `"minVersion": "${minVersion}"`,
  )
  if (change.exclude === undefined) return withVersion
  return withVersion.replace('"exclude": [', `"exclude": ["${change.exclude}", `)
}
const scratch = mkdtempSync(join(tmpdir(), 'standards-template-'))
let copierBinDir = ''
let tarball = ''

beforeAll(() => {
  copierBinDir = ensureCopierBin()
  tarball = packStandardsTarball(join(scratch, 'pack'))
}, CAP_MS)

afterAll(() => {
  runCmd(['chmod', '-R', 'u+w', scratch], REPO_ROOT, cleanGitEnv())
  rmSync(scratch, { recursive: true, force: true })
}, CAP_MS)

function copierEnv(): Record<string, string> {
  return withPrependedPath(copierBinDir, cleanGitEnv())
}

interface Combination {
  readonly label: string
  readonly data: Readonly<Record<string, string>>
  readonly expectFiles: readonly string[]
  readonly expectAbsent: readonly string[]
}

const COMBINATIONS: readonly Combination[] = [
  {
    label: 'bun library public with hooks',
    data: {
      name: 'sample-bun-lib',
      ts_runtime: 'bun',
      react: 'false',
      surface: 'library',
      visibility: 'public',
      hooks: 'true',
    },
    expectFiles: [
      'standards.json',
      '.copier-answers.yml',
      'tsconfig.build.json',
      '.github/workflows/ci.yml',
      'lefthook.yml',
      'test/pack.test.ts',
    ],
    expectAbsent: ['src/cli.ts', 'src/main.ts'],
  },
  {
    label: 'nodenext library public with hooks',
    data: {
      name: 'sample-node-lib',
      ts_runtime: 'nodenext',
      react: 'false',
      surface: 'library',
      visibility: 'public',
      hooks: 'true',
    },
    expectFiles: ['tsconfig.build.json', '.github/workflows/ci.yml', 'test/pack.test.ts'],
    expectAbsent: ['src/main.ts'],
  },
  {
    label: 'dom react library private without hooks',
    data: {
      name: 'sample-react-lib',
      ts_runtime: 'dom',
      react: 'true',
      surface: 'library',
      visibility: 'private',
      hooks: 'false',
    },
    expectFiles: [
      'src/index.tsx',
      'test/index.test.tsx',
      'test/pack.test.ts',
      'tsconfig.build.json',
    ],
    expectAbsent: ['.github', 'lefthook.yml'],
  },
  {
    label: 'bun cli public without hooks',
    data: {
      name: 'sample-cli',
      ts_runtime: 'bun',
      react: 'false',
      surface: 'cli',
      visibility: 'public',
      hooks: 'false',
    },
    expectFiles: ['src/cli.ts', 'test/cli.test.ts', '.github/workflows/ci.yml'],
    expectAbsent: ['lefthook.yml', 'tsconfig.build.json', 'test/pack.test.ts'],
  },
  {
    label: 'bun react cli public without hooks',
    data: {
      name: 'sample-react-cli',
      ts_runtime: 'bun',
      react: 'true',
      surface: 'cli',
      visibility: 'public',
      hooks: 'false',
    },
    expectFiles: ['src/cli.tsx', 'test/cli.test.tsx', '.github/workflows/ci.yml'],
    expectAbsent: ['lefthook.yml', 'tsconfig.build.json', 'test/pack.test.ts'],
  },
  {
    label: 'dom web private without hooks',
    data: {
      name: 'sample-web',
      ts_runtime: 'dom',
      react: 'false',
      surface: 'web',
      visibility: 'private',
      hooks: 'false',
    },
    expectFiles: ['src/main.ts', 'test/main.test.ts'],
    expectAbsent: ['.github', 'lefthook.yml', 'tsconfig.build.json', 'test/pack.test.ts'],
  },
  {
    label: 'dom react web public with hooks',
    data: {
      name: 'sample-react-web',
      ts_runtime: 'dom',
      react: 'true',
      surface: 'web',
      visibility: 'public',
      hooks: 'true',
    },
    expectFiles: ['src/main.tsx', 'test/main.test.tsx', '.github/workflows/ci.yml'],
    expectAbsent: ['tsconfig.build.json', 'src/index.ts', 'test/pack.test.ts'],
  },
  {
    label: 'nodenext service private with hooks',
    data: {
      name: 'sample-private-svc',
      ts_runtime: 'nodenext',
      react: 'false',
      surface: 'service',
      visibility: 'private',
      hooks: 'true',
    },
    expectFiles: ['src/main.ts', 'test/main.test.ts', 'lefthook.yml'],
    expectAbsent: ['.github', 'tsconfig.build.json', 'test/pack.test.ts'],
  },
  {
    label: 'nodenext react service private with hooks',
    data: {
      name: 'sample-react-svc',
      ts_runtime: 'nodenext',
      react: 'true',
      surface: 'service',
      visibility: 'private',
      hooks: 'true',
    },
    expectFiles: ['src/main.tsx', 'test/main.test.tsx', 'lefthook.yml'],
    expectAbsent: ['.github', 'tsconfig.build.json', 'test/pack.test.ts'],
  },
]

function renderCombination(
  templateRepo: string,
  targetDir: string,
  data: Readonly<Record<string, string>>,
  vcsRef: string,
  includeTarballOverride = true,
): void {
  const args = ['copier', 'copy', '--defaults', '--vcs-ref', vcsRef]
  const base: Record<string, string> = includeTarballOverride
    ? { languages: '["ts"]', standards_package: `file:${tarball}` }
    : { languages: '["ts"]' }
  const merged: Record<string, string> = { ...base, ...data }
  for (const [key, value] of Object.entries(merged)) {
    args.push('--data', `${key}=${value}`)
  }
  args.push(templateRepo, targetDir)
  mustRun(args, scratch, copierEnv())
}

function findDanglingSymlinks(root: string): string[] {
  const dangling: string[] = []
  walkDir(root, root, dangling)
  return dangling
}

function walkDir(root: string, current: string, dangling: string[]): void {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue
    const full = join(current, entry.name)
    if (entry.isSymbolicLink()) {
      recordIfDangling(root, full, dangling)
      continue
    }
    if (entry.isDirectory()) walkDir(root, full, dangling)
  }
}

function recordIfDangling(root: string, full: string, dangling: string[]): void {
  if (!existsSync(full)) dangling.push(full.slice(root.length + 1))
}

describe('Template source tree integrity', () => {
  test('template/CLAUDE.md resolves cleanly on disk and the repository has no dangling symlinks', () => {
    const templateClaude = join(REPO_ROOT, 'template/CLAUDE.md')
    expect(lstatSync(templateClaude).isSymbolicLink()).toBe(true)
    expect(readlinkSync(templateClaude)).toBe('AGENTS.md')
    expect(statSync(templateClaude).isFile()).toBe(true)
    expect(findDanglingSymlinks(REPO_ROOT)).toEqual([])
    expect(readFileSync(join(REPO_ROOT, 'go/.golangci.yml'), 'utf8')).toBe(
      readFileSync(join(REPO_ROOT, 'template/.golangci.yml'), 'utf8'),
    )
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      readonly version: string
    }
    const escapedVersion = pkg.version.replaceAll('.', '\\.')
    const copierYaml = readFileSync(join(REPO_ROOT, 'copier.yml'), 'utf8')
    expect(copierYaml).toMatch(
      new RegExp(`standards_package:[\\s\\S]*?default:\\s*'${escapedVersion}'`),
    )
    expect(copierYaml).toMatch(
      new RegExp(`standards_go_version:[\\s\\S]*?default:\\s*'${escapedVersion}'`),
    )
    const ciTemplate = readFileSync(
      join(REPO_ROOT, 'template/.github/workflows/ci.yml.jinja'),
      'utf8',
    )
    expect(ciTemplate).toContain(`else 'v${pkg.version}'`)
  })

  test(
    'copier.yml validates Go package identifiers and module paths and derives valid packages for scoped names',
    () => {
      for (const badName of ['123tool', 'map', 'main']) {
        const dir = join(scratch, `bad-go-pkg-${badName}`)
        const failed = runCmd(
          [
            'copier',
            'copy',
            '--defaults',
            '--vcs-ref',
            'HEAD',
            '--data',
            'languages=["go"]',
            '--data',
            'surface=library',
            '--data',
            `name=${badName}`,
            REPO_ROOT,
            dir,
          ],
          scratch,
          copierEnv(),
        )
        expect(failed.exitCode).not.toBe(0)
        expect(failed.output).toContain('Go library package identifier')
      }

      for (const badModule of [
        'example.com/repo@invalid',
        'example.com/repo.',
        'example.com/.hidden',
        'example.com/con',
        'example.com/LPT1.foo',
        'con.example/repo',
      ]) {
        const badMod = runCmd(
          [
            'copier',
            'copy',
            '--defaults',
            '--vcs-ref',
            'HEAD',
            '--data',
            'languages=["go"]',
            '--data',
            'name=goodpkg',
            '--data',
            `go_module=${badModule}`,
            REPO_ROOT,
            join(scratch, `bad-go-mod-${badModule.replace(/[^a-z0-9]/gi, '_')}`),
          ],
          scratch,
          copierEnv(),
        )
        expect(badMod.exitCode).not.toBe(0)
        expect(badMod.output).toContain('valid Go module path')
      }

      // Non-reserved names like com0 remain valid Go module paths.
      renderCombination(
        REPO_ROOT,
        join(scratch, 'valid-go-mod-com0'),
        {
          name: 'goodpkg',
          languages: '["go"]',
          go_module: 'example.com/com0',
          surface: 'library',
          visibility: 'public',
          hooks: 'false',
          standards_go_replace: join(REPO_ROOT, 'go'),
        },
        'HEAD',
        false,
      )

      // Rendered Go lefthook pre-commit command fails on syntax-broken Go files and passes on valid ones.
      const hookDir = join(scratch, 'go-lefthook-check')
      renderCombination(
        REPO_ROOT,
        hookDir,
        {
          name: 'hook-demo',
          languages: '["go"]',
          go_module: 'example.com/hook-demo',
          surface: 'library',
          visibility: 'public',
          hooks: 'true',
          standards_go_replace: join(REPO_ROOT, 'go'),
        },
        'HEAD',
        false,
      )
      const lefthook = readFileSync(join(hookDir, 'lefthook.yml'), 'utf8')
      const gofmtLine = lefthook
        .split('\n')
        .find((line) => line.trimStart().startsWith('run:') && line.includes('gofmt'))
      expect(gofmtLine).toBeDefined()
      const hookCmd = (gofmtLine ?? '').replace(/^\s*run:\s*/, '')
      const validHook = runCmd(
        ['bash', '-euo', 'pipefail', '-c', hookCmd.replace('{staged_files}', 'lib.go')],
        hookDir,
        copierEnv(),
      )
      expect(validHook.exitCode).toBe(0)
      writeFileSync(join(hookDir, 'broken.go'), 'package hookdemo\nfunc {\n')
      const brokenHook = runCmd(
        ['bash', '-euo', 'pipefail', '-c', hookCmd.replace('{staged_files}', 'broken.go')],
        hookDir,
        copierEnv(),
      )
      expect(brokenHook.exitCode).not.toBe(0)

      const mixedTarballDir = join(scratch, 'mixed-tarball-gomod')
      renderCombination(
        REPO_ROOT,
        mixedTarballDir,
        {
          name: 'mixed-tarball',
          languages: '["ts", "go"]',
          go_module: 'example.com/mixed-tarball',
          surface: 'library',
          visibility: 'public',
          hooks: 'false',
        },
        'HEAD',
      )
      const goMod = readFileSync(join(mixedTarballDir, 'go.mod'), 'utf8')
      expect(goMod).toMatch(/require github\.com\/ShaulLavo\/standards\/go v\d+\.\d+\.\d+/)
      expect(goMod).not.toContain('vfile:')

      const scopedDir = join(scratch, 'scoped-go-lib')
      renderCombination(
        REPO_ROOT,
        scopedDir,
        {
          name: '@scope/sample-go',
          languages: '["go"]',
          surface: 'library',
          visibility: 'public',
          hooks: 'false',
          standards_go_replace: join(REPO_ROOT, 'go'),
        },
        'HEAD',
        false,
      )
      expect(readFileSync(join(scopedDir, 'lib.go'), 'utf8')).toContain('package samplego')
      expect(readFileSync(join(scopedDir, 'go.mod'), 'utf8')).toContain(
        'module github.com/ShaulLavo/sample-go',
      )
      mustRun(['git', 'init', '-q'], scopedDir, cleanGitEnv())
      const check = runCmd(['./scripts/check.sh'], scopedDir, copierEnv())
      expect({ exitCode: check.exitCode, output: check.output }).toMatchObject({ exitCode: 0 })
    },
    CAP_MS,
  )

  test(
    'rust-only library and cli render minimal standards wrapper, pass bun run check, and catch unused deps',
    () => {
      const unusedDepDir = join(scratch, 'unused-local-dep')
      mkdirSync(join(unusedDepDir, 'src'), { recursive: true })
      writeFileSync(
        join(unusedDepDir, 'Cargo.toml'),
        '[package]\nname = "unused_local_dep"\nversion = "0.1.0"\nedition = "2024"\n',
      )
      writeFileSync(join(unusedDepDir, 'src/lib.rs'), 'pub fn value() -> u32 {\n    1\n}\n')

      for (const surface of ['library', 'cli'] as const) {
        const dir = join(scratch, `combo-rust-${surface}`)
        renderCombination(
          REPO_ROOT,
          dir,
          {
            name: `sample-rust-${surface}`,
            languages: '["rust"]',
            surface,
            visibility: 'public',
            hooks: 'true',
          },
          'HEAD',
        )
        expect(existsSync(join(dir, 'Cargo.toml'))).toBe(true)
        expect(existsSync(join(dir, 'rustfmt.toml'))).toBe(true)
        expect(existsSync(join(dir, 'clippy.toml'))).toBe(true)
        expect(existsSync(join(dir, 'package.json'))).toBe(true)
        expect(existsSync(join(dir, 'standards.json'))).toBe(true)
        expect(existsSync(join(dir, 'scripts/check.sh'))).toBe(false)
        expect(existsSync(join(dir, '.golangci.yml'))).toBe(false)
        expect(existsSync(join(dir, surface === 'cli' ? 'src/main.rs' : 'src/lib.rs'))).toBe(true)
        expect(existsSync(join(dir, surface === 'cli' ? 'src/lib.rs' : 'src/main.rs'))).toBe(false)
        const ci = readFileSync(join(dir, '.github/workflows/ci.yml'), 'utf8')
        expect(ci).toContain('toolchains: bun node rust')
        expect(ci).toContain('pull-requests: write')
        expect(ci).toContain('comment: true')
        expect(ci).not.toContain('command: ./scripts/check.sh')
        mustRun(['git', 'init', '-q'], dir, cleanGitEnv())
        mustRun(['bun', 'install'], dir, copierEnv())
        mustRun(['cargo', 'generate-lockfile'], dir, copierEnv())
        const check = runCmd(['bun', 'run', 'check'], dir, copierEnv())
        expect({ exitCode: check.exitCode, output: check.output }).toMatchObject({ exitCode: 0 })
        expect(check.output).toContain('standards rust:')

        if (surface === 'library') {
          const cargoTomlPath = join(dir, 'Cargo.toml')
          const updatedToml = `${readFileSync(cargoTomlPath, 'utf8')}\n[dependencies]\nunused_local_dep = { path = ${JSON.stringify(unusedDepDir)} }\n`
          writeFileSync(cargoTomlPath, updatedToml)
          mustRun(['cargo', 'generate-lockfile'], dir, copierEnv())
          const withUnused = runCmd(['bun', 'run', 'check'], dir, copierEnv())
          expect(withUnused.exitCode).toBe(1)
          expect(withUnused.output).toContain('unused_local_dep')
        }
      }
    },
    CAP_MS,
  )

  test(
    'copier.yml rejects reserved Rust binary target names and renders TOML-safe non-BMP descriptions',
    () => {
      for (const surface of ['cli', 'service'] as const) {
        for (const reserved of ['build', 'deps', 'examples', 'incremental']) {
          const dir = join(scratch, `bad-rust-bin-${surface}-${reserved}`)
          const failed = runCmd(
            [
              'copier',
              'copy',
              '--defaults',
              '--vcs-ref',
              'HEAD',
              '--data',
              'languages=["rust"]',
              '--data',
              `surface=${surface}`,
              '--data',
              `name=${reserved}`,
              REPO_ROOT,
              dir,
            ],
            scratch,
            copierEnv(),
          )
          expect(failed.exitCode).not.toBe(0)
          expect(failed.output).toContain('valid Cargo crate name')
        }
      }

      const keywordFailed = runCmd(
        [
          'copier',
          'copy',
          '--defaults',
          '--vcs-ref',
          'HEAD',
          '--data',
          'languages=["rust"]',
          '--data',
          'surface=library',
          '--data',
          'name=match',
          REPO_ROOT,
          join(scratch, 'bad-rust-keyword'),
        ],
        scratch,
        copierEnv(),
      )
      expect(keywordFailed.exitCode).not.toBe(0)
      expect(keywordFailed.output).toContain('valid Cargo crate name')

      const specialDesc = 'Rust 🦀 "quoted" \\ path\tcol\nnext line'
      const tomlDir = join(scratch, 'rust-toml-escaping')
      renderCombination(
        REPO_ROOT,
        tomlDir,
        {
          name: 'toml-escape-demo',
          description: specialDesc,
          languages: '["rust"]',
          surface: 'library',
          visibility: 'private',
          hooks: 'false',
        },
        'HEAD',
      )
      const parsedToml = Bun.TOML.parse(readFileSync(join(tomlDir, 'Cargo.toml'), 'utf8')) as {
        readonly package: { readonly description: string }
      }
      expect(parsedToml.package.description).toBe(specialDesc)
      mustRun(['git', 'init', '-q'], tomlDir, cleanGitEnv())
      mustRun(['bun', 'install'], tomlDir, copierEnv())
      mustRun(['cargo', 'generate-lockfile'], tomlDir, copierEnv())
      const check = runCmd(['bun', 'run', 'check'], tomlDir, copierEnv())
      expect({ exitCode: check.exitCode, output: check.output }).toMatchObject({ exitCode: 0 })
    },
    CAP_MS,
  )

  test(
    'mixed ts+rust template renders both ecosystems and passes bun run check (including standards rust)',
    () => {
      const dir = join(scratch, 'combo-ts-rust')
      renderCombination(
        REPO_ROOT,
        dir,
        {
          name: 'sample-ts-rust',
          languages: '["ts", "rust"]',
          ts_runtime: 'bun',
          react: 'false',
          surface: 'library',
          visibility: 'public',
          hooks: 'true',
        },
        'HEAD',
      )
      expect(existsSync(join(dir, 'package.json'))).toBe(true)
      expect(existsSync(join(dir, 'Cargo.toml'))).toBe(true)
      expect(existsSync(join(dir, 'rustfmt.toml'))).toBe(true)
      expect(existsSync(join(dir, 'clippy.toml'))).toBe(true)
      expect(existsSync(join(dir, 'src/index.ts'))).toBe(true)
      expect(existsSync(join(dir, 'src/lib.rs'))).toBe(true)
      expect(existsSync(join(dir, 'scripts/check.sh'))).toBe(false)
      const ci = readFileSync(join(dir, '.github/workflows/ci.yml'), 'utf8')
      expect(ci).toContain('toolchains: bun node rust')
      mustRun(['git', 'init', '-q'], dir, cleanGitEnv())
      mustRun(['cargo', 'generate-lockfile'], dir, copierEnv())
      mustRun(['bun', 'install'], dir, copierEnv())
      const check = runCmd(['bun', 'run', 'check'], dir, copierEnv())
      expect({ exitCode: check.exitCode, output: check.output }).toMatchObject({ exitCode: 0 })
      expect(check.output).toContain('standards rust:')
    },
    CAP_MS,
  )

  test(
    'copier.yml validator rejects invalid npm package names',
    () => {
      const dir = join(scratch, 'bad-copier-name')
      const failed = runCmd(
        [
          'copier',
          'copy',
          '--defaults',
          '--vcs-ref',
          'HEAD',
          '--data',
          'languages=["ts"]',
          '--data',
          'name=Invalid Name',
          REPO_ROOT,
          dir,
        ],
        scratch,
        copierEnv(),
      )
      expect(failed.exitCode).not.toBe(0)
      expect(failed.output).toContain('valid new npm package name')
    },
    CAP_MS,
  )
})

function initAndCheckTs(dir: string): void {
  mustRun(['git', 'init', '-q'], dir, cleanGitEnv())
  mustRun(['bun', 'install'], dir, copierEnv())
  const check = runCmd(['bun', 'run', 'check'], dir, copierEnv())
  expect({ exitCode: check.exitCode, output: check.output }).toMatchObject({ exitCode: 0 })
}

describe('Copier template rendering (no Git history)', () => {
  for (const combo of COMBINATIONS) {
    test(
      `${combo.label} renders and passes bun run check with zero commits`,
      () => {
        const dir = join(scratch, `combo-${combo.data.name}`)
        renderCombination(REPO_ROOT, dir, combo.data, 'HEAD')
        for (const file of combo.expectFiles) {
          expect(existsSync(join(dir, file))).toBe(true)
        }
        for (const file of combo.expectAbsent) {
          expect(existsSync(join(dir, file))).toBe(false)
        }
        // CLAUDE.md must be a real symlink pointing to AGENTS.md.
        expect(lstatSync(join(dir, 'CLAUDE.md')).isSymbolicLink()).toBe(true)
        expect(readlinkSync(join(dir, 'CLAUDE.md'))).toBe('AGENTS.md')
        expect(statSync(join(dir, 'CLAUDE.md')).isFile()).toBe(true)
        if (combo.data.visibility === 'public') {
          const ci = readFileSync(join(dir, '.github/workflows/ci.yml'), 'utf8')
          expect(ci).toMatch(
            /uses:\s+ShaulLavo\/standards\/\.github\/workflows\/check\.yml@[0-9a-f]{40}\s+#\s+v\d+\.\d+\.\d+/,
          )
        }
        if (combo.data.visibility === 'private') {
          expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toContain(
            'GitHub Actions is disabled',
          )
        }
        // Fresh Git work tree with ZERO commits (no history, no origin/main, no HEAD).
        initAndCheckTs(dir)
      },
      CAP_MS,
    )
  }

  test(
    'go-only library and cli render without TS files and pass ./scripts/check.sh with zero commits',
    () => {
      for (const surface of ['library', 'cli'] as const) {
        const dir = join(scratch, `combo-go-${surface}`)
        renderCombination(
          REPO_ROOT,
          dir,
          {
            name: `sample-go-${surface}`,
            languages: '["go"]',
            go_module: `example.com/sample-go-${surface}`,
            surface,
            visibility: 'public',
            hooks: 'false',
            standards_go_replace: join(REPO_ROOT, 'go'),
          },
          'HEAD',
          false,
        )
        expect(existsSync(join(dir, '.golangci.yml'))).toBe(true)
        expect(existsSync(join(dir, 'go.mod'))).toBe(true)
        expect(existsSync(join(dir, 'scripts/check.sh'))).toBe(true)
        expect(existsSync(join(dir, 'package.json'))).toBe(false)
        // checkgate structure reads standards.json; with no npm package there is no schema to point at.
        expect(Object.keys(readRecord(join(dir, 'standards.json')))).toEqual([])
        expect(existsSync(join(dir, surface === 'cli' ? 'main.go' : 'lib.go'))).toBe(true)
        const ci = readFileSync(join(dir, '.github/workflows/ci.yml'), 'utf8')
        expect(ci).toContain('toolchains: go')
        expect(ci).toContain('command: ./scripts/check.sh')
        mustRun(['git', 'init', '-q'], dir, cleanGitEnv())
        const check = runCmd(['./scripts/check.sh'], dir, copierEnv())
        expect({ exitCode: check.exitCode, output: check.output }).toMatchObject({ exitCode: 0 })
        expect(check.output).toContain(
          'checkgate structure: structure-lint 0.1.8 checked 1 file, no findings.',
        )
      }
    },
    CAP_MS,
  )

  test(
    'go-only starter without replace passes local go mod tidy and CI go mod download all against a module proxy',
    () => {
      const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
        readonly version: string
      }
      const goVersion = `v${manifest.version}`
      const proxyRoot = join(scratch, 'go-proxy')
      const modDir = join(proxyRoot, 'github.com/!shaul!lavo/standards/go/@v')
      mkdirSync(modDir, { recursive: true })
      cpSync(join(REPO_ROOT, 'go/go.mod'), join(modDir, `${goVersion}.mod`))
      writeFileSync(
        join(modDir, `${goVersion}.info`),
        JSON.stringify({ Version: goVersion, Time: '2026-12-06T00:00:00Z' }) + '\n',
      )
      writeFileSync(join(modDir, 'list'), `${goVersion}\n`)
      mustRun(
        [
          'python3',
          '-c',
          [
            'import os, sys, zipfile',
            'root, out, prefix = sys.argv[1], sys.argv[2], sys.argv[3]',
            'with zipfile.ZipFile(out, "w") as zf:',
            '  for dp, _, files in os.walk(root):',
            '    for f in sorted(files):',
            '      full = os.path.join(dp, f)',
            '      zf.write(full, f"{prefix}/{os.path.relpath(full, root)}")',
          ].join('\n'),
          join(REPO_ROOT, 'go'),
          join(modDir, `${goVersion}.zip`),
          `github.com/ShaulLavo/standards/go@${goVersion}`,
        ],
        scratch,
        copierEnv(),
      )

      const proxyEnv = (cacheName: string): Record<string, string> => ({
        ...copierEnv(),
        GOPROXY: `file://${proxyRoot}`,
        GOSUMDB: 'off',
        GOMODCACHE: join(scratch, cacheName),
      })

      const localDir = join(scratch, 'proxy-go-local')
      renderCombination(
        REPO_ROOT,
        localDir,
        {
          name: 'proxy-local',
          languages: '["go"]',
          go_module: 'example.com/proxy-local',
          surface: 'library',
          visibility: 'public',
          hooks: 'false',
        },
        'HEAD',
        false,
      )
      const localEnv = proxyEnv('gomodcache-local')
      mustRun(['git', 'init', '-q'], localDir, cleanGitEnv())
      mustRun(['go', 'mod', 'tidy'], localDir, localEnv)
      const localCheck = runCmd(['./scripts/check.sh'], localDir, localEnv)
      expect({ exitCode: localCheck.exitCode, output: localCheck.output }).toMatchObject({
        exitCode: 0,
      })

      const ciDir = join(scratch, 'proxy-go-ci')
      renderCombination(
        REPO_ROOT,
        ciDir,
        {
          name: 'proxy-ci',
          languages: '["go"]',
          go_module: 'example.com/proxy-ci',
          surface: 'cli',
          visibility: 'public',
          hooks: 'false',
        },
        'HEAD',
        false,
      )
      const ciEnv = proxyEnv('gomodcache-ci')
      mustRun(['git', 'init', '-q'], ciDir, cleanGitEnv())
      mustRun(['go', 'mod', 'download', 'all'], ciDir, ciEnv)
      const ciCheck = runCmd(['./scripts/check.sh'], ciDir, ciEnv)
      expect({ exitCode: ciCheck.exitCode, output: ciCheck.output }).toMatchObject({
        exitCode: 0,
      })

      // Mixed TS+Go starter with npm file: tarball override still resolves its Go pin cleanly against the proxy.
      const mixedDir = join(scratch, 'proxy-mixed-tarball')
      renderCombination(
        REPO_ROOT,
        mixedDir,
        {
          name: 'proxy-mixed',
          languages: '["ts", "go"]',
          go_module: 'example.com/proxy-mixed',
          surface: 'library',
          visibility: 'public',
          hooks: 'false',
        },
        'HEAD',
      )
      expect(readFileSync(join(mixedDir, 'go.mod'), 'utf8')).toContain(
        `require github.com/ShaulLavo/standards/go ${goVersion}`,
      )
      const mixedEnv = proxyEnv('gomodcache-mixed')
      mustRun(['git', 'init', '-q'], mixedDir, cleanGitEnv())
      mustRun(['go', 'mod', 'tidy'], mixedDir, mixedEnv)
      const mixedCheck = runCmd(['./scripts/check.sh'], mixedDir, mixedEnv)
      expect({ exitCode: mixedCheck.exitCode, output: mixedCheck.output }).toMatchObject({
        exitCode: 0,
      })
    },
    CAP_MS,
  )

  test(
    'mixed ts and go project renders both toolchains and passes bun run check with zero commits',
    () => {
      const dir = join(scratch, 'combo-ts-go')
      renderCombination(
        REPO_ROOT,
        dir,
        {
          name: 'sample-ts-go',
          languages: '["ts", "go"]',
          go_module: 'example.com/sample-ts-go',
          ts_runtime: 'bun',
          react: 'false',
          surface: 'cli',
          visibility: 'public',
          hooks: 'false',
          standards_go_replace: join(REPO_ROOT, 'go'),
        },
        'HEAD',
      )
      expect(existsSync(join(dir, '.golangci.yml'))).toBe(true)
      expect(existsSync(join(dir, 'go.mod'))).toBe(true)
      expect(existsSync(join(dir, 'package.json'))).toBe(true)
      expect(existsSync(join(dir, 'standards.json'))).toBe(true)
      const ci = readFileSync(join(dir, '.github/workflows/ci.yml'), 'utf8')
      expect(ci).toContain('toolchains: bun node go')
      initAndCheckTs(dir)
    },
    CAP_MS,
  )

  async function startMockNpmRegistry(
    tgzPath: string,
    manifest: Readonly<Record<string, unknown>>,
  ): Promise<{ readonly port: number; readonly close: () => void }> {
    const version = String(manifest.version)
    const tgzBytes = readFileSync(tgzPath)
    const shasum = createHash('sha1').update(tgzBytes).digest('hex')
    const integrity = `sha512-${createHash('sha512').update(tgzBytes).digest('base64')}`
    const server = createServer((req, res) => {
      const url = req.url ?? '/'
      if (url === `/shaulavo-standards-${version}.tgz`) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(tgzBytes)
        return
      }
      if (url === '/@shaulavo%2fstandards' || url === '/@shaulavo/standards') {
        const addr = server.address()
        const port = typeof addr === 'object' && addr ? addr.port : 0
        const packument = {
          name: '@shaulavo/standards',
          'dist-tags': { latest: version },
          versions: {
            [version]: {
              ...manifest,
              dist: {
                tarball: `http://127.0.0.1:${port}/shaulavo-standards-${version}.tgz`,
                shasum,
                integrity,
              },
            },
          },
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(packument))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise<void>((resolveListen) => {
      server.listen(0, '127.0.0.1', resolveListen)
    })
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    return { port, close: () => server.close() }
  }

  async function initAndInstallFromRegistry(
    dir: string,
    bunfigPath: string,
    env: Record<string, string>,
  ): Promise<void> {
    mustRun(['git', 'init', '-q'], dir, env)
    const installed = await runAsyncCmd(
      ['bun', 'install', `--config=${bunfigPath}`, '--no-cache'],
      dir,
      env,
    )
    expect({ exitCode: installed.exitCode, output: installed.output }).toMatchObject({
      exitCode: 0,
    })
  }

  function assertUnreleasedRustDefaultsRejected(
    rustCases: readonly { readonly slug: string; readonly languages: string }[],
  ): void {
    for (const item of rustCases) {
      const dir = join(scratch, `combo-unreleased-${item.slug}`)
      const rejected = runCmd(
        [
          'copier',
          'copy',
          '--defaults',
          '--vcs-ref',
          'HEAD',
          '--data',
          `name=sample-${item.slug}`,
          '--data',
          `languages=${item.languages}`,
          REPO_ROOT,
          dir,
        ],
        scratch,
        copierEnv(),
      )
      expect(rejected.exitCode).not.toBe(0)
      expect(rejected.output).toContain('Rust templates require @shaulavo/standards >= 0.2.2')
      expect(existsSync(dir)).toBe(false)
    }
    const newTarget = join(scratch, 'unreleased-new-rust')
    const rejectedNew = runCmd(
      [
        'node',
        join(REPO_ROOT, 'dist/cli.js'),
        'new',
        newTarget,
        '--preset',
        'rust-library',
        '--template',
        REPO_ROOT,
        '--vcs-ref',
        'HEAD',
      ],
      scratch,
      copierEnv(),
    )
    expect(rejectedNew.exitCode).toBe(2)
    expect(rejectedNew.stderr).toContain(
      'preset "rust-library" requires @shaulavo/standards >= 0.2.2',
    )
    expect(rejectedNew.stderr).toContain('--template <checkout> --vcs-ref HEAD')
    expect(existsSync(newTarget)).toBe(false)

    // Passing only --package file:<tarball> without a Rust-capable template ref also fails closed.
    const tarballOnlyTarget = join(scratch, 'unreleased-new-rust-tarball-only')
    const tarballOnlyRun = runCmd(
      [
        'node',
        join(REPO_ROOT, 'dist/cli.js'),
        'new',
        tarballOnlyTarget,
        '--preset',
        'rust-library',
        '--package',
        `file:${tarball}`,
      ],
      scratch,
      copierEnv(),
    )
    expect(tarballOnlyRun.exitCode).toBe(2)
    expect(tarballOnlyRun.stderr).toContain('requires a template ref >= v0.2.2')
    expect(existsSync(tarballOnlyTarget)).toBe(false)
  }

  test(
    'registry-style copies with no package override install the current package version and gate unpublished Rust defaults cleanly',
    async () => {
      const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as Record<
        string,
        unknown
      >
      const version = String(manifest.version)
      const parsedVersion = parseSemver(version)
      const rustMin = parseSemver('0.2.2')
      const rustReleased =
        parsedVersion !== undefined &&
        rustMin !== undefined &&
        compareSemver(parsedVersion, rustMin) >= 0

      // Equivalent < 0.2.2, unpinned, malformed, and out-of-range registry specs are always rejected for Rust templates.
      const badSpecs: readonly string[] = [
        '0.2.1',
        'v0.2.1',
        'latest',
        '0.2.2-rc.1',
        '0.2.2+bad build',
        '0.2.2+build ',
        '0.2.2+',
        '00.2.2',
        '0.3.0-01',
        '0.2.2٢',
        '0.3.0-1١',
        '9007199254740992.0.0',
        `0.2.2+${'a'.repeat(251)}`,
      ]
      for (const [index, badSpec] of badSpecs.entries()) {
        const oldSpecDir = join(scratch, `rust-old-spec-${index}`)
        const oldSpecRun = runCmd(
          [
            'copier',
            'copy',
            '--defaults',
            '--vcs-ref',
            'HEAD',
            '--data',
            'name=old-spec-rust',
            '--data',
            'languages=["ts", "rust"]',
            '--data',
            `standards_package=${badSpec}`,
            REPO_ROOT,
            oldSpecDir,
          ],
          scratch,
          copierEnv(),
        )
        expect(oldSpecRun.exitCode).not.toBe(0)
        expect(oldSpecRun.output).toContain('Rust templates require @shaulavo/standards >= 0.2.2')
        expect(existsSync(oldSpecDir)).toBe(false)

        const badCliTarget = join(scratch, `rust-cli-bad-${index}`)
        const badCliRun = runCmd(
          [
            'node',
            join(REPO_ROOT, 'dist/cli.js'),
            'new',
            badCliTarget,
            '--preset',
            'rust-library',
            '--template',
            REPO_ROOT,
            '--vcs-ref',
            'HEAD',
            '--package',
            badSpec,
          ],
          scratch,
          copierEnv(),
        )
        expect(badCliRun.exitCode).toBe(2)
        expect(badCliRun.stderr).toContain(
          'preset "rust-library" requires @shaulavo/standards >= 0.2.2',
        )
        expect(existsSync(badCliTarget)).toBe(false)
      }

      const registry = await startMockNpmRegistry(tarball, manifest)
      try {
        const bunfigPath = join(scratch, 'registry-bunfig.toml')
        const bunfigContent = `[install.scopes]\n"@shaulavo" = "http://127.0.0.1:${registry.port}/"\n`
        writeFileSync(bunfigPath, bunfigContent)
        const env: Record<string, string> = {
          ...copierEnv(),
          BUN_INSTALL_CACHE_DIR: join(scratch, 'registry-bun-cache'),
        }

        // 1. Default TS copy.
        const tsDir = join(scratch, 'combo-registry-copy')
        renderCombination(
          REPO_ROOT,
          tsDir,
          {
            name: 'sample-registry-copy',
            ts_runtime: 'bun',
            react: 'false',
            surface: 'cli',
            visibility: 'public',
            hooks: 'true',
          },
          'HEAD',
          false,
        )
        const renderedPkg = JSON.parse(readFileSync(join(tsDir, 'package.json'), 'utf8')) as {
          readonly devDependencies: Record<string, string>
        }
        expect(renderedPkg.devDependencies['@shaulavo/standards']).toBe(version)

        const renderedStandards = readRecord(join(tsDir, 'standards.json'))
        expect(renderedStandards.minVersion).toBe('0.1.2')

        const ci = readFileSync(join(tsDir, '.github/workflows/ci.yml'), 'utf8')
        const escapedVersion = version.replaceAll('.', '\\.')
        expect(ci).toMatch(
          new RegExp(
            `uses:\\s+ShaulLavo/standards/\\.github/workflows/check\\.yml@[0-9a-f]{40}\\s+#\\s+v${escapedVersion}`,
          ),
        )
        expect(ci).toContain('pull-requests: write')
        expect(ci).toContain('comment: true')

        await initAndInstallFromRegistry(tsDir, bunfigPath, env)
        const tsCheck = await runAsyncCmd(['bun', 'run', 'check'], tsDir, env)
        expect({ exitCode: tsCheck.exitCode, output: tsCheck.output }).toMatchObject({
          exitCode: 0,
        })

        // 2. Default Rust-only, TS+Rust, and `standards new --preset rust-library`:
        //    before 0.2.2 is cut, fail closed before creating a broken starter; once >= 0.2.2,
        //    install the unmodified current package tarball and pass `bun run check`.
        const rustCases: readonly { readonly slug: string; readonly languages: string }[] = [
          { slug: 'rust-only', languages: '["rust"]' },
          { slug: 'ts-rust', languages: '["ts", "rust"]' },
        ]
        if (!rustReleased) {
          assertUnreleasedRustDefaultsRejected(rustCases)
          return
        }

        for (const item of rustCases) {
          const dir = join(scratch, `combo-registry-${item.slug}`)
          renderCombination(
            REPO_ROOT,
            dir,
            {
              name: `sample-registry-${item.slug}`,
              languages: item.languages,
              ts_runtime: 'bun',
              react: 'false',
              surface: 'library',
              visibility: 'public',
              hooks: 'false',
            },
            'HEAD',
            false,
          )
          const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
            readonly devDependencies: Record<string, string>
          }
          expect(pkg.devDependencies['@shaulavo/standards']).toBe(version)
          await initAndInstallFromRegistry(dir, bunfigPath, env)
          mustRun(['cargo', 'generate-lockfile'], dir, env)
          const check = await runAsyncCmd(['bun', 'run', 'check'], dir, env)
          expect({ exitCode: check.exitCode, output: check.output }).toMatchObject({ exitCode: 0 })
          expect(check.output).toContain('standards rust:')
        }

        const cliHome = join(scratch, 'registry-new-home')
        mkdirSync(cliHome, { recursive: true })
        writeFileSync(join(cliHome, '.bunfig.toml'), bunfigContent)
        const cliEnv: Record<string, string> = {
          ...env,
          HOME: cliHome,
          XDG_CONFIG_HOME: cliHome,
          CARGO_HOME: process.env.CARGO_HOME ?? join(process.env.HOME ?? '', '.cargo'),
          RUSTUP_HOME: process.env.RUSTUP_HOME ?? join(process.env.HOME ?? '', '.rustup'),
        }
        const newTarget = join(scratch, 'registry-new-rust')
        const created = await runAsyncCmd(
          [
            'node',
            join(REPO_ROOT, 'dist/cli.js'),
            'new',
            newTarget,
            '--preset',
            'rust-library',
            '--template',
            REPO_ROOT,
            '--vcs-ref',
            'HEAD',
          ],
          scratch,
          cliEnv,
        )
        expect({ exitCode: created.exitCode, output: created.output }).toMatchObject({
          exitCode: 0,
        })
        const newPkg = JSON.parse(readFileSync(join(newTarget, 'package.json'), 'utf8')) as {
          readonly devDependencies: Record<string, string>
        }
        expect(newPkg.devDependencies['@shaulavo/standards']).toBe(version)
        const newCheck = await runAsyncCmd(['bun', 'run', 'check'], newTarget, cliEnv)
        expect({ exitCode: newCheck.exitCode, output: newCheck.output }).toMatchObject({
          exitCode: 0,
        })
        expect(newCheck.output).toContain('standards rust:')
      } finally {
        registry.close()
      }
    },
    CAP_MS,
  )

  test(
    'direct copier copy enforces npm new-package rules and falls back to a valid released workflow pin for plain dirs',
    () => {
      const env = copierEnv()
      for (const reserved of [
        'favicon.ico',
        'node_modules',
        'http',
        '-leading-hyphen',
        '@scope/.demo',
      ]) {
        const dir = join(scratch, `direct-reserved-${reserved.replace(/[^a-z0-9]/g, '-')}`)
        const result = runCmd(
          [
            'copier',
            'copy',
            '--defaults',
            '--vcs-ref',
            'HEAD',
            '--data',
            `name=${reserved}`,
            REPO_ROOT,
            dir,
          ],
          scratch,
          env,
        )
        expect(result.exitCode).not.toBe(0)
        expect(result.output).toContain('valid new npm package name')
      }

      const scopedOut = join(scratch, 'direct-scoped-hyphen')
      mustRun(
        [
          'copier',
          'copy',
          '--defaults',
          '--vcs-ref',
          'HEAD',
          '--data',
          'name=@scope/-demo',
          REPO_ROOT,
          scopedOut,
        ],
        scratch,
        env,
      )
      const scopedPkg = JSON.parse(readFileSync(join(scopedOut, 'package.json'), 'utf8')) as {
        readonly name: string
      }
      expect(scopedPkg.name).toBe('@scope/-demo')

      const plainDir = join(scratch, 'direct-plain-source')
      mkdirSync(plainDir, { recursive: true })
      cpSync(join(REPO_ROOT, 'copier.yml'), join(plainDir, 'copier.yml'))
      cpSync(join(REPO_ROOT, 'template'), join(plainDir, 'template'), {
        recursive: true,
        verbatimSymlinks: true,
      })
      const rendered = join(scratch, 'direct-plain-out')
      mustRun(
        [
          'copier',
          'copy',
          '--defaults',
          '--data',
          'name=plain-direct-copy',
          '--data',
          'visibility=public',
          plainDir,
          rendered,
        ],
        scratch,
        env,
      )
      const ci = readFileSync(join(rendered, '.github/workflows/ci.yml'), 'utf8')
      expect(ci).not.toContain('@None')
      expect(ci).toMatch(
        /uses:\s+ShaulLavo\/standards\/\.github\/workflows\/check\.yml@[0-9a-f]{40}\s+#\s+v0\.1\.0/,
      )
      expect(ci).not.toContain('comment: true')
      expect(ci).not.toContain('pull-requests: write')

      // Plain non-Git template dirs must reject public Go starters without a Go-capable workflow SHA.
      const plainGoOut = join(scratch, 'direct-plain-go-rejected')
      const plainGo = runCmd(
        [
          'copier',
          'copy',
          '--defaults',
          '--data',
          'name=plain-go-copy',
          '--data',
          'languages=["go"]',
          '--data',
          'visibility=public',
          plainDir,
          plainGoOut,
        ],
        scratch,
        env,
      )
      expect(plainGo.exitCode).not.toBe(0)
      expect(plainGo.output).toContain(
        'public Go templates require a Git template checkout or explicit standards_workflow_sha',
      )

      // Plain non-Git template dirs must reject public Rust starters without a Rust-capable workflow SHA.
      const plainRustOut = join(scratch, 'direct-plain-rust-rejected')
      const plainRust = runCmd(
        [
          'copier',
          'copy',
          '--defaults',
          '--data',
          'name=plain-rust-copy',
          '--data',
          'languages=["rust"]',
          '--data',
          'visibility=public',
          plainDir,
          plainRustOut,
        ],
        scratch,
        env,
      )
      expect(plainRust.exitCode).not.toBe(0)
      expect(plainRust.output).toContain(
        'public Rust templates require a Git template checkout or explicit standards_workflow_sha',
      )

      const plainGoPrivate = join(scratch, 'direct-plain-go-private')
      mustRun(
        [
          'copier',
          'copy',
          '--defaults',
          '--data',
          'name=plain-go-private',
          '--data',
          'languages=["go"]',
          '--data',
          'visibility=private',
          plainDir,
          plainGoPrivate,
        ],
        scratch,
        env,
      )
      expect(existsSync(join(plainGoPrivate, '.github/workflows/ci.yml'))).toBe(false)

      const plainGoPinned = join(scratch, 'direct-plain-go-pinned')
      mustRun(
        [
          'copier',
          'copy',
          '--defaults',
          '--data',
          'name=plain-go-pinned',
          '--data',
          'languages=["go"]',
          '--data',
          'visibility=public',
          '--data',
          'standards_workflow_sha=3f94705bf28ff02c59f1b07382fa16b788ad8302',
          plainDir,
          plainGoPinned,
        ],
        scratch,
        env,
      )
      const currentVersion = (
        JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
          readonly version: string
        }
      ).version
      expect(readFileSync(join(plainGoPinned, '.github/workflows/ci.yml'), 'utf8')).toContain(
        `ShaulLavo/standards/.github/workflows/check.yml@3f94705bf28ff02c59f1b07382fa16b788ad8302 # v${currentVersion}`,
      )

      // An explicit standards_workflow_sha override may target an older release that predates `comment`.
      const overridden = join(scratch, 'direct-override-sha')
      mustRun(
        [
          'copier',
          'copy',
          '--defaults',
          '--vcs-ref',
          'HEAD',
          '--data',
          'name=override-sha-copy',
          '--data',
          'visibility=public',
          '--data',
          'standards_workflow_sha=086329a28064b8109a666a22d7678aa54fd9cd99',
          REPO_ROOT,
          overridden,
        ],
        scratch,
        env,
      )
      const overriddenCi = readFileSync(join(overridden, '.github/workflows/ci.yml'), 'utf8')
      expect(overriddenCi).toContain(
        'ShaulLavo/standards/.github/workflows/check.yml@086329a28064b8109a666a22d7678aa54fd9cd99',
      )
      expect(overriddenCi).not.toContain('comment: true')
      expect(overriddenCi).not.toContain('pull-requests: write')
    },
    CAP_MS,
  )
})

describe('Copier updates, starter exclusion, adopt_configs_only, and update orders', () => {
  test(
    'copier update applies managed changes, preserves workflow pin, and never resurrects deleted or renamed starter files',
    () => {
      const templateRepo = join(scratch, 'tpl-update')
      createTaggedTemplateRepo(templateRepo, 'v0.1.2')
      commitTemplateChange(templateRepo, 'v0.1.3', {
        'template/standards.json.jinja': templateStandards({ exclude: 'coverage/**' }),
      })

      const consumer = join(scratch, 'consumer-update')
      renderCombination(
        templateRepo,
        consumer,
        {
          name: 'update-probe',
          ts_runtime: 'nodenext',
          react: 'false',
          surface: 'library',
          visibility: 'public',
          hooks: 'true',
        },
        'v0.1.2',
      )

      // Tagged copy should derive the workflow pin SHA from the tag commit and comment # v0.1.2.
      const ciPath = join(consumer, '.github/workflows/ci.yml')
      const tagCommit = mustRun(
        ['git', 'rev-parse', 'v0.1.2'],
        templateRepo,
        cleanGitEnv(),
      ).stdout.trim()
      expect(readFileSync(ciPath, 'utf8')).toContain(`check.yml@${tagCommit} # v0.1.2`)

      // Customize workflow pin, delete a starter file, and rename another starter file.
      const customSha = '1111111111111111111111111111111111111111'
      writeFileSync(
        ciPath,
        readFileSync(ciPath, 'utf8').replace(/check\.yml@[0-9a-f]{40}/, `check.yml@${customSha}`),
      )
      rmSync(join(consumer, 'lefthook.yml'))
      renameSync(join(consumer, 'README.md'), join(consumer, 'OVERVIEW.md'))

      const env = copierEnv()
      mustRun(['git', 'init', '-q', '-b', 'main'], consumer, env)
      mustRun(['git', 'add', '.'], consumer, env)
      mustRun(['git', 'commit', '-q', '-m', 'Initial copy at v0.1.2'], consumer, env)

      // Task-free update: no --trust flag.
      mustRun(['copier', 'update', '--defaults', '--vcs-ref', 'v0.1.3'], consumer, env)

      // Managed file updated.
      expect(readFileSync(join(consumer, 'standards.json'), 'utf8')).toContain('"coverage/**"')
      expect(readFileSync(join(consumer, '.copier-answers.yml'), 'utf8')).toContain(
        '_commit: v0.1.3',
      )
      // Caller workflow SHA pin untouched.
      expect(readFileSync(ciPath, 'utf8')).toContain(`check.yml@${customSha}`)
      // Deleted and renamed starter files stay gone.
      expect(existsSync(join(consumer, 'lefthook.yml'))).toBe(false)
      expect(existsSync(join(consumer, 'README.md'))).toBe(false)
      expect(existsSync(join(consumer, 'OVERVIEW.md'))).toBe(true)
    },
    CAP_MS,
  )

  test(
    'adopt_configs_only repo receives no starter files on initial copy or on copier update',
    () => {
      const templateRepo = join(scratch, 'tpl-adopt-only')
      createTaggedTemplateRepo(templateRepo, 'v0.1.2')
      commitTemplateChange(templateRepo, 'v0.1.3', {
        'template/standards.json.jinja': templateStandards({ exclude: 'build/**' }),
      })

      const consumer = join(scratch, 'consumer-adopt-only')
      mkdirSync(consumer, { recursive: true })
      renderCombination(
        templateRepo,
        consumer,
        {
          name: 'existing-repo',
          ts_runtime: 'bun',
          react: 'false',
          surface: 'service',
          visibility: 'public',
          hooks: 'true',
          adopt_configs_only: 'true',
        },
        'v0.1.2',
      )

      const starterPaths = [
        '.gitignore',
        '.github',
        'renovate.json',
        'package.json',
        'src',
        'test',
        'lefthook.yml',
        'AGENTS.md',
        'CLAUDE.md',
        'README.md',
        'LICENSE',
      ]
      for (const path of starterPaths) {
        expect(existsSync(join(consumer, path))).toBe(false)
      }
      expect(existsSync(join(consumer, 'standards.json'))).toBe(true)

      const env = copierEnv()
      mustRun(['git', 'init', '-q', '-b', 'main'], consumer, env)
      mustRun(['git', 'add', '.'], consumer, env)
      mustRun(['git', 'commit', '-q', '-m', 'Adopt managed configs'], consumer, env)

      mustRun(['copier', 'update', '--defaults', '--vcs-ref', 'v0.1.3'], consumer, env)

      expect(readFileSync(join(consumer, 'standards.json'), 'utf8')).toContain('"build/**"')
      for (const path of starterPaths) {
        expect(existsSync(join(consumer, path))).toBe(false)
      }
    },
    CAP_MS,
  )

  test(
    'raising minVersion in tag 2 fails the first standards command on the older installed package',
    () => {
      const templateRepo = join(scratch, 'tpl-min-version')
      createTaggedTemplateRepo(templateRepo, 'v0.1.2')
      commitTemplateChange(templateRepo, 'v0.1.3', {
        'template/standards.json.jinja': templateStandards({ minVersion: '9.0.0' }),
      })

      const consumer = join(scratch, 'consumer-min-version')
      renderCombination(
        templateRepo,
        consumer,
        {
          name: 'min-version-probe',
          ts_runtime: 'bun',
          react: 'false',
          surface: 'cli',
          visibility: 'private',
          hooks: 'false',
        },
        'v0.1.2',
      )

      const env = copierEnv()
      mustRun(['git', 'init', '-q', '-b', 'main'], consumer, env)
      mustRun(['bun', 'install'], consumer, env)
      mustRun(['git', 'add', '.'], consumer, env)
      mustRun(['git', 'commit', '-q', '-m', 'Initial'], consumer, env)

      mustRun(['copier', 'update', '--defaults', '--vcs-ref', 'v0.1.3'], consumer, env)

      const firstGate = runCmd(
        [join(consumer, 'node_modules/.bin/standards'), 'oxfmt', '--check'],
        consumer,
        env,
      )
      expect(firstGate.exitCode).toBe(2)
      expect(firstGate.stderr).toContain('requires @shaulavo/standards >= 9.0.0')
      expect(firstGate.stderr).toContain('Update @shaulavo/standards to 9.0.0 or later.')
    },
    CAP_MS,
  )

  test(
    'supported update orders pass: package-first then template, and compatible template-first then package',
    () => {
      const templateRepo = join(scratch, 'tpl-orders')
      createTaggedTemplateRepo(templateRepo, 'v0.1.2', {
        'template/standards.json.jinja': templateStandards({ minVersion: '0.1.1' }),
      })
      commitTemplateChange(templateRepo, 'v0.1.3', {
        'template/standards.json.jinja': templateStandards({
          minVersion: '0.1.2',
          exclude: 'tmp/**',
        }),
      })

      // Order 1: package (0.1.2) is already newer than template v0.1.2 (minVersion 0.1.1), then template updates to v0.1.3.
      const pkgFirst = join(scratch, 'order-package-first')
      renderCombination(
        templateRepo,
        pkgFirst,
        {
          name: 'order-pkg-first',
          ts_runtime: 'bun',
          react: 'false',
          surface: 'cli',
          visibility: 'private',
          hooks: 'false',
        },
        'v0.1.2',
      )
      const env = copierEnv()
      mustRun(['git', 'init', '-q', '-b', 'main'], pkgFirst, env)
      mustRun(['bun', 'install'], pkgFirst, env)
      mustRun(['git', 'add', '.'], pkgFirst, env)
      mustRun(['git', 'commit', '-q', '-m', 'Package updated first'], pkgFirst, env)
      expect(runCmd(['bun', 'run', 'check'], pkgFirst, env).exitCode).toBe(0)

      mustRun(['copier', 'update', '--defaults', '--vcs-ref', 'v0.1.3'], pkgFirst, env)
      expect(runCmd(['bun', 'run', 'check'], pkgFirst, env).exitCode).toBe(0)

      // Order 2: template updates first from v0.1.2 -> v0.1.3 within compatible minVersion, then check passes.
      const tplFirst = join(scratch, 'order-template-first')
      renderCombination(
        templateRepo,
        tplFirst,
        {
          name: 'order-tpl-first',
          ts_runtime: 'bun',
          react: 'false',
          surface: 'cli',
          visibility: 'private',
          hooks: 'false',
        },
        'v0.1.2',
      )
      mustRun(['git', 'init', '-q', '-b', 'main'], tplFirst, env)
      mustRun(['bun', 'install'], tplFirst, env)
      mustRun(['git', 'add', '.'], tplFirst, env)
      mustRun(['git', 'commit', '-q', '-m', 'Baseline'], tplFirst, env)
      mustRun(['copier', 'update', '--defaults', '--vcs-ref', 'v0.1.3'], tplFirst, env)
      expect(runCmd(['bun', 'run', 'check'], tplFirst, env).exitCode).toBe(0)
    },
    CAP_MS,
  )
})
