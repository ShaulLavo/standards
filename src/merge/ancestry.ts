import { isRecord } from '../files.ts'

export interface PostApprovalCommitChange {
  readonly path: string
  readonly oldMode: string
  readonly newMode: string
}

export type PostApprovalStep =
  | {
      readonly kind: 'single'
      readonly sha: string
      readonly parent: string
      readonly changes: readonly PostApprovalCommitChange[]
    }
  | {
      readonly kind: 'merge'
      readonly sha: string
      readonly firstParent: string
      readonly secondParent: string
      readonly secondParentReachableFromBase: boolean
      readonly mergeTreeStatus: 'clean'
      readonly expectedTree: string
      readonly actualTree: string
    }
  | {
      readonly kind: 'merge'
      readonly sha: string
      readonly firstParent: string
      readonly secondParent: string
      readonly secondParentReachableFromBase: boolean
      readonly mergeTreeStatus: 'conflict'
      readonly conflictPaths: readonly string[]
      readonly actualTree: string
    }
  | {
      readonly kind: 'merge'
      readonly sha: string
      readonly firstParent: string
      readonly secondParent: string
      readonly secondParentReachableFromBase: boolean
      readonly mergeTreeStatus: 'unrelated-histories'
      readonly actualTree: string
    }

export type PostApprovalHistory =
  | {
      readonly kind: 'not-on-first-parent-chain'
      readonly isAncestor: boolean
      readonly stoppedAt?: string
    }
  | {
      readonly kind: 'unsupported-parents'
      readonly sha: string
      readonly parentCount: number
    }
  | {
      readonly kind: 'chain'
      readonly baseSha: string
      readonly steps: readonly PostApprovalStep[]
    }

export type AncestryEvaluation =
  | {
      readonly ok: true
      readonly refusals: readonly string[]
      readonly summary?: string
      readonly verifiedBaseSha?: string
    }
  | { readonly ok: false; readonly errors: readonly string[] }

const FULL_SHA = /^[0-9a-f]{40}$/
const GIT_MODE = /^[0-7]{6}$/
const REGULAR_OR_ABSENT_MODES = new Set(['000000', '100644'])
const MARKDOWN_PATH = /(?:^|\/)[^/]+\.(?:md|markdown)$/i

/**
 * Pure, fail-closed verification of post-approval history between `approvedSha` and `head`.
 * Every first-parent commit after `approvedSha` must be either:
 * - a single-parent commit modifying only regular (mode 100644) Markdown (`.md` / `.markdown`) files, or
 * - a 2-parent merge commit whose second parent is reachable from the immutable `baseSha` snapshot
 *   and whose tree strictly equals `git merge-tree --write-tree <P1> <P2>` with zero conflicts.
 */
export function evaluateAncestry(inputs: {
  readonly history: unknown
  readonly approvedSha: string
  readonly head: string
  readonly base: string
}): AncestryEvaluation {
  const parsed = parseHistory(inputs.history, inputs.approvedSha, inputs.head)
  if (!parsed.ok) return parsed
  return evaluateParsedHistory(parsed.history, inputs.approvedSha, inputs.head, inputs.base)
}

function evaluateParsedHistory(
  history: PostApprovalHistory,
  approvedSha: string,
  head: string,
  base: string,
): AncestryEvaluation {
  if (history.kind === 'not-on-first-parent-chain') {
    if (!history.isAncestor) {
      return {
        ok: true,
        refusals: [`approved SHA ${approvedSha} is not an ancestor of head ${head}`],
      }
    }
    const suffix = history.stoppedAt === undefined ? '' : ` (stopped at ${history.stoppedAt})`
    return {
      ok: true,
      refusals: [
        `approved SHA ${approvedSha} is not on the first-parent chain of head ${head}${suffix}`,
      ],
    }
  }
  if (history.kind === 'unsupported-parents') {
    return {
      ok: true,
      refusals: [
        `commit ${history.sha} between approved SHA ${approvedSha} and head ${head} has ${history.parentCount} parents (only single-parent Markdown-only commits and 2-parent base merges are allowed)`,
      ],
    }
  }
  return evaluateChain(history.steps, history.baseSha, approvedSha, head, base)
}

