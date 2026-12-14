import { createReadStream } from 'node:fs'
import { createGunzip } from 'node:zlib'
import { Parser, Pax, type EntryData } from 'tar'
import { LIMITS, TAR_ENTRY_TYPE, TAR_PATHS } from './constants.ts'
import { isRecord, parseStrictJsonObject } from './json.ts'
import {
  normalizePackageDirectory,
  normalizeRepositoryUrl,
  validatePublishConfig,
} from './validate.ts'

export interface TarballExpectation {
  readonly name: string
  readonly version: string
  readonly directory: string
  readonly requireGitHead: boolean
  readonly expectedCommit: string
  readonly expectedRepository: string
}

interface ScanState {
  readonly seenPaths: Set<string>
  readonly filePaths: Set<string>
  readonly dirAncestors: Set<string>
  readonly manifestChunks: Uint8Array[]
  manifestByteLength: number
  manifestCount: number
  readingManifest: boolean
  entryCount: number
  sawEnd: boolean
}

/**
 * Streams and validates a gzipped npm tarball without extracting anything to disk.
 * Accepts only regular files, Directory entries, and PAX extended headers.
 */
export async function inspectTarball(
  tarballPath: string,
  expected: TarballExpectation,
): Promise<void> {
  const state: ScanState = {
    seenPaths: new Set(),
    filePaths: new Set(),
    dirAncestors: new Set(),
    manifestChunks: [],
    manifestByteLength: 0,
    manifestCount: 0,
    readingManifest: false,
    entryCount: 0,
    sawEnd: false,
  }
  await streamTarballEntries(tarballPath, state)
  if (!state.sawEnd || state.entryCount === 0) {
    throw new Error(`Tarball "${tarballPath}" ended unexpectedly or contained no entries.`)
  }
  if (state.manifestCount !== 1) {
    throw new Error(
      `Tarball "${tarballPath}" must contain exactly one regular ${TAR_PATHS.manifest}, found ${state.manifestCount}.`,
    )
  }
  const manifestText = Buffer.concat(state.manifestChunks).toString('utf8')
  const manifest = parseStrictJsonObject(manifestText, `${tarballPath}:${TAR_PATHS.manifest}`)
  validateTarballManifest(manifest, expected, tarballPath)
}

async function streamTarballEntries(tarballPath: string, state: ScanState): Promise<void> {
  const parser = new Parser({ strict: true })
  const input = createReadStream(tarballPath)
  const gunzip = createGunzip()
  input.on('error', (error) => {
    gunzip.destroy(error)
  })
  input.pipe(gunzip)
  try {
    for await (const chunk of gunzip) {
      parser.push(toUint8Array(chunk))
      drainParser(parser, state, tarballPath)
    }
    parser.end()
    drainParser(parser, state, tarballPath)
  } catch (error) {
    input.destroy()
    gunzip.destroy()
    throw error
  }
}

function toUint8Array(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk
  throw new Error('Unexpected non-binary chunk while reading tarball.')
}

function drainParser(parser: Parser, state: ScanState, tarballPath: string): void {
  for (let event = parser.next(); event !== undefined; event = parser.next()) {
    handleParseEvent(event, state, tarballPath)
  }
}

function handleParseEvent(
  event: NonNullable<ReturnType<Parser['next']>>,
  state: ScanState,
  tarballPath: string,
): void {
  if (event.type === 'end') {
    state.sawEnd = true
    state.readingManifest = false
    return
  }
  if (event.type === 'entryEnd') {
    state.readingManifest = false
    return
  }
  if (event.type === 'body') {
    appendManifestChunk(state, event.data, tarballPath)
    return
  }
  validateAndTrackEntry(event.entry, state, tarballPath)
}

function appendManifestChunk(state: ScanState, data: Uint8Array, tarballPath: string): void {
  if (!state.readingManifest) return
  state.manifestByteLength += data.byteLength
  if (state.manifestByteLength > LIMITS.maxManifestBytes) {
    throw new Error(
      `Tarball "${tarballPath}" ${TAR_PATHS.manifest} exceeds ${LIMITS.maxManifestBytes} bytes.`,
    )
  }
  // Parser body events are views into reusable chunks, so copy before keeping.
  state.manifestChunks.push(new Uint8Array(data))
}

