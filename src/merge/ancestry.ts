import { isRecord } from '../files.ts'

export type AncestryEvaluation =
  | {
      readonly ok: true
      readonly refusals: readonly string[]
      readonly summary?: string
    }
  | { readonly ok: false; readonly errors: readonly string[] }

export interface ComparePair {
  readonly key: string
  readonly base: string
  readonly head: string
}

type CompareStatus = 'ahead' | 'behind' | 'diverged' | 'identical'

interface CompareFile {
  readonly filename: string
  readonly status: string
  readonly sha?: string
  readonly previousFilename?: string
}

interface CompareCommit {
  readonly sha: string
  readonly parents?: readonly string[]
}

interface ParsedCompare {
  readonly status: CompareStatus
  readonly aheadBy: number
  readonly behindBy: number
  readonly totalCommits: number
  readonly commits: readonly CompareCommit[]
  readonly files: readonly CompareFile[]
  readonly mergeBaseSha?: string
}

interface CompareParseOptions {
  readonly requireMergeBase: boolean
  readonly requireFileSha: boolean
  readonly requireKnownFileStatus: boolean
}

type ParsedCompareResult =
  | { readonly kind: 'ok'; readonly compare: ParsedCompare }
  | { readonly kind: 'not-found'; readonly message: string }
  | { readonly kind: 'invalid'; readonly errors: readonly string[] }

type ChainStep =
  | { readonly kind: 'single'; readonly sha: string; readonly parent: string }
  | {
      readonly kind: 'merge'
      readonly sha: string
      readonly firstParent: string
      readonly secondParent: string
    }

type ChainExtraction =
  | { readonly kind: 'no-parent-metadata' }
  | { readonly kind: 'steps'; readonly steps: readonly ChainStep[]; readonly mergeCount: number }
  | { readonly kind: 'refuse'; readonly reason: string }
  | { readonly kind: 'invalid'; readonly error: string }

const FULL_SHA = /^[0-9a-f]{40}$/
const COMPARE_FILE_STATUSES = new Set<string>([
  'added',
  'removed',
  'modified',
  'renamed',
  'copied',
  'changed',
])
// GitHub's compare REST endpoint caps commits at 250 and files at 300.
const COMPARE_MAX_COMMITS = 250
const COMPARE_MAX_FILES = 300
const MARKDOWN_PATH = /(?:^|\/)[^/]+\.(?:md|markdown)$/i

const TOP_LEVEL_PARSE: CompareParseOptions = {
  requireMergeBase: false,
  requireFileSha: false,
  requireKnownFileStatus: false,
}

const REACHABILITY_PARSE: CompareParseOptions = {
  requireMergeBase: true,
  requireFileSha: false,
  requireKnownFileStatus: false,
}

const SINGLE_STEP_PARSE: CompareParseOptions = {
  requireMergeBase: true,
  requireFileSha: false,
  requireKnownFileStatus: true,
}

const MERGE_PROOF_PARSE: CompareParseOptions = {
  requireMergeBase: true,
  requireFileSha: true,
  requireKnownFileStatus: true,
}

/**
 * Determines which additional GitHub compare payloads must be fetched to verify a post-approval
 * first-parent chain that includes one or more 2-parent merge commits.
 */
export function requiredComparisons(
  compareRaw: unknown,
  approvedSha: string,
  head: string,
  base: string,
): ComparePair[] {
  const parsed = parseCompareResult(
    compareRaw,
    `between ${approvedSha} and ${head}`,
    TOP_LEVEL_PARSE,
  )
  if (parsed.kind !== 'ok') return []
  const { compare } = parsed
  if (compare.status !== 'ahead' || compare.behindBy !== 0) return []
  if (compare.mergeBaseSha !== approvedSha) return []
  const chain = extractFirstParentChain(compare.commits, approvedSha, head)
  if (chain.kind !== 'steps' || chain.mergeCount === 0) return []
  return collectStepComparePairs(chain.steps, base)
}

/**
 * Verifies that `approvedSha` is an ancestor of `head` and that every post-approval change is
 * either Markdown-only (`.md` / `.markdown`) or a conflict-free 2-parent merge from `base`.
 */
