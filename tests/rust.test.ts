import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { buildClippyArgs, parseArgs, parseMacheteVersion } from '../src/gates/rust.ts'
import { CARGO_MACHETE_VERSION, NATIVE_TOOLS } from '../src/gates/tools.ts'
import { platformTool } from '../src/native-tool.ts'
import { readReportDir } from '../src/report.ts'
import { cleanGitEnv, runCmd } from './copier.ts'

const REPO_ROOT = resolve(import.meta.dir, '..')
const CLI = join(REPO_ROOT, 'dist/cli.js')
const CAP_MS = 120_000
const scratch = mkdtempSync(join(tmpdir(), 'standards-rust-'))

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function createCrate(
  name: string,
  files: Readonly<Record<string, string>>,
  options: { readonly generateLock?: boolean } = {},
): string {
  const dir = join(scratch, name)
  mkdirSync(dir, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const target = join(dir, rel)
    mkdirSync(resolve(target, '..'), { recursive: true })
    writeFileSync(target, content)
  }
  if (options.generateLock !== false) {
    const lock = runCmd(['cargo', 'generate-lockfile'], dir, cleanGitEnv())
    if (lock.exitCode !== 0) {
      throw new Error(`cargo generate-lockfile failed in ${dir}:\n${lock.output}`)
    }
  }
  return dir
}

function makeFakeMachete(name: string, versionOutput: string, exitCode = 0): string {
  const path = join(scratch, name)
  writeFileSync(
    path,
    `#!/usr/bin/env bash\nif [ "$1" = "--version" ]; then\n  printf '%s\\n' ${JSON.stringify(versionOutput)}\n  exit ${exitCode}\nfi\nexit 0\n`,
  )
  chmodSync(path, 0o755)
  return path
}

describe('standards rust unit helpers', () => {
  test('parseArgs handles defaults, targets, packages, jobs, and manifest path', () => {
    const defaults = parseArgs('/repo', [])
    expect(defaults).toEqual({
      manifestPath: '/repo/Cargo.toml',
      targets: [undefined],
      packages: [],
      jobs: undefined,
      macheteBin: undefined,
    })

    const full = parseArgs('/repo', [
      '--manifest-path',
      'shell/Cargo.toml',
      '--target',
      'host',
      '--target=wasm32-wasip1',
      '-p',
      'alpha',
      '--package=beta',
      '-j',
      '2',
      '--machete-bin',
      '/opt/cargo-machete',
    ])
    expect(full).toEqual({
      manifestPath: '/repo/shell/Cargo.toml',
      targets: [undefined, 'wasm32-wasip1'],
      packages: ['alpha', 'beta'],
      jobs: '2',
      macheteBin: '/opt/cargo-machete',
    })
  })

  test('parseArgs rejects unknown, weakening, duplicate, or invalid arguments', () => {
    expect(() => parseArgs('/repo', ['--allow', 'dead_code'])).toThrow(/rejected argument/)
    expect(() => parseArgs('/repo', ['--no-locked'])).toThrow(/rejected argument/)
    expect(() => parseArgs('/repo', ['extra'])).toThrow(/rejected argument/)
    expect(() => parseArgs('/repo', ['--jobs', '0'])).toThrow(/positive integer/)
    expect(() => parseArgs('/repo', ['--target', 'host', '--target', 'host'])).toThrow(
      /duplicate --target/,
    )
    expect(() =>
      parseArgs('/repo', ['--manifest-path', 'a/Cargo.toml', '--manifest-path', 'b/Cargo.toml']),
    ).toThrow(/duplicate --manifest-path/)
  })

  test('buildClippyArgs always locks, disables deps, and denies warnings + unreasoned allow', () => {
    const base = parseArgs('/repo', ['--manifest-path', 'shell/Cargo.toml', '-j', '2'])
    expect(buildClippyArgs(base, undefined)).toEqual([
      'clippy',
      '--locked',
      '--manifest-path',
      '/repo/shell/Cargo.toml',
      '--workspace',
      '--all-targets',
      '--no-deps',
      '-j',
      '2',
      '--',
      '-D',
      'warnings',
      '-D',
      'clippy::allow_attributes_without_reason',
    ])

    const scoped = parseArgs('/repo', ['-p', 'demo', '--target', 'wasm32-wasip1'])
    expect(buildClippyArgs(scoped, 'wasm32-wasip1')).toEqual([
      'clippy',
      '--locked',
      '--manifest-path',
      '/repo/Cargo.toml',
      '-p',
      'demo',
      '--all-targets',
      '--no-deps',
      '--target',
      'wasm32-wasip1',
      '--',
      '-D',
      'warnings',
      '-D',
      'clippy::allow_attributes_without_reason',
    ])
  })

  test('parseMacheteVersion extracts bare or prefixed versions', () => {
    expect(parseMacheteVersion('0.9.2\n')).toBe('0.9.2')
    expect(parseMacheteVersion('cargo-machete 0.9.2\n')).toBe('0.9.2')
    expect(parseMacheteVersion('   ')).toBe('')
  })

  test('NATIVE_TOOLS pins cargo-machete across all four platforms', () => {
    const entries = NATIVE_TOOLS.filter((tool) => tool.name === 'cargo-machete')
    expect(entries.map((entry) => entry.platform).toSorted()).toEqual([
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64',
      'linux-x64',
    ])
    for (const entry of entries) {
      expect(entry.version).toBe(CARGO_MACHETE_VERSION)
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(entry.bin).toMatch(/\/cargo-machete$/)
    }
  })
})

