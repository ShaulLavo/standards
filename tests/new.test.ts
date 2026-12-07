import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  REPO_ROOT,
  cleanGitEnv,
  commitTemplateChange,
  createTaggedTemplateRepo,
  ensureCopierBin,
  mustRun,
  packStandardsTarball,
  runCmd,
  withPrependedPath,
} from './copier.ts'

const CLI = join(REPO_ROOT, 'dist/cli.js')
const CAP_MS = 180_000
const scratch = mkdtempSync(join(tmpdir(), 'standards-new-'))
let copierBinDir = ''
let tarball = ''
let templateRepo = ''

beforeAll(() => {
  copierBinDir = ensureCopierBin()
  tarball = packStandardsTarball(join(scratch, 'pack'))
  templateRepo = join(scratch, 'template-repo')
  createTaggedTemplateRepo(templateRepo, 'v0.1.1')
  commitTemplateChange(templateRepo, 'v9.0.0', {
    'template/.standards.json': '{\n  "minVersion": "9.0.0"\n}\n',
  })
}, CAP_MS)

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function envWithCopier(): Record<string, string> {
  return withPrependedPath(copierBinDir, cleanGitEnv())
}

function locateBinary(name: string, env: Record<string, string>): string {
  const result = runCmd(['which', name], REPO_ROOT, env)
  if (result.exitCode !== 0) throw new Error(`cannot locate ${name} on PATH`)
  return result.stdout.trim()
}

/** Builds a minimal PATH directory containing only the requested tool symlinks. */
function restrictedPath(name: string, tools: readonly string[]): string {
  const env = envWithCopier()
  const dir = join(scratch, `path-${name}`)
  mkdirSync(dir, { recursive: true })
  for (const tool of tools) {
    symlinkSync(locateBinary(tool, env), join(dir, tool))
  }
  return dir
}

