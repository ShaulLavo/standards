import { isRecord } from '../files.ts'

interface RequiredCheck {
  readonly context: string
  readonly appId: number | null
}

interface ParsedCheckRun {
  readonly id: number
  readonly name: string
  readonly status: string
  readonly conclusion: string | null
  readonly startedMs: number | null
  readonly completedMs: number | null
  readonly appId: number | null
}

interface ParsedStatus {
  readonly context: string
  readonly state: string
  readonly timeMs: number | null
  readonly id: number
  readonly order: number
}

export type ChecksEvaluation =
  | {
      readonly ok: true
      readonly requiredChecks: readonly string[]
      readonly refusals: readonly string[]
    }
  | { readonly ok: false; readonly errors: readonly string[] }

/**
 * Validates required checks (from classic branch protection and rulesets) together with
 * paginated check runs and commit statuses, then checks every required check passed on `head`.
 */
export function evaluateChecks(inputs: {
  readonly base: string
  readonly head: string
  readonly branchProtectionChecks: unknown
  readonly branchRules: unknown
  readonly checkRuns: unknown
  readonly commitStatus: unknown
}): ChecksEvaluation {
  const errors: string[] = []
  const required = collectRequiredChecks(inputs.branchProtectionChecks, inputs.branchRules, errors)
  const runs = parseCheckRuns(inputs.checkRuns, inputs.head, errors)
  const statuses = parseCommitStatuses(inputs.commitStatus, inputs.head, errors)
  if (errors.length > 0) return { ok: false, errors }
  if (required.length === 0) {
    return {
      ok: false,
      errors: [
        `no required status checks are configured on branch "${inputs.base}" (checked branch protection and rulesets); refusing to merge without verifiable required checks`,
      ],
    }
  }
  const refusals = required.flatMap((check) =>
    verifyRequiredCheck(check, runs, statuses, inputs.head),
  )
  return { ok: true, requiredChecks: required.map(formatCheckLabel), refusals }
}

function collectRequiredChecks(
  protection: unknown,
  rules: unknown,
  errors: string[],
): RequiredCheck[] {
  const found: RequiredCheck[] = []
  parseBranchProtection(protection, found, errors)
  parseBranchRules(rules, found, errors)
  return deduplicateRequired(found)
}

function parseBranchProtection(raw: unknown, out: RequiredCheck[], errors: string[]): void {
  if (raw === null) return
  if (!isRecord(raw)) {
    errors.push('branch protection required_status_checks response must be an object or null')
    return
  }
  const hasChecks = raw.checks !== undefined
  const hasContexts = raw.contexts !== undefined
  if (!hasChecks && !hasContexts) {
    errors.push('branch protection required_status_checks response must include checks or contexts')
    return
  }
  const seenInChecks = new Set<string>()
  if (hasChecks) parseProtectionChecks(raw.checks, out, seenInChecks, errors)
  if (hasContexts) parseProtectionContexts(raw.contexts, out, seenInChecks, errors)
}

function parseProtectionChecks(
  raw: unknown,
  out: RequiredCheck[],
  seen: Set<string>,
  errors: string[],
): void {
  if (!Array.isArray(raw)) {
    errors.push('branch protection checks must be an array')
    return
  }
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index]
    const label = `branch protection checks[${index}]`
    if (!isRecord(entry)) {
      errors.push(`${label} must be an object`)
      continue
    }
    const context = nonEmptyString(entry.context, `${label}.context`, errors)
    const appId = parseAppId(entry.app_id, `${label}.app_id`, errors)
    if (context === undefined || appId === undefined) continue
    seen.add(context)
    out.push({ context, appId })
  }
}

function parseProtectionContexts(
  raw: unknown,
  out: RequiredCheck[],
  seen: ReadonlySet<string>,
  errors: string[],
): void {
  if (!Array.isArray(raw)) {
    errors.push('branch protection contexts must be an array')
    return
  }
  for (let index = 0; index < raw.length; index += 1) {
    const context = nonEmptyString(raw[index], `branch protection contexts[${index}]`, errors)
    if (context === undefined || seen.has(context)) continue
    out.push({ context, appId: null })
  }
}

