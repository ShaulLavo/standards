import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { runCase } from './harness/case.ts'
import { discoverCases } from './harness/discover.ts'

describe('fixture cases', () => {
  for (const fixture of discoverCases(join(import.meta.dir, 'fixtures'))) {
    test(`${fixture.name}: ${fixture.description}`, () => {
      expect(runCase(fixture).problems).toEqual([])
    })
  }
})
