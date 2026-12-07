import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { isRecord } from '../files.ts'
import { EXIT, GateError } from '../gate.ts'
import { runProcess, type RunProcessOptions } from '../package.ts'
import { escapeTableCell, recordGateNote } from '../report.ts'

type AuditEcosystem = 'bun' | 'cargo' | 'go'
type AuditSeverity = 'critical' | 'high' | 'moderate' | 'low' | 'unknown'
type SeverityThreshold = 'critical' | 'high' | 'moderate' | 'low'

interface AuditAdvisory {
  readonly ecosystem: AuditEcosystem
  readonly id: string
  readonly pkg: string
  readonly severity: AuditSeverity
  readonly title: string
}

interface EcosystemOutcome {
  readonly ecosystem: AuditEcosystem
  readonly status: 'scanned' | 'skipped_missing_tool' | 'unavailable'
  readonly advisories: readonly AuditAdvisory[]
  readonly reason?: string
}

const VALID_ECOSYSTEMS = new Set<string>(['bun', 'cargo', 'go'])
const VALID_THRESHOLDS = new Set<string>(['critical', 'high', 'moderate', 'low'])
const SEVERITY_RANK: Readonly<Record<SeverityThreshold, number>> = {
  low: 1,
  moderate: 2,
  high: 3,
  critical: 4,
}
const MAX_ADVISORY_ROWS = 50
const DEFAULT_AUDIT_TIMEOUT_MS = 60_000
const DEFAULT_AUDIT_MAX_BYTES = 4 * 1024 * 1024

const USAGE =
  'usage: standards audit [--fail-on <critical|high|moderate|low>] [--eco <bun|cargo|go>]...'

interface AuditOptions {
  readonly failOn?: SeverityThreshold
  readonly ecosystems: readonly AuditEcosystem[]
  readonly explicitEcosystems: boolean
}

/**
 * `standards audit`: runs off-the-shelf dependency vulnerability scanners (`bun audit`,
 * `cargo audit`, `govulncheck`) for detected lockfiles. Non-blocking advisory row by default;
 * pass `--fail-on <level>` to fail closed on scanner errors and fail with exit 1 on advisories.
 */
export async function audit(
  cwd: string,
  args: readonly string[],
  processOptions: RunProcessOptions = {
    timeoutMs: DEFAULT_AUDIT_TIMEOUT_MS,
    maxOutputBytes: DEFAULT_AUDIT_MAX_BYTES,
  },
): Promise<number> {
  const options = parseAuditArgs(cwd, args)
  const threshold: SeverityThreshold = options.failOn ?? 'high'
  const blocking = options.failOn !== undefined

  const outcomes: EcosystemOutcome[] = []
  for (const ecosystem of options.ecosystems) {
    const outcome = await runEcosystemAudit(cwd, ecosystem, threshold, processOptions)
    if (
      outcome.status !== 'scanned' &&
      (blocking || (options.explicitEcosystems && outcome.status === 'skipped_missing_tool'))
    ) {
      throw new GateError(`${ecosystem} audit failed: ${outcome.reason ?? 'scanner unavailable'}.`)
    }
    outcomes.push(outcome)
  }

  return emitAuditVerdict(outcomes, threshold, blocking)
}

function parseAuditArgs(cwd: string, args: readonly string[]): AuditOptions {
  let parsed: ReturnType<
    typeof parseArgs<{
      options: {
        'fail-on': { type: 'string' }
        eco: { type: 'string'; multiple: true }
      }
      allowPositionals: false
      strict: true
    }>
  >
  try {
    parsed = parseArgs({
      args: Array.from(args),
      options: {
        'fail-on': { type: 'string' },
        eco: { type: 'string', multiple: true },
      },
      allowPositionals: false,
      strict: true,
    })
  } catch (error) {
    throw new GateError(`${error instanceof Error ? error.message : String(error)}: ${USAGE}.`)
  }

  const rawFailOn = parsed.values['fail-on']
  if (rawFailOn !== undefined && !VALID_THRESHOLDS.has(rawFailOn)) {
    throw new GateError(
      `invalid --fail-on "${rawFailOn}": expected critical, high, moderate, or low.`,
    )
  }
  const failOn = rawFailOn as SeverityThreshold | undefined
  const rawEcos = parsed.values.eco ?? []
  if (rawEcos.length > 0) {
    const ecosystems = parseExplicitEcosystems(cwd, rawEcos)
    return { failOn, ecosystems, explicitEcosystems: true }
  }
  const detected = detectEcosystems(cwd)
  if (detected.length === 0) {
    throw new GateError('no supported lockfile found (bun.lock, bun.lockb, Cargo.lock, go.mod).')
  }
  return { failOn, ecosystems: detected, explicitEcosystems: false }
}

