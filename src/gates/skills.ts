import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import semver from 'semver'
import { isRecord, readRecord } from '../files.ts'
import { EXIT, GateError } from '../gate.ts'
import { PACKAGE_ROOT } from '../package.ts'
import { recordGateNote } from '../report.ts'
import {
  scanSkillReferences,
  validateSkillFrontmatter,
  verifyHelperScriptsExist,
} from '../skills/frontmatter.ts'
import { installSkills } from '../skills/install.ts'
import {
  readSkillsManifest,
  type LocalSkillEntry,
  type SkillEntry,
  type SkillsManifest,
  type UpstreamSkillEntry,
} from '../skills/manifest.ts'

const SHA40_IN_TEXT = /\b[0-9a-f]{40}\b/

const USAGE = `Usage: standards skills <validate|install> [options]

Subcommands:
  validate [dir]    validate skills/sources.json, frontmatter, plugin manifests, and dependencies
                    [--upstream-dir <path|source=path>]... [--installed <dir>]
  install           install local and pinned upstream skills into a destination directory
                    --dest <dir> [--skills-dir <dir>] [--upstream-dir <path|source=path>]... [--force]
`

interface UpstreamOverrides {
  readonly bySource: Record<string, string>
  readonly fallback: string | undefined
}

interface ValidateOptions {
  readonly rootDir: string
  readonly installedDir: string | undefined
  readonly upstream: UpstreamOverrides
}

interface InstallOptions {
  readonly destDir: string
  readonly skillsDir: string | undefined
  readonly upstream: UpstreamOverrides
  readonly force: boolean
}

/** `standards skills <validate|install>`: validates skill manifests/frontmatter/dependencies or installs skills. */
export async function skills(cwd: string, args: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = args
  if (subcommand === 'validate') return runValidate(cwd, rest)
  if (subcommand === 'install') return runInstall(cwd, rest)
  throw new GateError(
    subcommand === undefined
      ? `missing subcommand.\n\n${USAGE}`
      : `unknown subcommand "${subcommand}".\n\n${USAGE}`,
  )
}

function runValidate(cwd: string, args: readonly string[]): number {
  const options = parseValidateArgs(cwd, args)
  const skillsDir = resolveSkillsDir(options.rootDir)
  const manifestPath = join(skillsDir, 'sources.json')
  const manifest = readSkillsManifest(manifestPath)
  const knownSkillNames = new Set(manifest.skills.map((skill) => skill.name))

  const localEntries = manifest.skills.filter(
    (skill): skill is LocalSkillEntry => skill.origin === 'local',
  )
  const upstreamEntries = manifest.skills.filter(
    (skill): skill is UpstreamSkillEntry => skill.origin === 'upstream',
  )

  verifyLocalDirectoryMatchesManifest(skillsDir, localEntries)
  for (const entry of localEntries) {
    validateLocalSkill(join(skillsDir, entry.name), entry, knownSkillNames)
  }
  validateClaudePluginManifests(options.rootDir, localEntries)

  const upstreamChecked = validateUpstreamSkills(
    manifest,
    upstreamEntries,
    knownSkillNames,
    options,
  )
  const summary = formatValidateSummary(
    localEntries.length,
    upstreamEntries.length,
    upstreamChecked,
  )
  recordGateNote({ summary })
  process.stdout.write(`standards skills validate: ${summary}.\n`)
  return EXIT.pass
}

async function runInstall(cwd: string, args: readonly string[]): Promise<number> {
  const options = parseInstallArgs(cwd, args)
  const { skillsDir, repoRoot } = resolveInstallSource(cwd, options.skillsDir)
  const manifest = readSkillsManifest(join(skillsDir, 'sources.json'))
  const result = await installSkills({
    manifest,
    localSkillsDir: skillsDir,
    repoRoot,
    destDir: options.destDir,
    upstreamDirs: options.upstream.bySource,
    defaultUpstreamDir: options.upstream.fallback,
    force: options.force,
  })
  const total = result.localCount + result.upstreamCount
  const summary = `installed ${total} skills (${result.localCount} local, ${result.upstreamCount} upstream)`
  recordGateNote({ summary })
  process.stdout.write(`standards skills install: ${summary} into ${result.destDir}.\n`)
  return EXIT.pass
}

