import { isRecord } from '../files.ts'

interface RequiredCheck {
  readonly context: string
  readonly appId: number | null
}

interface RollupCheckRun {
  readonly id: number
  readonly name: string
  readonly status: string
  readonly conclusion: string | null
  readonly isRequired: boolean
  readonly suiteId: number
  readonly appId: number | null
  readonly workflowId: number | null
}

interface RollupStatusContext {
  readonly context: string
  readonly state: string
  readonly isRequired: boolean
  readonly createdAtMs: number | null
  readonly order: number
}

interface ParsedRollup {
  readonly checkRuns: readonly RollupCheckRun[]
  readonly statusContexts: readonly RollupStatusContext[]
}

export type ChecksEvaluation =
  | {
      readonly ok: true
      readonly requiredChecks: readonly string[]
      readonly refusals: readonly string[]
    }
  | { readonly ok: false; readonly errors: readonly string[] }

/**
 * Validates branch protection, branch rulesets (including merge-queue detection), and paginated
 * GraphQL `statusCheckRollup` pages pinned to `head`, then enforces required check pass criteria.
 */
export function evaluateChecks(inputs: {
  readonly base: string
  readonly head: string
  readonly branchProtectionChecks: unknown
  readonly branchRules: unknown
  readonly statusCheckRollup: unknown
}): ChecksEvaluation {
  const errors: string[] = []
  const { required, hasMergeQueue } = collectBranchPolicies(
    inputs.branchProtectionChecks,
    inputs.branchRules,
    errors,
  )
  const rollup = parseStatusCheckRollup(inputs.statusCheckRollup, inputs.head, errors)
  if (errors.length > 0) return { ok: false, errors }
  if (required.length === 0) {
    return {
      ok: false,
      errors: [
        `no required status checks are configured on branch "${inputs.base}" (checked branch protection and rulesets); refusing to merge without verifiable required checks`,
      ],
    }
  }
  const refusals: string[] = []
  if (hasMergeQueue) {
    refusals.push(
      `branch "${inputs.base}" uses a merge queue; gh pr merge would enqueue the PR instead of squash-merging head ${inputs.head} immediately, so the merge guard cannot enforce the verdict at actual merge time`,
    )
  }
  const latestSuiteByFamily = computeLatestSuites(rollup.checkRuns)
  const checkProblems = verifyAllChecks(required, rollup, latestSuiteByFamily, inputs.head)
  refusals.push(...checkProblems)
  return { ok: true, requiredChecks: required.map(formatCheckLabel), refusals }
}

