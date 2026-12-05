import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  compare,
  shrink,
  validateScan,
  type Comparison,
  type ScanResult,
  type ValidScan,
} from '../src/baseline/compare.ts'

// Runs the shared comparison corpus (tests/comparison/README.md) against the TypeScript comparison.
const CORPUS = join(import.meta.dir, 'comparison')
const FIELDS = new Set([
  'description',
  'scan',
  'baseline',
  'baselineText',
  'baseBaseline',
  'baseBaselineText',
  'expect',
  'shrink',
])

interface Case {
  readonly description: string
  readonly scan: ScanResult
  readonly baseline: string | null
  readonly baseBaseline: string | null
  readonly expect: Comparison
  readonly shrink?: { readonly baseline: unknown } | Comparison
}

function fileText(raw: Record<string, unknown>, field: string): string | null {
  const text = raw[`${field}Text`]
  if (typeof text === 'string') return text
  if (!(field in raw)) throw new Error(`needs ${field} or ${field}Text`)
  return raw[field] === null ? null : json(raw[field])
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

function loadCase(file: string): Case {
  const raw = JSON.parse(readFileSync(join(CORPUS, file), 'utf8')) as Record<string, unknown>
  const unknown = Object.keys(raw).filter((field) => !FIELDS.has(field))
  if (unknown.length > 0) throw new Error(`${file}: unknown fields ${unknown.join(', ')}`)
  return {
    description: String(raw.description),
    scan: raw.scan as ScanResult,
    baseline: fileText(raw, 'baseline'),
    baseBaseline: fileText(raw, 'baseBaseline'),
    expect: raw.expect as Comparison,
    shrink: raw.shrink as Case['shrink'],
  }
}

const files = readdirSync(CORPUS).filter((file) => file.endsWith('.json'))

test('the corpus has cases', () => {
  expect(files.length).toBeGreaterThan(0)
})

for (const file of files.toSorted()) {
  const corpusCase = loadCase(file)
  test(`${file}: ${corpusCase.description}`, () => {
    // The scan is validated once at the boundary; an invalid scan is the comparison's invalid verdict.
    const checked = validateScan(corpusCase.scan)
    if ('invalid' in checked) {
      const refusal: Comparison = { verdict: 'invalid', diagnostics: checked.invalid }
      expect(refusal).toEqual(corpusCase.expect)
      if (corpusCase.shrink !== undefined) expect(refusal as unknown).toEqual(corpusCase.shrink)
      return
    }
    expect(compare(checked.scan, corpusCase.baseline, corpusCase.baseBaseline)).toEqual(
      corpusCase.expect,
    )
    if (corpusCase.shrink === undefined) return
    if (corpusCase.baseline === null) throw new Error(`${file}: shrink needs a baseline`)
    checkShrink(checked.scan, corpusCase.baseline, corpusCase.shrink)
  })
}

function checkShrink(scan: ValidScan, baseline: string, expected: NonNullable<Case['shrink']>) {
  const result = shrink(scan, baseline)
  if ('verdict' in expected) {
    expect(result).toEqual({ comparison: expected })
    return
  }
  expect(result).toEqual({ text: json(expected.baseline) })
  if ('text' in result) expect(shrink(scan, result.text)).toEqual(result)
}
