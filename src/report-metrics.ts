export type ComplexityScopeKind = 'overall' | 'area' | 'language' | 'module'
export type SourceArea = 'production' | 'tests' | 'tooling'

export interface ComplexitySnapshot {
  readonly scopeKind: ComplexityScopeKind
  readonly scopeName: string
  readonly files: number
  readonly functions: number
  readonly cognitiveMax: number
  readonly cognitiveMedian?: number
  readonly cognitiveP95: number
  readonly cyclomaticMax: number
  readonly cyclomaticMedian?: number
  readonly cyclomaticP95: number
}

export interface ComplexityHotspot {
  readonly path: string
  readonly name: string
  readonly kind: string
  readonly line: number
  readonly area: SourceArea
  readonly module: string
  readonly language: string
  readonly cognitive: number
  readonly cyclomatic: number
}

export type ArtifactScope = 'measure' | 'head' | 'base'
export type CacheStatus = 'hit' | 'miss' | 'partial'

export interface ArtifactSize {
  readonly name: string
  readonly scope: ArtifactScope
  readonly bytes: number
  readonly gzipBytes?: number
}

export interface SlowestTestFile {
  readonly path: string
  readonly durationMs: number
}

export interface TestMetrics {
  readonly passed?: number
  readonly failed?: number
  readonly skipped?: number
  readonly todo?: number
  readonly retried?: number
  readonly slowest?: readonly SlowestTestFile[]
}

export interface GateMetrics {
  readonly inputs?: number
  readonly unit?: string
  readonly findings?: number
  readonly baselineAllowed?: number
  readonly suppressions?: number
  readonly warnings?: number
  readonly tests?: TestMetrics
  readonly cache?: CacheStatus
  readonly complexity?: readonly ComplexitySnapshot[]
  readonly hotspots?: readonly ComplexityHotspot[]
  readonly artifacts?: readonly ArtifactSize[]
}

type MetricsValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string }

interface ValidateMetricsOptions {
  readonly rejectUnknownKeys?: boolean
}

export const MAX_PRODUCTION_HOTSPOTS = 25
export const MAX_NON_PRODUCTION_HOTSPOTS = 10
export const MAX_SLOWEST_TEST_FILES = 5
export const MAX_TEST_FILE_PATH_LEN = 256

const COMPLEXITY_SCOPE_KINDS = new Set<string>(['overall', 'area', 'language', 'module'])
const SOURCE_AREAS = new Set<string>(['production', 'tests', 'tooling'])
const ARTIFACT_SCOPES = new Set<string>(['measure', 'head', 'base'])
const CACHE_STATUSES = new Set<string>(['hit', 'miss', 'partial'])
const METRICS_KEYS = new Set([
  'inputs',
  'unit',
  'findings',
  'baselineAllowed',
  'suppressions',
  'warnings',
  'tests',
  'cache',
  'complexity',
  'hotspots',
  'artifacts',
])
const TEST_METRICS_KEYS = new Set(['passed', 'failed', 'skipped', 'todo', 'retried', 'slowest'])
const SLOWEST_TEST_KEYS = new Set(['path', 'durationMs'])
const COMPLEXITY_KEYS = new Set([
  'scopeKind',
  'scopeName',
  'files',
  'functions',
  'cognitiveMax',
  'cognitiveMedian',
  'cognitiveP95',
  'cyclomaticMax',
  'cyclomaticMedian',
  'cyclomaticP95',
])
const HOTSPOT_KEYS = new Set([
  'path',
  'name',
  'kind',
  'line',
  'area',
  'module',
  'language',
  'cognitive',
  'cyclomatic',
])
const ARTIFACT_KEYS = new Set(['name', 'scope', 'bytes', 'gzipBytes'])
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function isComplexityScopeKind(value: unknown): value is ComplexityScopeKind {
  return typeof value === 'string' && COMPLEXITY_SCOPE_KINDS.has(value)
}

function isSourceArea(value: unknown): value is SourceArea {
  return typeof value === 'string' && SOURCE_AREAS.has(value)
}