function parseExplicitEcosystems(
  cwd: string,
  rawEcos: readonly string[],
): readonly AuditEcosystem[] {
  const unique = new Set<AuditEcosystem>()
  for (const raw of rawEcos) {
    if (!VALID_ECOSYSTEMS.has(raw)) {
      throw new GateError(`invalid --eco "${raw}": expected bun, cargo, or go.`)
    }
    const eco = raw as AuditEcosystem
    requireLockfile(cwd, eco)
    unique.add(eco)
  }
  return Array.from(unique)
}

function detectEcosystems(cwd: string): readonly AuditEcosystem[] {
  const found: AuditEcosystem[] = []
  if (existsSync(join(cwd, 'bun.lock')) || existsSync(join(cwd, 'bun.lockb'))) found.push('bun')
  if (existsSync(join(cwd, 'Cargo.lock'))) found.push('cargo')
  if (existsSync(join(cwd, 'go.mod'))) found.push('go')
  return found
}

function requireLockfile(cwd: string, ecosystem: AuditEcosystem): void {
  if (ecosystem === 'bun') {
    if (existsSync(join(cwd, 'bun.lock')) || existsSync(join(cwd, 'bun.lockb'))) return
    throw new GateError('bun audit requires bun.lock or bun.lockb in the working directory.')
  }
  if (ecosystem === 'cargo') {
    if (existsSync(join(cwd, 'Cargo.lock'))) return
    throw new GateError('cargo audit requires Cargo.lock in the working directory.')
  }
  if (!existsSync(join(cwd, 'go.mod'))) {
    throw new GateError('go audit requires go.mod in the working directory.')
  }
}

async function runEcosystemAudit(
  cwd: string,
  ecosystem: AuditEcosystem,
  threshold: SeverityThreshold,
  processOptions: RunProcessOptions,
): Promise<EcosystemOutcome> {
  if (ecosystem === 'bun') return runBunAudit(cwd, threshold, processOptions)
  if (ecosystem === 'cargo') return runCargoAudit(cwd, threshold, processOptions)
  return runGoAudit(cwd, threshold, processOptions)
}

async function runBunAudit(
  cwd: string,
  threshold: SeverityThreshold,
  processOptions: RunProcessOptions,
): Promise<EcosystemOutcome> {
  const run = await tryRunAuditProcess('bun audit', 'bun', ['audit', '--json'], cwd, processOptions)
  if (!run.ok) return { ecosystem: 'bun', status: run.status, advisories: [], reason: run.reason }
  if (run.value.exitCode !== 0 && run.value.exitCode !== 1) {
    return {
      ecosystem: 'bun',
      status: 'unavailable',
      advisories: [],
      reason: firstLineOrExit(run.value.stderr, run.value.exitCode),
    }
  }
  const parsed = parseBunAuditJson(run.value.stdout)
  if (!parsed.ok) {
    return { ecosystem: 'bun', status: 'unavailable', advisories: [], reason: parsed.reason }
  }
  return {
    ecosystem: 'bun',
    status: 'scanned',
    advisories: filterAndDedupeAdvisories(parsed.advisories, threshold),
  }
}

