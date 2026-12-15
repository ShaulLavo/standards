import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { inc } from 'semver'
import { parse } from 'yaml'
import { loadStandards } from '../src/config/standards.ts'
import { cleanup, repo } from './release-helpers.ts'

afterEach(cleanup)

const root = join(import.meta.dir, '..')
const policy = loadStandards(root).release!
const read = (path: string) => readFileSync(join(root, path), 'utf8')
const pin = 'c4dfc8a1a8b8c6d2d948e37af93877ed60629fd8'
const check = parse(read('.github/workflows/check.yml'))
const ci = parse(read(policy.ci.workflow))
const release = parse(read('.github/workflows/release.yml'))

interface Step {
  id?: string
  name?: string
  if?: string
  run?: string
  uses?: string
  env?: Record<string, string>
}

test('the required job opts in and records full proof only after the ordinary check', () => {
  const caller = ci.jobs.check
  expect(ci.on).toHaveProperty('workflow_dispatch')
  expect(caller.name).toBeUndefined()
  expect(caller.uses).toBe('./.github/workflows/check.yml')
  expect(caller.permissions.actions).toBe('read')
  expect(caller.with['fast-release']).toBe(true)
  expect(caller.with['fast-command']).toContain('./tests/compatibility.test.ts')
  expect(check.on.workflow_call.inputs['fast-release']).toMatchObject({
    type: 'boolean',
    default: false,
  })
  expect(`check / ${check.jobs.check.name}`).toBe('check / check')
  expect(policy.ci.requiredJob).toBe('check / check')
  const steps: Step[] = check.jobs.check.steps
  const gate = steps.findIndex((step) => step.id === 'release-gate')
  expect(gate).toBeGreaterThan(0)
  expect(steps[gate]?.if).toContain("github.event_name != 'workflow_dispatch'")
  expect(steps[gate]?.if).toContain("inputs.fast-release && inputs.fast-command != ''")
  expect(steps[gate - 1]?.uses).toBe(`ShaulLavo/standards/actions/setup@${pin}`)
  expect(steps.findIndex((step) => step.name === 'Install dependencies')).toBeGreaterThan(gate)
  const command = steps.findIndex((step) => step.id === 'check')
  expect(steps[command]?.env?.COMMAND).toBe(
    "${{ steps.release-gate.outputs.fast_path == 'true' && inputs.fast-command || inputs.command }}",
  )
  expect(policy.ci.fullRunStep).toBe('Full CI verified')
  expect(steps[command + 1]).toMatchObject({
    name: policy.ci.fullRunStep,
    if: "steps.release-gate.outputs.fast_path != 'true' && success()",
  })
})

test('only isolated, pinned actions receive publishing and tagging permissions', () => {
  expect(release.permissions).toEqual({})
  expect(release.concurrency).toEqual({ group: 'release', 'cancel-in-progress': false })
  const { qualify, pack, publish, tag } = release.jobs
  expect(qualify.if).toBe("github.ref == 'refs/heads/main'")
  expect(qualify.permissions).toEqual({ actions: 'read', contents: 'read' })
  expect(pack.permissions).toEqual({ contents: 'read' })
  expect(pack.needs).toBe('qualify')
  expect(publish.needs).toEqual(['qualify', 'pack'])
  expect(tag.needs).toEqual(['qualify', 'publish'])
  for (const job of [pack, publish, tag])
    expect(job.if).toBe("needs.qualify.outputs.publish == 'true'")
  expect(publish.permissions).toEqual({ 'id-token': 'write' })
  expect(tag.permissions).toEqual({ contents: 'write' })
  expect(publish.steps).toHaveLength(1)
  expect(tag.steps).toHaveLength(1)
  expect(publish.steps[0].uses).toBe(`ShaulLavo/standards/actions/release-publish@${pin}`)
  expect(tag.steps[0].uses).toBe(`ShaulLavo/standards/actions/release-tag@${pin}`)
  expect(publish.steps[0].with).not.toHaveProperty('npm-token')
  expect(publish.steps[0].with['artifact-id']).toBe('${{ needs.pack.outputs.artifact-id }}')
  expect(publish.steps[0].with['expected-manifest-sha256']).toBe(
    '${{ needs.pack.outputs.manifest-sha256 }}',
  )
  expect(tag.steps[0].with['published-packages']).toBe(
    '${{ needs.publish.outputs.published-packages }}',
  )
})

