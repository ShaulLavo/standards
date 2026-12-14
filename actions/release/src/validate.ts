import semver from 'semver'
import validateNpmPackageName from 'validate-npm-package-name'
import { DIGEST_PREFIX, LIMITS, PUBLISH_CONFIG } from './constants.ts'
import { isRecord } from './json.ts'

const COMMIT_SHA = /^[0-9a-f]{40}$/
const REPOSITORY_SLUG = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/
const STABLE_SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const SHA512_HEX = /^[0-9a-f]{128}$/
const POSITIVE_INTEGER_STRING = /^[1-9]\d*$/
const WHITESPACE = /\s/
const ASCII_CONTROL_MAX = 0x1f
const ASCII_DEL = 0x7f

export function assertExactKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new Error(`${label} has unknown property "${key}".`)
    }
  }
  for (const key of allowed) {
    if (!Object.hasOwn(record, key)) {
      throw new Error(`${label} is missing required property "${key}".`)
    }
  }
}

export function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string.`)
  }
  return value
}

export function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`${label} must be a boolean.`)
  }
  return value
}

export function requirePositiveSafeInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer.`)
  }
  return value
}

export function parseArtifactId(raw: string): number {
  const trimmed = raw.trim()
  if (!POSITIVE_INTEGER_STRING.test(trimmed)) {
    throw new Error(`Invalid artifact-id "${raw}": expected a positive integer.`)
  }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid artifact-id "${raw}": exceeds safe integer range.`)
  }
  return parsed
}

export function assertValidCommitSha(value: unknown, label: string): string {
  const sha = requireString(value, label)
  if (!COMMIT_SHA.test(sha)) {
    throw new Error(`${label} must be a 40-character lowercase hex SHA, got "${sha}".`)
  }
  return sha
}

export function assertValidRepository(value: unknown, label: string): string {
  const repo = requireString(value, label)
  if (!REPOSITORY_SLUG.test(repo)) {
    throw new Error(`${label} must be "owner/repo", got "${repo}".`)
  }
  const [owner, name] = repo.split('/')
  if (owner === '.' || owner === '..' || name === '.' || name === '..') {
    throw new Error(`${label} must not use "." or ".." segments, got "${repo}".`)
  }
  return repo
}

export function assertValidPackageName(value: unknown, label: string): string {
  const name = requireString(value, label)
  if (name !== name.trim() || name.includes('\\')) {
    throw new Error(`${label} "${name}" is not a valid npm package name.`)
  }
  const check = validateNpmPackageName(name)
  if (!check.validForNewPackages && !check.validForOldPackages) {
    const reasons = (check.errors ?? []).concat(check.warnings ?? []).join('; ')
    throw new Error(`${label} "${name}" is not a valid npm package name: ${reasons}`)
  }
  return name
}

export function assertValidStableVersion(value: unknown, label: string): string {
  const version = requireString(value, label)
  if (!STABLE_SEMVER.test(version) || semver.valid(version) !== version) {
    throw new Error(`${label} must be a canonical stable semver version (X.Y.Z), got "${version}".`)
  }
  return version
}

export function assertValidSha256Hex(value: unknown, label: string): string {
  const digest = requireString(value, label)
  if (!SHA256_HEX.test(digest)) {
    throw new Error(`${label} must be a 64-character lowercase hex SHA-256 digest.`)
  }
  return digest
}

export function assertValidSha512Hex(value: unknown, label: string): string {
  const digest = requireString(value, label)
  if (!SHA512_HEX.test(digest)) {
    throw new Error(`${label} must be a 128-character lowercase hex SHA-512 digest.`)
  }
  return digest
}

export function assertValidTarballFilename(value: unknown, label: string): string {
  const filename = requireString(value, label)
  const badChars = filename.includes('/') || filename.includes('\\') || filename.includes('\0')
  if (badChars || filename === '.' || filename === '..' || !filename.endsWith('.tgz')) {
    throw new Error(`${label} must be a flat .tgz filename, got "${filename}".`)
  }
  return filename
}

export function normalizePackageDirectory(value: unknown, label: string): string {
  const raw = requireString(value, label)
  if (raw.includes('\\') || raw.includes('\0') || raw.startsWith('/')) {
    throw new Error(`${label} must be a relative POSIX directory path, got "${raw}".`)
  }
  const stripped = raw.replace(/^\.\//, '').replace(/\/+$/, '')
  if (stripped === '' || stripped === '.') return '.'
  const segments = stripped.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`${label} contains invalid path segment in "${raw}".`)
    }
  }
  return segments.join('/')
}

export function assertValidTagName(value: unknown, label: string): string {
  const tag = requireString(value, label)
  if (hasInvalidTagSyntax(tag)) {
    throw new Error(`${label} "${tag}" is not a valid git tag name.`)
  }
  return tag
}

function hasInvalidTagSyntax(tag: string): boolean {
  if (hasControlOrWhitespace(tag) || /[~^:?*[\\]/.test(tag)) return true
  if (tag.startsWith('/') || tag.endsWith('/') || tag.startsWith('refs/')) return true
  if (tag.includes('//') || tag.includes('..') || tag.includes('@{')) return true
  return tag.endsWith('.') || tag.endsWith('.lock')
}

function hasControlOrWhitespace(text: string): boolean {
  if (WHITESPACE.test(text)) return true
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code <= ASCII_CONTROL_MAX || code === ASCII_DEL) return true
  }
  return false
}

export function normalizeRepositoryUrl(rawUrl: string): string {
  let normalized = rawUrl
  if (normalized.startsWith('git+')) {
    normalized = normalized.slice('git+'.length)
  }
  if (normalized.endsWith('.git')) {
    normalized = normalized.slice(0, -'.git'.length)
  }
  return normalized
}

export function validatePublishConfig(value: unknown, label: string): void {
  if (value === undefined) return
  if (!isRecord(value)) {
    throw new Error(`${label} publishConfig must be an object when present.`)
  }
  for (const [key, entry] of Object.entries(value)) {
    validatePublishConfigEntry(key, entry, label)
  }
}

function validatePublishConfigEntry(key: string, entry: unknown, label: string): void {
  if (key === PUBLISH_CONFIG.accessKey) {
    if (entry !== PUBLISH_CONFIG.accessValue) {
      throw new Error(
        `${label} publishConfig.access must be "${PUBLISH_CONFIG.accessValue}", got ${JSON.stringify(entry)}.`,
      )
    }
    return
  }
  if (key === PUBLISH_CONFIG.provenanceKey) {
    if (entry !== PUBLISH_CONFIG.provenanceValue) {
      throw new Error(
        `${label} publishConfig.provenance must be true, got ${JSON.stringify(entry)}.`,
      )
    }
    return
  }
  throw new Error(`${label} publishConfig contains disallowed key "${key}".`)
}

export function sha512HexToIntegrity(sha512Hex: string): string {
  const validHex = assertValidSha512Hex(sha512Hex, 'sha512')
  return `${DIGEST_PREFIX.sha512}${Buffer.from(validHex, 'hex').toString('base64')}`
}

export function integrityToSha512Hex(integrity: string, label: string): string {
  if (!integrity.startsWith(DIGEST_PREFIX.sha512)) {
    throw new Error(`${label} integrity must start with "${DIGEST_PREFIX.sha512}".`)
  }
  const encoded = integrity.slice(DIGEST_PREFIX.sha512.length)
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length !== LIMITS.sha512ByteLength || bytes.toString('base64') !== encoded) {
    throw new Error(`${label} integrity is not a valid base64-encoded SHA-512 digest.`)
  }
  return bytes.toString('hex')
}

export function assertValidWorkflowInput(value: unknown, label: string): string {
  const text = requireString(value, label)
  if (hasControlOrWhitespace(text)) {
    throw new Error(`${label} must not contain whitespace or control characters.`)
  }
  return text
}