async function runCargoAudit(
  cwd: string,
  threshold: SeverityThreshold,
  processOptions: RunProcessOptions,
): Promise<EcosystemOutcome> {
  const run = await tryRunAuditProcess(
    'cargo audit',
    'cargo',
    ['audit', '--json'],
    cwd,
    processOptions,
  )
  if (!run.ok) return { ecosystem: 'cargo', status: run.status, advisories: [], reason: run.reason }
  if (isCargoSubcommandMissing(run.value.exitCode, run.value.stderr)) {
    return {
      ecosystem: 'cargo',
      status: 'skipped_missing_tool',
      advisories: [],
      reason: 'cargo-audit is not installed',
    }
  }
  if (run.value.exitCode !== 0 && run.value.exitCode !== 1) {
    return {
      ecosystem: 'cargo',
      status: 'unavailable',
      advisories: [],
      reason: firstLineOrExit(run.value.stderr, run.value.exitCode),
    }
  }
  const parsed = parseCargoAuditJson(run.value.stdout)
  if (!parsed.ok) {
    return { ecosystem: 'cargo', status: 'unavailable', advisories: [], reason: parsed.reason }
  }
  return {
    ecosystem: 'cargo',
    status: 'scanned',
    advisories: filterAndDedupeAdvisories(parsed.advisories, threshold),
  }
}

async function runGoAudit(
  cwd: string,
  threshold: SeverityThreshold,
  processOptions: RunProcessOptions,
): Promise<EcosystemOutcome> {
  const run = await tryRunAuditProcess(
    'govulncheck',
    'govulncheck',
    ['-json', './...'],
    cwd,
    processOptions,
  )
  if (!run.ok) return { ecosystem: 'go', status: run.status, advisories: [], reason: run.reason }
  if (run.value.exitCode !== 0 && run.value.exitCode !== 3) {
    return {
      ecosystem: 'go',
      status: 'unavailable',
      advisories: [],
      reason: firstLineOrExit(run.value.stderr, run.value.exitCode),
    }
  }
  const parsed = parseGovulncheckJson(run.value.stdout)
  if (!parsed.ok) {
    return { ecosystem: 'go', status: 'unavailable', advisories: [], reason: parsed.reason }
  }
  return {
    ecosystem: 'go',
    status: 'scanned',
    advisories: filterAndDedupeAdvisories(parsed.advisories, threshold),
  }
}

async function tryRunAuditProcess(
  label: string,
  command: string,
  args: readonly string[],
  cwd: string,
  processOptions: RunProcessOptions,
): Promise<
  | { readonly ok: true; readonly value: Awaited<ReturnType<typeof runProcess>> }
  | {
      readonly ok: false
      readonly status: 'skipped_missing_tool' | 'unavailable'
      readonly reason: string
    }
> {
  try {
    const value = await runProcess(label, command, args, cwd, undefined, processOptions)
    return { ok: true, value }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const missing = /\bENOENT\b/.test(reason)
    return {
      ok: false,
      status: missing ? 'skipped_missing_tool' : 'unavailable',
      reason,
    }
  }
}

function isCargoSubcommandMissing(exitCode: number, stderr: string): boolean {
  return exitCode !== 0 && /no such command:\s*`?audit`?/i.test(stderr)
}

function firstLineOrExit(stderr: string, exitCode: number): string {
  const first = stderr.trim().split(/\r?\n/, 1)[0]?.trim()
  return first !== undefined && first !== '' ? first : `exited with code ${exitCode}`
}

type ParseAdvisoriesResult =
  | { readonly ok: true; readonly advisories: readonly AuditAdvisory[] }
  | { readonly ok: false; readonly reason: string }

