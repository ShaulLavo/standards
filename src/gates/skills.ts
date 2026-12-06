import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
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
import { extractPinnedGitTree, verifyInstalledSkillMatchesSource } from '../skills/git-tree.ts'
import { installSkills } from '../skills/install.ts'
import {
  readSkillsManifest,
  type LocalSkillEntry,
  type SkillEntry,
  type SkillsManifest,
  type UpstreamSkillEntry,
} from '../skills/manifest.ts'
import {
  assertNoSymlinks,
  assertRegularFileInRoot,
  isValidSourceId,
  pathExistsOrSymlink,
  resolveContainedPath,
} from '../skills/paths.ts'

const SHA40_IN_TEXT = /\b[0-9a-f]{40}\b/

const USAGE = `Usage: standards skills <validate|install> [options]

Subcommands:
  validate [dir]    validate skills/sources.json, frontmatter, plugin manifests, and dependencies
                    [--upstream-dir <path|source=path>]... [--installed <dir>]
  install           install local and pinned upstream skills into a destination directory
                    --dest <dir> [--manifest <path> | --skills-dir <dir>]
                    [--upstream-dir <path|source=path>]... [--force]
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
  readonly manifestPath: string | undefined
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

async function runValidate(cwd: string, args: readonly string[]): Promise<number> {
  const options = parseValidateArgs(cwd, args)
  const skillsDir = resolveSkillsDir(options.rootDir)
  const manifest = readSkillsManifest(join(skillsDir, 'sources.json'))
  const knownSkillNames = new Set(manifest.skills.map((skill) => skill.name))
  const localEntries = manifest.skills.filter(
    (skill): skill is LocalSkillEntry => skill.origin === 'local',
  )
  const upstreamEntries = manifest.skills.filter(
    (skill): skill is UpstreamSkillEntry => skill.origin === 'upstream',
  )

  const tempWork = mkdtempSync(join(tmpdir(), 'standards-skills-validate-'))
  try {
    const extractedUpstreams = await extractRequestedUpstreams(
      manifest,
      upstreamEntries,
      options.upstream,
      tempWork,
    )
    const upstreamChecked =
      options.installedDir !== undefined
        ? validateInstalledTree({
            manifest,
            localEntries,
            upstreamEntries,
            knownSkillNames,
            skillsDir,
            repoRoot: resolve(skillsDir, '..'),
            installedDir: options.installedDir,
            extractedUpstreams,
          })
        : validateSourceTree({
            manifest,
            localEntries,
            upstreamEntries,
            knownSkillNames,
            rootDir: options.rootDir,
            skillsDir,
            extractedUpstreams,
          })
    const summary = formatValidateSummary(
      localEntries.length,
      upstreamEntries.length,
      upstreamChecked,
    )
    recordGateNote({ summary })
    process.stdout.write(`standards skills validate: ${summary}.\n`)
    return EXIT.pass
  } finally {
    rmSync(tempWork, { recursive: true, force: true })
  }
}

async function runInstall(cwd: string, args: readonly string[]): Promise<number> {
  const options = parseInstallArgs(cwd, args)
  const { manifestPath, skillsDir, repoRoot } = resolveInstallSource(options)
  const manifest = readSkillsManifest(manifestPath)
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

function resolveInstallSource(options: InstallOptions): {
  readonly manifestPath: string
  readonly skillsDir: string
  readonly repoRoot: string
} {
  if (options.manifestPath !== undefined) {
    const skillsDir = dirname(options.manifestPath)
    return { manifestPath: options.manifestPath, skillsDir, repoRoot: resolve(skillsDir, '..') }
  }
  if (options.skillsDir !== undefined) {
    return {
      manifestPath: join(options.skillsDir, 'sources.json'),
      skillsDir: options.skillsDir,
      repoRoot: resolve(options.skillsDir, '..'),
    }
  }
  const shipped = join(PACKAGE_ROOT, 'skills')
  const manifestPath = join(shipped, 'sources.json')
  if (existsSync(manifestPath)) {
    return { manifestPath, skillsDir: shipped, repoRoot: PACKAGE_ROOT }
  }
  throw new GateError(`shipped manifest not found at ${manifestPath}.`)
}

async function extractRequestedUpstreams(
  manifest: SkillsManifest,
  upstreamEntries: readonly UpstreamSkillEntry[],
  overrides: UpstreamOverrides,
  tempWork: string,
): Promise<Record<string, string>> {
  const pathsBySource = new Map<string, string[]>()
  for (const entry of upstreamEntries) {
    const list = pathsBySource.get(entry.source) ?? []
    list.push(entry.path)
    pathsBySource.set(entry.source, list)
  }
  const extracted: Record<string, string> = {}
  for (const [sourceId, skillPaths] of pathsBySource) {
    const repoDir = overrides.bySource[sourceId] ?? overrides.fallback
    if (repoDir === undefined) continue
    const source = manifest.sources[sourceId]
    if (!source) throw new GateError(`missing upstream source "${sourceId}".`)
    const extractDir = resolveContainedPath(tempWork, `extract-${sourceId}`, `source "${sourceId}"`)
    await extractPinnedGitTree({ repoDir, source, skillPaths, extractDir })
    extracted[sourceId] = extractDir
  }
  return extracted
}

interface ValidateSourceTreeInput {
  readonly manifest: SkillsManifest
  readonly localEntries: readonly LocalSkillEntry[]
  readonly upstreamEntries: readonly UpstreamSkillEntry[]
  readonly knownSkillNames: ReadonlySet<string>
  readonly rootDir: string
  readonly skillsDir: string
  readonly extractedUpstreams: Readonly<Record<string, string>>
}

function validateSourceTree(input: ValidateSourceTreeInput): number {
  const { manifest, localEntries, upstreamEntries, knownSkillNames, rootDir, skillsDir } = input
  verifyLocalDirectoryMatchesManifest(skillsDir, localEntries)
  for (const entry of localEntries) {
    const skillDir = resolveContainedPath(skillsDir, entry.name, `local skill "${entry.name}"`)
    validateLocalSkill(skillDir, entry, knownSkillNames)
  }
  validateClaudePluginManifests(rootDir, localEntries)

  let checked = 0
  for (const entry of upstreamEntries) {
    const extracted = input.extractedUpstreams[entry.source]
    if (extracted === undefined) continue
    const skillDir = resolveContainedPath(extracted, entry.path, `upstream skill "${entry.name}"`)
    const source = manifest.sources[entry.source]
    validateUpstreamSkillDir(
      skillDir,
      entry,
      source?.allowedFrontmatterExtensions ?? [],
      knownSkillNames,
    )
    checked += 1
  }
  return checked
}

interface ValidateInstalledTreeInput {
  readonly manifest: SkillsManifest
  readonly localEntries: readonly LocalSkillEntry[]
  readonly upstreamEntries: readonly UpstreamSkillEntry[]
  readonly knownSkillNames: ReadonlySet<string>
  readonly skillsDir: string
  readonly repoRoot: string
  readonly installedDir: string
  readonly extractedUpstreams: Readonly<Record<string, string>>
}

function validateInstalledTree(input: ValidateInstalledTreeInput): number {
  const {
    manifest,
    localEntries,
    upstreamEntries,
    knownSkillNames,
    skillsDir,
    repoRoot,
    installedDir,
  } = input
  const repoLicense = resolveOptionalLicense(repoRoot)
  for (const entry of localEntries) {
    const installed = resolveContainedPath(
      installedDir,
      entry.name,
      `installed skill "${entry.name}"`,
    )
    validateLocalSkill(installed, entry, knownSkillNames)
    const sourceDir = resolveContainedPath(skillsDir, entry.name, `local skill "${entry.name}"`)
    verifyInstalledSkillMatchesSource(
      sourceDir,
      installed,
      `installed local skill "${entry.name}"`,
      repoLicense,
    )
  }

  let checked = 0
  for (const entry of upstreamEntries) {
    const installed = resolveContainedPath(
      installedDir,
      entry.name,
      `installed skill "${entry.name}"`,
    )
    const source = manifest.sources[entry.source]
    validateUpstreamSkillDir(
      installed,
      entry,
      source?.allowedFrontmatterExtensions ?? [],
      knownSkillNames,
    )
    assertInstalledLicense(installed, entry.name)
    const extracted = input.extractedUpstreams[entry.source]
    if (extracted !== undefined && source !== undefined) {
      const pinnedSkillDir = resolveContainedPath(
        extracted,
        entry.path,
        `pinned skill "${entry.name}"`,
      )
      const pinnedLicense = assertRegularFileInRoot(extracted, source.licensePath, `pinned license`)
      verifyInstalledSkillMatchesSource(
        pinnedSkillDir,
        installed,
        `installed upstream skill "${entry.name}"`,
        pinnedLicense,
      )
    }
    checked += 1
  }
  return checked
}

function resolveOptionalLicense(repoRoot: string): string | undefined {
  const candidate = resolveContainedPath(repoRoot, 'LICENSE', 'repo LICENSE')
  if (!pathExistsOrSymlink(candidate)) return undefined
  const stat = lstatSync(candidate)
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new GateError(`${candidate} must be a regular file, not a symlink.`)
  }
  return candidate
}

function assertInstalledLicense(installedSkillDir: string, skillName: string): void {
  const licensePath = assertRegularFileInRoot(
    installedSkillDir,
    'LICENSE',
    `installed upstream skill "${skillName}" LICENSE`,
  )
  if (readFileSync(licensePath, 'utf8').trim() === '') {
    throw new GateError(`installed upstream skill "${skillName}" has an empty LICENSE file.`)
  }
}

function verifyLocalDirectoryMatchesManifest(
  skillsDir: string,
  localEntries: readonly LocalSkillEntry[],
): void {
  const expected = new Set(localEntries.map((entry) => entry.name))
  const entries = readdirSync(skillsDir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new GateError(`${skillsDir}: symlink "${entry.name}" is not allowed in skills/.`)
    }
  }
  const actualDirs = entries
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
  assertNoSymlinks(skillDir, `local skill "${entry.name}"`)
  validateSkillFrontmatter(skillDir, [])
  if (entry.adapted) validateAdaptedProvenance(skillDir, entry.name)
  verifyHelperScriptsExist(skillDir, entry.helperScripts, entry.name)
  verifyDiscoveredReferences(skillDir, entry, knownSkills)
}

function validateUpstreamSkillDir(
  skillDir: string,
  entry: UpstreamSkillEntry,
  allowedExtensions: readonly string[],
  knownSkills: ReadonlySet<string>,
): void {
  assertNoSymlinks(skillDir, `upstream skill "${entry.name}"`)
  validateSkillFrontmatter(skillDir, allowedExtensions)
  verifyHelperScriptsExist(skillDir, entry.helperScripts, entry.name)
  verifyDiscoveredReferences(skillDir, entry, knownSkills)
}

function validateAdaptedProvenance(skillDir: string, name: string): void {
  const provenancePath = assertRegularFileInRoot(
    skillDir,
    'PROVENANCE.md',
    `adapted skill "${name}" provenance`,
  )
  assertRegularFileInRoot(skillDir, 'LICENSE', `adapted skill "${name}" LICENSE`)
  const provenance = readFileSync(provenancePath, 'utf8')
  if (!SHA40_IN_TEXT.test(provenance)) {
    throw new GateError(
      `adapted skill "${name}": ${provenancePath} must record the upstream 40-hex base commit SHA.`,
    )
  }
}

function verifyDiscoveredReferences(
  skillDir: string,
  entry: SkillEntry,
  knownSkills: ReadonlySet<string>,
): void {
  const refs = scanSkillReferences(skillDir, entry.name)
  verifySiblingRefs(refs.siblingSkills, entry, knownSkills)
  verifyNamedAgentRefs(refs.namedAgents, entry)
  verifyScriptRefs(refs.helperScripts, skillDir, entry)
}

function verifySiblingRefs(
  discovered: readonly string[],
  entry: SkillEntry,
  knownSkills: ReadonlySet<string>,
): void {
  const declaredSiblings = new Set(entry.siblingSkills)
  const external = new Set(entry.externalSkills)
  for (const sibling of discovered) {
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
}

function verifyNamedAgentRefs(discovered: readonly string[], entry: SkillEntry): void {
  const declaredAgents = new Set(entry.namedAgents)
  for (const agent of discovered) {
    if (!declaredAgents.has(agent)) {
      throw new GateError(
        `skill "${entry.name}" references named agent "${agent}" without declaring it in sources.json namedAgents.`,
      )
    }
  }
}

function verifyScriptRefs(
  discovered: readonly string[],
  skillDir: string,
  entry: SkillEntry,
): void {
  const declaredScripts = new Set(entry.helperScripts)
  for (const script of discovered) {
    assertRegularFileInRoot(skillDir, script, `skill "${entry.name}" referenced helper script`)
    if (!declaredScripts.has(script)) {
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
    validateMarketplaceJson(marketplacePath, rootDir, localEntries)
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

function validateMarketplaceJson(
  path: string,
  rootDir: string,
  localEntries: readonly LocalSkillEntry[],
): void {
  const marketplace = readRecord(path)
  requireString(marketplace.name, `${path}: "name"`)
  const plugins = marketplace.plugins
  if (!Array.isArray(plugins) || plugins.length === 0) {
    throw new GateError(`${path}: "plugins" must be a non-empty array.`)
  }
  for (const plugin of plugins) {
    validateMarketplacePluginEntry(plugin, path, rootDir, localEntries)
  }
}

function validateMarketplacePluginEntry(
  plugin: unknown,
  path: string,
  rootDir: string,
  localEntries: readonly LocalSkillEntry[],
): void {
  if (!isRecord(plugin)) throw new GateError(`${path}: each plugin entry must be an object.`)
  const pluginName = requireString(plugin.name, `${path}: plugin "name"`)
  const source = requireString(plugin.source, `${path}: plugin "${pluginName}" "source"`)
  const pluginRoot = resolvePluginSourceRoot(rootDir, source, `${path}: plugin "${pluginName}"`)
  if (!existsSync(join(pluginRoot, 'skills'))) {
    throw new GateError(
      `${path}: plugin "${pluginName}" source "${source}" does not contain a skills/ directory.`,
    )
  }
  if (plugin.skills !== undefined) {
    validateExplicitMarketplaceSkills(plugin.skills, pluginName, path, localEntries)
  }
}

function resolvePluginSourceRoot(rootDir: string, source: string, label: string): string {
  if (source === '.' || source === './') return resolve(rootDir)
  const trimmed = source.startsWith('./') ? source.slice(2) : source
  return resolveContainedPath(rootDir, trimmed, `${label} source`)
}

function validateExplicitMarketplaceSkills(
  skillPaths: unknown,
  pluginName: string,
  path: string,
  localEntries: readonly LocalSkillEntry[],
): void {
  if (!Array.isArray(skillPaths) || !skillPaths.every((item) => typeof item === 'string')) {
    throw new GateError(`${path}: plugin "${pluginName}" "skills" must be an array of strings.`)
  }
  const listed = new Set(skillPaths)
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
    manifestPath: string | undefined
    skillsDir: string | undefined
    force: boolean
    upstream: { bySource: Record<string, string>; fallback: string | undefined }
  } = {
    destDir: undefined,
    manifestPath: undefined,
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
    const flag = consumeValueFlag(
      arg,
      args[index + 1],
      '--dest',
      '--manifest',
      '--skills-dir',
      '--upstream-dir',
    )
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
  if (state.manifestPath !== undefined && state.skillsDir !== undefined) {
    throw new GateError('pass at most one of --manifest or --skills-dir.')
  }
  return {
    destDir: state.destDir,
    manifestPath: state.manifestPath,
    skillsDir: state.skillsDir,
    upstream: state.upstream,
    force: state.force,
  }
}

function applyInstallFlag(
  state: {
    destDir: string | undefined
    manifestPath: string | undefined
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
  if (name === '--manifest') {
    state.manifestPath = resolve(cwd, value)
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
  if (!isValidSourceId(sourceId)) {
    throw new GateError(
      `invalid --upstream-dir source id "${sourceId}": must match ^[a-z0-9][a-z0-9-]*$.`,
    )
  }
  target.bySource[sourceId] = resolve(cwd, dir)
}
