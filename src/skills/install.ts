import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { GateError } from '../gate.ts'
import { extractPinnedGitTree, fetchPinnedGitTree } from './git-tree.ts'
import {
  type LocalSkillEntry,
  type SkillsManifest,
  type UpstreamSkillEntry,
  type UpstreamSource,
} from './manifest.ts'
import {
  assertNoSymlinks,
  assertRegularFileInRoot,
  pathExistsOrSymlink,
  resolveContainedPath,
} from './paths.ts'

export interface InstallSkillsInput {
  readonly manifest: SkillsManifest
  readonly localSkillsDir: string
  readonly repoRoot: string
  readonly destDir: string
  readonly upstreamDirs: Readonly<Record<string, string>>
  readonly defaultUpstreamDir: string | undefined
  readonly force: boolean
  readonly publishRename?: (from: string, to: string) => void
}

export interface InstallSkillsResult {
  readonly localCount: number
  readonly upstreamCount: number
  readonly destDir: string
}

/** Installs local and pinned upstream skills cleanly into owned subdirectories of `destDir`, with rollback on failure. */
export async function installSkills(input: InstallSkillsInput): Promise<InstallSkillsResult> {
  const destDir = resolve(input.destDir)
  const ownedNames = input.manifest.skills.map((skill) => skill.name)
  checkDestination(destDir, ownedNames, input.force)

  const tempWork = mkdtempSync(join(tmpdir(), 'standards-skills-fetch-'))
  const stagingParent = resolveStagingParent(destDir)
  mkdirSync(stagingParent, { recursive: true })
  const stagingDir = mkdtempSync(join(stagingParent, '.standards-skills-install-'))
  let localCount = 0
  let upstreamCount = 0
  try {
    const localSkills = input.manifest.skills.filter(
      (skill): skill is LocalSkillEntry => skill.origin === 'local',
    )
    const upstreamSkills = input.manifest.skills.filter(
      (skill): skill is UpstreamSkillEntry => skill.origin === 'upstream',
    )
    const extractedUpstreams = await extractAllUpstreams(
      input.manifest.sources,
      upstreamSkills,
      input.upstreamDirs,
      input.defaultUpstreamDir,
      tempWork,
    )
    copyLocalSkills(localSkills, input.localSkillsDir, input.repoRoot, stagingDir)
    copyUpstreamSkills(upstreamSkills, input.manifest.sources, extractedUpstreams, stagingDir)
    publishOwnedSkills({
      stagingDir,
      stagingParent,
      destDir,
      ownedNames,
      force: input.force,
      renameFn: input.publishRename ?? renameSync,
    })
    localCount = localSkills.length
    upstreamCount = upstreamSkills.length
  } catch (error) {
    const cleanupErrors = cleanupWorkDirs(tempWork, stagingDir)
    if (cleanupErrors.length === 0) throw error
    throw new GateError(
      `${formatError(error)}; temporary cleanup incomplete (${cleanupErrors.join('; ')})`,
    )
  }

  const cleanupErrors = cleanupWorkDirs(tempWork, stagingDir)
  if (cleanupErrors.length > 0) {
    throw new GateError(
      `failed to clean temporary install directories: ${cleanupErrors.join('; ')}`,
    )
  }
  return { localCount, upstreamCount, destDir }
}

function cleanupWorkDirs(tempWork: string, stagingDir: string): string[] {
  const errors: string[] = []
  for (const dir of [tempWork, stagingDir]) {
    const err = removeDirBestEffort(dir)
    if (err !== undefined) errors.push(err)
  }
  return errors
}

function removeDirBestEffort(dir: string): string | undefined {
  try {
    rmSync(dir, { recursive: true, force: true })
    return undefined
  } catch (error) {
    return `remove "${dir}": ${formatError(error)}`
  }
}

function resolveStagingParent(destDir: string): string {
  if (!existsSync(destDir)) return dirname(destDir)
  return dirname(realpathSync(destDir))
}

function checkDestination(destDir: string, ownedNames: readonly string[], force: boolean): void {
  if (!existsSync(destDir)) return
  if (!statSync(destDir).isDirectory()) {
    throw new GateError(`${destDir} exists and is not a directory.`)
  }
  if (force) return
  const existing = ownedNames.filter((name) =>
    pathExistsOrSymlink(resolveContainedPath(destDir, name, 'install destination')),
  )
  if (existing.length > 0) {
    throw new GateError(
      `${destDir} already contains owned skill(s): ${existing.join(', ')}. Pass --force to replace them.`,
    )
  }
}

