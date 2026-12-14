import { expect } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export const ci = {
  workflow: '.github/workflows/ci.yml',
  requiredJob: 'check / check',
  fullRunStep: 'Full checks',
}
export const pkg = { name: 'sample', path: 'package.json', versionSync: ['version.txt'] }
export const policy = {
  packages: [pkg],
  versioning: 'patch',
  ci,
  tags: { format: 'v', extraPrefixes: ['go/v'] },
}
const scratch: string[] = []
export function cleanup() {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
}

export function repo(files: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), 'standards-release-'))
  scratch.push(root)
  const path = (name: string) => join(root, name)
  const read = (name: string) => readFileSync(path(name), 'utf8')
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
  function write(name: string, data: unknown) {
    mkdirSync(dirname(path(name)), { recursive: true })
    writeFileSync(
      path(name),
      typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n',
    )
  }
  function commit() {
    git('add', '-A')
    git('commit', '--quiet', '--no-gpg-sign', '-m', 'fixture')
    return git('rev-parse', 'HEAD')
  }
  function pack() {
    mkdirSync(path('pack'))
    execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', 'pack'], {
      cwd: root,
      stdio: 'pipe',
    })
  }
  function run(exit: number, ...args: string[]) {
    const cmd = ['node', join(import.meta.dir, '../dist/cli.js'), 'release']
    const result = Bun.spawnSync(cmd.concat(args, '--json'), { cwd: root })
    const output = result.stdout.toString()
    expect({ exit: result.exitCode, output, stderr: result.stderr.toString() }).toMatchObject({
      exit,
    })
    return JSON.parse(output)
  }
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'example@example.org')
  git('config', 'user.name', 'Fixture')
  for (const [name, data] of Object.entries(files)) write(name, data)
  const base = commit()
  return { root, path, read, git, write, commit, pack, run, base }
}
