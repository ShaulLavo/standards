import type { GateMetrics, GateRecord, GateStatus, ReportStatus } from './report.ts'
import type { TestMetrics } from './report-metrics.ts'
import { redactSecrets } from './report-warnings.ts'

interface IngestTestMetrics {
  readonly skipped?: number
  readonly todo?: number
  readonly retried?: number
}

interface IngestGateMetrics extends Omit<GateMetrics, 'tests'> {
  readonly tests?: IngestTestMetrics
}

interface IngestGatePayload {
  readonly gate: string
  readonly status: GateStatus
  readonly exitCode: number
  readonly durationMs: number
  readonly durationMeasured?: boolean
  readonly timestamp: number
  readonly producerJob?: string
  readonly producerAttempt?: number
  readonly metrics?: IngestGateMetrics
}

export interface IngestReportPayload {
  readonly schemaVersion: 1
  readonly reportSource: string
  readonly status: ReportStatus
  readonly createdAt: number
  readonly gates: readonly IngestGatePayload[]
}

interface BuildIngestPayloadInput {
  readonly reportSource: string
  readonly status: ReportStatus
  readonly gates: readonly GateRecord[]
}

interface IngestReportInput {
  readonly ingestUrl: string
  readonly audience?: string
  readonly token?: string
  readonly reportSource: string
  readonly status: ReportStatus
  readonly gates: readonly GateRecord[]
  readonly env?: NodeJS.ProcessEnv
  readonly timeoutMs?: number
  readonly retryDelayMs?: number
  readonly writeStdout?: (text: string) => void
  readonly writeStderr?: (text: string) => void
}

export type IngestOutcome =
  | { readonly ok: true; readonly baselineGateP50Ms?: Readonly<Record<string, number>> }
  | { readonly ok: false; readonly skipped: boolean; readonly reason: string }

type RequestStage = 'OIDC token request' | 'ingest POST'

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_RETRY_DELAY_MS = 250
const MAX_WARNING_DETAIL_CHARS = 240
const MAX_INGEST_RESPONSE_BYTES = 64 * 1024
const USER_AGENT = '@shaulavo/standards'
const LOCALHOST_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

/** Builds the structured v1 ingest payload, omitting free-text summary, excerpt, and details. */
export function buildIngestPayload(input: BuildIngestPayloadInput): IngestReportPayload {
  return {
    schemaVersion: 1,
    reportSource: input.reportSource,
    status: input.status,
    createdAt: earliestTimestamp(input.gates),
    gates: input.gates.map(toIngestGate),
  }
}

/**
 * Sends structured gate metrics to an HTTP ingest endpoint using either an explicit bearer token
 * or GitHub Actions OIDC token exchange. Always fails open with a single redacted stderr warning.
 */
export async function ingestReport(input: IngestReportInput): Promise<IngestOutcome> {
  const writeStdout = input.writeStdout ?? ((text: string) => process.stdout.write(text))
  const writeStderr = input.writeStderr ?? ((text: string) => process.stderr.write(text))
  const env = input.env ?? process.env
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const retryDelayMs = input.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
  const secrets: string[] = []
  const explicitToken = nonEmpty(input.token)
  if (explicitToken !== undefined) secrets.push(explicitToken)
  const oidcRequestToken = nonEmpty(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)
  if (oidcRequestToken !== undefined) secrets.push(oidcRequestToken)

  try {
    return await executeIngest({
      input,
      env,
      explicitToken,
      oidcRequestToken,
      timeoutMs,
      retryDelayMs,
      secrets,
      writeStdout,
      writeStderr,
    })
  } catch {
    return failWarn(writeStderr, false, 'unexpected internal error', secrets)
  }
}

interface ExecuteIngestContext {
  readonly input: IngestReportInput
  readonly env: NodeJS.ProcessEnv
  readonly explicitToken: string | undefined
  readonly oidcRequestToken: string | undefined
  readonly timeoutMs: number
  readonly retryDelayMs: number
  readonly secrets: string[]
  readonly writeStdout: (text: string) => void
  readonly writeStderr: (text: string) => void
}