export function evaluateAncestry(inputs: {
  readonly compare: unknown
  readonly comparisons?: unknown
  readonly approvedSha: string
  readonly head: string
  readonly base: string
}): AncestryEvaluation {
  const { approvedSha, head, base } = inputs
  const parsed = parseCompareResult(
    inputs.compare,
    `between ${approvedSha} and ${head}`,
    TOP_LEVEL_PARSE,
  )
  if (parsed.kind === 'invalid') return { ok: false, errors: parsed.errors }
  if (parsed.kind === 'not-found') {
    return {
      ok: true,
      refusals: [
        `approved SHA ${approvedSha} is not an ancestor of head ${head} (GitHub compare returned 404: ${parsed.message})`,
      ],
    }
  }
  return evaluateParsedTopCompare(parsed.compare, inputs.comparisons, approvedSha, head, base)
}

function evaluateParsedTopCompare(
  compare: ParsedCompare,
  rawComparisons: unknown,
  approvedSha: string,
  head: string,
  base: string,
): AncestryEvaluation {
  if (compare.status !== 'ahead' || compare.behindBy !== 0) {
    return {
      ok: true,
      refusals: [
        `approved SHA ${approvedSha} is not an ancestor of head ${head} (compare status "${compare.status}", ahead ${compare.aheadBy}, behind ${compare.behindBy})`,
      ],
    }
  }
  if (compare.mergeBaseSha !== undefined && compare.mergeBaseSha !== approvedSha) {
    return {
      ok: true,
      refusals: [
        `approved SHA ${approvedSha} is not an ancestor of head ${head} (merge base is ${compare.mergeBaseSha})`,
      ],
    }
  }
  const chain = extractFirstParentChain(compare.commits, approvedSha, head)
  if (chain.kind === 'invalid') return { ok: false, errors: [chain.error] }
  if (chain.kind === 'refuse') return { ok: true, refusals: [chain.reason] }
  if (chain.kind === 'steps' && chain.mergeCount > 0) {
    return evaluateMergeChain(
      compare,
      chain.steps,
      chain.mergeCount,
      rawComparisons,
      approvedSha,
      head,
      base,
    )
  }
  const offending = nonMarkdownFiles(compare.files)
  if (offending.length === 0) {
    return { ok: true, refusals: [], summary: describePostApproval(0, compare.commits.length) }
  }
  return {
    ok: true,
    refusals: [
      `non-Markdown files changed between approved SHA ${approvedSha} and head ${head}: ${offending.join(', ')}`,
    ],
  }
}

function evaluateMergeChain(
  compare: ParsedCompare,
  steps: readonly ChainStep[],
  mergeCount: number,
  rawComparisons: unknown,
  approvedSha: string,
  head: string,
  base: string,
): AncestryEvaluation {
  if (compare.mergeBaseSha !== approvedSha) {
    return {
      ok: false,
      errors: [
        `compare response between ${approvedSha} and ${head} is missing merge_base_commit.sha`,
      ],
    }
  }
  if (!isRecord(rawComparisons)) {
    return {
      ok: false,
      errors: [
        `missing comparisons map required to verify base merges between ${approvedSha} and ${head}`,
      ],
    }
  }
  return verifyChainSteps(steps, mergeCount, rawComparisons, approvedSha, head, base)
}

function verifyChainSteps(
  steps: readonly ChainStep[],
  mergeCount: number,
  comparisons: Record<string, unknown>,
  approvedSha: string,
  head: string,
  base: string,
): AncestryEvaluation {
  const errors: string[] = []
  const refusals: string[] = []
  for (const step of steps) {
    const outcome =
      step.kind === 'merge'
        ? verifyMergeStep(step, base, comparisons)
        : verifySingleStep(step, approvedSha, head, comparisons)
    if (!outcome.ok) {
      errors.push(...outcome.errors)
      continue
    }
    refusals.push(...outcome.refusals)
  }
  if (errors.length > 0) return { ok: false, errors }
  if (refusals.length > 0) return { ok: true, refusals }
  const singleCount = steps.length - mergeCount
  return { ok: true, refusals: [], summary: describePostApproval(mergeCount, singleCount) }
}

function verifySingleStep(
  step: Extract<ChainStep, { readonly kind: 'single' }>,
  approvedSha: string,
  head: string,
  comparisons: Record<string, unknown>,
): AncestryEvaluation {
  const key = compareKey(step.parent, step.sha)
  const parsed = parseCompareResult(comparisons[key], `for ${key}`, SINGLE_STEP_PARSE)
  if (parsed.kind === 'invalid') return { ok: false, errors: parsed.errors }
  if (parsed.kind === 'not-found') {
    return {
      ok: false,
      errors: [
        `compare response for ${key} returned 404 for recorded parent ${step.parent} of commit ${step.sha}: ${parsed.message}`,
      ],
    }
  }
  const { compare } = parsed
  if (
    compare.status !== 'ahead' ||
    compare.behindBy !== 0 ||
    compare.mergeBaseSha !== step.parent
  ) {
    return {
      ok: false,
      errors: [
        `compare response for ${key} does not confirm parent ${step.parent} is an ancestor of ${step.sha}`,
      ],
    }
  }
  const offending = nonMarkdownFiles(compare.files)
  if (offending.length === 0) return { ok: true, refusals: [] }
  return {
    ok: true,
    refusals: [
      `commit ${step.sha} between approved SHA ${approvedSha} and head ${head} modifies non-Markdown file(s): ${offending.join(', ')}`,
    ],
  }
}