function parseBranchRules(raw: unknown, out: RequiredCheck[], errors: string[]): void {
  if (!Array.isArray(raw)) {
    errors.push('branch rulesets response must be a JSON array')
    return
  }
  for (let index = 0; index < raw.length; index += 1) {
    parseOneBranchRule(raw[index], index, out, errors)
  }
}

function parseOneBranchRule(
  rule: unknown,
  index: number,
  out: RequiredCheck[],
  errors: string[],
): void {
  const label = `branch rules[${index}]`
  if (!isRecord(rule)) {
    errors.push(`${label} must be an object`)
    return
  }
  const type = nonEmptyString(rule.type, `${label}.type`, errors)
  if (type !== 'required_status_checks') return
  if (!isRecord(rule.parameters) || !Array.isArray(rule.parameters.required_status_checks)) {
    errors.push(`${label}.parameters.required_status_checks must be an array`)
    return
  }
  const checks = rule.parameters.required_status_checks
  for (let checkIndex = 0; checkIndex < checks.length; checkIndex += 1) {
    parseRulesetCheck(
      checks[checkIndex],
      `${label}.parameters.required_status_checks[${checkIndex}]`,
      out,
      errors,
    )
  }
}

function parseRulesetCheck(
  entry: unknown,
  label: string,
  out: RequiredCheck[],
  errors: string[],
): void {
  if (!isRecord(entry)) {
    errors.push(`${label} must be an object`)
    return
  }
  const context = nonEmptyString(entry.context, `${label}.context`, errors)
  const appId = parseAppId(entry.integration_id, `${label}.integration_id`, errors)
  if (context === undefined || appId === undefined) return
  out.push({ context, appId })
}

