import { expect, test } from 'bun:test'
import {
  classifyPath,
  summarizeBreakdowns,
  summarizeHotspots,
} from '../src/codequality/breakdown.ts'
import type { FileReport, FunctionReport } from '../src/codequality/report.ts'

function fn(
  cognitive: number,
  cyclomatic = cognitive + 1,
  children?: readonly FunctionReport[],
): FunctionReport {
  return { name: 'sample', kind: 'function', line: 1, cognitive, cyclomatic, children }
}

function file(path: string, functions: readonly FunctionReport[] = []): FileReport {
  // File-level totals can include module scope; distributions must use functions only.
  return { path, cognitive: 999, cyclomatic: 999, functions }
}

test('test conventions take precedence over tooling and retain helpers and fixtures', () => {
  for (const path of [
    'scripts/codequality.test.ts',
    'tools/contracts.spec.mts',
    'tools/test-assert.ts',
    'packages/core/tests/browser-runner.ts',
    'packages/core/tests/fixtures/entry.ts',
    'packages/parser/test/runner.ts',
    'packages/parser/__tests__/runner.ts',
    'packages/parser/fixtures/input.ts',
    'packages/relay/conformance/meta/ids.ts',
    'packages/relay/conformance/rows/admission.test.ts',
    'packages/relay/conformance/lab/run.ts',
    'packages/relay/server/src/stream_upload_tests.rs',
    'packages/worker/src/worker_test.go',
  ]) {
    expect(classifyPath(path).area).toBe('tests')
  }
})

test('tooling conventions cover build and config files without swallowing application scripts', () => {
  for (const path of [
    'scripts/publish-runtime.ts',
    'tools/program-locales/generate.rs',
    'packages/git/scripts/build.ts',
    'packages/git/tools/metadata.ts',
    'packages/core/tooling/quality.ts',
    'packages/core/build.ts',
    'packages/core/prepare.ts',
    'packages/network/build.rs',
    'packages/core/knip.config.ts',
    'site/astro.config.ts',
    'site/scripts/performance.ts',
  ]) {
    expect(classifyPath(path).area).toBe('tooling')
  }
  for (const path of [
    'site/src/scripts/home/session.ts',
    'packages/core/testing/filesystem.ts',
    'packages/core/testing/page-runner/inspector-stream.ts',
    'packages/core/browser/runtime-terminals.ts',
    'packages/core/vite.ts',
    'packages/relay/server/src/config.rs',
    'packages/relay/src/tcp-client.ts',
    'src/latest.ts',
    'src/special.ts',
    'src/contest/runner.ts',
    'src/fixtures-api.ts',
  ]) {
    expect(classifyPath(path).area).toBe('production')
  }
})

test('language classification retains declarations, JS variants, Rust, Go and unknown sources', () => {
  for (const extension of ['ts', 'tsx', 'mts', 'cts', 'd.ts']) {
    expect(classifyPath(`src/entry.${extension}`).language).toBe('TypeScript')
  }
  for (const extension of ['js', 'jsx', 'mjs', 'cjs']) {
    expect(classifyPath(`src/entry.${extension}`).language).toBe('JavaScript')
  }
  expect(classifyPath('src/lib.rs').language).toBe('Rust')
  expect(classifyPath('src/main.go').language).toBe('Go')
  expect(classifyPath('src/future.language').language).toBe('Other')
})

test('module labels group packages generically at packages/<pkg> and normalize path prefixes', () => {
  const examples = [
    ['./packages/core/sub/paths.ts', 'packages/core'],
    ['packages/core/browser/net/host.ts', 'packages/core'],
    ['packages/core/runtime.ts', 'packages/core'],
    ['packages/relay/server/src/main.rs', 'packages/relay'],
    ['packages/git/src/refs.ts', 'packages/git'],
    ['site/src/scripts/home/session.ts', 'site'],
    ['tools/program-locales/generate.rs', 'tools'],
    ['scripts/codequality.ts', 'scripts'],
    ['src/deep/entry.ts', 'src'],
    ['knip.config.ts', '(root)'],
  ] as const
  for (const [path, moduleName] of examples) expect(classifyPath(path).module).toBe(moduleName)
  expect(classifyPath('.\\packages\\core\\tests\\fixture.ts')).toEqual({
    area: 'tests',
    language: 'TypeScript',
    module: 'packages/core',
  })
  expect(classifyPath('\\leading-backslash.ts').module).toBe('(root)')
  expect(classifyPath('   /spaced-dir.ts').module).toBe('(root)')
  expect(classifyPath('packages/   /entry.ts').module).toBe('packages')
  expect(classifyPath(' src /entry.ts').module).toBe('src')
})