/** Parses `bun audit --json` output (`Record<packageName, Advisory[]>`). */
export function parseBunAuditJson(stdout: string): ParseAdvisoriesResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch (error) {
    return {
      ok: false,
      reason: `malformed bun audit JSON: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!isRecord(parsed)) {
    return { ok: false, reason: 'malformed bun audit JSON: expected object' }
  }
  const advisories: AuditAdvisory[] = []
  for (const [pkg, items] of Object.entries(parsed)) {
    const parsedItems = parseBunPackageAdvisories(pkg, items)
    if (!parsedItems.ok) return parsedItems
    for (const adv of parsedItems.advisories) advisories.push(adv)
  }
  return { ok: true, advisories }
}

function parseBunPackageAdvisories(pkg: string, items: unknown): ParseAdvisoriesResult {
  if (!Array.isArray(items)) {
    return { ok: false, reason: `malformed bun audit JSON: expected array for "${pkg}"` }
  }
  const advisories: AuditAdvisory[] = []
  for (const item of items) {
    if (!isRecord(item)) {
      return { ok: false, reason: `malformed bun audit advisory for "${pkg}"` }
    }
    const id = item.id !== undefined ? String(item.id) : ''
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    const severity = normalizeSeverity(item.severity)
    if (id === '' || title === '') {
      return { ok: false, reason: `malformed bun audit advisory fields for "${pkg}"` }
    }
    advisories.push({ ecosystem: 'bun', id, pkg, severity, title })
  }
  return { ok: true, advisories }
}

/** Parses `cargo audit --json` output (`vulnerabilities.list`). */
export function parseCargoAuditJson(stdout: string): ParseAdvisoriesResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch (error) {
    return {
      ok: false,
      reason: `malformed cargo audit JSON: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!isRecord(parsed) || !isRecord(parsed.vulnerabilities)) {
    return { ok: false, reason: 'malformed cargo audit JSON: missing vulnerabilities object' }
  }
  const list = parsed.vulnerabilities.list
  if (!Array.isArray(list)) {
    return {
      ok: false,
      reason: 'malformed cargo audit JSON: vulnerabilities.list must be an array',
    }
  }
  const advisories: AuditAdvisory[] = []
  for (const entry of list) {
    if (!isRecord(entry) || !isRecord(entry.advisory)) {
      return { ok: false, reason: 'malformed cargo audit vulnerability entry' }
    }
    const adv = entry.advisory
    const id = typeof adv.id === 'string' ? adv.id.trim() : ''
    const pkg = typeof adv.package === 'string' ? adv.package.trim() : ''
    const title = typeof adv.title === 'string' ? adv.title.trim() : ''
    if (id === '' || pkg === '' || title === '') {
      return { ok: false, reason: 'malformed cargo audit advisory fields' }
    }
    const severity = severityFromCvss(adv.cvss)
    advisories.push({ ecosystem: 'cargo', id, pkg, severity, title })
  }
  return { ok: true, advisories }
}

/**
 * Parses concatenated `govulncheck -json ./...` JSON objects. Requires a valid `config` frame,
 * filters to symbol-level reachable findings (`trace[0].function` non-empty), and maps OSV
 * metadata (falling back to `unknown` severity when Go's OSV record omits severity).
 */
export function parseGovulncheckJson(stdout: string): ParseAdvisoriesResult {
  const frames = parseConcatenatedJsonObjects(stdout)
  if (!frames.ok) return frames
  let sawConfig = false
  const osvById = new Map<string, Record<string, unknown>>()
  const reachableFindings: { readonly osvId: string; readonly pkg: string }[] = []

  for (const frame of frames.objects) {
    if (isRecord(frame.config)) sawConfig = true
    if (isRecord(frame.osv) && typeof frame.osv.id === 'string' && frame.osv.id.trim() !== '') {
      osvById.set(frame.osv.id.trim(), frame.osv)
    }
    const reachable = extractReachableGoFinding(frame.finding)
    if (reachable !== undefined) reachableFindings.push(reachable)
  }

  if (!sawConfig) {
    return { ok: false, reason: 'malformed govulncheck JSON: missing config frame' }
  }

  const advisories: AuditAdvisory[] = reachableFindings.map((finding) => {
    const osv = osvById.get(finding.osvId)
    const title =
      osv !== undefined && typeof osv.summary === 'string' && osv.summary.trim() !== ''
        ? osv.summary.trim()
        : finding.osvId
    const severity = osv !== undefined ? severityFromGoOsv(osv) : 'unknown'
    return {
      ecosystem: 'go',
      id: finding.osvId,
      pkg: finding.pkg,
      severity,
      title,
    }
  })
  return { ok: true, advisories }
}

function extractReachableGoFinding(
  raw: unknown,
): { readonly osvId: string; readonly pkg: string } | undefined {
  if (!isRecord(raw) || typeof raw.osv !== 'string' || raw.osv.trim() === '') return undefined
  if (!Array.isArray(raw.trace) || raw.trace.length === 0) return undefined
  const topFrame = raw.trace[0]
  if (!isRecord(topFrame)) return undefined
  // Symbol-level reachability requires trace[0].function; module-only and import-only findings lack it.
  if (typeof topFrame.function !== 'string' || topFrame.function.trim() === '') return undefined
  return { osvId: raw.osv.trim(), pkg: resolveGoTracePackage(topFrame) }
}