async function extractAllUpstreams(
  sources: Readonly<Record<string, UpstreamSource>>,
  upstreamSkills: readonly UpstreamSkillEntry[],
  upstreamDirs: Readonly<Record<string, string>>,
  defaultUpstreamDir: string | undefined,
  tempWork: string,
): Promise<Record<string, string>> {
  const pathsBySource = groupSkillPathsBySource(upstreamSkills)
  const extracted: Record<string, string> = {}
  for (const [sourceId, skillPaths] of pathsBySource) {
    const source = sources[sourceId]
    if (!source) throw new GateError(`missing upstream source "${sourceId}".`)
    const extractDir = resolveContainedPath(tempWork, `extract-${sourceId}`, `source "${sourceId}"`)
    const override = upstreamDirs[sourceId] ?? defaultUpstreamDir
    if (override !== undefined) {
      await extractPinnedGitTree({ repoDir: resolve(override), source, skillPaths, extractDir })
    } else {
      await fetchPinnedGitTree(source, skillPaths, tempWork, extractDir)
    }
    extracted[sourceId] = extractDir
  }
  return extracted
}

function groupSkillPathsBySource(
  upstreamSkills: readonly UpstreamSkillEntry[],
): Map<string, string[]> {
  const grouped = new Map<string, string[]>()
  for (const skill of upstreamSkills) {
    const list = grouped.get(skill.source) ?? []
    list.push(skill.path)
    grouped.set(skill.source, list)
  }
  return grouped
}

function copyLocalSkills(
  skills: readonly LocalSkillEntry[],
  localSkillsDir: string,
  repoRoot: string,
  stagingDir: string,
): void {
  const repoLicense = resolveOptionalRegularFile(repoRoot, 'LICENSE')
  for (const skill of skills) {
    const src = resolveContainedPath(localSkillsDir, skill.name, `local skill "${skill.name}"`)
    assertNoSymlinks(src, `local skill "${skill.name}"`)
    assertRegularFileInRoot(src, 'SKILL.md', `local skill "${skill.name}"`)
    const dest = resolveContainedPath(stagingDir, skill.name, `staged skill "${skill.name}"`)
    cpSync(src, dest, { recursive: true, verbatimSymlinks: true })
    if (!existsSync(join(dest, 'LICENSE')) && repoLicense !== undefined) {
      copyFileSync(repoLicense, join(dest, 'LICENSE'))
    }
  }
}

function resolveOptionalRegularFile(rootDir: string, relPath: string): string | undefined {
  const candidate = resolveContainedPath(rootDir, relPath, relPath)
  if (!pathExistsOrSymlink(candidate)) return undefined
  const stat = lstatSync(candidate)
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new GateError(`${candidate} must be a regular file, not a symlink or directory.`)
  }
  return candidate
}

function copyUpstreamSkills(
  skills: readonly UpstreamSkillEntry[],
  sources: Readonly<Record<string, UpstreamSource>>,
  extractedUpstreams: Readonly<Record<string, string>>,
  stagingDir: string,
): void {
  for (const skill of skills) {
    const source = sources[skill.source]
    const extracted = extractedUpstreams[skill.source]
    if (!source || !extracted) {
      throw new GateError(`unresolved upstream source "${skill.source}" for skill "${skill.name}".`)
    }
    const src = resolveContainedPath(extracted, skill.path, `upstream skill "${skill.name}"`)
    assertNoSymlinks(src, `upstream skill "${skill.name}"`)
    assertRegularFileInRoot(src, 'SKILL.md', `upstream skill "${skill.name}"`)
    const licenseFile = assertRegularFileInRoot(
      extracted,
      source.licensePath,
      `upstream source "${source.id}" license`,
    )
    const dest = resolveContainedPath(stagingDir, skill.name, `staged skill "${skill.name}"`)
    cpSync(src, dest, { recursive: true, verbatimSymlinks: true })
    if (!existsSync(join(dest, 'LICENSE'))) {
      copyFileSync(licenseFile, join(dest, 'LICENSE'))
    }
  }
}

