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

const GIT_OID_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

interface PinnedBlobEntry {
  readonly mode: '100644' | '100755'
  readonly oid: string
  readonly path: string
}

export interface ExtractPinnedGitTreeInput {
  readonly repoDir: string
  readonly source: UpstreamSource
  readonly skillPaths: readonly string[]
  readonly extractDir: string
}

/** Verifies the pinned commit in `repoDir`, rejects symlinks/submodules, and writes exact Git blobs directly. */
export async function extractPinnedGitTree(input: ExtractPinnedGitTreeInput): Promise<void> {
  const { repoDir, source, skillPaths, extractDir } = input
  assertRepoDirectory(repoDir, source)
  await verifyPinnedCommitExists(repoDir, source)

  const pinnedPaths = [source.licensePath].concat(skillPaths)
  for (const relPath of pinnedPaths) {
    if (!isSafeRelativePath(relPath)) {
      throw new GateError(`upstream "${source.id}": unsafe pinned path "${relPath}".`)
    }
  }

  const entries = await listPinnedBlobs(repoDir, source, pinnedPaths, skillPaths)
  const blobs = await readGitBlobs(repoDir, source, entries)
  mkdirSync(extractDir, { recursive: true })
  writeExtractedBlobs(entries, blobs, extractDir, `upstream "${source.id}"`)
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

async function listPinnedBlobs(
  repoDir: string,
  source: UpstreamSource,
  pinnedPaths: readonly string[],
  skillPaths: readonly string[],
): Promise<PinnedBlobEntry[]> {
  const args = ['-C', repoDir, 'ls-tree', '-r', '-z', source.commit, '--'].concat(pinnedPaths)
  const listing = await runProcess('git', 'git', args, repoDir)
  if (listing.exitCode !== 0) {
    throw new GateError(
      `upstream "${source.id}" @ ${source.commit}: git ls-tree failed:\n${(listing.stderr + listing.stdout).trim()}`,
    )
  }
  const byPath = parseAndCheckLsTree(listing.stdout, source)
  if (!byPath.has(source.licensePath)) {
    throw new GateError(
      `upstream source "${source.id}" @ ${source.commit} is missing license file "${source.licensePath}".`,
    )
  }
  for (const skillPath of skillPaths) {
    const skillFile = `${skillPath}/SKILL.md`
    if (!byPath.has(skillFile)) {
      throw new GateError(
        `upstream source "${source.id}" @ ${source.commit} is missing "${skillFile}".`,
      )
    }
  }
  return Array.from(byPath.values())
}

function parseAndCheckLsTree(stdout: string, source: UpstreamSource): Map<string, PinnedBlobEntry> {
  const entries = new Map<string, PinnedBlobEntry>()
  const records = stdout.split('\0').filter((record) => record !== '')
  for (const record of records) {
    const tab = record.indexOf('\t')
    if (tab === -1) {
      throw new GateError(`upstream "${source.id}": malformed git ls-tree record.`)
    }
    const header = record.slice(0, tab).split(' ')
    const [mode, kind, oid] = header
    const entryPath = record.slice(tab + 1)
    const entry = assertSafeGitTreeEntry(mode, kind, oid, entryPath, source)
    entries.set(entry.path, entry)
  }
  return entries
}

function assertSafeGitTreeEntry(
  mode: string | undefined,
  kind: string | undefined,
  oid: string | undefined,
  entryPath: string,
  source: UpstreamSource,
): PinnedBlobEntry {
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
  if (oid === undefined || !GIT_OID_PATTERN.test(oid)) {
    throw new GateError(
      `upstream "${source.id}" @ ${source.commit}: invalid git blob OID for "${entryPath}".`,
    )
  }
  if (!isSafeRelativePath(entryPath)) {
    throw new GateError(
      `upstream "${source.id}" @ ${source.commit}: unsafe path "${entryPath}" in pinned tree.`,
    )
  }
  return { mode, oid, path: entryPath }
}

async function readGitBlobs(
  repoDir: string,
  source: UpstreamSource,
  entries: readonly PinnedBlobEntry[],
): Promise<Map<string, Buffer>> {
  const uniqueOids = Array.from(new Set(entries.map((entry) => entry.oid)))
  if (uniqueOids.length === 0) return new Map()
  const raw = await runGitCatFileBatch(repoDir, uniqueOids)
  return parseCatFileBatch(raw, uniqueOids, `upstream "${source.id}" @ ${source.commit}`)
}

async function runGitCatFileBatch(repoDir: string, oids: readonly string[]): Promise<Buffer> {
  const child = spawn('git', ['-C', repoDir, 'cat-file', '--batch'], {
    cwd: repoDir,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdin.on('error', () => {
    // Process exit status and stderr capture any failure cleanly.
  })
  child.stdin.end(`${oids.join('\n')}\n`)
  const closed = once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>
  const [[code, signal], stdoutBuf, stderr] = await Promise.all([
    closed,
    buffer(child.stdout),
    text(child.stderr),
  ]).catch((error: unknown) => {
    throw new GateError(
      `cannot run git cat-file --batch: ${error instanceof Error ? error.message : error}.`,
    )
  })
  if (code === null) {
    throw new GateError(`git cat-file --batch was killed by ${signal ?? 'a signal'}.`)
  }
  if (code !== 0) {
    throw new GateError(`git cat-file --batch failed (exit ${code}):\n${stderr.trim()}`)
  }
  return stdoutBuf
}

function parseCatFileBatch(
  raw: Buffer,
  expectedOids: readonly string[],
  label: string,
): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>()
  let cursor = 0
  for (const expectedOid of expectedOids) {
    const { payload, nextCursor } = parseOneCatFileRecord(raw, cursor, expectedOid, label)
    blobs.set(expectedOid, payload)
    cursor = nextCursor
  }
  if (cursor !== raw.length) {
    throw new GateError(`${label}: unexpected trailing data from git cat-file --batch.`)
  }
  return blobs
}

function parseOneCatFileRecord(
  raw: Buffer,
  cursor: number,
  expectedOid: string,
  label: string,
): { readonly payload: Buffer; readonly nextCursor: number } {
  const headerEnd = raw.indexOf(0x0a, cursor)
  if (headerEnd === -1) {
    throw new GateError(`${label}: truncated git cat-file header for ${expectedOid}.`)
  }
  const headerLine = raw.subarray(cursor, headerEnd).toString('utf8')
  const parts = headerLine.split(' ')
  if (parts.length !== 3 || parts[0] !== expectedOid || parts[1] !== 'blob') {
    throw new GateError(`${label}: unexpected git cat-file header "${headerLine}".`)
  }
  const sizeText = parts[2] ?? ''
  if (!/^\d+$/.test(sizeText)) {
    throw new GateError(`${label}: invalid blob size "${sizeText}" for ${expectedOid}.`)
  }
  const size = Number.parseInt(sizeText, 10)
  const dataStart = headerEnd + 1
  const dataEnd = dataStart + size
  if (dataEnd >= raw.length || raw[dataEnd] !== 0x0a) {
    throw new GateError(`${label}: truncated git blob payload for ${expectedOid}.`)
  }
  return { payload: raw.subarray(dataStart, dataEnd), nextCursor: dataEnd + 1 }
}

function writeExtractedBlobs(
  entries: readonly PinnedBlobEntry[],
  blobs: ReadonlyMap<string, Buffer>,
  extractDir: string,
  label: string,
): void {
  for (const entry of entries) {
    const payload = blobs.get(entry.oid)
    if (payload === undefined) {
      throw new GateError(`${label}: missing blob ${entry.oid} for "${entry.path}".`)
    }
    const targetFile = resolveContainedPath(extractDir, entry.path, label)
    mkdirSync(dirname(targetFile), { recursive: true })
    writeFileSync(targetFile, payload)
    chmodSync(targetFile, entry.mode === '100755' ? 0o755 : 0o644)
  }
}

async function mustGit(cwd: string, args: readonly string[]): Promise<string> {
  const run = await runProcess('git', 'git', args, cwd)
  if (run.exitCode !== 0) {
    throw new GateError(`git ${args.join(' ')} failed:\n${(run.stderr + run.stdout).trim()}`)
  }
  return run.stdout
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
