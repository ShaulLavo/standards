import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { Header, Pax, type HeaderData } from 'tar'
import {
  ARTIFACT_FILES,
  IN_TOTO_STATEMENT_V1,
  MANIFEST_VERSION,
  SLSA_PROVENANCE_V1,
} from '../../actions/release/src/constants.ts'
import {
  canonicalMetadataUrl,
  canonicalNpmPurl,
  canonicalTarballUrl,
} from '../../actions/release/src/registry.ts'
import type {
  ExpectedPackage,
  PublishedPackage,
  RetryPolicy,
} from '../../actions/release/src/types.ts'
import { sha512HexToIntegrity } from '../../actions/release/src/validate.ts'

export const TEST_COMMIT = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
export const OTHER_COMMIT = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
export const TEST_REPO = 'acme/widget'
const TEST_WORKFLOW_PATH = '.github/workflows/release.yml'
const TEST_WORKFLOW_REF = 'refs/heads/main'

export const FAST_RETRY_POLICY: RetryPolicy = {
  timeoutMs: 1_500,
  initialDelayMs: 10,
  maxDelayMs: 30,
  requestTimeoutMs: 2_000,
}

export interface RawTarEntry {
  readonly path: string
  readonly type?: HeaderData['type']
  readonly content?: string | Uint8Array
  readonly linkpath?: string
  readonly paxPath?: string
  readonly gnuLongPath?: string
}

export function createTarballBytes(entries: readonly RawTarEntry[]): Buffer {
  const blocks: Uint8Array[] = []
  for (const entry of entries) {
    if (entry.gnuLongPath !== undefined) {
      blocks.push(
        ...encodeRawHeaderAndBody(
          '././@LongLink',
          'NextFileHasLongPath',
          Buffer.from(`${entry.gnuLongPath}\0`, 'utf8'),
        ),
      )
    }
    if (entry.paxPath !== undefined) {
      const paxBody = Buffer.from(new Pax({ path: entry.paxPath }).encodeBody(), 'utf8')
      blocks.push(...encodeRawHeaderAndBody('PaxHeader/entry', 'ExtendedHeader', paxBody))
    }
    const body = entry.content === undefined ? new Uint8Array(0) : toBytes(entry.content)
    blocks.push(...encodeRawHeaderAndBody(entry.path, entry.type ?? 'File', body, entry.linkpath))
  }
  blocks.push(new Uint8Array(1024))
  return gzipSync(Buffer.concat(blocks))
}

function encodeRawHeaderAndBody(
  path: string,
  type: HeaderData['type'],
  body: Uint8Array,
  linkpath?: string,
): readonly Uint8Array[] {
  const header = new Header({
    path,
    type,
    size: body.byteLength,
    mode: type === 'Directory' ? 0o755 : 0o644,
    mtime: new Date(0),
    linkpath,
  })
  const headerBlock = new Uint8Array(512)
  header.encode(headerBlock, 0)
  if (body.byteLength === 0) return [headerBlock]
  const paddedLength = Math.ceil(body.byteLength / 512) * 512
  const padded = new Uint8Array(paddedLength)
  padded.set(body, 0)
  return [headerBlock, padded]
}

function toBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === 'string' ? Buffer.from(content, 'utf8') : content
}

export interface PackageFixtureOptions {
  readonly name: string
  readonly version: string
  readonly directory?: string
  readonly tarballName?: string
  readonly commit?: string
  readonly repository?: unknown
  readonly publishConfig?: unknown
  readonly includeGitHead?: boolean
  readonly requireGitHead?: boolean
  readonly deferRelease?: boolean
  readonly extraEntries?: readonly RawTarEntry[]
  readonly extraManifestFields?: Readonly<Record<string, unknown>>
}

export interface BuiltPackageFixture {
  readonly name: string
  readonly version: string
  readonly directory: string
  readonly tarball: string
  readonly bytes: Buffer
  readonly size: number
  readonly sha256: string
  readonly sha512: string
  readonly integrity: string
  readonly requireGitHead: boolean
  readonly deferRelease: boolean
}