function evaluateChain(
  steps: readonly PostApprovalStep[],
  baseSha: string,
  approvedSha: string,
  head: string,
  base: string,
): AncestryEvaluation {
  const linkageError = verifyChainLinkage(steps, approvedSha, head)
  if (linkageError !== undefined) return { ok: false, errors: [linkageError] }

  const refusals: string[] = []
  let mergeCount = 0
  let singleCount = 0
  for (const step of steps) {
    if (step.kind === 'single') {
      singleCount += 1
      evaluateSingleStep(step, approvedSha, head, refusals)
      continue
    }
    mergeCount += 1
    evaluateMergeStep(step, base, baseSha, refusals)
  }
  if (refusals.length > 0) return { ok: true, refusals }
  return {
    ok: true,
    refusals: [],
    summary: describePostApproval(mergeCount, singleCount),
    ...(mergeCount > 0 ? { verifiedBaseSha: baseSha } : {}),
  }
}

function verifyChainLinkage(
  steps: readonly PostApprovalStep[],
  approvedSha: string,
  head: string,
): string | undefined {
  if (steps.length === 0) {
    return `post-approval history between ${approvedSha} and ${head} contains no commits`
  }
  const seen = new Set<string>([approvedSha])
  let expectedParent = approvedSha
  for (const step of steps) {
    const actualParent = step.kind === 'single' ? step.parent : step.firstParent
    if (actualParent !== expectedParent) {
      return `post-approval chain broke at ${step.sha}: expected first parent ${expectedParent}, got ${actualParent}`
    }
    if (seen.has(step.sha)) {
      return `post-approval chain contains duplicate or cyclic commit ${step.sha}`
    }
    seen.add(step.sha)
    expectedParent = step.sha
  }
  if (expectedParent !== head) {
    return `post-approval chain ended at ${expectedParent} instead of head ${head}`
  }
  return undefined
}

function evaluateSingleStep(
  step: Extract<PostApprovalStep, { readonly kind: 'single' }>,
  approvedSha: string,
  head: string,
  refusals: string[],
): void {
  const nonMarkdown = new Set<string>()
  const badModes = new Set<string>()
  for (const change of step.changes) {
    if (!MARKDOWN_PATH.test(change.path)) {
      nonMarkdown.add(change.path)
      continue
    }
    if (
      !REGULAR_OR_ABSENT_MODES.has(change.oldMode) ||
      !REGULAR_OR_ABSENT_MODES.has(change.newMode)
    ) {
      badModes.add(`${change.path} (${change.oldMode} -> ${change.newMode})`)
    }
  }
  if (nonMarkdown.size > 0) {
    const list = Array.from(nonMarkdown)
    list.sort()
    refusals.push(
      `commit ${step.sha} between approved SHA ${approvedSha} and head ${head} modifies non-Markdown file(s): ${list.join(', ')}`,
    )
  }
  if (badModes.size > 0) {
    const list = Array.from(badModes)
    list.sort()
    refusals.push(
      `commit ${step.sha} between approved SHA ${approvedSha} and head ${head} uses non-regular file mode on Markdown path(s): ${list.join(', ')}`,
    )
  }
}

function evaluateMergeStep(
  step: Extract<PostApprovalStep, { readonly kind: 'merge' }>,
  base: string,
  baseSha: string,
  refusals: string[],
): void {
  if (!step.secondParentReachableFromBase) {
    refusals.push(
      `merge commit ${step.sha} has second parent ${step.secondParent} not reachable from base branch "${base}" (snapshot ${baseSha})`,
    )
  }
  if (step.mergeTreeStatus === 'unrelated-histories') {
    refusals.push(
      `merge commit ${step.sha} has no common ancestor between parents ${step.firstParent} and ${step.secondParent}`,
    )
    return
  }
  if (step.mergeTreeStatus === 'conflict') {
    const paths = step.conflictPaths.length > 0 ? `: ${step.conflictPaths.join(', ')}` : ''
    refusals.push(
      `merge commit ${step.sha} between ${step.firstParent} and ${step.secondParent} is not conflict-free${paths}`,
    )
    return
  }
  if (step.actualTree !== step.expectedTree) {
    refusals.push(
      `merge commit ${step.sha} tree ${step.actualTree} does not match clean git merge-tree result ${step.expectedTree} for ${step.firstParent} and ${step.secondParent}`,
    )
  }
}

