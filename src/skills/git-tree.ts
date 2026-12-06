import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { buffer, text } from 'node:stream/consumers'
import { GateError } from '../gate.ts'
import { runProcess } from '../package.ts'
import { type UpstreamSource } from './manifest.ts'
import {
  assertHttpsRepoUrl,
  assertNoSymlinks,
  isSafeRelativePath,
  resolveContainedPath,
} from './paths.ts'

const TAR_BLOCK = 512

export interface ExtractPinnedGitTreeInput {
  readonly repoDir: string
  readonly source: UpstreamSource
  readonly skillPaths: readonly string[]
  readonly extractDir: string
}

/** Verifies the pinned commit in `repoDir`, rejects symlinks/submodules, and unpacks only pinned files via `git archive`. */
export async function extractPinnedGitTree(input: ExtractPinnedGitTreeInput): Promise<void> {
  const { repoDir, source, skillPaths, extractDir } = input
  assertRepoDirectory(repoDir, source)
  await verifyPinnedCommitExists(repoDir, source)

  const archivePaths = [source.licensePath].concat(skillPaths)
  for (const relPath of archivePaths) {
    if (!isSafeRelativePath(relPath)) {
      throw new GateError(`upstream "${source.id}": unsafe pinned path "${relPath}".`)
    }
  }

  await verifyPinnedTreeEntries(repoDir, source, archivePaths, skillPaths)
  const archive = await runGitArchive(repoDir, source.commit, archivePaths)
  mkdirSync(extractDir, { recursive: true })
  unpackSafeTar(archive, extractDir, `upstream "${source.id}"`)
  assertNoSymlinks(extractDir, `upstream "${source.id}"`)
}

/** Fetches a single pinned commit over `https://` into a bare temp repo, then extracts via `extractPinnedGitTree`. */
export async function fetchPinnedGitTree(
  source: UpstreamSource,
  skillPaths: readonly string[],
  tempWork: string,
  extractDir: string,
): Promise<void> {
  assertHttpsRepoUrl(source.repository, `upstream "${source.id}".repository`)
  const bareDir = resolveContainedPath(tempWork, `bare-${source.id}`, `upstream "${source.id}"`)
  mkdirSync(bareDir, { recursive: true })
  await mustGit(bareDir, ['init', '--bare', '-q'])
  await mustGit(bareDir, [
    '-c',
    'protocol.allow=never',
    '-c',
    'protocol.https.allow=always',
    'fetch',
    '--depth',
    '1',
    '--',
    source.repository,
    source.commit,
  ])
  await extractPinnedGitTree({ repoDir: bareDir, source, skillPaths, extractDir })
}

function assertRepoDirectory(repoDir: string, source: UpstreamSource): void {
  if (!existsSync(repoDir) || !statSync(repoDir).isDirectory()) {
    throw new GateError(`upstream directory for "${source.id}" does not exist: ${repoDir}.`)
  }
}

async function verifyPinnedCommitExists(repoDir: string, source: UpstreamSource): Promise<void> {
  const check = await runProcess(
    'git',
    'git',
    ['-C', repoDir, 'rev-parse', '--verify', `${source.commit}^{commit}`],
    repoDir,
  )
  const resolved = check.stdout.trim()
  if (check.exitCode !== 0 || resolved !== source.commit) {
    throw new GateError(
      `upstream "${source.id}" at ${repoDir} does not contain expected pinned commit ${source.commit}.`,
    )
  }
}

async function verifyPinnedTreeEntries(
  repoDir: string,
  source: UpstreamSource,
  archivePaths: readonly string[],
  skillPaths: readonly string[],
): Promise<void> {
  const args = ['-C', repoDir, 'ls-tree', '-r', '-z', source.commit, '--'].concat(archivePaths)
  const listing = await runProcess('git', 'git', args, repoDir)
  if (listing.exitCode !== 0) {
    throw new GateError(
      `upstream "${source.id}" @ ${source.commit}: git ls-tree failed:\n${(listing.stderr + listing.stdout).trim()}`,
    )
  }
  const blobs = parseAndCheckLsTree(listing.stdout, source)
  if (!blobs.has(source.licensePath)) {
    throw new GateError(
      `upstream source "${source.id}" @ ${source.commit} is missing license file "${source.licensePath}".`,
    )
  }
  for (const skillPath of skillPaths) {
    const skillFile = `${skillPath}/SKILL.md`
    if (!blobs.has(skillFile)) {
      throw new GateError(
        `upstream source "${source.id}" @ ${source.commit} is missing "${skillFile}".`,
      )
    }
  }
}