function resolveSkillsDir(rootDir: string): string {
  const nested = join(rootDir, 'skills')
  if (existsSync(join(nested, 'sources.json'))) return nested
  if (existsSync(join(rootDir, 'sources.json'))) return rootDir
  throw new GateError(`cannot find skills/sources.json under ${rootDir}.`)
}

function resolveInstallSource(
  cwd: string,
  explicitSkillsDir: string | undefined,
): { readonly skillsDir: string; readonly repoRoot: string } {
  if (explicitSkillsDir !== undefined) {
    const dir = resolve(cwd, explicitSkillsDir)
    return { skillsDir: dir, repoRoot: resolve(dir, '..') }
  }
  const localCandidate = join(cwd, 'skills')
  if (existsSync(join(localCandidate, 'sources.json'))) {
    return { skillsDir: localCandidate, repoRoot: cwd }
  }
  const shipped = join(PACKAGE_ROOT, 'skills')
  if (existsSync(join(shipped, 'sources.json'))) {
    return { skillsDir: shipped, repoRoot: PACKAGE_ROOT }
  }
  throw new GateError(`cannot find skills/sources.json in ${cwd} or ${PACKAGE_ROOT}.`)
}

function verifyLocalDirectoryMatchesManifest(
  skillsDir: string,
  localEntries: readonly LocalSkillEntry[],
): void {
  const expected = new Set(localEntries.map((entry) => entry.name))
  const actualDirs = readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted()
  const unlisted = actualDirs.filter((name) => !expected.has(name))
  if (unlisted.length > 0) {
    throw new GateError(
      `${skillsDir}: directory(s) not listed in sources.json: ${unlisted.join(', ')}.`,
    )
  }
  const missing = localEntries
    .map((entry) => entry.name)
    .filter((name) => !existsSync(join(skillsDir, name)))
  if (missing.length > 0) {
    throw new GateError(
      `${skillsDir}: local skill(s) listed in sources.json do not exist: ${missing.join(', ')}.`,
    )
  }
}

function validateLocalSkill(
  skillDir: string,
  entry: LocalSkillEntry,
  knownSkills: ReadonlySet<string>,
): void {
  validateSkillFrontmatter(skillDir, [])
  if (entry.adapted) validateAdaptedProvenance(skillDir, entry.name)
  verifyHelperScriptsExist(skillDir, entry.helperScripts, entry.name)
  verifyDiscoveredReferences(skillDir, entry, knownSkills)
}

function validateAdaptedProvenance(skillDir: string, name: string): void {
  const provenancePath = join(skillDir, 'PROVENANCE.md')
  const licensePath = join(skillDir, 'LICENSE')
  if (!existsSync(provenancePath)) {
    throw new GateError(`adapted skill "${name}" must include ${provenancePath}.`)
  }
  if (!existsSync(licensePath)) {
    throw new GateError(`adapted skill "${name}" must preserve upstream LICENSE at ${licensePath}.`)
  }
  const provenance = readFileSync(provenancePath, 'utf8')
  if (!SHA40_IN_TEXT.test(provenance)) {
    throw new GateError(
      `adapted skill "${name}": ${provenancePath} must record the upstream 40-hex base commit SHA.`,
    )
  }
}

function validateUpstreamSkills(
  manifest: SkillsManifest,
  upstreamEntries: readonly UpstreamSkillEntry[],
  knownSkills: ReadonlySet<string>,
  options: ValidateOptions,
): number {
  let checked = 0
  for (const entry of upstreamEntries) {
    const dir = locateUpstreamSkillDir(entry, options)
    if (!dir) continue
    const source = manifest.sources[entry.source]
    const extensions = source?.allowedFrontmatterExtensions ?? []
    validateSkillFrontmatter(dir, extensions)
    verifyHelperScriptsExist(dir, entry.helperScripts, entry.name)
    verifyDiscoveredReferences(dir, entry, knownSkills)
    checked += 1
  }
  return checked
}

function locateUpstreamSkillDir(
  entry: UpstreamSkillEntry,
  options: ValidateOptions,
): string | undefined {
  if (options.installedDir !== undefined) {
    const installed = join(options.installedDir, entry.name)
    if (!existsSync(installed)) {
      throw new GateError(
        `installed tree ${options.installedDir} is missing skill "${entry.name}".`,
      )
    }
    return installed
  }
  const base = options.upstream.bySource[entry.source] ?? options.upstream.fallback
  if (base === undefined) return undefined
  const skillDir = join(base, entry.path)
  if (!existsSync(skillDir)) {
    throw new GateError(`upstream directory ${base} is missing "${entry.path}".`)
  }
  return skillDir
}