describe('standards rust integration', () => {
  test(
    'passes clean crate, supports --manifest-path, and records a rust gate report',
    () => {
      const repoDir = join(scratch, 'nested-repo')
      createCrate('nested-repo/shell', {
        'Cargo.toml': `[package]\nname = "demo_clean"\nversion = "0.1.0"\nedition = "2024"\n`,
        'src/lib.rs': `#[allow(dead_code, reason = "public fixture helper")]\nfn helper() -> u32 {\n    42\n}\n\npub fn answer() -> u32 {\n    helper()\n}\n`,
      })
      const reportDir = join(scratch, 'report-clean')
      const env = { ...cleanGitEnv(), STANDARDS_REPORT_DIR: reportDir }
      const run = runCmd(['node', CLI, 'rust', '--manifest-path', 'shell/Cargo.toml'], repoDir, env)
      expect({ exitCode: run.exitCode, output: run.output }).toMatchObject({ exitCode: 0 })
      expect(run.stdout).toContain(`cargo-machete ${CARGO_MACHETE_VERSION} passed`)

      const loaded = readReportDir(reportDir)
      expect(loaded.invalid).toEqual([])
      expect(loaded.gates).toHaveLength(1)
      expect(loaded.gates[0]).toMatchObject({ gate: 'rust', status: 'pass' })
    },
    CAP_MS,
  )

  test(
    'fails when #[allow(...)] has no reason attribute',
    () => {
      const dir = createCrate('crate-unreasoned-allow', {
        'Cargo.toml': `[package]\nname = "unreasoned_allow"\nversion = "0.1.0"\nedition = "2024"\n`,
        'src/lib.rs': `#[allow(dead_code)]\nfn unused() -> u32 {\n    1\n}\n\npub fn ok() -> u32 {\n    2\n}\n`,
      })
      const run = runCmd(['node', CLI, 'rust'], dir, cleanGitEnv())
      expect(run.exitCode).toBe(1)
      expect(run.output).toContain('allow_attributes_without_reason')
    },
    CAP_MS,
  )

  test(
    'fails when rustfmt formatting is wrong',
    () => {
      const dir = createCrate('crate-unformatted', {
        'Cargo.toml': `[package]\nname = "unformatted_demo"\nversion = "0.1.0"\nedition = "2024"\n`,
        'src/lib.rs': `pub fn   add(a:i32,b:i32)->i32{a+b}\n`,
      })
      const run = runCmd(['node', CLI, 'rust'], dir, cleanGitEnv())
      expect(run.exitCode).toBe(1)
      expect(run.output).toContain('cargo fmt')
    },
    CAP_MS,
  )

  test(
    'catches an unused dependency offline via cargo-machete --with-metadata',
    () => {
      createCrate('dep-unused-lib', {
        'Cargo.toml': `[package]\nname = "dep_unused_lib"\nversion = "0.1.0"\nedition = "2024"\n`,
        'src/lib.rs': `pub fn value() -> u32 {\n    7\n}\n`,
      })
      const dir = createCrate('crate-unused-dep', {
        'Cargo.toml': `[package]\nname = "crate_unused_dep"\nversion = "0.1.0"\nedition = "2024"\n\n[dependencies]\ndep_unused_lib = { path = "../dep-unused-lib" }\n`,
        'src/lib.rs': `pub fn keep() -> u32 {\n    1\n}\n`,
      })
      const run = runCmd(['node', CLI, 'rust'], dir, cleanGitEnv())
      expect(run.exitCode).toBe(1)
      expect(run.output).toContain('dep_unused_lib')
    },
    CAP_MS,
  )

  test(
    'fails when Cargo.lock is missing because Clippy runs --locked before cargo-machete',
    () => {
      const dir = createCrate(
        'crate-no-lock',
        {
          'Cargo.toml': `[package]\nname = "no_lock_demo"\nversion = "0.1.0"\nedition = "2024"\n`,
          'src/lib.rs': `pub fn one() -> u32 {\n    1\n}\n`,
        },
        { generateLock: false },
      )
      const run = runCmd(['node', CLI, 'rust'], dir, cleanGitEnv())
      expect(run.exitCode).toBe(1)
      expect(run.output).toContain('Cargo.lock')
    },
    CAP_MS,
  )

  test(
    'fails closed on a mismatched cargo-machete binary or tampered archive',
    () => {
      const dir = createCrate('crate-mismatched-machete', {
        'Cargo.toml': `[package]\nname = "mismatch_demo"\nversion = "0.1.0"\nedition = "2024"\n`,
        'src/lib.rs': `pub fn ok() -> u32 {\n    1\n}\n`,
      })
      const wrongBin = makeFakeMachete('fake-machete-old', '0.8.0')
      const viaFlag = runCmd(['node', CLI, 'rust', '--machete-bin', wrongBin], dir, cleanGitEnv())
      expect(viaFlag.exitCode).toBe(2)
      expect(viaFlag.stderr).toContain('0.8.0')
      expect(viaFlag.stderr).toContain(CARGO_MACHETE_VERSION)

      const viaEnv = runCmd(['node', CLI, 'rust'], dir, {
        ...cleanGitEnv(),
        STANDARDS_CARGO_MACHETE_BIN: wrongBin,
      })
      expect(viaEnv.exitCode).toBe(2)
      expect(viaEnv.stderr).toContain('0.8.0')

      const badCache = join(scratch, 'bad-cache')
      const tool = platformTool('cargo-machete')
      mkdirSync(join(badCache, 'standards'), { recursive: true })
      writeFileSync(join(badCache, 'standards', basename(tool.url)), 'corrupted archive')
      const tampered = runCmd(['node', CLI, 'rust'], dir, {
        ...cleanGitEnv(),
        XDG_CACHE_HOME: badCache,
      })
      expect(tampered.exitCode).toBe(2)
      expect(tampered.stderr).toContain('does not match the pinned sha256')
    },
    CAP_MS,
  )
})
