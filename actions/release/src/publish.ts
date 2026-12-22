import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import semver from 'semver'
import { validateArtifactDirectory } from './artifact.ts'
import {
  DEFAULT_WORKFLOW_PATH,
  DEFAULT_WORKFLOW_REF,
  MIN_NPM_VERSION,
  NPM_REGISTRY_ORIGIN,
} from './constants.ts'
import { isRecord, parseStrictJsonArray } from './json.ts'
import { preflightPackage, type PreflightResult, type RegistryClientConfig } from './registry.ts'
import type {
  ExpectedPackage,
  ProvenanceExpectation,
  PublishedPackage,
  VerifiedArtifactPackage,
} from './types.ts'
import {
  assertExactKeys,
  assertValidCommitSha,
  assertValidPackageName,
  assertValidRepository,
  assertValidSha256Hex,
  assertValidStableVersion,
  assertValidWorkflowInput,
  normalizePackageDirectory,
  requireBoolean,
  requireString,
} from './validate.ts'

const EXPECTED_PACKAGE_KEYS = new Set(['name', 'version', 'directory', 'requireGitHead'])
const DIR_MODE = 0o700
const SECRET_FILE_MODE = 0o600
const AMBIENT_NPM_CONFIG_KEY = /^npm_config_/i
const STRIPPED_ENV_KEYS: ReadonlySet<string> = new Set(['NODE_AUTH_TOKEN', 'NPM_TOKEN'])
const HTTP_ERROR_CODE = /^E([45]\d{2})$/
const NPM_ERROR_CODES: ReadonlySet<string> = new Set([
  'EACCES',
  'EAI_AGAIN',
  'EAUTHIP',
  'ECONNREFUSED',
  'ECONNRESET',
  'EINTEGRITY',
  'ENEEDAUTH',
  'ENOTFOUND',
  'EOTP',
  'EPRIVATE',
  'EPUBLISHCONFLICT',
  'ETIMEDOUT',
  'EUSAGE',
  'FETCH_ERROR',
  // Provenance signing, from npm's bundled @sigstore/sign.
  'CA_CREATE_SIGNING_CERTIFICATE_ERROR',
  'IDENTITY_TOKEN_PARSE_ERROR',
  'IDENTITY_TOKEN_READ_ERROR',
  'TLOG_CREATE_ENTRY_ERROR',
  'TLOG_FETCH_ENTRY_ERROR',
  'TSA_CREATE_TIMESTAMP_ERROR',
])

export interface PublishInput {
  readonly artifactDir: string
  readonly expectedManifestSha256: string
  readonly expectedPackagesJson: string
  readonly expectedCommit: string
  readonly expectedRepository: string
  readonly npmToken?: string
  readonly workflowPath?: string
  readonly workflowRef?: string
}

export interface CommandExecution {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
}

interface CommandResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export type CommandRunner = (execution: CommandExecution) => CommandResult

export interface PublishDependencies {
  readonly registry?: RegistryClientConfig
  readonly runCommand?: CommandRunner
  readonly baseEnv?: Readonly<Record<string, string | undefined>>
  readonly npmBin?: string
  readonly log?: (message: string) => void
}

interface ParsedPublishInput {
  readonly artifactDir: string
  readonly expectedManifestSha256: string
  readonly expectedPackages: readonly ExpectedPackage[]
  readonly expectedCommit: string
  readonly expectedRepository: string
  readonly npmToken: string
  readonly workflowPath: string
  readonly workflowRef: string
}

interface IsolatedWorkspace {
  readonly workRoot: string
  readonly emptyCwd: string
  readonly npmCacheDir: string
  readonly userConfigPath: string
  readonly globalConfigPath: string
}

export async function runPublish(
  input: PublishInput,
  deps: PublishDependencies = {},
): Promise<readonly PublishedPackage[]> {
  const parsed = parsePublishInput(input)
  const runCommand = deps.runCommand ?? defaultCommandRunner
  const npmBin = deps.npmBin ?? 'npm'
  const baseEnv = deps.baseEnv ?? process.env
  const registryOrigin = new URL(deps.registry?.registryOrigin ?? NPM_REGISTRY_ORIGIN).origin
  const registryUrl = `${registryOrigin}/`
  const log = deps.log ?? (() => {})

  let workRoot: string | undefined
  try {
    workRoot = mkdtempSync(join(tmpdir(), 'release-publish-'))
    const workspace = initializeIsolatedWorkspace(workRoot)
    const npmEnv = buildIsolatedNpmEnv(baseEnv, workspace, registryUrl)
    verifyNpmVersion(npmBin, runCommand, npmEnv, workspace.emptyCwd)
    const verified = await validateArtifactDirectory(parsed.artifactDir, {
      expectedManifestSha256: parsed.expectedManifestSha256,
      expectedPackages: parsed.expectedPackages,
      expectedCommit: parsed.expectedCommit,
      expectedRepository: parsed.expectedRepository,
    })
    const expectation: ProvenanceExpectation = {
      repository: parsed.expectedRepository,
      commit: parsed.expectedCommit,
      workflowPath: parsed.workflowPath,
      workflowRef: parsed.workflowRef,
    }
    const preflights = await Promise.all(
      verified.map((pkg) => preflightPackage(pkg, expectation, deps.registry)),
    )
    const hasMissing = preflights.some((entry) => entry.kind === 'missing')
    if (hasMissing && parsed.npmToken.length > 0) {
      writeScopedTokenConfig(workspace.userConfigPath, registryOrigin, parsed.npmToken)
    }
    return submitPackages(verified, preflights, {
      npmBin,
      registryUrl,
      cwd: workspace.emptyCwd,
      env: npmEnv,
      runCommand,
      log,
    })
  } finally {
    if (workRoot !== undefined) {
      rmSync(workRoot, { recursive: true, force: true })
    }
  }
}

