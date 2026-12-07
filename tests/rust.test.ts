import { afterAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  buildClippyArgs,
  hasMacheteAnalysisError,
  parseArgs,
  parseMacheteVersion,
} from '../src/gates/rust.ts'
import { CARGO_MACHETE_VERSION, NATIVE_TOOLS } from '../src/gates/tools.ts'
import { platformTool } from '../src/native-tool.ts'
import { readReportDir } from '../src/report.ts'
import { cleanGitEnv, runAsyncCmd, runCmd } from './copier.ts'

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

function makeFakeMachete(
  name: string,
  versionOutput: string,
  options: {
    readonly versionExit?: number
    readonly runStderr?: string
    readonly runExit?: number
  } = {},
): string {
  const path = join(scratch, name)
  const vExit = options.versionExit ?? 0
  const rExit = options.runExit ?? 0
  const rStderr = options.runStderr ?? ''
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      'if [ "$1" = "--version" ]; then',
      `  printf '%s\\n' ${JSON.stringify(versionOutput)}`,
      `  exit ${vExit}`,
      'fi',
      ...(rStderr ? [`printf '%s\\n' ${JSON.stringify(rStderr)} >&2`] : []),
      `exit ${rExit}`,
      '',
    ].join('\n'),
  )
  chmodSync(path, 0o755)
  return path
}

