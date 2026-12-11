import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { GateError, verdict } from '../gate.ts'
import { isRecord } from '../files.ts'
import { ownDependency } from '../package.ts'

interface Message {
  readonly code: string
  readonly type: string
}

interface Publint {
  unpack(tarball: ArrayBuffer): Promise<{ rootDir: string; files: unknown[] }>
  publint(options: Record<string, unknown>): Promise<{ messages: unknown; pkg: unknown }>
  formatMessage(message: Message, pkg: unknown, options: Record<string, unknown>): unknown
}

// Errors and warnings fail; suggestions print without failing.
const FAILING = new Set(['error', 'warning'])

/**
 * `standards publint <tarball>`: lints the metadata of a packed package with this package's own publint.
 * It reads the tarball the build already produced, so checking it never packs or builds again.
 */
export async function publint(cwd: string, args: readonly string[]): Promise<number> {
  const tarball = tarballArg(cwd, args)
  const tool = ownDependency('publint')
  const api = await load(tool.dir)
  const unpacked = await run('unpack the tarball', () =>
    api.unpack(new Uint8Array(readFileSync(tarball)).buffer),
  )
  const result = await run('lint the tarball', () =>
    api.publint({ pack: { files: unpacked.files }, pkgDir: unpacked.rootDir, level: 'suggestion' }),
  )
  if (!Array.isArray(result.messages) || !result.messages.every(isMessage)) {
    throw new GateError('publint returned messages without a code and type.')
  }
  const lines = result.messages.map((message) => {
    const text = api.formatMessage(message, result.pkg, { color: false })
    return `${message.type}: ${typeof text === 'string' ? text : message.code}`
  })
  return verdict('publint', {
    tool: `publint ${tool.version}`,
    inputs: unpacked.files.length,
    unit: 'files',
    findings: result.messages.filter((message) => FAILING.has(message.type)).length,
    report: lines.join('\n'),
  })
}

function tarballArg(cwd: string, args: readonly string[]): string {
  const [path, extra] = args
  if (path === undefined || extra !== undefined || path.startsWith('-') || !path.endsWith('.tgz')) {
    throw new GateError(
      'standards publint takes one argument: the .tgz the build packed. It never packs one itself.',
    )
  }
  const tarball = resolve(cwd, path)
  if (!existsSync(tarball)) throw new GateError(`${tarball} does not exist.`)
  return tarball
}

/** Loads publint's API and its own unpacker from this package's pinned install. */
async function load(dir: string): Promise<Publint> {
  const require = createRequire(join(dir, 'package.json'))
  const imported = await Promise.all(
    ['publint', 'publint/utils', '@publint/pack'].map(
      (name) => import(pathToFileURL(require.resolve(name)).href) as Promise<unknown>,
    ),
  )
  const [main, utils, pack] = imported.map((module) => (isRecord(module) ? module : {}))
  const api = { publint: main?.publint, formatMessage: utils?.formatMessage, unpack: pack?.unpack }
  if (Object.values(api).every((value) => typeof value === 'function')) return api as Publint
  throw new GateError(`publint at ${dir} does not export publint, formatMessage and unpack.`)
}

async function run<T>(step: string, action: () => Promise<T>): Promise<T> {
  try {
    return await action()
  } catch (error) {
    throw new GateError(
      `publint could not ${step}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function isMessage(value: unknown): value is Message {
  return isRecord(value) && typeof value.code === 'string' && typeof value.type === 'string'
}
