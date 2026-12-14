import { DEFAULT_WORKFLOW_PATH, DEFAULT_WORKFLOW_REF } from './constants.ts'
import { createGitHubClient, type GitHubClient, type GitHubReleaseItem } from './github.ts'
import { isRecord, parseStrictJsonArray } from './json.ts'
import { verifyPublishedPackageOnRegistry, type RegistryClientConfig } from './registry.ts'
import type {
  ProvenanceExpectation,
  PublishedPackage,
  ReleaseRecord,
  TagPlanItem,
} from './types.ts'
import {
  assertExactKeys,
  assertValidCommitSha,
  assertValidPackageName,
  assertValidRepository,
  assertValidSha256Hex,
  assertValidSha512Hex,
  assertValidStableVersion,
  assertValidTagName,
  assertValidTarballFilename,
  assertValidWorkflowInput,
  integrityToSha512Hex,
  requireBoolean,
  requireString,
  sha512HexToIntegrity,
} from './validate.ts'

const PUBLISHED_PACKAGE_KEYS = new Set([
  'name',
  'version',
  'tarball',
  'sha256',
  'sha512',
  'integrity',
  'skipped',
  'requireGitHead',
])

const TAG_PLAN_KEYS = new Set([
  'name',
  'version',
  'primaryTag',
  'extraTags',
  'deferRelease',
  'requireGitHead',
])

export interface TagInput {
  readonly publishedPackagesJson: string
  readonly tagPlanJson: string
  readonly expectedCommit: string
  readonly expectedRepository: string
  readonly workflowPath?: string
  readonly workflowRef?: string
  readonly githubToken: string
}

export interface TagDependencies {
  readonly registry?: RegistryClientConfig
  readonly githubClient?: GitHubClient
  readonly githubApiBaseUrl?: string
  readonly log?: (message: string) => void
}

interface ParsedTagInput {
  readonly publishedPackages: readonly PublishedPackage[]
  readonly tagPlan: readonly TagPlanItem[]
  readonly expectedCommit: string
  readonly expectedRepository: string
  readonly owner: string
  readonly repo: string
  readonly workflowPath: string
  readonly workflowRef: string
  readonly githubToken: string
}

export async function runTag(
  input: TagInput,
  deps: TagDependencies = {},
): Promise<Readonly<Record<string, ReleaseRecord>>> {
  const parsed = parseTagInput(input)
  const log = deps.log ?? (() => {})
  const expectation: ProvenanceExpectation = {
    repository: parsed.expectedRepository,
    commit: parsed.expectedCommit,
    workflowPath: parsed.workflowPath,
    workflowRef: parsed.workflowRef,
  }
  // Verify the entire package set on npm before any GitHub write.
  await Promise.all(
    parsed.publishedPackages.map((pkg) =>
      verifyPublishedPackageOnRegistry(pkg, expectation, deps.registry),
    ),
  )
  const github =
    deps.githubClient ??
    createGitHubClient({
      token: parsed.githubToken,
      apiBaseUrl: deps.githubApiBaseUrl,
      fetchImpl: deps.registry?.fetchImpl,
      requestTimeoutMs: deps.registry?.retryPolicy?.requestTimeoutMs,
    })
  const allTags = collectPlannedTags(parsed.tagPlan)
  const missingTags = await findMissingTagsOrFailOnConflict(
    github,
    parsed.owner,
    parsed.repo,
    allTags,
    parsed.expectedCommit,
  )
  for (const tag of missingTags) {
    log(`Creating tag ${tag} at ${parsed.expectedCommit}.`)
    await github.createTagRef(parsed.owner, parsed.repo, tag, parsed.expectedCommit)
  }
  await verifyAllTagRefs(github, parsed.owner, parsed.repo, allTags, parsed.expectedCommit)
  const releases = await ensurePrimaryReleases(github, parsed, log)
  await verifyAllTagRefs(github, parsed.owner, parsed.repo, allTags, parsed.expectedCommit)
  return releases
}

function parseTagInput(input: TagInput): ParsedTagInput {
  const publishedPackages = parsePublishedPackages(input.publishedPackagesJson)
  const tagPlan = parseTagPlan(input.tagPlanJson)
  assertPlanMatchesPublished(publishedPackages, tagPlan)
  const expectedCommit = assertValidCommitSha(input.expectedCommit, 'expected-commit')
  const expectedRepository = assertValidRepository(input.expectedRepository, 'expected-repository')
  const [owner, repo] = splitRepository(expectedRepository)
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
  const githubToken = requireString(input.githubToken, 'github-token')
  return {
    publishedPackages,
    tagPlan,
    expectedCommit,
    expectedRepository,
    owner,
    repo,
    workflowPath,
    workflowRef,
    githubToken,
  }
}

