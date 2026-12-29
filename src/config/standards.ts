import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { validateMinVersion } from '../compatibility.ts'
import { visit } from 'jsonc-parser/lib/esm/main.js'
import { isRecord, parseJsonc } from '../files.ts'
import { GateError } from '../gate.ts'
import { PACKAGE_VERSION } from '../package.ts'
import { parseRelease, RELEASE, type Policy } from './release.ts'
import { rejectSuperseded } from './superseded.ts'

export const STANDARDS_FILE = 'standards.json'

/** Tool sections: each holds that tool's native config, minus the keys its gate owns. */
export const SECTION = {
  oxlint: 'oxlint',
  oxfmt: 'oxfmt',
  knip: 'knip',
  dupes: 'dupes',
  codequality: 'codequality',
  structure: 'structure',
} as const

export type Section = (typeof SECTION)[keyof typeof SECTION]

const TOP_LEVEL = new Set<string>(
  ['$schema', 'minVersion', 'exclude', RELEASE].concat(Object.values(SECTION)),
)
const EXCLUDE_ENTRY_KEYS = new Set(['paths', 'tools'])

/** Excluded from every tool. `exclude` in standards.json appends to these; it never loses entries. */
const DEFAULT_EXCLUDE: readonly string[] = ['**/node_modules/**', '**/.git/**']

/** Sections that read `exclude`. Knip's scope is its own `entry` and `project`, which can't exclude an entry. */
const EXCLUDING: ReadonlySet<Section> = new Set([
  SECTION.oxlint,
  SECTION.oxfmt,
  SECTION.dupes,
  SECTION.codequality,
  SECTION.structure,
])

/** One path segment of the portable subset: a literal, `**`, or `*` wildcards inside one segment. */
const SEGMENT = /^(?:\*\*|[^*?[\]{}!\\]*(?:\*[^*?[\]{}!\\]+)*\*?)$/

interface ExcludeEntry {
  readonly glob: string
  /** Undefined for every tool. */
  readonly tools?: ReadonlySet<Section>
}

export interface Standards {
  /** The Git top-level holding standards.json. Every path in the file is relative to it. */
  readonly root: string
  readonly path: string
  readonly data: Record<string, unknown>
  readonly release?: Policy
  readonly excludes: readonly ExcludeEntry[]
}

/** The Git top-level of `cwd`, or undefined outside a work tree. */
function gitTopLevel(cwd: string): string | undefined {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' })
  if (result.error) throw new GateError(`cannot run git: ${result.error.message}.`)
  return result.status === 0 ? result.stdout.trim() : undefined
}

/** Validates standards.json when the work tree has one; commands that don't read it still honor `minVersion`. */
export function checkStandards(cwd: string): void {
  const root = gitTopLevel(cwd)
  const path = root === undefined ? undefined : join(root, STANDARDS_FILE)
  if (path !== undefined && existsSync(path)) parseStandards(path, readStandardsFile(path))
}

/**
 * Loads standards.json from the Git top-level for a gate. Fails closed outside a work tree, when the
 * file is missing or invalid, or when a config file it replaces is still present.
 */
export function loadStandards(cwd: string, installedVersion = PACKAGE_VERSION): Standards {
  const root = gitTopLevel(cwd)
  if (root === undefined)
    throw new GateError(`${cwd} is not inside a Git work tree, where ${STANDARDS_FILE} lives.`)
  const path = join(root, STANDARDS_FILE)
  if (!existsSync(path)) {
    throw new GateError(
      `missing ${STANDARDS_FILE} in ${root}. It holds the project's shared config; create it with {"minVersion": "${installedVersion}"}.`,
    )
  }
  const standards = parseStandards(path, readStandardsFile(path), installedVersion)
  rejectSuperseded(standards.root, excludedFor(standards))
  return standards
}

/**
 * Reads standards.json, rejecting what a parsed object can't show: a key repeated in one object,
 * where the last copy would silently win; a "__proto__" key, which the parser turns into a prototype;
 * and a string with a lone surrogate, which no tool's matcher reads the same way.
 */
export function readStandardsFile(path: string): Record<string, unknown> {
  return parseStandardsText(readFileSync(path, 'utf8'), path)
}

export function parseStandardsText(text: string, path: string): Record<string, unknown> {
  const data = parseJsonc(text, path)
  if (!isRecord(data)) throw new GateError(`${path} must contain a JSON object.`)
  const problem = textProblem(text)
  if (problem !== undefined) throw new GateError(`${path} ${problem}.`)
  return data
}

export function textProblem(text: string): string | undefined {
  const objects: Set<string>[] = []
  let problem: string | undefined
  const note = (found: string) => {
    problem ??= found
  }
  visit(text, {
    onObjectBegin: () => {
      objects.push(new Set())
    },
    onObjectEnd: () => {
      objects.pop()
    },
    onObjectProperty: (name) => {
      const seen = objects.at(-1)
      if (name === '__proto__') note('sets unknown key "__proto__"')
      if (seen?.has(name)) note(`sets "${name}" twice in one object`)
      seen?.add(name)
      if (!name.isWellFormed()) note('has a string with a lone surrogate')
    },
    onLiteralValue: (value) => {
      if (typeof value === 'string' && !value.isWellFormed())
        note('has a string with a lone surrogate')
    },
  })
  return problem
}

