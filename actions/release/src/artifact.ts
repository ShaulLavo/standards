import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ArtifactClient } from '@actions/artifact'
import { ARTIFACT_FILES, DIGEST_PREFIX, HASH_ALGORITHM, MANIFEST_VERSION } from './constants.ts'
import { isRecord, parseStrictJsonObject } from './json.ts'
import { inspectTarball } from './tarball.ts'
import type {
  ExpectedPackage,
  ManifestPackage,
  ReleaseManifest,
  VerifiedArtifactPackage,
} from './types.ts'
import {
  assertExactKeys,
  assertValidCommitSha,
  assertValidPackageName,
  assertValidRepository,
  assertValidSha256Hex,
  assertValidSha512Hex,
  assertValidStableVersion,
  assertValidTarballFilename,
  normalizePackageDirectory,
  requireBoolean,
  requirePositiveSafeInt,
  sha512HexToIntegrity,
} from './validate.ts'

const ARTIFACT_DIGEST = new RegExp(`^${DIGEST_PREFIX.sha256}[0-9a-f]{64}$`)
const CHECKSUM_LINE = /^([0-9a-f]{64})  ([^\s/\\]+)$/
const MANIFEST_ROOT_KEYS = new Set(['version', 'repository', 'commit', 'packages'])
const MANIFEST_PACKAGE_KEYS = new Set([
  'name',
  'version',
  'directory',
  'tarball',
  'size',
  'sha256',
  'sha512',
  'requireGitHead',
  'deferRelease',
])

export interface ArtifactExpectation {
  readonly expectedPackages: readonly ExpectedPackage[]
  readonly expectedCommit: string
  readonly expectedRepository: string
}

