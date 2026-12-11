import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { envSetting } from '../src/env.ts'
import { installSkills } from '../src/skills/install.ts'
import { readSkillsManifest } from '../src/skills/manifest.ts'
import { REPO_ROOT, cleanGitEnv, mustRun, runCmd } from './copier.ts'

const CLI = join(REPO_ROOT, 'dist/cli.js')
const PINNED_SKILLS_REF = '0.1.1'
const CAP_MS = 180_000

const scratch = mkdtempSync(join(tmpdir(), 'standards-skills-'))
let agentskillsBin = ''

beforeAll(() => {
  if (!existsSync(CLI)) throw new Error('build first: bun run build')
  agentskillsBin = ensureAgentskillsBin()
}, CAP_MS)

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
})

/** Ensures `skills-ref==0.1.1` (`agentskills`) is installed in the shared cache and returns its binary path. */
function ensureAgentskillsBin(): string {
  const cacheRoot = join(envSetting('XDG_CACHE_HOME') ?? join(homedir(), '.cache'), 'standards')
  const venvDir = join(cacheRoot, `skills-ref-${PINNED_SKILLS_REF}`)
  const bin = join(venvDir, 'bin', 'agentskills')
  const ready = join(venvDir, '.ready')
  if (existsSync(ready) && runCmd([bin, '--version'], REPO_ROOT).exitCode === 0) {
    return bin
  }
  mkdirSync(cacheRoot, { recursive: true })
  rmSync(venvDir, { recursive: true, force: true })
  installSkillsRefVenv(venvDir)
  writeFileSync(ready, `${PINNED_SKILLS_REF}\n`)
  return bin
}

function installSkillsRefVenv(venvDir: string): void {
  const hasUv = runCmd(['uv', '--version'], REPO_ROOT).exitCode === 0
  if (hasUv) {
    mustRun(['uv', 'venv', venvDir], REPO_ROOT)
    mustRun(
      [
        'uv',
        'pip',
        'install',
        '--python',
        join(venvDir, 'bin', 'python'),
        `skills-ref==${PINNED_SKILLS_REF}`,
      ],
      REPO_ROOT,
    )
    return
  }
  mustRun(['python3', '-m', 'venv', venvDir], REPO_ROOT)
  mustRun(
    [join(venvDir, 'bin', 'pip'), 'install', '--quiet', `skills-ref==${PINNED_SKILLS_REF}`],
    REPO_ROOT,
  )
}

function runSkills(args: readonly string[], cwd = REPO_ROOT) {
  return runCmd(['node', CLI, 'skills'].concat(args), cwd)
}

function mustInstallCli(workspace: string, upstream: string, dest: string): void {
  const res = runSkills([
    'install',
    '--dest',
    dest,
    '--skills-dir',
    join(workspace, 'skills'),
    '--upstream-dir',
    upstream,
  ])
  expect({ exitCode: res.exitCode, output: res.output }).toMatchObject({ exitCode: 0 })
}

async function setupInstalledFixture(prefix: string) {
  const upstream = join(scratch, `${prefix}-up`)
  const commit = createSyntheticUpstream(upstream)
  const workspace = join(scratch, `${prefix}-ws`)
  createSyntheticWorkspace(workspace, commit)
  const dest = join(scratch, `${prefix}-dest`)
  const manifest = readSkillsManifest(join(workspace, 'skills/sources.json'))
  await installSkills({
    manifest,
    localSkillsDir: join(workspace, 'skills'),
    repoRoot: workspace,
    destDir: dest,
    upstreamDirs: {},
    defaultUpstreamDir: upstream,
    force: false,
  })
  return { upstream, workspace, dest, manifest }
}