function verifyMergeStep(
  step: Extract<ChainStep, { readonly kind: 'merge' }>,
  base: string,
  comparisons: Record<string, unknown>,
): AncestryEvaluation {
  const reachability = verifyBaseReachability(step, base, comparisons)
  if (!reachability.ok || reachability.refusals.length > 0) return reachability
  const proofs = loadMergeProofs(step, comparisons)
  if (proofs.kind === 'invalid') return { ok: false, errors: proofs.errors }
  if (proofs.kind === 'refuse') return { ok: true, refusals: [proofs.reason] }
  return checkCleanMergeInvariants(step, base, proofs)
}

function verifyBaseReachability(
  step: Extract<ChainStep, { readonly kind: 'merge' }>,
  base: string,
  comparisons: Record<string, unknown>,
): AncestryEvaluation {
  const baseRef = baseHeadRef(base)
  const key = compareKey(baseRef, step.secondParent)
  const parsed = parseCompareResult(comparisons[key], `for ${key}`, REACHABILITY_PARSE)
  if (parsed.kind === 'invalid') return { ok: false, errors: parsed.errors }
  if (parsed.kind === 'not-found') {
    return {
      ok: true,
      refusals: [
        `merge commit ${step.sha} has second parent ${step.secondParent} not reachable from base branch "${base}" (GitHub compare returned 404: ${parsed.message})`,
      ],
    }
  }
  const { compare } = parsed
  const isAncestor =
    (compare.status === 'behind' || compare.status === 'identical') &&
    compare.aheadBy === 0 &&
    compare.mergeBaseSha === step.secondParent
  if (isAncestor) return { ok: true, refusals: [] }
  return {
    ok: true,
    refusals: [
      `merge commit ${step.sha} has second parent ${step.secondParent} not reachable from base branch "${base}" (compare status "${compare.status}", ahead ${compare.aheadBy}, behind ${compare.behindBy})`,
    ],
  }
}

type MergeProofs =
  | {
      readonly kind: 'ok'
      readonly p1ToP2: ParsedCompare
      readonly p2ToP1: ParsedCompare
      readonly p1ToM: ParsedCompare
      readonly p2ToM: ParsedCompare
    }
  | { readonly kind: 'refuse'; readonly reason: string }
  | { readonly kind: 'invalid'; readonly errors: readonly string[] }

function loadMergeProofs(
  step: Extract<ChainStep, { readonly kind: 'merge' }>,
  comparisons: Record<string, unknown>,
): MergeProofs {
  const errors: string[] = []
  const p1ToP2 = parseParentPairCompare(
    step,
    step.firstParent,
    step.secondParent,
    comparisons,
    errors,
  )
  const p2ToP1 = parseParentPairCompare(
    step,
    step.secondParent,
    step.firstParent,
    comparisons,
    errors,
  )
  const p1ToM = parseParentToMergeCompare(step.firstParent, step.sha, comparisons, errors)
  const p2ToM = parseParentToMergeCompare(step.secondParent, step.sha, comparisons, errors)
  if (errors.length > 0) return { kind: 'invalid', errors }
  if (p1ToP2.kind === 'not-found') {
    return {
      kind: 'refuse',
      reason: `merge commit ${step.sha} has no common ancestor between parents ${step.firstParent} and ${step.secondParent} (GitHub compare returned 404: ${p1ToP2.message})`,
    }
  }
  if (p2ToP1.kind === 'not-found') {
    return {
      kind: 'refuse',
      reason: `merge commit ${step.sha} has no common ancestor between parents ${step.firstParent} and ${step.secondParent} (GitHub compare returned 404: ${p2ToP1.message})`,
    }
  }
  if (p1ToP2.kind !== 'ok' || p2ToP1.kind !== 'ok' || p1ToM === undefined || p2ToM === undefined) {
    return { kind: 'invalid', errors: [`incomplete merge proof payloads for commit ${step.sha}`] }
  }
  return { kind: 'ok', p1ToP2: p1ToP2.compare, p2ToP1: p2ToP1.compare, p1ToM, p2ToM }
}

