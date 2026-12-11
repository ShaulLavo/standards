/**
 * Consumer-agnostic artifact size measurement and merge-base delta table renderer.
 * Unified from waffle-computer/kernel (`packages/waffle/tooling/artifact-sizes.ts`).
 */
import { createReadStream, lstatSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { Writable, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import { GateError } from './gate.ts'
import { escapeTableCell, type ArtifactScope, type ArtifactSize } from './report.ts'

const GZIP_SUFFIX = ' (gzip)'

export interface MeasureOptions {
  readonly gzip: boolean
}

export interface MeasuredSizeResult {
  readonly sizes: Map<string, number>
  readonly artifacts: readonly ArtifactSize[]
}

/**
 * Measures raw (via `lstat`) and optional streaming-gzip byte sizes of explicit `path` or
 * `label=path` specs, preserving exact artifact identity before encoding the flat JSON map.
 */
export async function measureArtifacts(
  cwd: string,
  specs: readonly string[],
  options: MeasureOptions,
): Promise<MeasuredSizeResult> {
  if (specs.length === 0) {
    throw new GateError('size measure requires at least one <path> or <label=path> argument.')
  }
  const sizes = new Map<string, number>()
  const artifacts: ArtifactSize[] = []
  for (const spec of specs) {
    const { label, filePath } = parseArtifactSpec(cwd, spec)
    const rawBytes = statRegularArtifact(filePath, label)
    if (rawBytes === 0) {
      throw new GateError(`artifact "${label}" (${filePath}) is empty (0 bytes).`)
    }
    setUniqueSize(sizes, label, rawBytes)
    if (options.gzip && !/\.(?:gz|tgz)$/i.test(filePath)) {
      const gzipBytes = await measureGzipStream(createReadStream(filePath), label, filePath)
      setUniqueSize(sizes, `${label}${GZIP_SUFFIX}`, gzipBytes)
      artifacts.push({ name: label, scope: 'measure', bytes: rawBytes, gzipBytes })
      continue
    }
    artifacts.push({ name: label, scope: 'measure', bytes: rawBytes })
  }
  return { sizes, artifacts }
}

/** Strictly parses a JSON artifact-size map (`Record<string, positive safe integer>`). */
export function readSizeFile(filePath: string): Map<string, number> {
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    throw new GateError(
      `cannot read artifact sizes from ${filePath}: ${error instanceof Error ? error.message : String(error)}.`,
    )
  }
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch (error) {
    throw new GateError(
      `invalid JSON in artifact sizes ${filePath}: ${error instanceof Error ? error.message : String(error)}.`,
    )
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new GateError(`invalid artifact sizes in ${filePath}: expected a JSON object.`)
  }
  const sizes = new Map<string, number>()
  for (const [name, value] of Object.entries(data as Record<string, unknown>)) {
    if (name.trim() === '') {
      throw new GateError(`invalid empty artifact name in ${filePath}.`)
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      throw new GateError(`invalid size for "${name}" in ${filePath}: expected a positive integer.`)
    }
    sizes.set(name, value)
  }
  if (sizes.size === 0) {
    throw new GateError(`missing measurements in ${filePath}.`)
  }
  return sizes
}

/**
 * Renders an artifact size Markdown table. A row only one side measured has no numeric delta:
 * head-only rows show "new" and base-only rows show "removed" so neither reads as growth from or to zero.
 */
export function renderSizeTable(
  head: ReadonlyMap<string, number>,
  base?: ReadonlyMap<string, number>,
  title = '### Artifact sizes',
): string {
  const lines = [title, '']
  if (!base) {
    lines.push('| Artifact | Bytes |', '| --- | ---: |')
    for (const [name, size] of head) {
      lines.push(`| ${escapeTableCell(name)} | ${size} |`)
    }
    return lines.join('\n')
  }
  lines.push(
    '| Artifact | Merge base (B) | PR head (B) | Delta (B) |',
    '| --- | ---: | ---: | ---: |',
  )
  const labels = new Set(Array.from(base.keys()).concat(Array.from(head.keys())))
  for (const label of labels) {
    const before = base.get(label)
    const after = head.get(label)
    lines.push(
      `| ${escapeTableCell(label)} | ${before ?? '—'} | ${after ?? '—'} | ${formatDelta(before, after)} |`,
    )
  }
  return lines.join('\n')
}

/** Formats a concise one-line summary for `STANDARDS_REPORT_DIR` gate tables. */
export function summarizeSizes(
  head: ReadonlyMap<string, number>,
  base?: ReadonlyMap<string, number>,
): string {
  const count = head.size
  const totalHead = sumValues(head)
  const unit = count === 1 ? 'artifact' : 'artifacts'
  if (!base) {
    return `${count} ${unit} measured (${formatBytes(totalHead)} total)`
  }
  const sharedDelta = computeSharedDelta(head, base)
  const added = Array.from(head.keys()).filter((key) => !base.has(key)).length
  const removed = Array.from(base.keys()).filter((key) => !head.has(key)).length
  const parts = [`${count} ${unit} (${formatBytes(totalHead)})`]
  if (sharedDelta.count > 0) {
    parts.push(`${formatSignedBytes(sharedDelta.delta)} vs base`)
  }
  if (added > 0) parts.push(`${added} new`)
  if (removed > 0) parts.push(`${removed} removed`)
  return parts.join(', ')
}

/**
 * Extracts structured artifact size metrics from an imported flat `head` or `base` JSON map.
 *
 * Flat JSON maps store only `label -> bytes` and cannot distinguish a literal label ending in
 * ` (gzip)` from a generated companion when its base key also exists. By explicit suffix
 * convention, keys are grouped along chains of existing ` (gzip)`-stripped ancestors: odd chain
 * depth marks a gzip companion of its immediate base key, and even depth marks a primary artifact
 * paired with `${name} (gzip)` when present (independent of map key order).
 */
export function extractArtifactSizes(
  sizes: ReadonlyMap<string, number>,
  scope: Exclude<ArtifactScope, 'measure'>,
): ArtifactSize[] {
  const artifacts: ArtifactSize[] = []
  for (const [name, bytes] of sizes) {
    if (gzipChainDepth(name, sizes) % 2 === 1) continue
    const gzipBytes = sizes.get(`${name}${GZIP_SUFFIX}`)
    artifacts.push(
      gzipBytes !== undefined ? { name, scope, bytes, gzipBytes } : { name, scope, bytes },
    )
  }
  return artifacts
}

function gzipChainDepth(name: string, sizes: ReadonlyMap<string, number>): number {
  let depth = 0
  let current = name
  while (current.endsWith(GZIP_SUFFIX)) {
    const parent = current.slice(0, -GZIP_SUFFIX.length)
    if (parent === '' || !sizes.has(parent)) break
    depth += 1
    current = parent
  }
  return depth
}

function parseArtifactSpec(
  cwd: string,
  spec: string,
): { readonly label: string; readonly filePath: string } {
  const eq = spec.indexOf('=')
  if (eq === -1) {
    const filePath = resolve(cwd, spec)
    const rel = relative(cwd, filePath).replaceAll('\\', '/')
    const label = rel === '' || rel.startsWith('..') ? spec : rel
    return { label, filePath }
  }
  const label = spec.slice(0, eq).trim()
  const rawPath = spec.slice(eq + 1).trim()
  if (label === '' || rawPath === '') {
    throw new GateError(`invalid artifact spec "${spec}": expected <path> or <label=path>.`)
  }
  return { label, filePath: resolve(cwd, rawPath) }
}

function statRegularArtifact(filePath: string, label: string): number {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(filePath)
  } catch (error) {
    throw new GateError(
      `artifact "${label}" not found at ${filePath}: ${error instanceof Error ? error.message : String(error)}.`,
    )
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new GateError(`artifact "${label}" (${filePath}) must be a regular file.`)
  }
  if (!Number.isSafeInteger(stat.size) || stat.size < 0) {
    throw new GateError(`artifact "${label}" (${filePath}) has an unsupported size (${stat.size}).`)
  }
  return stat.size
}