function verifyDiscoveredReferences(
  skillDir: string,
  entry: SkillEntry,
  knownSkills: ReadonlySet<string>,
): void {
  const refs = scanSkillReferences(skillDir, entry.name)
  const declaredSiblings = new Set(entry.siblingSkills)
  const external = new Set(entry.externalSkills)
  for (const sibling of refs.siblingSkills) {
    if (external.has(sibling)) continue
    if (!knownSkills.has(sibling)) {
      throw new GateError(
        `skill "${entry.name}" references unknown sibling skill "${sibling}" not present in sources.json or externalSkills.`,
      )
    }
    if (!declaredSiblings.has(sibling)) {
      throw new GateError(
        `skill "${entry.name}" references sibling skill "${sibling}" without declaring it in sources.json siblingSkills.`,
      )
    }
  }
  const declaredAgents = new Set(entry.namedAgents)
  for (const agent of refs.namedAgents) {
    if (!declaredAgents.has(agent)) {
      throw new GateError(
        `skill "${entry.name}" references named agent "${agent}" without declaring it in sources.json namedAgents.`,
      )
    }
  }
  const declaredScripts = new Set(entry.helperScripts)
  for (const script of refs.helperScripts) {
    const full = join(skillDir, script)
    if (existsSync(full) && statSync(full).isFile() && !declaredScripts.has(script)) {
      throw new GateError(
        `skill "${entry.name}" references bundled helper script "${script}" without declaring it in sources.json helperScripts.`,
      )
    }
  }
}

function validateClaudePluginManifests(
  rootDir: string,
  localEntries: readonly LocalSkillEntry[],
): void {
  const pluginDir = join(rootDir, '.claude-plugin')
  if (!existsSync(pluginDir)) return
  const pluginPath = join(pluginDir, 'plugin.json')
  validatePluginJson(pluginPath)
  const marketplacePath = join(pluginDir, 'marketplace.json')
  if (existsSync(marketplacePath)) {
    validateMarketplaceJson(marketplacePath, localEntries)
  }
}

function validatePluginJson(path: string): void {
  const plugin = readRecord(path)
  requireString(plugin.name, `${path}: "name"`)
  requireString(plugin.description, `${path}: "description"`)
  const version = requireString(plugin.version, `${path}: "version"`)
  if (!semver.valid(version)) {
    throw new GateError(`${path}: "version" ("${version}") must be valid semver.`)
  }
  requireString(plugin.license, `${path}: "license"`)
}

function validateMarketplaceJson(path: string, localEntries: readonly LocalSkillEntry[]): void {
  const marketplace = readRecord(path)
  requireString(marketplace.name, `${path}: "name"`)
  const plugins = marketplace.plugins
  if (!Array.isArray(plugins) || plugins.length === 0) {
    throw new GateError(`${path}: "plugins" must be a non-empty array.`)
  }
  const listed = new Set<string>()
  for (const plugin of plugins) {
    if (!isRecord(plugin)) throw new GateError(`${path}: each plugin entry must be an object.`)
    requireString(plugin.name, `${path}: plugin "name"`)
    const skillPaths = plugin.skills
    if (!Array.isArray(skillPaths) || !skillPaths.every((item) => typeof item === 'string')) {
      throw new GateError(`${path}: plugin "${String(plugin.name)}" must declare a "skills" array.`)
    }
    for (const skillPath of skillPaths) listed.add(skillPath)
  }
  const expected = new Set(localEntries.map((entry) => `./skills/${entry.name}`))
  const missing = Array.from(expected).filter((item) => !listed.has(item))
  const extra = Array.from(listed).filter((item) => !expected.has(item))
  if (missing.length > 0 || extra.length > 0) {
    throw new GateError(
      `${path}: plugin skills do not match skills/ (missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'}).`,
    )
  }
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GateError(`${label} must be a non-empty string.`)
  }
  return value.trim()
}

