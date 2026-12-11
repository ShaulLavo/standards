import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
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
  env?: NodeJS.ProcessEnv,
  options?: RunProcessOptions,
): Promise<ToolRun> {
  return runProcess(tool, process.execPath, [bin].concat(args), cwd, env, options)
}

export interface RunProcessOptions {
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
  readonly killGraceMs?: number
  /** Keeps only the stderr lines it accepts, filtered while the tool runs so a verbose log is never buffered. */
  readonly keepStderrLine?: (line: string) => boolean
}

const DEFAULT_KILL_GRACE_MS = 250

/** Runs a program and collects its output, optionally enforcing timeout and per-stream byte caps. */
export async function runProcess(
  tool: string,
  command: string,
  args: readonly string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
  options?: RunProcessOptions,
): Promise<ToolRun> {
  const bounded = options?.timeoutMs !== undefined || options?.maxOutputBytes !== undefined
  if (bounded && options?.keepStderrLine !== undefined)
    throw new GateError(
      `cannot run ${tool}: a stderr line filter does not combine with output limits.`,
    )
  const child = spawn(command, args, {
    cwd,
    env: env ?? process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (!bounded) {
    // Both pipes drain while the tool runs, so a large report can't block it. `once` rejects on a spawn error.
    const closed = once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>
    const [[code, signal], stdout, stderr] = await Promise.all([
      closed,
      text(child.stdout),
      filteredText(child.stderr, options?.keepStderrLine),
    ]).catch((error: unknown) => {
      throw new GateError(`cannot run ${tool}: ${error instanceof Error ? error.message : error}.`)
    })
    if (code === null) throw new GateError(`${tool} was killed by ${signal ?? 'a signal'}.`)
    return { exitCode: code, stdout, stderr }
  }
  return runBoundedProcess(tool, child, options ?? {})
}

async function filteredText(
  stream: Readable,
  keep: ((line: string) => boolean) | undefined,
): Promise<string> {
  if (keep === undefined) return text(stream)
  const kept: string[] = []
  for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
    if (keep(line)) kept.push(line)
  }
  return kept.join('\n')
}

function runBoundedProcess(
  tool: string,
  child: ReturnType<typeof spawn>,
  options: RunProcessOptions,
): Promise<ToolRun> {
  return new Promise((resolveRun, rejectRun) => {
    let settled = false
    let abortReason: string | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS

    const clearTimers = () => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      killTimer = undefined
    }

    const rejectOnce = (message: string) => {
      if (settled) return
      settled = true
      clearTimers()
      rejectRun(new GateError(message))
    }

    const abortChild = (message: string) => {
      if (settled || abortReason !== undefined) return
      abortReason = message
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      child.stdout?.destroy()
      child.stderr?.destroy()
      if (child.exitCode !== null || child.signalCode !== null) {
        rejectOnce(message)
        return
      }
      signalChild(child, 'SIGTERM')
      killTimer = setTimeout(() => {
        signalChild(child, 'SIGKILL')
      }, killGraceMs)
    }

    const timeoutTimer =
      options.timeoutMs !== undefined
        ? setTimeout(() => {
            abortChild(`${tool} timed out after ${options.timeoutMs}ms.`)
          }, options.timeoutMs)
        : undefined
    timeoutTimer?.unref()

    const maxBytes = options.maxOutputBytes
    child.stdout?.on('data', (chunk: Buffer) => {
      if (abortReason !== undefined) return
      stdoutBytes += chunk.byteLength
      if (maxBytes !== undefined && stdoutBytes > maxBytes) {
        abortChild(`${tool} output exceeded ${maxBytes} bytes.`)
        return
      }
      stdoutChunks.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (abortReason !== undefined) return
      stderrBytes += chunk.byteLength
      if (maxBytes !== undefined && stderrBytes > maxBytes) {
        abortChild(`${tool} output exceeded ${maxBytes} bytes.`)
        return
      }
      stderrChunks.push(chunk)
    })
    child.on('error', (error: Error) => {
      if (abortReason !== undefined && child.pid !== undefined) return
      rejectOnce(`cannot run ${tool}: ${error.message}.`)
    })
    child.once('exit', () => {
      if (abortReason !== undefined) rejectOnce(abortReason)
    })
    child.once('close', (code, signal) => {
      if (abortReason !== undefined) {
        rejectOnce(abortReason)
        return
      }
      if (settled) return
      settled = true
      clearTimers()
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

function signalChild(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  try {
    child.kill(signal)
  } catch {
    // Already exited.
  }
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
