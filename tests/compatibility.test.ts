import { expect, test } from 'bun:test'
import { compareSemver, parseSemver, validateMinVersionConfig } from '../src/compatibility.ts'
import { extractWorkflowUses } from '../src/gates/contract.ts'

test('parses and compares semver strings including prereleases', () => {
  const ordered = [
    '0.0.9',
    '0.1.0-alpha.1',
    '0.1.0-alpha.2',
    '0.1.0-beta.1',
    '0.1.0',
    '0.1.1',
    '1.0.0',
  ]
  for (let i = 0; i < ordered.length - 1; i += 1) {
    const left = parseSemver(ordered[i] ?? '')
    const right = parseSemver(ordered[i + 1] ?? '')
    expect(left).toBeDefined()
    expect(right).toBeDefined()
    expect(compareSemver(left!, right!)).toBeLessThan(0)
    expect(compareSemver(right!, left!)).toBeGreaterThan(0)
    expect(compareSemver(left!, left!)).toBe(0)
  }
})

test.each(['', '1.0', '01.0.0', '1.0.0-', '1.0.0-01', 'v1.0.0', 'abc'])(
  'rejects malformed semver %j',
  (raw) => {
    expect(parseSemver(raw)).toBeUndefined()
  },
)

test('validateMinVersionConfig enforces installed >= minVersion and rejects bad shapes', () => {
  expect(validateMinVersionConfig({ minVersion: '0.1.0' }, '.standards.json', '0.1.0')).toBe(
    '0.1.0',
  )
  expect(validateMinVersionConfig({ minVersion: '0.1.0' }, '.standards.json', '0.2.0')).toBe(
    '0.1.0',
  )
  expect(() =>
    validateMinVersionConfig({ minVersion: '0.1.2' }, '.standards.json', '0.1.1'),
  ).toThrow('requires @shaulavo/standards >= 0.1.2, but 0.1.1 is installed')
  expect(() => validateMinVersionConfig({}, '.standards.json', '0.1.0')).toThrow(
    'must set "minVersion"',
  )
  expect(() =>
    validateMinVersionConfig({ minVersion: '0.1.0', extra: 1 }, '.standards.json', '0.1.0'),
  ).toThrow('unknown field "extra"')
})

test('extractWorkflowUses ignores comments and block scalars while parsing quoted and unquoted refs', () => {
  const yaml = `on: push
jobs:
  check:
    uses: './.github/workflows/check.yml'
  build:
    runs-on: ubuntu-24.04
    steps:
      # uses: ignored/comment@v1
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - name: Shell script
        run: |
          uses: not/an-action@v1
          echo done
      - uses: "$/actions/setup"
`
  expect(extractWorkflowUses(yaml)).toEqual([
    { line: 4, value: './.github/workflows/check.yml' },
    { line: 9, value: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1' },
    { line: 14, value: '$/actions/setup' },
  ])
})
