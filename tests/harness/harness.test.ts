import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadCase, runCase } from './case.ts'
import { discoverCases } from './discover.ts'

// Negative controls: the harness must report a mismatch, or every fixture could pass vacuously.
const created: string[] = []

function writeCase(spec: Record<string, unknown>, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'standards-harness-'))
  created.push(dir)
  writeFileSync(join(dir, 'case.json'), JSON.stringify(spec))
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, 'tree'), { recursive: true })
    writeFileSync(join(dir, 'tree', name), content)
  }
  return dir
}

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const echoFails = ['bun', '-e', 'console.error("boom"); process.exit(3)']

describe('fixture harness', () => {
  test('reports a wrong exit code', () => {
    const dir = writeCase({ description: 'd', command: echoFails, exitCode: 0 })
    expect(runCase(loadCase(dir, 'c')).problems).toEqual(['exit code 3, expected 0'])
  })

  test('reports missing diagnostic text', () => {
    const dir = writeCase({ description: 'd', command: echoFails, exitCode: 3, stderr: ['bang'] })
    expect(runCase(loadCase(dir, 'c')).problems).toEqual(['stderr lacks "bang"'])
  })

  test('passes when exit code and text match', () => {
    const dir = writeCase({ description: 'd', command: echoFails, exitCode: 3, stderr: ['boom'] })
    expect(runCase(loadCase(dir, 'c')).problems).toEqual([])
  })

  test('runs in a scratch copy and leaves the fixture tree unchanged', () => {
    const write = ['bun', '-e', 'require("fs").writeFileSync("input.txt", "changed")']
    const dir = writeCase({ description: 'd', command: write, exitCode: 0 }, { 'input.txt': 'original' })
    expect(runCase(loadCase(dir, 'c')).problems).toEqual([])
    expect(readFileSync(join(dir, 'tree', 'input.txt'), 'utf8')).toBe('original')
  })

  test('rejects a malformed case', () => {
    const dir = writeCase({ description: 'd', command: [], exitCode: 0 })
    expect(() => loadCase(dir, 'c')).toThrow('command must not be empty')
  })

  test('refuses an empty fixture root', () => {
    const dir = mkdtempSync(join(tmpdir(), 'standards-harness-'))
    created.push(dir)
    expect(() => discoverCases(dir)).toThrow('no fixture cases')
  })
})