function parseHistory(
  raw: unknown,
  approvedSha: string,
  head: string,
):
  | { readonly ok: true; readonly history: PostApprovalHistory }
  | { readonly ok: false; readonly errors: readonly string[] } {
  const label = `post-approval history between ${approvedSha} and ${head}`
  if (raw === undefined || raw === null) {
    return { ok: false, errors: [`${label} is missing`] }
  }
  if (!isRecord(raw)) {
    return { ok: false, errors: [`${label} must be an object`] }
  }
  if (raw.kind === 'not-on-first-parent-chain') return parseNotOnChain(raw, label)
  if (raw.kind === 'unsupported-parents') return parseUnsupportedParents(raw, label)
  if (raw.kind === 'chain') return parseChainHistory(raw, label)
  return { ok: false, errors: [`${label} has unsupported kind "${String(raw.kind)}"`] }
}

function parseNotOnChain(
  raw: Record<string, unknown>,
  label: string,
):
  | { readonly ok: true; readonly history: PostApprovalHistory }
  | { readonly ok: false; readonly errors: readonly string[] } {
  const errors: string[] = []
  if (typeof raw.isAncestor !== 'boolean') {
    errors.push(`${label}.isAncestor must be a boolean`)
  }
  const stoppedAt =
    raw.stoppedAt === undefined ? undefined : parseSha(raw.stoppedAt, `${label}.stoppedAt`, errors)
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    history: {
      kind: 'not-on-first-parent-chain',
      isAncestor: raw.isAncestor as boolean,
      ...(stoppedAt === undefined ? {} : { stoppedAt }),
    },
  }
}

function parseUnsupportedParents(
  raw: Record<string, unknown>,
  label: string,
):
  | { readonly ok: true; readonly history: PostApprovalHistory }
  | { readonly ok: false; readonly errors: readonly string[] } {
  const errors: string[] = []
  const sha = parseSha(raw.sha, `${label}.sha`, errors)
  const parentCount =
    typeof raw.parentCount === 'number' &&
    Number.isSafeInteger(raw.parentCount) &&
    raw.parentCount >= 0 &&
    raw.parentCount !== 1 &&
    raw.parentCount !== 2
      ? raw.parentCount
      : undefined
  if (parentCount === undefined) {
    errors.push(`${label}.parentCount must be a non-negative integer other than 1 or 2`)
  }
  if (errors.length > 0 || sha === undefined || parentCount === undefined) {
    return { ok: false, errors }
  }
  return { ok: true, history: { kind: 'unsupported-parents', sha, parentCount } }
}

function parseChainHistory(
  raw: Record<string, unknown>,
  label: string,
):
  | { readonly ok: true; readonly history: PostApprovalHistory }
  | { readonly ok: false; readonly errors: readonly string[] } {
  const errors: string[] = []
  const baseSha = parseSha(raw.baseSha, `${label}.baseSha`, errors)
  const steps = parseSteps(raw.steps, `${label}.steps`, errors)
  if (errors.length > 0 || baseSha === undefined || steps === undefined) {
    return { ok: false, errors }
  }
  return { ok: true, history: { kind: 'chain', baseSha, steps } }
}

function parseSteps(raw: unknown, label: string, errors: string[]): PostApprovalStep[] | undefined {
  if (!Array.isArray(raw)) {
    errors.push(`${label} must be an array`)
    return undefined
  }
  const steps: PostApprovalStep[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const step = parseOneStep(raw[index], `${label}[${index}]`, errors)
    if (step !== undefined) steps.push(step)
  }
  return steps
}

function parseOneStep(raw: unknown, label: string, errors: string[]): PostApprovalStep | undefined {
  if (!isRecord(raw)) {
    errors.push(`${label} must be an object`)
    return undefined
  }
  if (raw.kind === 'single') return parseSingleStep(raw, label, errors)
  if (raw.kind === 'merge') return parseMergeStep(raw, label, errors)
  errors.push(`${label}.kind must be "single" or "merge"`)
  return undefined
}

function parseSingleStep(
  raw: Record<string, unknown>,
  label: string,
  errors: string[],
): PostApprovalStep | undefined {
  const sha = parseSha(raw.sha, `${label}.sha`, errors)
  const parent = parseSha(raw.parent, `${label}.parent`, errors)
  const changes = parseChanges(raw.changes, `${label}.changes`, errors)
  if (sha === undefined || parent === undefined || changes === undefined) return undefined
  return { kind: 'single', sha, parent, changes }
}

