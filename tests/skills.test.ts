import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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
  const cacheRoot = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'standards')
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
  upstreamDir: string,
  upstreamCommit: string,
  manifestOverrides?: (manifest: Record<string, unknown>) => void,
): void {
  const manifest: Record<string, unknown> = {
    schemaVersion: 1,
    harnesses: ['claude-code', 'codex', 'cursor', 'antigravity'],
    sources: {
      pstack: {
        repository: `file://${upstreamDir}`,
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
          runs: ['claude-code', 'cursor'],
        },
        capabilities: ['subagents', 'named-agents'],
        siblingSkills: [],
        helperScripts: [],
        namedAgents: ['review-bot'],
        unsupported: {
          codex: ['requires named agent review-bot'],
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
          skills: ['./skills/alpha', './skills/beta'],
        },
      ],
    }),
    'skills/sources.json': json(manifest),
    'skills/alpha/SKILL.md': [
      '---',
      'name: alpha',
      'description: Local alpha skill calling upstream gamma.',
      'license: MIT',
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
    },
    CAP_MS,
  )

  test('standards skills validate passes on this repository', () => {
    const result = runSkills(['validate'])
    expect({ exitCode: result.exitCode, output: result.output }).toMatchObject({ exitCode: 0 })
    expect(result.stdout).toContain('3 local skills validated (49 upstream entries pinned)')
  })

  test(
    'malformed skill frontmatter fails both skills-ref and standards skills validate',
    () => {
      const upstream = join(scratch, 'bad-frontmatter-up')
      const commit = createSyntheticUpstream(upstream)
      const workspace = join(scratch, 'bad-frontmatter-ws')
      createSyntheticWorkspace(workspace, upstream, commit)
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
})

describe('Cold-install gate', () => {
  test('installs local and pinned upstream skills byte-for-byte into a fresh directory', () => {
    const upstream = join(scratch, 'cold-up')
    const commit = createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'cold-ws')
    createSyntheticWorkspace(workspace, upstream, commit)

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

    const installedTree = snapshotTree(dest)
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
    expect(installedTree).toEqual(expectedTree)

    const validated = runSkills(['validate', workspace, '--installed', dest])
    expect({ exitCode: validated.exitCode, output: validated.output }).toMatchObject({
      exitCode: 0,
    })
    expect(validated.stdout).toContain('2 local and 2 upstream skills validated')

    // Refuses to overwrite a non-empty destination without --force.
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
    expect(second.stderr).toContain('is not empty')

    // Overwrites cleanly with --force, and fetches pinned upstream commit via git when --upstream-dir is omitted.
    const fetched = runSkills([
      'install',
      '--dest',
      dest,
      '--skills-dir',
      join(workspace, 'skills'),
      '--force',
    ])
    expect({ exitCode: fetched.exitCode, output: fetched.output }).toMatchObject({ exitCode: 0 })
    expect(snapshotTree(dest)).toEqual(expectedTree)
  })

  test('cold install fails closed on mismatched upstream commit SHA', () => {
    const upstream = join(scratch, 'mismatch-up')
    createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'mismatch-ws')
    const wrongSha = '0000000000000000000000000000000000000000'
    createSyntheticWorkspace(workspace, upstream, wrongSha)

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
    createSyntheticWorkspace(workspace, upstream, commit)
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
    createSyntheticWorkspace(workspace, upstream, commit)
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

  test('rejects a missing declared helper script', () => {
    const upstream = join(scratch, 'missing-script-up')
    const commit = createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'missing-script-ws')
    createSyntheticWorkspace(workspace, upstream, commit, (manifest) => {
      const skills = manifest.skills as Record<string, unknown>[]
      if (skills[0]) skills[0].helperScripts = ['scripts/missing.sh']
    })
    const result = runSkills(['validate', workspace])
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain('declared helper script "scripts/missing.sh" is missing')
  })

  test('rejects a load-only harness missing an unsupported explanation', () => {
    const upstream = join(scratch, 'missing-unsupported-up')
    const commit = createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'missing-unsupported-ws')
    createSyntheticWorkspace(workspace, upstream, commit, (manifest) => {
      const skills = manifest.skills as Record<string, unknown>[]
      if (skills[1]) delete skills[1].unsupported
    })
    const result = runSkills(['validate', workspace])
    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain('declare why in "unsupported.codex"')
  })

  test('rejects an adapted local skill missing PROVENANCE.md or upstream SHA', () => {
    const upstream = join(scratch, 'adapted-up')
    const commit = createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'adapted-ws')
    createSyntheticWorkspace(workspace, upstream, commit, (manifest) => {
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

  test('rejects an unlisted local skill directory and marketplace drift', () => {
    const upstream = join(scratch, 'unlisted-up')
    const commit = createSyntheticUpstream(upstream)
    const workspace = join(scratch, 'unlisted-ws')
    createSyntheticWorkspace(workspace, upstream, commit)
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
        plugins: [{ name: 'fixture-skills', skills: ['./skills/alpha'] }],
      }),
    )
    const drift = runSkills(['validate', workspace])
    expect(drift.exitCode).toBe(2)
    expect(drift.stderr).toContain('plugin skills do not match skills/')
  })
})
