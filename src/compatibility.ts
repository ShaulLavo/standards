import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord, readRecord } from './files.ts'
import { GateError } from './gate.ts'
import { PACKAGE_VERSION } from './package.ts'

export const STANDARDS_CONFIG = '.standards.json'

const ALLOWED_KEYS = new Set(['$schema', 'minVersion'])
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/
const NUMERIC = /^(0|[1-9]\d*)$/

interface Semver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[]
}

/**
 * Checks `.standards.json` in `cwd` when present. Fails closed on a malformed file,
 * an invalid `minVersion`, unknown keys, or an installed package older than `minVersion`.
 */
export function checkMinVersion(cwd: string, installedVersion = PACKAGE_VERSION): void {
  const path = join(cwd, STANDARDS_CONFIG)
  if (!existsSync(path)) return
  const config = readRecord(path)
  validateMinVersionConfig(config, path, installedVersion)
}

/** Validates a parsed `.standards.json` object against `installedVersion`. */
export function validateMinVersionConfig(
  config: unknown,
  source: string,
  installedVersion = PACKAGE_VERSION,
): string {
  if (!isRecord(config)) throw new GateError(`${source} must contain a JSON object.`)
  const unknownKey = Object.keys(config).find((key) => !ALLOWED_KEYS.has(key))
  if (unknownKey !== undefined) {
    throw new GateError(
      `${source} sets unknown field "${unknownKey}". Only "minVersion" is supported.`,
    )
  }
  const minVersion = config.minVersion
  if (typeof minVersion !== 'string') {
    throw new GateError(`${source} must set "minVersion" to a semver string such as "0.1.0".`)
  }
  const required = parseSemver(minVersion)
  if (!required) {
    throw new GateError(
      `${source} has invalid minVersion "${minVersion}". Use a semver string such as "0.1.0".`,
    )
  }
  const installed = parseSemver(installedVersion)
  if (!installed) {
    throw new GateError(
      `installed @shaulavo/standards version "${installedVersion}" is not a valid semver string.`,
    )
  }
  if (compareSemver(installed, required) < 0) {
    throw new GateError(
      `${source} requires @shaulavo/standards >= ${minVersion}, but ${installedVersion} is installed. Update @shaulavo/standards to ${minVersion} or later.`,
    )
  }
  return minVersion
}

/** Compares two parsed semver values: negative if `a < b`, 0 if equal, positive if `a > b`. */
export function compareSemver(a: Semver, b: Semver): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  return comparePrerelease(a.prerelease, b.prerelease)
}

export function parseSemver(value: string): Semver | undefined {
  const match = SEMVER.exec(value)
  if (!match) return undefined
  const prerelease = match[4] === undefined ? [] : match[4].split('.')
  if (prerelease.some((id) => id === '' || (/^\d+$/.test(id) && !NUMERIC.test(id)))) {
    return undefined
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  }
}

function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  const limit = Math.min(a.length, b.length)
  for (let index = 0; index < limit; index += 1) {
    const diff = compareIdentifier(a[index] ?? '', b[index] ?? '')
    if (diff !== 0) return diff
  }
  return a.length - b.length
}

function compareIdentifier(a: string, b: string): number {
  if (a === b) return 0
  const aNum = NUMERIC.test(a)
  const bNum = NUMERIC.test(b)
  if (aNum && bNum) return Number(a) - Number(b)
  if (aNum) return -1
  if (bNum) return 1
  return a < b ? -1 : 1
}
