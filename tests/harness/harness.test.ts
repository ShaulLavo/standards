import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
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
  test('reports a wrong exit code', async () => {
    const dir = writeCase({ description: 'd', command: echoFails, exitCode: 0 })
    expect((await runCase(loadCase(dir, 'c'))).problems).toEqual(['exit code 3, expected 0'])
  })

  test('reports missing diagnostic text', async () => {
    const dir = writeCase({ description: 'd', command: echoFails, exitCode: 3, stderr: ['bang'] })
    expect((await runCase(loadCase(dir, 'c'))).problems).toEqual(['stderr lacks "bang"'])
  })

  test('passes when exit code and text match', async () => {
    const dir = writeCase({ description: 'd', command: echoFails, exitCode: 3, stderr: ['boom'] })
    expect((await runCase(loadCase(dir, 'c'))).problems).toEqual([])
  })

  test('runs in a scratch copy and leaves the fixture tree unchanged', async () => {
    const write = ['bun', '-e', 'require("fs").writeFileSync("input.txt", "changed")']
    const dir = writeCase(
      { description: 'd', command: write, exitCode: 0 },
      { 'input.txt': 'original' },
    )
    expect((await runCase(loadCase(dir, 'c'))).problems).toEqual([])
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

  test('requires a diagnostic for a nonzero exit', () => {
    const dir = writeCase({ description: 'd', command: echoFails, exitCode: 3 })
    expect(() => loadCase(dir, 'c')).toThrow('needs at least one expected diagnostic')
  })

  test('rejects blank expected text', () => {
    const dir = writeCase({ description: 'd', command: echoFails, exitCode: 3, stderr: [' '] })
    expect(() => loadCase(dir, 'c')).toThrow('may not contain blank entries')
  })

  test('reports a timeout even when the command exits 0 on SIGTERM', async () => {
    const script = 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000)'
    const dir = writeCase({ description: 'd', command: ['bun', '-e', script], exitCode: 0 })
    expect((await runCase(loadCase(dir, 'c'), 500)).problems).toEqual(['timed out after 500 ms'])
  })

  test('reports a command killed by a signal', async () => {
    const dir = writeCase({ description: 'd', command: ['sh', '-c', 'kill -9 $$'], exitCode: 0 })
    expect((await runCase(loadCase(dir, 'c'))).problems).toEqual(['killed by SIGKILL'])
  })

  test('reports and stops processes left running after exit', async () => {
    const command = ['sh', '-c', 'sleep 30 & echo started']
    const dir = writeCase({ description: 'd', command, exitCode: 0, stdout: ['started'] })
    expect((await runCase(loadCase(dir, 'c'))).problems).toEqual([
      'left processes running after exit',
    ])
  })

  test('rejects a case nested inside another case', () => {
    const root = mkdtempSync(join(tmpdir(), 'standards-harness-'))
    created.push(root)
    const spec = JSON.stringify({ description: 'd', command: ['true'], exitCode: 0 })
    mkdirSync(join(root, 'gate', 'failure'), { recursive: true })
    writeFileSync(join(root, 'gate', 'case.json'), spec)
    writeFileSync(join(root, 'gate', 'failure', 'case.json'), spec)
    expect(() => discoverCases(root)).toThrow('is nested inside case')
  })

  test('rejects symlinks in a fixture tree', () => {
    const dir = writeCase(
      { description: 'd', command: ['true'], exitCode: 0 },
      { 'input.txt': 'x' },
    )
    symlinkSync('input.txt', join(dir, 'tree', 'link.txt'))
    expect(() => loadCase(dir, 'c')).toThrow('fixtures may not contain links')
  })

  test('does not inherit Git context from the caller', async () => {
    const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE }
    process.env.GIT_DIR = join(import.meta.dir, '../../.git')
    process.env.GIT_WORK_TREE = join(import.meta.dir, '../..')
    try {
      const command = ['git', 'rev-parse', '--git-dir']
      const dir = writeCase({
        description: 'd',
        command,
        exitCode: 128,
        stderr: ['not a git repository'],
      })
      expect((await runCase(loadCase(dir, 'c'))).problems).toEqual([])
    } finally {
      restoreEnv('GIT_DIR', saved.dir)
      restoreEnv('GIT_WORK_TREE', saved.tree)
    }
  })
  // The marker search reads /proc, so this cleanup path exists only on Linux.
  test.skipIf(process.platform !== 'linux')(
    'stops and reports a process that left the process group',
    async () => {
      // The child writes `ready` only after setsid, so the parent can't exit before it has left the group.
      const escape = 'setsid sh -c "echo > ready; exec sleep 30" > /dev/null 2>&1 < /dev/null &'
      const command = [
        'sh',
        '-c',
        `${escape} while [ ! -f ready ]; do sleep 0.05; done; echo started`,
      ]
      const dir = writeCase({ description: 'd', command, exitCode: 0, stdout: ['started'] })
      expect((await runCase(loadCase(dir, 'c'))).problems).toEqual([
        'left processes running after exit',
      ])
    },
  )

  test('rejects a tree that is itself a symlink', () => {
    const dir = writeCase({ description: 'd', command: ['true'], exitCode: 0 })
    const target = mkdtempSync(join(tmpdir(), 'standards-harness-'))
    created.push(target)
    symlinkSync(target, join(dir, 'tree'))
    expect(() => loadCase(dir, 'c')).toThrow('tree is a symlink')
  })

  test('creates links into this checkout and a Git repository before the command', async () => {
    const check = ['sh', '-c', 'test -f linked/package.json && git rev-parse --is-inside-work-tree']
    const dir = writeCase({
      description: 'd',
      command: check,
      exitCode: 0,
      stdout: ['true'],
      links: { linked: '$STANDARDS_REPO' },
      git: true,
    })
    expect((await runCase(loadCase(dir, 'c'))).problems).toEqual([])
  })

  test('rejects a link that leaves this checkout', () => {
    const dir = writeCase({
      description: 'd',
      command: echoFails,
      exitCode: 0,
      links: { x: '/etc' },
    })
    expect(() => loadCase(dir, 'c')).toThrow('must target $STANDARDS_REPO')
  })

  test('rejects a link path outside the tree', () => {
    const dir = writeCase({
      description: 'd',
      command: echoFails,
      exitCode: 0,
      links: { '../x': '$STANDARDS_REPO' },
    })
    expect(() => loadCase(dir, 'c')).toThrow('must be a relative path inside the tree')
  })

  test('rejects chained symlink escapes through a $STANDARDS_REPO directory link', async () => {
    const parentEscape = writeCase({
      description: 'd',
      command: ['true'],
      exitCode: 0,
      links: {
        repo: '$STANDARDS_REPO',
        'repo/escaped-link': 'AGENTS.md',
      },
    })
    await expect(runCase(loadCase(parentEscape, 'c'))).rejects.toThrow(
      'traverses symlinked parent "repo"',
    )

    const targetEscape = writeCase({
      description: 'd',
      command: ['true'],
      exitCode: 0,
      links: {
        repo: '$STANDARDS_REPO',
        leak: 'repo/package.json',
      },
    })
    await expect(runCase(loadCase(targetEscape, 'c'))).rejects.toThrow('escapes scratch directory')

    const reverseOrderEscape = writeCase({
      description: 'd',
      command: ['true'],
      exitCode: 0,
      links: {
        leak: 'repo/package.json',
        repo: '$STANDARDS_REPO',
      },
    })
    await expect(runCase(loadCase(reverseOrderEscape, 'c'))).rejects.toThrow(
      'escapes scratch directory',
    )
  })

  test('resolves real node before isolating HOME even when NODE_OPTIONS preloads log', async () => {
    const probeEnv: NodeJS.ProcessEnv = { ...process.env }
    delete probeEnv.NODE_OPTIONS
    const realNode = spawnSync('node', ['-p', 'process.execPath'], {
      encoding: 'utf8',
      env: probeEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).stdout.trim()
    const shimDir = mkdtempSync(join(tmpdir(), 'standards-node-shim-'))
    created.push(shimDir)
    const preload = join(shimDir, 'preload.cjs')
    writeFileSync(preload, 'console.log("preload-noise")\n')
    const shim = join(shimDir, 'node')
    writeFileSync(
      shim,
      `#!/usr/bin/env bash
if [ "$HOME" != ${JSON.stringify(process.env.HOME ?? '')} ]; then
  echo "shim broke under scratch HOME" >&2
  exit 1
fi
exec ${JSON.stringify(realNode)} "$@"
`,
    )
    chmodSync(shim, 0o755)
    const savedPath = process.env.PATH
    const savedNodeOptions = process.env.NODE_OPTIONS
    process.env.PATH = `${shimDir}${delimiter}${savedPath ?? ''}`
    process.env.NODE_OPTIONS = `--require ${preload}`
    try {
      const dir = writeCase({
        description: 'd',
        command: ['node', '-e', 'console.log("ok")'],
        exitCode: 0,
        stdout: ['ok'],
      })
      const result = await runCase(loadCase(dir, 'c'))
      expect(result.problems).toEqual([])
      expect(result.exitCode).toBe(0)
    } finally {
      restoreEnv('PATH', savedPath)
      restoreEnv('NODE_OPTIONS', savedNodeOptions)
    }
  })
})

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name]
    return
  }
  process.env[name] = value
}
