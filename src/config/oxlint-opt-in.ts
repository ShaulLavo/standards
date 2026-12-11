import { isRecord, readRecord } from '../files.ts'
import { GateError } from '../gate.ts'
import { presetPath } from '../package.ts'
import { reflectionRestriction } from './reflection-selector.ts'

const SETTING = 'oxlint.optIn'
const REFLECTION = 'string-keyed-reflection'
const RESTRICTED_SYNTAX = 'eslint-js/no-restricted-syntax'

export function reflectionOptIn(
  path: string,
  value: unknown,
  config: Record<string, unknown>,
): boolean {
  if (value === undefined) return false
  if (!Array.isArray(value) || value.some((name) => typeof name !== 'string'))
    throw new GateError(`${path}: "${SETTING}" must be a list of restriction names.`)
  const unknown = value.find((name) => name !== REFLECTION)
  if (unknown !== undefined)
    throw new GateError(
      `${path}: unknown restriction ${JSON.stringify(unknown)} in "${SETTING}". Supported: "${REFLECTION}".`,
    )
  if (new Set(value).size !== value.length)
    throw new GateError(`${path}: "${SETTING}" contains duplicate restriction names.`)
  if (value.length === 0) return false
  checkRestrictedSyntaxOverride(path, 'oxlint.rules', config.rules)
  const overrides = Array.isArray(config.overrides) ? config.overrides : []
  for (const [index, override] of overrides.entries()) {
    if (isRecord(override))
      checkRestrictedSyntaxOverride(path, `oxlint.overrides[${index}].rules`, override.rules)
  }
  return true
}

function checkRestrictedSyntaxOverride(path: string, setting: string, rules: unknown): void {
  if (!isRecord(rules) || !Object.hasOwn(rules, RESTRICTED_SYNTAX)) return
  throw new GateError(
    `${path}: "${setting}" cannot override "${RESTRICTED_SYNTAX}" when "${SETTING}" is enabled. Remove the override so both shared restrictions can run.`,
  )
}

export function addReflectionRestriction(
  path: string,
  config: Record<string, unknown>,
): Record<string, unknown> {
  const rules = config.rules
  if (rules !== undefined && !isRecord(rules))
    throw new GateError(`${path}: "oxlint.rules" must be an object.`)
  const base = readRecord(presetPath('oxlint', 'base.json'))
  const rule = isRecord(base.rules) ? base.rules[RESTRICTED_SYNTAX] : undefined
  if (!Array.isArray(rule) || rule.length < 2)
    throw new GateError(
      `the shared Oxlint base preset is missing its "${RESTRICTED_SYNTAX}" configuration.`,
    )
  return {
    ...config,
    rules: {
      ...rules,
      [RESTRICTED_SYNTAX]: rule.concat(reflectionRestriction()),
    },
  }
}
