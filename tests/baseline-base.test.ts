import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { comparisonBase, joinRawPath, requireWithinRepo } from '../src/baseline/base.ts'

function readAtBase(cwd: string, file: string, env: NodeJS.ProcessEnv) {
  return comparisonBase(cwd, env).readBaseline(file)
}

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

test('readAtBase handles live in-repo symlinks consistently, dangling links, and fails closed on symlink loops', () => {
  const outer = mkdtempSync(join(tmpdir(), 'standards-read-at-base-links-'))
  try {
    const dir = join(outer, 'repo')
    mkdirSync(join(dir, '.baselines'), { recursive: true })
    mkdirSync(join(dir, 'actual'), { recursive: true })
    git(dir, ['init', '-q', '-b', 'main'])

    const oldBlob = `${JSON.stringify({ entries: [{ key: 'old', allowance: 1, reason: 'old' }] }, null, 2)}\n`
    const actualBlob = `${JSON.stringify({ entries: [{ key: 'actual', allowance: 1, reason: 'actual' }] }, null, 2)}\n`
    writeFileSync(join(dir, '.baselines', 'gates.json'), oldBlob)
    writeFileSync(join(dir, 'actual', 'gates.json'), actualBlob)
    git(dir, ['add', '.'])
    git(dir, ['commit', '-q', '-m', 'base'])
    git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])

    const linkRepo = join(outer, 'repo-link')
    symlinkSync(dir, linkRepo)

    // 1. Live in-repo symlink (.baselines -> actual) reads actual/gates.json across all spellings.
    rmSync(join(dir, '.baselines'), { recursive: true })
    symlinkSync(join(dir, 'actual'), join(dir, '.baselines'))
    expect(readAtBase(dir, '.baselines/gates.json', {})).toBe(actualBlob)
    expect(readAtBase(dir, join(dir, '.baselines', 'gates.json'), {})).toBe(actualBlob)
    expect(readAtBase(linkRepo, '.baselines/gates.json', {})).toBe(actualBlob)
    expect(readAtBase(dir, join(linkRepo, '.baselines', 'gates.json'), {})).toBe(actualBlob)
    expect(readAtBase(join(dir, '.baselines'), 'gates.json', {})).toBe(actualBlob)

    // 2. Dangling symlink on the baseline file falls back to the parent directory.
    rmSync(join(dir, '.baselines'))
    mkdirSync(join(dir, '.baselines'), { recursive: true })
    symlinkSync(join(outer, 'does-not-exist.json'), join(dir, '.baselines', 'gates.json'))
    expect(readAtBase(dir, '.baselines/gates.json', {})).toBe(oldBlob)
    expect(readAtBase(dir, join(linkRepo, '.baselines', 'gates.json'), {})).toBe(oldBlob)

    // 3. Self-referential symlink loop fails closed across both real and aliased roots.
    rmSync(join(dir, '.baselines'), { recursive: true })
    symlinkSync('.baselines', join(dir, '.baselines'))
    expect(() => readAtBase(dir, '.baselines/gates.json', {})).toThrow()
    expect(() => readAtBase(dir, join(dir, '.baselines', 'gates.json'), {})).toThrow()
    expect(() => readAtBase(dir, join(linkRepo, '.baselines', 'gates.json'), {})).toThrow()
  } finally {
    rmSync(outer, { recursive: true, force: true })
  }
})

