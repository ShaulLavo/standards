import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs'
import { parseRelease } from '../src/config/release.ts'
import { options, range } from '../src/release/options.ts'
import { pkg, policy, repo, cleanup } from './release-helpers.ts'

afterEach(cleanup)

const manifest = {
  name: 'sample',
  version: '0.2.20',
  scripts: { test: 'ok' },
  dependencies: { external: '1.0.0' },
}
const original = '0.2.20 v0.2.20 0.2.2 0.2.200 10.2.20 0.2.20+build 0.2.20-rc\r\n0.2.20'
const synced = '0.2.21 v0.2.21 0.2.2 0.2.200 10.2.20 0.2.20+build 0.2.20-rc\r\n0.2.21'
const files = {
  'standards.json': { release: policy },
  'package.json': manifest,
  'version.txt': original,
}

test('release policy rejects ambiguous paths, duplicates and unknown fields', () => {
  for (const path of [
    '../package.json',
    './package.json',
    '/package.json',
    'x//package.json',
    '*/package.json',
    '.git/package.json',
    'x\\package.json',
  ]) {
    expect(() => parseRelease({ ...policy, packages: [{ ...pkg, path }] })).toThrow('literal')
  }
  for (const change of [
    { patchOnly: 1 },
    { extra: 1 },
    { packages: [{ ...pkg, unknown: true }] },
    { packages: [pkg, pkg] },
    { packages: [{ ...pkg, versionSync: ['package.json'] }] },
    { packages: [{ ...pkg, versionSync: ['a', 'a/b'] }] },
    { tags: { format: 'v', extraPrefixes: ['v'] } },
    { packages: [pkg, { name: 'second', path: 'b/package.json' }] },
    { ci: { ...policy.ci, fullRunStep: policy.ci.requiredJob } },
  ])
    expect(() => parseRelease({ ...policy, ...change })).toThrow()
})

test('prepare audits a clean checkout and verifies exact sync bytes including CRLF and token edges', () => {
  const r = repo(files)
  const preview = r.run(0, 'prepare', '--dry-run')
  expect(preview.packages).toEqual([
    {
      name: 'sample',
      directory: '.',
      previousVersion: '0.2.20',
      version: '0.2.21',
      primaryTag: 'v0.2.21',
      extraTags: ['go/v0.2.21'],
      requireGitHead: false,
      deferRelease: false,
    },
  ])
  expect(r.git('status', '--porcelain')).toBe('')
  expect(r.run(0, 'prepare')).toEqual(preview)
  expect(r.read('version.txt')).toBe(synced)
  expect(r.run(2, 'prepare').diagnostics[0]).toContain('clean checkout')
  r.write('version.txt', synced.replace('\r', ''))
  expect(r.run(1, 'verify', '--working-tree').diagnostics[0]).toContain('version.txt')
  r.write('version.txt', synced)
  r.write('new\nfile', 'untracked')
  expect(r.run(1, 'verify', '--working-tree').diagnostics[0]).toContain('new\nfile')
  const noToken = repo({ ...files, 'version.txt': '0.2.20+build' })
  expect(noToken.run(2, 'prepare').diagnostics[0]).toContain('No complete')
  expect(noToken.git('status', '--porcelain')).toBe('')
  const missing = repo({
    ...files,
    'standards.json': { release: { ...policy, lockfile: 'bun.lock' } },
  })
  expect(missing.run(2, 'prepare').diagnostics[0]).toContain('Missing bun.lock')
  expect(missing.git('status', '--porcelain')).toBe('')
})

test('working tree rejects script, dependency, version, key, mode, link and policy drift', () => {
  const r = repo(files)
  r.run(0, 'prepare')
  const next = r.read('package.json')
  for (const change of ['"test": "bad"', '"external": "2.0.0"', '"version": "0.2.22"']) {
    const key = change.split(':')[0]
    r.write('package.json', next.replace(new RegExp(`${key}: "[^"]+"`), change))
    expect(r.run(1, 'verify', '--working-tree').eligible).toBe(false)
  }
  r.write('package.json', next.replace('{', '{"name":"extra",'))
  expect(r.run(2, 'verify', '--working-tree').diagnostics[0]).toContain('twice')
  r.write('package.json', next)
  chmodSync(r.path('package.json'), 0o755)
  expect(r.run(2, 'verify', '--working-tree').diagnostics[0]).toContain('mode')
  chmodSync(r.path('package.json'), 0o644)
  r.write('standards.json', '{}')
  expect(r.run(1, 'verify', '--working-tree').diagnostics[0]).toContain('standards.json')
  symlinkSync('package.json', r.path('other'))
  expect(r.run(2, 'verify', '--working-tree').diagnostics[0]).toContain('regular file')
})

