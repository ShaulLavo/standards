import { expect, test } from 'bun:test'
import { compareSemver, parseSemver, validateMinVersion } from '../src/compatibility.ts'
import { parseStandards } from '../src/config/standards.ts'
import { extractWorkflowUses, workflowPinProblem } from '../src/gates/contract.ts'

test('parses and compares semver strings including prereleases and build metadata', () => {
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

  const withBuild = parseSemver('1.0.0+build.1')
  const plain = parseSemver('1.0.0')
  expect(withBuild).toBeDefined()
  expect(plain).toBeDefined()
  expect(compareSemver(withBuild!, plain!)).toBe(0)
  expect(validateMinVersion('1.0.0+build.1', 'standards.json', '1.0.0+build.2')).toBe(
    '1.0.0+build.1',
  )
})

test.each(['', '1.0', '01.0.0', '1.0.0-', '1.0.0-01', 'v1.0.0', '=1.0.0', ' 1.0.0 ', 'abc'])(
  'rejects malformed semver %j',
  (raw) => {
    expect(parseSemver(raw)).toBeUndefined()
  },
)

test('standards.json enforces installed >= minVersion and rejects bad shapes', () => {
  expect(validateMinVersion('0.1.1', 'standards.json', '0.1.1')).toBe('0.1.1')
  expect(validateMinVersion('0.1.1', 'standards.json', '0.2.0')).toBe('0.1.1')
  expect(() => validateMinVersion('0.1.2', 'standards.json', '0.1.1')).toThrow(
    'requires @shaulavo/standards >= 0.1.2, but 0.1.1 is installed',
  )
  expect(() => validateMinVersion(1, 'standards.json', '0.1.1')).toThrow('must set "minVersion"')
  expect(() => parseStandards('/r/standards.json', { extra: 1 }, '0.1.1')).toThrow(
    'unknown key "extra"',
  )
  expect(() => parseStandards('/r/standards.json', { exclude: ['!keep/**'] }, '0.1.1')).toThrow(
    'outside the portable subset',
  )
  for (const glob of ['/abs/**', 'dir/', 'a/**b', 'src/{a,b}', '../up', 'x?.ts'])
    expect(() => parseStandards('/r/standards.json', { exclude: [glob] }, '0.1.1')).toThrow(
      'outside the portable subset',
    )
  expect(
    parseStandards('/r/standards.json', { exclude: ['**/gen/**', 'src/*.gen.ts'] }, '0.1.1'),
  ).toBeDefined()
  expect(() => parseStandards('/r/standards.json', { knip: [] }, '0.1.1')).toThrow(
    '"knip" must be an object',
  )
})

test('extractWorkflowUses parses YAML jobs, steps, quoted keys, and flow mappings with comments', () => {
  const yaml = `on: push
jobs:
  check:
    "uses": './.github/workflows/check.yml'
  build:
    runs-on: ubuntu-24.04
    steps:
      # uses: ignored/comment@v1
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - { uses: actions/checkout@v4 }
      - { uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 } # v7.0.1
      - name: Shell script
        run: |
          uses: not/an-action@v1
          echo done
      - "uses": "$/actions/setup"
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9
`
  const uses = extractWorkflowUses(yaml, '.github/workflows/ci.yml')
  expect(uses).toEqual([
    { line: 4, value: './.github/workflows/check.yml', comment: undefined },
    {
      line: 9,
      value: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
      comment: 'v7.0.1',
    },
    { line: 10, value: 'actions/checkout@v4', comment: undefined },
    {
      line: 11,
      value: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
      comment: 'v7.0.1',
    },
    { line: 16, value: '$/actions/setup', comment: undefined },
    {
      line: 17,
      value: 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
      comment: undefined,
    },
  ])

  expect(workflowPinProblem(uses[0]!)).toBeUndefined()
  expect(workflowPinProblem(uses[1]!)).toBeUndefined()
  expect(workflowPinProblem(uses[2]!)).toContain('full 40-hex SHA')
  expect(workflowPinProblem(uses[3]!)).toBeUndefined()
  expect(workflowPinProblem(uses[4]!)).toBeUndefined()
  expect(workflowPinProblem(uses[5]!)).toContain('missing trailing version comment')
})

test('extractWorkflowUses fails closed on malformed workflow YAML', () => {
  expect(() =>
    extractWorkflowUses('on: push\njobs:\n  build: [unterminated\n', '.github/workflows/bad.yml'),
  ).toThrow('malformed workflow YAML')
})