function parseParentPairCompare(
  step: Extract<ChainStep, { readonly kind: 'merge' }>,
  left: string,
  right: string,
  comparisons: Record<string, unknown>,
  errors: string[],
): ParsedCompareResult {
  const key = compareKey(left, right)
  const parsed = parseCompareResult(comparisons[key], `for ${key}`, MERGE_PROOF_PARSE)
  if (parsed.kind === 'invalid') {
    errors.push(...parsed.errors)
    return parsed
  }
  if (parsed.kind === 'ok' && parsed.compare.mergeBaseSha === undefined) {
    errors.push(`compare response for ${key} (merge ${step.sha}) is missing merge_base_commit.sha`)
    return { kind: 'invalid', errors: [] }
  }
  return parsed
}

function parseParentToMergeCompare(
  parent: string,
  mergeSha: string,
  comparisons: Record<string, unknown>,
  errors: string[],
): ParsedCompare | undefined {
  const key = compareKey(parent, mergeSha)
  const parsed = parseCompareResult(comparisons[key], `for ${key}`, MERGE_PROOF_PARSE)
  if (parsed.kind === 'invalid') {
    errors.push(...parsed.errors)
    return undefined
  }
  if (parsed.kind === 'not-found') {
    errors.push(
      `compare response for ${key} returned 404 for recorded parent ${parent} of merge commit ${mergeSha}: ${parsed.message}`,
    )
    return undefined
  }
  const { compare } = parsed
  if (compare.status !== 'ahead' || compare.behindBy !== 0 || compare.mergeBaseSha !== parent) {
    errors.push(
      `compare response for ${key} does not confirm parent ${parent} is an ancestor of merge commit ${mergeSha}`,
    )
    return undefined
  }
  return compare
}

function checkCleanMergeInvariants(
  step: Extract<ChainStep, { readonly kind: 'merge' }>,
  base: string,
  proofs: Extract<MergeProofs, { readonly kind: 'ok' }>,
): AncestryEvaluation {
  if (proofs.p1ToP2.mergeBaseSha !== proofs.p2ToP1.mergeBaseSha) {
    return {
      ok: true,
      refusals: [
        `merge commit ${step.sha} has inconsistent merge bases between parents ${step.firstParent} and ${step.secondParent} (${proofs.p1ToP2.mergeBaseSha ?? 'missing'} vs ${proofs.p2ToP1.mergeBaseSha ?? 'missing'})`,
      ],
    }
  }
  const prPaths = nonMarkdownTouchedPaths(proofs.p2ToP1.files)
  const basePaths = nonMarkdownTouchedPaths(proofs.p1ToP2.files)
  const overlap = Array.from(prPaths)
    .filter((path) => basePaths.has(path))
    .sort()
  if (overlap.length > 0) {
    return {
      ok: true,
      refusals: [
        `merge commit ${step.sha} touches non-Markdown file(s) modified on both PR and base branch "${base}" (requires re-review): ${overlap.join(', ')}`,
      ],
    }
  }
  const refusals = checkParentDiffsAgainstMerge(step, basePaths, prPaths, proofs)
  return { ok: true, refusals }
}

function checkParentDiffsAgainstMerge(
  step: Extract<ChainStep, { readonly kind: 'merge' }>,
  basePaths: ReadonlySet<string>,
  prPaths: ReadonlySet<string>,
  proofs: Extract<MergeProofs, { readonly kind: 'ok' }>,
): string[] {
  const refusals: string[] = []
  const delta1 = nonMarkdownTouchedPaths(proofs.p1ToM.files)
  const extraFromP1 = diffSets(delta1, basePaths)
  if (extraFromP1.length > 0) {
    refusals.push(
      `merge commit ${step.sha} modifies non-Markdown file(s) not introduced by base parent ${step.secondParent}: ${extraFromP1.join(', ')}`,
    )
  }
  const missingFromBase = diffSets(basePaths, delta1)
  if (missingFromBase.length > 0) {
    refusals.push(
      `merge commit ${step.sha} omits non-Markdown file(s) from base parent ${step.secondParent}: ${missingFromBase.join(', ')}`,
    )
  }
  const alteredVsBase = mismatchedNonMarkdownBlobs(proofs.p1ToM.files, proofs.p1ToP2.files)
  if (alteredVsBase.length > 0) {
    refusals.push(
      `merge commit ${step.sha} altered non-Markdown file(s) compared to base parent ${step.secondParent}: ${alteredVsBase.join(', ')}`,
    )
  }
  const delta2 = nonMarkdownTouchedPaths(proofs.p2ToM.files)
  const extraFromP2 = diffSets(delta2, prPaths)
  if (extraFromP2.length > 0) {
    refusals.push(
      `merge commit ${step.sha} modifies non-Markdown file(s) relative to base parent ${step.secondParent} beyond first parent ${step.firstParent}: ${extraFromP2.join(', ')}`,
    )
  }
  const missingFromPr = diffSets(prPaths, delta2)
  if (missingFromPr.length > 0) {
    refusals.push(
      `merge commit ${step.sha} omits non-Markdown file(s) from first parent ${step.firstParent}: ${missingFromPr.join(', ')}`,
    )
  }
  const alteredVsPr = mismatchedNonMarkdownBlobs(proofs.p2ToM.files, proofs.p2ToP1.files)
  if (alteredVsPr.length > 0) {
    refusals.push(
      `merge commit ${step.sha} altered non-Markdown file(s) compared to first parent ${step.firstParent}: ${alteredVsPr.join(', ')}`,
    )
  }
  return refusals
}