function deduplicateRequired(checks: readonly RequiredCheck[]): RequiredCheck[] {
  const seen = new Set<string>()
  const unique: RequiredCheck[] = []
  for (const check of checks) {
    const key = `${check.context}\0${check.appId ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(check)
  }
  return unique
}

function parseCheckRuns(raw: unknown, head: string, errors: string[]): ParsedCheckRun[] {
  const pages = normalizePages(raw, 'check-runs', errors)
  if (pages === undefined) return []
  const runs: ParsedCheckRun[] = []
  let maxTotal = 0
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const pageTotal = parseCheckRunsPage(pages[pageIndex], pageIndex + 1, runs, errors)
    if (pageTotal > maxTotal) maxTotal = pageTotal
  }
  if (errors.length === 0 && runs.length < maxTotal) {
    errors.push(
      `check-runs response for ${head} is incomplete (${runs.length} of ${maxTotal} check runs returned)`,
    )
  }
  return runs
}

function parseCheckRunsPage(
  page: unknown,
  pageNumber: number,
  runs: ParsedCheckRun[],
  errors: string[],
): number {
  const label = `check-runs page ${pageNumber}`
  if (!isRecord(page)) {
    errors.push(`${label} must be an object`)
    return 0
  }
  const total = nonNegInt(page.total_count, `${label}.total_count`, errors) ?? 0
  if (!Array.isArray(page.check_runs)) {
    errors.push(`${label}.check_runs must be an array`)
    return total
  }
  for (let index = 0; index < page.check_runs.length; index += 1) {
    const parsed = parseOneCheckRun(page.check_runs[index], `${label}.check_runs[${index}]`, errors)
    if (parsed !== undefined) runs.push(parsed)
  }
  return total
}

function parseOneCheckRun(
  item: unknown,
  label: string,
  errors: string[],
): ParsedCheckRun | undefined {
  if (!isRecord(item)) {
    errors.push(`${label} must be an object`)
    return undefined
  }
  const id = safeInt(item.id, `${label}.id`, errors)
  const name = nonEmptyString(item.name, `${label}.name`, errors)
  const status = nonEmptyString(item.status, `${label}.status`, errors)
  const conclusion = nullableString(item.conclusion, `${label}.conclusion`, errors)
  const completedMs = optionalTimestamp(item.completed_at, `${label}.completed_at`, errors)
  const startedMs = optionalTimestamp(item.started_at, `${label}.started_at`, errors)
  const appId = parseCheckRunAppId(item.app, `${label}.app`, errors)
  if (
    id === undefined ||
    name === undefined ||
    status === undefined ||
    conclusion === undefined ||
    completedMs === undefined ||
    startedMs === undefined ||
    appId === undefined
  ) {
    return undefined
  }
  return {
    id,
    name,
    status,
    conclusion,
    startedMs,
    completedMs,
    appId,
  }
}

function parseCommitStatuses(raw: unknown, head: string, errors: string[]): ParsedStatus[] {
  const pages = normalizePages(raw, 'commit status', errors)
  if (pages === undefined) return []
  const statuses: ParsedStatus[] = []
  let maxTotal = 0
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const pageTotal = parseCommitStatusPage(pages[pageIndex], pageIndex + 1, statuses, errors)
    if (pageTotal > maxTotal) maxTotal = pageTotal
  }
  if (errors.length === 0 && statuses.length < maxTotal) {
    errors.push(
      `commit status response for ${head} is incomplete (${statuses.length} of ${maxTotal} statuses returned)`,
    )
  }
  return statuses
}

function parseCommitStatusPage(
  page: unknown,
  pageNumber: number,
  statuses: ParsedStatus[],
  errors: string[],
): number {
  const label = `commit status page ${pageNumber}`
  if (!isRecord(page)) {
    errors.push(`${label} must be an object`)
    return 0
  }
  nonEmptyString(page.state, `${label}.state`, errors)
  const total =
    page.total_count === undefined
      ? 0
      : (nonNegInt(page.total_count, `${label}.total_count`, errors) ?? 0)
  if (!Array.isArray(page.statuses)) {
    errors.push(`${label}.statuses must be an array`)
    return total
  }
  for (let index = 0; index < page.statuses.length; index += 1) {
    const parsed = parseOneStatus(
      page.statuses[index],
      `${label}.statuses[${index}]`,
      statuses.length,
      errors,
    )
    if (parsed !== undefined) statuses.push(parsed)
  }
  return total
}

function parseOneStatus(
  item: unknown,
  label: string,
  order: number,
  errors: string[],
): ParsedStatus | undefined {
  if (!isRecord(item)) {
    errors.push(`${label} must be an object`)
    return undefined
  }
  const context = nonEmptyString(item.context, `${label}.context`, errors)
  const state = nonEmptyString(item.state, `${label}.state`, errors)
  const updatedMs = optionalTimestamp(item.updated_at, `${label}.updated_at`, errors)
  const createdMs = optionalTimestamp(item.created_at, `${label}.created_at`, errors)
  const id = item.id === undefined ? 0 : safeInt(item.id, `${label}.id`, errors)
  if (
    context === undefined ||
    state === undefined ||
    updatedMs === undefined ||
    createdMs === undefined ||
    id === undefined
  ) {
    return undefined
  }
  return { context, state, timeMs: updatedMs ?? createdMs, id, order }
}

function verifyRequiredCheck(
  required: RequiredCheck,
  runs: readonly ParsedCheckRun[],
  statuses: readonly ParsedStatus[],
  head: string,
): string[] {
  const label = formatCheckLabel(required)
  const matchingRuns = runs.filter(
    (run) =>
      run.name === required.context && (required.appId === null || run.appId === required.appId),
  )
  const matchingStatuses =
    required.appId === null ? statuses.filter((status) => status.context === required.context) : []
  const latestRun = latestCheckRun(matchingRuns)
  const latestStatus = latestCommitStatus(matchingStatuses)
  if (latestRun === undefined && latestStatus === undefined) {
    return [missingCheckMessage(required, label, runs, head)]
  }
  const problems: string[] = []
  if (latestRun !== undefined) {
    const runProblem = checkRunProblem(label, latestRun, head)
    if (runProblem !== undefined) problems.push(runProblem)
  }
  if (latestStatus !== undefined && latestStatus.state !== 'success') {
    problems.push(
      `required check ${label} has commit status "${latestStatus.state}" (expected "success") on head ${head}`,
    )
  }
  return problems
}

function missingCheckMessage(
  required: RequiredCheck,
  label: string,
  runs: readonly ParsedCheckRun[],
  head: string,
): string {
  if (required.appId === null) return `required check ${label} is missing on head ${head}`
  const otherApps = Array.from(
    new Set(
      runs
        .filter((run) => run.name === required.context && run.appId !== required.appId)
        .map((run) => (run.appId === null ? 'none' : String(run.appId))),
    ),
  )
  if (otherApps.length === 0) return `required check ${label} is missing on head ${head}`
  return `required check ${label} is missing on head ${head} (found matching name only from app_id ${otherApps.join(', ')})`
}

function checkRunProblem(label: string, run: ParsedCheckRun, head: string): string | undefined {
  if (run.status !== 'completed') {
    return `required check ${label} is ${run.status} (not completed) on head ${head}`
  }
  if (run.conclusion !== 'success') {
    return `required check ${label} concluded "${run.conclusion ?? 'none'}" (expected "success") on head ${head}`
  }
  return undefined
}

function latestCheckRun(runs: readonly ParsedCheckRun[]): ParsedCheckRun | undefined {
  let latest: ParsedCheckRun | undefined
  for (const run of runs) {
    if (latest === undefined || compareCheckRuns(run, latest) > 0) latest = run
  }
  return latest
}

function compareCheckRuns(a: ParsedCheckRun, b: ParsedCheckRun): number {
  const bothCompleted = a.status === 'completed' && b.status === 'completed'
  if (
    bothCompleted &&
    a.completedMs !== null &&
    b.completedMs !== null &&
    a.completedMs !== b.completedMs
  ) {
    return a.completedMs - b.completedMs
  }
  if (a.startedMs !== null && b.startedMs !== null && a.startedMs !== b.startedMs) {
    return a.startedMs - b.startedMs
  }
  return a.id - b.id
}

function latestCommitStatus(statuses: readonly ParsedStatus[]): ParsedStatus | undefined {
  let latest: ParsedStatus | undefined
  for (const status of statuses) {
    if (latest === undefined || compareStatuses(status, latest) > 0) latest = status
  }
  return latest
}

function compareStatuses(a: ParsedStatus, b: ParsedStatus): number {
  if (a.timeMs !== null && b.timeMs !== null && a.timeMs !== b.timeMs) return a.timeMs - b.timeMs
  if (a.id !== b.id) return a.id - b.id
  return a.order - b.order
}

function formatCheckLabel(check: RequiredCheck): string {
  if (check.appId === null) return `"${check.context}"`
  return `"${check.context}" (app_id ${check.appId})`
}

function normalizePages(raw: unknown, label: string, errors: string[]): unknown[] | undefined {
  if (Array.isArray(raw)) {
    if (raw.length > 0) return raw
    errors.push(`${label} response must contain at least one page`)
    return undefined
  }
  if (isRecord(raw)) return [raw]
  errors.push(`${label} response must be a JSON object or an array of pages`)
  return undefined
}

/** GitHub uses null, undefined, or <= 0 (e.g. -1) to mean "any source / app". */
function parseAppId(value: unknown, label: string, errors: string[]): number | null | undefined {
  if (value === null || value === undefined) return null
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value > 0 ? value : null
  errors.push(`${label} must be an integer or null`)
  return undefined
}

function parseCheckRunAppId(
  app: unknown,
  label: string,
  errors: string[],
): number | null | undefined {
  if (app === null || app === undefined) return null
  if (!isRecord(app)) {
    errors.push(`${label} must be an object or null`)
    return undefined
  }
  return parseAppId(app.id, `${label}.id`, errors)
}

function nonEmptyString(value: unknown, label: string, errors: string[]): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') return value
  errors.push(`${label} must be a non-empty string`)
  return undefined
}

function nullableString(
  value: unknown,
  label: string,
  errors: string[],
): string | null | undefined {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  errors.push(`${label} must be a string or null`)
  return undefined
}

function safeInt(value: unknown, label: string, errors: string[]): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  errors.push(`${label} must be an integer`)
  return undefined
}

function nonNegInt(value: unknown, label: string, errors: string[]): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  errors.push(`${label} must be a non-negative integer`)
  return undefined
}

function optionalTimestamp(
  value: unknown,
  label: string,
  errors: string[],
): number | null | undefined {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') {
    errors.push(`${label} must be an ISO timestamp string or null`)
    return undefined
  }
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) {
    errors.push(`${label} is not a valid timestamp (${value})`)
    return undefined
  }
  return ms
}
