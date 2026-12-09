import { expect, test } from 'bun:test'
import { summarizeChanges } from '../src/codequality/changes.ts'
import { renderCodequalityReport, renderCodequalitySummary } from '../src/codequality/render.ts'
import {
  flattenFunctions,
  mergeReports,
  type FileReport,
  type FunctionReport,
  type Report,
} from '../src/codequality/report.ts'

/** One cccc run's report, validated as the gate validates a single-chunk scan. */
const parseOne = (text: string) => mergeReports([text])

interface MutableFunctionReport {
  name: string
  kind: string
  line: number
  cognitive: number
  cyclomatic: number
  children?: MutableFunctionReport[]
}

interface MutableFileReport {
  path: string
  cognitive: number
  cyclomatic: number
  functions: MutableFunctionReport[]
  parse_errors?: string[]
}

interface MutableReport {
  files: MutableFileReport[]
  summary: {
    file_count: number
    function_count: number
    parse_error_count: number
    parse_error_file_count: number
    parse_error_files?: string[]
    cognitive: { sum: number; max: number; median: number; p90: number; p95: number }
    cyclomatic: { sum: number; max: number; median: number; p90: number; p95: number }
  }
}

function fixture() {
  const grandchild: MutableFunctionReport = {
    name: 'grandchild',
    kind: 'arrow',
    line: 12,
    cognitive: 11,
    cyclomatic: 5,
  }
  const child: MutableFunctionReport = {
    name: 'child',
    kind: 'arrow',
    line: 8,
    cognitive: 7,
    cyclomatic: 4,
    children: [grandchild],
  }
  const parent: MutableFunctionReport = {
    name: 'parent',
    kind: 'function',
    line: 1,
    cognitive: 2,
    cyclomatic: 3,
    children: [child],
  }
  const simple: MutableFunctionReport = {
    name: 'simple',
    kind: 'function',
    line: 20,
    cognitive: 0,
    cyclomatic: 1,
  }
  const file: MutableFileReport = {
    path: 'src/example.ts',
    cognitive: 23,
    cyclomatic: 15,
    functions: [parent, simple],
  }
  const report: MutableReport = {
    files: [file],
    summary: {
      file_count: 1,
      function_count: 4,
      parse_error_count: 0,
      parse_error_file_count: 0,
      cognitive: { sum: 20, max: 11, median: 2, p90: 11, p95: 11 },
      cyclomatic: { sum: 13, max: 5, median: 3, p90: 5, p95: 5 },
    },
  }
  return { report, file, parent, child, grandchild, simple }
}

test('full reports retain raw fields and flatten every nested function exactly once', () => {
  const { report, file, parent } = fixture()
  Object.assign(report, { producer: { version: 'fixture' } })
  Object.assign(parent, { future_metadata: true })
  file.parse_errors = []
  report.summary.parse_error_files = []
  const text = JSON.stringify(report)
  const parsed = parseOne(text)
  expect(JSON.stringify(parsed)).toBe(text)
  expect(flattenFunctions(parsed).map((entry) => entry.name)).toEqual([
    'parent',
    'child',
    'grandchild',
    'simple',
  ])
  expect(flattenFunctions(parsed).every((entry) => entry.path === file.path)).toBe(true)
  expect(flattenFunctions(parsed)[2]?.ancestors).toEqual([
    { name: 'parent', kind: 'function', line: 1 },
    { name: 'child', kind: 'arrow', line: 8 },
  ])
})

test('type-only files are retained when the project contains measurable functions', () => {
  const { report } = fixture()
  report.files.push({ path: 'src/types.ts', cognitive: 0, cyclomatic: 1, functions: [] })
  report.summary.file_count = 2
  expect(parseOne(JSON.stringify(report)).summary.file_count).toBe(2)
})

test('malformed JSON, non-report values and truncated top-only output are rejected', () => {
  expect(() => parseOne('{"files":')).toThrow('Invalid cccc JSON')
  for (const value of [
    null,
    [],
    12,
    'report',
    {},
    { top: [], summary: fixture().report.summary },
  ]) {
    expect(() => parseOne(JSON.stringify(value))).toThrow('Invalid cccc report')
  }
})

test('empty reports and reports containing no functions fail', () => {
  const { report, file } = fixture()
  report.files = []
  report.summary.file_count = 0
  expect(() => parseOne(JSON.stringify(report))).toThrow('Empty cccc report')
  report.files = [file]
  file.functions = []
  report.summary.file_count = 1
  report.summary.function_count = 0
  expect(() => parseOne(JSON.stringify(report))).toThrow('Empty cccc report')
})

