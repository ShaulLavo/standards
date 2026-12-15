import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { ReleasePlan } from '@changesets/types'
import { modify, applyEdits } from 'jsonc-parser/lib/esm/main.js'
import { GateError } from '../gate.ts'
import { binPath, findInstalled } from '../package.ts'
import { ordered } from './changesets.ts'
import { diff, git, HEAD, snapshot } from './git.ts'
import { json, policyFrom } from './inputs.ts'
import { releasePlan, type Plan } from './plan.ts'
import { verify } from './verify.ts'

function clean(root: string, sha: string) {
  if (
    git(root, 'rev-parse', HEAD).trim() !== sha ||
    git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none')
  )
    throw new GateError('Release preparation requires a clean checkout.')
}

function changeset(root: string, bin: string, ...args: string[]) {
  try {
    execFileSync('node', [bin].concat(args), { cwd: root, stdio: 'pipe' })
  } catch (error) {
    const stdout = error instanceof Error && 'stdout' in error ? error.stdout : undefined
    throw new GateError(
      `${String(error)} ${Buffer.isBuffer(stdout) ? stdout.toString().trim() : ''}`,
    )
  }
}

const CLI = '@changesets/cli'

function audit(root: string, plan: ReleasePlan) {
  const cli = existsSync(join(root, 'node_modules', CLI, 'package.json'))
    ? findInstalled(CLI, root)
    : undefined
  if (!cli) throw new GateError('Install the locked @changesets/cli in this workspace.')
  const bin = binPath(cli, 'changeset')
  const dir = mkdtempSync(join(tmpdir(), 'standards-changesets-'))
  try {
    const path = join(dir, 'status.json')
    changeset(root, bin, 'status', '--output', path)
    const actual = json(readFileSync(path, 'utf8'), path)
    const expected = json(JSON.stringify(plan), path)
    if (
      !Array.isArray(actual.changesets) ||
      !Array.isArray(actual.releases) ||
      !isDeepStrictEqual(ordered(actual as ReleasePlan), ordered(expected as ReleasePlan))
    )
      throw new GateError('Changesets status disagrees with the audited release plan.')
    return bin
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function direct(root: string, plan: Plan) {
  for (const [path, next] of plan.expected) {
    const prev = plan.inputs.get(path)
    if (!prev || isDeepStrictEqual(prev, next)) continue
    const file = join(root, path)
    let text = readFileSync(file, 'utf8')
    const keys = Object.keys(next).filter((key) => !isDeepStrictEqual(prev[key], next[key]))
    for (const key of keys) {
      text = applyEdits(
        text,
        modify(text, [key], next[key], { formattingOptions: { insertSpaces: true, tabSize: 2 } }),
      )
    }
    writeFileSync(file, text)
  }
}

export function prepare(root: string, dryRun: boolean) {
  const sha = git(root, 'rev-parse', HEAD).trim()
  clean(root, sha)
  const base = snapshot(root, sha)
  const plan = releasePlan(base, policyFrom(base))
  const bin = plan.changes ? audit(root, plan.changes.plan) : undefined
  clean(root, sha)
  if (dryRun) return plan.packages
  if (bin) changeset(root, bin, 'version')
  else direct(root, plan)
  for (const [path, text] of plan.synced) writeFileSync(join(root, path), text)
  if (plan.policy.lockfile)
    execFileSync('bun', ['install', '--lockfile-only', '--ignore-scripts'], {
      cwd: root,
      stdio: 'pipe',
    })
  const { head, changed } = diff(root, base, sha)
  const diagnostics = verify(base, head, changed, plan)
  if (diagnostics.length) throw new GateError(diagnostics.join('\n'))
  return plan.packages
}