function collectBranchPolicies(
  protection: unknown,
  rules: unknown,
  errors: string[],
): { readonly required: readonly RequiredCheck[]; readonly hasMergeQueue: boolean } {
  const found: RequiredCheck[] = []
  parseBranchProtection(protection, found, errors)
  const hasMergeQueue = parseBranchRules(rules, found, errors)
  return { required: deduplicateRequired(found), hasMergeQueue }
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

function parseBranchRules(raw: unknown, out: RequiredCheck[], errors: string[]): boolean {
  if (!Array.isArray(raw)) {
    errors.push('branch rulesets response must be a JSON array')
    return false
  }
  let hasMergeQueue = false
  for (let index = 0; index < raw.length; index += 1) {
    if (parseOneBranchRule(raw[index], index, out, errors)) hasMergeQueue = true
  }
  return hasMergeQueue
}

function parseOneBranchRule(
  rule: unknown,
  index: number,
  out: RequiredCheck[],
  errors: string[],
): boolean {
  const label = `branch rules[${index}]`
  if (!isRecord(rule)) {
    errors.push(`${label} must be an object`)
    return false
  }
  const type = nonEmptyString(rule.type, `${label}.type`, errors)
  if (type === 'merge_queue') return true
  if (type !== 'required_status_checks') return false
  if (!isRecord(rule.parameters) || !Array.isArray(rule.parameters.required_status_checks)) {
    errors.push(`${label}.parameters.required_status_checks must be an array`)
    return false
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
  return false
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

function parseStatusCheckRollup(raw: unknown, head: string, errors: string[]): ParsedRollup {
  const pages = normalizePages(raw, 'statusCheckRollup', errors)
  if (pages === undefined) return { checkRuns: [], statusContexts: [] }
  const checkRuns: RollupCheckRun[] = []
  const statusContexts: RollupStatusContext[] = []
  let lastHasNextPage = false
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    lastHasNextPage = parseRollupPage(
      pages[pageIndex],
      pageIndex + 1,
      head,
      checkRuns,
      statusContexts,
      errors,
    )
  }
  if (errors.length === 0 && lastHasNextPage) {
    errors.push(
      `statusCheckRollup contexts response for ${head} is truncated (hasNextPage is true)`,
    )
  }
  return { checkRuns, statusContexts }
}

function parseRollupPage(
  page: unknown,
  pageNumber: number,
  head: string,
  checkRuns: RollupCheckRun[],
  statusContexts: RollupStatusContext[],
  errors: string[],
): boolean {
  const label = `statusCheckRollup page ${pageNumber}`
  if (!isRecord(page)) {
    errors.push(`${label} must be an object`)
    return false
  }
  if (Array.isArray(page.errors) && page.errors.length > 0) {
    errors.push(`${label} returned GraphQL errors`)
    return false
  }
  const commit = extractRollupCommit(page, label, errors)
  if (commit === undefined) return false
  if (commit.oid !== head) {
    errors.push(`${label} commit ${commit.oid} does not match PR head ${head}`)
    return false
  }
  if (commit.rollup === null) return false
  return parseRollupContexts(commit.rollup, label, checkRuns, statusContexts, errors)
}

function extractRollupCommit(
  page: Record<string, unknown>,
  label: string,
  errors: string[],
): { readonly oid: string; readonly rollup: Record<string, unknown> | null } | undefined {
  const data = isRecord(page.data) ? page.data : undefined
  const repo = isRecord(data?.repository) ? data.repository : undefined
  const pr = isRecord(repo?.pullRequest) ? repo.pullRequest : undefined
  const commits = isRecord(pr?.commits) ? pr.commits : undefined
  const nodes = Array.isArray(commits?.nodes) ? commits.nodes : undefined
  const first = nodes !== undefined && nodes.length > 0 && isRecord(nodes[0]) ? nodes[0] : undefined
  const commit = isRecord(first?.commit) ? first.commit : undefined
  if (commit === undefined || typeof commit.oid !== 'string') {
    errors.push(`${label} is missing pullRequest.commits.nodes[0].commit.oid`)
    return undefined
  }
  if (commit.statusCheckRollup === null) return { oid: commit.oid, rollup: null }
  if (!isRecord(commit.statusCheckRollup)) {
    errors.push(`${label}.commit.statusCheckRollup must be an object or null`)
    return undefined
  }
  return { oid: commit.oid, rollup: commit.statusCheckRollup }
}

function parseRollupContexts(
  rollup: Record<string, unknown>,
  label: string,
  checkRuns: RollupCheckRun[],
  statusContexts: RollupStatusContext[],
  errors: string[],
): boolean {
  const contexts = isRecord(rollup.contexts) ? rollup.contexts : undefined
  const pageInfo = isRecord(contexts?.pageInfo) ? contexts.pageInfo : undefined
  const nodes = Array.isArray(contexts?.nodes) ? contexts.nodes : undefined
  if (pageInfo === undefined || typeof pageInfo.hasNextPage !== 'boolean' || nodes === undefined) {
    errors.push(`${label}.statusCheckRollup.contexts must include pageInfo.hasNextPage and nodes`)
    return false
  }
  for (let index = 0; index < nodes.length; index += 1) {
    parseRollupNode(
      nodes[index],
      `${label}.contexts.nodes[${index}]`,
      checkRuns,
      statusContexts,
      errors,
    )
  }
  return pageInfo.hasNextPage
}

function parseRollupNode(
  node: unknown,
  label: string,
  checkRuns: RollupCheckRun[],
  statusContexts: RollupStatusContext[],
  errors: string[],
): void {
  if (!isRecord(node) || typeof node.__typename !== 'string') {
    errors.push(`${label} must be an object with __typename`)
    return
  }
  if (node.__typename === 'CheckRun') {
    const parsed = parseRollupCheckRun(node, label, errors)
    if (parsed !== undefined) checkRuns.push(parsed)
    return
  }
  if (node.__typename === 'StatusContext') {
    const parsed = parseRollupStatusContext(node, label, statusContexts.length, errors)
    if (parsed !== undefined) statusContexts.push(parsed)
    return
  }
  errors.push(`${label} has unsupported __typename "${node.__typename}"`)
}

function parseRollupCheckRun(
  node: Record<string, unknown>,
  label: string,
  errors: string[],
): RollupCheckRun | undefined {
  const id = positiveInt(node.databaseId, `${label}.databaseId`, errors)
  const name = nonEmptyString(node.name, `${label}.name`, errors)
  const status = nonEmptyString(node.status, `${label}.status`, errors)
  const conclusion = nullableString(node.conclusion, `${label}.conclusion`, errors)
  const isRequired = booleanField(node.isRequired, `${label}.isRequired`, errors)
  const suite = parseCheckSuite(node.checkSuite, `${label}.checkSuite`, errors)
  if (
    id === undefined ||
    name === undefined ||
    status === undefined ||
    conclusion === undefined ||
    isRequired === undefined ||
    suite === undefined
  ) {
    return undefined
  }
  return {
    id,
    name,
    status: status.toUpperCase(),
    conclusion: conclusion === null ? null : conclusion.toUpperCase(),
    isRequired,
    suiteId: suite.suiteId,
    appId: suite.appId,
    workflowId: suite.workflowId,
  }
}

function parseCheckSuite(
  raw: unknown,
  label: string,
  errors: string[],
):
  | { readonly suiteId: number; readonly appId: number | null; readonly workflowId: number | null }
  | undefined {
  if (!isRecord(raw)) {
    errors.push(`${label} must be an object`)
    return undefined
  }
  const suiteId = positiveInt(raw.databaseId, `${label}.databaseId`, errors)
  const appId = parseSuiteAppId(raw.app, `${label}.app`, errors)
  const workflowId = parseSuiteWorkflowId(raw.workflowRun, `${label}.workflowRun`, errors)
  if (suiteId === undefined || appId === undefined || workflowId === undefined) return undefined
  return { suiteId, appId, workflowId }
}

function parseSuiteAppId(raw: unknown, label: string, errors: string[]): number | null | undefined {
  if (raw === null || raw === undefined) return null
  if (!isRecord(raw)) {
    errors.push(`${label} must be an object or null`)
    return undefined
  }
  return parseAppId(raw.databaseId, `${label}.databaseId`, errors)
}

function parseSuiteWorkflowId(
  raw: unknown,
  label: string,
  errors: string[],
): number | null | undefined {
  if (raw === null || raw === undefined) return null
  if (!isRecord(raw)) {
    errors.push(`${label} must be an object or null`)
    return undefined
  }
  if (raw.workflow === null || raw.workflow === undefined) return null
  if (!isRecord(raw.workflow)) {
    errors.push(`${label}.workflow must be an object or null`)
    return undefined
  }
  return parseAppId(raw.workflow.databaseId, `${label}.workflow.databaseId`, errors)
}

function parseRollupStatusContext(
  node: Record<string, unknown>,
  label: string,
  order: number,
  errors: string[],
): RollupStatusContext | undefined {
  const context = nonEmptyString(node.context, `${label}.context`, errors)
  const state = nonEmptyString(node.state, `${label}.state`, errors)
  const isRequired = booleanField(node.isRequired, `${label}.isRequired`, errors)
  const createdAtMs = optionalTimestamp(node.createdAt, `${label}.createdAt`, errors)
  if (
    context === undefined ||
    state === undefined ||
    isRequired === undefined ||
    createdAtMs === undefined
  ) {
    return undefined
  }
  return { context, state: state.toUpperCase(), isRequired, createdAtMs, order }
}

function suiteFamilyKey(run: RollupCheckRun): string | null {
  if (run.appId === null) return null
  return `${run.appId}:${run.workflowId ?? 'app'}`
}

function computeLatestSuites(runs: readonly RollupCheckRun[]): ReadonlyMap<string, number> {
  const latest = new Map<string, number>()
  for (const run of runs) {
    const family = suiteFamilyKey(run)
    if (family === null) continue
    const existing = latest.get(family)
    if (existing === undefined || run.suiteId > existing) latest.set(family, run.suiteId)
  }
  return latest
}

function isRunFromLatestSuite(
  run: RollupCheckRun,
  latestSuites: ReadonlyMap<string, number>,
): boolean {
  const family = suiteFamilyKey(run)
  if (family === null) return true
  return latestSuites.get(family) === run.suiteId
}

function verifyAllChecks(
  configured: readonly RequiredCheck[],
  rollup: ParsedRollup,
  latestSuites: ReadonlyMap<string, number>,
  head: string,
): string[] {
  const problems: string[] = []
  const seen = new Set<string>()
  const checkedRunIds = new Set<number>()
  const checkedStatusContexts = new Set<string>()
  const addProblem = (message: string): void => {
    if (seen.has(message)) return
    seen.add(message)
    problems.push(message)
  }
  for (const required of configured) {
    const found = verifyConfiguredCheck(
      required,
      rollup,
      latestSuites,
      head,
      checkedRunIds,
      checkedStatusContexts,
    )
    for (const message of found) addProblem(message)
  }
  const extra = verifyRequiredRollupNodes(
    rollup,
    latestSuites,
    head,
    checkedRunIds,
    checkedStatusContexts,
  )
  for (const message of extra) addProblem(message)
  return problems
}

function verifyConfiguredCheck(
  required: RequiredCheck,
  rollup: ParsedRollup,
  latestSuites: ReadonlyMap<string, number>,
  head: string,
  checkedRunIds: Set<number>,
  checkedStatusContexts: Set<string>,
): string[] {
  const label = formatCheckLabel(required)
  const matchingRuns = rollup.checkRuns.filter(
    (run) =>
      run.name === required.context && (required.appId === null || run.appId === required.appId),
  )
  const matchingStatuses = rollup.statusContexts.filter(
    (status) => status.context === required.context && status.isRequired,
  )
  const latestRun = latestCheckRun(matchingRuns)
  const latestStatus = latestStatusContext(matchingStatuses)
  if (latestRun === undefined && latestStatus === undefined) {
    return [missingCheckMessage(required, label, rollup.checkRuns, head)]
  }
  const problems: string[] = []
  if (latestRun !== undefined) {
    checkedRunIds.add(latestRun.id)
    const runProblem = checkRunProblem(label, latestRun, latestSuites, head)
    if (runProblem !== undefined) problems.push(runProblem)
  }
  if (latestStatus !== undefined) {
    checkedStatusContexts.add(latestStatus.context)
    if (latestStatus.state !== 'SUCCESS') {
      problems.push(
        `required check ${label} has commit status "${latestStatus.state}" (expected "SUCCESS") on head ${head}`,
      )
    }
  }
  return problems
}

function verifyRequiredRollupNodes(
  rollup: ParsedRollup,
  latestSuites: ReadonlyMap<string, number>,
  head: string,
  checkedRunIds: ReadonlySet<number>,
  checkedStatusContexts: ReadonlySet<string>,
): string[] {
  const problems: string[] = []
  const requiredRunKeys = new Set<string>()
  for (const run of rollup.checkRuns) {
    if (!run.isRequired) continue
    requiredRunKeys.add(`${run.name}\0${run.appId ?? ''}`)
  }
  for (const key of requiredRunKeys) {
    const [name = '', appText = ''] = key.split('\0')
    const appId = appText === '' ? null : Number(appText)
    const matching = rollup.checkRuns.filter((run) => run.name === name && run.appId === appId)
    const latest = latestCheckRun(matching)
    if (latest === undefined || checkedRunIds.has(latest.id)) continue
    const problem = checkRunProblem(
      formatCheckLabel({ context: name, appId }),
      latest,
      latestSuites,
      head,
    )
    if (problem !== undefined) problems.push(problem)
  }
  const requiredStatusNames = new Set(
    rollup.statusContexts.filter((status) => status.isRequired).map((status) => status.context),
  )
  for (const context of requiredStatusNames) {
    if (checkedStatusContexts.has(context)) continue
    const matching = rollup.statusContexts.filter(
      (status) => status.context === context && status.isRequired,
    )
    const latest = latestStatusContext(matching)
    if (latest !== undefined && latest.state !== 'SUCCESS') {
      problems.push(
        `required check "${context}" has commit status "${latest.state}" (expected "SUCCESS") on head ${head}`,
      )
    }
  }
  return problems
}

function checkRunProblem(
  label: string,
  run: RollupCheckRun,
  latestSuites: ReadonlyMap<string, number>,
  head: string,
): string | undefined {
  if (!isRunFromLatestSuite(run, latestSuites)) {
    const newerSuite = latestSuites.get(suiteFamilyKey(run) ?? '')
    return `required check ${label} only passed in stale check suite ${run.suiteId}; newer check suite ${newerSuite} has not reported a passing run on head ${head}`
  }
  if (!run.isRequired) {
    return `required check ${label} is not marked required on PR head ${head} (check suite ${run.suiteId})`
  }
  if (run.status !== 'COMPLETED') {
    return `required check ${label} is ${run.status} (not COMPLETED) in check suite ${run.suiteId} on head ${head}`
  }
  if (run.conclusion !== 'SUCCESS') {
    return `required check ${label} concluded "${run.conclusion ?? 'none'}" (expected "SUCCESS") in check suite ${run.suiteId} on head ${head}`
  }
  return undefined
}

function missingCheckMessage(
  required: RequiredCheck,
  label: string,
  runs: readonly RollupCheckRun[],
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

function latestCheckRun(runs: readonly RollupCheckRun[]): RollupCheckRun | undefined {
  let latest: RollupCheckRun | undefined
  for (const run of runs) {
    if (latest === undefined || compareCheckRuns(run, latest) > 0) latest = run
  }
  return latest
}

/** Orders CheckRuns by newest check suite first, then newest CheckRun ID within the same suite. */
function compareCheckRuns(a: RollupCheckRun, b: RollupCheckRun): number {
  if (a.suiteId !== b.suiteId) return a.suiteId - b.suiteId
  return a.id - b.id
}

function latestStatusContext(
  statuses: readonly RollupStatusContext[],
): RollupStatusContext | undefined {
  let latest: RollupStatusContext | undefined
  for (const status of statuses) {
    if (latest === undefined || compareStatuses(status, latest) > 0) latest = status
  }
  return latest
}

function compareStatuses(a: RollupStatusContext, b: RollupStatusContext): number {
  if (a.createdAtMs !== null && b.createdAtMs !== null && a.createdAtMs !== b.createdAtMs) {
    return a.createdAtMs - b.createdAtMs
  }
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

function parseAppId(value: unknown, label: string, errors: string[]): number | null | undefined {
  if (value === null || value === undefined) return null
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value > 0 ? value : null
  errors.push(`${label} must be an integer or null`)
  return undefined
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

function booleanField(value: unknown, label: string, errors: string[]): boolean | undefined {
  if (typeof value === 'boolean') return value
  errors.push(`${label} must be a boolean`)
  return undefined
}

function positiveInt(value: unknown, label: string, errors: string[]): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  errors.push(`${label} must be a positive integer`)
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