export function buildPackageFixture(options: PackageFixtureOptions): BuiltPackageFixture {
  const directory = options.directory ?? '.'
  const commit = options.commit ?? TEST_COMMIT
  const requireGitHead = options.requireGitHead ?? false
  const includeGitHead = options.includeGitHead ?? requireGitHead
  const manifest: Record<string, unknown> = {
    name: options.name,
    version: options.version,
    repository:
      options.repository ??
      (directory === '.'
        ? { type: 'git', url: `git+https://github.com/${TEST_REPO}.git` }
        : { type: 'git', url: `git+https://github.com/${TEST_REPO}.git`, directory }),
    ...options.extraManifestFields,
  }
  if (includeGitHead) {
    manifest.gitHead = commit
  }
  if (options.publishConfig !== undefined) {
    manifest.publishConfig = options.publishConfig
  }
  const baseEntries: RawTarEntry[] = [
    { path: 'package/', type: 'Directory' },
    {
      path: 'package/package.json',
      type: 'File',
      content: `${JSON.stringify(manifest, null, 2)}\n`,
    },
    { path: 'package/index.js', type: 'File', content: 'export const ok = true\n' },
  ]
  const bytes = createTarballBytes(baseEntries.concat(options.extraEntries ?? []))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const sha512 = createHash('sha512').update(bytes).digest('hex')
  const sanitized = options.name.replace(/^@/, '').replace(/\//g, '-')
  return {
    name: options.name,
    version: options.version,
    directory,
    tarball: options.tarballName ?? `${sanitized}-${options.version}.tgz`,
    bytes,
    size: bytes.byteLength,
    sha256,
    sha512,
    integrity: sha512HexToIntegrity(sha512),
    requireGitHead,
    deferRelease: options.deferRelease ?? false,
  }
}

export function writeArtifactFixture(
  dir: string,
  packages: readonly BuiltPackageFixture[],
  overrides: { readonly repository?: string; readonly commit?: string } = {},
): { readonly manifestSha256: string } {
  mkdirSync(dir, { recursive: true })
  const manifest = {
    version: MANIFEST_VERSION,
    repository: overrides.repository ?? TEST_REPO,
    commit: overrides.commit ?? TEST_COMMIT,
    packages: packages.map((pkg) => ({
      name: pkg.name,
      version: pkg.version,
      directory: pkg.directory,
      tarball: pkg.tarball,
      size: pkg.size,
      sha256: pkg.sha256,
      sha512: pkg.sha512,
      requireGitHead: pkg.requireGitHead,
      deferRelease: pkg.deferRelease,
    })),
  }
  for (const pkg of packages) {
    writeFileSync(join(dir, pkg.tarball), pkg.bytes)
  }
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`
  writeFileSync(join(dir, ARTIFACT_FILES.manifest), manifestText)
  const checksumLines = packages.map((pkg) => `${pkg.sha256}  ${pkg.tarball}`).join('\n')
  writeFileSync(join(dir, ARTIFACT_FILES.checksums), `${checksumLines}\n`)
  return {
    manifestSha256: createHash('sha256').update(manifestText, 'utf8').digest('hex'),
  }
}

export function toExpectedPackages(
  packages: readonly BuiltPackageFixture[],
): readonly ExpectedPackage[] {
  return packages.map((pkg) => ({
    name: pkg.name,
    version: pkg.version,
    directory: pkg.directory,
    requireGitHead: pkg.requireGitHead,
  }))
}

export function toPublishedPackages(
  packages: readonly BuiltPackageFixture[],
  skipped = false,
): readonly PublishedPackage[] {
  return packages.map((pkg) => ({
    name: pkg.name,
    version: pkg.version,
    tarball: pkg.tarball,
    sha256: pkg.sha256,
    sha512: pkg.sha512,
    integrity: pkg.integrity,
    skipped,
    requireGitHead: pkg.requireGitHead,
  }))
}

export function makeRegistryMetadata(
  origin: string,
  pkg: BuiltPackageFixture,
  overrides: {
    readonly tarballUrl?: string
    readonly integrity?: string
    readonly gitHead?: string | null
    readonly attestationsUrl?: string | null
  } = {},
): Record<string, unknown> {
  const encoded = pkg.name.replace('/', '%2f')
  const defaultAttestationsUrl = `${origin}/-/npm/v1/attestations/${encoded}@${pkg.version}`
  const dist: Record<string, unknown> = {
    tarball: overrides.tarballUrl ?? canonicalTarballUrl(origin, pkg.name, pkg.version),
    integrity: overrides.integrity ?? pkg.integrity,
  }
  const attestUrl =
    overrides.attestationsUrl === undefined ? defaultAttestationsUrl : overrides.attestationsUrl
  if (attestUrl !== null) {
    dist.attestations = { url: attestUrl, provenance: { predicateType: SLSA_PROVENANCE_V1 } }
  }
  const metadata: Record<string, unknown> = {
    name: pkg.name,
    version: pkg.version,
    dist,
  }
  const gitHead = resolveFixtureGitHead(overrides.gitHead, pkg.requireGitHead)
  if (gitHead !== undefined) {
    metadata.gitHead = gitHead
  }
  return metadata
}

function resolveFixtureGitHead(
  override: string | null | undefined,
  requireGitHead: boolean,
): string | undefined {
  if (override === null) return undefined
  if (override !== undefined) return override
  return requireGitHead ? TEST_COMMIT : undefined
}

export function makeSlsaAttestationResponse(
  pkg: BuiltPackageFixture,
  overrides: {
    readonly purl?: string
    readonly sha512?: string
    readonly repository?: string
    readonly workflowPath?: string
    readonly workflowRef?: string
    readonly commit?: string
    readonly sourceUri?: string
    readonly duplicateSlsa?: boolean
  } = {},
): Record<string, unknown> {
  const repo = overrides.repository ?? TEST_REPO
  const workflowRef = overrides.workflowRef ?? TEST_WORKFLOW_REF
  const statement = {
    _type: IN_TOTO_STATEMENT_V1,
    subject: [
      {
        name: overrides.purl ?? canonicalNpmPurl(pkg.name, pkg.version),
        digest: { sha512: overrides.sha512 ?? pkg.sha512 },
      },
    ],
    predicateType: SLSA_PROVENANCE_V1,
    predicate: {
      buildDefinition: {
        externalParameters: {
          workflow: {
            ref: workflowRef,
            repository: `https://github.com/${repo}`,
            path: overrides.workflowPath ?? TEST_WORKFLOW_PATH,
          },
        },
        resolvedDependencies: [
          {
            uri: overrides.sourceUri ?? `git+https://github.com/${repo}@${workflowRef}`,
            digest: { gitCommit: overrides.commit ?? TEST_COMMIT },
          },
        ],
      },
    },
  }
  const payload = Buffer.from(JSON.stringify(statement), 'utf8').toString('base64')
  const slsaEntry = {
    predicateType: SLSA_PROVENANCE_V1,
    bundle: { dsseEnvelope: { payload } },
  }
  const attestations = overrides.duplicateSlsa
    ? [slsaEntry, slsaEntry]
    : [
        { predicateType: 'https://github.com/npm/attestation/tree/main/specs/publish/v0.1' },
        slsaEntry,
      ]
  return { attestations }
}

export interface HttpTestServer {
  readonly origin: string
  readonly close: () => Promise<void>
}

export async function startTestHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>,
): Promise<HttpTestServer> {
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      Promise.resolve(handler(req, res, body)).catch((error: unknown) => {
        res.statusCode = 500
        res.end(error instanceof Error ? error.message : String(error))
      })
    })
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('Failed to bind local test HTTP server.')
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

export function metadataPath(origin: string, pkg: BuiltPackageFixture): string {
  return new URL(canonicalMetadataUrl(origin, pkg.name, pkg.version)).pathname
}

export function tarballPath(origin: string, pkg: BuiltPackageFixture): string {
  return new URL(canonicalTarballUrl(origin, pkg.name, pkg.version)).pathname
}

export function attestationsPath(pkg: BuiltPackageFixture): string {
  return `/-/npm/v1/attestations/${pkg.name.replace('/', '%2f')}@${pkg.version}`
}
