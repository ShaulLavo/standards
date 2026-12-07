import { EXIT, GateError } from '../gate.ts'
import {
  executeMerge,
  fetchMergeContext,
  mergeCommandArgs,
  parseRepoSpec,
  recheckMergeTarget,
  resolveRepo,
  type ExplicitRepoSpec,
} from '../merge/github.ts'
import { evaluateParsedMerge } from '../merge/guard.ts'

interface MergeOptions {
  readonly pr: number
  readonly repo: ExplicitRepoSpec | undefined
  readonly dryRun: boolean
}

const PR_NUMBER = /^[1-9]\d*$/

/**
 * `standards merge <pr> [--repo <owner/repo>] [--dry-run]`:
 * Verifies PR state, writer approval, head ancestry (Markdown-only and/or clean base-branch
 * updates), merge-queue absence, and required status checks before squash-merging with
 * `gh pr merge --squash --match-head-commit <head>`.
 */
export async function merge(cwd: string, args: readonly string[]): Promise<number> {
  const options = parseArgs(args)
  const target = await resolveRepo(cwd, options.repo)
  const context = await fetchMergeContext(cwd, target, options.pr)
  const decision = evaluateParsedMerge(context)

  if (decision.verdict === 'invalid') {
    throw new GateError(`cannot verify PR #${options.pr}:\n  ${decision.errors.join('\n  ')}`)
  }

  if (decision.verdict === 'refuse') {
    const lines = decision.reasons.map((reason) => `  - ${reason}`)
    process.stderr.write(
      `standards merge: refused to merge PR #${options.pr} (head ${decision.head}):\n${lines.join('\n')}\n`,
    )
    return EXIT.findings
  }

  const ghArgs = mergeCommandArgs(options.pr, decision.head, target)
  const displayCommand = ['gh'].concat(ghArgs).join(' ')
  const approvalDetail =
    decision.postApprovalSummary === undefined
      ? `approved @ ${decision.approvedSha}`
      : `approved @ ${decision.approvedSha}, ${decision.postApprovalSummary}`
  if (!options.dryRun) {
    const targetCheck = await recheckMergeTarget(cwd, target, options.pr, decision)
    if (!targetCheck.ok) {
      process.stderr.write(
        `standards merge: refused to merge PR #${options.pr} (head ${decision.head}):\n  - ${targetCheck.reason}\n`,
      )
      return EXIT.findings
    }
  }
  process.stdout.write(
    `standards merge: PR #${options.pr} (${decision.head}) passed merge guard (${approvalDetail}, ${decision.requiredChecks.length} required check${decision.requiredChecks.length === 1 ? '' : 's'} passed).\n`,
  )
  if (options.dryRun) {
    process.stdout.write(`dry-run: ${displayCommand}\n`)
    return EXIT.pass
  }
  process.stdout.write(`Running: ${displayCommand}\n`)
  const output = await executeMerge(cwd, ghArgs)
  if (output.trim() !== '') {
    process.stdout.write(output.endsWith('\n') ? output : `${output}\n`)
  }
  return EXIT.pass
}

function parseArgs(args: readonly string[]): MergeOptions {
  let pr: number | undefined
  let repo: ExplicitRepoSpec | undefined
  let dryRun = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ''
    if (arg === '--dry-run') {
      dryRun = true
      continue
    }
    if (arg === '--repo' || arg.startsWith('--repo=')) {
      const parsed = parseRepoFlag(arg, args[index + 1], repo)
      repo = parsed.repo
      index += parsed.advance
      continue
    }
    if (arg.startsWith('-')) {
      throw new GateError(
        `rejected argument ${arg}: standards merge accepts <pr> [--repo [<host>/]<owner>/<repo>] [--dry-run].`,
      )
    }
    if (pr !== undefined) {
      throw new GateError(`unexpected argument ${arg}: standards merge takes one <pr> number.`)
    }
    pr = parsePrNumber(arg)
  }
  if (pr === undefined) {
    throw new GateError(
      'missing <pr>: usage: standards merge <pr> [--repo [<host>/]<owner>/<repo>] [--dry-run].',
    )
  }
  return { pr, repo, dryRun }
}

function parseRepoFlag(
  arg: string,
  next: string | undefined,
  existing: ExplicitRepoSpec | undefined,
): { readonly repo: ExplicitRepoSpec; readonly advance: number } {
  if (existing !== undefined) throw new GateError('duplicate --repo flag.')
  const inline = arg.startsWith('--repo=')
  const value = inline ? arg.slice('--repo='.length) : next
  if (value === undefined || value === '') {
    throw new GateError('--repo needs [<host>/]<owner>/<repo>.')
  }
  return { repo: parseRepoSpec(value), advance: inline ? 0 : 1 }
}

function parsePrNumber(raw: string): number {
  if (!PR_NUMBER.test(raw)) {
    throw new GateError(`invalid pull request number "${raw}": expected a positive integer.`)
  }
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed)) {
    throw new GateError(`invalid pull request number "${raw}": expected a positive integer.`)
  }
  return parsed
}