function resolveGoTracePackage(frame: Record<string, unknown>): string {
  if (typeof frame.module === 'string' && frame.module.trim() !== '') return frame.module.trim()
  if (typeof frame.package === 'string' && frame.package.trim() !== '') return frame.package.trim()
  return 'go'
}

function parseConcatenatedJsonObjects(
  raw: string,
):
  | { readonly ok: true; readonly objects: readonly Record<string, unknown>[] }
  | { readonly ok: false; readonly reason: string } {
  const objects: Record<string, unknown>[] = []
  let index = 0
  while (index < raw.length) {
    while (index < raw.length && /\s/.test(raw[index] ?? '')) index += 1
    if (index >= raw.length) break
    if (raw[index] !== '{') {
      return { ok: false, reason: 'malformed govulncheck JSON: unexpected token' }
    }
    const end = findJsonObjectEnd(raw, index)
    if (end === -1) {
      return { ok: false, reason: 'malformed govulncheck JSON: truncated object' }
    }
    const slice = raw.slice(index, end + 1)
    const parsed = parseJsonObject(slice)
    if (parsed === undefined) {
      return { ok: false, reason: 'malformed govulncheck JSON: invalid object' }
    }
    objects.push(parsed)
    index = end + 1
  }
  return { ok: true, objects }
}

function findJsonObjectEnd(raw: string, start: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i]
    if (inString) {
      const next = stepJsonString(ch, escaped)
      inString = next.inString
      escaped = next.escaped
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') depth += 1
    if (ch === '}') depth -= 1
    if (depth === 0) return i
  }
  return -1
}

function stepJsonString(
  ch: string | undefined,
  escaped: boolean,
): { readonly inString: boolean; readonly escaped: boolean } {
  if (escaped) return { inString: true, escaped: false }
  if (ch === '\\') return { inString: true, escaped: true }
  if (ch === '"') return { inString: false, escaped: false }
  return { inString: true, escaped: false }
}

function parseJsonObject(slice: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(slice)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function normalizeSeverity(raw: unknown): AuditSeverity {
  if (typeof raw !== 'string') return 'unknown'
  const lower = raw.trim().toLowerCase()
  if (lower === 'critical') return 'critical'
  if (lower === 'high') return 'high'
  if (lower === 'moderate' || lower === 'medium') return 'moderate'
  if (lower === 'low') return 'low'
  return 'unknown'
}

function severityFromCvss(raw: unknown): AuditSeverity {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return severityFromScore(raw)
  }
  if (typeof raw !== 'string') return 'unknown'
  const trimmed = raw.trim()
  const numeric = Number(trimmed)
  if (trimmed !== '' && Number.isFinite(numeric)) {
    return severityFromScore(numeric)
  }
  return 'unknown'
}

function severityFromScore(score: number): AuditSeverity {
  if (score >= 9.0) return 'critical'
  if (score >= 7.0) return 'high'
  if (score >= 4.0) return 'moderate'
  if (score >= 0) return 'low'
  return 'unknown'
}

function severityFromGoOsv(osv: Record<string, unknown>): AuditSeverity {
  if (isRecord(osv.database_specific)) {
    const dbSev = normalizeSeverity(osv.database_specific.severity)
    if (dbSev !== 'unknown') return dbSev
  }
  if (!Array.isArray(osv.severity)) return 'unknown'
  return firstSeverityFromList(osv.severity)
}

function firstSeverityFromList(entries: readonly unknown[]): AuditSeverity {
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    const score = severityFromCvss(entry.score)
    if (score !== 'unknown') return score
  }
  return 'unknown'
}

function matchesThreshold(severity: AuditSeverity, threshold: SeverityThreshold): boolean {
  if (severity === 'unknown') return threshold !== 'critical'
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[threshold]
}