function collectStepComparePairs(steps: readonly ChainStep[], base: string): ComparePair[] {
  const seen = new Set<string>()
  const pairs: ComparePair[] = []
  const add = (left: string, right: string): void => {
    const key = compareKey(left, right)
    if (seen.has(key)) return
    seen.add(key)
    pairs.push({ key, base: left, head: right })
  }
  const baseRef = baseHeadRef(base)
  for (const step of steps) {
    if (step.kind === 'single') {
      add(step.parent, step.sha)
      continue
    }
    add(baseRef, step.secondParent)
    add(step.firstParent, step.sha)
    add(step.secondParent, step.sha)
    add(step.firstParent, step.secondParent)
    add(step.secondParent, step.firstParent)
  }
  return pairs
}

function extractFirstParentChain(
  commits: readonly CompareCommit[],
  approvedSha: string,
  head: string,
): ChainExtraction {
  const indexed = indexCommits(commits)
  if (!indexed.ok) return { kind: 'invalid', error: indexed.error }
  if (!indexed.anyHasParents) return { kind: 'no-parent-metadata' }
  return walkFirstParentChain(indexed.bySha, approvedSha, head)
}

function indexCommits(commits: readonly CompareCommit[]):
  | {
      readonly ok: true
      readonly bySha: ReadonlyMap<string, CompareCommit>
      readonly anyHasParents: boolean
    }
  | { readonly ok: false; readonly error: string } {
  const bySha = new Map<string, CompareCommit>()
  let anyHasParents = false
  for (const commit of commits) {
    if (commit.parents !== undefined) anyHasParents = true
    const existing = bySha.get(commit.sha)
    if (existing !== undefined && !sameParents(existing.parents, commit.parents)) {
      return {
        ok: false,
        error: `compare.commits contains duplicate commit ${commit.sha} with conflicting parents`,
      }
    }
    bySha.set(commit.sha, commit)
  }
  return { ok: true, bySha, anyHasParents }
}

function walkFirstParentChain(
  bySha: ReadonlyMap<string, CompareCommit>,
  approvedSha: string,
  head: string,
): ChainExtraction {
  const visited = new Set<string>()
  const reversed: ChainStep[] = []
  let mergeCount = 0
  let cur = head
  while (cur !== approvedSha) {
    if (visited.has(cur)) {
      return {
        kind: 'invalid',
        error: `cycle detected in compare.commits while walking first-parent chain from ${head} to ${approvedSha}`,
      }
    }
    visited.add(cur)
    const commit = bySha.get(cur)
    if (commit === undefined) return missingCommitResult(cur, approvedSha, head)
    if (commit.parents === undefined) {
      return {
        kind: 'invalid',
        error: `compare.commits entry for ${cur} is missing parents metadata`,
      }
    }
    const stepResult = stepFromCommit(cur, commit.parents, approvedSha, head)
    if (stepResult.kind === 'refuse') return stepResult
    if (stepResult.step.kind === 'merge') mergeCount += 1
    reversed.push(stepResult.step)
    cur = stepResult.next
  }
  reversed.reverse()
  return { kind: 'steps', steps: reversed, mergeCount }
}

function missingCommitResult(cur: string, approvedSha: string, head: string): ChainExtraction {
  if (cur === head) {
    return { kind: 'invalid', error: `compare.commits does not contain head commit ${head}` }
  }
  return {
    kind: 'refuse',
    reason: `approved SHA ${approvedSha} is not on the first-parent chain of head ${head} (stopped at ${cur})`,
  }
}

