import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { envSetting } from './env.ts'
import { GateError } from './gate.ts'
import { NATIVE_TOOLS, type NativeTool } from './gates/tools.ts'

/** Finds the pinned native tool archive matching `name` and the current `<platform>-<arch>`. */
export function platformTool(name: string): NativeTool {
  const platform = `${process.platform}-${process.arch}`
  const tool = NATIVE_TOOLS.find((entry) => entry.name === name && entry.platform === platform)
  if (tool) return tool
  throw new GateError(`no pinned ${name} archive for ${platform}.`)
}

/** Returns the cached archive path, downloading it first if needed and verifying sha256 either way. */
export async function verifiedArchive(tool: NativeTool): Promise<string> {
  const cache = join(envSetting('XDG_CACHE_HOME') ?? join(homedir(), '.cache'), 'standards')
  const path = join(cache, basename(tool.url))
  if (existsSync(path)) {
    if (sha256(readFileSync(path)) === tool.sha256) return path
    throw new GateError(
      `the cached archive ${path} does not match the pinned sha256 ${tool.sha256}. Delete it and run again.`,
    )
  }
  const bytes = await download(tool.url)
  const digest = sha256(bytes)
  if (digest !== tool.sha256) {
    throw new GateError(
      `${tool.url} has sha256 ${digest}, but ${tool.name} ${tool.version} is pinned to ${tool.sha256}.`,
    )
  }
  mkdirSync(cache, { recursive: true })
  // Written under another name first, so an interrupted run never leaves a partial archive behind.
  const partial = `${path}.${process.pid}.partial`
  writeFileSync(partial, bytes)
  renameSync(partial, path)
  return path
}

/** Extracts `tool.bin` from a verified `.tar.gz` archive into `dir` and returns its path. */
export function extractBinary(archive: string, tool: NativeTool, dir: string): string {
  const result = spawnSync('tar', ['-xzf', archive, '-C', dir, tool.bin], { encoding: 'utf8' })
  const bin = join(dir, tool.bin)
  if (result.status === 0 && existsSync(bin)) return bin
  throw new GateError(
    `cannot extract ${tool.bin} from ${archive}: ${result.stderr || result.error?.message}`,
  )
}

async function download(url: string): Promise<Uint8Array> {
  const response = await fetch(url).catch((error: unknown) => {
    throw new GateError(
      `cannot download ${url}: ${error instanceof Error ? error.message : error}.`,
    )
  })
  if (!response.ok) throw new GateError(`cannot download ${url}: HTTP ${response.status}.`)
  return new Uint8Array(await response.arrayBuffer())
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}