test('readAtBase preserves filesystem order when .. follows a symlink', () => {
  const outer = mkdtempSync(join(tmpdir(), 'standards-read-at-base-dotdot-'))
  try {
    const dir = join(outer, 'repo')
    mkdirSync(join(dir, 'actual', 'sub'), { recursive: true })
    git(dir, ['init', '-q', '-b', 'main'])

    const rootBlob = `${JSON.stringify({ entries: [{ key: 'root', allowance: 1, reason: 'root' }] }, null, 2)}\n`
    const actualBlob = `${JSON.stringify({ entries: [{ key: 'actual', allowance: 1, reason: 'actual' }] }, null, 2)}\n`
    writeFileSync(join(dir, 'gates.json'), rootBlob)
    writeFileSync(join(dir, 'actual', 'gates.json'), actualBlob)
    git(dir, ['add', '.'])
    git(dir, ['commit', '-q', '-m', 'base'])
    git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])

    const linkDir = join(dir, 'link')
    symlinkSync(join(dir, 'actual', 'sub'), linkDir)
    const rawAbs = `${linkDir}${path.sep}..${path.sep}gates.json`
    const linkParentCwd = `${linkDir}${path.sep}..`

    // Live file: relative from symlink, absolute symlink/../gates.json, and cwd symlink/.. all resolve to actual/gates.json.
    expect(readAtBase(linkDir, '../gates.json', {})).toBe(actualBlob)
    expect(readAtBase(join(dir, 'actual', 'sub'), '../gates.json', {})).toBe(actualBlob)
    expect(readAtBase(dir, rawAbs, {})).toBe(actualBlob)
    expect(readAtBase(linkParentCwd, 'gates.json', {})).toBe(actualBlob)

    // POSIX filename with a colon prefix (e.g. C:link) must not be treated as a Windows drive path.
    if (path.sep === '/') {
      symlinkSync(join(dir, 'actual', 'sub'), join(dir, 'C:link'))
      expect(readAtBase(dir, 'C:link/../gates.json', {})).toBe(actualBlob)
    }

    // Missing working-tree file: same filesystem path order holds.
    rmSync(join(dir, 'actual', 'gates.json'))
    expect(readAtBase(linkDir, '../gates.json', {})).toBe(actualBlob)
    expect(readAtBase(dir, rawAbs, {})).toBe(actualBlob)
    expect(readAtBase(linkParentCwd, 'gates.json', {})).toBe(actualBlob)
    if (path.sep === '/') {
      expect(readAtBase(dir, 'C:link/../gates.json', {})).toBe(actualBlob)
    }
  } finally {
    rmSync(outer, { recursive: true, force: true })
  }
})

test('joinRawPath handles Windows drive-relative paths and preserves POSIX colon names', () => {
  expect(joinRawPath('/repo', 'C:link/../gates.json', path.posix)).toBe(
    '/repo/C:link/../gates.json',
  )
  expect(joinRawPath('C:\\repo', 'C:gates.json', path.win32)).toBe('C:\\repo\\gates.json')
  expect(joinRawPath('C:\\repo', 'C:link\\..\\gates.json', path.win32)).toBe(
    'C:\\repo\\link\\..\\gates.json',
  )
  expect(joinRawPath('C:\\repo', 'C:\\repo\\gates.json', path.win32)).toBe('C:\\repo\\gates.json')
  expect(joinRawPath('C:\\repo', 'D:gates.json', path.win32)).toBe(
    path.win32.resolve('C:\\repo', 'D:gates.json'),
  )
  expect(() =>
    requireWithinRepo(
      'C:\\repo',
      joinRawPath('C:\\repo', 'D:gates.json', path.win32),
      'D:gates.json',
      path.win32,
    ),
  ).toThrow(/outside repository root/)
})

test('requireWithinRepo rejects Windows cross-drive paths and accepts nested paths', () => {
  expect(
    requireWithinRepo(
      'C:\\repo',
      'C:\\repo\\.baselines\\gates.json',
      '.baselines\\gates.json',
      path.win32,
    ),
  ).toBe('.baselines\\gates.json')
  expect(() =>
    requireWithinRepo('C:\\repo', 'D:\\gates.json', 'D:\\gates.json', path.win32),
  ).toThrow(/outside repository root/)
  expect(() =>
    requireWithinRepo('C:\\repo', 'C:\\other\\gates.json', '..\\other\\gates.json', path.win32),
  ).toThrow(/outside repository root/)
})