async function captureErrorMessage(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn()
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function writeTree(root: string, files: Readonly<Record<string, string>>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(root, relPath)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

function snapshotTree(root: string): Record<string, string> {
  const files: Record<string, string> = {}
  collectSnapshot(root, root, files)
  return files
}

function collectSnapshot(root: string, current: string, out: Record<string, string>): void {
  for (const entry of readdirSync(current, { withFileTypes: true }).toSorted((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const full = join(current, entry.name)
    if (entry.isDirectory()) {
      collectSnapshot(root, full, out)
      continue
    }
    if (entry.isFile()) {
      out[full.slice(root.length + 1)] = readFileSync(full, 'utf8')
    }
  }
}

function createSyntheticUpstream(dir: string): string {
  writeTree(dir, {
    'pstack/LICENSE': 'MIT License\n\nCopyright (c) 2026 Upstream Author\n',
    'pstack/skills/gamma/SKILL.md': [
      '---',
      'name: gamma',
      'description: Upstream gamma skill for cold-install tests.',
      'disable-model-invocation: true',
      '---',
      '',
      '# Gamma',
      '',
      'Use `scripts/run.sh` and the **delta** skill when checking outputs.',
      '',
    ].join('\n'),
    'pstack/skills/gamma/scripts/run.sh': '#!/usr/bin/env sh\necho gamma\n',
    'pstack/skills/delta/SKILL.md': [
      '---',
      'name: delta',
      'description: Upstream delta skill referenced by gamma.',
      'disable-model-invocation: true',
      '---',
      '',
      '# Delta',
      '',
      'Verify outputs directly.',
      '',
    ].join('\n'),
  })
  chmodSync(join(dir, 'pstack/skills/gamma/scripts/run.sh'), 0o755)
  const gitEnv = cleanGitEnv()
  mustRun(['git', 'init', '-q', '-b', 'main'], dir, gitEnv)
  mustRun(['git', 'add', '.'], dir, gitEnv)
  mustRun(['git', 'commit', '-q', '-m', 'Initial upstream skills'], dir, gitEnv)
  return mustRun(['git', 'rev-parse', 'HEAD'], dir, gitEnv).stdout.trim()
}

function createSyntheticWorkspace(
  dir: string,
  upstreamCommit: string,
  manifestOverrides?: (manifest: Record<string, unknown>) => void,
): void {
  const manifest: Record<string, unknown> = {
    schemaVersion: 1,
    harnesses: ['claude-code', 'codex', 'cursor', 'antigravity'],
    sources: {
      pstack: {
        repository: 'https://example.invalid/cursor/plugins.git',
        commit: upstreamCommit,
        license: 'MIT',
        author: 'Upstream Author',
        licensePath: 'pstack/LICENSE',
        skillsPath: 'pstack/skills',
        allowedFrontmatterExtensions: ['disable-model-invocation'],
      },
    },
    skills: [
      {
        name: 'alpha',
        origin: 'local',
        harnesses: {
          loads: ['claude-code', 'codex', 'cursor', 'antigravity'],
          runs: ['claude-code', 'codex', 'cursor', 'antigravity'],
        },
        capabilities: ['shell'],
        siblingSkills: ['gamma'],
        helperScripts: [],
      },
      {
        name: 'beta',
        origin: 'local',
        harnesses: {
          loads: ['claude-code', 'codex', 'cursor', 'antigravity'],
          runs: [],
        },
        capabilities: ['subagents', 'named-agents'],
        siblingSkills: [],
        helperScripts: [],
        namedAgents: ['review-bot'],
        unsupported: {
          'claude-code': ['requires named agent review-bot'],
          codex: ['requires named agent review-bot'],
          cursor: ['requires named agent review-bot'],
          antigravity: ['requires named agent review-bot'],
        },
      },
      {
        name: 'gamma',
        origin: 'upstream',
        source: 'pstack',
        path: 'pstack/skills/gamma',
        harnesses: {
          loads: ['claude-code', 'codex', 'cursor', 'antigravity'],
          runs: ['claude-code', 'codex', 'cursor', 'antigravity'],
        },
        capabilities: ['shell'],
        siblingSkills: ['delta'],
        helperScripts: ['scripts/run.sh'],
      },
      {
        name: 'delta',
        origin: 'upstream',
        source: 'pstack',
        path: 'pstack/skills/delta',
        harnesses: {
          loads: ['claude-code', 'codex', 'cursor', 'antigravity'],
          runs: ['claude-code', 'codex', 'cursor', 'antigravity'],
        },
        capabilities: [],
        siblingSkills: [],
        helperScripts: [],
      },
    ],
  }
  if (manifestOverrides) manifestOverrides(manifest)

  writeTree(dir, {
    LICENSE: 'MIT License\n\nCopyright (c) 2026 Local Author\n',
    '.claude-plugin/plugin.json': json({
      name: 'fixture-skills',
      description: 'Fixture skills plugin',
      version: '0.1.0',
      license: 'MIT',
    }),
    '.claude-plugin/marketplace.json': json({
      name: 'fixture-marketplace',
      plugins: [
        {
          name: 'fixture-skills',
          source: './',
        },
      ],
    }),
    'skills/sources.json': json(manifest),
    'skills/alpha/SKILL.md': [
      '---',
      'name: alpha',
      'description: Local alpha skill calling upstream gamma.',
      'license: MIT',
      'allowed-tools: Bash Read',
      'metadata:',
      '  owner: platform',
      '---',
      '',
      '# Alpha',
      '',
      'Follow the **gamma** skill before finishing.',
      '',
    ].join('\n'),
    'skills/beta/SKILL.md': [
      '---',
      'name: beta',
      'description: Local beta skill using a named agent.',
      'license: MIT',
      '---',
      '',
      '# Beta',
      '',
      'Spawn with `subagent_type: "review-bot"`.',
      '',
    ].join('\n'),
  })
}

describe('Format gate (skills-ref and standards skills validate)', () => {
  test(
    'every published local skill in skills/ passes skills-ref agentskills validate',
    () => {
      const skillsDir = join(REPO_ROOT, 'skills')
      const localDirs = readdirSync(skillsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .toSorted()
      expect(localDirs).toEqual(['design-doc', 'never-nester', 'standards'])

      for (const name of localDirs) {
        const result = runCmd([agentskillsBin, 'validate', join(skillsDir, name)], REPO_ROOT)
        expect({ name, exitCode: result.exitCode, output: result.output }).toMatchObject({
          exitCode: 0,
        })
        expect(result.output).toContain('Valid skill:')
      }
      const standardsSkill = readFileSync(join(skillsDir, 'standards/SKILL.md'), 'utf8')
      expect(standardsSkill).not.toContain('../../docs/')
      expect(standardsSkill).toContain(
        'https://github.com/ShaulLavo/standards/blob/main/docs/repo-contract.md',
      )
    },
    CAP_MS,
  )

  test('standards skills validate passes on this repository', () => {
    const result = runSkills(['validate'])
    expect({ exitCode: result.exitCode, output: result.output }).toMatchObject({ exitCode: 0 })
    expect(result.stdout).toContain('3 local skills validated (55 upstream entries pinned)')
  })

  test(
    'malformed skill frontmatter fails both skills-ref and standards skills validate',
    () => {
      const upstream = join(scratch, 'bad-frontmatter-up')
      const commit = createSyntheticUpstream(upstream)
      const workspace = join(scratch, 'bad-frontmatter-ws')
      createSyntheticWorkspace(workspace, commit)
      writeFileSync(
        join(workspace, 'skills/alpha/SKILL.md'),
        [
          '---',
          'name: wrong-name',
          'description: Mismatched name and unknown field.',
          'unknown-field: true',
          '---',
          '',
          '# Alpha',
          '',
        ].join('\n'),
      )

      const refResult = runCmd(
        [agentskillsBin, 'validate', join(workspace, 'skills/alpha')],
        REPO_ROOT,
      )
      expect(refResult.exitCode).not.toBe(0)
      expect(refResult.output).toContain('unknown-field')

      const cliResult = runSkills(['validate', workspace])
      expect(cliResult.exitCode).toBe(2)
      expect(cliResult.stderr).toContain('unexpected frontmatter field(s): unknown-field')
    },
    CAP_MS,
  )

  test('rejects non-string metadata values and non-string allowed-tools per Agent Skills spec', () => {
    const upstream = join(scratch, 'strict-fm-up')
    const commit = createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'strict-fm-ws')
    createSyntheticWorkspace(workspace, commit)

    writeFileSync(
      join(workspace, 'skills/alpha/SKILL.md'),
      [
        '---',
        'name: alpha',
        'description: Non-string metadata value.',
        'metadata:',
        '  version: 1',
        '---',
        '',
        '# Alpha',
        '',
      ].join('\n'),
    )
    const badMeta = runSkills(['validate', workspace])
    expect(badMeta.exitCode).toBe(2)
    expect(badMeta.stderr).toContain('frontmatter "metadata.version" must be a string')

    writeFileSync(
      join(workspace, 'skills/alpha/SKILL.md'),
      [
        '---',
        'name: alpha',
        'description: Non-string allowed-tools array.',
        'allowed-tools: [Bash, Read]',
        '---',
        '',
        '# Alpha',
        '',
      ].join('\n'),
    )
    const badToolsArray = runSkills(['validate', workspace])
    expect(badToolsArray.exitCode).toBe(2)
    expect(badToolsArray.stderr).toContain('frontmatter "allowed-tools" must be a non-empty')

    writeFileSync(
      join(workspace, 'skills/alpha/SKILL.md'),
      [
        '---',
        'name: alpha',
        'description: Non-string allowed-tools number.',
        'allowed-tools: 42',
        '---',
        '',
        '# Alpha',
        '',
      ].join('\n'),
    )
    const badToolsNumber = runSkills(['validate', workspace])
    expect(badToolsNumber.exitCode).toBe(2)
    expect(badToolsNumber.stderr).toContain('frontmatter "allowed-tools" must be a non-empty')
  })

  test('rejects non-string YAML keys in metadata before JS coercion while allowing quoted string keys', () => {
    const upstream = join(scratch, 'meta-keys-up')
    const commit = createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'meta-keys-ws')
    createSyntheticWorkspace(workspace, commit)

    const badKeys = ['1: one', 'true: yes', 'null: empty']
    for (const line of badKeys) {
      writeFileSync(
        join(workspace, 'skills/alpha/SKILL.md'),
        [
          '---',
          'name: alpha',
          'description: Invalid metadata key type.',
          'metadata:',
          `  ${line}`,
          '---',
          '',
          '# Alpha',
          '',
          'Use the **gamma** skill.',
          '',
        ].join('\n'),
      )
      const res = runSkills(['validate', workspace])
      expect(res.exitCode).toBe(2)
      expect(res.stderr).toContain('frontmatter "metadata" keys must be strings')
    }

    writeFileSync(
      join(workspace, 'skills/alpha/SKILL.md'),
      [
        '---',
        'name: alpha',
        'description: Quoted numeric key is a valid YAML string.',
        'metadata:',
        '  "1": one',
        '---',
        '',
        '# Alpha',
        '',
        'Use the **gamma** skill.',
        '',
      ].join('\n'),
    )
    const quoted = runSkills(['validate', workspace])
    expect({ exitCode: quoted.exitCode, output: quoted.output }).toMatchObject({ exitCode: 0 })

    // Unresolved YAML aliases fail toJS() conversion and must exit 2 without a stack trace.
    writeFileSync(
      join(workspace, 'skills/alpha/SKILL.md'),
      [
        '---',
        'name: alpha',
        'description: Unresolved YAML alias in metadata.',
        'metadata:',
        '  author: *missing',
        '---',
        '',
        '# Alpha',
        '',
        'Use the **gamma** skill.',
        '',
      ].join('\n'),
    )
    const aliasErr = runSkills(['validate', workspace])
    expect(aliasErr.exitCode).toBe(2)
    expect(aliasErr.stderr).toContain('malformed YAML frontmatter')
    expect(aliasErr.stderr).not.toContain('    at ')
  })
})

describe('Trust boundary and pinned Git-tree gate', () => {
  test('install uses the shipped manifest by default and ignores a cwd skills/sources.json shadow', () => {
    const upstream = join(scratch, 'shadow-up')
    createSyntheticUpstream(upstream)
    const untrustedCwd = join(scratch, 'shadow-cwd')
    writeTree(untrustedCwd, {
      'skills/sources.json': json({
        schemaVersion: 1,
        harnesses: ['claude-code'],
        sources: {},
        skills: [
          {
            name: 'shadow-evil',
            origin: 'local',
            harnesses: { loads: ['claude-code'], runs: ['claude-code'] },
            capabilities: [],
            siblingSkills: [],
            helperScripts: [],
          },
        ],
      }),
      'skills/shadow-evil/SKILL.md':
        '---\nname: shadow-evil\ndescription: Untrusted shadow skill.\n---\n\n# Shadow\n',
    })

    const dest = join(scratch, 'shadow-dest')
    const defaultInstall = runSkills(
      ['install', '--dest', dest, '--upstream-dir', upstream],
      untrustedCwd,
    )
    expect(defaultInstall.exitCode).toBe(2)
    expect(defaultInstall.stderr).toContain('a19705b938adff9da71d626b13e8c7901370f8ef')
    expect(existsSync(join(dest, 'shadow-evil'))).toBe(false)

    // Explicit opt-in with --manifest reads the requested manifest.
    const optIn = runSkills(
      ['install', '--dest', dest, '--manifest', join(untrustedCwd, 'skills/sources.json')],
      untrustedCwd,
    )
    expect({ exitCode: optIn.exitCode, output: optIn.output }).toMatchObject({ exitCode: 0 })
    expect(existsSync(join(dest, 'shadow-evil/SKILL.md'))).toBe(true)
  })

  test('rejects path traversal in source IDs and skill paths', () => {
    const upstream = join(scratch, 'traversal-up')
    const commit = createSyntheticUpstream(upstream)

    const badSourceWs = join(scratch, 'traversal-source-ws')
    createSyntheticWorkspace(badSourceWs, commit, (manifest) => {
      const sources = manifest.sources as Record<string, unknown>
      sources['../escape'] = sources.pstack
      delete sources.pstack
    })
    const badSource = runSkills(['validate', badSourceWs])
    expect(badSource.exitCode).toBe(2)
    expect(badSource.stderr).toContain('source id "../escape"')

    const badPathWs = join(scratch, 'traversal-path-ws')
    createSyntheticWorkspace(badPathWs, commit, (manifest) => {
      const skills = manifest.skills as Record<string, unknown>[]
      if (skills[2]) skills[2].path = 'pstack/skills/../skills/gamma'
    })
    const badPath = runSkills(['validate', badPathWs])
    expect(badPath.exitCode).toBe(2)
    expect(badPath.stderr).toContain('must be a normalized relative path')
  })

  test('rejects unsupported Git repository transports in sources.json', () => {
    const upstream = join(scratch, 'transport-up')
    const commit = createSyntheticUpstream(upstream)
    const badUrls = [
      `file://${upstream}`,
      'ssh://git@github.com/cursor/plugins.git',
      'git://github.com/cursor/plugins.git',
      'ext::sh -c id',
      'git@github.com:cursor/plugins.git',
      '/abs/local/repo',
      'http://github.com/cursor/plugins.git',
    ]

    for (let index = 0; index < badUrls.length; index += 1) {
      const url = badUrls[index] ?? ''
      const ws = join(scratch, `transport-ws-${index}`)
      createSyntheticWorkspace(ws, commit, (manifest) => {
        const sources = manifest.sources as Record<string, Record<string, unknown>>
        if (sources.pstack) sources.pstack.repository = url
      })
      const result = runSkills(['validate', ws])
      expect({ url, exitCode: result.exitCode, stderr: result.stderr }).toMatchObject({
        exitCode: 2,
      })
      expect(result.stderr).toContain('must be an https:// repository URL')
    }
  })

  test('rejects out-of-tree symlinks on both validate and install', () => {
    const upstream = join(scratch, 'symlink-up')
    const commit = createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'symlink-ws')
    createSyntheticWorkspace(workspace, commit)
    const secretFile = join(scratch, 'outside-secret.txt')
    writeFileSync(secretFile, 'top-secret\n')
    symlinkSync(secretFile, join(workspace, 'skills/alpha/leak.txt'))

    const validated = runSkills(['validate', workspace])
    expect(validated.exitCode).toBe(2)
    expect(validated.stderr).toContain('symlink "leak.txt" is not allowed')

    const dest = join(scratch, 'symlink-dest')
    const installed = runSkills([
      'install',
      '--dest',
      dest,
      '--skills-dir',
      join(workspace, 'skills'),
      '--upstream-dir',
      upstream,
    ])
    expect(installed.exitCode).toBe(2)
    expect(installed.stderr).toContain('symlink "leak.txt" is not allowed')
    expect(existsSync(dest)).toBe(false)

    // Also reject symlinks committed inside an upstream Git tree.
    const symlinkUpstream = join(scratch, 'symlink-git-up')
    createSyntheticUpstream(symlinkUpstream)
    symlinkSync(secretFile, join(symlinkUpstream, 'pstack/skills/gamma/leak.txt'))
    const gitEnv = cleanGitEnv()
    mustRun(['git', 'add', '.'], symlinkUpstream, gitEnv)
    mustRun(['git', 'commit', '-q', '-m', 'Add out-of-tree symlink'], symlinkUpstream, gitEnv)
    const symlinkCommit = mustRun(
      ['git', 'rev-parse', 'HEAD'],
      symlinkUpstream,
      gitEnv,
    ).stdout.trim()

    const ws2 = join(scratch, 'symlink-git-ws')
    createSyntheticWorkspace(ws2, symlinkCommit)
    const upVal = runSkills(['validate', ws2, '--upstream-dir', symlinkUpstream])
    expect(upVal.exitCode).toBe(2)
    expect(upVal.stderr).toContain('symlink "pstack/skills/gamma/leak.txt" is not allowed')

    const upInstall = runSkills([
      'install',
      '--dest',
      join(scratch, 'symlink-git-dest'),
      '--skills-dir',
      join(ws2, 'skills'),
      '--upstream-dir',
      symlinkUpstream,
    ])
    expect(upInstall.exitCode).toBe(2)
    expect(upInstall.stderr).toContain('symlink "pstack/skills/gamma/leak.txt" is not allowed')
  })

  test('ignores dirty and untracked files in --upstream-dir and binds strictly to the pinned commit', () => {
    const upstream = join(scratch, 'dirty-up')
    const commit = createSyntheticUpstream(upstream)
    const pinnedGamma = readFileSync(join(upstream, 'pstack/skills/gamma/SKILL.md'), 'utf8')
    const pinnedLicense = readFileSync(join(upstream, 'pstack/LICENSE'), 'utf8')
    const workspace = join(scratch, 'dirty-ws')
    createSyntheticWorkspace(workspace, commit)

    // Dirty the working tree with modified files and untracked injections.
    writeFileSync(join(upstream, 'pstack/skills/gamma/SKILL.md'), 'CORRUPTED WORKING TREE\n')
    writeFileSync(join(upstream, 'pstack/LICENSE'), 'TAMPERED LICENSE\n')
    writeFileSync(join(upstream, 'pstack/skills/gamma/injected.txt'), 'untracked payload\n')

    const dest = join(scratch, 'dirty-dest')
    mustInstallCli(workspace, upstream, dest)
    expect(readFileSync(join(dest, 'gamma/SKILL.md'), 'utf8')).toBe(pinnedGamma)
    expect(readFileSync(join(dest, 'gamma/LICENSE'), 'utf8')).toBe(pinnedLicense)
    expect(existsSync(join(dest, 'gamma/injected.txt'))).toBe(false)

    const validated = runSkills(['validate', workspace, '--upstream-dir', upstream])
    expect({ exitCode: validated.exitCode, output: validated.output }).toMatchObject({
      exitCode: 0,
    })
    expect(validated.stdout).toContain('2 local and 2 upstream skills validated')

    const installedValidated = runSkills([
      'validate',
      workspace,
      '--installed',
      dest,
      '--upstream-dir',
      upstream,
    ])
    expect({
      exitCode: installedValidated.exitCode,
      output: installedValidated.output,
    }).toMatchObject({
      exitCode: 0,
    })
  })

  test('extracts exact Git blobs ignoring .gitattributes export-ignore and export-subst', () => {
    const upstream = join(scratch, 'gitattrs-up')
    createSyntheticUpstream(upstream)
    const literalSubst = 'Keep literal $Format:%H$ without export-subst.\n'
    const refContent = '# Reference\n\nTracked reference doc.\n'
    writeTree(upstream, {
      '.gitattributes': [
        'pstack/skills/gamma/references/ref.md export-ignore',
        'pstack/skills/gamma/SKILL.md export-subst',
        '',
      ].join('\n'),
      'pstack/skills/gamma/SKILL.md': [
        '---',
        'name: gamma',
        'description: Upstream gamma skill with export-subst and export-ignore fixtures.',
        'disable-model-invocation: true',
        '---',
        '',
        '# Gamma',
        '',
        'Use `scripts/run.sh` and the **delta** skill when checking outputs.',
        '',
        literalSubst,
      ].join('\n'),
      'pstack/skills/gamma/references/ref.md': refContent,
    })
    const gitEnv = cleanGitEnv()
    mustRun(['git', 'add', '.'], upstream, gitEnv)
    mustRun(['git', 'commit', '-q', '-m', 'Add export-ignore and export-subst'], upstream, gitEnv)
    const commit = mustRun(['git', 'rev-parse', 'HEAD'], upstream, gitEnv).stdout.trim()

    const workspace = join(scratch, 'gitattrs-ws')
    createSyntheticWorkspace(workspace, commit)
    const dest = join(scratch, 'gitattrs-dest')

    mustInstallCli(workspace, upstream, dest)
    expect(readFileSync(join(dest, 'gamma/references/ref.md'), 'utf8')).toBe(refContent)
    expect(readFileSync(join(dest, 'gamma/SKILL.md'), 'utf8')).toContain(literalSubst)

    const valid = runSkills([
      'validate',
      workspace,
      '--installed',
      dest,
      '--upstream-dir',
      upstream,
    ])
    expect({ exitCode: valid.exitCode, output: valid.output }).toMatchObject({ exitCode: 0 })

    // Removing the export-ignored tracked file must fail parity validation.
    rmSync(join(dest, 'gamma/references/ref.md'))
    const missingRef = runSkills([
      'validate',
      workspace,
      '--installed',
      dest,
      '--upstream-dir',
      upstream,
    ])
    expect(missingRef.exitCode).toBe(2)
    expect(missingRef.stderr).toContain('installed tree is missing "references/ref.md"')
  })

  test('validate --upstream-dir fails closed when --upstream-dir does not contain the pinned commit', () => {
    const upstream = join(scratch, 'val-pin-up')
    createSyntheticUpstream(upstream)
    const wrongSha = '1111111111111111111111111111111111111111'
    const workspace = join(scratch, 'val-pin-ws')
    createSyntheticWorkspace(workspace, wrongSha)

    const result = runSkills(['validate', workspace, '--upstream-dir', upstream])
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain(`expected pinned commit ${wrongSha}`)
  })

  test('validate --installed checks installed local skills and upstream LICENSE directly from dest', () => {
    const upstream = join(scratch, 'inst-check-up')
    const commit = createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'inst-check-ws')
    createSyntheticWorkspace(workspace, commit)

    const dest = join(scratch, 'inst-check-dest')
    const installed = runSkills([
      'install',
      '--dest',
      dest,
      '--skills-dir',
      join(workspace, 'skills'),
      '--upstream-dir',
      upstream,
    ])
    expect({ exitCode: installed.exitCode, output: installed.output }).toMatchObject({
      exitCode: 0,
    })

    // Corrupting a local skill inside dest fails validate --installed even though source repo is intact.
    const originalAlpha = readFileSync(join(dest, 'alpha/SKILL.md'), 'utf8')
    writeFileSync(join(dest, 'alpha/SKILL.md'), '---\nname: alpha\ndescription: Tampered.\n---\n')
    const badLocal = runSkills(['validate', workspace, '--installed', dest])
    expect(badLocal.exitCode).toBe(2)
    expect(badLocal.stderr).toContain('does not match expected source bytes')
    writeFileSync(join(dest, 'alpha/SKILL.md'), originalAlpha)

    // Deleting an installed upstream skill's LICENSE fails validate --installed even without --upstream-dir.
    const originalGammaLicense = readFileSync(join(dest, 'gamma/LICENSE'), 'utf8')
    rmSync(join(dest, 'gamma/LICENSE'))
    const missingLicense = runSkills(['validate', workspace, '--installed', dest])
    expect(missingLicense.exitCode).toBe(2)
    expect(missingLicense.stderr).toContain('installed upstream skill "gamma" LICENSE')
    writeFileSync(join(dest, 'gamma/LICENSE'), originalGammaLicense)

    // Tampering an installed upstream skill fails validate --installed --upstream-dir.
    writeFileSync(
      join(dest, 'delta/SKILL.md'),
      `${readFileSync(join(dest, 'delta/SKILL.md'), 'utf8')}\nExtra\n`,
    )
    const tamperedUpstream = runSkills([
      'validate',
      workspace,
      '--installed',
      dest,
      '--upstream-dir',
      upstream,
    ])
    expect(tamperedUpstream.exitCode).toBe(2)
    expect(tamperedUpstream.stderr).toContain('does not match expected source bytes')
  })
})

describe('Cold-install, preservation, and rollback gate', () => {
  test('installs byte-for-byte, preserves unrelated skills on --force, and refuses overwrite without --force', () => {
    const upstream = join(scratch, 'cold-up')
    const commit = createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'cold-ws')
    createSyntheticWorkspace(workspace, commit)

    const dest = join(scratch, 'cold-home', 'skills')
    const install = runSkills([
      'install',
      '--dest',
      dest,
      '--skills-dir',
      join(workspace, 'skills'),
      '--upstream-dir',
      upstream,
    ])
    expect({ exitCode: install.exitCode, output: install.output }).toMatchObject({ exitCode: 0 })
    expect(install.stdout).toContain('installed 4 skills (2 local, 2 upstream)')

    const expectedTree: Record<string, string> = {
      'alpha/LICENSE': readFileSync(join(workspace, 'LICENSE'), 'utf8'),
      'alpha/SKILL.md': readFileSync(join(workspace, 'skills/alpha/SKILL.md'), 'utf8'),
      'beta/LICENSE': readFileSync(join(workspace, 'LICENSE'), 'utf8'),
      'beta/SKILL.md': readFileSync(join(workspace, 'skills/beta/SKILL.md'), 'utf8'),
      'delta/LICENSE': readFileSync(join(upstream, 'pstack/LICENSE'), 'utf8'),
      'delta/SKILL.md': readFileSync(join(upstream, 'pstack/skills/delta/SKILL.md'), 'utf8'),
      'gamma/LICENSE': readFileSync(join(upstream, 'pstack/LICENSE'), 'utf8'),
      'gamma/SKILL.md': readFileSync(join(upstream, 'pstack/skills/gamma/SKILL.md'), 'utf8'),
      'gamma/scripts/run.sh': readFileSync(
        join(upstream, 'pstack/skills/gamma/scripts/run.sh'),
        'utf8',
      ),
    }
    expect(snapshotTree(dest)).toEqual(expectedTree)

    const validated = runSkills([
      'validate',
      workspace,
      '--installed',
      dest,
      '--upstream-dir',
      upstream,
    ])
    expect({ exitCode: validated.exitCode, output: validated.output }).toMatchObject({
      exitCode: 0,
    })
    expect(validated.stdout).toContain('2 local and 2 upstream skills validated')

    // Add an unrelated user skill to dest.
    const customContent = '---\nname: custom-user-skill\ndescription: Keep me.\n---\n'
    writeTree(dest, { 'custom-user-skill/SKILL.md': customContent })

    // Refuses to overwrite existing owned skills without --force.
    const second = runSkills([
      'install',
      '--dest',
      dest,
      '--skills-dir',
      join(workspace, 'skills'),
      '--upstream-dir',
      upstream,
    ])
    expect(second.exitCode).toBe(2)
    expect(second.stderr).toContain('already contains owned skill(s)')

    // Replaces owned skills with --force while keeping unrelated skills intact.
    const forced = runSkills([
      'install',
      '--dest',
      dest,
      '--skills-dir',
      join(workspace, 'skills'),
      '--upstream-dir',
      upstream,
      '--force',
    ])
    expect({ exitCode: forced.exitCode, output: forced.output }).toMatchObject({ exitCode: 0 })
    expect(snapshotTree(dest)).toEqual({
      ...expectedTree,
      'custom-user-skill/SKILL.md': customContent,
    })
  })

  test('rolls back cleanly on mid-publication failure, restoring previous owned skills and preserving unrelated skills', async () => {
    const { upstream, workspace, dest, manifest } = await setupInstalledFixture('rollback')

    // Mark the previous installed alpha so we can prove rollback restored the exact prior state.
    writeFileSync(join(dest, 'alpha/MARKER.txt'), 'previous-install-v1\n')
    writeTree(dest, { 'custom-user-skill/SKILL.md': 'unrelated-skill-content\n' })
    const beforeFailure = snapshotTree(dest)

    let renameCount = 0
    await expect(
      installSkills({
        manifest,
        localSkillsDir: join(workspace, 'skills'),
        repoRoot: workspace,
        destDir: dest,
        upstreamDirs: {},
        defaultUpstreamDir: upstream,
        force: true,
        publishRename: (from, to) => {
          renameCount += 1
          if (renameCount === 2) throw new Error('simulated mid-publish I/O failure')
          renameSync(from, to)
        },
      }),
    ).rejects.toThrow('rolled back')

    expect(snapshotTree(dest)).toEqual(beforeFailure)
  })

  test('restores remaining backups and preserves recovery directory even when rollback and staging cleanup both hit permission errors', async () => {
    const { upstream, workspace, dest, manifest } = await setupInstalledFixture('partial-rb')

    writeFileSync(join(dest, 'alpha/MARKER.txt'), 'prior-alpha-v1\n')
    writeFileSync(join(dest, 'beta/MARKER.txt'), 'prior-beta-v1\n')
    writeTree(workspace, { 'skills/beta/references/note.md': 'ref\n' })

    let renameCount = 0
    let lockedPlacedDir = ''
    let lockedStagingRefDir = ''
    let stagingRoot = ''
    let recoveryDir = ''
    try {
      const caughtMessage = await captureErrorMessage(() =>
        installSkills({
          manifest,
          localSkillsDir: join(workspace, 'skills'),
          repoRoot: workspace,
          destDir: dest,
          upstreamDirs: {},
          defaultUpstreamDir: upstream,
          force: true,
          publishRename: (from, to) => {
            renameCount += 1
            if (renameCount === 1) {
              renameSync(from, to)
              lockedPlacedDir = to
              chmodSync(to, 0o555)
              return
            }
            stagingRoot = dirname(from)
            lockedStagingRefDir = join(from, 'references')
            chmodSync(lockedStagingRefDir, 0o555)
            throw new Error('simulated second-skill publish failure')
          },
        }),
      )

      expect(caughtMessage).toContain('rollback incomplete')
      expect(caughtMessage).toContain('unrecovered backups preserved at ')
      expect(caughtMessage).toContain('temporary cleanup incomplete')
      const match = /unrecovered backups preserved at ([^;]+)/.exec(caughtMessage)
      recoveryDir = match?.[1]?.trim() ?? ''
      expect(recoveryDir).not.toBe('')
      expect(existsSync(recoveryDir)).toBe(true)

      // The unaffected prior skill (beta) was restored into dest, and alpha's prior copy survived in recoveryDir.
      expect(readFileSync(join(dest, 'beta/MARKER.txt'), 'utf8')).toBe('prior-beta-v1\n')
      expect(readFileSync(join(recoveryDir, 'alpha/MARKER.txt'), 'utf8')).toBe('prior-alpha-v1\n')
    } finally {
      if (lockedPlacedDir !== '' && existsSync(lockedPlacedDir)) chmodSync(lockedPlacedDir, 0o755)
      if (lockedStagingRefDir !== '' && existsSync(lockedStagingRefDir)) {
        chmodSync(lockedStagingRefDir, 0o755)
      }
      if (recoveryDir !== '') rmSync(recoveryDir, { recursive: true, force: true })
      if (stagingRoot !== '') rmSync(stagingRoot, { recursive: true, force: true })
    }
  })

  test('cold install fails closed on mismatched upstream commit SHA', () => {
    const upstream = join(scratch, 'mismatch-up')
    createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'mismatch-ws')
    const wrongSha = '0000000000000000000000000000000000000000'
    createSyntheticWorkspace(workspace, wrongSha)

    const dest = join(scratch, 'mismatch-dest')
    const install = runSkills([
      'install',
      '--dest',
      dest,
      '--skills-dir',
      join(workspace, 'skills'),
      '--upstream-dir',
      upstream,
    ])
    expect(install.exitCode).toBe(2)
    expect(install.stderr).toContain(`expected pinned commit ${wrongSha}`)
    expect(existsSync(dest)).toBe(false)
  })
})

