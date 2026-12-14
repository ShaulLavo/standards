export interface ExpectedPackage {
  readonly name: string
  readonly version: string
  readonly directory: string
  readonly requireGitHead: boolean
}

export interface ManifestPackage {
  readonly name: string
  readonly version: string
  readonly directory: string
  readonly tarball: string
  readonly size: number
  readonly sha256: string
  readonly sha512: string
  readonly requireGitHead: boolean
  readonly deferRelease: boolean
}

export interface ReleaseManifest {
  readonly version: 1
  readonly repository: string
  readonly commit: string
  readonly packages: readonly ManifestPackage[]
}

export interface PublishedPackage {
  readonly name: string
  readonly version: string
  readonly tarball: string
  readonly sha256: string
  readonly sha512: string
  readonly integrity: string
  readonly skipped: boolean
  readonly requireGitHead: boolean
}

export interface TagPlanItem {
  readonly name: string
  readonly version: string
  readonly primaryTag: string
  readonly extraTags: readonly string[]
  readonly deferRelease: boolean
  readonly requireGitHead: boolean
}

export interface ReleaseRecord {
  readonly tag: string
  readonly releaseId: number
  readonly commit: string
  readonly draft: boolean
  readonly extraTags: readonly string[]
}

export interface ProvenanceExpectation {
  readonly repository: string
  readonly commit: string
  readonly workflowPath: string
  readonly workflowRef: string
}

export interface RetryPolicy {
  readonly timeoutMs: number
  readonly initialDelayMs: number
  readonly maxDelayMs: number
  readonly requestTimeoutMs: number
}

export interface VerifiedArtifactPackage {
  readonly name: string
  readonly version: string
  readonly directory: string
  readonly tarball: string
  readonly tarballPath: string
  readonly size: number
  readonly sha256: string
  readonly sha512: string
  readonly integrity: string
  readonly requireGitHead: boolean
  readonly deferRelease: boolean
}
