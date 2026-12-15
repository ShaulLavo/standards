import {
  DEFAULT_GITHUB_API_URL,
  DEFAULT_RETRY_POLICY,
  GIT_OBJECT_TYPE,
  HTTP_STATUS,
  LIMITS,
} from './constants.ts'
import { isRecord, parseStrictJson } from './json.ts'
import {
  assertValidCommitSha,
  requireBoolean,
  requirePositiveSafeInt,
  requireString,
} from './validate.ts'

const NEXT_LINK = /<([^>]+)>;\s*rel="next"/

export interface GitHubReleaseItem {
  readonly id: number
  readonly tagName: string
  readonly draft: boolean
}

export interface GitHubClientConfig {
  readonly token: string
  readonly apiBaseUrl?: string
  readonly requestTimeoutMs?: number
  readonly fetchImpl?: typeof fetch
}

export interface GitHubClient {
  readTagCommit(owner: string, repo: string, tag: string): Promise<string | undefined>
  createTagRef(owner: string, repo: string, tag: string, commit: string): Promise<void>
  listReleases(owner: string, repo: string): Promise<readonly GitHubReleaseItem[]>
  createRelease(
    owner: string,
    repo: string,
    params: { readonly tag: string; readonly commit: string; readonly draft: boolean },
  ): Promise<GitHubReleaseItem>
}

interface RequestConfig {
  readonly apiOrigin: string
  readonly apiBaseUrl: string
  readonly token: string
  readonly requestTimeoutMs: number
  readonly fetchImpl: typeof fetch
}

export function createGitHubClient(config: GitHubClientConfig): GitHubClient {
  const apiBaseUrl = (config.apiBaseUrl ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, '')
  const req: RequestConfig = {
    apiOrigin: new URL(apiBaseUrl).origin,
    apiBaseUrl,
    token: config.token,
    requestTimeoutMs: config.requestTimeoutMs ?? DEFAULT_RETRY_POLICY.requestTimeoutMs,
    fetchImpl: config.fetchImpl ?? fetch,
  }
  return {
    readTagCommit: (owner, repo, tag) => readTagCommit(req, owner, repo, tag),
    createTagRef: (owner, repo, tag, commit) => createTagRef(req, owner, repo, tag, commit),
    listReleases: (owner, repo) => listReleases(req, owner, repo),
    createRelease: (owner, repo, params) => createRelease(req, owner, repo, params),
  }
}

async function readTagCommit(
  req: RequestConfig,
  owner: string,
  repo: string,
  tag: string,
): Promise<string | undefined> {
  const encodedTag = encodeTagPath(tag)
  const url = `${req.apiBaseUrl}/repos/${owner}/${repo}/git/ref/tags/${encodedTag}`
  const response = await githubFetch(req, url, { method: 'GET' })
  if (response.status === HTTP_STATUS.notFound) return undefined
  if (response.status !== HTTP_STATUS.ok) {
    throw new Error(`Failed to read tag "${tag}": GitHub API returned HTTP ${response.status}.`)
  }
  const refObject = extractExactTagRef(await response.text(), tag)
  if (refObject === undefined) return undefined
  return peelToCommit(req, owner, repo, tag, refObject.type, refObject.sha)
}

function extractExactTagRef(
  bodyText: string,
  tag: string,
): { readonly type: string; readonly sha: string } | undefined {
  const expectedRef = `refs/tags/${tag}`
  const parsed = parseStrictJson(bodyText, `GitHub git ref "${tag}"`)
  // GitHub returns an array of prefix matches when an exact ref does not exist.
  if (Array.isArray(parsed)) {
    const exact = parsed.find((item) => isRecord(item) && item.ref === expectedRef)
    return exact === undefined ? undefined : parseRefObject(exact, expectedRef)
  }
  if (!isRecord(parsed) || parsed.ref !== expectedRef) {
    throw new Error(`GitHub git ref response for "${tag}" did not match "${expectedRef}".`)
  }
  return parseRefObject(parsed, expectedRef)
}

function parseRefObject(
  entry: Record<string, unknown>,
  label: string,
): { readonly type: string; readonly sha: string } {
  const obj = entry.object
  if (!isRecord(obj)) {
    throw new Error(`GitHub ref "${label}" is missing object metadata.`)
  }
  return {
    type: requireString(obj.type, `${label}.object.type`),
    sha: assertValidCommitSha(obj.sha, `${label}.object.sha`),
  }
}

async function peelToCommit(
  req: RequestConfig,
  owner: string,
  repo: string,
  tag: string,
  initialType: string,
  initialSha: string,
): Promise<string> {
  let currentType = initialType
  let currentSha = initialSha
  for (let depth = 0; depth < LIMITS.maxTagPeelDepth; depth += 1) {
    if (currentType === GIT_OBJECT_TYPE.commit) return currentSha
    if (currentType !== GIT_OBJECT_TYPE.tag) {
      throw new Error(`Tag "${tag}" points to unsupported git object type "${currentType}".`)
    }
    const next = await readTagObject(req, owner, repo, currentSha, tag)
    currentType = next.type
    currentSha = next.sha
  }
  throw new Error(
    `Tag "${tag}" exceeded maximum annotated tag peel depth (${LIMITS.maxTagPeelDepth}).`,
  )
}