test('required fields and finite nonnegative integer metrics are validated', () => {
  for (const key of ['parse_error_count', 'function_count', 'cognitive']) {
    const { report } = fixture()
    Reflect.deleteProperty(report.summary, key)
    expect(() => parseOne(JSON.stringify(report))).toThrow(`summary.${key}`)
  }
  for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '2', null]) {
    const { report, child } = fixture()
    Object.assign(child, { cognitive: value })
    expect(() => parseOne(JSON.stringify(report))).toThrow('children[0].cognitive')
  }
  const { report, parent } = fixture()
  parent.line = 0
  expect(() => parseOne(JSON.stringify(report))).toThrow('functions[0].line')
})

test('nested records and optional parse error arrays cannot bypass validation', () => {
  const { report, file, child } = fixture()
  Object.assign(child, { children: [null] })
  expect(() => parseOne(JSON.stringify(report))).toThrow('children[0].children[0]')
  child.children = []
  Object.assign(file, { parse_errors: 'none' })
  expect(() => parseOne(JSON.stringify(report))).toThrow('parse_errors must be an array')
})

test('parse errors fail even when only one side of the summary reports them', () => {
  for (const key of ['parse_error_count', 'parse_error_file_count'] as const) {
    const { report } = fixture()
    report.summary[key] = 1
    expect(() => parseOne(JSON.stringify(report))).toThrow('parse errors')
  }
  const { report, file } = fixture()
  file.parse_errors = ['syntax error on line 3']
  expect(() => parseOne(JSON.stringify(report))).toThrow('parse errors')
  file.parse_errors = []
  report.summary.parse_error_files = [file.path]
  expect(() => parseOne(JSON.stringify(report))).toThrow('parse errors')
})

test('filtered functions, mismatched counts and incorrect distribution summaries fail', () => {
  const { report, child } = fixture()
  child.children = []
  expect(() => parseOne(JSON.stringify(report))).toThrow('summary counts')
  const counted = fixture().report
  counted.summary.file_count = 2
  expect(() => parseOne(JSON.stringify(counted))).toThrow('summary counts')
  const percentile = fixture().report
  percentile.summary.cognitive.p95 = 2
  expect(() => parseOne(JSON.stringify(percentile))).toThrow('summary.cognitive.p95')
})

test('current scorecard sorts all nested functions without mutating the report', () => {
  const { report } = fixture()
  const before = JSON.stringify(report)
  const parsed = parseOne(before)
  const markdown = renderCodequalityReport(parsed)
  expect(markdown).toContain('| Functions | 4 |')
  expect(markdown).toContain('| Maximum cognitive | 11 |')
  expect(markdown).toContain('| grandchild | arrow | src/example.ts:12 | 11 | 5 |')
  expect(markdown.indexOf('| grandchild |')).toBeLessThan(markdown.indexOf('| child |'))
  expect(markdown.indexOf('| child |')).toBeLessThan(markdown.indexOf('| parent |'))
  expect(markdown).toContain('No baseline was supplied')
  expect(JSON.stringify(parsed)).toBe(before)
})

test('Markdown cells escape pipes, formatting, HTML, links and line breaks', () => {
  const { report, file, grandchild } = fixture()
  file.path = 'src/[link](url)|<file>\\name.ts\r\nnext'
  grandchild.name = '`code`|*bold*_[link](url)<tag>&\nnext'
  const markdown = renderCodequalityReport(parseOne(JSON.stringify(report)))
  expect(markdown).toContain('\\`code\\`&#124;\\*bold\\*\\_\\[link\\](url)&lt;tag&gt;&amp; next')
  expect(markdown).toContain('src/\\[link\\](url)&#124;&lt;file&gt;\\\\name.ts  next:12')
  expect(markdown).not.toContain('<tag>')
  expect(markdown).not.toContain('\nnext')
})