function isArtifactScope(value: unknown): value is ArtifactScope {
  return typeof value === 'string' && ARTIFACT_SCOPES.has(value)
}

export function isCacheStatus(value: unknown): value is CacheStatus {
  return typeof value === 'string' && CACHE_STATUSES.has(value)
}

function trimmedNonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Normalizes leading `./` prefixes while preserving significant filename whitespace, rejecting
 * backslashes, absolute or Windows drive-prefixed paths, control characters, directories, and
 * dot segments so every returned path is idempotent across re-validation.
 */
export function normalizeHotspotPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  if (/[\0\r\n\\]/.test(value)) return undefined
  if (value.startsWith('/')) return undefined
  const normalized = value.replace(/^(?:\.\/)+/, '')
  if (
    normalized === '' ||
    normalized.trim() === '' ||
    normalized.startsWith('/') ||
    normalized.endsWith('/') ||
    /^[A-Za-z]:/.test(normalized)
  ) {
    return undefined
  }
  const segments = normalized.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return undefined
  }
  return normalized
}

function findUnknownKey(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): string | undefined {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return key
  }
  return undefined
}

/** Reads `GITHUB_JOB` when set and non-blank. */
export function envProducerJob(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.GITHUB_JOB?.trim()
  return raw !== undefined && raw !== '' ? raw : undefined
}

/** Reads `GITHUB_RUN_ATTEMPT` when set to a positive safe integer. */
export function envProducerAttempt(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.GITHUB_RUN_ATTEMPT?.trim()
  if (raw === undefined || !POSITIVE_INT_PATTERN.test(raw)) return undefined
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

/** Validates an optional `producerJob` string. */
export function validateProducerJob(raw: unknown): MetricsValidationResult<string> {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, reason: 'producerJob must be a non-empty string when present' }
  }
  return { ok: true, value: raw.trim() }
}

/** Validates an optional `producerAttempt` positive integer. */
export function validateProducerAttempt(raw: unknown): MetricsValidationResult<number> {
  if (!isPositiveInt(raw)) {
    return { ok: false, reason: 'producerAttempt must be a positive integer when present' }
  }
  return { ok: true, value: raw }
}

function validateComplexitySnapshot(
  raw: unknown,
  index: number,
  rejectUnknownKeys: boolean,
): MetricsValidationResult<ComplexitySnapshot> {
  const label = `metrics.complexity[${index}]`
  if (!isObjectRecord(raw)) {
    return { ok: false, reason: `${label} must be an object` }
  }
  if (rejectUnknownKeys) {
    const unknownKey = findUnknownKey(raw, COMPLEXITY_KEYS)
    if (unknownKey !== undefined) {
      return { ok: false, reason: `${label} contains unknown key "${unknownKey}"` }
    }
  }
  if (!isComplexityScopeKind(raw.scopeKind)) {
    return {
      ok: false,
      reason: `${label}.scopeKind must be overall, area, language, or module`,
    }
  }
  if (typeof raw.scopeName !== 'string' || raw.scopeName.trim() === '') {
    return { ok: false, reason: `${label}.scopeName must be a non-empty string` }
  }
  const counts = validateComplexityCounts(raw, label)
  if (!counts.ok) return counts
  return {
    ok: true,
    value: {
      scopeKind: raw.scopeKind,
      scopeName: raw.scopeName.trim(),
      ...counts.value,
    },
  }
}

interface ComplexityCounts {
  readonly files: number
  readonly functions: number
  readonly cognitiveMax: number
  readonly cognitiveMedian?: number
  readonly cognitiveP95: number
  readonly cyclomaticMax: number
  readonly cyclomaticMedian?: number
  readonly cyclomaticP95: number
}

