import { createHash } from 'node:crypto'
import {
  DEFAULT_RETRY_POLICY,
  HASH_ALGORITHM,
  HTTP_STATUS,
  IN_TOTO_STATEMENT_V1,
  LIMITS,
  NPM_REGISTRY_ORIGIN,
  REDIRECT_STATUSES,
  SLSA_PROVENANCE_V1,
} from './constants.ts'
import { isRecord, parseStrictJsonObject } from './json.ts'
import type { ProvenanceExpectation, RetryPolicy } from './types.ts'
import { assertExactKeys, integrityToSha512Hex } from './validate.ts'

const SUBJECT_KEYS = new Set(['name', 'digest'])
const DIGEST_KEYS = new Set(['sha512'])

export interface RegistryPackageTarget {
  readonly name: string
  readonly version: string
  readonly sha256: string
  readonly sha512: string
  readonly integrity: string
  readonly requireGitHead: boolean
}

export interface RegistryClientConfig {
  readonly registryOrigin?: string
  readonly retryPolicy?: RetryPolicy
  readonly fetchImpl?: typeof fetch
  readonly sleepImpl?: (ms: number) => Promise<void>
  readonly nowImpl?: () => number
}

export type PreflightResult =
  | { readonly kind: 'missing' }
  | { readonly kind: 'verified'; readonly integrity: string }

interface ResolvedRegistryClient {
  readonly registryOrigin: string
  readonly retryPolicy: RetryPolicy
  readonly fetchImpl: typeof fetch
  readonly sleepImpl: (ms: number) => Promise<void>
  readonly nowImpl: () => number
}

interface VerifiedMetadata {
  readonly tarballUrl: string
  readonly attestationsUrl: string
  readonly integrity: string
}

class RegistryVerificationError extends Error {
  readonly retryable: boolean

  constructor(message: string, retryable: boolean, options?: ErrorOptions) {
    super(message, options)
    this.name = 'RegistryVerificationError'
    this.retryable = retryable
  }
}

export function canonicalTarballUrl(registryOrigin: string, name: string, version: string): string {
  const slashIndex = name.indexOf('/')
  const baseName = slashIndex === -1 ? name : name.slice(slashIndex + 1)
  return `${registryOrigin}/${name}/-/${baseName}-${version}.tgz`
}

export function canonicalMetadataUrl(
  registryOrigin: string,
  name: string,
  version: string,
): string {
  return `${registryOrigin}/${encodePackageNameForPath(name)}/${version}`
}

export function canonicalNpmPurl(name: string, version: string): string {
  return `pkg:npm/${name.replace('@', '%40')}@${version}`
}

/**
 * Preflights a package before publish. Only HTTP 404 permits publication.
 * HTTP 200 requires full readback verification (metadata, tarball bytes, and SLSA v1 provenance)
 * with bounded retries for temporarily missing tarball or attestations.
 */
export async function preflightPackage(
  target: RegistryPackageTarget,
  expectation: ProvenanceExpectation,
  config: RegistryClientConfig = {},
): Promise<PreflightResult> {
  const client = resolveClient(config)
  const metadataUrl = canonicalMetadataUrl(client.registryOrigin, target.name, target.version)
  const response = await fetchSameOrigin(metadataUrl, 'application/json', client)
  if (response.status === HTTP_STATUS.notFound) {
    await cancelBody(response)
    return { kind: 'missing' }
  }
  if (response.status !== HTTP_STATUS.ok) {
    await cancelBody(response)
    throw new RegistryVerificationError(
      `${target.name}@${target.version} registry preflight returned HTTP ${response.status}.`,
      false,
    )
  }
  const initialMetadataText = await response.text()
  const verified = await verifyWithRetries(client, async (attempt) => {
    const metadataText =
      attempt === 0 ? initialMetadataText : await fetchMetadataText(target, client)
    return verifyReadbackOnce(target, expectation, metadataText, client)
  })
  return { kind: 'verified', integrity: verified.integrity }
}

/**
 * Verifies a published package on the npm registry with bounded retries for propagation lag.
 * Used by `release-tag` concurrently across all packages before any GitHub write.
 */
export async function verifyPublishedPackageOnRegistry(
  target: RegistryPackageTarget,
  expectation: ProvenanceExpectation,
  config: RegistryClientConfig = {},
): Promise<VerifiedMetadata> {
  const client = resolveClient(config)
  return verifyWithRetries(client, async () => {
    const metadataText = await fetchMetadataText(target, client)
    return verifyReadbackOnce(target, expectation, metadataText, client)
  })
}

