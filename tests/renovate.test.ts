import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { DEFAULT_TEMPLATE } from '../src/gates/new.ts'

const REPO_ROOT = resolve(import.meta.dir, '..')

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

test('copier.yml has no _tasks and default template URL is extractable by Renovate copier manager', () => {
  const copier = parseYaml(readFileSync(join(REPO_ROOT, 'copier.yml'), 'utf8')) as Record<
    string,
    unknown
  >
  expect('_tasks' in copier).toBe(false)
  expect(copier._subdirectory).toBe('template')
  expect(copier._answers_file).toBe('.copier-answers.yml')

  // Renovate's copier manager (lib/modules/manager/copier/schema.ts + extract.ts) requires
  // `_src_path` to be a valid URL (or Git SSH URL) for the `git-tags` datasource plus string `_commit`.
  expect(DEFAULT_TEMPLATE).toBe('https://github.com/ShaulLavo/standards.git')
  const parsedUrl = new URL(DEFAULT_TEMPLATE)
  expect(parsedUrl.protocol).toBe('https:')

  const sampleAnswers = `_commit: v0.1.1\n_src_path: ${DEFAULT_TEMPLATE}\nname: sample\n`
  const answers = parseYaml(sampleAnswers) as Record<string, unknown>
  expect(typeof answers._commit).toBe('string')
  expect(typeof answers._src_path).toBe('string')
  expect(/^https?:\/\//.test(String(answers._src_path))).toBe(true)
  expect(new URL(String(answers._src_path)).href).toBe('https://github.com/ShaulLavo/standards.git')
})
