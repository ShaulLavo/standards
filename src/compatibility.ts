import { type SemVer, compare, parse } from 'semver'
import { GateError } from './gate.ts'
import { PACKAGE_VERSION } from './package.ts'

/**
 * Validates standards.json `minVersion` against the installed package. Fails closed on a non-string or
 * invalid version, or an installed package older than it. Returns the required version.
 */
export function validateMinVersion(
  minVersion: unknown,
  source: string,
  installedVersion = PACKAGE_VERSION,
): string {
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
