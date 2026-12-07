import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { basename, dirname, extname, join } from 'node:path'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { GateError } from './gate.ts'
import { isRecord, readRecord } from './files.ts'

const PACKAGE_NAME = '@shaulavo/standards'
const MODULE_FILE = realpathSync(fileURLToPath(import.meta.url))

/** The installed standards package that is running, found from this module's real location. */
export const PACKAGE_ROOT = findPackageRoot(dirname(MODULE_FILE))
const manifest = readRecord(join(PACKAGE_ROOT, 'package.json'))

export const PACKAGE_VERSION = stringField(manifest, 'version')

/** A shared preset shipped in `config/`, as an absolute path. */
export function presetPath(...parts: string[]): string {
  return join(PACKAGE_ROOT, 'config', ...parts)
}

/** A module built next to the CLI, such as the Knip evidence reporter, in source or built form. */
export function siblingModule(name: string): string {
  return join(dirname(MODULE_FILE), `${name}${extname(MODULE_FILE)}`)
}

export interface InstalledPackage {
  readonly name: string
  readonly version: string
  readonly dir: string
  readonly manifest: Record<string, unknown>
}

/** Resolves one of this package's own pinned dependencies and checks it is the pinned version. */
export function ownDependency(name: string): InstalledPackage {
  const pin = pinnedVersion(name)
  const found = findInstalled(name, PACKAGE_ROOT)
  if (!found) {
    throw new GateError(
      `${name} is not installed with ${PACKAGE_NAME} (searched node_modules above ${PACKAGE_ROOT}). Reinstall dependencies.`,
    )
  }
  if (found.version !== pin) {
    throw new GateError(
      `resolved ${name} ${found.version} at ${found.dir}, but ${PACKAGE_NAME} pins ${pin}.`,
    )
  }
  return found
}

function pinnedVersion(name: string): string {
  const dependencies = manifest.dependencies
  const pin = isRecord(dependencies) ? dependencies[name] : undefined
  if (typeof pin !== 'string') throw new GateError(`${PACKAGE_NAME} does not pin ${name}.`)
  return pin
}

/** Every pinned dependency and its exact version, in manifest order. */
export function pinnedDependencies(): Record<string, unknown> {
  const dependencies = manifest.dependencies
  return isRecord(dependencies) ? dependencies : {}
}

/** Node's lookup: `node_modules/<name>` in `from` and each ancestor not itself named `node_modules`. */
export function findInstalled(name: string, from: string): InstalledPackage | undefined {
  for (const dir of ancestors(from)) {
    if (basename(dir) === 'node_modules') continue
    const candidate = join(dir, 'node_modules', name)
    if (!existsSync(join(candidate, 'package.json'))) continue
    const pkg = readRecord(join(candidate, 'package.json'))
    return {
      name,
      version: stringField(pkg, 'version'),
      dir: realpathSync(candidate),
      manifest: pkg,
    }
  }
  return undefined
}

/** The absolute path of a package's executable. */
export function binPath(pkg: InstalledPackage, command: string): string {
  const relative = binEntry(pkg.manifest.bin, command)
  if (typeof relative !== 'string')
    throw new GateError(`${pkg.name} ${pkg.version} has no "${command}" executable.`)
  const path = join(pkg.dir, relative)
  if (!existsSync(path))
    throw new GateError(`${pkg.name} ${pkg.version} is missing its executable ${path}.`)
  return path
}

function binEntry(bin: unknown, command: string): unknown {
  if (typeof bin === 'string') return bin
  return isRecord(bin) ? bin[command] : undefined
}

export interface ToolRun {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** Runs a JavaScript executable with the runtime that runs this CLI, so a consumer's PATH can't swap it. */
export function runTool(
  tool: string,
  bin: string,
  args: readonly string[],
  cwd: string,
): Promise<ToolRun> {
  return runProcess(tool, process.execPath, [bin].concat(args), cwd)
}

export interface RunProcessOptions {
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
}

/** Runs a program and collects its output, optionally enforcing timeout and per-stream byte caps. */
export async function runProcess(
  tool: string,
  command: string,
  args: readonly string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
  options?: RunProcessOptions,
): Promise<ToolRun> {
  const child = spawn(command, args, {
    cwd,
    env: env ?? process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (options === undefined) {
    // Both pipes drain while the tool runs, so a large report can't block it. `once` rejects on a spawn error.
    const closed = once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>
    const [[code, signal], stdout, stderr] = await Promise.all([
      closed,
      text(child.stdout),
      text(child.stderr),
    ]).catch((error: unknown) => {
      throw new GateError(`cannot run ${tool}: ${error instanceof Error ? error.message : error}.`)
    })
    if (code === null) throw new GateError(`${tool} was killed by ${signal ?? 'a signal'}.`)
    return { exitCode: code, stdout, stderr }
  }
  return runBoundedProcess(tool, child, options)
}

function runBoundedProcess(
  tool: string,
  child: ReturnType<typeof spawn>,
  options: RunProcessOptions,
): Promise<ToolRun> {
  return new Promise((resolveRun, rejectRun) => {
    let settled = false
    let timedOut = false
    let overflowed = false
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0

    const finishError = (message: string) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      rejectRun(new GateError(message))
    }

    const terminateChild = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // Already exited.
      }
      child.stdout?.destroy()
      child.stderr?.destroy()
    }

    const timer =
      options.timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true
            terminateChild()
            finishError(`${tool} timed out after ${options.timeoutMs}ms.`)
          }, options.timeoutMs)
        : undefined
    timer?.unref()

    const maxBytes = options.maxOutputBytes
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength
      if (maxBytes !== undefined && stdoutBytes > maxBytes) {
        overflowed = true
        terminateChild()
        finishError(`${tool} output exceeded ${maxBytes} bytes.`)
        return
      }
      stdoutChunks.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.byteLength
      if (maxBytes !== undefined && stderrBytes > maxBytes) {
        overflowed = true
        terminateChild()
        finishError(`${tool} output exceeded ${maxBytes} bytes.`)
        return
      }
      stderrChunks.push(chunk)
    })
    child.once('error', (error: Error) => {
      finishError(`cannot run ${tool}: ${error.message}.`)
    })
    child.once('close', (code, signal) => {
      if (settled || timedOut || overflowed) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (code === null) {
        rejectRun(new GateError(`${tool} was killed by ${signal ?? 'a signal'}.`))
        return
      }
      resolveRun({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    })
  })
}

function ancestors(from: string): string[] {
  const dirs = [from]
  for (let dir = from; dirname(dir) !== dir; dir = dirname(dir)) dirs.push(dirname(dir))
  return dirs
}

function findPackageRoot(from: string): string {
  const root = ancestors(from).find((dir) => {
    const path = join(dir, 'package.json')
    return existsSync(path) && JSON.parse(readFileSync(path, 'utf8')).name === PACKAGE_NAME
  })
  if (!root) throw new GateError(`cannot find the ${PACKAGE_NAME} package.json above ${from}.`)
  return root
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string')
    throw new GateError(`package.json field "${key}" must be a string.`)
  return value
}