function stepFromCommit(
  sha: string,
  parents: readonly string[],
  approvedSha: string,
  head: string,
):
  | { readonly kind: 'ok'; readonly step: ChainStep; readonly next: string }
  | { readonly kind: 'refuse'; readonly reason: string } {
  const first = parents[0]
  const second = parents[1]
  if (parents.length === 1 && first !== undefined) {
    return { kind: 'ok', step: { kind: 'single', sha, parent: first }, next: first }
  }
  if (parents.length === 2 && first !== undefined && second !== undefined) {
    return {
      kind: 'ok',
      step: { kind: 'merge', sha, firstParent: first, secondParent: second },
      next: first,
    }
  }
  return {
    kind: 'refuse',
    reason: `commit ${sha} between approved SHA ${approvedSha} and head ${head} has ${parents.length} parents (only single-parent Markdown-only commits and 2-parent base merges are allowed)`,
  }
}

function parseCompareResult(
  raw: unknown,
  label: string,
  options: CompareParseOptions,
): ParsedCompareResult {
  if (raw === undefined || raw === null) {
    return { kind: 'invalid', errors: [`compare response ${label} is missing`] }
  }
  if (!isRecord(raw)) {
    return { kind: 'invalid', errors: [`compare response ${label} must be a JSON object`] }
  }
  if (raw.status === '404' && typeof raw.message === 'string') {
    return { kind: 'not-found', message: raw.message }
  }
  return parseCompareObject(raw, label, options)
}

function parseCompareObject(
  raw: Record<string, unknown>,
  label: string,
  options: CompareParseOptions,
): ParsedCompareResult {
  const errors: string[] = []
  const status = parseCompareStatus(raw.status, label, errors)
  const aheadBy = nonNegInt(raw.ahead_by, `compare ${label}.ahead_by`, errors)
  const behindBy = nonNegInt(raw.behind_by, `compare ${label}.behind_by`, errors)
  const totalCommits = nonNegInt(raw.total_commits, `compare ${label}.total_commits`, errors)
  const commits = parseCompareCommits(raw.commits, label, errors)
  const files = parseCompareFiles(raw.files, label, options, errors)
  const mergeBaseSha = parseMergeBaseSha(
    raw.merge_base_commit,
    label,
    options.requireMergeBase,
    errors,
  )
  if (
    errors.length > 0 ||
    status === undefined ||
    aheadBy === undefined ||
    behindBy === undefined ||
    totalCommits === undefined ||
    commits === undefined ||
    files === undefined
  ) {
    return { kind: 'invalid', errors }
  }
  const consistencyError = checkCompareConsistency(
    label,
    status,
    aheadBy,
    behindBy,
    totalCommits,
    commits.length,
    files.length,
  )
  if (consistencyError !== undefined) return { kind: 'invalid', errors: [consistencyError] }
  return {
    kind: 'ok',
    compare: { status, aheadBy, behindBy, totalCommits, commits, files, mergeBaseSha },
  }
}

function parseCompareStatus(
  value: unknown,
  label: string,
  errors: string[],
): CompareStatus | undefined {
  if (value === 'ahead' || value === 'behind' || value === 'diverged' || value === 'identical') {
    return value
  }
  errors.push(`compare response ${label} has unsupported status "${String(value)}"`)
  return undefined
}

function parseCompareCommits(
  raw: unknown,
  label: string,
  errors: string[],
): CompareCommit[] | undefined {
  if (!Array.isArray(raw)) {
    errors.push(`compare ${label}.commits must be an array`)
    return undefined
  }
  const parsed: CompareCommit[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const entry = parseOneCompareCommit(raw[index], `compare ${label}.commits[${index}]`, errors)
    if (entry !== undefined) parsed.push(entry)
  }
  return parsed
}

function parseOneCompareCommit(
  item: unknown,
  label: string,
  errors: string[],
): CompareCommit | undefined {
  if (!isRecord(item)) {
    errors.push(`${label} must be an object`)
    return undefined
  }
  const sha = typeof item.sha === 'string' && FULL_SHA.test(item.sha) ? item.sha : undefined
  if (sha === undefined) errors.push(`${label}.sha must be a 40-character hex SHA`)
  const parents = parseCommitParents(item.parents, `${label}.parents`, errors)
  if (sha === undefined || parents === 'invalid') return undefined
  return { sha, parents }
}