test('baseline comparisons keep project aggregates below changed-file evidence', () => {
  const current = fixture().report
  const { report: base, grandchild } = fixture()
  grandchild.cognitive = 15
  grandchild.cyclomatic = 6
  base.summary.cognitive = { sum: 24, max: 15, median: 2, p90: 15, p95: 15 }
  base.summary.cyclomatic = { sum: 14, max: 6, median: 3, p90: 6, p95: 6 }
  current.files.push({
    path: 'new.ts',
    cognitive: 0,
    cyclomatic: 1,
    functions: [{ name: 'new', kind: 'function', line: 1, cognitive: 0, cyclomatic: 1 }],
  })
  current.summary.file_count = 2
  current.summary.function_count = 5
  current.summary.cyclomatic.sum = 14
  const parsedCurrent = parseOne(JSON.stringify(current))
  const parsedBase = parseOne(JSON.stringify(base))
  const markdown = renderCodequalityReport(parsedCurrent, {
    base: parsedBase,
    changes: summarizeChanges(parsedBase, parsedCurrent, [
      { path: 'src/example.ts', status: 'modified', hunks: [] },
      { path: 'new.ts', status: 'added' },
    ]),
    sources: { baseRevision: 'base', currentRevision: 'head' },
  })
  expect(markdown).toContain('| Functions | 4 | 5 | +1 |')
  expect(markdown).toContain('| Maximum cognitive | 15 | 11 | -4 |')
  expect(markdown).toContain('| P95 cyclomatic | 6 | 5 | -1 |')
  expect(markdown).toContain('15 → 11 (-4)')
  expect(markdown.indexOf('## Functions in changed files')).toBeLessThan(
    markdown.indexOf('## Project summary'),
  )
  expect(markdown).toContain('Functions in added or untracked files (1)')
  expect(markdown).toContain('| production | 1 → 2 | 4 → 5 |')
})

test('the current scorecard is bounded to the twenty highest functions', () => {
  const { report, file } = fixture()
  file.functions = Array.from({ length: 25 }, (_, index) => ({
    name: `function${index}`,
    kind: 'function',
    line: index + 1,
    cognitive: index,
    cyclomatic: 1,
  }))
  report.summary.function_count = 25
  report.summary.cognitive = { sum: 300, max: 24, median: 12, p90: 22, p95: 23 }
  report.summary.cyclomatic = { sum: 25, max: 1, median: 1, p90: 1, p95: 1 }
  const markdown = renderCodequalityReport(parseOne(JSON.stringify(report)))
  expect(markdown.match(/^\| function\d+ /gm)).toHaveLength(20)
  expect(markdown).toContain('| function24 |')
  expect(markdown).not.toContain('| function4 |')
})

test('bounded previews prioritize increases and retain every row in the complete report', () => {
  const base = fixture().report
  const file = base.files[0]
  if (!file) throw new Error('Fixture file missing')
  file.functions = Array.from({ length: 130 }, (_, index) => ({
    name: `measured${index}`,
    kind: 'function',
    line: index + 1,
    cognitive: 3,
    cyclomatic: 4,
  }))
  const current = structuredClone(base)
  const regression = current.files[0]?.functions[129]
  if (!regression) throw new Error('Fixture function missing')
  regression.cognitive = 25
  const comparison = {
    base: base as Report,
    changes: summarizeChanges(base as Report, current as Report, [
      { path: file.path, status: 'modified', hunks: [] },
    ]),
    sources: { baseRevision: 'base', currentRevision: 'head' },
  }
  const preview = renderCodequalitySummary(current as Report, comparison)
  const full = renderCodequalityReport(current as Report, comparison)
  expect(preview).toContain('Showing 100 of 130 rows')
  expect(preview).toContain('3 → 25 (+22)')
  expect(preview.indexOf('| measured129 |')).toBeLessThan(preview.indexOf('| measured0 |'))
  expect(full).not.toContain('Showing 100 of 130 rows')
  expect(full.split('### Functions in added')[0]?.match(/^\| measured\d+ /gm)).toHaveLength(130)
  expect(preview).toContain('codequality-report')
})

test('UTF-8 preview budget survives exceptionally long names without truncating the full artifact', () => {
  const { report, grandchild } = fixture()
  grandchild.name = '漢'.repeat(310_000)
  const typedReport: Report = report
  const comparison = {
    base: typedReport,
    changes: summarizeChanges(typedReport, typedReport, [
      { path: 'src/example.ts', status: 'modified', hunks: [] },
    ]),
    sources: { baseRevision: 'base' },
  }
  const preview = renderCodequalitySummary(typedReport, comparison)
  expect(Buffer.byteLength(preview, 'utf8')).toBeLessThanOrEqual(900_000)
  expect(preview).toContain('Matched functions (4)')
  expect(preview).toContain('Showing 0 of 4 rows')
  expect(preview).toContain('## Area, language and module breakdowns')
  expect(renderCodequalityReport(typedReport, comparison)).toContain(grandchild.name)
})

// Keep FileReport and FunctionReport type imports referenced cleanly.
const _unusedCheck: readonly [FileReport['path'], FunctionReport['name']] = ['a', 'b']
expect(_unusedCheck.length).toBe(2)