function validateComplexityCounts(
  raw: Record<string, unknown>,
  label: string,
): MetricsValidationResult<ComplexityCounts> {
  if (!isNonNegativeInt(raw.files)) {
    return { ok: false, reason: `${label}.files must be a non-negative integer` }
  }
  if (!isNonNegativeInt(raw.functions)) {
    return { ok: false, reason: `${label}.functions must be a non-negative integer` }
  }
  if (!isNonNegativeInt(raw.cognitiveMax)) {
    return { ok: false, reason: `${label}.cognitiveMax must be a non-negative integer` }
  }
  if (raw.cognitiveMedian !== undefined && !isNonNegativeInt(raw.cognitiveMedian)) {
    return {
      ok: false,
      reason: `${label}.cognitiveMedian must be a non-negative integer when present`,
    }
  }
  if (!isNonNegativeInt(raw.cognitiveP95)) {
    return { ok: false, reason: `${label}.cognitiveP95 must be a non-negative integer` }
  }
  if (!isNonNegativeInt(raw.cyclomaticMax)) {
    return { ok: false, reason: `${label}.cyclomaticMax must be a non-negative integer` }
  }
  if (raw.cyclomaticMedian !== undefined && !isNonNegativeInt(raw.cyclomaticMedian)) {
    return {
      ok: false,
      reason: `${label}.cyclomaticMedian must be a non-negative integer when present`,
    }
  }
  if (!isNonNegativeInt(raw.cyclomaticP95)) {
    return { ok: false, reason: `${label}.cyclomaticP95 must be a non-negative integer` }
  }
  return {
    ok: true,
    value: {
      files: raw.files,
      functions: raw.functions,
      cognitiveMax: raw.cognitiveMax,
      ...(raw.cognitiveMedian !== undefined ? { cognitiveMedian: raw.cognitiveMedian } : {}),
      cognitiveP95: raw.cognitiveP95,
      cyclomaticMax: raw.cyclomaticMax,
      ...(raw.cyclomaticMedian !== undefined ? { cyclomaticMedian: raw.cyclomaticMedian } : {}),
      cyclomaticP95: raw.cyclomaticP95,
    },
  }
}

interface HotspotStrings {
  readonly path: string
  readonly name: string
  readonly kind: string
  readonly area: SourceArea
  readonly module: string
  readonly language: string
}

function validateHotspotStrings(
  raw: Record<string, unknown>,
  label: string,
): MetricsValidationResult<HotspotStrings> {
  const path = normalizeHotspotPath(raw.path)
  if (path === undefined) {
    return { ok: false, reason: `${label}.path must be a relative source file path` }
  }
  const name = trimmedNonEmpty(raw.name)
  if (name === undefined) {
    return { ok: false, reason: `${label}.name must be a non-empty string` }
  }
  const kind = trimmedNonEmpty(raw.kind)
  if (kind === undefined) {
    return { ok: false, reason: `${label}.kind must be a non-empty string` }
  }
  if (!isSourceArea(raw.area)) {
    return { ok: false, reason: `${label}.area must be production, tests, or tooling` }
  }
  const moduleName = trimmedNonEmpty(raw.module)
  if (moduleName === undefined) {
    return { ok: false, reason: `${label}.module must be a non-empty string` }
  }
  const language = trimmedNonEmpty(raw.language)
  if (language === undefined) {
    return { ok: false, reason: `${label}.language must be a non-empty string` }
  }
  return {
    ok: true,
    value: { path, name, kind, area: raw.area, module: moduleName, language },
  }
}

interface HotspotNumbers {
  readonly line: number
  readonly cognitive: number
  readonly cyclomatic: number
}

function validateHotspotNumbers(
  raw: Record<string, unknown>,
  label: string,
): MetricsValidationResult<HotspotNumbers> {
  if (!isPositiveInt(raw.line)) {
    return { ok: false, reason: `${label}.line must be a positive integer` }
  }
  if (!isNonNegativeInt(raw.cognitive)) {
    return { ok: false, reason: `${label}.cognitive must be a non-negative integer` }
  }
  if (!isNonNegativeInt(raw.cyclomatic)) {
    return { ok: false, reason: `${label}.cyclomatic must be a non-negative integer` }
  }
  return {
    ok: true,
    value: { line: raw.line, cognitive: raw.cognitive, cyclomatic: raw.cyclomatic },
  }
}