function parseCommitParents(
  raw: unknown,
  label: string,
  errors: string[],
): readonly string[] | undefined | 'invalid' {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    errors.push(`${label} must be an array`)
    return 'invalid'
  }
  const parents: string[] = []
  let ok = true
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index]
    const sha =
      isRecord(entry) && typeof entry.sha === 'string' && FULL_SHA.test(entry.sha)
        ? entry.sha
        : undefined
    if (sha === undefined) {
      errors.push(`${label}[${index}].sha must be a 40-character hex SHA`)
      ok = false
      continue
    }
    parents.push(sha)
  }
  return ok ? parents : 'invalid'
}

function parseCompareFiles(
  raw: unknown,
  label: string,
  options: CompareParseOptions,
  errors: string[],
): CompareFile[] | undefined {
  if (!Array.isArray(raw)) {
    errors.push(`compare ${label}.files must be an array`)
    return undefined
  }
  const parsed: CompareFile[] = []
  const seenFilenames = new Set<string>()
  for (let index = 0; index < raw.length; index += 1) {
    const entry = parseOneCompareFile(
      raw[index],
      `compare ${label}.files[${index}]`,
      options,
      errors,
    )
    if (entry === undefined) continue
    if (seenFilenames.has(entry.filename)) {
      errors.push(`compare ${label}.files contains duplicate filename "${entry.filename}"`)
      continue
    }
    seenFilenames.add(entry.filename)
    parsed.push(entry)
  }
  return parsed
}

function parseOneCompareFile(
  item: unknown,
  label: string,
  options: CompareParseOptions,
  errors: string[],
): CompareFile | undefined {
  if (!isRecord(item)) {
    errors.push(`${label} must be an object`)
    return undefined
  }
  const filename =
    typeof item.filename === 'string' && item.filename.trim() !== '' ? item.filename : undefined
  if (filename === undefined) errors.push(`${label}.filename must be a non-empty string`)
  const status = parseFileStatus(item.status, label, options.requireKnownFileStatus, errors)
  const sha = parseFileSha(item.sha, label, options.requireFileSha, errors)
  const previous = parsePreviousFilename(item.previous_filename, status, label, errors)
  if (
    filename === undefined ||
    status === undefined ||
    sha === 'invalid' ||
    previous === 'invalid'
  ) {
    return undefined
  }
  return { filename, status, sha, previousFilename: previous }
}

function parseFileStatus(
  value: unknown,
  label: string,
  requireKnown: boolean,
  errors: string[],
): string | undefined {
  if (typeof value !== 'string' || value === '') {
    errors.push(`${label}.status must be a non-empty string`)
    return undefined
  }
  if (requireKnown && !COMPARE_FILE_STATUSES.has(value)) {
    errors.push(`${label}.status "${value}" is unsupported`)
    return undefined
  }
  return value
}

function parseFileSha(
  value: unknown,
  label: string,
  required: boolean,
  errors: string[],
): string | undefined | 'invalid' {
  if (value === undefined || value === null) {
    if (!required) return undefined
    errors.push(`${label}.sha must be a 40-character hex SHA`)
    return 'invalid'
  }
  if (typeof value === 'string' && FULL_SHA.test(value)) return value
  errors.push(`${label}.sha must be a 40-character hex SHA`)
  return 'invalid'
}

function parsePreviousFilename(
  value: unknown,
  status: string | undefined,
  label: string,
  errors: string[],
): string | undefined | 'invalid' {
  if (value === null || value === undefined) {
    if (status === 'renamed') {
      errors.push(`${label}.previous_filename is required when status is "renamed"`)
      return 'invalid'
    }
    return undefined
  }
  if (typeof value === 'string' && value.trim() !== '') return value
  errors.push(`${label}.previous_filename must be a non-empty string`)
  return 'invalid'
}

function parseMergeBaseSha(
  raw: unknown,
  label: string,
  required: boolean,
  errors: string[],
): string | undefined {
  if (raw === null || raw === undefined) {
    if (required)
      errors.push(`compare ${label}.merge_base_commit.sha must be a 40-character hex SHA`)
    return undefined
  }
  if (!isRecord(raw) || typeof raw.sha !== 'string' || !FULL_SHA.test(raw.sha)) {
    errors.push(`compare ${label}.merge_base_commit.sha must be a 40-character hex SHA`)
    return undefined
  }
  return raw.sha
}