interface PublishInput {
  readonly stagingDir: string
  readonly stagingParent: string
  readonly destDir: string
  readonly ownedNames: readonly string[]
  readonly force: boolean
  readonly renameFn: (from: string, to: string) => void
}

function publishOwnedSkills(input: PublishInput): void {
  const { stagingDir, stagingParent, destDir, ownedNames, force, renameFn } = input
  const createdDest = !existsSync(destDir)
  const backupDir = mkdtempSync(join(stagingParent, '.standards-skills-backup-'))
  const backedUp: string[] = []
  const placed: string[] = []
  let preserveBackupDir = false

  try {
    if (createdDest) mkdirSync(destDir, { recursive: true })
    backupExistingOwned(destDir, backupDir, ownedNames, force, backedUp)
    placeStagedOwned(stagingDir, destDir, ownedNames, renameFn, placed)
  } catch (error) {
    const rollbackErrors = rollbackPublish(destDir, backupDir, placed, backedUp, createdDest)
    if (rollbackErrors.length > 0) {
      preserveBackupDir = true
      throw new GateError(
        `failed to publish skills into ${destDir}: ${formatError(error)}; rollback incomplete (${rollbackErrors.join('; ')}); unrecovered backups preserved at ${backupDir}`,
      )
    }
    const backupCleanupErr = removeDirBestEffort(backupDir)
    preserveBackupDir = true
    const extra = backupCleanupErr === undefined ? '' : `; ${backupCleanupErr}`
    if (error instanceof GateError && extra === '') throw error
    throw new GateError(
      `failed to publish skills into ${destDir} (rolled back): ${formatError(error)}${extra}`,
    )
  } finally {
    if (!preserveBackupDir) rmSync(backupDir, { recursive: true, force: true })
  }
}

function backupExistingOwned(
  destDir: string,
  backupDir: string,
  ownedNames: readonly string[],
  force: boolean,
  backedUp: string[],
): void {
  for (const name of ownedNames) {
    const target = resolveContainedPath(destDir, name, `destination skill "${name}"`)
    if (!pathExistsOrSymlink(target)) continue
    if (!force) {
      throw new GateError(
        `${destDir} already contains owned skill "${name}". Pass --force to replace it.`,
      )
    }
    renameSync(target, resolveContainedPath(backupDir, name, `backup skill "${name}"`))
    backedUp.push(name)
  }
}

function placeStagedOwned(
  stagingDir: string,
  destDir: string,
  ownedNames: readonly string[],
  renameFn: (from: string, to: string) => void,
  placed: string[],
): void {
  for (const name of ownedNames) {
    const staged = resolveContainedPath(stagingDir, name, `staged skill "${name}"`)
    const target = resolveContainedPath(destDir, name, `destination skill "${name}"`)
    renameFn(staged, target)
    placed.push(name)
  }
}

function rollbackPublish(
  destDir: string,
  backupDir: string,
  placed: readonly string[],
  backedUp: readonly string[],
  createdDest: boolean,
): string[] {
  const errors: string[] = []
  removePlacedForRollback(destDir, placed, errors)
  restoreBackupsForRollback(destDir, backupDir, backedUp, errors)
  if (createdDest && errors.length === 0) tryRemoveEmptyDir(destDir)
  return errors
}

function removePlacedForRollback(destDir: string, placed: readonly string[], out: string[]): void {
  for (const name of placed.toReversed()) {
    try {
      rmSync(join(destDir, name), { recursive: true, force: true })
    } catch (error) {
      out.push(`remove "${name}": ${formatError(error)}`)
    }
  }
}

function restoreBackupsForRollback(
  destDir: string,
  backupDir: string,
  backedUp: readonly string[],
  out: string[],
): void {
  for (const name of backedUp.toReversed()) {
    const from = join(backupDir, name)
    const to = join(destDir, name)
    if (!pathExistsOrSymlink(from)) continue
    if (pathExistsOrSymlink(to)) {
      out.push(`restore "${name}": destination still occupied at ${to}`)
      continue
    }
    try {
      renameSync(from, to)
    } catch (error) {
      out.push(`restore "${name}": ${formatError(error)}`)
    }
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function tryRemoveEmptyDir(dir: string): void {
  try {
    rmdirSync(dir)
  } catch {
    // Ignore if non-empty or already removed.
  }
}