/** Measures gzipped byte length of a readable stream via `pipeline`, failing closed on any stream or close error. */
export async function measureGzipStream(
  input: Readable,
  label: string,
  source: string,
): Promise<number> {
  let total = 0
  const counter = new Writable({
    write(chunk, _encoding, callback) {
      total += Buffer.byteLength(chunk)
      callback()
    },
  })
  try {
    await pipeline(input, createGzip({ level: 9 }), counter)
  } catch (error) {
    throw new GateError(
      `cannot measure gzip size of "${label}" (${source}): ${error instanceof Error ? error.message : String(error)}.`,
    )
  }
  return total
}

function setUniqueSize(sizes: Map<string, number>, label: string, bytes: number): void {
  if (sizes.has(label)) {
    throw new GateError(`duplicate artifact label "${label}".`)
  }
  sizes.set(label, bytes)
}

function formatDelta(before: number | undefined, after: number | undefined): string {
  if (before === undefined) return 'new'
  if (after === undefined) return 'removed'
  const change = after - before
  return `${change > 0 ? '+' : ''}${change}`
}

function sumValues(map: ReadonlyMap<string, number>): number {
  let total = 0
  for (const value of map.values()) total += value
  return total
}

function computeSharedDelta(
  head: ReadonlyMap<string, number>,
  base: ReadonlyMap<string, number>,
): { readonly count: number; readonly delta: number } {
  let count = 0
  let delta = 0
  for (const [label, after] of head) {
    const before = base.get(label)
    if (before === undefined) continue
    count += 1
    delta += after - before
  }
  return { count, delta }
}

function formatBytes(bytes: number): string {
  const abs = Math.abs(bytes)
  if (abs < 1024) return `${bytes} B`
  if (abs < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatSignedBytes(delta: number): string {
  if (delta === 0) return '0 B'
  const prefix = delta > 0 ? '+' : '-'
  return `${prefix}${formatBytes(Math.abs(delta))}`
}