function resolveClient(config: RegistryClientConfig): ResolvedRegistryClient {
  const registryOrigin = new URL(config.registryOrigin ?? NPM_REGISTRY_ORIGIN).origin
  return {
    registryOrigin,
    retryPolicy: config.retryPolicy ?? DEFAULT_RETRY_POLICY,
    fetchImpl: config.fetchImpl ?? fetch,
    sleepImpl: config.sleepImpl ?? defaultSleep,
    nowImpl: config.nowImpl ?? Date.now,
  }
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

function encodePackageNameForPath(name: string): string {
  return name.replace('/', '%2f')
}

async function verifyWithRetries<T>(
  client: ResolvedRegistryClient,
  step: (attempt: number) => Promise<T>,
): Promise<T> {
  const deadline = client.nowImpl() + client.retryPolicy.timeoutMs
  let delay = client.retryPolicy.initialDelayMs
  for (let attempt = 0; ; attempt += 1) {
    const outcome = await attemptStep(step, attempt)
    if (outcome.ok) return outcome.value
    const remaining = deadline - client.nowImpl()
    if (remaining <= 0) {
      throw new RegistryVerificationError(
        `Timed out waiting for npm registry verification: ${outcome.error.message}`,
        false,
        { cause: outcome.error },
      )
    }
    await client.sleepImpl(Math.min(delay, remaining))
    delay = Math.min(delay * 2, client.retryPolicy.maxDelayMs)
  }
}

async function attemptStep<T>(
  step: (attempt: number) => Promise<T>,
  attempt: number,
): Promise<
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RegistryVerificationError }
> {
  try {
    return { ok: true, value: await step(attempt) }
  } catch (error) {
    if (error instanceof RegistryVerificationError && error.retryable) {
      return { ok: false, error }
    }
    throw error
  }
}

async function fetchMetadataText(
  target: RegistryPackageTarget,
  client: ResolvedRegistryClient,
): Promise<string> {
  const url = canonicalMetadataUrl(client.registryOrigin, target.name, target.version)
  const response = await fetchSameOrigin(url, 'application/json', client)
  if (response.status === HTTP_STATUS.ok) {
    return response.text()
  }
  await cancelBody(response)
  const retryable = isRetryableStatus(response.status)
  throw new RegistryVerificationError(
    `${target.name}@${target.version} metadata request returned HTTP ${response.status}.`,
    retryable,
  )
}

async function verifyReadbackOnce(
  target: RegistryPackageTarget,
  expectation: ProvenanceExpectation,
  metadataText: string,
  client: ResolvedRegistryClient,
): Promise<VerifiedMetadata> {
  const label = `${target.name}@${target.version}`
  const metadata = parseMetadataDocument(metadataText, label)
  const verifiedMeta = validateMetadataFields(metadata, target, expectation, client.registryOrigin)
  await verifyTarballBytes(verifiedMeta.tarballUrl, target, client)
  await verifyProvenanceAttestation(verifiedMeta.attestationsUrl, target, expectation, client)
  return verifiedMeta
}