test('readAtBase resolves local default branch via origin/HEAD before falling back to origin/main', () => {
  const outer = mkdtempSync(join(tmpdir(), 'standards-origin-head-'))
  try {
    const dir = join(outer, 'repo')
    mkdirSync(join(dir, '.baselines'), { recursive: true })
    git(dir, ['init', '-q', '-b', 'master'])

    const masterBlob = `${JSON.stringify({ entries: [{ key: 'master', allowance: 1, reason: 'master' }] }, null, 2)}\n`
    const mainBlob = `${JSON.stringify({ entries: [{ key: 'main', allowance: 1, reason: 'main' }] }, null, 2)}\n`
    const nbspBlob = `${JSON.stringify({ entries: [{ key: 'nbsp', allowance: 1, reason: 'nbsp' }] }, null, 2)}\n`
    const baselineFile = join(dir, '.baselines', 'gates.json')
    writeFileSync(baselineFile, masterBlob)
    git(dir, ['add', '.'])
    git(dir, ['commit', '-q', '-m', 'master base'])
    git(dir, ['update-ref', 'refs/remotes/origin/master', 'HEAD'])
    git(dir, ['update-ref', 'refs/remotes/origin/release/v1', 'HEAD'])
    git(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master'])

    // On stale-main, origin/master gives masterBlob while origin/main gives mainBlob.
    git(dir, ['checkout', '-q', '-b', 'stale-main'])
    writeFileSync(baselineFile, mainBlob)
    git(dir, ['add', '.'])
    git(dir, ['commit', '-q', '-m', 'stale main'])
    git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
    expect(readAtBase(dir, '.baselines/gates.json', {})).toBe(masterBlob)

    // Dangling origin/HEAD must fall back to origin/main even if a tag shares the full ref spelling.
    git(dir, [
      'update-ref',
      'refs/tags/refs/remotes/origin/unfetched',
      'refs/remotes/origin/master',
    ])
    git(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/unfetched'])
    expect(readAtBase(dir, '.baselines/gates.json', {})).toBe(mainBlob)

    // Valid tracking ref names with trailing non-ASCII whitespace (U+00A0, U+0085) are not trimmed.
    writeFileSync(baselineFile, nbspBlob)
    git(dir, ['add', '.'])
    git(dir, ['commit', '-q', '-m', 'nbsp ref'])
    for (const suffix of ['\u00a0', '\u0085']) {
      const refName = `refs/remotes/origin/release/v1${suffix}`
      git(dir, ['update-ref', refName, 'HEAD'])
      git(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', refName])
      expect(readAtBase(dir, '.baselines/gates.json', {})).toBe(nbspBlob)
    }

    // Tracking refs containing Git-valid non-UTF-8 bytes (0xff) resolve without falling back to origin/main.
    execFileSync(
      'python3',
      [
        '-c',
        'import subprocess, sys; ref = b"refs/remotes/origin/raw-\\xff"; subprocess.run([b"git", b"update-ref", ref, b"refs/remotes/origin/master"], check=True); subprocess.run([b"git", b"symbolic-ref", b"refs/remotes/origin/HEAD", ref], check=True)',
      ],
      { cwd: dir, stdio: 'pipe' },
    )
    expect(readAtBase(dir, '.baselines/gates.json', {})).toBe(masterBlob)

    // When origin/HEAD points at an unrelated commit, error cites origin/master (or origin/HEAD for non-UTF-8 refs).
    git(dir, ['checkout', '-q', '--orphan', 'orphan-branch'])
    writeFileSync(baselineFile, mainBlob)
    git(dir, ['add', '.'])
    git(dir, ['commit', '-q', '-m', 'orphan'])
    git(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master'])
    expect(() => readAtBase(dir, '.baselines/gates.json', {})).toThrow(
      /HEAD and origin\/master share no fetched history.*git fetch --unshallow origin master/,
    )
    // A valid branch starting with U+FEFF (UTF-8 BOM) preserves the BOM in the advice.
    const bomRef = 'refs/remotes/origin/\ufeffmaster'
    git(dir, ['update-ref', bomRef, 'refs/remotes/origin/master'])
    git(dir, ['symbolic-ref', 'refs/remotes/origin/HEAD', bomRef])
    expect(() => readAtBase(dir, '.baselines/gates.json', {})).toThrow(
      /HEAD and origin\/\ufeffmaster share no fetched history, so the comparison base is unknown\. Run: git fetch --unshallow origin \ufeffmaster$/,
    )
    execFileSync(
      'python3',
      [
        '-c',
        'import subprocess; ref = b"refs/remotes/origin/raw-\\xff"; subprocess.run([b"git", b"symbolic-ref", b"refs/remotes/origin/HEAD", ref], check=True)',
      ],
      { cwd: dir, stdio: 'pipe' },
    )
    expect(() => readAtBase(dir, '.baselines/gates.json', {})).toThrow(
      /HEAD and origin\/HEAD share no fetched history, so the comparison base is unknown\. Run: git fetch --unshallow origin$/,
    )
  } finally {
    rmSync(outer, { recursive: true, force: true })
  }
})