function parseChanges(
  raw: unknown,
  label: string,
  errors: string[],
): PostApprovalCommitChange[] | undefined {
  if (!Array.isArray(raw)) {
    errors.push(`${label} must be an array`)
    return undefined
  }
  const changes: PostApprovalCommitChange[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index]
    const itemLabel = `${label}[${index}]`
    if (!isRecord(item)) {
      errors.push(`${itemLabel} must be an object`)
      continue
    }
    const path = typeof item.path === 'string' && item.path !== '' ? item.path : undefined
    const oldMode =
      typeof item.oldMode === 'string' && GIT_MODE.test(item.oldMode) ? item.oldMode : undefined
    const newMode =
      typeof item.newMode === 'string' && GIT_MODE.test(item.newMode) ? item.newMode : undefined
    if (path === undefined) errors.push(`${itemLabel}.path must be a non-empty string`)
    if (oldMode === undefined) errors.push(`${itemLabel}.oldMode must be a 6-digit octal Git mode`)
    if (newMode === undefined) errors.push(`${itemLabel}.newMode must be a 6-digit octal Git mode`)
    if (path !== undefined && oldMode !== undefined && newMode !== undefined) {
      changes.push({ path, oldMode, newMode })
    }
  }
  return changes
}

function parseMergeStep(
  raw: Record<string, unknown>,
  label: string,
  errors: string[],
): PostApprovalStep | undefined {
  const sha = parseSha(raw.sha, `${label}.sha`, errors)
  const firstParent = parseSha(raw.firstParent, `${label}.firstParent`, errors)
  const secondParent = parseSha(raw.secondParent, `${label}.secondParent`, errors)
  const actualTree = parseSha(raw.actualTree, `${label}.actualTree`, errors)
  const reachable = typeof raw.secondParentReachableFromBase === 'boolean'
  if (!reachable) errors.push(`${label}.secondParentReachableFromBase must be a boolean`)
  if (
    sha === undefined ||
    firstParent === undefined ||
    secondParent === undefined ||
    actualTree === undefined ||
    !reachable
  ) {
    return undefined
  }
  const baseFields = {
    kind: 'merge' as const,
    sha,
    firstParent,
    secondParent,
    secondParentReachableFromBase: raw.secondParentReachableFromBase as boolean,
    actualTree,
  }
  return parseMergeTreeFields(raw, label, baseFields, errors)
}

function parseMergeTreeFields(
  raw: Record<string, unknown>,
  label: string,
  baseFields: {
    readonly kind: 'merge'
    readonly sha: string
    readonly firstParent: string
    readonly secondParent: string
    readonly secondParentReachableFromBase: boolean
    readonly actualTree: string
  },
  errors: string[],
): PostApprovalStep | undefined {
  if (raw.mergeTreeStatus === 'clean') {
    const expectedTree = parseSha(raw.expectedTree, `${label}.expectedTree`, errors)
    if (expectedTree === undefined) return undefined
    return { ...baseFields, mergeTreeStatus: 'clean', expectedTree }
  }
  if (raw.mergeTreeStatus === 'conflict') {
    const conflictPaths = parseStringArray(raw.conflictPaths, `${label}.conflictPaths`, errors)
    if (conflictPaths === undefined) return undefined
    return { ...baseFields, mergeTreeStatus: 'conflict', conflictPaths }
  }
  if (raw.mergeTreeStatus === 'unrelated-histories') {
    return { ...baseFields, mergeTreeStatus: 'unrelated-histories' }
  }
  errors.push(`${label}.mergeTreeStatus must be "clean", "conflict", or "unrelated-histories"`)
  return undefined
}

function parseStringArray(raw: unknown, label: string, errors: string[]): string[] | undefined {
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === 'string' && item !== '')) {
    errors.push(`${label} must be an array of non-empty strings`)
    return undefined
  }
  return raw as string[]
}

function parseSha(value: unknown, label: string, errors: string[]): string | undefined {
  if (typeof value === 'string' && FULL_SHA.test(value)) return value
  errors.push(`${label} must be a 40-character hex SHA`)
  return undefined
}

function describePostApproval(mergeCount: number, singleCount: number): string {
  const parts: string[] = []
  if (mergeCount > 0) {
    parts.push(mergeCount === 1 ? 'clean base merge' : `${mergeCount} clean base merges`)
  }
  if (singleCount > 0) {
    parts.push(singleCount === 1 ? 'Markdown-only commit' : `${singleCount} Markdown-only commits`)
  }
  return parts.length === 0 ? 'post-approval update' : `followed by ${parts.join(' and ')}`
}
