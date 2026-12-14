import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { EXIT, GateError } from '../gate.ts'
import { validateRepo } from '../merge/github.ts'
import { commit, diff, git, parents, snapshot } from '../release/git.ts'
import { github } from '../release/github.ts'
import { manifests, policyFrom } from '../release/inputs.ts'
import { writeManifest } from '../release/manifest.ts'
import { options, range, required } from '../release/options.ts'
import { releasePlan, type Plan } from '../release/plan.ts'
import { prepare } from '../release/prepare.ts'
import { Finding, verify, versionChanged } from '../release/verify.ts'

const COMMAND = { prepare: 'prepare', verify: 'verify', manifest: 'manifest' } as const
const VERDICT = { pass: 'pass', findings: 'findings', error: 'error' } as const
const JSON_FLAG = '--json'

interface Result {
  verdict: (typeof VERDICT)[keyof typeof VERDICT]
  eligible: boolean
  versionChanged: boolean
  repository: string
  baseCommit: string
  headCommit: string | null
  packages: Plan['packages']
  ciProof: unknown
  diagnostics: string[]
}

async function check(root: string, args: readonly string[], result: Result) {
  const opts = options(args)
  result.repository = opts.repository
  const { base, head } = range(root, opts)
  result.baseCommit = base
  result.headCommit = head ?? null
  const tree = snapshot(root, base)
  const policy = policyFrom(tree)
  const inputs = manifests(tree)
  const candidate = diff(root, tree, base, head)
  result.versionChanged = versionChanged(policy, inputs, candidate.head)
  if (!result.versionChanged && opts.wait) return
  if (!result.versionChanged) throw new Finding('No package version changed.')
  const plan = releasePlan(tree, policy, inputs)
  result.packages = plan.packages
  result.diagnostics = verify(tree, candidate.head, candidate.changed, plan)
  const structural = result.diagnostics.length === 0
  if (!structural && !opts.wait) throw new Finding(result.diagnostics.shift())
  if (!opts.proof || !head) {
    result.eligible = structural
    return
  }
  const prove = github(opts.repository, policy.ci, opts.timeout)
  Object.assign(result, await prove(base, head, structural, opts.wait))
}

function manifest(root: string, cwd: string, args: readonly string[]) {
  const string = { type: 'string' } as const
  const { values } = parseArgs({
    args,
    options: { dir: string, out: string, repo: string, commit: string, json: { type: 'boolean' } },
  })
  const repository = validateRepo(required(values.repo, 'repo'))
  const sha = commit(root, required(values.commit, 'commit'))
  const [parent] = parents(root, sha)
  if (!parent) throw new GateError('Missing release parent.')
  const base = snapshot(root, parent)
  const plan = releasePlan(base, policyFrom(base))
  const { head, changed } = diff(root, base, parent, sha)
  verify(base, head, changed, plan)
  const dir = resolve(cwd, required(values.dir, 'dir'))
  const out = resolve(cwd, values.out ?? dir)
  return writeManifest(dir, out, repository, sha, plan)
}

function runPrepare(root: string, args: readonly string[]) {
  const { values } = parseArgs({
    args,
    options: { 'dry-run': { type: 'boolean' }, json: { type: 'boolean' } },
  })
  return { packages: prepare(root, values['dry-run'] ?? false) }
}

export async function release(cwd: string, argv: readonly string[]) {
  const [command, ...args] = argv
  const result: Result = {
    verdict: VERDICT.pass,
    eligible: false,
    versionChanged: false,
    repository: '',
    baseCommit: '',
    headCommit: null,
    packages: [],
    ciProof: null,
    diagnostics: [],
  }
  let output: unknown = result
  try {
    const root = git(cwd, 'rev-parse', '--show-toplevel').trim()
    if (command === COMMAND.prepare) output = runPrepare(root, args)
    else if (command === COMMAND.manifest) output = manifest(root, cwd, args)
    else if (command === COMMAND.verify) await check(root, args, result)
    else throw new GateError('Expected release prepare, verify or manifest.')
  } catch (error) {
    result.verdict = error instanceof Finding ? VERDICT.findings : VERDICT.error
    result.diagnostics.unshift(error instanceof Error ? error.message : String(error))
  }
  if (args.includes(JSON_FLAG) || result.verdict === VERDICT.pass)
    process.stdout.write(JSON.stringify(output) + '\n')
  if (result.verdict === VERDICT.pass) return EXIT.pass
  if (!args.includes(JSON_FLAG))
    process.stderr.write(`standards release: ${result.diagnostics.join('\n')}\n`)
  return result.verdict === VERDICT.findings ? EXIT.findings : EXIT.failed
}
