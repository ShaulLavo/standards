import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readActionInput, writeActionOutput } from '../../actions/release/src/github-actions.ts'
import {
  ACTION_BUNDLE_TARGETS,
  buildReleaseActions,
  DEFAULT_ACTIONS_DIST,
} from '../../scripts/build-actions.ts'

const REPO_ROOT = resolve(import.meta.dir, '../..')
const PUBLISH_ACTION_YML = join(REPO_ROOT, 'actions/release-publish/action.yml')
const TAG_ACTION_YML = join(REPO_ROOT, 'actions/release-tag/action.yml')
const EXPECTED_SETUP_NODE_USE = 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce'

const scratch = mkdtempSync(join(tmpdir(), 'standards-release-bundle-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

test('committed release action bundles match a fresh build byte-for-byte', async () => {
  const rebuiltDir = join(scratch, 'rebuilt')
  await buildReleaseActions(rebuiltDir)
  for (const target of ACTION_BUNDLE_TARGETS) {
    const committed = readFileSync(join(DEFAULT_ACTIONS_DIST, target.output), 'utf8')
    const rebuilt = readFileSync(join(rebuiltDir, target.output), 'utf8')
    expect(committed).toBe(rebuilt)
  }
})

test('actions/release-publish/action.yml pins setup-node 24.23.0 and passes all inputs via env', () => {
  const raw = readFileSync(PUBLISH_ACTION_YML, 'utf8')
  const parsed = Bun.YAML.parse(raw) as {
    inputs: Record<string, { required?: boolean; default?: string }>
    outputs: Record<string, { value?: string }>
    runs: {
      using: string
      steps: {
        uses?: string
        with?: Record<string, unknown>
        env?: Record<string, string>
        run?: string
      }[]
    }
  }
  expect(parsed.runs.using).toBe('composite')
  expect(parsed.runs.steps).toHaveLength(2)
  const [setupStep, publishStep] = parsed.runs.steps
  expect(setupStep?.uses).toBe(EXPECTED_SETUP_NODE_USE)
  expect(raw).toContain(`${EXPECTED_SETUP_NODE_USE} # v7.2.0`)
  expect(setupStep?.with).toEqual({
    'node-version': '24.23.0',
    'package-manager-cache': false,
  })
  expect(publishStep?.run).toBe('node "${{ github.action_path }}/../release/dist/publish.mjs"')
  expect(publishStep?.run).not.toContain('${{ inputs.')
  expect(publishStep?.env).toEqual({
    INPUT_ARTIFACT_ID: '${{ inputs.artifact-id }}',
    INPUT_EXPECTED_PACKAGES: '${{ inputs.expected-packages }}',
    INPUT_EXPECTED_COMMIT: '${{ inputs.expected-commit }}',
    INPUT_EXPECTED_REPOSITORY: '${{ inputs.expected-repository }}',
    INPUT_NPM_TOKEN: '${{ inputs.npm-token }}',
    INPUT_WORKFLOW_PATH: '${{ inputs.workflow-path }}',
    INPUT_WORKFLOW_REF: '${{ inputs.workflow-ref }}',
  })
  expect(parsed.outputs['published-packages']?.value).toBe(
    '${{ steps.publish.outputs.published-packages }}',
  )
})

test('actions/release-tag/action.yml runs bundled Node 24 entrypoint with required contract', () => {
  const parsed = Bun.YAML.parse(readFileSync(TAG_ACTION_YML, 'utf8')) as {
    inputs: Record<string, { required?: boolean; default?: string }>
    outputs: Record<string, unknown>
    runs: { using: string; main: string }
  }
  expect(parsed.runs).toEqual({ using: 'node24', main: '../release/dist/tag.mjs' })
  expect(Object.keys(parsed.inputs).toSorted()).toEqual([
    'expected-commit',
    'expected-repository',
    'github-token',
    'published-packages',
    'tag-plan',
    'workflow-path',
    'workflow-ref',
  ])
  expect(Object.keys(parsed.outputs)).toEqual(['releases'])
})

test('bundled publish.mjs and tag.mjs fail closed under Node when required inputs are absent', () => {
  for (const [bundle, missingInput] of [
    ['publish.mjs', 'artifact-id'],
    ['tag.mjs', 'github-token'],
  ] as const) {
    const result = Bun.spawnSync(['node', join(DEFAULT_ACTIONS_DIST, bundle)], {
      cwd: scratch,
      env: { PATH: process.env.PATH ?? '' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain(
      `::error::Missing required action input "${missingInput}".`,
    )
  }
})

test('readActionInput supports hyphen and underscore env vars and writeActionOutput formats multiline delimiters', () => {
  expect(
    readActionInput(
      'published-packages',
      { required: true },
      { 'INPUT_PUBLISHED-PACKAGES': ' [] ' },
    ),
  ).toBe('[]')
  expect(readActionInput('artifact-id', { required: true }, { INPUT_ARTIFACT_ID: '123' })).toBe(
    '123',
  )
  const outputPath = join(scratch, 'gh-output.txt')
  writeFileSync(outputPath, '', 'utf8')
  writeActionOutput('releases', '{"a":1}\n{"b":2}', { GITHUB_OUTPUT: outputPath })
  const written = readFileSync(outputPath, 'utf8')
  const match = /^releases<<(ghadelimiter_[0-9a-f]{32})\n([\s\S]*?)\n\1\n$/.exec(written)
  expect(match?.[2]).toBe('{"a":1}\n{"b":2}')
})