async function readTagObject(
  req: RequestConfig,
  owner: string,
  repo: string,
  sha: string,
  tag: string,
): Promise<{ readonly type: string; readonly sha: string }> {
  const url = `${req.apiBaseUrl}/repos/${owner}/${repo}/git/tags/${sha}`
  const response = await githubFetch(req, url, { method: 'GET' })
  if (response.status !== HTTP_STATUS.ok) {
    throw new Error(
      `Failed to peel annotated tag "${tag}" (${sha}): GitHub API returned HTTP ${response.status}.`,
    )
  }
  const parsed = parseStrictJson(await response.text(), `GitHub tag object "${sha}"`)
  if (!isRecord(parsed)) {
    throw new Error(`GitHub tag object "${sha}" response was not a JSON object.`)
  }
  return parseRefObject(parsed, `tag ${tag} (${sha})`)
}

async function createTagRef(
  req: RequestConfig,
  owner: string,
  repo: string,
  tag: string,
  commit: string,
): Promise<void> {
  const url = `${req.apiBaseUrl}/repos/${owner}/${repo}/git/refs`
  const response = await githubFetch(req, url, {
    method: 'POST',
    body: JSON.stringify({ ref: `refs/tags/${tag}`, sha: commit }),
  })
  // HTTP 422 may happen if the ref appeared concurrently; caller always rereads and verifies.
  if (
    response.status === HTTP_STATUS.created ||
    response.status === HTTP_STATUS.unprocessableEntity
  ) {
    return
  }
  throw new Error(`Failed to create tag "${tag}": GitHub API returned HTTP ${response.status}.`)
}

async function listReleases(
  req: RequestConfig,
  owner: string,
  repo: string,
): Promise<readonly GitHubReleaseItem[]> {
  const releases: GitHubReleaseItem[] = []
  let nextUrl: string | undefined =
    `${req.apiBaseUrl}/repos/${owner}/${repo}/releases?per_page=${LIMITS.releasesPerPage}&page=1`
  for (let page = 1; page <= LIMITS.maxReleasePages && nextUrl !== undefined; page += 1) {
    const batch = await fetchReleasesPage(req, nextUrl, page)
    releases.push(...batch.items)
    nextUrl = batch.nextUrl
  }
  if (nextUrl !== undefined) {
    throw new Error(
      `GitHub releases listing exceeded ${LIMITS.maxReleasePages} pages; refusing truncated result.`,
    )
  }
  return releases
}

async function fetchReleasesPage(
  req: RequestConfig,
  url: string,
  page: number,
): Promise<{ readonly items: readonly GitHubReleaseItem[]; readonly nextUrl: string | undefined }> {
  const response = await githubFetch(req, url, { method: 'GET' })
  if (response.status !== HTTP_STATUS.ok) {
    throw new Error(
      `Failed to list GitHub releases (page ${page}): GitHub API returned HTTP ${response.status}.`,
    )
  }
  const parsed = parseStrictJson(await response.text(), `GitHub releases page ${page}`)
  if (!Array.isArray(parsed)) {
    throw new Error(`GitHub releases page ${page} response was not a JSON array.`)
  }
  const items = parsed.map((entry, index) => parseReleaseItem(entry, `releases[${index}]`))
  const linkHeader = response.headers.get('link')
  const nextUrl = parseNextLink(linkHeader, req.apiOrigin)
  return { items, nextUrl }
}

function parseReleaseItem(entry: unknown, label: string): GitHubReleaseItem {
  if (!isRecord(entry)) {
    throw new Error(`GitHub ${label} is not an object.`)
  }
  // Unrelated manual drafts on GitHub may omit tag_name (null or empty string).
  const tagName = typeof entry.tag_name === 'string' ? entry.tag_name : ''
  return {
    id: requirePositiveSafeInt(entry.id, `${label}.id`),
    tagName,
    draft: requireBoolean(entry.draft, `${label}.draft`),
  }
}

function parseNextLink(linkHeader: string | null, expectedOrigin: string): string | undefined {
  if (!linkHeader) return undefined
  const match = NEXT_LINK.exec(linkHeader)
  if (!match?.[1]) return undefined
  const resolved = new URL(match[1])
  if (resolved.origin !== expectedOrigin) {
    throw new Error(`GitHub pagination Link header pointed outside "${expectedOrigin}".`)
  }
  return resolved.toString()
}

async function createRelease(
  req: RequestConfig,
  owner: string,
  repo: string,
  params: { readonly tag: string; readonly commit: string; readonly draft: boolean },
): Promise<GitHubReleaseItem> {
  const url = `${req.apiBaseUrl}/repos/${owner}/${repo}/releases`
  const response = await githubFetch(req, url, {
    method: 'POST',
    body: JSON.stringify({
      tag_name: params.tag,
      target_commitish: params.commit,
      name: params.tag,
      generate_release_notes: true,
      draft: params.draft,
    }),
  })
  if (response.status !== HTTP_STATUS.created) {
    throw new Error(
      `Failed to create GitHub release for "${params.tag}": GitHub API returned HTTP ${response.status}.`,
    )
  }
  const parsed = parseStrictJson(await response.text(), `GitHub create release "${params.tag}"`)
  return parseReleaseItem(parsed, `created release "${params.tag}"`)
}

async function githubFetch(
  req: RequestConfig,
  url: string,
  init: { readonly method: 'GET' | 'POST'; readonly body?: string },
): Promise<Response> {
  if (new URL(url).origin !== req.apiOrigin) {
    throw new Error(`Refused GitHub API request outside "${req.apiOrigin}".`)
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${req.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'standards-release-tag',
  }
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }
  return req.fetchImpl(url, {
    method: init.method,
    headers,
    body: init.body,
    redirect: 'error',
    signal: AbortSignal.timeout(req.requestTimeoutMs),
  })
}

function encodeTagPath(tag: string): string {
  return tag
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}
