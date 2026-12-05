import { describe, test } from 'bun:test'
import { join } from 'node:path'
import { runCase } from './harness/case.ts'
import { discoverCases } from './harness/discover.ts'

describe('fixture cases', () => {
  for (const fixture of discoverCases(join(import.meta.dir, 'fixtures'))) {
    test(`${fixture.name}: ${fixture.description}`, async () => {
      const result = await runCase(fixture)
      if (result.problems.length === 0) return
      // Show what the gate actually printed, not only what was missing.
      throw new Error(
        [result.problems.join('\n'), `--- stdout ---\n${result.stdout}`, `--- stderr ---\n${result.stderr}`].join('\n'),
      )
    })
  }
})
