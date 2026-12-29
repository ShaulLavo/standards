import { afterAll, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
const EXPECTED_DOWNLOAD_USE = 'actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333'

const scratch = mkdtempSync(join(tmpdir(), 'standards-release-bundle-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

interface CompositeStep {
  readonly id?: string
  readonly uses?: string
  readonly with?: Record<string, unknown>
  readonly env?: Record<string, string>
  readonly run?: string
}

interface ParsedPublishAction {
  readonly inputs: Record<string, { required?: boolean; default?: string }>
  readonly outputs: Record<string, { value?: string }>
  readonly runs: { readonly using: string; readonly steps: readonly CompositeStep[] }
}

function loadPublishAction(): { readonly raw: string; readonly parsed: ParsedPublishAction } {
  const raw = readFileSync(PUBLISH_ACTION_YML, 'utf8')
  const parsed = Bun.YAML.parse(raw) as ParsedPublishAction
  return { raw, parsed }
}

test('committed release action bundles match a fresh build byte-for-byte', async () => {
  const rebuiltDir = join(scratch, 'rebuilt')
  await buildReleaseActions(rebuiltDir)
  for (const target of ACTION_BUNDLE_TARGETS) {
    const committed = readFileSync(join(DEFAULT_ACTIONS_DIST, target.output), 'utf8')
    const rebuilt = readFileSync(join(rebuiltDir, target.output), 'utf8')
    expect(committed).toBe(rebuilt)
  }
})

test('actions/release-publish/action.yml pins setup-node and download-artifact and passes all inputs via env', () => {
  const { raw, parsed } = loadPublishAction()
  expect(parsed.runs.using).toBe('composite')
  expect(parsed.runs.steps).toHaveLength(4)
  const [prepareStep, setupStep, downloadStep, publishStep] = parsed.runs.steps
  expect(prepareStep?.id).toBe('prepare')
  expect(prepareStep?.env).toEqual({ ARTIFACT_ID: '${{ inputs.artifact-id }}' })
  expect(prepareStep?.run).not.toContain('${{ inputs.')
  expect(setupStep?.uses).toBe(EXPECTED_SETUP_NODE_USE)
  expect(raw).toContain(`${EXPECTED_SETUP_NODE_USE} # v7.2.0`)
  expect(setupStep?.with).toEqual({
    'node-version': '24.23.0',
    'package-manager-cache': false,
  })
  expect(downloadStep?.uses).toBe(EXPECTED_DOWNLOAD_USE)
  expect(raw).toContain(`${EXPECTED_DOWNLOAD_USE} # v8.0.2`)
  expect(downloadStep?.with).toEqual({
    'artifact-ids': '${{ steps.prepare.outputs.artifact-id }}',
    path: '${{ steps.prepare.outputs.dir }}',
    'digest-mismatch': 'error',
  })
  expect(publishStep?.run).toContain('node "${{ github.action_path }}/../release/dist/publish.mjs"')
  expect(publishStep?.run).not.toContain('${{ inputs.')
  expect(parsed.inputs['expected-manifest-sha256']?.required).toBe(true)
  expect(publishStep?.env).toEqual({
    ARTIFACT_DIR: '${{ steps.prepare.outputs.dir }}',
    INPUT_EXPECTED_MANIFEST_SHA256: '${{ inputs.expected-manifest-sha256 }}',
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

test('actions/release-publish prepare step accepts single positive integer IDs and rejects multi-ID or invalid values', () => {
  const { parsed } = loadPublishAction()
  const prepareScript = parsed.runs.steps[0]?.run
  if (prepareScript === undefined) throw new Error('Missing prepare step script')
  const runPrepare = (artifactId: string) => {
    const outFile = join(scratch, 'prepare-output')
    writeFileSync(outFile, '', 'utf8')
    const result = Bun.spawnSync(['bash', '-c', prepareScript], {
      cwd: scratch,
      env: {
        PATH: process.env.PATH ?? '',
        RUNNER_TEMP: scratch,
        ARTIFACT_ID: artifactId,
        GITHUB_OUTPUT: outFile,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return {
      exitCode: result.exitCode,
      output: result.stdout.toString() + result.stderr.toString(),
      githubOutput: readFileSync(outFile, 'utf8'),
    }
  }

  const ok = runPrepare('4219')
  expect(ok.exitCode).toBe(0)
  const dirMatch = /^dir=(.+)$/m.exec(ok.githubOutput)
  expect(dirMatch?.[1]).toBeDefined()
  expect(existsSync(dirMatch?.[1] ?? '')).toBe(true)
  expect(ok.githubOutput).toContain('artifact-id=4219\n')

  for (const invalid of ['', '0', '-5', '12,34', '12 34', 'abc', '12\n34']) {
    const bad = runPrepare(invalid)
    expect(bad.exitCode).toBe(1)
    expect(bad.output).toContain('Invalid artifact-id')
  }
})

test('actions/release-tag/action.yml runs bundled Node 24 entrypoint with required contract', () => {
  const parsed = Bun.YAML.parse(readFileSync(TAG_ACTION_YML, 'utf8')) as {
    inputs: Record<string, { required?: boolean; default?: string }>
    outputs: Record<string, unknown>
    runs: { using: string; main: string }
  }
  expect(parsed.runs).toEqual({ using: 'node24', main: '../release/dist/tag.mjs' })
  const inputs = Object.keys(parsed.inputs)
  inputs.sort()
  expect(inputs).toEqual([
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
  for (const [bundle, expectedError] of [
    ['publish.mjs', '::error::Missing required ARTIFACT_DIR environment variable.'],
    ['tag.mjs', '::error::Missing required action input "github-token".'],
  ] as const) {
    const result = Bun.spawnSync(['node', join(DEFAULT_ACTIONS_DIST, bundle)], {
      cwd: scratch,
      env: { PATH: process.env.PATH ?? '' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain(expectedError)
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