test('every file and recursive function is counted once in each independently scored breakdown', () => {
  const nested = fn(2, 3, [fn(7, 4, [fn(11, 5)])])
  const files = [
    file('packages/core/src/entry.ts', [nested, fn(0, 1)]),
    file('packages/core/src/types.d.ts'),
    file('tools/release.ts', [fn(3, 2)]),
    file('packages/relay/server/src/tests.rs', [fn(9, 8)]),
    file('packages/worker/src/main.go', [fn(4, 6)]),
    file('site/src/entry.js', [fn(1, 2)]),
    file('extra/source.unknown', [fn(5, 3)]),
  ]
  const original = JSON.stringify(files)
  const result = summarizeBreakdowns({ files })
  for (const groups of [result.areas, result.languages, result.modules]) {
    expect(groups.reduce((sum, group) => sum + group.fileCount, 0)).toBe(7)
    expect(groups.reduce((sum, group) => sum + group.functionCount, 0)).toBe(9)
    expect(groups.map((group) => group.label)).toEqual(
      groups.map((group) => group.label).toSorted(),
    )
  }
  expect(result.areas).toEqual([
    {
      label: 'production',
      fileCount: 5,
      functionCount: 7,
      cognitive: { max: 11, median: 4, p95: 11 },
      cyclomatic: { max: 6, median: 3, p95: 6 },
    },
    {
      label: 'tests',
      fileCount: 1,
      functionCount: 1,
      cognitive: { max: 9, median: 9, p95: 9 },
      cyclomatic: { max: 8, median: 8, p95: 8 },
    },
    {
      label: 'tooling',
      fileCount: 1,
      functionCount: 1,
      cognitive: { max: 3, median: 3, p95: 3 },
      cyclomatic: { max: 2, median: 2, p95: 2 },
    },
  ])
  expect(result.modules.find((group) => group.label === 'packages/core')).toEqual({
    label: 'packages/core',
    fileCount: 2,
    functionCount: 4,
    cognitive: { max: 11, median: 2, p95: 11 },
    cyclomatic: { max: 5, median: 3, p95: 5 },
  })
  expect(result.languages.find((group) => group.label === 'TypeScript')).toEqual({
    label: 'TypeScript',
    fileCount: 3,
    functionCount: 5,
    cognitive: { max: 11, median: 3, p95: 11 },
    cyclomatic: { max: 5, median: 3, p95: 5 },
  })
  expect(summarizeBreakdowns({ files: files.toReversed() })).toEqual(result)
  expect(JSON.stringify(files)).toBe(original)
})

test('P95 and median use the nearest rank within each group, independently for both metrics', () => {
  const functions = Array.from({ length: 20 }, (_, index) => fn(index + 1, 40 - index))
  const result = summarizeBreakdowns({
    files: [file('src/main.ts', functions), file('tools/probe.rs', [fn(1000, 2000)])],
  })
  expect(result.areas[0]?.cognitive).toEqual({ max: 20, median: 10, p95: 19 })
  expect(result.areas[0]?.cyclomatic).toEqual({ max: 40, median: 30, p95: 39 })
  expect(result.languages.find((group) => group.label === 'Rust')?.cognitive).toEqual({
    max: 1000,
    median: 1000,
    p95: 1000,
  })
  expect(result.modules.find((group) => group.label === 'src')?.cognitive).toEqual({
    max: 20,
    median: 10,
    p95: 19,
  })

  // Odd length (3): nearest-rank median is index ceil(1.5)-1 = 1; even length (2): index ceil(1)-1 = 0.
  const parity = summarizeBreakdowns({
    files: [
      file('src/odd.ts', [fn(10, 30), fn(2, 10), fn(6, 20)]),
      file('tools/even.ts', [fn(10, 40), fn(2, 10)]),
      file('tests/single.test.ts', [fn(7, 9)]),
    ],
  })
  expect(parity.areas.find((group) => group.label === 'production')).toMatchObject({
    cognitive: { max: 10, median: 6, p95: 10 },
    cyclomatic: { max: 30, median: 20, p95: 30 },
  })
  expect(parity.areas.find((group) => group.label === 'tooling')).toMatchObject({
    cognitive: { max: 10, median: 2, p95: 10 },
    cyclomatic: { max: 40, median: 10, p95: 40 },
  })
  expect(parity.areas.find((group) => group.label === 'tests')).toMatchObject({
    cognitive: { max: 7, median: 7, p95: 7 },
    cyclomatic: { max: 9, median: 9, p95: 9 },
  })
})

