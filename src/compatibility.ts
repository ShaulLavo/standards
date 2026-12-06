import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { type SemVer, compare, parse } from 'semver'
import { isRecord, readRecord } from './files.ts'
import { GateError } from './gate.ts'
import { PACKAGE_VERSION } from './package.ts'

export const STANDARDS_CONFIG = '.standards.json'

const ALLOWED_KEYS = new Set(['$schema', 'minVersion'])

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
    throw new GateError(`${source} must set "minVersion" to a semver string such as "0.1.1".`)
  }
  const required = parseSemver(minVersion)
  if (!required) {
    throw new GateError(
      `${source} has invalid minVersion "${minVersion}". Use a semver string such as "0.1.1".`,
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
export function compareSemver(a: SemVer, b: SemVer): number {
  return compare(a, b)
}

/** Parses a strict SemVer 2.0.0 string (no leading `v`, `=`, or surrounding whitespace). */
export function parseSemver(value: string): SemVer | undefined {
  if (value !== value.trim() || !/^\d/.test(value)) return undefined
  return parse(value, false) ?? undefined
}
