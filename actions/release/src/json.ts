import { visit } from 'jsonc-parser/lib/esm/main.js'

const LONE_SURROGATE = /[\uD800-\uDFFF]/

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parses strict RFC 8259 JSON, rejecting duplicate object keys, `__proto__` keys, and lone
 * surrogates in addition to comments and trailing commas.
 */
export function parseStrictJson(text: string, label: string): unknown {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${label} is not valid JSON: ${message}`, { cause: error })
  }
  const structuralProblem = findStrictJsonProblem(text)
  if (structuralProblem !== undefined) {
    throw new Error(`${label} ${structuralProblem}.`)
  }
  return parsed
}

export function parseStrictJsonObject(text: string, label: string): Record<string, unknown> {
  const parsed = parseStrictJson(text, label)
  if (!isRecord(parsed)) {
    throw new Error(`${label} must be a JSON object.`)
  }
  return parsed
}

export function parseStrictJsonArray(text: string, label: string): readonly unknown[] {
  const parsed = parseStrictJson(text, label)
  if (!Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON array.`)
  }
  return parsed
}

function findStrictJsonProblem(text: string): string | undefined {
  const stack: Set<string>[] = []
  let problem: string | undefined
  const record = (message: string): void => {
    problem ??= message
  }
  visit(text, {
    onObjectBegin: () => {
      stack.push(new Set())
    },
    onObjectEnd: () => {
      stack.pop()
    },
    onObjectProperty: (name) => {
      checkPropertyName(stack.at(-1), name, record)
    },
    onLiteralValue: (value) => {
      if (typeof value === 'string' && hasLoneSurrogate(value)) {
        record('contains a lone surrogate in a string value')
      }
    },
    onComment: () => {
      record('contains a JSON comment')
    },
    onError: () => {
      record('failed strict JSON tokenization')
    },
  })
  return problem
}

function checkPropertyName(
  seen: Set<string> | undefined,
  name: string,
  record: (message: string) => void,
): void {
  if (name === '__proto__') {
    record('contains forbidden "__proto__" property')
    return
  }
  if (hasLoneSurrogate(name)) {
    record(`contains a lone surrogate in property name "${name}"`)
    return
  }
  if (seen?.has(name)) {
    record(`contains duplicate property "${name}"`)
    return
  }
  seen?.add(name)
}

function hasLoneSurrogate(text: string): boolean {
  if (!LONE_SURROGATE.test(text)) return false
  return !text.isWellFormed()
}