function parsePublishInput(input: PublishInput): ParsedPublishInput {
  const artifactDir = requireString(input.artifactDir, 'artifact-dir')
  const expectedManifestSha256 = assertValidSha256Hex(
    input.expectedManifestSha256,
    'expected-manifest-sha256',
  )
  const expectedPackages = parseExpectedPackages(input.expectedPackagesJson)
  const expectedCommit = assertValidCommitSha(input.expectedCommit, 'expected-commit')
  const expectedRepository = assertValidRepository(input.expectedRepository, 'expected-repository')
  const npmToken = validateNpmToken(input.npmToken ?? '')
  const workflowPath = assertValidWorkflowInput(
    input.workflowPath && input.workflowPath.length > 0
      ? input.workflowPath
      : DEFAULT_WORKFLOW_PATH,
    'workflow-path',
  )
  const workflowRef = assertValidWorkflowInput(
    input.workflowRef && input.workflowRef.length > 0 ? input.workflowRef : DEFAULT_WORKFLOW_REF,
    'workflow-ref',
  )
  return {
    artifactDir,
    expectedManifestSha256,
    expectedPackages,
    expectedCommit,
    expectedRepository,
    npmToken,
    workflowPath,
    workflowRef,
  }
}

function parseExpectedPackages(rawJson: string): readonly ExpectedPackage[] {
  const rawList = parseStrictJsonArray(rawJson, 'expected-packages')
  if (rawList.length === 0) {
    throw new Error('expected-packages must be a non-empty JSON array.')
  }
  const seenNames = new Set<string>()
  const packages: ExpectedPackage[] = []
  for (const [index, entry] of rawList.entries()) {
    const pkg = parseExpectedPackage(entry, `expected-packages[${index}]`)
    if (seenNames.has(pkg.name)) {
      throw new Error(`expected-packages lists duplicate package "${pkg.name}".`)
    }
    seenNames.add(pkg.name)
    packages.push(pkg)
  }
  return packages
}

function parseExpectedPackage(entry: unknown, label: string): ExpectedPackage {
  if (!isRecord(entry)) {
    throw new Error(`${label} must be an object.`)
  }
  assertExactKeys(entry, EXPECTED_PACKAGE_KEYS, label)
  return {
    name: assertValidPackageName(entry.name, `${label}.name`),
    version: assertValidStableVersion(entry.version, `${label}.version`),
    directory: normalizePackageDirectory(entry.directory, `${label}.directory`),
    requireGitHead: requireBoolean(entry.requireGitHead, `${label}.requireGitHead`),
  }
}

function validateNpmToken(token: string): string {
  if (token.includes('\r') || token.includes('\n')) {
    throw new Error('npm-token must not contain newline characters.')
  }
  return token
}

export function verifyNpmVersion(
  npmBin: string,
  runCommand: CommandRunner,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string = tmpdir(),
): string {
  const result = runCommand({
    command: npmBin,
    args: ['--version'],
    cwd,
    env,
  })
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to inspect npm version (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
    )
  }
  const version = result.stdout.trim()
  if (semver.valid(version) === null) {
    throw new Error(`Unrecognized npm version "${version}".`)
  }
  if (!semver.gte(version, MIN_NPM_VERSION)) {
    throw new Error(`npm ${version} is below the required minimum ${MIN_NPM_VERSION}.`)
  }
  return version
}

function initializeIsolatedWorkspace(workRoot: string): IsolatedWorkspace {
  const emptyCwd = join(workRoot, 'cwd')
  const npmCacheDir = join(workRoot, 'npm-cache')
  const userConfigPath = join(workRoot, 'user-npmrc')
  const globalConfigPath = join(workRoot, 'global-npmrc')
  mkdirSync(emptyCwd, { mode: DIR_MODE })
  mkdirSync(npmCacheDir, { mode: DIR_MODE })
  writeFileSync(userConfigPath, '', { mode: SECRET_FILE_MODE })
  writeFileSync(globalConfigPath, '', { mode: SECRET_FILE_MODE })
  return { workRoot, emptyCwd, npmCacheDir, userConfigPath, globalConfigPath }
}

