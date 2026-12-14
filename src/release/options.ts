import { parseArgs, type ParseArgsOptionsConfig } from 'node:util'
import { GateError } from '../gate.ts'
import { validateRepo } from '../merge/github.ts'
import { commit, git, HEAD, parents } from './git.ts'
import { EVENT } from './github.ts'
import { Finding } from './verify.ts'

const STRING = { type: 'string' } as const
const BOOL = { type: 'boolean' } as const
const WAIT_SECONDS = 3600
const PROOF_SECONDS = 60
const MILLISECONDS = 1000

export function required(value: string | undefined, label: string) {
  if (!value) throw new GateError(`Missing --${label}.`)
  return value
}

function flags<const T extends ParseArgsOptionsConfig>(args: readonly string[], options: T) {
  const { values, tokens } = parseArgs({ args, options, tokens: true })
  const keys = tokens.filter((t) => t.kind === 'option').map((t) => t.name)
  if (new Set(keys).size !== keys.length) throw new GateError('Duplicate release option.')
  return values
}

export function manifestOptions(args: readonly string[]) {
  return flags(args, { dir: STRING, out: STRING, repo: STRING, commit: STRING, json: BOOL })
}

export function options(args: readonly string[]) {
  const values = flags(args, {
    base: STRING,
    head: STRING,
    'working-tree': BOOL,
    json: BOOL,
    'ci-proof': BOOL,
    repo: STRING,
    event: STRING,
    'pr-head': STRING,
    before: STRING,
    'wait-ci': BOOL,
    'timeout-seconds': STRING,
  })
  const wait = values['wait-ci'] ?? false
  if (values.event === EVENT.pr && (wait || values.before !== undefined))
    throw new GateError('--wait-ci and --before are invalid for pull_request.')
  const proof = wait || values['ci-proof'] === true
  const seconds = Number(values['timeout-seconds'] ?? (wait ? WAIT_SECONDS : PROOF_SECONDS))
  if (!Number.isSafeInteger(seconds) || seconds <= 0)
    throw new GateError('Expected positive integer --timeout-seconds.')
  const repository = values.repo ?? process.env.GITHUB_REPOSITORY ?? ''
  if (repository || proof) validateRepo(repository)
  if (!proof && (values.event || values.before || values['pr-head'] || values['timeout-seconds']))
    throw new GateError('Event options require --ci-proof or --wait-ci.')
  if (values['working-tree'] && (proof || values.base || values.head))
    throw new GateError('--working-tree compares with HEAD only.')
  return { values, repository, proof, wait, timeout: seconds * MILLISECONDS }
}
type Options = ReturnType<typeof options>

export function range(root: string, { values, proof, wait }: Options) {
  if (values['working-tree']) return { base: git(root, 'rev-parse', HEAD).trim(), head: undefined }
  if (!proof)
    return {
      base: commit(root, required(values.base, 'base')),
      head: commit(root, required(values.head, 'head')),
    }
  const event = required(values.event, 'event')
  const head = commit(root, values.head ?? git(root, 'rev-parse', HEAD).trim())
  const history = parents(root, head)
  const [base, second] = history
  if (!base || history.length > 2 || (values.base && values.base !== base))
    throw new Finding('Expected the actual first parent.')
  if (event === EVENT.pr) {
    if (!second || second !== required(values['pr-head'], 'pr-head'))
      throw new Finding('Expected a two-parent merge matching --pr-head.')
    return { base, head }
  }
  if (values['pr-head']) throw new GateError('Unexpected --pr-head.')
  if (event === EVENT.push) {
    if (required(values.before, 'before') !== base)
      throw new Finding('Push must advance exactly one first-parent step.')
    return { base, head }
  }
  if (event !== EVENT.dispatch || values.before) throw new GateError('Invalid release event.')
  if (!wait) throw new Finding('Manual CI dispatch requires full CI.')
  return { base, head }
}