/** Validates an already-read standards.json object whose directory is the project root. */
export function parseStandards(
  path: string,
  data: Record<string, unknown>,
  installedVersion = PACKAGE_VERSION,
): Standards {
  const unknownKey = Object.keys(data).find((key) => !TOP_LEVEL.has(key))
  if (unknownKey !== undefined) {
    throw new GateError(
      `${path} sets unknown key "${unknownKey}". Allowed: ${Array.from(TOP_LEVEL).join(', ')}.`,
    )
  }
  if (data.minVersion !== undefined) validateMinVersion(data.minVersion, path, installedVersion)
  for (const name of Object.values(SECTION)) {
    if (data[name] !== undefined && !isRecord(data[name]))
      throw new GateError(`${path}: "${name}" must be an object.`)
  }
  const root = path.slice(0, -STANDARDS_FILE.length - 1) || '/'
  const release = data.release === undefined ? undefined : parseRelease(data.release)
  return { root, path, data, release, excludes: parseExclude(data.exclude, path) }
}

function parseExclude(value: unknown, path: string): ExcludeEntry[] {
  const defaults = DEFAULT_EXCLUDE.map((glob) => ({ glob }))
  if (value === undefined) return defaults
  if (!Array.isArray(value)) throw new GateError(`${path}: "exclude" must be a list.`)
  return defaults.concat(value.flatMap((entry) => excludeEntry(entry, path)))
}

function excludeEntry(entry: unknown, path: string): ExcludeEntry[] {
  if (typeof entry === 'string') return [{ glob: checkedGlob(entry, path) }]
  if (!isRecord(entry))
    throw new GateError(
      `${path}: each "exclude" entry is a glob or {"paths": [...], "tools": [...]}.`,
    )
  const extra = Object.keys(entry).find((key) => !EXCLUDE_ENTRY_KEYS.has(key))
  if (extra !== undefined)
    throw new GateError(`${path}: an "exclude" entry sets unknown key "${extra}".`)
  const tools = stringList(entry.tools, path, 'tools')
  const unknownTool = tools.find((tool) => !Object.hasOwn(SECTION, tool))
  if (unknownTool !== undefined || tools.length === 0) {
    throw new GateError(
      `${path}: "exclude" entry tools must list some of ${Object.values(SECTION).join(', ')}${unknownTool === undefined ? '' : `, not "${unknownTool}"`}.`,
    )
  }
  const notExcluding = tools.find((tool) => !EXCLUDING.has(tool as Section))
  if (notExcluding !== undefined)
    throw new GateError(
      `${path}: "${notExcluding}" does not read "exclude"; set its scope in its own section.`,
    )
  const scope = new Set(tools as Section[])
  return stringList(entry.paths, path, 'paths').map((glob) => ({
    glob: checkedGlob(glob, path),
    tools: scope,
  }))
}

function stringList(value: unknown, path: string, key: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((item) => typeof item === 'string')
  )
    throw new GateError(
      `${path}: an "exclude" entry needs "${key}" as a non-empty list of strings.`,
    )
  return value
}

/**
 * Accepts only the subset every tool's matcher reads the same way: root-relative `/`-separated
 * literals, `*` within a segment and `**` segments. A bare `tmp/` means "anywhere" to Git but not to
 * every tool, so it is rejected; write a directory anywhere with leading and trailing "**" segments.
 */
function checkedGlob(glob: string, path: string): string {
  const segments = glob.split('/')
  const portable =
    glob !== '' &&
    segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..') &&
    segments.every((segment) => SEGMENT.test(segment))
  if (!portable) {
    throw new GateError(
      `${path}: exclude entry "${glob}" is outside the portable subset: root-relative paths with "*" inside a segment and "**" segments, no leading or trailing "/", "!", "?", "[]" or "{}". Write a directory anywhere as "**/name/**".`,
    )
  }
  return glob
}

/** The root-relative globs excluded for `tool`, or for every tool when it is omitted. */
export function excludedFor(standards: Standards, tool?: Section): string[] {
  return standards.excludes
    .filter((entry) => entry.tools === undefined || (tool !== undefined && entry.tools.has(tool)))
    .map((entry) => entry.glob)
}

/** `exclude` as gitignore patterns anchored at the root, the form oxlint and oxfmt read. */
export function anchoredExcludes(standards: Standards, tool?: Section): string[] {
  return excludedFor(standards, tool).map((glob) => `/${glob}`)
}

/**
 * A tool section with the keys its gate owns rejected. `owned` maps each rejected key to the reason
 * shown to the user.
 */
export function section(
  standards: Standards,
  name: Section,
  owned: Readonly<Record<string, string>> = {},
): Record<string, unknown> {
  const value = standards.data[name]
  // parseStandards already rejected a section that is not an object.
  const data = isRecord(value) ? value : {}
  const key = Object.keys(data).find((entry) => Object.hasOwn(owned, entry))
  if (key !== undefined)
    throw new GateError(`${standards.path}: "${name}.${key}" is not allowed: ${owned[key]}.`)
  return data
}

/** `cwd` relative to the root, `.` at the root itself. */
export function fromRoot(standards: Standards, cwd: string): string {
  return relative(standards.root, cwd) || '.'
}
