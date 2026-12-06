import { isRecord, readRecord } from '../files.ts'
import { GateError } from '../gate.ts'
import {
  assertHttpsRepoUrl,
  isSafeRelativePath,
  isValidSkillName,
  isValidSourceId,
} from './paths.ts'

const SUPPORTED_CAPABILITIES = ['subagents', 'named-agents', 'loop', 'shell'] as const
type SkillCapability = (typeof SUPPORTED_CAPABILITIES)[number]

const CAPABILITY_SET: ReadonlySet<string> = new Set(SUPPORTED_CAPABILITIES)
const SHA40_PATTERN = /^[0-9a-f]{40}$/

export interface UpstreamSource {
  readonly id: string
  readonly repository: string
  readonly commit: string
  readonly license: string
  readonly author: string
  readonly licensePath: string
  readonly skillsPath: string
  readonly allowedFrontmatterExtensions: readonly string[]
}

interface HarnessClaims {
  readonly loads: readonly string[]
  readonly runs: readonly string[]
}

interface SkillEntryBase {
  readonly name: string
  readonly harnesses: HarnessClaims
  readonly capabilities: readonly SkillCapability[]
  readonly siblingSkills: readonly string[]
  readonly helperScripts: readonly string[]
  readonly namedAgents: readonly string[]
  readonly externalSkills: readonly string[]
  readonly unsupported: Readonly<Record<string, readonly string[]>>
}

export interface LocalSkillEntry extends SkillEntryBase {
  readonly origin: 'local'
  readonly adapted: boolean
}

export interface UpstreamSkillEntry extends SkillEntryBase {
  readonly origin: 'upstream'
  readonly source: string
  readonly path: string
}

export type SkillEntry = LocalSkillEntry | UpstreamSkillEntry

export interface SkillsManifest {
  readonly schemaVersion: 1
  readonly harnesses: readonly string[]
  readonly sources: Readonly<Record<string, UpstreamSource>>
  readonly skills: readonly SkillEntry[]
}

/** Parses and validates `skills/sources.json` at the boundary. Fails closed on any schema violation. */
export function readSkillsManifest(path: string): SkillsManifest {
  const raw = readRecord(path)
  if (raw.schemaVersion !== 1) {
    throw new GateError(`${path}: "schemaVersion" must be 1.`)
  }
  const harnesses = readNonEmptyStringArray(raw.harnesses, `${path}: "harnesses"`)
  const harnessSet = new Set(harnesses)
  if (harnessSet.size !== harnesses.length) {
    throw new GateError(`${path}: "harnesses" contains duplicate entries.`)
  }
  const sources = parseSources(raw.sources, path)
  const skills = parseSkills(raw.skills, path, harnessSet, sources)
  verifySiblingReferences(skills, path)
  return { schemaVersion: 1, harnesses, sources, skills }
}

function parseSources(value: unknown, path: string): Record<string, UpstreamSource> {
  if (!isRecord(value)) throw new GateError(`${path}: "sources" must be an object.`)
  const result: Record<string, UpstreamSource> = {}
  for (const [id, entry] of Object.entries(value)) {
    if (!isValidSourceId(id)) {
      throw new GateError(
        `${path}: source id "${id}" must match ^[a-z0-9][a-z0-9-]*$ (1-64 chars).`,
      )
    }
    result[id] = parseUpstreamSource(id, entry, `${path}: sources.${id}`)
  }
  return result
}

function parseUpstreamSource(id: string, value: unknown, label: string): UpstreamSource {
  if (!isRecord(value)) throw new GateError(`${label} must be an object.`)
  const repository = readNonEmptyString(value.repository, `${label}.repository`)
  assertHttpsRepoUrl(repository, `${label}.repository`)
  const commit = readNonEmptyString(value.commit, `${label}.commit`)
  if (!SHA40_PATTERN.test(commit)) {
    throw new GateError(`${label}.commit must be a full 40-hex commit SHA (got "${commit}").`)
  }
  const license = readNonEmptyString(value.license, `${label}.license`)
  const author = readNonEmptyString(value.author, `${label}.author`)
  const licensePath = readSafePath(value.licensePath, `${label}.licensePath`)
  const skillsPath = readSafePath(value.skillsPath, `${label}.skillsPath`)
  const allowedFrontmatterExtensions = readOptionalStringArray(
    value.allowedFrontmatterExtensions,
    `${label}.allowedFrontmatterExtensions`,
  )
  return {
    id,
    repository,
    commit,
    license,
    author,
    licensePath,
    skillsPath,
    allowedFrontmatterExtensions,
  }
}