function validateComplexityHotspot(
  raw: unknown,
  index: number,
  rejectUnknownKeys: boolean,
): MetricsValidationResult<ComplexityHotspot> {
  const label = `metrics.hotspots[${index}]`
  if (!isObjectRecord(raw)) {
    return { ok: false, reason: `${label} must be an object` }
  }
  if (rejectUnknownKeys) {
    const unknownKey = findUnknownKey(raw, HOTSPOT_KEYS)
    if (unknownKey !== undefined) {
      return { ok: false, reason: `${label} contains unknown key "${unknownKey}"` }
    }
  }
  const strings = validateHotspotStrings(raw, label)
  if (!strings.ok) return strings
  const numbers = validateHotspotNumbers(raw, label)
  if (!numbers.ok) return numbers
  return {
    ok: true,
    value: {
      path: strings.value.path,
      name: strings.value.name,
      kind: strings.value.kind,
      line: numbers.value.line,
      area: strings.value.area,
      module: strings.value.module,
      language: strings.value.language,
      cognitive: numbers.value.cognitive,
      cyclomatic: numbers.value.cyclomatic,
    },
  }
}

function validateArtifactSize(
  raw: unknown,
  index: number,
  rejectUnknownKeys: boolean,
): MetricsValidationResult<ArtifactSize> {
  const label = `metrics.artifacts[${index}]`
  if (!isObjectRecord(raw)) {
    return { ok: false, reason: `${label} must be an object` }
  }
  if (rejectUnknownKeys) {
    const unknownKey = findUnknownKey(raw, ARTIFACT_KEYS)
    if (unknownKey !== undefined) {
      return { ok: false, reason: `${label} contains unknown key "${unknownKey}"` }
    }
  }
  if (typeof raw.name !== 'string' || raw.name.trim() === '') {
    return { ok: false, reason: `${label}.name must be a non-empty string` }
  }
  if (!isArtifactScope(raw.scope)) {
    return { ok: false, reason: `${label}.scope must be measure, head, or base` }
  }
  if (!isNonNegativeInt(raw.bytes)) {
    return { ok: false, reason: `${label}.bytes must be a non-negative integer` }
  }
  if (raw.gzipBytes !== undefined && !isNonNegativeInt(raw.gzipBytes)) {
    return { ok: false, reason: `${label}.gzipBytes must be a non-negative integer when present` }
  }
  return {
    ok: true,
    value: {
      name: raw.name.trim(),
      scope: raw.scope,
      bytes: raw.bytes,
      ...(raw.gzipBytes !== undefined ? { gzipBytes: raw.gzipBytes } : {}),
    },
  }
}

function validateComplexityArray(
  raw: unknown,
  rejectUnknownKeys: boolean,
): MetricsValidationResult<readonly ComplexitySnapshot[]> {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: 'metrics.complexity must be an array when present' }
  }
  const snapshots: ComplexitySnapshot[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const validated = validateComplexitySnapshot(raw[index], index, rejectUnknownKeys)
    if (!validated.ok) return validated
    snapshots.push(validated.value)
  }
  return { ok: true, value: snapshots }
}

function validateHotspotsArray(
  raw: unknown,
  rejectUnknownKeys: boolean,
): MetricsValidationResult<readonly ComplexityHotspot[]> {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: 'metrics.hotspots must be an array when present' }
  }
  const hotspots: ComplexityHotspot[] = []
  let productionCount = 0
  let nonProductionCount = 0
  for (let index = 0; index < raw.length; index += 1) {
    const validated = validateComplexityHotspot(raw[index], index, rejectUnknownKeys)
    if (!validated.ok) return validated
    const isProduction = validated.value.area === 'production'
    productionCount += isProduction ? 1 : 0
    nonProductionCount += isProduction ? 0 : 1
    if (productionCount > MAX_PRODUCTION_HOTSPOTS) {
      return {
        ok: false,
        reason: `metrics.hotspots may contain at most ${MAX_PRODUCTION_HOTSPOTS} production entries`,
      }
    }
    if (nonProductionCount > MAX_NON_PRODUCTION_HOTSPOTS) {
      return {
        ok: false,
        reason: `metrics.hotspots may contain at most ${MAX_NON_PRODUCTION_HOTSPOTS} non-production entries`,
      }
    }
    hotspots.push(validated.value)
  }
  return { ok: true, value: hotspots }
}