function splitRepository(repository: string): readonly [string, string] {
  const [owner, repo] = repository.split('/')
  if (!owner || !repo) {
    throw new Error(`Invalid repository "${repository}".`)
  }
  return [owner, repo]
}

function parsePublishedPackages(rawJson: string): readonly PublishedPackage[] {
  const list = parseStrictJsonArray(rawJson, 'published-packages')
  if (list.length === 0) {
    throw new Error('published-packages must be a non-empty JSON array.')
  }
  const seenNames = new Set<string>()
  const packages: PublishedPackage[] = []
  for (const [index, entry] of list.entries()) {
    const pkg = parsePublishedPackage(entry, `published-packages[${index}]`)
    if (seenNames.has(pkg.name)) {
      throw new Error(`published-packages lists duplicate package "${pkg.name}".`)
    }
    seenNames.add(pkg.name)
    packages.push(pkg)
  }
  return packages
}

function parsePublishedPackage(entry: unknown, label: string): PublishedPackage {
  if (!isRecord(entry)) {
    throw new Error(`${label} must be an object.`)
  }
  assertExactKeys(entry, PUBLISHED_PACKAGE_KEYS, label)
  const sha512 = assertValidSha512Hex(entry.sha512, `${label}.sha512`)
  const integrity = requireString(entry.integrity, `${label}.integrity`)
  const decodedSha512 = integrityToSha512Hex(integrity, `${label}.integrity`)
  if (decodedSha512 !== sha512 || integrity !== sha512HexToIntegrity(sha512)) {
    throw new Error(`${label}.integrity does not match ${label}.sha512.`)
  }
  return {
    name: assertValidPackageName(entry.name, `${label}.name`),
    version: assertValidStableVersion(entry.version, `${label}.version`),
    tarball: assertValidTarballFilename(entry.tarball, `${label}.tarball`),
    sha256: assertValidSha256Hex(entry.sha256, `${label}.sha256`),
    sha512,
    integrity,
    skipped: requireBoolean(entry.skipped, `${label}.skipped`),
    requireGitHead: requireBoolean(entry.requireGitHead, `${label}.requireGitHead`),
  }
}

function parseTagPlan(rawJson: string): readonly TagPlanItem[] {
  const list = parseStrictJsonArray(rawJson, 'tag-plan')
  if (list.length === 0) {
    throw new Error('tag-plan must be a non-empty JSON array.')
  }
  const seenNames = new Set<string>()
  const seenTags = new Set<string>()
  const items: TagPlanItem[] = []
  for (const [index, entry] of list.entries()) {
    const item = parseTagPlanItem(entry, `tag-plan[${index}]`)
    assertUniqueTagPlanItem(item, seenNames, seenTags)
    items.push(item)
  }
  return items
}

function parseTagPlanItem(entry: unknown, label: string): TagPlanItem {
  if (!isRecord(entry)) {
    throw new Error(`${label} must be an object.`)
  }
  assertExactKeys(entry, TAG_PLAN_KEYS, label)
  if (!Array.isArray(entry.extraTags)) {
    throw new Error(`${label}.extraTags must be an array.`)
  }
  const extraTags = entry.extraTags.map((tag, index) =>
    assertValidTagName(tag, `${label}.extraTags[${index}]`),
  )
  return {
    name: assertValidPackageName(entry.name, `${label}.name`),
    version: assertValidStableVersion(entry.version, `${label}.version`),
    primaryTag: assertValidTagName(entry.primaryTag, `${label}.primaryTag`),
    extraTags,
    deferRelease: requireBoolean(entry.deferRelease, `${label}.deferRelease`),
    requireGitHead: requireBoolean(entry.requireGitHead, `${label}.requireGitHead`),
  }
}

function assertUniqueTagPlanItem(
  item: TagPlanItem,
  seenNames: Set<string>,
  seenTags: Set<string>,
): void {
  if (seenNames.has(item.name)) {
    throw new Error(`tag-plan lists duplicate package "${item.name}".`)
  }
  seenNames.add(item.name)
  const itemTags = [item.primaryTag].concat(item.extraTags)
  for (const tag of itemTags) {
    if (seenTags.has(tag)) {
      throw new Error(`tag-plan contains duplicate tag "${tag}".`)
    }
    seenTags.add(tag)
  }
}

function assertPlanMatchesPublished(
  publishedPackages: readonly PublishedPackage[],
  tagPlan: readonly TagPlanItem[],
): void {
  if (publishedPackages.length !== tagPlan.length) {
    throw new Error(
      `published-packages (${publishedPackages.length}) and tag-plan (${tagPlan.length}) counts differ.`,
    )
  }
  const publishedByName = new Map(publishedPackages.map((pkg) => [pkg.name, pkg]))
  for (const planItem of tagPlan) {
    assertPlanItemMatchesPublished(planItem, publishedByName.get(planItem.name))
  }
}

