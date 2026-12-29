/**
 * Consumer-agnostic area, language, and module breakdowns for cccc reports.
 * Ported from waffle-computer/kernel (`scripts/codequality-breakdown.ts`, commit `bae48ee`).
 */
import {
  MAX_NON_PRODUCTION_HOTSPOTS,
  MAX_PRODUCTION_HOTSPOTS,
  normalizeHotspotPath,
  type SourceArea,
} from '../report-metrics.ts'
import type { ComplexityHotspot } from '../report.ts'
import { flattenFunctions, type FunctionEntry, type FunctionReport, type Report } from './report.ts'

type SourceLanguage = 'TypeScript' | 'JavaScript' | 'Rust' | 'Go' | 'Other'

export interface PathClassification {
  readonly area: SourceArea
  readonly language: SourceLanguage
  readonly module: string
}

export interface BreakdownGroup {
  readonly label: string
  readonly fileCount: number
  readonly functionCount: number
  readonly cognitive: { readonly max: number; readonly median: number; readonly p95: number }
  readonly cyclomatic: { readonly max: number; readonly median: number; readonly p95: number }
}

export interface Breakdowns {
  readonly areas: BreakdownGroup[]
  readonly languages: BreakdownGroup[]
  readonly modules: BreakdownGroup[]
}

const TEST_DIRECTORIES = new Set(['test', 'tests', '__tests__', 'fixtures', 'conformance'])

function sourceArea(path: string, parts: readonly string[]): SourceArea {
  const filename = parts.at(-1) ?? ''
  const directories = parts.slice(0, -1)
  if (
    directories.some((part) => TEST_DIRECTORIES.has(part)) ||
    /(?:^|[._-])(?:tests?|spec)(?:[._-]|$)/.test(filename)
  ) {
    return 'tests'
  }
  // Site src/scripts contains application code; only root/package/site scripts are tools.
  if (
    directories.includes('tooling') ||
    /^(?:scripts|tools)\//.test(path) ||
    /^(?:packages\/[^/]+|site)\/(?:scripts|tools)\//.test(path) ||
    /^(?:build|prepare)\.(?:[cm]?[jt]sx?|rs)$/.test(filename) ||
    /\.config\.[cm]?[jt]sx?$/.test(filename)
  ) {
    return 'tooling'
  }
  return 'production'
}

function sourceLanguage(path: string): SourceLanguage {
  if (/\.(?:ts|tsx|mts|cts)$/i.test(path)) return 'TypeScript'
  if (/\.(?:js|jsx|mjs|cjs)$/i.test(path)) return 'JavaScript'
  if (/\.rs$/i.test(path)) return 'Rust'
  if (/\.go$/i.test(path)) return 'Go'
  return 'Other'
}

function sourceModule(parts: readonly string[]): string {
  const first = parts[0]?.trim() ?? ''
  if (parts.length <= 1 || first === '') return '(root)'
  if (first === 'packages' && parts.length >= 3) {
    const second = parts[1]?.trim() ?? ''
    return second !== '' ? `packages/${second}` : 'packages'
  }
  return first
}

/** File-path conventions only: embedded Rust test modules stay with their source file. */
export function classifyPath(path: string): PathClassification {
  const normalized = path.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')
  const parts = normalized.split('/')
  return {
    area: sourceArea(normalized, parts),
    language: sourceLanguage(normalized),
    module: sourceModule(parts),
  }
}

interface GroupSamples {
  readonly label: string
  fileCount: number
  readonly cognitive: number[]
  readonly cyclomatic: number[]
}

function groupFor(groups: Map<string, GroupSamples>, label: string): GroupSamples {
  let group = groups.get(label)
  if (!group) {
    group = { label, fileCount: 0, cognitive: [], cyclomatic: [] }
    groups.set(label, group)
  }
  return group
}