function validateSlowestTestEntry(
  raw: unknown,
  index: number,
  rejectUnknownKeys: boolean,
): MetricsValidationResult<SlowestTestFile> {
  const label = `metrics.tests.slowest[${index}]`
  if (!isObjectRecord(raw)) {
    return { ok: false, reason: `${label} must be an object` }
  }
  if (rejectUnknownKeys) {
    const unknownKey = findUnknownKey(raw, SLOWEST_TEST_KEYS)
    if (unknownKey !== undefined) {
      return { ok: false, reason: `${label} contains unknown key "${unknownKey}"` }
    }
  }
  const path = trimmedNonEmpty(raw.path)
  if (path === undefined || path.length > MAX_TEST_FILE_PATH_LEN || hasControlChar(path)) {
    return {
      ok: false,
      reason: `${label}.path must be a non-empty string up to ${MAX_TEST_FILE_PATH_LEN} characters`,
    }
  }
  if (!isNonNegativeInt(raw.durationMs)) {
    return { ok: false, reason: `${label}.durationMs must be a non-negative integer` }
  }
  return { ok: true, value: { path, durationMs: raw.durationMs } }
}

function validateSlowestTestsArray(
  raw: unknown,
  rejectUnknownKeys: boolean,
): MetricsValidationResult<readonly SlowestTestFile[]> {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: 'metrics.tests.slowest must be an array when present' }
  }
  if (raw.length > MAX_SLOWEST_TEST_FILES) {
    return {
      ok: false,
      reason: `metrics.tests.slowest may contain at most ${MAX_SLOWEST_TEST_FILES} entries`,
    }
  }
  const slowest: SlowestTestFile[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const validated = validateSlowestTestEntry(raw[index], index, rejectUnknownKeys)
    if (!validated.ok) return validated
    slowest.push(validated.value)
  }
  return { ok: true, value: slowest }
}

function validateTestMetrics(
  raw: unknown,
  rejectUnknownKeys: boolean,
): MetricsValidationResult<TestMetrics> {
  if (!isObjectRecord(raw)) {
    return { ok: false, reason: 'metrics.tests must be an object when present' }
  }
  if (rejectUnknownKeys) {
    const unknownKey = findUnknownKey(raw, TEST_METRICS_KEYS)
    if (unknownKey !== undefined) {
      return { ok: false, reason: `metrics.tests contains unknown key "${unknownKey}"` }
    }
  }
  for (const field of ['passed', 'failed', 'skipped', 'todo', 'retried'] as const) {
    const value = raw[field]
    if (value !== undefined && !isNonNegativeInt(value)) {
      return {
        ok: false,
        reason: `metrics.tests.${field} must be a non-negative integer when present`,
      }
    }
  }
  const slowest =
    raw.slowest !== undefined
      ? validateSlowestTestsArray(raw.slowest, rejectUnknownKeys)
      : undefined
  if (slowest !== undefined && !slowest.ok) return slowest
  return {
    ok: true,
    value: {
      ...(typeof raw.passed === 'number' ? { passed: raw.passed } : {}),
      ...(typeof raw.failed === 'number' ? { failed: raw.failed } : {}),
      ...(typeof raw.skipped === 'number' ? { skipped: raw.skipped } : {}),
      ...(typeof raw.todo === 'number' ? { todo: raw.todo } : {}),
      ...(typeof raw.retried === 'number' ? { retried: raw.retried } : {}),
      ...(slowest !== undefined ? { slowest: slowest.value } : {}),
    },
  }
}

