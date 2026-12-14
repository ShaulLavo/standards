import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  downloadVerifiedArtifact,
  validateArtifactDirectory,
} from '../../actions/release/src/artifact.ts'
import { ARTIFACT_FILES } from '../../actions/release/src/constants.ts'
import { inspectTarball } from '../../actions/release/src/tarball.ts'
import {
  buildPackageFixture,
  createTarballBytes,
  OTHER_COMMIT,
  TEST_COMMIT,
  TEST_REPO,
  toExpectedPackages,
  writeArtifactFixture,
  type RawTarEntry,
} from './release-helpers.ts'

const scratch = mkdtempSync(join(tmpdir(), 'standards-release-tarball-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

let counter = 0
function nextDir(prefix: string): string {
  counter += 1
  const dir = join(scratch, `${prefix}-${counter}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function writeRawTarball(entries: readonly RawTarEntry[]): string {
  const path = join(nextDir('tar'), 'pkg.tgz')
  writeFileSync(path, createTarballBytes(entries))
  return path
}

const VALID_EXPECTATION = {
  name: '@acme/pkg-a',
  version: '1.2.3',
  directory: '.',
  requireGitHead: false,
  expectedCommit: TEST_COMMIT,
  expectedRepository: TEST_REPO,
} as const

describe('tarball streaming inspection', () => {
  test('accepts regular files, Directory entries, PAX long paths, repository forms, and allowed publishConfig', async () => {
    const longSubpath = `package/dist/${'nested/'.repeat(18)}module.js`
    const fixture = buildPackageFixture({
      name: '@acme/pkg-a',
      version: '1.2.3',
      directory: 'packages/pkg-a',
      requireGitHead: true,
      publishConfig: { access: 'public', provenance: true },
      extraEntries: [
        { path: 'package/dist/', type: 'Directory' },
        {
          path: 'package/dist/short.js',
          type: 'File',
          paxPath: longSubpath,
          content: 'export {}\n',
        },
      ],
    })
    const path = join(nextDir('valid-pax'), fixture.tarball)
    writeFileSync(path, fixture.bytes)
    await expect(
      inspectTarball(path, {
        name: fixture.name,
        version: fixture.version,
        directory: 'packages/pkg-a',
        requireGitHead: true,
        expectedCommit: TEST_COMMIT,
        expectedRepository: TEST_REPO,
      }),
    ).resolves.toBeUndefined()

    const stringRepo = buildPackageFixture({
      name: 'widget-cli',
      version: '0.4.2',
      repository: `https://github.com/${TEST_REPO}`,
      publishConfig: { access: 'public' },
    })
    const stringRepoPath = join(nextDir('string-repo'), stringRepo.tarball)
    writeFileSync(stringRepoPath, stringRepo.bytes)
    await expect(
      inspectTarball(stringRepoPath, {
        name: stringRepo.name,
        version: stringRepo.version,
        directory: '.',
        requireGitHead: false,
        expectedCommit: TEST_COMMIT,
        expectedRepository: TEST_REPO,
      }),
    ).resolves.toBeUndefined()
  })

  test('rejects PAX path traversal, PAX override to .npmrc, and PAX duplicate package.json', async () => {
    const validManifest = JSON.stringify({
      name: '@acme/pkg-a',
      version: '1.2.3',
      repository: `https://github.com/${TEST_REPO}`,
    })
    const traversalTar = writeRawTarball([
      { path: 'package/package.json', content: validManifest },
      { path: 'package/safe.txt', paxPath: 'package/../escape.txt', content: 'x' },
    ])
    await expect(inspectTarball(traversalTar, VALID_EXPECTATION)).rejects.toThrow(/unsafe path/)

    const npmrcTar = writeRawTarball([
      { path: 'package/package.json', content: validManifest },
      { path: 'package/safe.txt', paxPath: 'package/sub/.npmrc', content: '//evil/:_authToken=x' },
    ])
    await expect(inspectTarball(npmrcTar, VALID_EXPECTATION)).rejects.toThrow(/\.npmrc/)

    const dupManifestTar = writeRawTarball([
      { path: 'package/package.json', content: validManifest },
      { path: 'package/other.json', paxPath: 'package/package.json', content: validManifest },
    ])
    await expect(inspectTarball(dupManifestTar, VALID_EXPECTATION)).rejects.toThrow(
      /duplicate entry/,
    )
  })

  test('rejects symlinks, hardlinks, GNU long paths, file/dir collisions, and non-regular manifest', async () => {
    const validManifest = JSON.stringify({
      name: '@acme/pkg-a',
      version: '1.2.3',
      repository: `https://github.com/${TEST_REPO}`,
    })
    const symlinkTar = writeRawTarball([
      { path: 'package/package.json', content: validManifest },
      { path: 'package/link', type: 'SymbolicLink', linkpath: '/etc/passwd' },
    ])
    await expect(inspectTarball(symlinkTar, VALID_EXPECTATION)).rejects.toThrow(
      /linkpath|disallowed entry type/,
    )

    const hardlinkTar = writeRawTarball([
      { path: 'package/package.json', content: validManifest },
      { path: 'package/hard', type: 'Link', linkpath: 'package/package.json' },
    ])
    await expect(inspectTarball(hardlinkTar, VALID_EXPECTATION)).rejects.toThrow(
      /linkpath|disallowed entry type/,
    )

    const gnuLongTar = writeRawTarball([
      { path: 'package/package.json', content: validManifest },
      { path: 'package/short.js', gnuLongPath: 'package/gnu-long-path-file.js', content: 'x' },
    ])
    await expect(inspectTarball(gnuLongTar, VALID_EXPECTATION)).rejects.toThrow(/non-PAX/)

    const collisionTar = writeRawTarball([
      { path: 'package/package.json', content: validManifest },
      { path: 'package/dist/', type: 'Directory' },
      { path: 'package/dist', type: 'File', content: 'oops' },
    ])
    await expect(inspectTarball(collisionTar, VALID_EXPECTATION)).rejects.toThrow(/duplicate entry/)

    const dirManifestTar = writeRawTarball([{ path: 'package/package.json/', type: 'Directory' }])
    await expect(inspectTarball(dirManifestTar, VALID_EXPECTATION)).rejects.toThrow(/regular file/)
  })

  test('rejects duplicate JSON keys, bad repository URL/directory, wrong gitHead, and unsafe publishConfig', async () => {
    const dupKeyTar = writeRawTarball([
      {
        path: 'package/package.json',
        content: `{"name":"@acme/pkg-a","name":"@acme/pkg-a","version":"1.2.3","repository":"https://github.com/${TEST_REPO}"}`,
      },
    ])
    await expect(inspectTarball(dupKeyTar, VALID_EXPECTATION)).rejects.toThrow(/duplicate property/)

    const wrongRepo = buildPackageFixture({
      name: '@acme/pkg-a',
      version: '1.2.3',
      repository: 'https://github.com/other/repo',
    })
    const wrongRepoPath = join(nextDir('wrong-repo'), wrongRepo.tarball)
    writeFileSync(wrongRepoPath, wrongRepo.bytes)
    await expect(inspectTarball(wrongRepoPath, VALID_EXPECTATION)).rejects.toThrow(/repository URL/)

    const wrongDir = buildPackageFixture({
      name: '@acme/pkg-a',
      version: '1.2.3',
      directory: 'packages/other',
    })
    const wrongDirPath = join(nextDir('wrong-dir'), wrongDir.tarball)
    writeFileSync(wrongDirPath, wrongDir.bytes)
    await expect(
      inspectTarball(wrongDirPath, { ...VALID_EXPECTATION, directory: 'packages/pkg-a' }),
    ).rejects.toThrow(/repository\.directory/)

    const missingGitHead = buildPackageFixture({
      name: '@acme/pkg-a',
      version: '1.2.3',
      includeGitHead: false,
      requireGitHead: true,
    })
    const missingHeadPath = join(nextDir('missing-head'), missingGitHead.tarball)
    writeFileSync(missingHeadPath, missingGitHead.bytes)
    await expect(
      inspectTarball(missingHeadPath, { ...VALID_EXPECTATION, requireGitHead: true }),
    ).rejects.toThrow(/gitHead/)

    for (const badConfig of [
      { registry: 'https://evil.example/' },
      { '@acme:registry': 'https://evil.example/' },
      { tag: 'next' },
      { directory: 'dist' },
      { access: 'restricted' },
      { provenance: false },
      'public',
    ]) {
      const badPkg = buildPackageFixture({
        name: '@acme/pkg-a',
        version: '1.2.3',
        publishConfig: badConfig,
      })
      const badPath = join(nextDir('bad-publish-config'), badPkg.tarball)
      writeFileSync(badPath, badPkg.bytes)
      await expect(inspectTarball(badPath, VALID_EXPECTATION)).rejects.toThrow(/publishConfig/)
    }

    const corruptPath = join(nextDir('corrupt-gzip'), 'bad.tgz')
    writeFileSync(corruptPath, 'not a gzipped tarball')
    await expect(inspectTarball(corruptPath, VALID_EXPECTATION)).rejects.toThrow()
  })
})