test('merge verification uses the actual main parent, checks the PR head and binds packed archives to the commit', () => {
  const r = repo(files)
  r.git('checkout', '-qb', 'topic')
  r.run(0, 'prepare')
  const topic = r.commit()
  r.git('checkout', '-q', 'main')
  r.write('unrelated', 'main moved')
  const base = r.commit()
  r.git('merge', '--no-ff', '--no-gpg-sign', '-qm', 'tested merge', 'topic')
  const head = r.git('rev-parse', 'HEAD')
  const args = ['--repo', 'org/project', '--ci-proof', '--head', head]
  const pr = args.concat('--event', 'pull_request', '--pr-head')
  expect(range(r.root, options(pr.concat(topic)))).toEqual({ base, head })
  for (const flags of [['--wait-ci'], ['--before', base]]) {
    expect(r.run(2, 'verify', ...pr.concat(topic, flags)).diagnostics[0]).toContain('pull_request')
  }
  expect(() => range(r.root, options(pr.concat(base)))).toThrow('two-parent')
  expect(() => range(r.root, options(args.concat('--event', 'push', '--before', r.base)))).toThrow(
    'one first-parent',
  )
  const dispatch = args.concat('--event', 'workflow_dispatch')
  expect(() => range(r.root, options(dispatch))).toThrow('requires full CI')
  expect(range(r.root, options(dispatch.concat('--wait-ci')))).toEqual({ base, head })
  r.write('standards.json', 'invalid candidate checkout')
  expect(r.run(0, 'verify', '--base', base, '--head', head)).toMatchObject({
    verdict: 'pass',
    eligible: true,
    baseCommit: base,
    headCommit: head,
    versionChanged: true,
  })
  r.pack()
  const pack = ['manifest', '--dir', 'pack', '--repo', 'org/project', '--commit']
  const octopus = r.git(
    'commit-tree',
    'HEAD^{tree}',
    '-p',
    base,
    '-p',
    topic,
    '-p',
    r.base,
    '-m',
    'octopus',
  )
  expect(r.run(2, ...pack.concat(octopus)).diagnostics[0]).toContain('parent')
  expect(r.run(2, ...pack.concat(head, '--commit', head)).diagnostics[0]).toContain('Duplicate')
  r.run(0, ...pack.concat(head))
  const tarball = 'sample-0.2.21.tgz'
  const bytes = readFileSync(r.path('pack/' + tarball))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const sha512 = createHash('sha512').update(bytes).digest('hex')
  expect(r.read('pack/SHA256SUMS')).toBe(`${sha256}  ${tarball}\n`)
  expect(JSON.parse(r.read('pack/release-manifest.json'))).toEqual({
    version: 1,
    repository: 'org/project',
    commit: head,
    packages: [
      {
        name: pkg.name,
        version: '0.2.21',
        directory: '.',
        tarball,
        size: bytes.length,
        sha256,
        sha512,
        requireGitHead: false,
        deferRelease: false,
      },
    ],
  })
}, 30000)

test('a push without a version change skips qualification before contacting GitHub', () => {
  const r = repo({ ...files, other: 'ordinary file' })
  unlinkSync(r.path('other'))
  symlinkSync('package.json', r.path('other'))
  const head = r.commit()
  const result = r.run(
    0,
    'verify',
    '--repo',
    'org/project',
    '--wait-ci',
    '--event',
    'push',
    '--before',
    r.base,
    '--head',
    head,
  )
  expect(result).toMatchObject({
    verdict: 'pass',
    eligible: false,
    versionChanged: false,
    packages: [],
    ciProof: null,
  })
  expect(() => options(['--head', head, '--head', r.base])).toThrow('Duplicate')
})