function checkCompareConsistency(
  label: string,
  status: CompareStatus,
  aheadBy: number,
  behindBy: number,
  totalCommits: number,
  returnedCommits: number,
  returnedFiles: number,
): string | undefined {
  if (
    totalCommits > COMPARE_MAX_COMMITS ||
    totalCommits > returnedCommits ||
    aheadBy > returnedCommits
  ) {
    return `compare response ${label} is truncated (${returnedCommits} of ${totalCommits} commits returned; GitHub compare API caps at ${COMPARE_MAX_COMMITS} commits)`
  }
  if (returnedFiles >= COMPARE_MAX_FILES) {
    return `compare response ${label} returned ${returnedFiles} files and may be truncated (GitHub compare API caps at ${COMPARE_MAX_FILES} files)`
  }
  if (status === 'ahead' && (aheadBy === 0 || totalCommits === 0)) {
    return `compare response ${label} reports status "ahead" with zero commits`
  }
  if (status === 'ahead' && behindBy !== 0) {
    return `compare response ${label} reports status "ahead" with behind_by ${behindBy}`
  }
  if (status === 'diverged' && (aheadBy === 0 || behindBy === 0 || totalCommits === 0)) {
    return `compare response ${label} reports status "diverged" with invalid ahead/behind counts (${aheadBy}/${behindBy})`
  }
  if (status === 'identical' && behindBy !== 0) {
    return `compare response ${label} reports status "identical" with behind_by ${behindBy}`
  }
  if (status === 'behind' && behindBy === 0) {
    return `compare response ${label} reports status "behind" with behind_by 0`
  }
  if (
    (status === 'behind' || status === 'identical') &&
    (aheadBy !== 0 || totalCommits !== 0 || returnedCommits !== 0 || returnedFiles !== 0)
  ) {
    return `compare response ${label} reports status "${status}" with unexpected commits or files`
  }
  return undefined
}

function nonMarkdownFiles(files: readonly CompareFile[]): string[] {
  const offending: string[] = []
  for (const file of files) {
    const newOk = isMarkdownPath(file.filename)
    const prevOk = file.previousFilename === undefined || isMarkdownPath(file.previousFilename)
    if (newOk && prevOk) continue
    offending.push(
      file.previousFilename === undefined
        ? file.filename
        : `${file.previousFilename} -> ${file.filename}`,
    )
  }
  return offending
}

function nonMarkdownTouchedPaths(files: readonly CompareFile[]): Set<string> {
  const paths = new Set<string>()
  for (const file of files) {
    if (!isMarkdownPath(file.filename)) paths.add(file.filename)
    if (
      file.status === 'renamed' &&
      file.previousFilename !== undefined &&
      !isMarkdownPath(file.previousFilename)
    ) {
      paths.add(file.previousFilename)
    }
  }
  return paths
}

function mismatchedNonMarkdownBlobs(
  actualFiles: readonly CompareFile[],
  expectedFiles: readonly CompareFile[],
): string[] {
  const expectedByPath = new Map<string, CompareFile>()
  for (const file of expectedFiles) {
    if (!isMarkdownPath(file.filename)) expectedByPath.set(file.filename, file)
  }
  const altered: string[] = []
  for (const file of actualFiles) {
    if (isMarkdownPath(file.filename)) continue
    const expected = expectedByPath.get(file.filename)
    if (expected === undefined) continue
    const sameRemoval = (file.status === 'removed') === (expected.status === 'removed')
    if (!sameRemoval || file.sha !== expected.sha) altered.push(file.filename)
  }
  altered.sort()
  return altered
}

function diffSets(left: ReadonlySet<string>, right: ReadonlySet<string>): string[] {
  const extra: string[] = []
  for (const item of left) {
    if (!right.has(item)) extra.push(item)
  }
  extra.sort()
  return extra
}

function sameParents(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false
  }
  return true
}

function describePostApproval(mergeCount: number, singleCount: number): string {
  if (mergeCount === 0) return 'followed by Markdown-only commits'
  const mergePart = mergeCount === 1 ? 'clean base merge' : `${mergeCount} clean base merges`
  if (singleCount === 0) return `followed by ${mergePart}`
  const mdPart = singleCount === 1 ? 'Markdown-only commit' : 'Markdown-only commits'
  return `followed by ${mergePart} and ${mdPart}`
}

function baseHeadRef(base: string): string {
  return `refs/heads/${base}`
}

function compareKey(left: string, right: string): string {
  return `${left}...${right}`
}

function isMarkdownPath(path: string): boolean {
  return MARKDOWN_PATH.test(path)
}

function nonNegInt(value: unknown, label: string, errors: string[]): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  errors.push(`${label} must be a non-negative integer`)
  return undefined
}