function parseAndCheckLsTree(stdout: string, source: UpstreamSource): Set<string> {
  const blobs = new Set<string>()
  const records = stdout.split('\0').filter((record) => record !== '')
  for (const record of records) {
    const tab = record.indexOf('\t')
    if (tab === -1) {
      throw new GateError(`upstream "${source.id}": malformed git ls-tree record.`)
    }
    const [mode, kind] = record.slice(0, tab).split(' ')
    const entryPath = record.slice(tab + 1)
    assertSafeGitTreeEntry(mode, kind, entryPath, source)
    blobs.add(entryPath)
  }
  return blobs
}

function assertSafeGitTreeEntry(
  mode: string | undefined,
  kind: string | undefined,
  entryPath: string,
  source: UpstreamSource,
): void {
  if (mode === '120000') {
    throw new GateError(
      `upstream "${source.id}" @ ${source.commit}: symlink "${entryPath}" is not allowed in skill trees.`,
    )
  }
  if (kind !== 'blob' || (mode !== '100644' && mode !== '100755')) {
    throw new GateError(
      `upstream "${source.id}" @ ${source.commit}: unsupported git tree entry "${entryPath}" (${mode ?? '?'} ${kind ?? '?'}).`,
    )
  }
  if (!isSafeRelativePath(entryPath)) {
    throw new GateError(
      `upstream "${source.id}" @ ${source.commit}: unsafe path "${entryPath}" in pinned tree.`,
    )
  }
}