function parseMetadataDocument(metadataText: string, label: string): Record<string, unknown> {
  try {
    return parseStrictJsonObject(metadataText, `${label} registry metadata`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new RegistryVerificationError(message, false, { cause: error })
  }
}

function validateMetadataFields(
  metadata: Record<string, unknown>,
  target: RegistryPackageTarget,
  expectation: ProvenanceExpectation,
  registryOrigin: string,
): VerifiedMetadata {
  const label = `${target.name}@${target.version} registry metadata`
  if (metadata.name !== target.name || metadata.version !== target.version) {
    throw new RegistryVerificationError(
      `${label} identity mismatch: got ${String(metadata.name)}@${String(metadata.version)}.`,
      false,
    )
  }
  validateRegistryGitHead(metadata.gitHead, target, expectation.commit, label)
  const dist = metadata.dist
  if (!isRecord(dist)) {
    throw new RegistryVerificationError(`${label} is missing dist object.`, false)
  }
  const tarballUrl = validateDistTarball(dist.tarball, target, registryOrigin, label)
  const integrity = validateDistIntegrity(dist.integrity, target, label)
  const attestationsUrl = validateAttestationsUrl(dist.attestations, target, registryOrigin, label)
  return { tarballUrl, attestationsUrl, integrity }
}

function validateRegistryGitHead(
  gitHead: unknown,
  target: RegistryPackageTarget,
  expectedCommit: string,
  label: string,
): void {
  if (target.requireGitHead && gitHead !== expectedCommit) {
    throw new RegistryVerificationError(
      `${label} gitHead must be "${expectedCommit}", got ${JSON.stringify(gitHead)}.`,
      false,
    )
  }
  if (!target.requireGitHead && gitHead !== undefined && gitHead !== expectedCommit) {
    throw new RegistryVerificationError(
      `${label} gitHead ${JSON.stringify(gitHead)} does not match expected commit "${expectedCommit}".`,
      false,
    )
  }
}

function validateDistTarball(
  rawTarballUrl: unknown,
  target: RegistryPackageTarget,
  registryOrigin: string,
  label: string,
): string {
  const expectedUrl = canonicalTarballUrl(registryOrigin, target.name, target.version)
  if (rawTarballUrl !== expectedUrl) {
    throw new RegistryVerificationError(
      `${label} dist.tarball must be "${expectedUrl}", got ${JSON.stringify(rawTarballUrl)}.`,
      false,
    )
  }
  return expectedUrl
}

function validateDistIntegrity(
  rawIntegrity: unknown,
  target: RegistryPackageTarget,
  label: string,
): string {
  if (typeof rawIntegrity !== 'string') {
    throw new RegistryVerificationError(`${label} is missing dist.integrity.`, false)
  }
  let registrySha512: string
  try {
    registrySha512 = integrityToSha512Hex(rawIntegrity, label)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new RegistryVerificationError(message, false, { cause: error })
  }
  if (registrySha512 !== target.sha512 || rawIntegrity !== target.integrity) {
    throw new RegistryVerificationError(
      `${label} dist.integrity does not match packed SHA-512 digest.`,
      false,
    )
  }
  return rawIntegrity
}

function validateAttestationsUrl(
  rawAttestations: unknown,
  target: RegistryPackageTarget,
  registryOrigin: string,
  label: string,
): string {
  if (
    !isRecord(rawAttestations) ||
    typeof rawAttestations.url !== 'string' ||
    rawAttestations.url === ''
  ) {
    throw new RegistryVerificationError(`${label} is missing dist.attestations.url.`, true)
  }
  let parsed: URL
  try {
    parsed = new URL(rawAttestations.url)
  } catch {
    throw new RegistryVerificationError(`${label} has malformed dist.attestations.url.`, false)
  }
  const encodedLower = encodePackageNameForPath(target.name)
  const encodedUpper = target.name.replace('/', '%2F')
  const expectedLower = `/-/npm/v1/attestations/${encodedLower}@${target.version}`
  const expectedUpper = `/-/npm/v1/attestations/${encodedUpper}@${target.version}`
  const validPath = parsed.pathname === expectedLower || parsed.pathname === expectedUpper
  if (
    parsed.origin !== registryOrigin ||
    !validPath ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new RegistryVerificationError(
      `${label} dist.attestations.url "${rawAttestations.url}" is not the canonical registry endpoint.`,
      false,
    )
  }
  return rawAttestations.url
}

async function verifyTarballBytes(
  tarballUrl: string,
  target: RegistryPackageTarget,
  client: ResolvedRegistryClient,
): Promise<void> {
  const response = await fetchSameOrigin(tarballUrl, 'application/octet-stream', client)
  if (response.status !== HTTP_STATUS.ok) {
    await cancelBody(response)
    throw new RegistryVerificationError(
      `${target.name}@${target.version} tarball download returned HTTP ${response.status}.`,
      isRetryableStatus(response.status),
    )
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  const actualSha256 = createHash(HASH_ALGORITHM.sha256).update(bytes).digest('hex')
  const actualSha512 = createHash(HASH_ALGORITHM.sha512).update(bytes).digest('hex')
  if (actualSha256 !== target.sha256 || actualSha512 !== target.sha512) {
    throw new RegistryVerificationError(
      `${target.name}@${target.version} published tarball bytes do not match packed digests.`,
      false,
    )
  }
}

async function verifyProvenanceAttestation(
  attestationsUrl: string,
  target: RegistryPackageTarget,
  expectation: ProvenanceExpectation,
  client: ResolvedRegistryClient,
): Promise<void> {
  const label = `${target.name}@${target.version} attestations`
  const response = await fetchSameOrigin(attestationsUrl, 'application/json', client)
  if (response.status !== HTTP_STATUS.ok) {
    await cancelBody(response)
    throw new RegistryVerificationError(
      `${label} request returned HTTP ${response.status}.`,
      isRetryableStatus(response.status),
    )
  }
  const body = parseAttestationBody(await response.text(), label)
  const payload = extractSingleSlsaPayload(body, label)
  const statement = parseSlsaStatement(payload, label)
  validateSlsaStatement(statement, target, expectation, label)
}

function parseAttestationBody(text: string, label: string): Record<string, unknown> {
  try {
    return parseStrictJsonObject(text, label)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new RegistryVerificationError(message, false, { cause: error })
  }
}

function extractSingleSlsaPayload(body: Record<string, unknown>, label: string): string {
  const list = body.attestations
  if (!Array.isArray(list)) {
    throw new RegistryVerificationError(`${label} response is missing attestations array.`, false)
  }
  const slsaEntries = list.filter(
    (entry) => isRecord(entry) && entry.predicateType === SLSA_PROVENANCE_V1,
  )
  if (slsaEntries.length === 0) {
    throw new RegistryVerificationError(`${label} has no SLSA v1 provenance attestation yet.`, true)
  }
  if (slsaEntries.length > 1) {
    throw new RegistryVerificationError(
      `${label} must contain exactly one SLSA v1 provenance attestation, found ${slsaEntries.length}.`,
      false,
    )
  }
  const entry = slsaEntries[0]
  const bundle = isRecord(entry) ? entry.bundle : undefined
  const envelope = isRecord(bundle) ? bundle.dsseEnvelope : undefined
  if (!isRecord(envelope) || typeof envelope.payload !== 'string' || envelope.payload === '') {
    throw new RegistryVerificationError(
      `${label} SLSA bundle is missing dsseEnvelope.payload.`,
      false,
    )
  }
  return envelope.payload
}

function parseSlsaStatement(base64Payload: string, label: string): Record<string, unknown> {
  const decoded = Buffer.from(base64Payload, 'base64').toString('utf8')
  try {
    return parseStrictJsonObject(decoded, `${label} SLSA statement`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new RegistryVerificationError(message, false, { cause: error })
  }
}

function validateSlsaStatement(
  statement: Record<string, unknown>,
  target: RegistryPackageTarget,
  expectation: ProvenanceExpectation,
  label: string,
): void {
  if (statement._type !== IN_TOTO_STATEMENT_V1 || statement.predicateType !== SLSA_PROVENANCE_V1) {
    throw new RegistryVerificationError(
      `${label} has unexpected in-toto statement or predicateType.`,
      false,
    )
  }
  validateSlsaSubject(statement.subject, target, label)
  validateSlsaPredicate(statement.predicate, expectation, label)
}

function validateSlsaSubject(subject: unknown, target: RegistryPackageTarget, label: string): void {
  if (!Array.isArray(subject) || subject.length !== 1 || !isRecord(subject[0])) {
    throw new RegistryVerificationError(`${label} must have exactly one SLSA subject.`, false)
  }
  const item = subject[0]
  try {
    assertExactKeys(item, SUBJECT_KEYS, `${label} subject`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new RegistryVerificationError(message, false, { cause: error })
  }
  const expectedPurl = canonicalNpmPurl(target.name, target.version)
  if (item.name !== expectedPurl) {
    throw new RegistryVerificationError(
      `${label} subject "${String(item.name)}" does not match "${expectedPurl}".`,
      false,
    )
  }
  if (!isRecord(item.digest)) {
    throw new RegistryVerificationError(`${label} subject digest must be an object.`, false)
  }
  validateSlsaDigest(item.digest, target.sha512, label)
}

function validateSlsaDigest(
  digest: Record<string, unknown>,
  expectedSha512: string,
  label: string,
): void {
  try {
    assertExactKeys(digest, DIGEST_KEYS, `${label} subject.digest`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new RegistryVerificationError(message, false, { cause: error })
  }
  if (digest.sha512 !== expectedSha512) {
    throw new RegistryVerificationError(
      `${label} subject SHA-512 digest does not match packed tarball.`,
      false,
    )
  }
}

function validateSlsaPredicate(
  predicate: unknown,
  expectation: ProvenanceExpectation,
  label: string,
): void {
  const buildDef = isRecord(predicate) ? predicate.buildDefinition : undefined
  if (!isRecord(buildDef)) {
    throw new RegistryVerificationError(`${label} is missing predicate.buildDefinition.`, false)
  }
  validateWorkflowParameters(buildDef.externalParameters, expectation, label)
  validateResolvedSource(buildDef.resolvedDependencies, expectation, label)
}

function validateWorkflowParameters(
  externalParameters: unknown,
  expectation: ProvenanceExpectation,
  label: string,
): void {
  const workflow = isRecord(externalParameters) ? externalParameters.workflow : undefined
  if (!isRecord(workflow)) {
    throw new RegistryVerificationError(
      `${label} is missing buildDefinition.externalParameters.workflow.`,
      false,
    )
  }
  const expectedRepoUrl = `https://github.com/${expectation.repository}`
  if (workflow.repository !== expectedRepoUrl) {
    throw new RegistryVerificationError(
      `${label} workflow repository "${String(workflow.repository)}" does not match "${expectedRepoUrl}".`,
      false,
    )
  }
  if (workflow.path !== expectation.workflowPath || workflow.ref !== expectation.workflowRef) {
    throw new RegistryVerificationError(
      `${label} workflow "${String(workflow.path)}@${String(workflow.ref)}" does not match "${expectation.workflowPath}@${expectation.workflowRef}".`,
      false,
    )
  }
}

function validateResolvedSource(
  resolvedDependencies: unknown,
  expectation: ProvenanceExpectation,
  label: string,
): void {
  const source = Array.isArray(resolvedDependencies) ? resolvedDependencies[0] : undefined
  if (!isRecord(source) || !isRecord(source.digest)) {
    throw new RegistryVerificationError(
      `${label} is missing buildDefinition.resolvedDependencies[0].digest.`,
      false,
    )
  }
  const expectedUri = `git+https://github.com/${expectation.repository}@${expectation.workflowRef}`
  if (source.uri !== expectedUri) {
    throw new RegistryVerificationError(
      `${label} source URI "${String(source.uri)}" does not match "${expectedUri}".`,
      false,
    )
  }
  if (source.digest.gitCommit !== expectation.commit) {
    throw new RegistryVerificationError(
      `${label} provenance gitCommit "${String(source.digest.gitCommit)}" does not match expected "${expectation.commit}".`,
      false,
    )
  }
}

async function fetchSameOrigin(
  initialUrl: string,
  accept: string,
  client: ResolvedRegistryClient,
): Promise<Response> {
  let currentUrl = initialUrl
  for (let redirects = 0; redirects <= LIMITS.maxRedirects; redirects += 1) {
    assertSameOrigin(currentUrl, client.registryOrigin)
    const response = await executeFetch(currentUrl, accept, client)
    if (!REDIRECT_STATUSES.has(response.status)) {
      return response
    }
    const location = response.headers.get('location')
    await cancelBody(response)
    if (!location) {
      throw new RegistryVerificationError(
        `Redirect from "${currentUrl}" had no Location header.`,
        false,
      )
    }
    currentUrl = new URL(location, currentUrl).toString()
  }
  throw new RegistryVerificationError(`Too many redirects while fetching "${initialUrl}".`, false)
}

function assertSameOrigin(rawUrl: string, expectedOrigin: string): void {
  const parsed = new URL(rawUrl)
  if (parsed.origin !== expectedOrigin) {
    throw new RegistryVerificationError(
      `Refused request to "${rawUrl}": origin "${parsed.origin}" is outside "${expectedOrigin}".`,
      false,
    )
  }
}

async function executeFetch(
  url: string,
  accept: string,
  client: ResolvedRegistryClient,
): Promise<Response> {
  try {
    return await client.fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers: { Accept: accept },
      signal: AbortSignal.timeout(client.retryPolicy.requestTimeoutMs),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new RegistryVerificationError(`Network error fetching "${url}": ${message}`, true, {
      cause: error,
    })
  }
}

function isRetryableStatus(status: number): boolean {
  return (
    status === HTTP_STATUS.notFound ||
    status === HTTP_STATUS.requestTimeout ||
    status === HTTP_STATUS.tooManyRequests ||
    status >= HTTP_STATUS.serverErrorMin
  )
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // Ignore body cancellation errors on discarded responses.
  }
}