test('type-only groups remain visible with zero functions and empty input has no groups', () => {
  const result = summarizeBreakdowns({ files: [file('packages/types/index.d.ts')] })
  for (const groups of [result.areas, result.languages, result.modules]) {
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({
      fileCount: 1,
      functionCount: 0,
      cognitive: { max: 0, median: 0, p95: 0 },
      cyclomatic: { max: 0, median: 0, p95: 0 },
    })
  }
  expect(summarizeBreakdowns({ files: [] })).toEqual({ areas: [], languages: [], modules: [] })
})

test('summarizeHotspots caps production at 25 and non-production at 10, formats ancestors, normalizes paths, and tie-breaks deterministically', () => {
  const prodFunctions: FunctionReport[] = Array.from({ length: 30 }, (_, index) => ({
    name: `prod${index}`,
    kind: 'function',
    line: index + 1,
    cognitive: index + 1,
    cyclomatic: index + 2,
  }))
  const testFunctions: FunctionReport[] = Array.from({ length: 8 }, (_, index) => ({
    name: `test${index}`,
    kind: 'function',
    line: index + 1,
    cognitive: (index + 1) * 2,
    cyclomatic: index + 1,
  }))
  const toolFunctions: FunctionReport[] = Array.from({ length: 6 }, (_, index) => ({
    name: `tool${index}`,
    kind: 'function',
    line: index + 1,
    cognitive: index * 3 + 1,
    cyclomatic: index + 2,
  }))

  const capped = summarizeHotspots({
    files: [
      file('./src/prod.ts', prodFunctions),
      file('tests/suite.test.ts', testFunctions),
      file('scripts/build.ts', toolFunctions),
    ],
  })
  expect(capped).toHaveLength(35)
  const prodSlice = capped.slice(0, 25)
  const nonProdSlice = capped.slice(25)
  expect(prodSlice.every((entry) => entry.area === 'production')).toBe(true)
  expect(nonProdSlice.every((entry) => entry.area !== 'production')).toBe(true)
  expect(prodSlice[0]?.name).toBe('prod29')
  expect(prodSlice[0]?.cognitive).toBe(30)
  expect(prodSlice[24]?.name).toBe('prod5')
  expect(prodSlice[24]?.cognitive).toBe(6)
  // Top non-production scores across tests (16,14,12,10,8,6,4,2) and tooling (16,13,10,7,4,1):
  // Highest are test7 (16, cyc 8) vs tool5 (16, cyc 7) -> test7 first by cyclomatic DESC.
  expect(
    nonProdSlice.map((entry) => `${entry.name}:${entry.cognitive}:${entry.cyclomatic}`),
  ).toEqual([
    'test7:16:8',
    'tool5:16:7',
    'test6:14:7',
    'tool4:13:6',
    'test5:12:6',
    'tool3:10:5',
    'test4:10:5',
    'test3:8:4',
    'tool2:7:4',
    'test2:6:3',
  ])

  // Nested ancestors, anonymous fallback, path normalization on win32, and tie-breaking:
  // cognitive DESC, cyclomatic DESC, path ASC, line ASC, name ASC, kind ASC.
  const nestedAndTies = summarizeHotspots(
    {
      files: [
        file('.\\packages\\core\\b.ts', [
          { name: 'same', kind: 'method', line: 5, cognitive: 10, cyclomatic: 4 },
          { name: 'same', kind: 'arrow', line: 5, cognitive: 10, cyclomatic: 4 },
          { name: 'alpha', kind: 'function', line: 5, cognitive: 10, cyclomatic: 4 },
          { name: 'earlier', kind: 'function', line: 2, cognitive: 10, cyclomatic: 4 },
        ]),
        file('././packages/core/a.ts', [
          {
            name: 'outer',
            kind: 'function',
            line: 10,
            cognitive: 10,
            cyclomatic: 4,
            children: [
              { name: 'inner', kind: 'arrow', line: 12, cognitive: 10, cyclomatic: 6 },
              { name: '   ', kind: 'arrow', line: 14, cognitive: 10, cyclomatic: 5 },
            ],
          },
          { name: '  ', kind: 'arrow', line: 20, cognitive: 11, cyclomatic: 2 },
        ]),
      ],
    },
    'win32',
  )
  expect(nestedAndTies).toEqual([
    {
      path: 'packages/core/a.ts',
      name: '<anonymous>',
      kind: 'arrow',
      line: 20,
      area: 'production',
      module: 'packages/core',
      language: 'TypeScript',
      cognitive: 11,
      cyclomatic: 2,
    },
    {
      path: 'packages/core/a.ts',
      name: 'outer / inner',
      kind: 'arrow',
      line: 12,
      area: 'production',
      module: 'packages/core',
      language: 'TypeScript',
      cognitive: 10,
      cyclomatic: 6,
    },
    {
      path: 'packages/core/a.ts',
      name: 'outer',
      kind: 'arrow',
      line: 14,
      area: 'production',
      module: 'packages/core',
      language: 'TypeScript',
      cognitive: 10,
      cyclomatic: 5,
    },
    {
      path: 'packages/core/a.ts',
      name: 'outer',
      kind: 'function',
      line: 10,
      area: 'production',
      module: 'packages/core',
      language: 'TypeScript',
      cognitive: 10,
      cyclomatic: 4,
    },
    {
      path: 'packages/core/b.ts',
      name: 'earlier',
      kind: 'function',
      line: 2,
      area: 'production',
      module: 'packages/core',
      language: 'TypeScript',
      cognitive: 10,
      cyclomatic: 4,
    },
    {
      path: 'packages/core/b.ts',
      name: 'alpha',
      kind: 'function',
      line: 5,
      area: 'production',
      module: 'packages/core',
      language: 'TypeScript',
      cognitive: 10,
      cyclomatic: 4,
    },
    {
      path: 'packages/core/b.ts',
      name: 'same',
      kind: 'arrow',
      line: 5,
      area: 'production',
      module: 'packages/core',
      language: 'TypeScript',
      cognitive: 10,
      cyclomatic: 4,
    },
    {
      path: 'packages/core/b.ts',
      name: 'same',
      kind: 'method',
      line: 5,
      area: 'production',
      module: 'packages/core',
      language: 'TypeScript',
      cognitive: 10,
      cyclomatic: 4,
    },
  ])

  // Unsupported POSIX paths (newlines, literal backslashes) are excluded before ranking so
  // they neither misreport as another path nor consume slots out of the 25-entry production cap.
  const validProd = Array.from({ length: 25 }, (_, index) =>
    file(`src/valid-${index}.ts`, [
      { name: `v${index}`, kind: 'function', line: 1, cognitive: index + 1, cyclomatic: 2 },
    ]),
  )
  const filtered = summarizeHotspots(
    {
      files: validProd.concat(
        file('src/has\nnewline.ts', [
          { name: 'hugeNewline', kind: 'function', line: 1, cognitive: 999, cyclomatic: 999 },
        ]),
        file('a\\b.ts', [
          { name: 'hugeBackslash', kind: 'function', line: 1, cognitive: 998, cyclomatic: 998 },
        ]),
      ),
    },
    'linux',
  )
  expect(filtered).toHaveLength(25)
  expect(filtered.every((entry) => entry.path.startsWith('src/valid-'))).toBe(true)
})
