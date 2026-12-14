import { describe, expect, test } from 'bun:test'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { runTag } from '../../actions/release/src/tag.ts'
import type { TagPlanItem } from '../../actions/release/src/types.ts'
import {
  attestationsPath,
  buildPackageFixture,
  FAST_RETRY_POLICY,
  makeRegistryMetadata,
  makeSlsaAttestationResponse,
  metadataPath,
  OTHER_COMMIT,
  startTestHttpServer,
  tarballPath,
  TEST_COMMIT,
  TEST_REPO,
  toPublishedPackages,
  type BuiltPackageFixture,
  type HttpTestServer,
} from './release-helpers.ts'

const TAG_OBJ_SHA_1 = '1111111111111111111111111111111111111111'
const TAG_OBJ_SHA_2 = '2222222222222222222222222222222222222222'
const REF_PREFIX = `/repos/${TEST_REPO}/git/ref/tags/`
const TAG_OBJ_PREFIX = `/repos/${TEST_REPO}/git/tags/`
const REFS_PATH = `/repos/${TEST_REPO}/git/refs`
const RELEASES_PATH = `/repos/${TEST_REPO}/releases`

interface CreatedReleasePayload {
  readonly tag_name: string
  readonly target_commitish: string
  readonly name: string
  readonly generate_release_notes: boolean
  readonly draft: boolean
}

interface FakeGitHubState {
  readonly refs: Map<string, { readonly type: 'commit' | 'tag'; readonly sha: string }>
  readonly tagObjects: Map<string, { readonly type: 'commit' | 'tag'; readonly sha: string }>
  readonly releases: {
    id: number
    tag_name: string | null
    draft: boolean
    target_commitish: string
  }[]
  readonly createdRefs: { ref: string; sha: string }[]
  readonly createdReleases: CreatedReleasePayload[]
  readonly requests: string[]
  readonly pageSize?: number
  nextReleaseId: number
}

interface RegistryFailureScenario {
  readonly label: string
  readonly pattern: RegExp
  readonly buildMeta: (origin: string, pkg: BuiltPackageFixture) => Record<string, unknown>
  readonly buildTarball?: (pkg: BuiltPackageFixture) => Buffer
  readonly buildAttestations?: (pkg: BuiltPackageFixture) => Record<string, unknown>
}

function respondJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.end(JSON.stringify(payload))
}

function handleGetTagRef(state: FakeGitHubState, pathname: string, res: ServerResponse): void {
  const tag = pathname
    .slice(REF_PREFIX.length)
    .split('/')
    .map((seg) => decodeURIComponent(seg))
    .join('/')
  const exact = state.refs.get(tag)
  if (exact !== undefined) {
    respondJson(res, 200, { ref: `refs/tags/${tag}`, object: exact })
    return
  }
  const prefixMatches = Array.from(state.refs.entries())
    .filter(([name]) => name.startsWith(tag))
    .map(([name, object]) => ({ ref: `refs/tags/${name}`, object }))
  if (prefixMatches.length > 0) {
    respondJson(res, 200, prefixMatches)
    return
  }
  respondJson(res, 404, { message: 'Not Found' })
}

function handleGetTagObject(state: FakeGitHubState, pathname: string, res: ServerResponse): void {
  const sha = pathname.slice(TAG_OBJ_PREFIX.length)
  const tagObj = state.tagObjects.get(sha)
  if (!tagObj) {
    respondJson(res, 404, { message: 'Not Found' })
    return
  }
  respondJson(res, 200, { sha, object: tagObj })
}

