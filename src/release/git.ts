import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { GateError } from '../gate.ts'

const SHA = /^[a-f0-9]{40}$/
const MODE = { regular: '100644', executable: '100755', missing: '000000' } as const
const EXECUTE = 0o100
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const MAX_BUFFER = 1024 * 1024 * 1024
export const HEAD = 'HEAD'

export function git(cwd: string, ...args: string[]) {
  return UTF8.decode(
    execFileSync('git', ['--no-replace-objects'].concat(args), {
      cwd,
      maxBuffer: MAX_BUFFER,
      stdio: 'pipe',
    }),
  )
}

export function commit(cwd: string, sha: string) {
  if (!SHA.test(sha) || git(cwd, 'cat-file', '-t', sha).trim() !== 'commit')
    throw new GateError(`Expected a full commit SHA, got "${sha}".`)
  return sha
}

export function parents(cwd: string, head: string) {
  return git(cwd, 'rev-list', '--parents', '-1', head).trim().split(' ').slice(1)
}

function records(raw: string) {
  const fields = raw.split('\0')
  if (fields.pop() !== '') throw new GateError('Incomplete Git listing.')
  return fields
}

function file(mode: string, path: string) {
  if (mode !== MODE.regular && mode !== MODE.executable)
    throw new GateError(`Expected a regular file at ${path}.`)
}

interface Entry {
  mode: string
  oid?: string
}
export interface Tree {
  files: Map<string, Entry>
  read: (path: string) => string
}

function tree(root: string, files: Map<string, Entry>): Tree {
  const cache = new Map<string, string>()
  function read(path: string) {
    const entry = files.get(path)
    if (!entry) throw new GateError(`Missing ${path}.`)
    file(entry.mode, path)
    const cached = cache.get(path)
    if (cached !== undefined) return cached
    const data = entry.oid
      ? git(root, 'cat-file', 'blob', entry.oid)
      : UTF8.decode(readFileSync(join(root, path)))
    cache.set(path, data)
    return data
  }
  return { files, read }
}

export function snapshot(root: string, sha: string): Tree {
  const files = new Map<string, Entry>()
  for (const row of records(git(root, 'ls-tree', '-rz', sha))) {
    const tab = row.indexOf('\t')
    const [mode, , oid] = row.slice(0, tab).split(' ')
    if (tab < 0 || !mode || !oid || !SHA.test(oid))
      throw new GateError('Malformed git ls-tree output.')
    files.set(row.slice(tab + 1), { mode, oid })
  }
  return tree(root, files)
}

function localEntry(root: string, path: string): Entry {
  const stat = lstatSync(join(root, path))
  if (!stat.isFile()) throw new GateError(`Expected a regular file at ${path}.`)
  return { mode: stat.mode & EXECUTE ? MODE.executable : MODE.regular }
}

export function diff(root: string, base: Tree, from: string, to?: string) {
  const flags = [
    '--raw',
    '--no-abbrev',
    '-z',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--ignore-submodules=none',
  ]
  const command = to ? ['diff-tree', '-r', '--no-commit-id'] : ['-c', 'core.filemode=true', 'diff']
  const raw = git(root, ...command.concat(flags, from, to ?? [], '--'))
  const fields = records(raw)
  const changed = new Set<string>()
  const files = new Map(base.files)
  for (let i = 0; i < fields.length; i += 2) {
    const path = fields[i + 1]
    const match = /^:(\d{6}) (\d{6}) [a-f0-9]{40} ([a-f0-9]{40}) [AMDT]$/.exec(fields[i] ?? '')
    if (!path || !match?.[2]) throw new GateError(`Unexpected Git change at ${path}.`)
    changed.add(path)
    if (match[2] === MODE.missing) files.delete(path)
    else files.set(path, to ? { mode: match[2], oid: match[3] } : localEntry(root, path))
  }
  if (!to) {
    for (const path of records(git(root, 'ls-files', '-z', '--others', '--exclude-standard'))) {
      changed.add(path)
      files.set(path, localEntry(root, path))
    }
  }
  return { head: tree(root, files), changed }
}

export function checkModes(base: Tree, head: Tree, path: string) {
  const prev = base.files.get(path)?.mode
  const next = head.files.get(path)?.mode
  if (prev) file(prev, path)
  if (!next) return
  file(next, path)
  if (next !== (prev ?? MODE.regular)) throw new GateError(`Unexpected file mode at ${path}.`)
}