function validateAndTrackEntry(entry: EntryData, state: ScanState, tarballPath: string): void {
  state.entryCount += 1
  if (entry.extended !== undefined && !(entry.extended instanceof Pax)) {
    throw new Error(
      `Tarball "${tarballPath}" uses non-PAX extended path headers for "${entry.path}".`,
    )
  }
  if (entry.linkpath !== undefined) {
    throw new Error(`Tarball "${tarballPath}" contains linkpath on "${entry.path}".`)
  }
  const kind = classifyEntryType(entry.type, entry.path, tarballPath)
  const canonical = canonicalizeTarPath(entry.path, kind === 'directory', tarballPath)
  recordUniquePath(canonical, kind === 'directory', state, tarballPath)
  trackManifestEntry(canonical, kind === 'directory', state, tarballPath)
}

function classifyEntryType(
  entryType: EntryData['type'],
  entryPath: string,
  tarballPath: string,
): 'file' | 'directory' {
  if (entryType === TAR_ENTRY_TYPE.file || entryType === TAR_ENTRY_TYPE.oldFile) return 'file'
  if (entryType === TAR_ENTRY_TYPE.directory) return 'directory'
  throw new Error(
    `Tarball "${tarballPath}" contains disallowed entry type "${entryType}" at "${entryPath}".`,
  )
}

function canonicalizeTarPath(rawPath: string, isDirectory: boolean, tarballPath: string): string {
  if (rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new Error(`Tarball "${tarballPath}" contains invalid characters in path "${rawPath}".`)
  }
  if (isDirectory) {
    return canonicalizeDirectoryPath(rawPath, tarballPath)
  }
  if (rawPath.endsWith('/')) {
    throw new Error(`Tarball "${tarballPath}" has regular file with trailing slash "${rawPath}".`)
  }
  return validatePackageSubpath(rawPath, tarballPath)
}

function canonicalizeDirectoryPath(rawPath: string, tarballPath: string): string {
  if (rawPath.endsWith('//')) {
    throw new Error(`Tarball "${tarballPath}" contains empty path segment in "${rawPath}".`)
  }
  const stripped = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath
  if (stripped === TAR_PATHS.rootDir) return TAR_PATHS.rootDir
  return validatePackageSubpath(stripped, tarballPath)
}

function validatePackageSubpath(path: string, tarballPath: string): string {
  if (!path.startsWith(TAR_PATHS.rootPrefix)) {
    throw new Error(
      `Tarball "${tarballPath}" contains path outside "${TAR_PATHS.rootPrefix}": "${path}".`,
    )
  }
  const segments = path.slice(TAR_PATHS.rootPrefix.length).split('/')
  for (const segment of segments) {
    assertSafeTarSegment(segment, path, tarballPath)
  }
  return path
}

function assertSafeTarSegment(segment: string, fullPath: string, tarballPath: string): void {
  if (segment === '' || segment === '.' || segment === '..') {
    throw new Error(`Tarball "${tarballPath}" contains unsafe path "${fullPath}".`)
  }
  if (segment.toLowerCase() === TAR_PATHS.forbiddenBasenameLower) {
    throw new Error(`Tarball "${tarballPath}" contains forbidden .npmrc entry "${fullPath}".`)
  }
}

function recordUniquePath(
  canonical: string,
  isDirectory: boolean,
  state: ScanState,
  tarballPath: string,
): void {
  if (state.seenPaths.has(canonical)) {
    throw new Error(`Tarball "${tarballPath}" contains duplicate entry "${canonical}".`)
  }
  if (canonical.toLowerCase() === TAR_PATHS.manifest && canonical !== TAR_PATHS.manifest) {
    throw new Error(
      `Tarball "${tarballPath}" contains case-colliding manifest path "${canonical}".`,
    )
  }
  state.seenPaths.add(canonical)
  recordHierarchy(canonical, isDirectory, state, tarballPath)
}

