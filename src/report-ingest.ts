import type { GateMetrics, GateRecord, GateStatus, ReportStatus } from './report.ts'

interface IngestGatePayload {
  readonly gate: string
  readonly status: GateStatus
  readonly exitCode: number
  readonly durationMs: number
  readonly timestamp: number
  readonly producerJob?: string
  readonly producerAttempt?: number
  readonly metrics?: GateMetrics
}

export interface IngestReportPayload {
  readonly schemaVersion: 1
  readonly reportSource: string
  readonly marker: string
  readonly status: ReportStatus
  readonly createdAt: number
  readonly gates: readonly IngestGatePayload[]
}

interface BuildIngestPayloadInput {
  readonly reportSource: string
  readonly marker: string
  readonly status: ReportStatus
  readonly gates: readonly GateRecord[]
}

interface IngestReportInput {
  readonly ingestUrl: string
  readonly audience?: string
  readonly token?: string
  readonly reportSource: string
  readonly marker: string
  readonly status: ReportStatus
  readonly gates: readonly GateRecord[]
  readonly env?: NodeJS.ProcessEnv
  readonly timeoutMs?: number
  readonly retryDelayMs?: number
  readonly writeStdout?: (text: string) => void
  readonly writeStderr?: (text: string) => void
}

type IngestOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly skipped: boolean; readonly reason: string }

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_RETRY_DELAY_MS = 250
const MAX_WARNING_DETAIL_CHARS = 240
const USER_AGENT = '@shaulavo/standards'
const LOCALHOST_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

/** Builds the structured v1 ingest payload, omitting free-text summary, excerpt, and details. */
export function buildIngestPayload(input: BuildIngestPayloadInput): IngestReportPayload {
  return {
    schemaVersion: 1,
    reportSource: input.reportSource,
    marker: input.marker,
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
  } catch (error) {
    return failWarn(writeStderr, false, describeError(error), secrets)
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
  const signal = AbortSignal.timeout(ctx.timeoutMs)

  const tokenResult = await resolveBearerToken(ctx, audience, signal)
  if (!tokenResult.ok) {
    return failWarn(ctx.writeStderr, tokenResult.skipped, tokenResult.reason, ctx.secrets)
  }

  const payload = buildIngestPayload({
    reportSource: ctx.input.reportSource,
    marker: ctx.input.marker,
    status: ctx.input.status,
    gates: ctx.input.gates,
  })
  const posted = await fetchWithRetry(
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
    { signal, timeoutMs: ctx.timeoutMs, retryDelayMs: ctx.retryDelayMs },
  )
  if (!posted.ok) {
    return failWarn(ctx.writeStderr, false, posted.detail, ctx.secrets)
  }
  await drainBodyQuietly(posted.response)
  const unit = payload.gates.length === 1 ? 'gate' : 'gates'
  ctx.writeStdout(
    `standards report: ingested ${payload.gates.length} ${unit} (${payload.reportSource}).\n`,
  )
  return { ok: true }
}

type TokenResult =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly skipped: boolean; readonly reason: string }

async function resolveBearerToken(
  ctx: ExecuteIngestContext,
  audience: string,
  signal: AbortSignal,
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
    tokenUrl.href,
    {
      method: 'GET',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${ctx.oidcRequestToken}`,
        'user-agent': USER_AGENT,
      },
    },
    { signal, timeoutMs: ctx.timeoutMs, retryDelayMs: ctx.retryDelayMs },
  )
  if (!fetched.ok) {
    return { ok: false, skipped: false, reason: `OIDC token request failed: ${fetched.detail}` }
  }
  return parseOidcTokenResponse(fetched.response, ctx.secrets)
}

async function parseOidcTokenResponse(response: Response, secrets: string[]): Promise<TokenResult> {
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
  } catch (error) {
    return {
      ok: false,
      skipped: false,
      reason: `invalid OIDC token JSON response: ${describeError(error)}`,
    }
  }
}

interface RetryConfig {
  readonly signal: AbortSignal
  readonly timeoutMs: number
  readonly retryDelayMs: number
}

type FetchResult =
  | { readonly ok: true; readonly response: Response }
  | { readonly ok: false; readonly detail: string }

async function fetchWithRetry(
  url: string,
  init: Omit<RequestInit, 'signal'>,
  config: RetryConfig,
): Promise<FetchResult> {
  const first = await attemptFetch(url, init, config.signal, config.timeoutMs)
  if (first.kind === 'ok') return { ok: true, response: first.response }
  if (!first.retryable || config.signal.aborted) return { ok: false, detail: first.detail }

  const waited = await sleepWithAbort(config.retryDelayMs, config.signal)
  if (!waited) return { ok: false, detail: `timed out after ${config.timeoutMs}ms` }

  const second = await attemptFetch(url, init, config.signal, config.timeoutMs)
  if (second.kind === 'ok') return { ok: true, response: second.response }
  return { ok: false, detail: second.detail }
}

type AttemptResult =
  | { readonly kind: 'ok'; readonly response: Response }
  | { readonly kind: 'error'; readonly detail: string; readonly retryable: boolean }

async function attemptFetch(
  url: string,
  init: Omit<RequestInit, 'signal'>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<AttemptResult> {
  try {
    const response = await fetch(url, { ...init, signal })
    if (response.ok) return { kind: 'ok', response }
    const detail = await describeHttpError(response)
    const retryable = response.status >= 500 && response.status < 600
    return { kind: 'error', detail, retryable }
  } catch (error) {
    if (signal.aborted) {
      return { kind: 'error', detail: `timed out after ${timeoutMs}ms`, retryable: false }
    }
    return { kind: 'error', detail: describeError(error), retryable: true }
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

function toIngestGate(record: GateRecord): IngestGatePayload {
  return {
    gate: record.gate,
    status: record.status,
    exitCode: record.exitCode,
    durationMs: record.durationMs,
    timestamp: record.timestamp,
    ...(record.producerJob !== undefined ? { producerJob: record.producerJob } : {}),
    ...(record.producerAttempt !== undefined ? { producerAttempt: record.producerAttempt } : {}),
    ...(record.metrics !== undefined ? { metrics: record.metrics } : {}),
  }
}

async function describeHttpError(response: Response): Promise<string> {
  const status = `HTTP ${response.status}`
  try {
    const payload: unknown = await response.json()
    const message = readErrorMessage(payload)
    if (message !== undefined) return `${status}: ${message}`
  } catch {
    await drainBodyQuietly(response)
  }
  return status
}

function readErrorMessage(payload: unknown): string | undefined {
  if (!isObjectRecord(payload)) return undefined
  if (typeof payload.message === 'string' && payload.message.trim() !== '') {
    return payload.message.trim()
  }
  if (typeof payload.error === 'string' && payload.error.trim() !== '') {
    return payload.error.trim()
  }
  return undefined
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
  let text = detail.replace(/(?:\r\n|\r|\n)+/g, ' ').trim()
  for (const secret of secrets) {
    if (secret !== '') text = text.replaceAll(secret, '[REDACTED]')
  }
  text = text.replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
  if (text.length <= MAX_WARNING_DETAIL_CHARS) return text
  return `${text.slice(0, MAX_WARNING_DETAIL_CHARS - 3).trimEnd()}...`
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