describe('standards new', () => {
  test(
    'scaffolds --preset ts-library, installs, passes bun run check and packed consumer smoke',
    () => {
      const target = join(scratch, 'my-lib')
      const env = envWithCopier()
      const created = runCmd(
        [
          'node',
          CLI,
          'new',
          target,
          '--preset',
          'ts-library',
          '--template',
          templateRepo,
          '--vcs-ref',
          'v0.1.1',
          '--package',
          `file:${tarball}`,
        ],
        scratch,
        env,
      )
      expect({ exitCode: created.exitCode, output: created.output }).toMatchObject({ exitCode: 0 })
      expect(created.stdout).toContain(`Created project in ${target}`)
      expect(created.stdout).toContain('copier copy')
      expect(created.stdout).toContain('git init -q')
      expect(created.stdout).toContain('bun install')

      // Secret template inputs must not leak into .copier-answers.yml.
      const answers = readFileSync(join(target, '.copier-answers.yml'), 'utf8')
      expect(answers).toContain('_commit: v0.1.1')
      expect(answers).not.toContain('standards_package')
      expect(answers).not.toContain(tarball)

      // CLAUDE.md is a real symlink to AGENTS.md.
      expect(lstatSync(join(target, 'CLAUDE.md')).isSymbolicLink()).toBe(true)
      expect(readlinkSync(join(target, 'CLAUDE.md'))).toBe('AGENTS.md')

      // Full check passes in the fresh repo (with zero commits) including publint and consumer smoke.
      const check = runCmd(['bun', 'run', 'check'], target, env)
      expect({ exitCode: check.exitCode, output: check.output }).toMatchObject({ exitCode: 0 })
      expect(check.output).toContain('standards doctor: 22 checks passed.')
      expect(check.output).toContain(
        'packed tarball passes publint and works in a clean isolated consumer',
      )
    },
    CAP_MS,
  )

  test(
    'JSON-escapes descriptions with quotes, backslashes, and newlines in package.json',
    () => {
      const target = join(scratch, 'escaped-desc')
      const description = 'He said "hello" \\ line1\nline2'
      const created = runCmd(
        [
          'node',
          CLI,
          'new',
          target,
          '--preset',
          'ts-library',
          '--template',
          templateRepo,
          '--vcs-ref',
          'v0.1.1',
          '--description',
          description,
          '--no-install',
        ],
        scratch,
        envWithCopier(),
      )
      expect({ exitCode: created.exitCode, output: created.output }).toMatchObject({ exitCode: 0 })
      const manifest = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')) as {
        readonly name: string
        readonly description: string
      }
      expect(manifest.name).toBe('escaped-desc')
      expect(manifest.description).toBe(description)
    },
    CAP_MS,
  )

  test(
    'rejects invalid and npm-reserved package names before rendering and leaves no output',
    () => {
      const env = envWithCopier()
      const badNames = [
        'UpperCase',
        '.leading-dot',
        '_leading-underscore',
        '-leading-hyphen',
        'has space',
        'bad"quote',
        'favicon.ico',
        'node_modules',
        'http',
        '@scope/.demo',
      ]
      for (const badName of badNames) {
        const target = join(scratch, `bad-name-${badNames.indexOf(badName)}`)
        const result = runCmd(
          [
            'node',
            CLI,
            'new',
            target,
            '--preset',
            'ts-library',
            '--name',
            badName,
            '--template',
            templateRepo,
            '--vcs-ref',
            'v0.1.1',
            '--no-install',
          ],
          scratch,
          env,
        )
        expect(result.exitCode).toBe(2)
        expect(result.stderr).toContain('invalid package name')
        expect(existsSync(target)).toBe(false)
      }
    },
    CAP_MS,
  )

  test(
    'fails closed before rendering when template minVersion exceeds installed package',
    () => {
      const target = join(scratch, 'too-new-template')
      const result = runCmd(
        [
          'node',
          CLI,
          'new',
          target,
          '--preset',
          'ts-library',
          '--template',
          templateRepo,
          '--vcs-ref',
          'v9.0.0',
        ],
        scratch,
        envWithCopier(),
      )
      expect(result.exitCode).toBe(2)
      expect(result.stderr).toContain('requires @shaulavo/standards >= 9.0.0')
      expect(result.stderr).toContain('Update @shaulavo/standards to 9.0.0 or later.')
      expect(existsSync(target)).toBe(false)
    },
    CAP_MS,
  )

  test(
    'preflights remote file:// templates before writing to targetDir so retries succeed',
    () => {
      const remoteUrl = pathToFileURL(templateRepo).href
      const target = join(scratch, 'remote-retry')
      const env = envWithCopier()

      // No --vcs-ref selects latest tag v9.0.0 (minVersion 9.0.0) and fails before writing target.
      const rejected = runCmd(
        [
          'node',
          CLI,
          'new',
          target,
          '--preset',
          'ts-library',
          '--template',
          remoteUrl,
          '--no-install',
        ],
        scratch,
        env,
      )
      expect(rejected.exitCode).toBe(2)
      expect(rejected.stderr).toContain('requires @shaulavo/standards >= 9.0.0')
      expect(existsSync(target)).toBe(false)

      // Retry with compatible tag v0.1.1 succeeds cleanly in the same target path.
      const retried = runCmd(
        [
          'node',
          CLI,
          'new',
          target,
          '--preset',
          'ts-library',
          '--template',
          remoteUrl,
          '--vcs-ref',
          'v0.1.1',
          '--no-install',
        ],
        scratch,
        env,
      )
      expect({ exitCode: retried.exitCode, output: retried.output }).toMatchObject({ exitCode: 0 })
      expect(existsSync(join(target, 'package.json'))).toBe(true)
    },
    CAP_MS,
  )

  test(
    'checks the latest Git tag rather than a lower working-tree minVersion when --vcs-ref is omitted',
    () => {
      const localTagged = join(scratch, 'local-tagged-dirty')
      createTaggedTemplateRepo(localTagged, 'v0.1.1')
      commitTemplateChange(localTagged, 'v9.0.0', {
        'template/.standards.json': '{\n  "minVersion": "9.0.0"\n}\n',
      })
      // Lower the working tree file without committing; Copier still selects tag v9.0.0.
      writeFileSync(
        join(localTagged, 'template/.standards.json'),
        '{\n  "minVersion": "0.1.1"\n}\n',
      )

      const target = join(scratch, 'tag-precedence')
      const result = runCmd(
        [
          'node',
          CLI,
          'new',
          target,
          '--preset',
          'ts-library',
          '--template',
          localTagged,
          '--no-install',
        ],
        scratch,
        envWithCopier(),
      )
      expect(result.exitCode).toBe(2)
      expect(result.stderr).toContain('requires @shaulavo/standards >= 9.0.0')
      expect(existsSync(target)).toBe(false)
    },
    CAP_MS,
  )

  test(
    'fails closed when template/.standards.json is missing and leaves targetDir clean',
    () => {
      const missingManifestRepo = join(scratch, 'missing-manifest-repo')
      createTaggedTemplateRepo(missingManifestRepo, 'v0.1.1')
      rmSync(join(missingManifestRepo, 'template/.standards.json'))
      const gitEnv = cleanGitEnv()
      mustRun(['git', 'add', '-A'], missingManifestRepo, gitEnv)
      mustRun(['git', 'commit', '-q', '-m', 'Drop .standards.json'], missingManifestRepo, gitEnv)
      mustRun(['git', 'tag', 'v0.1.2'], missingManifestRepo, gitEnv)

      const target = join(scratch, 'missing-manifest-target')
      const result = runCmd(
        [
          'node',
          CLI,
          'new',
          target,
          '--preset',
          'ts-library',
          '--template',
          missingManifestRepo,
          '--no-install',
        ],
        scratch,
        envWithCopier(),
      )
      expect(result.exitCode).toBe(2)
      expect(result.stderr).toContain('rendered template is missing .standards.json')
      expect(existsSync(target)).toBe(false)
    },
    CAP_MS,
  )

  test(
    'agrees with Copier on PEP 440 post-release tags, dirty HEAD, and nested plain directories',
    () => {
      const env = envWithCopier()

      // 1. PEP 440 post-release tag v0.1.1.post1 wins over v0.1.1 in Copier.
      const postTagRepo = join(scratch, 'post-tag-repo')
      createTaggedTemplateRepo(postTagRepo, 'v0.1.1')
      commitTemplateChange(postTagRepo, 'v0.1.1.post1', {
        'template/.standards.json': '{\n  "minVersion": "9.0.0"\n}\n',
      })
      const postTarget = join(scratch, 'post-tag-target')
      const postRejected = runCmd(
        [
          'node',
          CLI,
          'new',
          postTarget,
          '--preset',
          'ts-library',
          '--template',
          postTagRepo,
          '--no-install',
        ],
        scratch,
        env,
      )
      expect(postRejected.exitCode).toBe(2)
      expect(postRejected.stderr).toContain('requires @shaulavo/standards >= 9.0.0')
      expect(existsSync(postTarget)).toBe(false)

      // 2. Dirty local HEAD: committed HEAD requires 9.0.0, working tree lowers it to 0.1.1; Copier renders working tree.
      writeFileSync(
        join(postTagRepo, 'template/.standards.json'),
        '{\n  "minVersion": "0.1.1"\n}\n',
      )
      const dirtyTarget = join(scratch, 'dirty-head-target')
      const dirtyOk = runCmd(
        [
          'node',
          CLI,
          'new',
          dirtyTarget,
          '--preset',
          'ts-library',
          '--template',
          postTagRepo,
          '--vcs-ref',
          'HEAD',
          '--no-install',
        ],
        scratch,
        env,
      )
      expect({ exitCode: dirtyOk.exitCode, output: dirtyOk.output }).toMatchObject({ exitCode: 0 })
      expect(existsSync(join(dirtyTarget, 'package.json'))).toBe(true)

      // 3. Plain template directory nested inside an enclosing Git repo gets a valid released workflow pin.
      const enclosing = join(scratch, 'enclosing-git')
      mkdirSync(enclosing, { recursive: true })
      mustRun(['git', 'init', '-q'], enclosing, env)
      const nestedPlain = join(enclosing, 'plain-template')
      mkdirSync(nestedPlain, { recursive: true })
      cpSync(join(REPO_ROOT, 'copier.yml'), join(nestedPlain, 'copier.yml'))
      cpSync(join(REPO_ROOT, 'template'), join(nestedPlain, 'template'), {
        recursive: true,
        verbatimSymlinks: true,
      })
      const plainTarget = join(scratch, 'nested-plain-target')
      const plainOk = runCmd(
        [
          'node',
          CLI,
          'new',
          plainTarget,
          '--preset',
          'ts-library',
          '--template',
          nestedPlain,
          '--package',
          `file:${tarball}`,
        ],
        scratch,
        env,
      )
      expect({ exitCode: plainOk.exitCode, output: plainOk.output }).toMatchObject({ exitCode: 0 })
      const ci = readFileSync(join(plainTarget, '.github/workflows/ci.yml'), 'utf8')
      expect(ci).not.toContain('@None')
      expect(ci).toMatch(
        /uses:\s+ShaulLavo\/standards\/\.github\/workflows\/check\.yml@[0-9a-f]{40}\s+#\s+v0\.1\.0/,
      )
      const doctor = runCmd(
        [join(plainTarget, 'node_modules/.bin/standards'), 'doctor'],
        plainTarget,
        env,
      )
      expect({ exitCode: doctor.exitCode, output: doctor.output }).toMatchObject({ exitCode: 0 })
    },
    CAP_MS,
  )

  test(
    'accepts valid scoped npm names such as @scope/-demo in both CLI and Copier',
    () => {
      const env = envWithCopier()
      const validNames = ['@scope/-demo', '@scope/_demo']
      for (const [index, validName] of validNames.entries()) {
        const target = join(scratch, `scoped-${index}`)
        const result = runCmd(
          [
            'node',
            CLI,
            'new',
            target,
            '--preset',
            'ts-library',
            '--name',
            validName,
            '--template',
            templateRepo,
            '--vcs-ref',
            'v0.1.1',
            '--no-install',
          ],
          scratch,
          env,
        )
        expect({ exitCode: result.exitCode, output: result.output }).toMatchObject({ exitCode: 0 })
        const manifest = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')) as {
          readonly name: string
        }
        expect(manifest.name).toBe(validName)
      }
    },
    CAP_MS,
  )

  test(
    'delegates revision and config resolution solely to Copier (multi-doc YAML, v1.0-r1, remote main~1, required questions)',
    () => {
      const baseEnv = envWithCopier()
      const realCopier = locateBinary('copier', baseEnv)

      // 1. Multi-document copier.yml + default-less required surface + PEP 440 v1.0-r1 post-release tag.
      const multiDocRepo = join(scratch, 'copier-parity-repo')
      createTaggedTemplateRepo(multiDocRepo, 'v1.0')
      const baseYaml = readFileSync(join(multiDocRepo, 'copier.yml'), 'utf8')
      const splitYaml = baseYaml
        .replace(
          '_subdirectory: template\n_answers_file: .copier-answers.yml',
          '_subdirectory: template\n---\n_answers_file: .custom-answers.yml',
        )
        .replace('    - library\n    - web\n', '')
        .replace('  default: library\n', '')
      writeFileSync(join(multiDocRepo, 'copier.yml'), splitYaml)
      mustRun(['git', 'add', '-A'], multiDocRepo, baseEnv)
      mustRun(['git', 'commit', '-q', '-m', 'Multi-doc YAML and v1.0-r1'], multiDocRepo, baseEnv)
      mustRun(['git', 'tag', 'v1.0-r1'], multiDocRepo, baseEnv)

      const shimDir = join(scratch, 'interactive-answer-shim')
      mkdirSync(shimDir, { recursive: true })
      const shimPath = join(shimDir, 'copier')
      writeFileSync(
        shimPath,
        [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          `REAL_COPIER=${JSON.stringify(realCopier)}`,
          'if [ "${1:-}" = "--version" ]; then exec "$REAL_COPIER" "$@"; fi',
          'exec "$REAL_COPIER" copy --defaults --data surface=cli "${@:2}"',
          '',
        ].join('\n'),
      )
      chmodSync(shimPath, 0o755)

      const multiTarget = join(scratch, 'multi-doc-target')
      const multiResult = runCmd(
        ['node', CLI, 'new', multiTarget, '--template', multiDocRepo, '--no-install'],
        scratch,
        withPrependedPath(shimDir, baseEnv),
      )
      expect({ exitCode: multiResult.exitCode, output: multiResult.output }).toMatchObject({
        exitCode: 0,
      })
      const customAnswers = readFileSync(join(multiTarget, '.custom-answers.yml'), 'utf8')
      expect(customAnswers).toContain('_commit: v1.0-r1')
      expect(customAnswers).toContain('surface: cli')

      // 2. Remote file:// Git source with --vcs-ref main~1 (parent of an incompatible HEAD commit).
      const remoteRepo = join(scratch, 'remote-tilde-repo')
      createTaggedTemplateRepo(remoteRepo, 'v0.1.2')
      commitTemplateChange(remoteRepo, 'v9.0.0', {
        'template/.standards.json': '{\n  "minVersion": "9.0.0"\n}\n',
      })
      const tildeTarget = join(scratch, 'remote-tilde-target')
      const tildeResult = runCmd(
        [
          'node',
          CLI,
          'new',
          tildeTarget,
          '--preset',
          'ts-library',
          '--template',
          pathToFileURL(remoteRepo).href,
          '--vcs-ref',
          'main~1',
          '--no-install',
        ],
        scratch,
        baseEnv,
      )
      expect({ exitCode: tildeResult.exitCode, output: tildeResult.output }).toMatchObject({
        exitCode: 0,
      })
      const manifest = JSON.parse(readFileSync(join(tildeTarget, '.standards.json'), 'utf8')) as {
        readonly minVersion: string
      }
      expect(manifest.minVersion).toBe('0.1.2')
    },
    CAP_MS,
  )

  test('fails closed with install command when copier is missing from PATH', () => {
    const binDir = restrictedPath('no-copier', ['node', 'bun', 'git'])
    const result = runCmd(
      ['node', CLI, 'new', join(scratch, 'missing-copier'), '--preset', 'ts-library'],
      scratch,
      { ...cleanGitEnv(), PATH: binDir },
    )
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain('copier is missing from PATH')
    expect(result.stderr).toContain('uv tool install copier==9.19.1')
  })

  test('fails closed with install command when bun is missing from PATH', () => {
    const binDir = restrictedPath('no-bun', ['node', 'copier', 'git'])
    const result = runCmd(
      ['node', CLI, 'new', join(scratch, 'missing-bun'), '--preset', 'ts-library'],
      scratch,
      { ...cleanGitEnv(), PATH: binDir },
    )
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain('bun is missing from PATH')
    expect(result.stderr).toContain('https://bun.sh/install')
  })

  test('fails closed with install command when git is missing from PATH', () => {
    const binDir = restrictedPath('no-git', ['node', 'copier', 'bun'])
    const result = runCmd(
      ['node', CLI, 'new', join(scratch, 'missing-git'), '--preset', 'ts-library'],
      scratch,
      { ...cleanGitEnv(), PATH: binDir },
    )
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain('git is missing from PATH')
    expect(result.stderr).toContain('https://git-scm.com')
  })

  test('rejects unknown preset, unknown flag, missing dir, and non-empty target dir', () => {
    const env = envWithCopier()
    const badPreset = runCmd(
      ['node', CLI, 'new', join(scratch, 'x'), '--preset', 'rust-app'],
      scratch,
      env,
    )
    expect(badPreset.exitCode).toBe(2)
    expect(badPreset.stderr).toContain('unknown preset "rust-app"')

    const badFlag = runCmd(['node', CLI, 'new', join(scratch, 'x'), '--trust'], scratch, env)
    expect(badFlag.exitCode).toBe(2)
    expect(badFlag.stderr).toContain('rejected argument --trust')

    const missingDir = runCmd(['node', CLI, 'new'], scratch, env)
    expect(missingDir.exitCode).toBe(2)
    expect(missingDir.stderr).toContain('missing <dir>')

    const nonEmpty = join(scratch, 'existing-dir')
    mkdirSync(nonEmpty, { recursive: true })
    writeFileSync(join(nonEmpty, 'README.md'), '# Existing\n')
    const refused = runCmd(
      ['node', CLI, 'new', nonEmpty, '--preset', 'ts-library', '--template', templateRepo],
      scratch,
      env,
    )
    expect(refused.exitCode).toBe(2)
    expect(refused.stderr).toContain('docs/repo-contract.md#adoption')
  })

  test(
    'scaffolds --preset go-library without requiring .standards.json or bun on PATH',
    () => {
      const target = join(scratch, 'my-go-lib')
      const baseEnv = envWithCopier()
      const pathWithoutBun = (baseEnv.PATH ?? '')
        .split(':')
        .filter((dir) => dir.length > 0 && !existsSync(join(dir, 'bun')))
        .join(':')
      const envNoBun = { ...baseEnv, PATH: pathWithoutBun }
      const created = runCmd(
        [
          'node',
          CLI,
          'new',
          target,
          '--preset',
          'go-library',
          '--template',
          templateRepo,
          '--vcs-ref',
          'v0.1.1',
          '--no-install',
        ],
        scratch,
        envNoBun,
      )
      expect({ exitCode: created.exitCode, output: created.output }).toMatchObject({ exitCode: 0 })
      expect(existsSync(join(target, 'go.mod'))).toBe(true)
      expect(existsSync(join(target, 'lib.go'))).toBe(true)
      expect(existsSync(join(target, '.golangci.yml'))).toBe(true)
      expect(existsSync(join(target, 'package.json'))).toBe(false)
      expect(existsSync(join(target, '.standards.json'))).toBe(false)
      expect(created.stdout).toContain('go mod tidy')
      expect(created.stdout).toContain('./scripts/check.sh')
      expect(created.stdout).not.toContain('bun install')
      expect(created.stdout).not.toContain('bun run check')
    },
    CAP_MS,
  )

  test(
    'scaffolds --preset rust-library, installs standards, generates Cargo.lock, and passes bun run check',
    () => {
      const target = join(scratch, 'my-rust-lib')
      const env = envWithCopier()
      const created = runCmd(
        [
          'node',
          CLI,
          'new',
          target,
          '--preset',
          'rust-library',
          '--template',
          templateRepo,
          '--vcs-ref',
          'v0.1.1',
          '--package',
          `file:${tarball}`,
        ],
        scratch,
        env,
      )
      expect({ exitCode: created.exitCode, output: created.output }).toMatchObject({ exitCode: 0 })
      expect(existsSync(join(target, 'Cargo.toml'))).toBe(true)
      expect(existsSync(join(target, 'Cargo.lock'))).toBe(true)
      expect(existsSync(join(target, 'src/lib.rs'))).toBe(true)
      expect(existsSync(join(target, 'rustfmt.toml'))).toBe(true)
      expect(existsSync(join(target, 'clippy.toml'))).toBe(true)
      expect(existsSync(join(target, 'package.json'))).toBe(true)
      expect(existsSync(join(target, '.standards.json'))).toBe(true)
      expect(existsSync(join(target, '.oxlintrc.json'))).toBe(false)
      expect(existsSync(join(target, 'scripts/check.sh'))).toBe(false)
      expect(created.stdout).toContain('bun install')
      expect(created.stdout).toContain('cargo generate-lockfile')
      expect(created.stdout).toContain('bun run check')
      expect(created.stdout).not.toContain('./scripts/check.sh')
      const check = runCmd(['bun', 'run', 'check'], target, env)
      expect({ exitCode: check.exitCode, output: check.output }).toMatchObject({ exitCode: 0 })
      expect(check.output).toContain('standards rust:')
    },
    CAP_MS,
  )
})