function assertPlanItemMatchesPublished(
  planItem: TagPlanItem,
  published: PublishedPackage | undefined,
): void {
  if (published === undefined) {
    throw new Error(`tag-plan package "${planItem.name}" is missing from published-packages.`)
  }
  if (published.version !== planItem.version) {
    throw new Error(
      `Version mismatch for "${planItem.name}": published "${published.version}", tag-plan "${planItem.version}".`,
    )
  }
  if (published.requireGitHead !== planItem.requireGitHead) {
    throw new Error(
      `requireGitHead mismatch for "${planItem.name}": published ${String(published.requireGitHead)}, tag-plan ${String(planItem.requireGitHead)}.`,
    )
  }
}

function collectPlannedTags(tagPlan: readonly TagPlanItem[]): readonly string[] {
  const tags: string[] = []
  for (const item of tagPlan) {
    tags.push(item.primaryTag)
    for (const extra of item.extraTags) {
      tags.push(extra)
    }
  }
  return tags
}

async function findMissingTagsOrFailOnConflict(
  github: GitHubClient,
  owner: string,
  repo: string,
  tags: readonly string[],
  expectedCommit: string,
): Promise<readonly string[]> {
  const missing: string[] = []
  for (const tag of tags) {
    const existingCommit = await github.readTagCommit(owner, repo, tag)
    if (existingCommit === undefined) {
      missing.push(tag)
      continue
    }
    if (existingCommit !== expectedCommit) {
      throw new Error(
        `Tag "${tag}" already points to ${existingCommit}, expected ${expectedCommit}.`,
      )
    }
  }
  return missing
}

async function verifyAllTagRefs(
  github: GitHubClient,
  owner: string,
  repo: string,
  tags: readonly string[],
  expectedCommit: string,
): Promise<void> {
  for (const tag of tags) {
    const commit = await github.readTagCommit(owner, repo, tag)
    if (commit !== expectedCommit) {
      throw new Error(
        `Tag "${tag}" verification failed: expected ${expectedCommit}, found ${String(commit)}.`,
      )
    }
  }
}

async function ensurePrimaryReleases(
  github: GitHubClient,
  parsed: ParsedTagInput,
  log: (message: string) => void,
): Promise<Record<string, ReleaseRecord>> {
  const existingReleases = await github.listReleases(parsed.owner, parsed.repo)
  const releasesByTag = indexReleasesByTag(existingReleases)
  const output: Record<string, ReleaseRecord> = {}
  for (const item of parsed.tagPlan) {
    const release = await resolveOrCreateRelease(
      github,
      parsed.owner,
      parsed.repo,
      item,
      parsed.expectedCommit,
      releasesByTag.get(item.primaryTag) ?? [],
      log,
    )
    output[item.name] = {
      tag: item.primaryTag,
      releaseId: release.id,
      commit: parsed.expectedCommit,
      draft: release.draft,
      extraTags: item.extraTags,
    }
  }
  return output
}

function indexReleasesByTag(
  releases: readonly GitHubReleaseItem[],
): Map<string, GitHubReleaseItem[]> {
  const index = new Map<string, GitHubReleaseItem[]>()
  for (const release of releases) {
    if (release.tagName === '') continue
    const list = index.get(release.tagName)
    if (list) {
      list.push(release)
      continue
    }
    index.set(release.tagName, [release])
  }
  return index
}

async function resolveOrCreateRelease(
  github: GitHubClient,
  owner: string,
  repo: string,
  item: TagPlanItem,
  expectedCommit: string,
  matches: readonly GitHubReleaseItem[],
  log: (message: string) => void,
): Promise<GitHubReleaseItem> {
  if (matches.length > 1) {
    throw new Error(
      `Found ${matches.length} GitHub releases for tag "${item.primaryTag}"; expected at most one.`,
    )
  }
  const existing = matches[0]
  if (existing !== undefined) {
    if (!item.deferRelease && existing.draft) {
      throw new Error(
        `Tag "${item.primaryTag}" has an unexpected draft release (id ${existing.id}) when deferRelease is false.`,
      )
    }
    log(
      `Reusing GitHub release ${existing.id} for ${item.primaryTag} (draft=${String(existing.draft)}).`,
    )
    return existing
  }
  log(`Creating GitHub release for ${item.primaryTag} (draft=${String(item.deferRelease)}).`)
  return github.createRelease(owner, repo, {
    tag: item.primaryTag,
    commit: expectedCommit,
    draft: item.deferRelease,
  })
}