export async function downloadVerifiedArtifact(
  artifactId: number,
  destDir: string,
  client: Pick<ArtifactClient, 'listArtifacts' | 'downloadArtifact'>,
): Promise<string> {
  const { artifacts } = await client.listArtifacts({ latest: false })
  const matches = artifacts.filter((item) => item.id === artifactId)
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one artifact with ID ${artifactId} in this workflow run, found ${matches.length}.`,
    )
  }
  const artifact = matches[0]
  if (
    artifact === undefined ||
    typeof artifact.digest !== 'string' ||
    !ARTIFACT_DIGEST.test(artifact.digest)
  ) {
    throw new Error(`Artifact ${artifactId} is missing a valid sha256 metadata digest.`)
  }
  const downloaded = await client.downloadArtifact(artifactId, {
    path: destDir,
    expectedHash: artifact.digest,
  })
  if (downloaded.digestMismatch !== false) {
    throw new Error(
      `Artifact ${artifactId} failed digest verification (digestMismatch=${String(downloaded.digestMismatch)}).`,
    )
  }
  return downloaded.downloadPath ?? destDir
}

/**
 * Validates the complete downloaded artifact directory before any npm write:
 * directory membership, strict manifest, SHA256SUMS, exact file sizes and digests,
 * plan parity, and streaming tar inspection for every archive.
 */
export async function validateArtifactDirectory(
  artifactDir: string,
  expected: ArtifactExpectation,
): Promise<readonly VerifiedArtifactPackage[]> {
  const entries = readFlatRegularFiles(artifactDir)
  assertRequiredControlFiles(entries, artifactDir)
  const manifestText = readFileSync(join(artifactDir, ARTIFACT_FILES.manifest), 'utf8')
  const manifest = parseReleaseManifest(manifestText)
  assertManifestMatchesExpectation(manifest, expected)
  assertExactDirectoryMembership(entries, manifest.packages, artifactDir)
  const checksums = parseChecksums(
    readFileSync(join(artifactDir, ARTIFACT_FILES.checksums), 'utf8'),
  )
  assertChecksumsMatchManifest(checksums, manifest.packages)
  const ordered = orderByExpectedPlan(manifest.packages, expected.expectedPackages)
  const verified: VerifiedArtifactPackage[] = []
  for (const pkg of ordered) {
    verified.push(await verifySingleArchive(artifactDir, pkg, expected))
  }
  return verified
}

function readFlatRegularFiles(artifactDir: string): Set<string> {
  const dirents = readdirSync(artifactDir, { withFileTypes: true })
  const names = new Set<string>()
  for (const dirent of dirents) {
    if (!dirent.isFile()) {
      throw new Error(
        `Artifact directory "${artifactDir}" contains non-regular entry "${dirent.name}".`,
      )
    }
    names.add(dirent.name)
  }
  return names
}

function assertRequiredControlFiles(entries: ReadonlySet<string>, artifactDir: string): void {
  if (!entries.has(ARTIFACT_FILES.manifest)) {
    throw new Error(`Artifact directory "${artifactDir}" is missing ${ARTIFACT_FILES.manifest}.`)
  }
  if (!entries.has(ARTIFACT_FILES.checksums)) {
    throw new Error(`Artifact directory "${artifactDir}" is missing ${ARTIFACT_FILES.checksums}.`)
  }
}

function parseReleaseManifest(text: string): ReleaseManifest {
  const raw = parseStrictJsonObject(text, ARTIFACT_FILES.manifest)
  assertExactKeys(raw, MANIFEST_ROOT_KEYS, ARTIFACT_FILES.manifest)
  if (raw.version !== MANIFEST_VERSION) {
    throw new Error(
      `${ARTIFACT_FILES.manifest} version must be ${MANIFEST_VERSION}, got ${JSON.stringify(raw.version)}.`,
    )
  }
  const repository = assertValidRepository(raw.repository, `${ARTIFACT_FILES.manifest}.repository`)
  const commit = assertValidCommitSha(raw.commit, `${ARTIFACT_FILES.manifest}.commit`)
  if (!Array.isArray(raw.packages) || raw.packages.length === 0) {
    throw new Error(`${ARTIFACT_FILES.manifest}.packages must be a non-empty array.`)
  }
  const packages = parseManifestPackages(raw.packages)
  return { version: MANIFEST_VERSION, repository, commit, packages }
}

function parseManifestPackages(rawPackages: readonly unknown[]): readonly ManifestPackage[] {
  const seenNames = new Set<string>()
  const seenTarballs = new Set<string>()
  const packages: ManifestPackage[] = []
  for (const [index, entry] of rawPackages.entries()) {
    const pkg = parseManifestPackage(entry, `${ARTIFACT_FILES.manifest}.packages[${index}]`)
    assertUniqueManifestEntry(pkg, seenNames, seenTarballs)
    packages.push(pkg)
  }
  return packages
}

function parseManifestPackage(entry: unknown, label: string): ManifestPackage {
  if (!isRecord(entry)) {
    throw new Error(`${label} must be an object.`)
  }
  assertExactKeys(entry, MANIFEST_PACKAGE_KEYS, label)
  return {
    name: assertValidPackageName(entry.name, `${label}.name`),
    version: assertValidStableVersion(entry.version, `${label}.version`),
    directory: normalizePackageDirectory(entry.directory, `${label}.directory`),
    tarball: assertValidTarballFilename(entry.tarball, `${label}.tarball`),
    size: requirePositiveSafeInt(entry.size, `${label}.size`),
    sha256: assertValidSha256Hex(entry.sha256, `${label}.sha256`),
    sha512: assertValidSha512Hex(entry.sha512, `${label}.sha512`),
    requireGitHead: requireBoolean(entry.requireGitHead, `${label}.requireGitHead`),
    deferRelease: requireBoolean(entry.deferRelease, `${label}.deferRelease`),
  }
}

function assertUniqueManifestEntry(
  pkg: ManifestPackage,
  seenNames: Set<string>,
  seenTarballs: Set<string>,
): void {
  if (seenNames.has(pkg.name)) {
    throw new Error(`${ARTIFACT_FILES.manifest} lists duplicate package "${pkg.name}".`)
  }
  if (seenTarballs.has(pkg.tarball)) {
    throw new Error(`${ARTIFACT_FILES.manifest} lists duplicate tarball "${pkg.tarball}".`)
  }
  if (pkg.tarball === ARTIFACT_FILES.manifest || pkg.tarball === ARTIFACT_FILES.checksums) {
    throw new Error(
      `${ARTIFACT_FILES.manifest} tarball name "${pkg.tarball}" collides with control file.`,
    )
  }
  seenNames.add(pkg.name)
  seenTarballs.add(pkg.tarball)
}

function assertManifestMatchesExpectation(
  manifest: ReleaseManifest,
  expected: ArtifactExpectation,
): void {
  if (manifest.repository !== expected.expectedRepository) {
    throw new Error(
      `${ARTIFACT_FILES.manifest} repository "${manifest.repository}" does not match expected "${expected.expectedRepository}".`,
    )
  }
  if (manifest.commit !== expected.expectedCommit) {
    throw new Error(
      `${ARTIFACT_FILES.manifest} commit "${manifest.commit}" does not match expected "${expected.expectedCommit}".`,
    )
  }
  if (manifest.packages.length !== expected.expectedPackages.length) {
    throw new Error(
      `${ARTIFACT_FILES.manifest} declares ${manifest.packages.length} packages, expected ${expected.expectedPackages.length}.`,
    )
  }
  const byName = new Map(manifest.packages.map((pkg) => [pkg.name, pkg]))
  for (const planPkg of expected.expectedPackages) {
    assertPackageMatchesPlan(byName.get(planPkg.name), planPkg)
  }
}

function assertPackageMatchesPlan(
  actual: ManifestPackage | undefined,
  planPkg: ExpectedPackage,
): void {
  if (actual === undefined) {
    throw new Error(`${ARTIFACT_FILES.manifest} is missing expected package "${planPkg.name}".`)
  }
  if (actual.version !== planPkg.version) {
    throw new Error(
      `${ARTIFACT_FILES.manifest} version for "${planPkg.name}" is "${actual.version}", expected "${planPkg.version}".`,
    )
  }
  if (actual.directory !== planPkg.directory) {
    throw new Error(
      `${ARTIFACT_FILES.manifest} directory for "${planPkg.name}" is "${actual.directory}", expected "${planPkg.directory}".`,
    )
  }
  if (actual.requireGitHead !== planPkg.requireGitHead) {
    throw new Error(
      `${ARTIFACT_FILES.manifest} requireGitHead for "${planPkg.name}" is ${String(actual.requireGitHead)}, expected ${String(planPkg.requireGitHead)}.`,
    )
  }
}

function assertExactDirectoryMembership(
  actualEntries: ReadonlySet<string>,
  packages: readonly ManifestPackage[],
  artifactDir: string,
): void {
  const expectedEntries = new Set<string>([ARTIFACT_FILES.manifest, ARTIFACT_FILES.checksums])
  for (const pkg of packages) {
    expectedEntries.add(pkg.tarball)
  }
  const unexpected = Array.from(actualEntries).filter((name) => !expectedEntries.has(name))
  if (unexpected.length > 0) {
    throw new Error(
      `Artifact directory "${artifactDir}" contains undeclared files: ${unexpected.toSorted().join(', ')}.`,
    )
  }
  const missing = Array.from(expectedEntries).filter((name) => !actualEntries.has(name))
  if (missing.length > 0) {
    throw new Error(
      `Artifact directory "${artifactDir}" is missing declared files: ${missing.toSorted().join(', ')}.`,
    )
  }
}

function parseChecksums(content: string): Map<string, string> {
  if (content.includes('\r')) {
    throw new Error(`${ARTIFACT_FILES.checksums} must use LF line endings.`)
  }
  if (content.length === 0 || !content.endsWith('\n')) {
    throw new Error(`${ARTIFACT_FILES.checksums} must be non-empty and end with a newline.`)
  }
  const lines = content.slice(0, -1).split('\n')
  const map = new Map<string, string>()
  for (const [index, line] of lines.entries()) {
    const match = CHECKSUM_LINE.exec(line)
    if (!match?.[1] || !match[2]) {
      throw new Error(`${ARTIFACT_FILES.checksums}:${index + 1} has invalid checksum line.`)
    }
    if (map.has(match[2])) {
      throw new Error(`${ARTIFACT_FILES.checksums} lists "${match[2]}" more than once.`)
    }
    map.set(match[2], match[1])
  }
  return map
}

function assertChecksumsMatchManifest(
  checksums: ReadonlyMap<string, string>,
  packages: readonly ManifestPackage[],
): void {
  if (checksums.size !== packages.length) {
    throw new Error(
      `${ARTIFACT_FILES.checksums} lists ${checksums.size} entries, expected ${packages.length}.`,
    )
  }
  for (const pkg of packages) {
    const recorded = checksums.get(pkg.tarball)
    if (recorded !== pkg.sha256) {
      throw new Error(
        `${ARTIFACT_FILES.checksums} digest for "${pkg.tarball}" does not match ${ARTIFACT_FILES.manifest}.`,
      )
    }
  }
}

function orderByExpectedPlan(
  manifestPackages: readonly ManifestPackage[],
  expectedPackages: readonly ExpectedPackage[],
): readonly ManifestPackage[] {
  const byName = new Map(manifestPackages.map((pkg) => [pkg.name, pkg]))
  return expectedPackages.map((expectedPkg) => {
    const found = byName.get(expectedPkg.name)
    if (found === undefined) {
      throw new Error(`Missing manifest package "${expectedPkg.name}".`)
    }
    return found
  })
}

async function verifySingleArchive(
  artifactDir: string,
  pkg: ManifestPackage,
  expected: ArtifactExpectation,
): Promise<VerifiedArtifactPackage> {
  const tarballPath = join(artifactDir, pkg.tarball)
  const stat = lstatSync(tarballPath)
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Archive "${pkg.tarball}" is not a regular file.`)
  }
  if (stat.size !== pkg.size) {
    throw new Error(
      `Archive "${pkg.tarball}" size is ${stat.size} bytes, expected ${pkg.size} bytes.`,
    )
  }
  const hashed = await hashFile(tarballPath)
  if (hashed.size !== pkg.size || hashed.sha256 !== pkg.sha256 || hashed.sha512 !== pkg.sha512) {
    throw new Error(
      `Archive "${pkg.tarball}" content hashes do not match ${ARTIFACT_FILES.manifest}.`,
    )
  }
  await inspectTarball(tarballPath, {
    name: pkg.name,
    version: pkg.version,
    directory: pkg.directory,
    requireGitHead: pkg.requireGitHead,
    expectedCommit: expected.expectedCommit,
    expectedRepository: expected.expectedRepository,
  })
  return {
    name: pkg.name,
    version: pkg.version,
    directory: pkg.directory,
    tarball: pkg.tarball,
    tarballPath,
    size: pkg.size,
    sha256: pkg.sha256,
    sha512: pkg.sha512,
    integrity: sha512HexToIntegrity(pkg.sha512),
    requireGitHead: pkg.requireGitHead,
    deferRelease: pkg.deferRelease,
  }
}

async function hashFile(
  filePath: string,
): Promise<{ readonly size: number; readonly sha256: string; readonly sha512: string }> {
  const sha256 = createHash(HASH_ALGORITHM.sha256)
  const sha512 = createHash(HASH_ALGORITHM.sha512)
  let size = 0
  for await (const chunk of createReadStream(filePath)) {
    const bytes = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk)
    size += bytes.byteLength
    sha256.update(bytes)
    sha512.update(bytes)
  }
  return { size, sha256: sha256.digest('hex'), sha512: sha512.digest('hex') }
}
