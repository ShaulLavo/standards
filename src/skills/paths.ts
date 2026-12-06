import { lstatSync, readdirSync } from 'node:fs'
import { isAbsolute, join, posix, resolve, sep } from 'node:path'
import { GateError } from '../gate.ts'

const SOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Validates an upstream source identifier (`^[a-z0-9][a-z0-9-]*$`, 1-64 chars). */
export function isValidSourceId(id: string): boolean {
  return id.length >= 1 && id.length <= 64 && SOURCE_ID_PATTERN.test(id)
}

/** Validates an Agent Skills name (1-64 lowercase alphanumeric/hyphen chars, no edge or double hyphens). */
export function isValidSkillName(name: string): boolean {
  return name.length >= 1 && name.length <= 64 && SKILL_NAME_PATTERN.test(name)
}

/** Checks that `value` is a normalized POSIX relative path with no traversal, empty segments, or slashes at edges. */
export function isSafeRelativePath(value: string): boolean {
  if (value === '' || value.includes('\0') || value.includes('\\')) return false
  if (isAbsolute(value) || value.startsWith('/') || value.endsWith('/')) return false
  const segments = value.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return false
  }
  return posix.normalize(value) === value
}

/** Resolves a normalized relative path strictly inside `rootDir`, failing closed on any escape. */
export function resolveContainedPath(rootDir: string, relPath: string, label: string): string {
  if (!isSafeRelativePath(relPath)) {
    throw new GateError(
      `${label}: "${relPath}" must be a normalized relative path without "..", empty segments, or leading/trailing slashes.`,
    )
  }
  const resolvedRoot = resolve(rootDir)
  const target = resolve(resolvedRoot, relPath)
  const prefix = resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`
  if (target === resolvedRoot || !target.startsWith(prefix)) {
    throw new GateError(`${label}: path "${relPath}" escapes root directory ${resolvedRoot}.`)
  }
  return target
}

/** Validates that a remote Git repository URL uses `https://` without embedded credentials or option injection. */
export function assertHttpsRepoUrl(value: string, label: string): void {
  if (value.startsWith('-') || !value.startsWith('https://')) {
    throw new GateError(
      `${label}: "${value}" must be an https:// repository URL (use --upstream-dir for local checkouts).`,
    )
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new GateError(`${label}: "${value}" is not a valid https:// URL.`)
  }
  if (parsed.protocol !== 'https:' || parsed.hostname === '') {
    throw new GateError(`${label}: "${value}" must be an https:// URL with a hostname.`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new GateError(`${label}: "${value}" must not embed credentials in the URL.`)
  }
}

/** Returns true when `path` exists as any filesystem entry, including a broken symlink. */
export function pathExistsOrSymlink(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/** Fails closed if `dir` is missing, not a directory, a symlink, or contains any symlink or special file. */
export function assertNoSymlinks(dir: string, label: string): void {
  let stat
  try {
    stat = lstatSync(dir)
  } catch {
    throw new GateError(`${label}: directory ${dir} does not exist.`)
  }
  if (stat.isSymbolicLink()) {
    throw new GateError(`${label}: symlinked directory ${dir} is not allowed.`)
  }
  if (!stat.isDirectory()) {
    throw new GateError(`${label}: ${dir} is not a directory.`)
  }
  walkNoSymlinks(dir, '', label)
}

function walkNoSymlinks(currentDir: string, relPrefix: string, label: string): void {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const rel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`
    if (entry.isSymbolicLink()) {
      throw new GateError(`${label}: symlink "${rel}" is not allowed in skill trees.`)
    }
    if (entry.isDirectory()) {
      walkNoSymlinks(join(currentDir, entry.name), rel, label)
      continue
    }
    if (!entry.isFile()) {
      throw new GateError(`${label}: non-regular entry "${rel}" is not allowed in skill trees.`)
    }
  }
}

/** Resolves `relPath` inside `rootDir` and confirms every path component is non-symlink and the target is a regular file. */
export function assertRegularFileInRoot(rootDir: string, relPath: string, label: string): string {
  const target = resolveContainedPath(rootDir, relPath, label)
  let current = resolve(rootDir)
  const segments = relPath.split('/')
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? ''
    current = join(current, segment)
    assertSegmentSafe(current, index === segments.length - 1, relPath, label)
  }
  return target
}

function assertSegmentSafe(path: string, isLeaf: boolean, relPath: string, label: string): void {
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    throw new GateError(`${label}: missing file "${relPath}" at ${path}.`)
  }
  if (stat.isSymbolicLink()) {
    throw new GateError(`${label}: symlink "${relPath}" is not allowed at ${path}.`)
  }
  if (isLeaf && !stat.isFile()) {
    throw new GateError(`${label}: "${relPath}" at ${path} is not a regular file.`)
  }
  if (!isLeaf && !stat.isDirectory()) {
    throw new GateError(`${label}: parent of "${relPath}" at ${path} is not a directory.`)
  }
}
