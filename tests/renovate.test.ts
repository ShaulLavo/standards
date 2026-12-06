import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { DEFAULT_TEMPLATE } from '../src/gates/new.ts'
import {
  cleanGitEnv,
  createTaggedTemplateRepo,
  ensureCopierBin,
  mustRun,
  withPrependedPath,
} from './copier.ts'

const REPO_ROOT = resolve(import.meta.dir, '..')
const CAP_MS = 180_000

interface PackageRule {
  readonly description?: string
  readonly matchManagers?: readonly string[]
  readonly matchPackageNames?: readonly string[]
  readonly excludePackageNames?: readonly string[]
  readonly groupName?: string
  readonly pinDigests?: boolean
  readonly rangeStrategy?: string
  readonly schedule?: readonly string[]
  readonly automerge?: boolean
}

interface RenovatePreset {
  readonly schedule?: readonly string[]
  readonly automerge?: boolean
  readonly copier?: { readonly enabled?: boolean }
  readonly packageRules?: readonly PackageRule[]
}

test('renovate/default.json is a valid weekly, non-automerge preset grouping standards and internal pins', () => {
  const preset = JSON.parse(
    readFileSync(join(REPO_ROOT, 'renovate/default.json'), 'utf8'),
  ) as RenovatePreset

  expect(preset.schedule).toEqual(['before 6am on Monday'])
  expect(preset.automerge).toBe(false)
  expect(preset.copier).toEqual({ enabled: true })
  expect(Array.isArray(preset.packageRules)).toBe(true)

  const rules = preset.packageRules ?? []
  for (const rule of rules) {
    expect(rule.excludePackageNames).toBeUndefined()
  }

  const standardsGroup = rules.filter((rule) => rule.groupName === 'standards')
  expect(standardsGroup.length).toBeGreaterThanOrEqual(3)

  const npmRule = standardsGroup.find((rule) => rule.matchManagers?.includes('npm'))
  expect(npmRule?.matchPackageNames).toContain('@shaulavo/standards')
  expect(npmRule?.matchPackageNames).toContain('typescript')
  expect(npmRule?.rangeStrategy).toBe('pin')

  const actionsRule = standardsGroup.find((rule) => rule.matchManagers?.includes('github-actions'))
  expect(actionsRule?.pinDigests).toBe(true)
  expect(actionsRule?.matchPackageNames?.some((pattern) => pattern.includes('ShaulLavo'))).toBe(
    true,
  )

  const goRule = standardsGroup.find((rule) => rule.matchManagers?.includes('gomod'))
  expect(goRule?.matchPackageNames).toContain('github.com/ShaulLavo/standards/go')

  const internalRule = rules.find((rule) => rule.groupName === 'internal packages')
  expect(internalRule?.matchManagers).toEqual(['npm'])
  expect(internalRule?.matchPackageNames).toEqual([
    '/^@waffle-os\\//',
    '/^@singapore-editor\\//',
    '/^@shaulavo\\//',
    '!@shaulavo/standards',
  ])
  expect(internalRule?.automerge).toBe(false)

  // Every Renovate regex matcher must compile cleanly.
  const regexPatterns = rules
    .flatMap((rule) => rule.matchPackageNames ?? [])
    .filter((pattern) => pattern.startsWith('/') && pattern.endsWith('/'))
  for (const pattern of regexPatterns) {
    expect(() => new RegExp(pattern.slice(1, -1))).not.toThrow()
  }
})

test('this repository extends its own Renovate preset', () => {
  const rootConfig = JSON.parse(readFileSync(join(REPO_ROOT, 'renovate.json'), 'utf8')) as {
    readonly extends?: readonly string[]
  }
  expect(rootConfig.extends).toContain('github>ShaulLavo/standards//renovate/default')
})

test(
  'copier.yml has no _tasks and generated answers match Renovate copier extraction',
  () => {
    const copier = parseYaml(readFileSync(join(REPO_ROOT, 'copier.yml'), 'utf8')) as Record<
      string,
      unknown
    >
    expect('_tasks' in copier).toBe(false)
    expect(copier._subdirectory).toBe('template')
    expect(copier._answers_file).toBe('.copier-answers.yml')

    // Renovate's copier manager (lib/modules/manager/copier/schema.ts + extract.ts) parses
    // `.copier-answers.yml` for string `_commit` and `_src_path`, rejecting `gh:` shorthand in git-tags.
    expect(DEFAULT_TEMPLATE).toBe('https://github.com/ShaulLavo/standards.git')
    expect(new URL(DEFAULT_TEMPLATE).protocol).toBe('https:')

    const scratch = mkdtempSync(join(tmpdir(), 'standards-renovate-'))
    try {
      const repo = join(scratch, 'template.git')
      createTaggedTemplateRepo(repo, 'v0.1.1')
      const out = join(scratch, 'rendered')
      const env = withPrependedPath(ensureCopierBin(), cleanGitEnv())
      mustRun(
        [
          'copier',
          'copy',
          '--defaults',
          '--vcs-ref',
          'v0.1.1',
          '--data',
          'name=renovate-probe',
          pathToFileURL(repo).href,
          out,
        ],
        scratch,
        env,
      )
      const answers = parseYaml(readFileSync(join(out, '.copier-answers.yml'), 'utf8')) as Record<
        string,
        unknown
      >
      expect(answers._commit).toBe('v0.1.1')
      expect(typeof answers._src_path).toBe('string')
      expect(String(answers._src_path).startsWith('gh:')).toBe(false)
      expect(() => new URL(String(answers._src_path))).not.toThrow()
      expect(answers.standards_package).toBeUndefined()
      expect(answers.standards_workflow_sha).toBeUndefined()
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  },
  CAP_MS,
)