function handleCreateRef(state: FakeGitHubState, body: string, res: ServerResponse): void {
  const payload = JSON.parse(body) as { ref: string; sha: string }
  const tag = payload.ref.replace(/^refs\/tags\//, '')
  if (state.refs.has(tag)) {
    respondJson(res, 422, { message: 'Reference already exists' })
    return
  }
  state.refs.set(tag, { type: 'commit', sha: payload.sha })
  state.createdRefs.push(payload)
  respondJson(res, 201, { ref: payload.ref, object: { type: 'commit', sha: payload.sha } })
}

function handleListReleases(
  state: FakeGitHubState,
  origin: string,
  parsedUrl: URL,
  res: ServerResponse,
): void {
  const page = Number(parsedUrl.searchParams.get('page') ?? '1')
  const perPage = state.pageSize ?? 100
  const start = (page - 1) * perPage
  const slice = state.releases.slice(start, start + perPage)
  if (start + perPage < state.releases.length) {
    res.setHeader(
      'link',
      `<${origin}${RELEASES_PATH}?per_page=${perPage}&page=${page + 1}>; rel="next"`,
    )
  }
  respondJson(res, 200, slice)
}

function handleCreateRelease(state: FakeGitHubState, body: string, res: ServerResponse): void {
  const payload = JSON.parse(body) as CreatedReleasePayload
  state.nextReleaseId += 1
  const created = {
    id: state.nextReleaseId,
    tag_name: payload.tag_name,
    draft: payload.draft,
    target_commitish: payload.target_commitish,
  }
  state.releases.push(created)
  state.createdReleases.push(payload)
  respondJson(res, 201, created)
}

function routeFakeGitHubRequest(
  state: FakeGitHubState,
  origin: string,
  req: IncomingMessage,
  res: ServerResponse,
  body: string,
): void {
  const method = req.method ?? 'GET'
  const parsedUrl = new URL(req.url ?? '/', origin)
  state.requests.push(`${method} ${parsedUrl.pathname}${parsedUrl.search}`)
  if (req.headers.authorization !== 'Bearer gh-secret') {
    res.statusCode = 401
    res.end('unauthorized')
    return
  }
  if (method === 'GET' && parsedUrl.pathname.startsWith(REF_PREFIX)) {
    handleGetTagRef(state, parsedUrl.pathname, res)
    return
  }
  if (method === 'GET' && parsedUrl.pathname.startsWith(TAG_OBJ_PREFIX)) {
    handleGetTagObject(state, parsedUrl.pathname, res)
    return
  }
  if (method === 'POST' && parsedUrl.pathname === REFS_PATH) {
    handleCreateRef(state, body, res)
    return
  }
  if (method === 'GET' && parsedUrl.pathname === RELEASES_PATH) {
    handleListReleases(state, origin, parsedUrl, res)
    return
  }
  if (method === 'POST' && parsedUrl.pathname === RELEASES_PATH) {
    handleCreateRelease(state, body, res)
    return
  }
  res.statusCode = 404
  res.end('Not found')
}

async function startFakeGitHubServer(state: FakeGitHubState): Promise<HttpTestServer> {
  const server = await startTestHttpServer((req, res, body) => {
    routeFakeGitHubRequest(state, server.origin, req, res, body)
  })
  return server
}

async function startValidRegistryServer(
  packages: readonly BuiltPackageFixture[],
  options: { readonly lagAttempts?: number } = {},
): Promise<HttpTestServer> {
  const hits = new Map<string, number>()
  const server = await startTestHttpServer((req, res) => {
    const path = req.url ?? '/'
    const count = (hits.get(path) ?? 0) + 1
    hits.set(path, count)
    if (options.lagAttempts && count <= options.lagAttempts) {
      res.statusCode = 404
      res.end('propagating')
      return
    }
    servePackagesFromRegistry(server.origin, packages, path, res)
  })
  return server
}

function servePackagesFromRegistry(
  origin: string,
  packages: readonly BuiltPackageFixture[],
  path: string,
  res: { statusCode: number; end: (body: string | Buffer) => void },
  scenario?: RegistryFailureScenario,
): void {
  for (const pkg of packages) {
    if (path === metadataPath(origin, pkg)) {
      res.statusCode = 200
      const meta = scenario ? scenario.buildMeta(origin, pkg) : makeRegistryMetadata(origin, pkg)
      res.end(JSON.stringify(meta))
      return
    }
    if (path === tarballPath(origin, pkg)) {
      res.statusCode = 200
      const bytes = scenario?.buildTarball ? scenario.buildTarball(pkg) : pkg.bytes
      res.end(bytes)
      return
    }
    if (path === attestationsPath(pkg)) {
      res.statusCode = 200
      const body = scenario?.buildAttestations
        ? scenario.buildAttestations(pkg)
        : makeSlsaAttestationResponse(pkg)
      res.end(JSON.stringify(body))
      return
    }
  }
  res.statusCode = 404
  res.end('Not found')
}

function emptyGitHubState(pageSize?: number): FakeGitHubState {
  return {
    refs: new Map(),
    tagObjects: new Map(),
    releases: [],
    createdRefs: [],
    createdReleases: [],
    requests: [],
    pageSize,
    nextReleaseId: 100,
  }
}

function invokeTag(
  packages: readonly BuiltPackageFixture[],
  tagPlan: readonly TagPlanItem[],
  origins: { readonly registry: string; readonly github: string },
  skipped = false,
) {
  return runTag(
    {
      publishedPackagesJson: JSON.stringify(toPublishedPackages(packages, skipped)),
      tagPlanJson: JSON.stringify(tagPlan),
      expectedCommit: TEST_COMMIT,
      expectedRepository: TEST_REPO,
      githubToken: 'gh-secret',
    },
    {
      registry: { registryOrigin: origins.registry, retryPolicy: FAST_RETRY_POLICY },
      githubApiBaseUrl: origins.github,
    },
  )
}

async function assertScenarioFailsWithZeroGitHubWrites(
  scenario: RegistryFailureScenario,
  packages: readonly BuiltPackageFixture[],
  tagPlan: readonly TagPlanItem[],
  githubOrigin: string,
  ghState: FakeGitHubState,
): Promise<void> {
  const registry = await startTestHttpServer((req, res) => {
    servePackagesFromRegistry(registry.origin, packages, req.url ?? '/', res, scenario)
  })
  try {
    await expect(
      invokeTag(packages, tagPlan, { registry: registry.origin, github: githubOrigin }),
    ).rejects.toThrow(scenario.pattern)
    expect(ghState.requests).toEqual([])
  } finally {
    await registry.close()
  }
}

describe('release-tag', () => {
  test('polls registry propagation, creates primary + extra tags, creates published & draft releases, and skips extra-tag releases', async () => {
    const pkgA = buildPackageFixture({
      name: '@acme/pkg-a',
      version: '1.2.3',
      requireGitHead: true,
      deferRelease: false,
    })
    const pkgB = buildPackageFixture({
      name: '@acme/pkg-b',
      version: '1.2.3',
      requireGitHead: true,
      deferRelease: true,
    })
    const registry = await startValidRegistryServer([pkgA, pkgB], { lagAttempts: 1 })
    const ghState = emptyGitHubState()
    ghState.refs.set('v1.2.3-rc.1', { type: 'commit', sha: OTHER_COMMIT })
    const github = await startFakeGitHubServer(ghState)

    try {
      const releases = await invokeTag(
        [pkgA, pkgB],
        [
          {
            name: pkgA.name,
            version: pkgA.version,
            primaryTag: 'v1.2.3',
            extraTags: ['go/v1.2.3'],
            deferRelease: false,
            requireGitHead: true,
          },
          {
            name: pkgB.name,
            version: pkgB.version,
            primaryTag: '@acme/pkg-b@1.2.3',
            extraTags: [],
            deferRelease: true,
            requireGitHead: true,
          },
        ],
        { registry: registry.origin, github: github.origin },
      )

      expect(ghState.createdRefs).toEqual([
        { ref: 'refs/tags/v1.2.3', sha: TEST_COMMIT },
        { ref: 'refs/tags/go/v1.2.3', sha: TEST_COMMIT },
        { ref: 'refs/tags/@acme/pkg-b@1.2.3', sha: TEST_COMMIT },
      ])
      expect(ghState.createdReleases).toEqual([
        {
          tag_name: 'v1.2.3',
          target_commitish: TEST_COMMIT,
          name: 'v1.2.3',
          generate_release_notes: true,
          draft: false,
        },
        {
          tag_name: '@acme/pkg-b@1.2.3',
          target_commitish: TEST_COMMIT,
          name: '@acme/pkg-b@1.2.3',
          generate_release_notes: true,
          draft: true,
        },
      ])
      expect(releases).toEqual({
        '@acme/pkg-a': {
          tag: 'v1.2.3',
          releaseId: 101,
          commit: TEST_COMMIT,
          draft: false,
          extraTags: ['go/v1.2.3'],
        },
        '@acme/pkg-b': {
          tag: '@acme/pkg-b@1.2.3',
          releaseId: 102,
          commit: TEST_COMMIT,
          draft: true,
          extraTags: [],
        },
      })
    } finally {
      await registry.close()
      await github.close()
    }
  })

  test('peels annotated tags and reuses paginated published/draft releases while rejecting unexpected drafts', async () => {
    const pkgA = buildPackageFixture({ name: '@acme/pkg-a', version: '2.0.0' })
    const pkgB = buildPackageFixture({ name: '@acme/pkg-b', version: '2.0.0', deferRelease: true })
    const registry = await startValidRegistryServer([pkgA, pkgB])
    const ghState = emptyGitHubState(2)
    ghState.refs.set('v2.0.0', { type: 'tag', sha: TAG_OBJ_SHA_1 })
    ghState.tagObjects.set(TAG_OBJ_SHA_1, { type: 'tag', sha: TAG_OBJ_SHA_2 })
    ghState.tagObjects.set(TAG_OBJ_SHA_2, { type: 'commit', sha: TEST_COMMIT })
    ghState.refs.set('@acme/pkg-b@2.0.0', { type: 'commit', sha: TEST_COMMIT })
    ghState.releases.push(
      { id: 10, tag_name: null, draft: true, target_commitish: 'main' },
      { id: 11, tag_name: 'v1.0.0', draft: false, target_commitish: OTHER_COMMIT },
      { id: 12, tag_name: 'v2.0.0', draft: false, target_commitish: TEST_COMMIT },
      { id: 13, tag_name: '@acme/pkg-b@2.0.0', draft: true, target_commitish: TEST_COMMIT },
    )
    const github = await startFakeGitHubServer(ghState)

    try {
      const reused = await invokeTag(
        [pkgA, pkgB],
        [
          {
            name: pkgA.name,
            version: pkgA.version,
            primaryTag: 'v2.0.0',
            extraTags: [],
            deferRelease: false,
            requireGitHead: false,
          },
          {
            name: pkgB.name,
            version: pkgB.version,
            primaryTag: '@acme/pkg-b@2.0.0',
            extraTags: [],
            deferRelease: true,
            requireGitHead: false,
          },
        ],
        { registry: registry.origin, github: github.origin },
        true,
      )
      expect(ghState.createdRefs).toEqual([])
      expect(ghState.createdReleases).toEqual([])
      expect(reused['@acme/pkg-a']?.releaseId).toBe(12)
      expect(reused['@acme/pkg-b']?.releaseId).toBe(13)
      expect(reused['@acme/pkg-b']?.draft).toBe(true)

      const reusedPublished = await invokeTag(
        [pkgA],
        [
          {
            name: pkgA.name,
            version: pkgA.version,
            primaryTag: 'v2.0.0',
            extraTags: [],
            deferRelease: true,
            requireGitHead: false,
          },
        ],
        { registry: registry.origin, github: github.origin },
        true,
      )
      expect(reusedPublished['@acme/pkg-a']).toEqual({
        tag: 'v2.0.0',
        releaseId: 12,
        commit: TEST_COMMIT,
        draft: false,
        extraTags: [],
      })

      await expect(
        invokeTag(
          [pkgB],
          [
            {
              name: pkgB.name,
              version: pkgB.version,
              primaryTag: '@acme/pkg-b@2.0.0',
              extraTags: [],
              deferRelease: false,
              requireGitHead: false,
            },
          ],
          { registry: registry.origin, github: github.origin },
          true,
        ),
      ).rejects.toThrow(/unexpected draft release/)
    } finally {
      await registry.close()
      await github.close()
    }
  })

  test('makes zero GitHub calls when registry verification fails on URL, gitHead, tarball bytes, SLSA, or mixed commits', async () => {
    const pkgA = buildPackageFixture({
      name: '@acme/pkg-a',
      version: '3.1.0',
      requireGitHead: true,
    })
    const pkgB = buildPackageFixture({
      name: '@acme/pkg-b',
      version: '3.1.0',
      requireGitHead: true,
    })
    const ghState = emptyGitHubState()
    const github = await startFakeGitHubServer(ghState)
    const tagPlan: readonly TagPlanItem[] = [
      {
        name: pkgA.name,
        version: pkgA.version,
        primaryTag: 'v3.1.0',
        extraTags: [],
        deferRelease: false,
        requireGitHead: true,
      },
      {
        name: pkgB.name,
        version: pkgB.version,
        primaryTag: '@acme/pkg-b@3.1.0',
        extraTags: [],
        deferRelease: false,
        requireGitHead: true,
      },
    ]

    const scenarios: readonly RegistryFailureScenario[] = [
      {
        label: 'wrong tarball URL',
        pattern: /dist\.tarball/,
        buildMeta: (origin, pkg) =>
          makeRegistryMetadata(origin, pkg, {
            tarballUrl: pkg.name === pkgB.name ? `${origin}/other/-/other-3.1.0.tgz` : undefined,
          }),
      },
      {
        label: 'wrong gitHead',
        pattern: /gitHead/,
        buildMeta: (origin, pkg) =>
          makeRegistryMetadata(origin, pkg, {
            gitHead: pkg.name === pkgB.name ? OTHER_COMMIT : TEST_COMMIT,
          }),
      },
      {
        label: 'tampered tarball bytes',
        pattern: /do not match packed digests/,
        buildMeta: (origin, pkg) => makeRegistryMetadata(origin, pkg),
        buildTarball: (pkg) =>
          pkg.name === pkgB.name ? Buffer.from('corrupted tarball') : pkg.bytes,
      },
      {
        label: 'wrong SLSA subject purl',
        pattern: /subject/,
        buildMeta: (origin, pkg) => makeRegistryMetadata(origin, pkg),
        buildAttestations: (pkg) =>
          makeSlsaAttestationResponse(pkg, {
            purl: pkg.name === pkgB.name ? 'pkg:npm/%40acme/other@3.1.0' : undefined,
          }),
      },
      {
        label: 'wrong SLSA workflow path',
        pattern: /workflow/,
        buildMeta: (origin, pkg) => makeRegistryMetadata(origin, pkg),
        buildAttestations: (pkg) =>
          makeSlsaAttestationResponse(pkg, {
            workflowPath: pkg.name === pkgB.name ? '.github/workflows/evil.yml' : undefined,
          }),
      },
      {
        label: 'mixed commits across packages',
        pattern: /provenance gitCommit/,
        buildMeta: (origin, pkg) => makeRegistryMetadata(origin, pkg),
        buildAttestations: (pkg) =>
          makeSlsaAttestationResponse(pkg, {
            commit: pkg.name === pkgB.name ? OTHER_COMMIT : TEST_COMMIT,
          }),
      },
      {
        label: 'cross-origin attestations URL',
        pattern: /canonical registry endpoint/,
        buildMeta: (origin, pkg) =>
          makeRegistryMetadata(origin, pkg, {
            attestationsUrl:
              pkg.name === pkgB.name
                ? 'https://evil.example/-/npm/v1/attestations/@acme%2fpkg-b@3.1.0'
                : undefined,
          }),
      },
      {
        label: 'duplicate SLSA v1 statements',
        pattern: /exactly one SLSA v1/,
        buildMeta: (origin, pkg) => makeRegistryMetadata(origin, pkg),
        buildAttestations: (pkg) =>
          makeSlsaAttestationResponse(pkg, { duplicateSlsa: pkg.name === pkgB.name }),
      },
    ]

    try {
      for (const scenario of scenarios) {
        await assertScenarioFailsWithZeroGitHubWrites(
          scenario,
          [pkgA, pkgB],
          tagPlan,
          github.origin,
          ghState,
        )
      }
    } finally {
      await github.close()
    }
  })

  test('fails before creating any ref when another planned tag conflicts with a different commit', async () => {
    const pkgA = buildPackageFixture({ name: '@acme/pkg-a', version: '4.0.0' })
    const pkgB = buildPackageFixture({ name: '@acme/pkg-b', version: '4.0.0' })
    const registry = await startValidRegistryServer([pkgA, pkgB])
    const ghState = emptyGitHubState()
    ghState.refs.set('@acme/pkg-b@4.0.0', { type: 'tag', sha: TAG_OBJ_SHA_1 })
    ghState.tagObjects.set(TAG_OBJ_SHA_1, { type: 'commit', sha: OTHER_COMMIT })
    const github = await startFakeGitHubServer(ghState)

    try {
      await expect(
        invokeTag(
          [pkgA, pkgB],
          [
            {
              name: pkgA.name,
              version: pkgA.version,
              primaryTag: 'v4.0.0',
              extraTags: [],
              deferRelease: false,
              requireGitHead: false,
            },
            {
              name: pkgB.name,
              version: pkgB.version,
              primaryTag: '@acme/pkg-b@4.0.0',
              extraTags: [],
              deferRelease: false,
              requireGitHead: false,
            },
          ],
          { registry: registry.origin, github: github.origin },
        ),
      ).rejects.toThrow(/already points to/)
      expect(ghState.createdRefs).toEqual([])
      expect(ghState.createdReleases).toEqual([])
    } finally {
      await registry.close()
      await github.close()
    }
  })

  test('rejects cross-origin registry redirects with zero GitHub calls', async () => {
    const pkg = buildPackageFixture({ name: '@acme/pkg-a', version: '5.0.0' })
    const ghState = emptyGitHubState()
    const github = await startFakeGitHubServer(ghState)
    const registry = await startTestHttpServer((req, res) => {
      if (req.url === metadataPath(registry.origin, pkg)) {
        res.statusCode = 200
        res.end(JSON.stringify(makeRegistryMetadata(registry.origin, pkg)))
        return
      }
      if (req.url === tarballPath(registry.origin, pkg)) {
        res.statusCode = 302
        res.setHeader('location', 'https://evil.example/hijacked.tgz')
        res.end()
        return
      }
      res.statusCode = 404
      res.end('Not found')
    })

    try {
      await expect(
        invokeTag(
          [pkg],
          [
            {
              name: pkg.name,
              version: pkg.version,
              primaryTag: 'v5.0.0',
              extraTags: [],
              deferRelease: false,
              requireGitHead: false,
            },
          ],
          { registry: registry.origin, github: github.origin },
        ),
      ).rejects.toThrow(/outside/)
      expect(ghState.requests).toEqual([])
    } finally {
      await registry.close()
      await github.close()
    }
  })
})