describe('standards rust unit helpers', () => {
  test('parseArgs handles defaults, explicit host target, packages, jobs, and manifest path', () => {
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
      targets: ['host-tuple', 'wasm32-wasip1'],
      packages: ['alpha', 'beta'],
      jobs: '2',
      macheteBin: '/opt/cargo-machete',
    })
  })

  test('parseArgs rejects unknown, weakening, duplicate, missing-value, or invalid arguments', () => {
    expect(() => parseArgs('/repo', ['--allow', 'dead_code'])).toThrow(/rejected argument/)
    expect(() => parseArgs('/repo', ['--no-locked'])).toThrow(/rejected argument/)
    expect(() => parseArgs('/repo', ['extra'])).toThrow(/rejected argument/)
    expect(() => parseArgs('/repo', ['--jobs', '0'])).toThrow(/positive integer/)
    expect(() => parseArgs('/repo', ['--target', 'host', '--target', 'host-tuple'])).toThrow(
      /duplicate --target/,
    )
    expect(() => parseArgs('/repo', ['-p', 'alpha', '--package', 'alpha'])).toThrow(
      /duplicate --package/,
    )
    expect(() => parseArgs('/repo', ['--manifest-path', '--jobs', '2'])).toThrow(/needs a value/)
    expect(() => parseArgs('/repo', ['--target', '-p', 'alpha'])).toThrow(/needs a value/)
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

    const explicitHost = parseArgs('/repo', ['--target', 'host'])
    expect(buildClippyArgs(explicitHost, explicitHost.targets[0])).toContain('host-tuple')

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
    expect(parseMacheteVersion('0.10.1\n')).toBe('0.10.1')
    expect(parseMacheteVersion('cargo-machete 0.10.1\n')).toBe('0.10.1')
    expect(parseMacheteVersion('   ')).toBe('')
  })

  test('hasMacheteAnalysisError detects skipped-manifest stderr diagnostics', () => {
    expect(hasMacheteAnalysisError('Analyzing dependencies of crates...\nDone!\n')).toBe(false)
    expect(
      hasMacheteAnalysisError('error when handling /tmp/a/Cargo.toml: `cargo metadata` exited'),
    ).toBe(true)
    expect(hasMacheteAnalysisError('error: failed to select a version')).toBe(true)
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
    'scans sibling workspace members when given a member manifest and ignores nested standalone crates',
    () => {
      const ws = createCrate('workspace-scope', {
        'Cargo.toml': `[workspace]\nresolver = "3"\nmembers = ["alpha", "beta", "shared"]\nexclude = ["beta/standalone"]\n`,
        'shared/Cargo.toml': `[package]\nname = "shared"\nversion = "0.1.0"\nedition = "2024"\n`,
        'shared/src/lib.rs': `pub fn value() -> u32 {\n    1\n}\n`,
        'alpha/Cargo.toml': `[package]\nname = "alpha"\nversion = "0.1.0"\nedition = "2024"\n\n[dependencies]\nshared = { path = "../shared" }\n`,
        'alpha/src/lib.rs': `pub fn a() -> u32 {\n    2\n}\n`,
        'beta/Cargo.toml': `[package]\nname = "beta"\nversion = "0.1.0"\nedition = "2024"\n`,
        'beta/src/lib.rs': `pub fn b() -> u32 {\n    3\n}\n`,
        'beta/standalone/Cargo.toml': `[workspace]\n\n[package]\nname = "standalone"\nversion = "0.1.0"\nedition = "2024"\n`,
        'beta/standalone/src/lib.rs': `pub fn s() -> u32 {\n    4\n}\n`,
      })
      const nestedLock = join(ws, 'beta/standalone/Cargo.lock')
      expect(existsSync(nestedLock)).toBe(false)

      // Member manifest without -p checks the whole workspace, catching alpha's unused dep.
      const whole = runCmd(
        ['node', CLI, 'rust', '--manifest-path', 'beta/Cargo.toml'],
        ws,
        cleanGitEnv(),
      )
      expect(whole.exitCode).toBe(1)
      expect(whole.output).toContain('shared')
      expect(existsSync(nestedLock)).toBe(false)

      // Selecting -p beta checks only beta and still leaves the nested standalone crate untouched.
      const onlyBeta = runCmd(
        ['node', CLI, 'rust', '--manifest-path', 'beta/Cargo.toml', '-p', 'beta'],
        ws,
        cleanGitEnv(),
      )
      expect({ exitCode: onlyBeta.exitCode, output: onlyBeta.output }).toMatchObject({
        exitCode: 0,
      })
      expect(existsSync(nestedLock)).toBe(false)
    },
    CAP_MS,
  )

  test(
    'supports Cargo package selection semantics (-p globs, partial versions, and canonical pkgids)',
    () => {
      const ws = createCrate('workspace-pkg-specs', {
        'Cargo.toml': `[workspace]\nresolver = "3"\nmembers = ["alpha", "beta", "helper"]\n`,
        'helper/Cargo.toml': `[package]\nname = "helper"\nversion = "0.1.0"\nedition = "2024"\n`,
        'helper/src/lib.rs': `pub fn h() -> u32 {\n    1\n}\n`,
        'alpha/Cargo.toml': `[package]\nname = "pkg-alpha"\nversion = "0.1.2"\nedition = "2024"\n`,
        'alpha/src/lib.rs': `pub fn a() -> u32 {\n    2\n}\n`,
        'beta/Cargo.toml': `[package]\nname = "pkg-beta"\nversion = "0.1.0"\nedition = "2024"\n\n[dependencies]\nhelper = { path = "../helper" }\n`,
        'beta/src/lib.rs': `pub fn b() -> u32 {\n    3\n}\n`,
      })
      const env = cleanGitEnv()

      // Glob `-p pkg-*` selects both pkg-alpha and pkg-beta, catching pkg-beta's unused dep.
      const globRun = runCmd(['node', CLI, 'rust', '-p', 'pkg-*'], ws, env)
      expect(globRun.exitCode).toBe(1)
      expect(globRun.output).toContain('helper')

      // Partial version spec `-p pkg-alpha@0.1` selects only pkg-alpha and passes.
      const partialRun = runCmd(['node', CLI, 'rust', '-p', 'pkg-alpha@0.1'], ws, env)
      expect({ exitCode: partialRun.exitCode, output: partialRun.output }).toMatchObject({
        exitCode: 0,
      })

      // Canonical package ID from `cargo pkgid` selects only pkg-alpha and passes.
      const pkgid = runCmd(['cargo', 'pkgid', '-p', 'pkg-alpha'], ws, env)
      expect(pkgid.exitCode).toBe(0)
      const canonicalId = pkgid.stdout.trim()
      const idRun = runCmd(['node', CLI, 'rust', '-p', canonicalId], ws, env)
      expect({ exitCode: idRun.exitCode, output: idRun.output }).toMatchObject({ exitCode: 0 })
    },
    CAP_MS,
  )

  test(
    'honors nested .cargo/config.toml and lets explicit --target host override it with host-tuple',
    () => {
      const parent = join(scratch, 'nested-config-parent')
      createCrate('nested-config-parent/sub', {
        '.cargo/config.toml': `[build]\ntarget = "nonexistent-custom-target"\n`,
        'Cargo.toml': `[package]\nname = "nested_cfg"\nversion = "0.1.0"\nedition = "2024"\n`,
        'src/lib.rs': `pub fn ok() -> u32 {\n    1\n}\n`,
      })
      // Without --target, running from parent honors sub/.cargo/config.toml (fails on unknown target).
      const usesNestedConfig = runCmd(
        ['node', CLI, 'rust', '--manifest-path', 'sub/Cargo.toml'],
        parent,
        cleanGitEnv(),
      )
      expect(usesNestedConfig.exitCode).not.toBe(0)
      expect(usesNestedConfig.output).toContain('nonexistent-custom-target')

      // Explicit --target host passes --target host-tuple, overriding sub/.cargo/config.toml.
      const hostOverride = runCmd(
        ['node', CLI, 'rust', '--manifest-path', 'sub/Cargo.toml', '--target', 'host'],
        parent,
        cleanGitEnv(),
      )
      expect({ exitCode: hostOverride.exitCode, output: hostOverride.output }).toMatchObject({
        exitCode: 0,
      })
    },
    CAP_MS,
  )

  test(
    'prepares --all-features metadata for cold optional deps and fails closed (exit 2) when metadata or machete cannot complete',
    async () => {
      // Pack a real tiny optional crate tarball so a cold CARGO_HOME can fetch it via local sparse registry.
      const optSrcDir = join(scratch, 'opt-crate-stage', 'opt_dep-0.1.0')
      mkdirSync(join(optSrcDir, 'src'), { recursive: true })
      writeFileSync(
        join(optSrcDir, 'Cargo.toml'),
        '[package]\nname = "opt_dep"\nversion = "0.1.0"\nedition = "2024"\n',
      )
      writeFileSync(join(optSrcDir, 'src/lib.rs'), 'pub fn extra_val() -> u32 {\n    9\n}\n')
      const optCratePath = join(scratch, 'opt_dep-0.1.0.crate')
      const tarPack = runCmd(
        ['tar', '-czf', optCratePath, '-C', join(scratch, 'opt-crate-stage'), 'opt_dep-0.1.0'],
        scratch,
        cleanGitEnv(),
      )
      expect(tarPack.exitCode).toBe(0)
      const optCrateBytes = readFileSync(optCratePath)
      const optCrateSha = createHash('sha256').update(optCrateBytes).digest('hex')

      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req, srv): Response {
          const { pathname } = new URL(req.url)
          if (pathname === '/index/config.json') {
            return Response.json({
              dl: `http://127.0.0.1:${srv.port}/dl/{crate}/{version}/download`,
            })
          }
          if (pathname === '/index/op/t_/opt_dep') {
            const entry = JSON.stringify({
              name: 'opt_dep',
              vers: '0.1.0',
              deps: [],
              cksum: optCrateSha,
              features: {},
              yanked: false,
            })
            return new Response(`${entry}\n`, { headers: { 'content-type': 'application/json' } })
          }
          if (pathname === '/dl/opt_dep/0.1.0/download') {
            return new Response(optCrateBytes, {
              headers: { 'content-type': 'application/octet-stream' },
            })
          }
          if (pathname === '/index/on/ly/only_target_dep') {
            const entry = JSON.stringify({
              name: 'only_target_dep',
              vers: '0.1.0',
              deps: [],
              cksum: '0000000000000000000000000000000000000000000000000000000000000000',
              features: {},
              yanked: false,
            })
            return new Response(`${entry}\n`, { headers: { 'content-type': 'application/json' } })
          }
          return new Response('not found', { status: 404 })
        },
      })
      try {
        const indexUrl = `sparse+http://127.0.0.1:${server.port}/index/`

        // 1. Cold-cache success: optional dependency behind a non-default feature is warmed by
        //    `cargo metadata --locked --all-features` so offline cargo-machete succeeds.
        const optDir = createCrate(
          'crate-cold-optional-dep',
          {
            '.cargo/config.toml': `[registries.local-test]\nindex = ${JSON.stringify(indexUrl)}\n`,
            'Cargo.toml': [
              '[package]',
              'name = "cold_opt_dep"',
              'version = "0.1.0"',
              'edition = "2024"',
              '',
              '[features]',
              'extra = ["dep:opt_dep"]',
              '',
              '[dependencies]',
              'opt_dep = { version = "0.1.0", registry = "local-test", optional = true }',
              '',
            ].join('\n'),
            'Cargo.lock': [
              'version = 4',
              '',
              '[[package]]',
              'name = "cold_opt_dep"',
              'version = "0.1.0"',
              'dependencies = [',
              ' "opt_dep",',
              ']',
              '',
              '[[package]]',
              'name = "opt_dep"',
              'version = "0.1.0"',
              `source = ${JSON.stringify(indexUrl)}`,
              `checksum = ${JSON.stringify(optCrateSha)}`,
              '',
            ].join('\n'),
            'src/lib.rs': [
              '#[cfg(feature = "extra")]',
              'pub fn extra() -> u32 {',
              '    opt_dep::extra_val()',
              '}',
              '',
              'pub fn base() -> u32 {',
              '    1',
              '}',
              '',
            ].join('\n'),
          },
          { generateLock: false },
        )
        const optCargoHome = join(scratch, 'cold-opt-cargo-home')
        mkdirSync(optCargoHome, { recursive: true })
        const optRun = await runAsyncCmd(['node', CLI, 'rust'], optDir, {
          ...cleanGitEnv(),
          CARGO_HOME: optCargoHome,
        })
        expect({ exitCode: optRun.exitCode, output: optRun.output }).toMatchObject({ exitCode: 0 })

        // 2. Cold-cache failure: unavailable cfg(target_os = "none") crate causes locked metadata
        //    to fail closed with exit 2 instead of letting machete exit 0.
        const dir = createCrate(
          'crate-cold-platform-dep',
          {
            '.cargo/config.toml': `[registries.local-test]\nindex = ${JSON.stringify(indexUrl)}\n`,
            'Cargo.toml': [
              '[package]',
              'name = "cold_platform_dep"',
              'version = "0.1.0"',
              'edition = "2024"',
              '',
              '[target.\'cfg(target_os = "none")\'.dependencies]',
              'only_target_dep = { version = "0.1.0", registry = "local-test" }',
              '',
            ].join('\n'),
            'Cargo.lock': [
              'version = 4',
              '',
              '[[package]]',
              'name = "cold_platform_dep"',
              'version = "0.1.0"',
              'dependencies = [',
              ' "only_target_dep",',
              ']',
              '',
              '[[package]]',
              'name = "only_target_dep"',
              'version = "0.1.0"',
              `source = ${JSON.stringify(indexUrl)}`,
              'checksum = "0000000000000000000000000000000000000000000000000000000000000000"',
              '',
            ].join('\n'),
            'src/lib.rs': `pub fn ok() -> u32 {\n    1\n}\n`,
          },
          { generateLock: false },
        )
        const coldCargoHome = join(scratch, 'cold-cargo-home')
        mkdirSync(coldCargoHome, { recursive: true })
        const coldRun = await runAsyncCmd(['node', CLI, 'rust'], dir, {
          ...cleanGitEnv(),
          CARGO_HOME: coldCargoHome,
        })
        expect({ exitCode: coldRun.exitCode, output: coldRun.output }).toMatchObject({
          exitCode: 2,
        })
        expect(coldRun.stderr).toContain('cargo metadata --locked --all-features failed')
      } finally {
        await server.stop(true)
      }

      // Even if a machete binary exits 0 while logging a per-manifest analysis error, fail closed (exit 2).
      const cleanDir = createCrate('crate-machete-stderr-error', {
        'Cargo.toml': `[package]\nname = "stderr_err_demo"\nversion = "0.1.0"\nedition = "2024"\n`,
        'src/lib.rs': `pub fn ok() -> u32 {\n    1\n}\n`,
      })
      const skippingMachete = makeFakeMachete('fake-machete-skip', CARGO_MACHETE_VERSION, {
        runExit: 0,
        runStderr: 'error when handling Cargo.toml: `cargo metadata` exited with an error',
      })
      const skippedRun = runCmd(
        ['node', CLI, 'rust', '--machete-bin', skippingMachete],
        cleanDir,
        cleanGitEnv(),
      )
      expect(skippedRun.exitCode).toBe(2)
      expect(skippedRun.stderr).toContain('could not complete analysis')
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