function parseSkills(
  value: unknown,
  path: string,
  harnesses: ReadonlySet<string>,
  sources: Readonly<Record<string, UpstreamSource>>,
): SkillEntry[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new GateError(`${path}: "skills" must be a non-empty array.`)
  }
  const seen = new Set<string>()
  return value.map((item, index) => {
    const entry = parseSkillEntry(item, `${path}: skills[${index}]`, harnesses, sources)
    if (seen.has(entry.name)) {
      throw new GateError(`${path}: duplicate skill "${entry.name}".`)
    }
    seen.add(entry.name)
    return entry
  })
}

function parseSkillEntry(
  value: unknown,
  label: string,
  harnesses: ReadonlySet<string>,
  sources: Readonly<Record<string, UpstreamSource>>,
): SkillEntry {
  if (!isRecord(value)) throw new GateError(`${label} must be an object.`)
  const name = readNonEmptyString(value.name, `${label}.name`)
  if (!isValidSkillName(name)) {
    throw new GateError(`${label}.name "${name}" must be 1-64 lowercase alphanumeric/hyphen chars.`)
  }
  const entryLabel = `${label} (${name})`
  const base = parseSkillBase(value, name, entryLabel, harnesses)
  if (value.origin === 'local') {
    const adapted = parseOptionalBoolean(value.adapted, `${entryLabel}.adapted`)
    return { ...base, origin: 'local', adapted }
  }
  if (value.origin === 'upstream') {
    return parseUpstreamSkillEntry(value, base, entryLabel, sources)
  }
  throw new GateError(`${entryLabel}.origin must be "local" or "upstream".`)
}

function parseSkillBase(
  value: Record<string, unknown>,
  name: string,
  label: string,
  harnesses: ReadonlySet<string>,
): SkillEntryBase {
  const harnessClaims = parseHarnessClaims(value.harnesses, `${label}.harnesses`, harnesses)
  const capabilities = parseCapabilities(value.capabilities, `${label}.capabilities`)
  const siblingSkills = readOptionalStringArray(value.siblingSkills, `${label}.siblingSkills`)
  const helperScripts = readOptionalStringArray(value.helperScripts, `${label}.helperScripts`)
  for (const script of helperScripts) {
    if (!isSafeRelativePath(script)) {
      throw new GateError(`${label}.helperScripts contains unsafe path "${script}".`)
    }
  }
  const namedAgents = readOptionalStringArray(value.namedAgents, `${label}.namedAgents`)
  if (namedAgents.length > 0 && !capabilities.includes('named-agents')) {
    throw new GateError(`${label}: declares namedAgents without "named-agents" capability.`)
  }
  const externalSkills = readOptionalStringArray(value.externalSkills, `${label}.externalSkills`)
  const unsupported = parseUnsupported(value.unsupported, `${label}.unsupported`, harnesses)
  verifyHarnessExplanations(harnessClaims, unsupported, label)
  verifyDeliveredRunClaims(harnessClaims, namedAgents, externalSkills, label)
  return {
    name,
    harnesses: harnessClaims,
    capabilities,
    siblingSkills,
    helperScripts,
    namedAgents,
    externalSkills,
    unsupported,
  }
}

function parseUpstreamSkillEntry(
  value: Record<string, unknown>,
  base: SkillEntryBase,
  label: string,
  sources: Readonly<Record<string, UpstreamSource>>,
): UpstreamSkillEntry {
  const sourceId = readNonEmptyString(value.source, `${label}.source`)
  const source = sources[sourceId]
  if (!source) {
    throw new GateError(`${label}.source "${sourceId}" is not defined in "sources".`)
  }
  const skillPath = readSafePath(value.path, `${label}.path`)
  const prefix = `${source.skillsPath}/`
  if (!skillPath.startsWith(prefix)) {
    throw new GateError(`${label}.path "${skillPath}" must live under "${prefix}".`)
  }
  return { ...base, origin: 'upstream', source: sourceId, path: skillPath }
}

function parseHarnessClaims(
  value: unknown,
  label: string,
  knownHarnesses: ReadonlySet<string>,
): HarnessClaims {
  if (!isRecord(value)) throw new GateError(`${label} must be an object with "loads" and "runs".`)
  const loads = readNonEmptyStringArray(value.loads, `${label}.loads`)
  const runs = readStringArray(value.runs, `${label}.runs`)
  for (const harness of loads) {
    if (!knownHarnesses.has(harness)) {
      throw new GateError(`${label}.loads lists unknown harness "${harness}".`)
    }
  }
  const loadSet = new Set(loads)
  for (const harness of runs) {
    if (!loadSet.has(harness)) {
      throw new GateError(`${label}.runs lists "${harness}" which is not in "loads".`)
    }
  }
  return { loads, runs }
}

