import { setTimeout as sleep } from 'node:timers/promises'
import type { Policy } from '../config/release.ts'
import { envSetting } from '../env.ts'
import { isRecord } from '../files.ts'
import { GateError, isCount } from '../gate.ts'
import { json } from './inputs.ts'
import { Finding } from './verify.ts'

export const EVENT = { pr: 'pull_request', push: 'push', dispatch: 'workflow_dispatch' } as const
const PAGE = { workflows: 'workflows', runs: 'workflow_runs', jobs: 'jobs' } as const
const COMPLETE = 'completed'
const SUCCESS = 'success'
const SKIPPED = 'skipped'
const MAIN = 'main'
const PENDING = new Set(['queued', 'waiting', 'requested', 'in_progress', 'pending'])
const PER_PAGE = 100
const POLL_MS = 10_000
const REQUEST_MS = 30_000
type Row = Record<string, unknown>
type CI = Policy['ci']

async function request(url: URL, timeout: number) {
  const token = envSetting('GH_TOKEN') ?? envSetting('GITHUB_TOKEN')
  const headers = new Headers({ accept: 'application/vnd.github+json' })
  if (token) headers.set('authorization', `Bearer ${token}`)
  const response = await fetch(url, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
  })
  if (!response.ok) throw new GateError(`GitHub API returned HTTP ${response.status}.`)
  return json(await response.text(), 'GitHub API response')
}

function id(value: unknown) {
  if (!isCount(value) || value === 0) throw new GateError('Missing or invalid numeric GitHub ID.')
  return value
}

function rows(value: unknown, label: string): Row[] {
  if (!Array.isArray(value) || !value.every(isRecord))
    throw new GateError(`Invalid GitHub ${label}.`)
  return value
}

function one(matches: Row[], label: string) {
  if (matches.length !== 1 || !matches[0])
    throw new GateError(`Expected exactly one GitHub ${label}.`)
  return matches[0]
}

function successful(row: Row) {
  return row.status === COMPLETE && row.conclusion === SUCCESS
}

function checkJob(jobs: Row[], run: Row, ci: CI) {
  const matches = jobs.filter((j) => j.name === ci.requiredJob)
  if (!matches.length) throw new Finding('Missing required job.')
  const job = one(matches, 'required job')
  if (job.run_id !== run.id || job.run_attempt !== run.run_attempt || job.head_sha !== run.head_sha)
    throw new GateError('Required job does not belong to the matching attempt.')
  if (!successful(job)) throw new Finding('Required job did not succeed on the matching attempt.')
  const markers = rows(job.steps, 'steps').filter((step) => step.name === ci.fullRunStep)
  if (markers.length === 0) return undefined
  const step = one(markers, 'full CI marker')
  if (step.status === COMPLETE && step.conclusion === SKIPPED) return false
  if (!successful(step)) throw new Finding('Full CI marker did not succeed.')
  return true
}

export function github(
  repository: string,
  ci: CI,
  timeoutMs: number,
  get = request,
  pause: (ms: number) => Promise<void> = sleep,
  now = Date.now,
) {
  const deadline = now() + timeoutMs
  function remaining() {
    const left = deadline - now()
    if (left <= 0) throw new GateError('Timed out waiting for main CI.')
    return left
  }

  async function list(path: string, key: string, query: Record<string, string> = {}) {
    const url = new URL(`https://api.github.com/repos/${repository}/actions/${path}`)
    url.search = new URLSearchParams({ ...query, per_page: String(PER_PAGE) }).toString()
    const result: Row[] = []
    const seen = new Set<number>()
    let total: number | undefined
    for (let page = 1; ; page++) {
      url.searchParams.set('page', String(page))
      const data = await get(url, Math.min(REQUEST_MS, remaining()))
      const chunk = rows(data[key], key)
      total ??= isCount(data.total_count) ? data.total_count : undefined
      if (
        total === undefined ||
        total !== data.total_count ||
        chunk.length !== Math.min(total - result.length, PER_PAGE)
      )
        throw new GateError(`Incomplete GitHub pagination for ${key}.`)
      for (const row of chunk) seen.add(id(row.id))
      result.push(...chunk)
      if (seen.size !== result.length) throw new GateError(`Duplicate GitHub ${key}.`)
      if (result.length === total) return result
    }
  }

  async function runs(workflow: number, sha: string) {
    const result = await list(`workflows/${workflow}/runs`, PAGE.runs, {
      branch: MAIN,
      event: EVENT.push,
      head_sha: sha,
    })
    if (!result.length) return
    for (const run of result) checkIdentity(run, workflow, sha)
    if (result.length > 1) throw new Finding('Expected exactly one GitHub main push run.')
    return result[0]
  }

  function checkIdentity(run: Row, workflow: number, sha: string) {
    if (
      !isRecord(run.repository) ||
      run.repository.full_name !== repository ||
      run.workflow_id !== workflow ||
      run.path !== ci.workflow
    )
      throw new GateError('GitHub workflow identity mismatch.')
    if (run.head_branch !== MAIN || run.event !== EVENT.push || run.head_sha !== sha)
      throw new GateError('GitHub push identity mismatch.')
  }

  async function proof(workflow: number, sha: string, wait: boolean) {
    for (;;) {
      const run = await runs(workflow, sha)
      if (run && !PENDING.has(String(run.status))) return evidence(workflow, sha, run)
      if (!wait) return
      await pause(Math.min(POLL_MS, remaining()))
    }
  }

  async function evidence(workflow: number, sha: string, run: Row) {
    if (run.status !== COMPLETE) throw new GateError('Invalid GitHub run status.')
    if (!successful(run)) return
    const runId = id(run.id)
    const attempt = id(run.run_attempt)
    const jobs = await list(`runs/${runId}/attempts/${attempt}/jobs`, PAGE.jobs)
    const full = checkJob(jobs, run, ci)
    const latest = await runs(workflow, sha)
    if (!latest || latest.id !== runId || latest.run_attempt !== attempt || !successful(latest))
      throw new GateError('GitHub run changed during verification.')
    remaining()
    return { workflow, sha, runId, attempt, full }
  }

  // Only the initial parent lookup is optional. A shortcut recheck must prove it again.
  async function initialParent(workflow: number, sha: string, wait: boolean) {
    try {
      return await proof(workflow, sha, false)
    } catch (error) {
      if (wait && error instanceof Finding) return undefined
      throw error
    }
  }

  return async (base: string, head: string, structural: boolean, wait: boolean) => {
    const workflows = await list(PAGE.workflows, PAGE.workflows)
    const workflow = id(
      one(
        workflows.filter((row) => row.path === ci.workflow),
        'workflow path',
      ).id,
    )
    if (structural) {
      const parent = await initialParent(workflow, base, wait)
      if (parent?.full) return { eligible: true, ciProof: { parent } }
    }
    if (!wait) throw new Finding('No successful full main CI proof for the parent.')
    const current = await proof(workflow, head, true)
    if (!current) throw new Finding('Main CI failed at the release commit.')
    if (current.full === undefined) throw new Finding('Main CI lacks a full-run marker step.')
    if (current.full) return { eligible: false, ciProof: { current } }
    const parent = structural ? await proof(workflow, base, false) : undefined
    if (!parent?.full) throw new Finding('Cannot establish full CI proof for the shortcut.')
    return { eligible: true, ciProof: { parent, current } }
  }
}