async function executeIngest(ctx: ExecuteIngestContext): Promise<IngestOutcome> {
  const parsedUrl = validateHttpEndpoint(ctx.input.ingestUrl, 'ingest URL')
  if (!parsedUrl.ok) {
    return failWarn(ctx.writeStderr, true, parsedUrl.reason, ctx.secrets)
  }
  const audience = nonEmpty(ctx.input.audience) ?? parsedUrl.url.origin
  const budget: RequestBudget = {
    signal: AbortSignal.timeout(ctx.timeoutMs),
    timeoutMs: ctx.timeoutMs,
    retryDelayMs: ctx.retryDelayMs,
    retriesRemaining: 1,
  }

  const tokenResult = await resolveBearerToken(ctx, audience, budget)
  if (!tokenResult.ok) {
    return failWarn(ctx.writeStderr, tokenResult.skipped, tokenResult.reason, ctx.secrets)
  }

  const payload = buildIngestPayload({
    reportSource: ctx.input.reportSource,
    status: ctx.input.status,
    gates: ctx.input.gates,
  })
  const posted = await fetchWithRetry(
    'ingest POST',
    parsedUrl.url.href,
    {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${tokenResult.token}`,
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
      },
      body: JSON.stringify(payload),
    },
    budget,
  )
  if (!posted.ok) {
    return failWarn(ctx.writeStderr, false, posted.detail, ctx.secrets)
  }
  const baselineGateP50Ms = await parseIngestBaselinesQuietly(posted.response)
  const unit = payload.gates.length === 1 ? 'gate' : 'gates'
  ctx.writeStdout(
    `standards report: ingested ${payload.gates.length} ${unit} (${payload.reportSource}).\n`,
  )
  return {
    ok: true,
    ...(baselineGateP50Ms !== undefined ? { baselineGateP50Ms } : {}),
  }
}

type TokenResult =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly skipped: boolean; readonly reason: string }

async function resolveBearerToken(
  ctx: ExecuteIngestContext,
  audience: string,
  budget: RequestBudget,
): Promise<TokenResult> {
  if (ctx.explicitToken !== undefined) {
    return { ok: true, token: ctx.explicitToken }
  }
  const requestUrlRaw = nonEmpty(ctx.env.ACTIONS_ID_TOKEN_REQUEST_URL)
  if (requestUrlRaw === undefined || ctx.oidcRequestToken === undefined) {
    return {
      ok: false,
      skipped: true,
      reason: 'missing GitHub Actions OIDC environment variables',
    }
  }
  const parsedOidc = validateHttpEndpoint(requestUrlRaw, 'ACTIONS_ID_TOKEN_REQUEST_URL')
  if (!parsedOidc.ok) {
    return { ok: false, skipped: true, reason: parsedOidc.reason }
  }
  if (parsedOidc.url.search !== '') ctx.secrets.push(parsedOidc.url.search)
  const tokenUrl = new URL(parsedOidc.url.href)
  tokenUrl.searchParams.set('audience', audience)
  const fetched = await fetchWithRetry(
    'OIDC token request',
    tokenUrl.href,
    {
      method: 'GET',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${ctx.oidcRequestToken}`,
        'user-agent': USER_AGENT,
      },
    },
    budget,
  )
  if (!fetched.ok) {
    return { ok: false, skipped: false, reason: fetched.detail }
  }
  return parseOidcTokenResponse(fetched.response, ctx.secrets, budget.signal, budget.timeoutMs)
}

async function parseOidcTokenResponse(
  response: Response,
  secrets: string[],
  signal: AbortSignal,
  timeoutMs: number,
): Promise<TokenResult> {
  try {
    const body: unknown = await response.json()
    if (!isObjectRecord(body) || typeof body.value !== 'string' || body.value.trim() === '') {
      return {
        ok: false,
        skipped: false,
        reason: 'OIDC token response missing non-empty string "value"',
      }
    }
    const token = body.value.trim()
    secrets.push(token)
    return { ok: true, token }
  } catch {
    if (signal.aborted) {
      return {
        ok: false,
        skipped: false,
        reason: `OIDC token request timed out after ${timeoutMs}ms`,
      }
    }
    return {
      ok: false,
      skipped: false,
      reason: 'OIDC token response is not valid JSON',
    }
  }
}

interface RequestBudget {
  readonly signal: AbortSignal
  readonly timeoutMs: number
  readonly retryDelayMs: number
  retriesRemaining: number
}

