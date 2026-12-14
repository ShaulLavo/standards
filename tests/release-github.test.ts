import { expect, test } from 'bun:test'
import { github } from '../src/release/github.ts'
import { ci } from './release-helpers.ts'

const repository = 'org/project'
const base = 'a'.repeat(40)
const head = 'b'.repeat(40)
const success = { status: 'completed', conclusion: 'success' }
const marker = { ...success, name: ci.fullRunStep }
const workflow = { id: 42, path: ci.workflow }
const timeout = 60_000

function run(sha: string) {
  return {
    ...success,
    repository: { full_name: repository },
    id: sha === base ? 101 : 102,
    workflow_id: workflow.id,
    path: workflow.path,
    event: 'push',
    head_branch: 'main',
    head_sha: sha,
    run_attempt: 2,
  }
}

function job(sha: string) {
  const { id, run_attempt } = run(sha)
  return {
    ...success,
    name: ci.requiredJob,
    head_sha: sha,
    id: id + 100,
    run_id: id,
    run_attempt,
    steps: [marker],
  }
}

function pages(...responses: unknown[]) {
  const calls: string[] = []
  async function get(url: URL) {
    calls.push(url.pathname + url.search)
    const next = responses.shift()
    if (!next) throw new Error('Unexpected request: ' + url.pathname)
    return next as Record<string, unknown>
  }
  return { calls, get }
}

function page(key: string, ...rows: unknown[]) {
  return { [key]: rows, total_count: rows.length }
}
const workflows = page('workflows', workflow)
const runs = (...rows: unknown[]) => page('workflow_runs', ...rows)
const jobs = (...rows: unknown[]) => page('jobs', ...rows)
const parent = runs(run(base))
const current = runs(run(head))

test('a successful main push and distinct full marker authorize exactly one fast hop', async () => {
  const api = pages(workflows, parent, jobs(job(base)), parent)
  const result = await github(repository, ci, timeout, api.get)(base, head, true, true)
  expect(result).toMatchObject({
    eligible: true,
    ciProof: { parent: { sha: base, attempt: 2, full: true } },
  })
  expect(api.calls[1]).toContain('workflows/42/runs?branch=main&event=push&head_sha=' + base)
  expect(api.calls[2]).toContain('runs/101/attempts/2/jobs')
  expect(api.calls).toHaveLength(4)
  for (const steps of [
    [],
    [{ ...marker, conclusion: 'skipped' }],
    [{ ...marker, name: 'Smoke only' }],
  ]) {
    const chained = pages(workflows, parent, jobs({ ...job(base), steps }), parent)
    await expect(
      github(repository, ci, timeout, chained.get)(base, head, true, false),
    ).rejects.toThrow('full main CI')
  }
})

test('malformed pages, ambiguous identities, changed attempts and forged markers fail closed', async () => {
  for (const [response, reason] of [
    [[{}], 'Invalid GitHub workflows'],
    [[{ ...workflows, total_count: 2 }], 'Incomplete GitHub pagination'],
    [[page('workflows', workflow, { ...workflow, id: 43 })], 'exactly one'],
    [[workflows, runs({ ...run(base), workflow_id: 9 })], 'workflow identity'],
    [[workflows, runs({ ...run(base), event: 'pull_request' })], 'push identity'],
    [[workflows, runs({ ...run(base), head_branch: 'topic' })], 'push identity'],
    [
      [workflows, runs({ ...run(base), repository: { full_name: 'fork/project' } })],
      'workflow identity',
    ],
    [[workflows, runs(run(base), { ...run(base), id: 999 })], 'exactly one'],
    [[workflows, parent, jobs({ ...job(base), run_attempt: 1 })], 'matching attempt'],
    [[workflows, parent, jobs({ ...job(base), steps: [marker, marker] })], 'exactly one'],
    [[workflows, parent, jobs({ ...job(base), conclusion: 'failure' })], 'matching attempt'],
  ] as const) {
    const api = pages(...response)
    await expect(github(repository, ci, timeout, api.get)(base, head, true, false)).rejects.toThrow(
      reason,
    )
  }
  for (const newer of [
    { status: 'queued', conclusion: null },
    { status: 'completed', conclusion: 'failure' },
  ]) {
    const api = pages(
      workflows,
      parent,
      jobs(job(base)),
      runs({ ...run(base), ...newer, run_attempt: 3 }),
    )
    await expect(github(repository, ci, timeout, api.get)(base, head, true, false)).rejects.toThrow(
      'changed during',
    )
  }
})

test('fallback waits through creation and queueing, requires full CI for extra paths and respects its deadline', async () => {
  const queued = runs({ ...run(head), status: 'queued', conclusion: null })
  const api = pages(workflows, runs(), queued, current, jobs(job(head)), current)
  let pauses = 0
  const prove = github(repository, ci, timeout, api.get, async () => {
    pauses++
  })
  expect(await prove(base, head, false, true)).toMatchObject({
    eligible: false,
    ciProof: { current: { sha: head, full: true } },
  })
  expect(pauses).toBe(2)
  const failed = pages(workflows, runs({ ...run(head), conclusion: 'failure' }))
  await expect(
    github(repository, ci, timeout, failed.get)(base, head, false, true),
  ).rejects.toThrow('Main CI failed')
  const expired = pages(workflows, queued)
  let clock = 0
  const deadline = github(
    repository,
    ci,
    timeout,
    expired.get,
    async () => {
      clock += timeout
    },
    () => clock,
  )
  await expect(deadline(base, head, false, true)).rejects.toThrow('Timed out')
})

test('fallback rechecks the parent if selection saw it turn green and took the shortcut', async () => {
  const fast = jobs({ ...job(head), steps: [{ ...marker, conclusion: 'skipped' }] })
  const api = pages(workflows, runs(), current, fast, current, parent, jobs(job(base)), parent)
  const result = await github(repository, ci, timeout, api.get)(base, head, true, true)
  expect(result.ciProof).toMatchObject({ parent: { full: true }, current: { full: false } })
  const absent = pages(workflows, runs(), current, jobs({ ...job(head), steps: [] }), current)
  await expect(github(repository, ci, timeout, absent.get)(base, head, true, true)).rejects.toThrow(
    'lacks a full-run marker',
  )
  const missing = pages(workflows, current, fast, current)
  await expect(
    github(repository, ci, timeout, missing.get)(base, head, false, true),
  ).rejects.toThrow('Cannot establish')
})

test('all workflow pages are checked before choosing a path', async () => {
  const rest = Array.from({ length: 100 }, (_, i) => ({
    id: i + 100,
    path: `.github/workflows/build-${i}.yml`,
  }))
  const api = pages(
    { total_count: 101, workflows: rest },
    { total_count: 101, workflows: [workflow] },
    parent,
    jobs(job(base)),
    parent,
  )
  expect((await github(repository, ci, timeout, api.get)(base, head, true, false)).eligible).toBe(
    true,
  )
  expect(api.calls[1]).toContain('page=2')
})
