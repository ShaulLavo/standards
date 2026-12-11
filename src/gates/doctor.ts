import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { oxfmt } from '../adapters/oxfmt.ts'
import { knip } from '../adapters/knip.ts'
import { oxlint } from '../adapters/oxlint.ts'
import { tsc } from '../adapters/tsc.ts'
import { EXIT, GateError } from '../gate.ts'
import { isRecord, readJsonc, readRecord } from '../files.ts'
import { PACKAGE_ROOT, PACKAGE_VERSION, ownDependency, pinnedDependencies } from '../package.ts'
import { recordGateNote } from '../report.ts'
import { excludedFor, loadStandards } from '../config/standards.ts'
import { ignoredLeftovers } from '../config/superseded.ts'
import { CONTRACT_CHECKS } from './contract.ts'
import { dupesPreflight } from './dupes.ts'
import { structurePreflight } from './structure.ts'

const PACKAGE_NAME = '@shaulavo/standards'

interface Check {
  readonly label: string
  readonly run: (cwd: string) => string
}

/**
 * `standards doctor`: runs every adapter's preflight, checks each pinned tool resolves at its pinned
 * version, and checks the lockfile records the running package. It summarizes; each gate still checks itself.
 */
export function doctor(cwd: string, args: readonly string[]): number {
  if (args.length > 0)
    throw new GateError(`rejected argument ${args[0]}: standards doctor takes no arguments.`)
  const checks: Check[] = Object.keys(pinnedDependencies())
    .map((name): Check => ({ label: name, run: () => `${ownDependency(name).version}, as pinned` }))
    .concat(
      [oxlint, oxfmt, knip, tsc].map((adapter) => ({
        label: adapter.name,
        run: (dir) => adapter.preflight(dir),
      })),
    )
    .concat([
      { label: 'dupes', run: dupesPreflight },
      { label: 'structure', run: structurePreflight },
      { label: 'lockfile', run: lockfileCheck },
      { label: 'leftover-configs', run: leftoverConfigs },
    ])
    .concat(CONTRACT_CHECKS)
  const results = checks.map((check) => outcome(check, cwd))
  process.stdout.write(`${results.map((result) => result.line).join('\n')}\n`)
  const failed = results.filter((result) => !result.ok)
  if (failed.length === 0) {
    recordGateNote({ summary: `${results.length} checks` })
    process.stdout.write(`standards doctor: ${results.length} checks passed.\n`)
    return EXIT.pass
  }
  recordGateNote({
    summary: `${failed.length} of ${results.length} checks failed`,
    excerpt: failed.map((result) => result.line).join('\n'),
  })
  process.stderr.write(`standards doctor: ${failed.length} of ${results.length} checks failed.\n`)
  return EXIT.findings
}

function outcome(check: Check, cwd: string): { ok: boolean; line: string } {
  try {
    return { ok: true, line: `ok    ${check.label}: ${check.run(cwd)}` }
  } catch (error) {
    if (!(error instanceof GateError)) throw error
    return { ok: false, line: `FAIL  ${check.label}: ${error.message}` }
  }
}

/** Names Git-ignored superseded configs an editor could still read. It notes them; it does not fail. */
function leftoverConfigs(cwd: string): string {
  const standards = loadStandards(cwd)
  const files = ignoredLeftovers(standards.root, excludedFor(standards))
  if (files.length === 0) return 'no ignored config files that standards.json replaces'
  return `Git ignores ${files.join(', ')}, which standards.json replaces; delete them so editors read the generated config.`
}

/** What a lockfile records for the installed standards package. */
interface LockedPackage {
  /** A version for a registry install; a path or URL for a tarball, file or Git install. */
  readonly source: string
  readonly dependencies: unknown
}

/** The lockfile must record the running version (when it records one) and exactly the running dependency pins. */
function lockfileCheck(cwd: string): string {
  const path = join(cwd, 'package.json')
  const manifest = existsSync(path) ? readRecord(path) : {}
  if (manifest.name === PACKAGE_NAME)
    return `this is the ${PACKAGE_NAME} checkout at ${PACKAGE_ROOT}`
  const locked = lockedPackage(cwd)
  const isVersion = /^\d+\.\d+\.\d+/.test(locked.source)
  if (isVersion && locked.source !== PACKAGE_VERSION) {
    throw new GateError(
      `the lockfile records ${PACKAGE_NAME} ${locked.source}, but ${PACKAGE_VERSION} is installed. Reinstall with a frozen lockfile.`,
    )
  }
  const drift = pinDrift(locked.dependencies)
  if (drift) throw new GateError(`the lockfile records ${drift}. Reinstall with a frozen lockfile.`)
  const from = isVersion ? '' : ` (installed from ${locked.source})`
  return `${PACKAGE_NAME} ${PACKAGE_VERSION}${from} and its pinned tools match the lockfile`
}

function pinDrift(recorded: unknown): string | undefined {
  const lockedDeps = isRecord(recorded) ? recorded : {}
  const name = Object.entries(pinnedDependencies()).find(
    ([dep, pin]) => lockedDeps[dep] !== pin,
  )?.[0]
  if (!name) return undefined
  return `${name} ${shown(lockedDeps[name] ?? 'missing')} for ${PACKAGE_NAME}, but it pins ${shown(pinnedDependencies()[name])}`
}

/** A version from a lockfile or manifest: strings as written, anything else as JSON. */
function shown(version: unknown): string {
  // JSON.stringify returns undefined for undefined and functions.
  return typeof version === 'string' ? version : (JSON.stringify(version) ?? String(version))
}

function lockedPackage(cwd: string): LockedPackage {
  if (existsSync(join(cwd, 'bun.lock'))) return bunLocked(readJsonc(join(cwd, 'bun.lock')))
  if (existsSync(join(cwd, 'package-lock.json'))) {
    return npmLocked(readRecord(join(cwd, 'package-lock.json')))
  }
  throw new GateError(
    `no bun.lock or package-lock.json in ${cwd}. Commit a lockfile so the standards version is pinned.`,
  )
}

// A bun.lock package entry is [`name@source`, info with dependencies, integrity].
function bunLocked(lock: unknown): LockedPackage {
  const packages = isRecord(lock) ? lock.packages : undefined
  const entry = isRecord(packages) ? packages[PACKAGE_NAME] : undefined
  const spec = Array.isArray(entry) ? entry[0] : undefined
  if (typeof spec !== 'string') throw new GateError(`bun.lock has no entry for ${PACKAGE_NAME}.`)
  const info = Array.isArray(entry) ? entry.find(isRecord) : undefined
  return { source: spec.slice(PACKAGE_NAME.length + 1), dependencies: info?.dependencies }
}

function npmLocked(lock: Record<string, unknown>): LockedPackage {
  const packages = lock.packages
  const entry = isRecord(packages) ? packages[`node_modules/${PACKAGE_NAME}`] : undefined
  if (!isRecord(entry) || typeof entry.version !== 'string') {
    throw new GateError(`package-lock.json has no entry for ${PACKAGE_NAME}.`)
  }
  return { source: entry.version, dependencies: entry.dependencies }
}