type FetchResult =
  | { readonly ok: true; readonly response: Response }
  | { readonly ok: false; readonly detail: string }

async function fetchWithRetry(
  stage: RequestStage,
  url: string,
  init: Omit<RequestInit, 'signal' | 'redirect'>,
  budget: RequestBudget,
): Promise<FetchResult> {
  const first = await attemptFetch(stage, url, init, budget.signal, budget.timeoutMs)
  if (first.kind === 'ok') return { ok: true, response: first.response }
  if (!first.retryable || budget.retriesRemaining <= 0 || budget.signal.aborted) {
    return { ok: false, detail: first.detail }
  }

  budget.retriesRemaining -= 1
  const waited = await sleepWithAbort(budget.retryDelayMs, budget.signal)
  if (!waited) return { ok: false, detail: `${stage} timed out after ${budget.timeoutMs}ms` }

  const second = await attemptFetch(stage, url, init, budget.signal, budget.timeoutMs)
  if (second.kind === 'ok') return { ok: true, response: second.response }
  return { ok: false, detail: second.detail }
}

type AttemptResult =
  | { readonly kind: 'ok'; readonly response: Response }
  | { readonly kind: 'error'; readonly detail: string; readonly retryable: boolean }

async function attemptFetch(
  stage: RequestStage,
  url: string,
  init: Omit<RequestInit, 'signal' | 'redirect'>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<AttemptResult> {
  try {
    const response = await fetch(url, { ...init, redirect: 'manual', signal })
    if (response.ok) return { kind: 'ok', response }
    await drainBodyQuietly(response)
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      const statusSuffix = response.status > 0 ? ` (HTTP ${response.status})` : ''
      return { kind: 'error', detail: `${stage} redirect refused${statusSuffix}`, retryable: false }
    }
    const retryable = response.status >= 500 && response.status < 600
    return { kind: 'error', detail: `${stage} failed (HTTP ${response.status})`, retryable }
  } catch {
    if (signal.aborted) {
      return { kind: 'error', detail: `${stage} timed out after ${timeoutMs}ms`, retryable: false }
    }
    return { kind: 'error', detail: `${stage} failed (network error)`, retryable: true }
  }
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(true)
  return new Promise((resolveSleep) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolveSleep(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolveSleep(true)
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function validateHttpEndpoint(
  raw: string,
  label: string,
): { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly reason: string } {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return { ok: false, reason: `invalid ${label}` }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: `${label} must not contain credentials` }
  }
  if (parsed.protocol === 'https:') {
    return { ok: true, url: parsed }
  }
  if (parsed.protocol === 'http:' && LOCALHOST_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: true, url: parsed }
  }
  return {
    ok: false,
    reason: `${label} must use https:// (or http://127.0.0.1 / http://localhost for local testing)`,
  }
}

function earliestTimestamp(gates: readonly GateRecord[]): number {
  const first = gates[0]
  if (first === undefined) return Date.now()
  let earliest = first.timestamp
  for (let index = 1; index < gates.length; index += 1) {
    const current = gates[index]
    if (current !== undefined && current.timestamp < earliest) {
      earliest = current.timestamp
    }
  }
  return earliest
}