function addFunctions(groups: readonly GroupSamples[], functions: readonly FunctionReport[]): void {
  for (const entry of functions) {
    for (const group of groups) {
      group.cognitive.push(entry.cognitive)
      group.cyclomatic.push(entry.cyclomatic)
    }
    addFunctions(groups, entry.children ?? [])
  }
}

function distribution(values: number[]): { max: number; median: number; p95: number } {
  values.sort((left, right) => left - right)
  return {
    max: values.at(-1) ?? 0,
    median: values[Math.ceil(0.5 * values.length) - 1] ?? 0,
    p95: values[Math.ceil(0.95 * values.length) - 1] ?? 0,
  }
}

function summarizeGroups(groups: Map<string, GroupSamples>): BreakdownGroup[] {
  const ordered = Array.from(groups.values())
  ordered.sort((left, right) => (left.label < right.label ? -1 : Number(left.label > right.label)))
  return ordered.map((group) => ({
    label: group.label,
    fileCount: group.fileCount,
    functionCount: group.cognitive.length,
    cognitive: distribution(group.cognitive),
    cyclomatic: distribution(group.cyclomatic),
  }))
}

/** Each input file and nested function contributes once to every breakdown dimension. */
export function summarizeBreakdowns(report: Pick<Report, 'files'>): Breakdowns {
  const areas = new Map<string, GroupSamples>()
  const languages = new Map<string, GroupSamples>()
  const modules = new Map<string, GroupSamples>()
  for (const file of report.files) {
    const classification = classifyPath(file.path)
    const groups = [
      groupFor(areas, classification.area),
      groupFor(languages, classification.language),
      groupFor(modules, classification.module),
    ]
    for (const group of groups) group.fileCount += 1
    addFunctions(groups, file.functions)
  }
  return {
    areas: summarizeGroups(areas),
    languages: summarizeGroups(languages),
    modules: summarizeGroups(modules),
  }
}

function formatHotspotName(entry: FunctionEntry): string {
  const parts = entry.ancestors
    .map((ancestor) => ancestor.name.trim())
    .concat(entry.name.trim())
    .filter((part) => part !== '')
  return parts.length > 0 ? parts.join(' / ') : '<anonymous>'
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function compareHotspots(left: ComplexityHotspot, right: ComplexityHotspot): number {
  return (
    right.cognitive - left.cognitive ||
    right.cyclomatic - left.cyclomatic ||
    compareStrings(left.path, right.path) ||
    left.line - right.line ||
    compareStrings(left.name, right.name) ||
    compareStrings(left.kind, right.kind)
  )
}

function toHotspot(entry: FunctionEntry, platform: NodeJS.Platform): ComplexityHotspot[] {
  const candidate = platform === 'win32' ? entry.path.replaceAll('\\', '/') : entry.path
  const path = normalizeHotspotPath(candidate)
  if (path === undefined) return []
  const classification = classifyPath(path)
  return [
    {
      path,
      name: formatHotspotName(entry),
      kind: entry.kind.trim() || 'function',
      line: entry.line,
      area: classification.area,
      module: classification.module,
      language: classification.language,
      cognitive: entry.cognitive,
      cyclomatic: entry.cyclomatic,
    },
  ]
}

/** Top 25 production hotspots followed by top 10 non-production hotspots, each sorted by severity. */
export function summarizeHotspots(
  report: Pick<Report, 'files'>,
  platform: NodeJS.Platform = process.platform,
): ComplexityHotspot[] {
  const all = flattenFunctions(report).flatMap((entry) => toHotspot(entry, platform))
  const production = all
    .filter((entry) => entry.area === 'production')
    .toSorted(compareHotspots)
    .slice(0, MAX_PRODUCTION_HOTSPOTS)
  const nonProduction = all
    .filter((entry) => entry.area !== 'production')
    .toSorted(compareHotspots)
    .slice(0, MAX_NON_PRODUCTION_HOTSPOTS)
  return production.concat(nonProduction)
}