describe('artifact download & directory validation', () => {
  test('fails closed when artifact metadata digest is absent or download reports digestMismatch', async () => {
    const dest = nextDir('dl')
    await expect(
      downloadVerifiedArtifact(42, dest, {
        listArtifacts: async () => ({
          artifacts: [{ id: 42, name: 'pack', size: 10 }],
        }),
        downloadArtifact: async () => ({ downloadPath: dest, digestMismatch: false }),
      }),
    ).rejects.toThrow(/missing a valid sha256 metadata digest/)

    await expect(
      downloadVerifiedArtifact(42, dest, {
        listArtifacts: async () => ({
          artifacts: [{ id: 42, name: 'pack', size: 10, digest: `sha256:${'a'.repeat(64)}` }],
        }),
        downloadArtifact: async () => ({ downloadPath: dest, digestMismatch: true }),
      }),
    ).rejects.toThrow(/digest verification/)
  })

  test('rejects extra files, symlinks, corrupt checksums, altered bytes, and plan mismatches', async () => {
    const pkg = buildPackageFixture({ name: '@acme/pkg-a', version: '1.0.0' })
    const expected = {
      expectedPackages: toExpectedPackages([pkg]),
      expectedCommit: TEST_COMMIT,
      expectedRepository: TEST_REPO,
    }

    const extraDir = nextDir('extra')
    writeArtifactFixture(extraDir, [pkg])
    writeFileSync(join(extraDir, 'stray.txt'), 'nope')
    await expect(validateArtifactDirectory(extraDir, expected)).rejects.toThrow(/undeclared files/)

    const symlinkDir = nextDir('symlink')
    writeArtifactFixture(symlinkDir, [pkg])
    symlinkSync(join(symlinkDir, pkg.tarball), join(symlinkDir, 'link.tgz'))
    await expect(validateArtifactDirectory(symlinkDir, expected)).rejects.toThrow(
      /non-regular entry/,
    )

    const badSumDir = nextDir('bad-sum')
    writeArtifactFixture(badSumDir, [pkg])
    writeFileSync(join(badSumDir, ARTIFACT_FILES.checksums), `${'f'.repeat(64)}  ${pkg.tarball}\n`)
    await expect(validateArtifactDirectory(badSumDir, expected)).rejects.toThrow(/SHA256SUMS/)

    const corruptBytesDir = nextDir('corrupt-bytes')
    writeArtifactFixture(corruptBytesDir, [pkg])
    const tampered = Buffer.from(pkg.bytes)
    tampered[tampered.byteLength - 1] = (tampered[tampered.byteLength - 1] ?? 0) ^ 0xff
    writeFileSync(join(corruptBytesDir, pkg.tarball), tampered)
    await expect(validateArtifactDirectory(corruptBytesDir, expected)).rejects.toThrow(
      /content hashes/,
    )

    const wrongCommitDir = nextDir('wrong-commit')
    writeArtifactFixture(wrongCommitDir, [pkg], { commit: OTHER_COMMIT })
    await expect(validateArtifactDirectory(wrongCommitDir, expected)).rejects.toThrow(/commit/)
  })
})
