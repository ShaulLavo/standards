import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readAtBase } from '../src/baseline/base.ts'

function git(cwd: string, args: readonly string[]): void {
  execFileSync('git', args, {
    cwd,
    env: {
      PATH: process.env.PATH ?? '',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
    stdio: 'pipe',
  })
}

test('readAtBase resolves repo-relative paths independent of the working tree', () => {
  const outer = mkdtempSync(join(tmpdir(), 'standards-read-at-base-'))
  try {
    const dir = join(outer, 'repo')
    mkdirSync(join(dir, '.baselines'), { recursive: true })
    mkdirSync(join(dir, 'sub', '.baselines'), { recursive: true })
    git(dir, ['init', '-q', '-b', 'main'])

    const initial = `${JSON.stringify({ entries: [{ key: 'k1', allowance: 1, reason: 'base' }] }, null, 2)}\n`
    const subInitial = `${JSON.stringify({ entries: [{ key: 'sub', allowance: 1, reason: 'sub' }] }, null, 2)}\n`
    const baselineFile = join(dir, '.baselines', 'gates.json')
    writeFileSync(baselineFile, initial)
    writeFileSync(join(dir, 'sub', '.baselines', 'gates.json'), subInitial)
    git(dir, ['add', '.'])
    git(dir, ['commit', '-q', '-m', 'base'])
    git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])

    const linkRepo = join(outer, 'repo-link')
    symlinkSync(dir, linkRepo)

    // Delete the working-tree baseline file.
    rmSync(baselineFile)
    expect(readAtBase(dir, '.baselines/gates.json', {})).toBe(initial)
    expect(readAtBase(dir, baselineFile, {})).toBe(initial)
    expect(readAtBase(linkRepo, '.baselines/gates.json', {})).toBe(initial)
    expect(readAtBase(dir, join(linkRepo, '.baselines', 'gates.json'), {})).toBe(initial)
    expect(readAtBase(join(dir, 'sub'), '.baselines/gates.json', {})).toBe(subInitial)

    // Replace the parent directory with a regular file (ENOTDIR in working tree).
    rmSync(join(dir, '.baselines'), { recursive: true })
    expect(readAtBase(dir, '.baselines/gates.json', {})).toBe(initial)
    writeFileSync(join(dir, '.baselines'), 'not a directory')
    expect(readAtBase(dir, '.baselines/gates.json', {})).toBe(initial)
    expect(readAtBase(dir, baselineFile, {})).toBe(initial)
    expect(readAtBase(dir, join(linkRepo, '.baselines', 'gates.json'), {})).toBe(initial)

    // Paths outside the repository fail closed.
    expect(() => readAtBase(dir, '../outside.json', {})).toThrow(/outside repository root/)
    expect(() => readAtBase(dir, join(outer, 'outside.json'), {})).toThrow(
      /outside repository root/,
    )
    expect(() => readAtBase(dir, '.', {})).toThrow(/outside repository root/)
  } finally {
    rmSync(outer, { recursive: true, force: true })
  }
})