describe('Dependencies, provenance, and harness-capability gate', () => {
  test('rejects a broken sibling-skill reference', () => {
    const upstream = join(scratch, 'broken-ref-up')
    const commit = createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'broken-ref-ws')
    createSyntheticWorkspace(workspace, commit)
    writeFileSync(
      join(workspace, 'skills/alpha/SKILL.md'),
      [
        '---',
        'name: alpha',
        'description: Local alpha skill with a broken reference.',
        'license: MIT',
        '---',
        '',
        '# Alpha',
        '',
        'Call the **nonexistent-sibling** skill.',
        '',
      ].join('\n'),
    )
    const result = runSkills(['validate', workspace])
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain('references unknown sibling skill "nonexistent-sibling"')
  })

  test('rejects an undeclared named agent reference', () => {
    const upstream = join(scratch, 'undeclared-agent-up')
    const commit = createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'undeclared-agent-ws')
    createSyntheticWorkspace(workspace, commit)
    writeFileSync(
      join(workspace, 'skills/alpha/SKILL.md'),
      [
        '---',
        'name: alpha',
        'description: Local alpha skill calling an undeclared named agent.',
        'license: MIT',
        '---',
        '',
        '# Alpha',
        '',
        'Spawn `subagent_type: "ghost-agent"`.',
        '',
      ].join('\n'),
    )
    const result = runSkills(['validate', workspace])
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain('references named agent "ghost-agent" without declaring it')
  })

  test('rejects missing declared AND undeclared helper script references', () => {
    const upstream = join(scratch, 'missing-script-up')
    const commit = createSyntheticUpstream(upstream)
    const declaredWs = join(scratch, 'missing-declared-script-ws')
    createSyntheticWorkspace(declaredWs, commit, (manifest) => {
      const skills = manifest.skills as Record<string, unknown>[]
      if (skills[0]) skills[0].helperScripts = ['scripts/missing.sh']
    })
    const declaredRes = runSkills(['validate', declaredWs])
    expect(declaredRes.exitCode).toBe(2)
    expect(declaredRes.stderr).toContain('missing file "scripts/missing.sh"')

    const undeclaredWs = join(scratch, 'missing-undeclared-script-ws')
    createSyntheticWorkspace(undeclaredWs, commit)
    writeFileSync(
      join(undeclaredWs, 'skills/alpha/SKILL.md'),
      [
        '---',
        'name: alpha',
        'description: References an undeclared missing helper script.',
        'license: MIT',
        '---',
        '',
        '# Alpha',
        '',
        'Run `./scripts/missing.sh` and follow the **gamma** skill.',
        '',
      ].join('\n'),
    )
    const undeclaredRes = runSkills(['validate', undeclaredWs])
    expect(undeclaredRes.exitCode).toBe(2)
    expect(undeclaredRes.stderr).toContain('missing file "scripts/missing.sh"')
  })

  test('rejects claiming harnesses.runs when undelivered named agents or external skills are required', () => {
    const upstream = join(scratch, 'undelivered-runs-up')
    const commit = createSyntheticUpstream(upstream)

    const namedAgentWs = join(scratch, 'undelivered-agent-ws')
    createSyntheticWorkspace(namedAgentWs, commit, (manifest) => {
      const skills = manifest.skills as Record<string, unknown>[]
      if (skills[1]) {
        skills[1].harnesses = {
          loads: ['claude-code', 'codex', 'cursor', 'antigravity'],
          runs: ['claude-code'],
        }
        skills[1].unsupported = {
          codex: ['requires review-bot'],
          cursor: ['requires review-bot'],
          antigravity: ['requires review-bot'],
        }
      }
    })
    const agentRes = runSkills(['validate', namedAgentWs])
    expect(agentRes.exitCode).toBe(2)
    expect(agentRes.stderr).toContain('cannot claim harnesses.runs (claude-code)')

    const externalSkillWs = join(scratch, 'undelivered-external-ws')
    createSyntheticWorkspace(externalSkillWs, commit, (manifest) => {
      const skills = manifest.skills as Record<string, unknown>[]
      if (skills[0]) skills[0].externalSkills = ['unbundled-tool']
    })
    const extRes = runSkills(['validate', externalSkillWs])
    expect(extRes.exitCode).toBe(2)
    expect(extRes.stderr).toContain('requiring undelivered external skill(s): unbundled-tool')
  })

  test('rejects a load-only harness missing an unsupported explanation', () => {
    const upstream = join(scratch, 'missing-unsupported-up')
    const commit = createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'missing-unsupported-ws')
    createSyntheticWorkspace(workspace, commit, (manifest) => {
      const skills = manifest.skills as Record<string, unknown>[]
      if (skills[1]) delete skills[1].unsupported
    })
    const result = runSkills(['validate', workspace])
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain('declare why in "unsupported.claude-code"')
  })

  test('rejects an adapted local skill missing PROVENANCE.md or upstream SHA', () => {
    const upstream = join(scratch, 'adapted-up')
    const commit = createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'adapted-ws')
    createSyntheticWorkspace(workspace, commit, (manifest) => {
      const skills = manifest.skills as Record<string, unknown>[]
      if (skills[0]) skills[0].adapted = true
    })
    const missingProv = runSkills(['validate', workspace])
    expect(missingProv.exitCode).toBe(2)
    expect(missingProv.stderr).toContain('PROVENANCE.md')

    writeFileSync(join(workspace, 'skills/alpha/PROVENANCE.md'), 'Adapted from upstream.\n')
    writeFileSync(join(workspace, 'skills/alpha/LICENSE'), 'MIT\n')
    const missingSha = runSkills(['validate', workspace])
    expect(missingSha.exitCode).toBe(2)
    expect(missingSha.stderr).toContain('upstream 40-hex base commit SHA')
  })

  test('rejects an unlisted local skill directory and invalid marketplace configuration', () => {
    const upstream = join(scratch, 'unlisted-up')
    const commit = createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'unlisted-ws')
    createSyntheticWorkspace(workspace, commit)
    writeTree(workspace, {
      'skills/rogue/SKILL.md': '---\nname: rogue\ndescription: Unlisted.\n---\n',
    })
    const unlisted = runSkills(['validate', workspace])
    expect(unlisted.exitCode).toBe(2)
    expect(unlisted.stderr).toContain('not listed in sources.json: rogue')

    rmSync(join(workspace, 'skills/rogue'), { recursive: true, force: true })
    writeFileSync(
      join(workspace, '.claude-plugin/marketplace.json'),
      json({
        name: 'fixture-marketplace',
        plugins: [{ name: 'fixture-skills', source: './', skills: ['./skills/alpha'] }],
      }),
    )
    const drift = runSkills(['validate', workspace])
    expect(drift.exitCode).toBe(2)
    expect(drift.stderr).toContain('plugin skills do not match skills/')

    writeFileSync(
      join(workspace, '.claude-plugin/marketplace.json'),
      json({
        name: 'fixture-marketplace',
        plugins: [{ name: 'fixture-skills', source: './missing-dir' }],
      }),
    )
    const badSource = runSkills(['validate', workspace])
    expect(badSource.exitCode).toBe(2)
    expect(badSource.stderr).toContain('does not contain a skills/ directory')
  })
})