function recordHierarchy(
  canonical: string,
  isDirectory: boolean,
  state: ScanState,
  tarballPath: string,
): void {
  if (!isDirectory && state.dirAncestors.has(canonical)) {
    throw new Error(`Tarball "${tarballPath}" file "${canonical}" collides with a directory path.`)
  }
  const parts = canonical.split('/')
  for (let index = 1; index < parts.length; index += 1) {
    const ancestor = parts.slice(0, index).join('/')
    if (state.filePaths.has(ancestor)) {
      throw new Error(
        `Tarball "${tarballPath}" entry "${canonical}" nests under regular file "${ancestor}".`,
      )
    }
    state.dirAncestors.add(ancestor)
  }
  if (isDirectory) {
    state.dirAncestors.add(canonical)
    return
  }
  state.filePaths.add(canonical)
}

function trackManifestEntry(
  canonical: string,
  isDirectory: boolean,
  state: ScanState,
  tarballPath: string,
): void {
  if (canonical !== TAR_PATHS.manifest) {
    state.readingManifest = false
    return
  }
  if (isDirectory) {
    throw new Error(`Tarball "${tarballPath}" ${TAR_PATHS.manifest} must be a regular file.`)
  }
  state.manifestCount += 1
  state.readingManifest = true
}

function validateTarballManifest(
  manifest: Record<string, unknown>,
  expected: TarballExpectation,
  tarballPath: string,
): void {
  const label = `${tarballPath}:${TAR_PATHS.manifest}`
  if (manifest.name !== expected.name) {
    throw new Error(
      `${label} name must be "${expected.name}", got ${JSON.stringify(manifest.name)}.`,
    )
  }
  if (manifest.version !== expected.version) {
    throw new Error(
      `${label} version must be "${expected.version}", got ${JSON.stringify(manifest.version)}.`,
    )
  }
  validateManifestGitHead(manifest.gitHead, expected, label)
  validateManifestRepository(manifest.repository, expected, label)
  validatePublishConfig(manifest.publishConfig, label)
}

function validateManifestGitHead(
  gitHead: unknown,
  expected: TarballExpectation,
  label: string,
): void {
  if (expected.requireGitHead) {
    if (gitHead !== expected.expectedCommit) {
      throw new Error(
        `${label} gitHead must be "${expected.expectedCommit}", got ${JSON.stringify(gitHead)}.`,
      )
    }
    return
  }
  if (gitHead !== undefined && gitHead !== expected.expectedCommit) {
    throw new Error(
      `${label} gitHead ${JSON.stringify(gitHead)} does not match expected commit "${expected.expectedCommit}".`,
    )
  }
}

function validateManifestRepository(
  repository: unknown,
  expected: TarballExpectation,
  label: string,
): void {
  const expectedUrl = `https://github.com/${expected.expectedRepository}`
  if (typeof repository === 'string') {
    assertRepositoryUrlMatches(repository, expectedUrl, label)
    return
  }
  if (!isRecord(repository) || typeof repository.url !== 'string') {
    throw new Error(`${label} must declare a repository URL matching "${expectedUrl}".`)
  }
  assertRepositoryUrlMatches(repository.url, expectedUrl, label)
  if (repository.directory === undefined) return
  const declaredDir = normalizePackageDirectory(
    repository.directory,
    `${label} repository.directory`,
  )
  if (declaredDir !== expected.directory) {
    throw new Error(
      `${label} repository.directory "${declaredDir}" does not match expected "${expected.directory}".`,
    )
  }
}

function assertRepositoryUrlMatches(rawUrl: string, expectedUrl: string, label: string): void {
  const normalized = normalizeRepositoryUrl(rawUrl)
  if (normalized !== expectedUrl) {
    throw new Error(
      `${label} repository URL "${rawUrl}" normalizes to "${normalized}", expected "${expectedUrl}".`,
    )
  }
}