function projectIngestTests(tests: TestMetrics | undefined): IngestTestMetrics | undefined {
  if (tests === undefined) return undefined
  const out: IngestTestMetrics = {
    ...(tests.skipped !== undefined ? { skipped: tests.skipped } : {}),
    ...(tests.todo !== undefined ? { todo: tests.todo } : {}),
    ...(tests.retried !== undefined ? { retried: tests.retried } : {}),
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function projectIngestMetrics(metrics: GateMetrics | undefined): IngestGateMetrics | undefined {
  if (metrics === undefined) return undefined
  const tests = projectIngestTests(metrics.tests)
  const projected: IngestGateMetrics = {
    ...(metrics.inputs !== undefined ? { inputs: metrics.inputs } : {}),
    ...(metrics.unit !== undefined ? { unit: metrics.unit } : {}),
    ...(metrics.findings !== undefined ? { findings: metrics.findings } : {}),
    ...(metrics.baselineAllowed !== undefined ? { baselineAllowed: metrics.baselineAllowed } : {}),
    ...(metrics.suppressions !== undefined ? { suppressions: metrics.suppressions } : {}),
    ...(metrics.warnings !== undefined ? { warnings: metrics.warnings } : {}),
    ...(tests !== undefined ? { tests } : {}),
    ...(metrics.cache !== undefined ? { cache: metrics.cache } : {}),
    ...(metrics.complexity !== undefined ? { complexity: metrics.complexity } : {}),
    ...(metrics.hotspots !== undefined ? { hotspots: metrics.hotspots } : {}),
    ...(metrics.artifacts !== undefined ? { artifacts: metrics.artifacts } : {}),
  }
  return Object.keys(projected).length > 0 ? projected : undefined
}

function toIngestGate(record: GateRecord): IngestGatePayload {
  const metrics = projectIngestMetrics(record.metrics)
  return {
    gate: record.gate,
    status: record.status,
    exitCode: record.exitCode,
    durationMs: record.durationMs,
    ...(record.durationMeasured === false ? { durationMeasured: false } : {}),
    timestamp: record.timestamp,
    ...(record.producerJob !== undefined ? { producerJob: record.producerJob } : {}),
    ...(record.producerAttempt !== undefined ? { producerAttempt: record.producerAttempt } : {}),
    ...(metrics !== undefined ? { metrics } : {}),
  }
}

async function parseIngestBaselinesQuietly(
  response: Response,
): Promise<Readonly<Record<string, number>> | undefined> {
  try {
    const rawText = await readBoundedText(response, MAX_INGEST_RESPONSE_BYTES)
    if (rawText === undefined || rawText.trim() === '') return undefined
    const parsed: unknown = JSON.parse(rawText)
    if (!isObjectRecord(parsed) || !isObjectRecord(parsed.baselineGateP50Ms)) return undefined
    return parseBaselineMap(parsed.baselineGateP50Ms)
  } catch {
    return undefined
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string | undefined> {
  const reader = response.body?.getReader()
  if (reader === undefined) return undefined
  const collected = await collectBoundedChunks(reader, maxBytes)
  if (collected === undefined) return undefined
  const merged = new Uint8Array(collected.totalBytes)
  let offset = 0
  for (const chunk of collected.chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf8').decode(merged)
}

interface ByteReader {
  read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array }>
  cancel(): Promise<void>
}

async function collectBoundedChunks(
  reader: ByteReader,
  maxBytes: number,
): Promise<{ readonly chunks: readonly Uint8Array[]; readonly totalBytes: number } | undefined> {
  try {
    return await drainReaderBounded(reader, maxBytes)
  } catch {
    return undefined
  }
}

async function drainReaderBounded(
  reader: ByteReader,
  maxBytes: number,
): Promise<{ readonly chunks: readonly Uint8Array[]; readonly totalBytes: number } | undefined> {
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return { chunks, totalBytes }
    if (value === undefined) continue
    totalBytes += value.byteLength
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => {})
      return undefined
    }
    chunks.push(value)
  }
}

function parseBaselineMap(
  raw: Record<string, unknown>,
): Readonly<Record<string, number>> | undefined {
  const out = Object.create(null) as Record<string, number>
  let count = 0
  for (const [gate, value] of Object.entries(raw)) {
    if (gate.trim() === '') continue
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue
    Object.defineProperty(out, gate, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    })
    count += 1
  }
  return count > 0 ? out : undefined
}

async function drainBodyQuietly(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // Ignore stream cancellation errors on teardown.
  }
}

function failWarn(
  writeStderr: (text: string) => void,
  skipped: boolean,
  detail: string,
  secrets: readonly string[],
): IngestOutcome {
  const safeDetail = sanitizeWarningDetail(detail, secrets)
  const prefix = skipped ? 'skipping metrics ingest' : 'metrics ingest failed'
  writeStderr(`standards report: warning: ${prefix} (${safeDetail}); continuing.\n`)
  return { ok: false, skipped, reason: safeDetail }
}

function sanitizeWarningDetail(detail: string, secrets: readonly string[]): string {
  const text = redactSecrets(detail.replace(/(?:\r\n|\r|\n)+/g, ' ').trim(), secrets)
  if (text.length <= MAX_WARNING_DETAIL_CHARS) return text
  return `${text.slice(0, MAX_WARNING_DETAIL_CHARS - 3).trimEnd()}...`
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
