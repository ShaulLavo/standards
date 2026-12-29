import { readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { isMap, isScalar, parseDocument, type YAMLMap } from 'yaml'
import { isRecord } from '../files.ts'
import { GateError } from '../gate.ts'
import { assertNoSymlinks, assertRegularFileInRoot, isValidSkillName } from './paths.ts'

const SPEC_FRONTMATTER_KEYS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
])

const MAX_DESCRIPTION_LENGTH = 1024
const MAX_COMPATIBILITY_LENGTH = 500
const GENERIC_SUBAGENTS: ReadonlySet<string> = new Set([
  'generalPurpose',
  'general-purpose',
  'Explore',
  'explore',
  'self',
  'research',
])

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/
const SIBLING_SKILL_PATTERNS: readonly RegExp[] = [
  /\bthe\s+\*\*([a-z0-9]+(?:-[a-z0-9]+)*)\*\*\s+skill\b/g,
  /\bthe\s+`([a-z0-9]+(?:-[a-z0-9]+)*)`\s+skill\b/g,
  /\(\.\.\/([a-z0-9]+(?:-[a-z0-9]+)*)\/[^)]*\)/g,
]
const PRINCIPLE_SHORTHAND_PATTERN =
  /\bthe\s+\*\*([a-z0-9]+(?:-[a-z0-9]+)*)\*\*\s+principle\s+skill\b/g