function parseCapabilities(value: unknown, label: string): SkillCapability[] {
  const raw = readStringArray(value, label)
  for (const item of raw) {
    if (!CAPABILITY_SET.has(item)) {
      throw new GateError(
        `${label} contains unknown capability "${item}". Allowed: ${SUPPORTED_CAPABILITIES.join(', ')}.`,
      )
    }
  }
  return raw as SkillCapability[]
}

function parseUnsupported(
  value: unknown,
  label: string,
  knownHarnesses: ReadonlySet<string>,
): Record<string, readonly string[]> {
  if (value === undefined) return {}
  if (!isRecord(value)) throw new GateError(`${label} must be an object keyed by harness name.`)
  const result: Record<string, readonly string[]> = {}
  for (const [harness, reasons] of Object.entries(value)) {
    if (!knownHarnesses.has(harness)) {
      throw new GateError(`${label} lists unknown harness "${harness}".`)
    }
    result[harness] = readNonEmptyStringArray(reasons, `${label}.${harness}`)
  }
  return result
}

function verifyHarnessExplanations(
  claims: HarnessClaims,
  unsupported: Readonly<Record<string, readonly string[]>>,
  label: string,
): void {
  const runSet = new Set(claims.runs)
  for (const harness of claims.loads) {
    if (runSet.has(harness) && unsupported[harness] !== undefined) {
      throw new GateError(
        `${label}: harness "${harness}" cannot appear in both "runs" and "unsupported".`,
      )
    }
    if (runSet.has(harness)) continue
    const reasons = unsupported[harness]
    if (!reasons || reasons.length === 0) {
      throw new GateError(
        `${label}: harness "${harness}" is in "loads" but not "runs"; declare why in "unsupported.${harness}".`,
      )
    }
  }
}

function verifyDeliveredRunClaims(
  claims: HarnessClaims,
  namedAgents: readonly string[],
  externalSkills: readonly string[],
  label: string,
): void {
  if (claims.runs.length === 0) return
  if (namedAgents.length > 0) {
    throw new GateError(
      `${label}: cannot claim harnesses.runs (${claims.runs.join(', ')}) when requiring undelivered named agent(s): ${namedAgents.join(', ')}.`,
    )
  }
  if (externalSkills.length > 0) {
    throw new GateError(
      `${label}: cannot claim harnesses.runs (${claims.runs.join(', ')}) when requiring undelivered external skill(s): ${externalSkills.join(', ')}.`,
    )
  }
}

function verifySiblingReferences(skills: readonly SkillEntry[], path: string): void {
  const known = new Set(skills.map((skill) => skill.name))
  for (const skill of skills) {
    verifyOneSkillSiblings(skill, known, path)
  }
}

function verifyOneSkillSiblings(skill: SkillEntry, known: ReadonlySet<string>, path: string): void {
  for (const sibling of skill.siblingSkills) {
    if (sibling === skill.name) {
      throw new GateError(`${path}: skill "${skill.name}" cannot list itself in siblingSkills.`)
    }
    if (!known.has(sibling)) {
      throw new GateError(
        `${path}: skill "${skill.name}" references missing sibling skill "${sibling}".`,
      )
    }
  }
}

function readNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GateError(`${label} must be a non-empty string.`)
  }
  return value.trim()
}

function readSafePath(value: unknown, label: string): string {
  const text = readNonEmptyString(value, label)
  if (!isSafeRelativePath(text)) {
    throw new GateError(
      `${label} "${text}" must be a normalized relative path without "..", empty segments, or leading/trailing slashes.`,
    )
  }
  return text
}

function readStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new GateError(`${label} must be an array of strings.`)
  }
  return value.map((item) => item.trim())
}

function readNonEmptyStringArray(value: unknown, label: string): string[] {
  const items = readStringArray(value, label)
  if (items.length === 0 || items.some((item) => item === '')) {
    throw new GateError(`${label} must be a non-empty array of non-empty strings.`)
  }
  return items
}

function readOptionalStringArray(value: unknown, label: string): string[] {
  if (value === undefined) return []
  const items = readStringArray(value, label)
  if (items.some((item) => item === '')) {
    throw new GateError(`${label} must not contain empty strings.`)
  }
  return items
}

function parseOptionalBoolean(value: unknown, label: string): boolean {
  if (value === undefined) return false
  if (typeof value !== 'boolean') throw new GateError(`${label} must be a boolean.`)
  return value
}