function writeScopedTokenConfig(
  userConfigPath: string,
  registryOrigin: string,
  npmToken: string,
): void {
  const registryHost = new URL(registryOrigin).host
  writeFileSync(userConfigPath, `//${registryHost}/:_authToken=${npmToken}\n`, {
    mode: SECRET_FILE_MODE,
  })
}

function buildIsolatedNpmEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  workspace: IsolatedWorkspace,
  registryUrl: string,
): Record<string, string | undefined> {
  const cleanEnv: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (AMBIENT_NPM_CONFIG_KEY.test(key) || STRIPPED_ENV_KEYS.has(key)) continue
    cleanEnv[key] = value
  }
  cleanEnv.NPM_CONFIG_USERCONFIG = workspace.userConfigPath
  cleanEnv.NPM_CONFIG_GLOBALCONFIG = workspace.globalConfigPath
  cleanEnv.NPM_CONFIG_CACHE = workspace.npmCacheDir
  cleanEnv.NPM_CONFIG_REGISTRY = registryUrl
  cleanEnv.NPM_CONFIG_IGNORE_SCRIPTS = 'true'
  return cleanEnv
}

interface SubmitContext {
  readonly npmBin: string
  readonly registryUrl: string
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly runCommand: CommandRunner
  readonly log: (message: string) => void
}

function submitPackages(
  packages: readonly VerifiedArtifactPackage[],
  preflights: readonly PreflightResult[],
  ctx: SubmitContext,
): readonly PublishedPackage[] {
  const results: PublishedPackage[] = []
  for (const [index, pkg] of packages.entries()) {
    const preflight = preflights[index]
    if (preflight === undefined) {
      throw new Error(`Missing preflight result for "${pkg.name}@${pkg.version}".`)
    }
    results.push(submitSinglePackage(pkg, preflight, ctx))
  }
  return results
}

// The tarball listing can fill an Actions annotation before npm prints its error.
// Forward only known codes and HTTP statuses, never registry messages or file names.
function npmFailureSummary(result: CommandResult): string {
  const output = result.stderr + '\n' + result.stdout
  const code = knownNpmErrorCode(output)
  const status =
    HTTP_ERROR_CODE.exec(code ?? '')?.[1] ?? /^npm error ([45]\d{2})(?: |$)/m.exec(output)?.[1]
  if (code && status) return `${code}, HTTP ${status}`
  if (status) return `HTTP ${status}`
  if (code) return code
  // npm prints no code when it refuses these versions itself.
  if (/^npm error Cannot implicitly apply the "latest" tag /m.test(output)) {
    return 'the version is lower than the published latest version'
  }
  if (/^npm error You cannot publish over the previously published versions/m.test(output)) {
    return 'the version is already published'
  }
  return 'no recognized npm error code or HTTP status'
}

function knownNpmErrorCode(output: string): string | undefined {
  const code = /^npm error code (\w+)$/m.exec(output)?.[1]
  if (code === undefined) return undefined
  return HTTP_ERROR_CODE.test(code) || NPM_ERROR_CODES.has(code) ? code : undefined
}

function submitSinglePackage(
  pkg: VerifiedArtifactPackage,
  preflight: PreflightResult,
  ctx: SubmitContext,
): PublishedPackage {
  if (preflight.kind === 'verified') {
    ctx.log(`Skipping ${pkg.name}@${pkg.version}: already published and verified on registry.`)
    return {
      name: pkg.name,
      version: pkg.version,
      tarball: pkg.tarball,
      sha256: pkg.sha256,
      sha512: pkg.sha512,
      integrity: preflight.integrity,
      skipped: true,
      requireGitHead: pkg.requireGitHead,
    }
  }
  ctx.log(`Publishing ${pkg.name}@${pkg.version} from ${pkg.tarball}.`)
  const result = ctx.runCommand({
    command: ctx.npmBin,
    args: [
      'publish',
      pkg.tarballPath,
      '--registry',
      ctx.registryUrl,
      '--provenance',
      '--access',
      'public',
      '--ignore-scripts',
    ],
    cwd: ctx.cwd,
    env: ctx.env,
  })
  if (result.exitCode !== 0) {
    throw new Error(
      `npm publish failed for ${pkg.name}@${pkg.version} (exit ${result.exitCode}): ${npmFailureSummary(result)}`,
    )
  }
  return {
    name: pkg.name,
    version: pkg.version,
    tarball: pkg.tarball,
    sha256: pkg.sha256,
    sha512: pkg.sha512,
    integrity: pkg.integrity,
    skipped: false,
    requireGitHead: pkg.requireGitHead,
  }
}

function defaultCommandRunner(execution: CommandExecution): CommandResult {
  const result = spawnSync(execution.command, execution.args.slice(), {
    cwd: execution.cwd,
    env: execution.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error) {
    throw new Error(`Failed to execute "${execution.command}": ${result.error.message}`, {
      cause: result.error,
    })
  }
  return {
    exitCode: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}