function formatValidateSummary(
  localCount: number,
  upstreamTotal: number,
  upstreamChecked: number,
): string {
  if (upstreamChecked > 0) {
    return `${localCount} local and ${upstreamChecked} upstream skills validated`
  }
  return `${localCount} local skills validated (${upstreamTotal} upstream entries pinned)`
}

function parseValidateArgs(cwd: string, args: readonly string[]): ValidateOptions {
  let rootDir = cwd
  let hasRoot = false
  const state: {
    installedDir: string | undefined
    upstream: { bySource: Record<string, string>; fallback: string | undefined }
  } = {
    installedDir: undefined,
    upstream: { bySource: {}, fallback: undefined },
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ''
    const flag = consumeValueFlag(arg, args[index + 1], '--upstream-dir', '--installed')
    if (flag) {
      index += flag.advance
      applyValidateFlag(state, cwd, flag.name, flag.value)
      continue
    }
    if (arg.startsWith('-')) {
      throw new GateError(`rejected argument ${arg}: standards skills validate does not accept it.`)
    }
    if (hasRoot) throw new GateError(`unexpected argument ${arg}: pass at most one directory.`)
    rootDir = resolve(cwd, arg)
    hasRoot = true
  }
  return { rootDir, installedDir: state.installedDir, upstream: state.upstream }
}

function applyValidateFlag(
  state: {
    installedDir: string | undefined
    upstream: { bySource: Record<string, string>; fallback: string | undefined }
  },
  cwd: string,
  name: string,
  value: string,
): void {
  if (name === '--installed') {
    state.installedDir = resolve(cwd, value)
    return
  }
  recordUpstreamOverride(state.upstream, cwd, value)
}

function parseInstallArgs(cwd: string, args: readonly string[]): InstallOptions {
  const state: {
    destDir: string | undefined
    skillsDir: string | undefined
    force: boolean
    upstream: { bySource: Record<string, string>; fallback: string | undefined }
  } = {
    destDir: undefined,
    skillsDir: undefined,
    force: false,
    upstream: { bySource: {}, fallback: undefined },
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ''
    if (arg === '--force') {
      state.force = true
      continue
    }
    const flag = consumeValueFlag(arg, args[index + 1], '--dest', '--skills-dir', '--upstream-dir')
    if (flag) {
      index += flag.advance
      applyInstallFlag(state, cwd, flag.name, flag.value)
      continue
    }
    throw new GateError(`rejected argument ${arg}: standards skills install does not accept it.`)
  }
  if (state.destDir === undefined) {
    throw new GateError('missing --dest <dir>: usage: standards skills install --dest <dir>.')
  }
  return {
    destDir: state.destDir,
    skillsDir: state.skillsDir,
    upstream: state.upstream,
    force: state.force,
  }
}

function applyInstallFlag(
  state: {
    destDir: string | undefined
    skillsDir: string | undefined
    upstream: { bySource: Record<string, string>; fallback: string | undefined }
  },
  cwd: string,
  name: string,
  value: string,
): void {
  if (name === '--dest') {
    state.destDir = resolve(cwd, value)
    return
  }
  if (name === '--skills-dir') {
    state.skillsDir = resolve(cwd, value)
    return
  }
  recordUpstreamOverride(state.upstream, cwd, value)
}

function consumeValueFlag(
  arg: string,
  next: string | undefined,
  ...allowed: readonly string[]
): { readonly name: string; readonly value: string; readonly advance: number } | undefined {
  const eq = arg.indexOf('=')
  const name = eq === -1 ? arg : arg.slice(0, eq)
  if (!allowed.includes(name)) return undefined
  const value = eq === -1 ? next : arg.slice(eq + 1)
  if (value === undefined || value === '') throw new GateError(`${name} needs a value.`)
  return { name, value, advance: eq === -1 ? 1 : 0 }
}

function recordUpstreamOverride(
  target: { bySource: Record<string, string>; fallback: string | undefined },
  cwd: string,
  raw: string,
): void {
  const eq = raw.indexOf('=')
  if (eq === -1) {
    target.fallback = resolve(cwd, raw)
    return
  }
  const sourceId = raw.slice(0, eq).trim()
  const dir = raw.slice(eq + 1).trim()
  if (sourceId === '' || dir === '') {
    throw new GateError(
      `invalid --upstream-dir value "${raw}": expected <path> or <source>=<path>.`,
    )
  }
  target.bySource[sourceId] = resolve(cwd, dir)
}
