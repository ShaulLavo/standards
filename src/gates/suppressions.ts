import { existsSync, readFileSync } from 'node:fs'
import ignore from 'ignore'
import { join } from 'node:path'
import { verdict } from '../gate.ts'
import { isRecord, listFiles } from '../files.ts'
import { OXLINT_CONFIG, oxlintChain } from '../oxlint-config.ts'
import { repeatedFlag } from './flags.ts'

const SCANNED = /\.(?:[cm]?[jt]s|[jt]sx)$/
const DIRECTIVE = /^(oxlint|eslint)-disable(?:-next-line|-line)?(?=\s|$)/

interface Directive {
  readonly at: string
  readonly name: string
  readonly rules: readonly string[]
  readonly reason: string
}

/**
 * `standards suppressions [--forbid <rules>]...`: every disable directive carries a `-- reason`,
 * and the forbidden rules may not be suppressed at all, inline or in the consumer's lint config.
 * It scans what Oxlint lints: files matching the local config's `ignorePatterns` are skipped.
 */
export async function suppressions(cwd: string, args: readonly string[]): Promise<number> {
  const forbidden = new Set(
    repeatedFlag(args, '--forbid', 'suppressions').flatMap(splitRules).map(bareName),
  )
  const linted = lintScope(cwd)
  const files = listFiles(cwd).filter((file) => SCANNED.test(file) && !linted.ignores(file))
  const { parseSync } = await import('oxc-parser')
  const directives = files.flatMap((file) => {
    const text = readFileSync(join(cwd, file), 'utf8')
    if (!text.includes('-disable')) return []
    return parseSync(file, text).comments.flatMap((comment) =>
      directive(file, text, comment.value, comment.start),
    )
  })
  const problems = directives
    .flatMap((entry) => directiveProblems(entry, forbidden))
    .concat(configProblems(cwd, forbidden))
  return verdict('suppressions', {
    tool: 'suppressions',
    inputs: files.length,
    unit: 'files',
    findings: problems.length,
    report: problems.join('\n'),
    suppressions: directives.length,
  })
}

function lintScope(cwd: string): ReturnType<typeof ignore> {
  if (!existsSync(join(cwd, OXLINT_CONFIG))) return ignore()
  const patterns = oxlintChain(cwd)[0]?.data.ignorePatterns
  const list = Array.isArray(patterns) ? patterns.filter((entry) => typeof entry === 'string') : []
  return ignore().add(list)
}

function directive(file: string, text: string, comment: string, start: number): Directive[] {
  const body = comment.trim()
  const match = DIRECTIVE.exec(body)
  if (!match) return []
  const [rules = '', ...reason] = body.slice(match[0].length).split('--')
  const line = text.slice(0, start).split('\n').length
  return [
    {
      at: `${file}:${line}`,
      name: match[0],
      rules: splitRules(rules),
      reason: reason.join('--').trim(),
    },
  ]
}

function directiveProblems(entry: Directive, forbidden: ReadonlySet<string>): string[] {
  const missingReason =
    entry.reason === '' ? [`${entry.at}: ${entry.name} needs a reason after " -- ".`] : []
  const hit =
    entry.rules.length === 0 && forbidden.size > 0
      ? ['every rule']
      : entry.rules.filter((rule) => forbidden.has(bareName(rule)))
  const forbiddenHits = hit.map(
    (rule) =>
      `${entry.at}: ${entry.name} suppresses ${rule}, which this project forbids suppressing.`,
  )
  return missingReason.concat(forbiddenHits)
}

/** A forbidden rule may not be reconfigured in any config the consumer owns, including overrides. */
function configProblems(cwd: string, forbidden: ReadonlySet<string>): string[] {
  if (forbidden.size === 0 || !existsSync(join(cwd, OXLINT_CONFIG))) return []
  return oxlintChain(cwd)
    .filter((config) => config.local)
    .flatMap((config) =>
      ruleBlocks(config.data)
        .flatMap((rules) => Object.keys(rules))
        .filter((rule) => forbidden.has(bareName(rule)))
        .map(
          (rule) => `${config.path}: configures ${rule}, which this project forbids suppressing.`,
        ),
    )
}

function ruleBlocks(data: Record<string, unknown>): Record<string, unknown>[] {
  const overrides = Array.isArray(data.overrides) ? data.overrides.filter(isRecord) : []
  return [data.rules].concat(overrides.map((override) => override.rules)).filter(isRecord)
}

function splitRules(list: string): string[] {
  return list.split(/[\s,]+/).filter((rule) => rule !== '')
}

function bareName(rule: string): string {
  return rule.slice(rule.lastIndexOf('/') + 1)
}
