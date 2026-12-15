import { execFileSync } from 'node:child_process'
import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { ci, repo, cleanup } from './release-helpers.ts'

afterEach(cleanup)

const names = ['first', 'second']
const packages = names.map((name) => ({
  name,
  path: `p/${name}/package.json`,
  changelog: `p/${name}/CHANGELOG.md`,
}))
const policy = { packages, versioning: 'changesets', ci, tags: { format: 'package' } }
const config = { fixed: [names], ignore: ['ignored'], format: false, baseBranch: 'main' }
const first = { name: 'first', version: '0.1.0' }
const second = { name: 'second', version: '0.1.0', dependencies: { first: 'workspace:^0.1.0' } }
const files = {
  '.gitignore': 'node_modules/\n',
  'standards.json': { release: policy },
  'package.json': { name: 'root', private: true, workspaces: ['p/*'] },
  'p/first/package.json': first,
  'p/second/package.json': second,
  'p/ignored/package.json': { name: 'ignored', version: '0.1.0' },
  '.changeset/config.json': config,
  '.changeset/README.md': 'Keep me',
  '.changeset/empty.md': '---\n---\n',
  '.changeset/skip.md': '---\nignored: patch\n---\n',
  '.changeset/one.md': '---\nfirst: patch\n---\nFix a bug.\n',
}

test('the locked CLI agrees on fixed expansion, consumed empty changesets, ignored IDs and workspace ranges', () => {
  const r = repo({ ...files, 'standards.json': { release: { ...policy, lockfile: 'bun.lock' } } })
  execFileSync('bun', ['install', '--lockfile-only', '--ignore-scripts'], {
    cwd: r.root,
    stdio: 'pipe',
  })
  r.commit()
  mkdirSync(r.path('node_modules/@changesets'), { recursive: true })
  symlinkSync(
    dirname(require.resolve('@changesets/cli/package.json')),
    r.path('node_modules/@changesets/cli'),
  )
  const planned = r.run(0, 'prepare', '--dry-run')
  expect(planned.packages).toMatchObject([
    { primaryTag: 'first@0.1.1' },
    { primaryTag: 'second@0.1.1' },
  ])
  expect(r.git('status', '--porcelain')).toBe('')
  expect(r.run(0, 'prepare')).toEqual(planned)
  expect(existsSync(r.path('.changeset/empty.md'))).toBe(false)
  expect(r.read('.changeset/skip.md')).toBe(files['.changeset/skip.md'])
  expect(r.read('p/second/package.json')).toContain('workspace:^0.1.1')
  r.write('.changeset/empty.md', files['.changeset/empty.md'])
  expect(r.run(1, 'verify', '--working-tree').diagnostics[0]).toContain('Expected deletion')
  rmSync(r.path('.changeset/empty.md'))
  rmSync(r.path('.changeset/skip.md'))
  expect(r.run(1, 'verify', '--working-tree').diagnostics[0]).toContain('skip.md')
}, 30000)

test('preparation rejects prereleases, forbidden intent and empty plans before calling the CLI', () => {
  const changes = [
    { extra: { '.changeset/pre.json': '{}' }, message: 'Prereleases' },
    {
      extra: { 'package.json': { workspaces: ['!p/ignored/'] } },
      message: 'positive workspace pattern',
    },
    { extra: { '.changeset/one.md': '---\nfirst: minor\n---\n' }, message: 'Forbidden minor' },
    { extra: { '.changeset/one.md': '---\n---\n' }, message: 'zero version bumps' },
    {
      extra: { 'p/second/package.json': { ...second, version: '0.2.0' } },
      message: 'Wrong base version',
    },
  ]
  for (const { extra, message } of changes) {
    const r = repo({ ...files, ...extra })
    expect(r.run(2, 'prepare').diagnostics[0]).toContain(message)
    expect(r.git('status', '--porcelain')).toBe('')
  }
})

test('the status audit rejects disagreement before invoking version', () => {
  const r = repo(files)
  const dir = 'node_modules/@changesets/cli/'
  r.write(dir + 'package.json', {
    name: '@changesets/cli',
    version: '1.0.0',
    bin: { changeset: 'bin.mjs' },
  })
  r.write(
    dir + 'bin.mjs',
    `import {writeFileSync} from 'node:fs'
  if(process.argv[2]==='version') writeFileSync('unexpected','called')
  else writeFileSync(process.argv.at(-1),'{"changesets":[],"releases":[]}')`,
  )
  expect(r.run(2, 'prepare').diagnostics[0]).toContain('disagrees')
  expect(r.git('status', '--porcelain')).toBe('')
})

test('Bun lock permits matching workspace edits and preserves omitted root version, external integrity and all other data', () => {
  const lock = {
    lockfileVersion: 1,
    workspaces: { '': { name: 'root' }, 'p/first': first, 'p/second': second },
    packages: { external: ['external@1.0.0', '', {}, 'sha512-abc'] },
  }
  const r = repo({
    ...files,
    'package.json': { ...files['package.json'], workspaces: ['p/*/', '!p/excluded/'] },
    'p/excluded/package.json': first,
    'standards.json': { release: { ...policy, lockfile: 'bun.lock' } },
    'bun.lock': lock,
  })
  const update = (text: string) => text.replaceAll('0.1.0', '0.1.1')
  for (const pkg of packages) r.write(pkg.path, update(r.read(pkg.path)))
  for (const id of ['one', 'empty']) rmSync(r.path(`.changeset/${id}.md`))
  const expected = update(r.read('bun.lock')).replace('{', '{ // Bun JSONC')
  r.write('bun.lock', expected)
  expect(r.run(0, 'verify', '--working-tree').eligible).toBe(true)
  for (const changed of [
    expected.replace('abc', 'xyz'),
    expected.replace('"root"', '"root", "version":"0.1.1"'),
    expected.replace('workspace:^', 'workspace:~'),
  ]) {
    r.write('bun.lock', changed)
    expect(r.run(1, 'verify', '--working-tree').diagnostics[0]).toContain('bun.lock')
  }
  r.write('bun.lock', expected.replace('{', '{"packages":{},'))
  expect(r.run(2, 'verify', '--working-tree').diagnostics[0]).toContain('twice')
  r.write('bun.lock', expected.slice(0, -3))
  expect(r.run(2, 'verify', '--working-tree').diagnostics[0]).toContain('cannot parse')
})
