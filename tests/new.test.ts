import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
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
import {
  REPO_ROOT,
  cleanGitEnv,
  commitTemplateChange,
  createTaggedTemplateRepo,
  ensureCopierBin,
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
  createTaggedTemplateRepo(templateRepo, 'v0.1.0')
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
          'v0.1.0',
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
      expect(answers).toContain('_commit: v0.1.0')
      expect(answers).not.toContain('standards_package')
      expect(answers).not.toContain(tarball)

      // CLAUDE.md is a real symlink to AGENTS.md.
      expect(lstatSync(join(target, 'CLAUDE.md')).isSymbolicLink()).toBe(true)
      expect(readlinkSync(join(target, 'CLAUDE.md'))).toBe('AGENTS.md')

      // Full check passes in the fresh repo (with zero commits) including publint and consumer smoke.
      const check = runCmd(['bun', 'run', 'check'], target, env)
      expect({ exitCode: check.exitCode, output: check.output }).toMatchObject({ exitCode: 0 })
      expect(check.output).toContain('standards doctor: 23 checks passed.')
      expect(check.output).toContain(
        'packed tarball passes publint and works in a clean isolated consumer',
      )
    },
    CAP_MS,
  )

  test('fails closed before rendering when template minVersion exceeds installed package', () => {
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
  })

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
})
