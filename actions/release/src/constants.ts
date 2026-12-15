export const NPM_REGISTRY_ORIGIN = 'https://registry.npmjs.org'
export const DEFAULT_GITHUB_API_URL = 'https://api.github.com'
export const DEFAULT_WORKFLOW_PATH = '.github/workflows/release.yml'
export const DEFAULT_WORKFLOW_REF = 'refs/heads/main'
export const MIN_NPM_VERSION = '11.5.1'

export const MANIFEST_VERSION = 1

export const IN_TOTO_STATEMENT_V1 = 'https://in-toto.io/Statement/v1'
export const SLSA_PROVENANCE_V1 = 'https://slsa.dev/provenance/v1'

export const ARTIFACT_FILES = {
  manifest: 'release-manifest.json',
  checksums: 'SHA256SUMS',
} as const

export const TAR_PATHS = {
  rootDir: 'package',
  rootPrefix: 'package/',
  manifest: 'package/package.json',
  forbiddenBasenameLower: '.npmrc',
} as const

export const TAR_ENTRY_TYPE = {
  file: 'File',
  oldFile: 'OldFile',
  directory: 'Directory',
} as const

export const PUBLISH_CONFIG = {
  accessKey: 'access',
  accessValue: 'public',
  provenanceKey: 'provenance',
  provenanceValue: true,
} as const

export const HTTP_STATUS = {
  ok: 200,
  created: 201,
  movedPermanently: 301,
  found: 302,
  seeOther: 303,
  temporaryRedirect: 307,
  permanentRedirect: 308,
  notFound: 404,
  requestTimeout: 408,
  unprocessableEntity: 422,
  tooManyRequests: 429,
  serverErrorMin: 500,
} as const

export const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
  HTTP_STATUS.movedPermanently,
  HTTP_STATUS.found,
  HTTP_STATUS.seeOther,
  HTTP_STATUS.temporaryRedirect,
  HTTP_STATUS.permanentRedirect,
])

export const GIT_OBJECT_TYPE = {
  commit: 'commit',
  tag: 'tag',
} as const

export const DIGEST_PREFIX = {
  sha512: 'sha512-',
} as const

export const HASH_ALGORITHM = {
  sha256: 'sha256',
  sha512: 'sha512',
} as const

export const ACTION_INPUT = {
  expectedManifestSha256: 'expected-manifest-sha256',
  expectedPackages: 'expected-packages',
  expectedCommit: 'expected-commit',
  expectedRepository: 'expected-repository',
  npmToken: 'npm-token',
  workflowPath: 'workflow-path',
  workflowRef: 'workflow-ref',
  publishedPackages: 'published-packages',
  tagPlan: 'tag-plan',
  githubToken: 'github-token',
} as const

export const ACTION_OUTPUT = {
  publishedPackages: 'published-packages',
  releases: 'releases',
} as const

export const LIMITS = {
  maxManifestBytes: 2 * 1024 * 1024,
  maxRedirects: 3,
  maxTagPeelDepth: 16,
  maxReleasePages: 100,
  releasesPerPage: 100,
  sha512ByteLength: 64,
} as const

export const DEFAULT_RETRY_POLICY = {
  timeoutMs: 15 * 60 * 1000,
  initialDelayMs: 2_000,
  maxDelayMs: 15_000,
  requestTimeoutMs: 30_000,
} as const