const NAMED_AGENT_PATTERN = /subagent_type["']?\s*[:=]\s*["']([a-z0-9]+(?:-[a-z0-9]+)*)["']/g
const SCRIPT_REF_PATTERN = /(?:^|[\s`(["'])(?:\.\/)?(scripts\/[A-Za-z0-9._/-]*[A-Za-z0-9_-])/g

export interface ParsedSkill {
  readonly name: string
  readonly description: string
  readonly frontmatter: Readonly<Record<string, unknown>>
  readonly body: string
}

export interface DiscoveredReferences {
  readonly siblingSkills: readonly string[]
  readonly namedAgents: readonly string[]
  readonly helperScripts: readonly string[]
}

/** Validates a skill directory against the Agent Skills frontmatter specification. */
export function validateSkillFrontmatter(
  skillDir: string,
  allowedExtensions: readonly string[] = [],
): ParsedSkill {
  assertNoSymlinks(skillDir, `skill directory ${skillDir}`)
  const skillFile = assertRegularFileInRoot(skillDir, 'SKILL.md', skillDir)
  const content = readFileSync(skillFile, 'utf8')
  const match = FRONTMATTER_PATTERN.exec(content)
  if (!match) {
    throw new GateError(`${skillFile}: missing YAML frontmatter delimited by "---".`)
  }
  const frontmatter = parseFrontmatterYaml(match[1] ?? '', skillFile)
  checkAllowedKeys(frontmatter, allowedExtensions, skillFile)
  const name = validateFrontmatterName(frontmatter.name, basename(skillDir), skillFile)
  const description = validateFrontmatterDescription(frontmatter.description, skillFile)
  validateOptionalFields(frontmatter, skillFile)
  return { name, description, frontmatter, body: content.slice(match[0].length) }
}

function sortedNames(names: ReadonlySet<string>): string[] {
  const result = Array.from(names)
  result.sort()
  return result
}

/** Extracts sibling-skill, named-agent, and helper-script references from Markdown files in a skill. */
export function scanSkillReferences(skillDir: string, selfName: string): DiscoveredReferences {
  const markdownFiles = listMarkdownFiles(skillDir)
  const siblings = new Set<string>()
  const agents = new Set<string>()
  const scripts = new Set<string>()
  for (const file of markdownFiles) {
    const text = stripFencedCodeBlocks(readFileSync(file, 'utf8'))
    collectSiblingSkills(text, selfName, siblings)
    collectNamedAgents(text, agents)
    collectScriptRefs(text, scripts)
  }
  return {
    siblingSkills: sortedNames(siblings),
    namedAgents: sortedNames(agents),
    helperScripts: sortedNames(scripts),
  }
}

/** Verifies that every declared helper script exists as a regular non-symlink file inside `skillDir`. */
export function verifyHelperScriptsExist(
  skillDir: string,
  scripts: readonly string[],
  skillName: string,
): void {
  for (const relPath of scripts) {
    assertRegularFileInRoot(skillDir, relPath, `skill "${skillName}" declared helper script`)
  }
}

function parseFrontmatterYaml(yamlSource: string, skillFile: string): Record<string, unknown> {
  const doc = parseDocument(yamlSource)
  if (doc.errors.length > 0) {
    const detail = doc.errors.map((err) => err.message).join('; ')
    throw new GateError(`${skillFile}: malformed YAML frontmatter (${detail}).`)
  }
  if (!isMap(doc.contents)) {
    throw new GateError(`${skillFile}: YAML frontmatter must be a mapping.`)
  }
  assertStringMappingKeys(doc.contents, 'frontmatter', skillFile)
  assertMetadataAst(doc.contents, skillFile)
  let parsed: unknown
  try {
    parsed = doc.toJS()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new GateError(`${skillFile}: malformed YAML frontmatter (${detail}).`)
  }
  if (!isRecord(parsed)) {
    throw new GateError(`${skillFile}: YAML frontmatter must be a mapping.`)
  }
  return parsed
}

function assertStringMappingKeys(map: YAMLMap, label: string, skillFile: string): void {
  for (const pair of map.items) {
    if (isScalar(pair.key) && typeof pair.key.value === 'string') continue
    throw new GateError(`${skillFile}: ${label} keys must be strings.`)
  }
}

function assertMetadataAst(root: YAMLMap, skillFile: string): void {
  for (const pair of root.items) {
    if (!isScalar(pair.key) || pair.key.value !== 'metadata') continue
    if (!isMap(pair.value)) {
      throw new GateError(
        `${skillFile}: frontmatter "metadata" must be a mapping of string keys and string values.`,
      )
    }
    assertStringMappingKeys(pair.value, 'frontmatter "metadata"', skillFile)
  }
}

function checkAllowedKeys(
  frontmatter: Record<string, unknown>,
  allowedExtensions: readonly string[],
  skillFile: string,
): void {
  const allowed = new Set(Array.from(SPEC_FRONTMATTER_KEYS).concat(allowedExtensions))
  const unexpected = Object.keys(frontmatter).filter((key) => !allowed.has(key))
  if (unexpected.length === 0) return
  throw new GateError(
    `${skillFile}: unexpected frontmatter field(s): ${unexpected.join(', ')}. Allowed: ${sortedNames(allowed).join(', ')}.`,
  )
}

function validateFrontmatterName(value: unknown, dirName: string, skillFile: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GateError(`${skillFile}: frontmatter "name" must be a non-empty string.`)
  }
  const name = value.trim()
  if (!isValidSkillName(name)) {
    throw new GateError(
      `${skillFile}: frontmatter "name" ("${name}") must be 1-64 lowercase alphanumeric/hyphen chars.`,
    )
  }
  if (name !== dirName) {
    throw new GateError(
      `${skillFile}: frontmatter "name" ("${name}") must match directory name "${dirName}".`,
    )
  }
  return name
}

function validateFrontmatterDescription(value: unknown, skillFile: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GateError(`${skillFile}: frontmatter "description" must be a non-empty string.`)
  }
  const description = value.trim()
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    throw new GateError(
      `${skillFile}: frontmatter "description" is ${description.length} chars (max ${MAX_DESCRIPTION_LENGTH}).`,
    )
  }
  return description
}

function validateOptionalFields(frontmatter: Record<string, unknown>, skillFile: string): void {
  validateOptionalLicense(frontmatter.license, skillFile)
  validateOptionalCompatibility(frontmatter.compatibility, skillFile)
  validateOptionalMetadata(frontmatter.metadata, skillFile)
  validateOptionalAllowedTools(frontmatter['allowed-tools'], skillFile)
}

function validateOptionalLicense(value: unknown, skillFile: string): void {
  if (value === undefined) return
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GateError(`${skillFile}: frontmatter "license" must be a non-empty string.`)
  }
}

function validateOptionalCompatibility(value: unknown, skillFile: string): void {
  if (value === undefined) return
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GateError(`${skillFile}: frontmatter "compatibility" must be a non-empty string.`)
  }
  if (value.length > MAX_COMPATIBILITY_LENGTH) {
    throw new GateError(
      `${skillFile}: frontmatter "compatibility" exceeds ${MAX_COMPATIBILITY_LENGTH} chars.`,
    )
  }
}

function validateOptionalMetadata(value: unknown, skillFile: string): void {
  if (value === undefined) return
  if (!isRecord(value)) {
    throw new GateError(`${skillFile}: frontmatter "metadata" must be a mapping of string values.`)
  }
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') {
      throw new GateError(
        `${skillFile}: frontmatter "metadata.${key}" must be a string (got ${entry === null ? 'null' : typeof entry}).`,
      )
    }
  }
}

function validateOptionalAllowedTools(value: unknown, skillFile: string): void {
  if (value === undefined) return
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GateError(
      `${skillFile}: frontmatter "allowed-tools" must be a non-empty space-delimited string.`,
    )
  }
}

function listMarkdownFiles(dir: string): string[] {
  const results: string[] = []
  walkMarkdown(dir, results)
  return results.toSorted()
}

function walkMarkdown(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkMarkdown(full, out)
      continue
    }
    if (entry.isFile() && entry.name.endsWith('.md')) out.push(full)
  }
}

function stripFencedCodeBlocks(markdown: string): string {
  return markdown.replace(/^```[\s\S]*?^```[ \t]*$/gm, '')
}

function collectSiblingSkills(text: string, selfName: string, out: Set<string>): void {
  for (const pattern of SIBLING_SKILL_PATTERNS) {
    collectPatternMatches(text, pattern, selfName, out)
  }
  for (const match of text.matchAll(PRINCIPLE_SHORTHAND_PATTERN)) {
    const short = match[1]
    if (!short) continue
    const full = short.startsWith('principle-') ? short : `principle-${short}`
    if (full !== selfName) out.add(full)
  }
}

function collectPatternMatches(
  text: string,
  pattern: RegExp,
  selfName: string,
  out: Set<string>,
): void {
  for (const match of text.matchAll(pattern)) {
    const candidate = match[1]
    if (candidate && candidate !== selfName && !candidate.startsWith('verify-')) {
      out.add(candidate)
    }
  }
}

function collectNamedAgents(text: string, out: Set<string>): void {
  for (const match of text.matchAll(NAMED_AGENT_PATTERN)) {
    const agent = match[1]
    if (agent && !GENERIC_SUBAGENTS.has(agent)) out.add(agent)
  }
}

function collectScriptRefs(text: string, out: Set<string>): void {
  for (const match of text.matchAll(SCRIPT_REF_PATTERN)) {
    const scriptPath = match[1]
    if (scriptPath) out.add(scriptPath)
  }
}