function filterAndDedupeAdvisories(
  advisories: readonly AuditAdvisory[],
  threshold: SeverityThreshold,
): readonly AuditAdvisory[] {
  const seen = new Set<string>()
  const out: AuditAdvisory[] = []
  for (const adv of advisories) {
    if (!matchesThreshold(adv.severity, threshold)) continue
    const key = `${adv.ecosystem}\0${adv.id}\0${adv.pkg}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(adv)
  }
  return out
}

function emitAuditVerdict(
  outcomes: readonly EcosystemOutcome[],
  threshold: SeverityThreshold,
  blocking: boolean,
): number {
  const scanned = outcomes.filter((o) => o.status === 'scanned')
  const skipped = outcomes.filter((o) => o.status !== 'scanned')
  const advisories = scanned.flatMap((o) => o.advisories)

  if (scanned.length === 0) {
    const summary = `audit unavailable (0/${outcomes.length} ecosystems scanned)`
    const details = renderUnavailableDetails(skipped)
    recordGateNote({ summary, details })
    process.stdout.write(`standards audit: ${summary}.\n`)
    return EXIT.pass
  }

  const summary = buildAuditSummary(scanned, skipped, advisories, threshold, blocking)
  const details = renderAuditDetails(advisories, skipped)
  recordGateNote({
    summary,
    ...(details !== undefined ? { details } : {}),
    metrics: {
      inputs: scanned.length,
      unit: 'ecosystems',
      findings: advisories.length,
    },
  })

  if (blocking && advisories.length > 0) {
    process.stderr.write(`standards audit: ${summary}.\n`)
    return EXIT.findings
  }
  process.stdout.write(`standards audit: ${summary}.\n`)
  return EXIT.pass
}

function buildAuditSummary(
  scanned: readonly EcosystemOutcome[],
  skipped: readonly EcosystemOutcome[],
  advisories: readonly AuditAdvisory[],
  threshold: SeverityThreshold,
  blocking: boolean,
): string {
  const scannedList = scanned.map((o) => o.ecosystem).join(', ')
  const skippedNote =
    skipped.length > 0 ? `; ${skipped.map((o) => `${o.ecosystem} unavailable`).join(', ')}` : ''
  const scope = `(${scannedList}${skippedNote})`
  if (advisories.length === 0) {
    return `0 ${threshold}+ advisories ${scope}`
  }
  const breakdown = formatSeverityBreakdown(advisories)
  const prefix = blocking ? '' : 'advisory: '
  return `${prefix}${breakdown} ${scope}`
}

function formatSeverityBreakdown(advisories: readonly AuditAdvisory[]): string {
  const counts = new Map<AuditSeverity, number>()
  for (const adv of advisories) {
    counts.set(adv.severity, (counts.get(adv.severity) ?? 0) + 1)
  }
  const order: readonly AuditSeverity[] = ['critical', 'high', 'moderate', 'low', 'unknown']
  const parts: string[] = []
  for (const level of order) {
    const count = counts.get(level)
    if (count !== undefined && count > 0) parts.push(`${count} ${level}`)
  }
  return parts.join(', ')
}

function renderAuditDetails(
  advisories: readonly AuditAdvisory[],
  skipped: readonly EcosystemOutcome[],
): string | undefined {
  const sections: string[] = []
  if (advisories.length > 0) {
    const shown = advisories.slice(0, MAX_ADVISORY_ROWS)
    const rows = shown.map(
      (adv) =>
        `| ${escapeTableCell(adv.ecosystem)} | ${escapeTableCell(adv.pkg)} | ${escapeTableCell(adv.severity)} | ${escapeTableCell(adv.id)} | ${escapeTableCell(adv.title)} |`,
    )
    const header = [
      '| Ecosystem | Package | Severity | Advisory | Summary |',
      '| :--- | :--- | :--- | :--- | :--- |',
    ]
    const table = header.concat(rows).join('\n')
    const overflow =
      advisories.length > MAX_ADVISORY_ROWS
        ? `\n\n... (${advisories.length - MAX_ADVISORY_ROWS} more advisories omitted)`
        : ''
    sections.push(`${table}${overflow}`)
  }
  if (skipped.length > 0) {
    sections.push(renderUnavailableDetails(skipped))
  }
  return sections.length > 0 ? sections.join('\n\n') : undefined
}

function renderUnavailableDetails(skipped: readonly EcosystemOutcome[]): string {
  return skipped
    .map(
      (entry) =>
        `- **${escapeTableCell(entry.ecosystem)}**: ${escapeTableCell(entry.reason ?? 'unavailable')}`,
    )
    .join('\n')
}