function hasControlChar(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function validateArtifactsArray(
  raw: unknown,
  rejectUnknownKeys: boolean,
): MetricsValidationResult<readonly ArtifactSize[]> {
  if (!Array.isArray(raw)) {
    return { ok: false, reason: 'metrics.artifacts must be an array when present' }
  }
  const artifacts: ArtifactSize[] = []
  for (let index = 0; index < raw.length; index += 1) {
    const validated = validateArtifactSize(raw[index], index, rejectUnknownKeys)
    if (!validated.ok) return validated
    artifacts.push(validated.value)
  }
  return { ok: true, value: artifacts }
}

/** Validates and reconstructs a `GateMetrics` payload, rejecting NaN, Infinity, negative values, and invalid shapes. */
export function validateGateMetrics(
  raw: unknown,
  options: ValidateMetricsOptions = {},
): MetricsValidationResult<GateMetrics> {
  if (!isObjectRecord(raw)) {
    return { ok: false, reason: 'metrics must be an object when present' }
  }
  const rejectUnknownKeys = options.rejectUnknownKeys === true
  if (rejectUnknownKeys) {
    const unknownKey = findUnknownKey(raw, METRICS_KEYS)
    if (unknownKey !== undefined) {
      return { ok: false, reason: `metrics contains unknown key "${unknownKey}"` }
    }
  }
  if (raw.inputs !== undefined && !isNonNegativeInt(raw.inputs)) {
    return { ok: false, reason: 'metrics.inputs must be a non-negative integer when present' }
  }
  if (raw.findings !== undefined && !isNonNegativeInt(raw.findings)) {
    return { ok: false, reason: 'metrics.findings must be a non-negative integer when present' }
  }
  if (raw.baselineAllowed !== undefined && !isNonNegativeInt(raw.baselineAllowed)) {
    return {
      ok: false,
      reason: 'metrics.baselineAllowed must be a non-negative integer when present',
    }
  }
  if (raw.suppressions !== undefined && !isNonNegativeInt(raw.suppressions)) {
    return {
      ok: false,
      reason: 'metrics.suppressions must be a non-negative integer when present',
    }
  }
  if (raw.warnings !== undefined && !isNonNegativeInt(raw.warnings)) {
    return {
      ok: false,
      reason: 'metrics.warnings must be a non-negative integer when present',
    }
  }
  if (raw.unit !== undefined && (typeof raw.unit !== 'string' || raw.unit.trim() === '')) {
    return { ok: false, reason: 'metrics.unit must be a non-empty string when present' }
  }
  const tests =
    raw.tests !== undefined ? validateTestMetrics(raw.tests, rejectUnknownKeys) : undefined
  if (tests !== undefined && !tests.ok) return tests
  if (raw.cache !== undefined && !isCacheStatus(raw.cache)) {
    return { ok: false, reason: 'metrics.cache must be hit, miss, or partial when present' }
  }
  const complexity =
    raw.complexity !== undefined
      ? validateComplexityArray(raw.complexity, rejectUnknownKeys)
      : undefined
  if (complexity !== undefined && !complexity.ok) return complexity
  const hotspots =
    raw.hotspots !== undefined ? validateHotspotsArray(raw.hotspots, rejectUnknownKeys) : undefined
  if (hotspots !== undefined && !hotspots.ok) return hotspots
  const artifacts =
    raw.artifacts !== undefined
      ? validateArtifactsArray(raw.artifacts, rejectUnknownKeys)
      : undefined
  if (artifacts !== undefined && !artifacts.ok) return artifacts

  const unit = raw.unit !== undefined ? raw.unit.trim() : undefined
  return {
    ok: true,
    value: {
      ...(raw.inputs !== undefined ? { inputs: raw.inputs } : {}),
      ...(unit !== undefined ? { unit } : {}),
      ...(raw.findings !== undefined ? { findings: raw.findings } : {}),
      ...(raw.baselineAllowed !== undefined ? { baselineAllowed: raw.baselineAllowed } : {}),
      ...(raw.suppressions !== undefined ? { suppressions: raw.suppressions } : {}),
      ...(raw.warnings !== undefined ? { warnings: raw.warnings } : {}),
      ...(tests !== undefined ? { tests: tests.value } : {}),
      ...(raw.cache !== undefined ? { cache: raw.cache } : {}),
      ...(complexity !== undefined ? { complexity: complexity.value } : {}),
      ...(hotspots !== undefined ? { hotspots: hotspots.value } : {}),
      ...(artifacts !== undefined ? { artifacts: artifacts.value } : {}),
    },
  }
}
