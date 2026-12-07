export type ComplexityScopeKind = 'overall' | 'area' | 'language' | 'module'

export interface ComplexitySnapshot {
  readonly scopeKind: ComplexityScopeKind
  readonly scopeName: string
  readonly files: number
  readonly functions: number
  readonly cognitiveMax: number
  readonly cognitiveP95: number
  readonly cyclomaticMax: number
  readonly cyclomaticP95: number
}

export type ArtifactScope = 'measure' | 'head' | 'base'

export interface ArtifactSize {
  readonly name: string
  readonly scope: ArtifactScope
  readonly bytes: number
  readonly gzipBytes?: number
}

export interface GateMetrics {
  readonly inputs?: number
  readonly unit?: string
  readonly findings?: number
  readonly complexity?: readonly ComplexitySnapshot[]
  readonly artifacts?: readonly ArtifactSize[]
}

type MetricsValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string }

interface ValidateMetricsOptions {
  readonly rejectUnknownKeys?: boolean
}

const COMPLEXITY_SCOPE_KINDS = new Set<string>(['overall', 'area', 'language', 'module'])
const ARTIFACT_SCOPES = new Set<string>(['measure', 'head', 'base'])
const METRICS_KEYS = new Set(['inputs', 'unit', 'findings', 'complexity', 'artifacts'])
const COMPLEXITY_KEYS = new Set([
  'scopeKind',
  'scopeName',
  'files',
  'functions',
  'cognitiveMax',
  'cognitiveP95',
  'cyclomaticMax',
  'cyclomaticP95',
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

function isArtifactScope(value: unknown): value is ArtifactScope {
  return typeof value === 'string' && ARTIFACT_SCOPES.has(value)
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
  readonly cognitiveP95: number
  readonly cyclomaticMax: number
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
  if (!isNonNegativeInt(raw.cognitiveP95)) {
    return { ok: false, reason: `${label}.cognitiveP95 must be a non-negative integer` }
  }
  if (!isNonNegativeInt(raw.cyclomaticMax)) {
    return { ok: false, reason: `${label}.cyclomaticMax must be a non-negative integer` }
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
      cognitiveP95: raw.cognitiveP95,
      cyclomaticMax: raw.cyclomaticMax,
      cyclomaticP95: raw.cyclomaticP95,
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
  if (raw.unit !== undefined && (typeof raw.unit !== 'string' || raw.unit.trim() === '')) {
    return { ok: false, reason: 'metrics.unit must be a non-empty string when present' }
  }
  const complexity =
    raw.complexity !== undefined
      ? validateComplexityArray(raw.complexity, rejectUnknownKeys)
      : undefined
  if (complexity !== undefined && !complexity.ok) return complexity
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
      ...(complexity !== undefined ? { complexity: complexity.value } : {}),
      ...(artifacts !== undefined ? { artifacts: artifacts.value } : {}),
    },
  }
}