test('the repository patch preview syncs all version files and feeds both action schemas', () => {
  const changed = [
    'copier.yml',
    'package.json',
    'template/.github/workflows/ci.yml.jinja',
    'tests/fixtures/compatibility/equal-version/tree/standards.json',
  ]
  const paths = changed.concat('standards.json')
  const r = repo(Object.fromEntries(paths.map((path) => [path, read(path)])))
  const { name, version: previous } = JSON.parse(read('package.json'))
  const version = inc(previous, 'patch')
  const preview = r.run(0, 'prepare', '--dry-run')
  expect(r.git('status', '--porcelain')).toBe('')
  expect(r.run(0, 'prepare')).toEqual(preview)
  expect(r.git('diff', '--name-only').split('\n')).toEqual(changed)
  const head = r.commit()
  const result = r.run(0, 'verify', '--base', r.base, '--head', head, '--repo', 'org/project')
  expect(result.packages).toEqual(preview.packages)

  // Feed the verifier's actual JSON through the workflow without contacting GitHub.
  const steps: Step[] = release.jobs.qualify.steps
  const script = steps.find((step) => step.id === 'plan')!.run!
  const output = r.path('outputs')
  expect(script).toContain('release verify --ci-proof --wait-ci')
  execFileSync('bash', ['-c', 'node() { echo "$PLAN"; }\n' + script], {
    cwd: r.root,
    env: {
      ...process.env,
      PLAN: JSON.stringify(result),
      GITHUB_EVENT_NAME: 'push',
      GITHUB_SHA: head,
      GITHUB_REPOSITORY: result.repository,
      BEFORE: r.base,
      RUNNER_TEMP: r.root,
      GITHUB_OUTPUT: output,
    },
  })
  const outputs = Object.fromEntries(
    r
      .read('outputs')
      .trim()
      .split('\n')
      .map((line) => line.split('=')),
  )
  expect(outputs).toMatchObject({
    publish: 'true',
    expected_commit: head,
    expected_repository: 'org/project',
  })
  expect(JSON.parse(outputs.expected_packages!)).toEqual([
    { name, version, directory: '.', requireGitHead: false },
  ])
  expect(JSON.parse(outputs.tag_plan!)).toEqual([
    {
      name,
      version,
      primaryTag: `v${version}`,
      extraTags: [`go/v${version}`],
      deferRelease: false,
      requireGitHead: false,
    },
  ])
}, 30000)

test('selection installs and verifies only in the main parent and trusts only a positive exit-zero verdict', () => {
  const r = repo({ 'package.json': read('package.json') })
  r.write('package.json', '{}')
  const head = r.commit()
  const steps: Step[] = check.jobs.check.steps
  const gate = steps.find((step) => step.id === 'release-gate')!
  expect(gate).toMatchObject({ 'continue-on-error': true })
  const tools = `
    bun() { [[ "$(git rev-parse HEAD)" == "$BASE_SHA" ]]; }
    node() {
      [[ "$(git rev-parse HEAD)" == "$BASE_SHA" ]] || exit 1
      [[ "$*" == *"release verify --ci-proof"* && "$*" == *"--head $GITHUB_SHA"* ]] || exit 1
      echo "$PROOF"
      return "$STATUS"
    }
  `
  function select(proof: string, status: number, command = 'smoke') {
    r.write('outputs', '')
    execFileSync('bash', ['-c', tools + gate.run], {
      cwd: r.root,
      stdio: 'pipe',
      env: {
        ...process.env,
        GITHUB_WORKSPACE: r.root,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REPOSITORY: 'org/project',
        GITHUB_SHA: head,
        GITHUB_OUTPUT: r.path('outputs'),
        RUNNER_TEMP: r.root,
        BASE_SHA: r.base,
        FAST_COMMAND: command,
        PROOF: proof,
        STATUS: String(status),
      },
    })
    return r.read('outputs').trim()
  }
  const yes = '{"eligible":true}'
  expect(select(yes, 0)).toBe('fast_path=true')
  expect(select(yes, 1)).toBe('fast_path=false')
  expect(select('{"eligible":"true"}', 0)).toBe('fast_path=false')
  expect(select('invalid', 0)).toBe('fast_path=false')
  expect(select(yes, 0, ' ')).toBe('fast_path=false')
})