async function runGitArchive(
  repoDir: string,
  commit: string,
  archivePaths: readonly string[],
): Promise<Buffer> {
  const args = ['-C', repoDir, 'archive', '--format=tar', commit, '--'].concat(archivePaths)
  const child = spawn('git', args, { cwd: repoDir, stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>
  const [[code, signal], stdoutBuf, stderr] = await Promise.all([
    closed,
    buffer(child.stdout),
    text(child.stderr),
  ]).catch((error: unknown) => {
    throw new GateError(
      `cannot run git archive: ${error instanceof Error ? error.message : error}.`,
    )
  })
  if (code === null) throw new GateError(`git archive was killed by ${signal ?? 'a signal'}.`)
  if (code !== 0) {
    throw new GateError(`git archive failed (exit ${code}):\n${stderr.trim()}`)
  }
  return stdoutBuf
}

async function mustGit(cwd: string, args: readonly string[]): Promise<string> {
  const run = await runProcess('git', 'git', args, cwd)
  if (run.exitCode !== 0) {
    throw new GateError(`git ${args.join(' ')} failed:\n${(run.stderr + run.stdout).trim()}`)
  }
  return run.stdout
}

interface PaxOverrides {
  readonly path: string | undefined
  readonly size: number | undefined
}

function unpackSafeTar(archive: Buffer, destDir: string, label: string): void {
  let offset = 0
  let pendingPax: PaxOverrides | undefined
  while (offset + TAR_BLOCK <= archive.length) {
    const header = archive.subarray(offset, offset + TAR_BLOCK)
    if (isZeroBlock(header)) break
    const typeFlag = String.fromCharCode(header[156] ?? 0)
    const rawSize = parseOctal(header.subarray(124, 136), label)
    const dataStart = offset + TAR_BLOCK

    if (typeFlag === 'g') {
      offset = advanceTarBlock(dataStart, rawSize, archive.length, label)
      continue
    }
    if (typeFlag === 'x') {
      offset = advanceTarBlock(dataStart, rawSize, archive.length, label)
      pendingPax = parsePaxHeader(archive.subarray(dataStart, dataStart + rawSize), label)
      continue
    }

    const size = pendingPax?.size ?? rawSize
    const entryPath = pendingPax?.path ?? readTarHeaderPath(header)
    pendingPax = undefined
    const nextOffset = advanceTarBlock(dataStart, size, archive.length, label)
    const payload = archive.subarray(dataStart, dataStart + size)
    const mode = parseOctal(header.subarray(100, 108), label)
    extractTarEntry(typeFlag, entryPath, mode, payload, destDir, label)
    offset = nextOffset
  }
}

function extractTarEntry(
  typeFlag: string,
  entryPath: string,
  mode: number,
  payload: Buffer,
  destDir: string,
  label: string,
): void {
  if (typeFlag === '5') {
    const cleaned = entryPath.replace(/\/+$/, '')
    if (cleaned === '' || cleaned === '.') return
    const targetDir = resolveContainedPath(destDir, cleaned, label)
    mkdirSync(targetDir, { recursive: true })
    return
  }
  if (typeFlag !== '0' && typeFlag !== '\0') {
    throw new GateError(
      `${label}: unsupported tar entry type "${typeFlag}" for "${entryPath}" (symlinks and special entries are forbidden).`,
    )
  }
  const targetFile = resolveContainedPath(destDir, entryPath, label)
  mkdirSync(dirname(targetFile), { recursive: true })
  writeFileSync(targetFile, payload)
  chmodSync(targetFile, (mode & 0o111) !== 0 ? 0o755 : 0o644)
}

function isZeroBlock(block: Buffer): boolean {
  for (const byte of block) {
    if (byte !== 0) return false
  }
  return true
}

function readTarHeaderPath(header: Buffer): string {
  const name = readNullTerminated(header.subarray(0, 100))
  const prefix = readNullTerminated(header.subarray(345, 500))
  return prefix === '' ? name : `${prefix}/${name}`
}

function readNullTerminated(slice: Buffer): string {
  const zero = slice.indexOf(0)
  return (zero === -1 ? slice : slice.subarray(0, zero)).toString('utf8')
}

function parseOctal(slice: Buffer, label: string): number {
  const textValue = readNullTerminated(slice).trim()
  if (textValue === '') return 0
  if (!/^[0-7]+$/.test(textValue)) {
    throw new GateError(`${label}: invalid octal value "${textValue}" in tar header.`)
  }
  return Number.parseInt(textValue, 8)
}

function advanceTarBlock(
  dataStart: number,
  size: number,
  totalLength: number,
  label: string,
): number {
  if (size < 0 || dataStart + size > totalLength) {
    throw new GateError(`${label}: truncated tar archive payload.`)
  }
  return dataStart + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK
}

function parsePaxHeader(data: Buffer, label: string): PaxOverrides {
  let path: string | undefined
  let size: number | undefined
  let cursor = 0
  while (cursor < data.length) {
    const record = parsePaxRecord(data, cursor, label)
    if (record.key === 'path') path = record.value
    if (record.key === 'size') size = parsePaxSize(record.value, label)
    cursor = record.nextCursor
  }
  return { path, size }
}

function parsePaxRecord(
  data: Buffer,
  cursor: number,
  label: string,
): { readonly key: string; readonly value: string; readonly nextCursor: number } {
  const space = data.indexOf(0x20, cursor)
  if (space === -1) throw new GateError(`${label}: malformed pax header record.`)
  const recordLength = Number.parseInt(data.subarray(cursor, space).toString('ascii'), 10)
  if (!Number.isInteger(recordLength) || recordLength <= 0 || cursor + recordLength > data.length) {
    throw new GateError(`${label}: invalid pax header record length.`)
  }
  const body = data.subarray(space + 1, cursor + recordLength - 1).toString('utf8')
  const eq = body.indexOf('=')
  const nextCursor = cursor + recordLength
  if (eq === -1) return { key: '', value: '', nextCursor }
  return { key: body.slice(0, eq), value: body.slice(eq + 1), nextCursor }
}

function parsePaxSize(raw: string, label: string): number {
  if (!/^\d+$/.test(raw)) throw new GateError(`${label}: invalid pax size "${raw}".`)
  return Number.parseInt(raw, 10)
}

function readRegularFileTree(dir: string, label: string): Map<string, Buffer> {
  assertNoSymlinks(dir, label)
  const files = new Map<string, Buffer>()
  collectFiles(dir, '', files)
  return files
}

function collectFiles(currentDir: string, relPrefix: string, out: Map<string, Buffer>): void {
  const entries = readdirSync(currentDir, { withFileTypes: true }).toSorted((a, b) =>
    a.name.localeCompare(b.name),
  )
  for (const entry of entries) {
    const rel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`
    const full = join(currentDir, entry.name)
    if (entry.isDirectory()) {
      collectFiles(full, rel, out)
      continue
    }
    if (entry.isFile()) out.set(rel, readFileSync(full))
  }
}

/** Compares an installed skill directory byte-for-byte against its expected source tree (plus optional fallback LICENSE). */
export function verifyInstalledSkillMatchesSource(
  expectedDir: string,
  actualDir: string,
  label: string,
  fallbackLicensePath?: string,
): void {
  const expected = readRegularFileTree(expectedDir, `${label} source`)
  if (!expected.has('LICENSE') && fallbackLicensePath !== undefined) {
    expected.set('LICENSE', readFileSync(fallbackLicensePath))
  }
  const actual = readRegularFileTree(actualDir, `${label} installed`)
  for (const [relPath, expectedBytes] of expected) {
    const actualBytes = actual.get(relPath)
    if (actualBytes === undefined) {
      throw new GateError(`${label}: installed tree is missing "${relPath}".`)
    }
    if (!actualBytes.equals(expectedBytes)) {
      throw new GateError(
        `${label}: installed file "${relPath}" does not match expected source bytes.`,
      )
    }
  }
  for (const relPath of actual.keys()) {
    if (!expected.has(relPath)) {
      throw new GateError(`${label}: installed tree contains unexpected extra file "${relPath}".`)
    }
  }
}
