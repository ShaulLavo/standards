import { join } from 'node:path'
import { isRecord, readRecord } from '../files.ts'
import { GateError } from '../gate.ts'
import { ownDependency } from '../package.ts'
import type { Section, Standards } from './standards.ts'

type Schema = Record<string, unknown>

/** Sections whose tool accepts some unknown keys silently, checked against the pinned tool's schema. */
type SchemaTool = Extract<Section, 'oxlint' | 'oxfmt'>

/**
 * Fails on a key the pinned tool's configuration schema does not define. Oxfmt ignores unknown keys
 * at every depth, so its section is checked recursively, following `$ref`, `allOf`, `anyOf` and
 * `oneOf`: a misspelled option would otherwise be dropped without a word. Oxlint rejects most
 * unknown nested keys itself, and its rule options are free-form, so its top level, each
 * `overrides` entry and the built-in plugins' `settings` are checked. Settings for other plugins
 * stay open.
 */
export function checkKeys(standards: Standards, tool: SchemaTool, data: Schema): void {
  if (Object.keys(data).length === 0) return
  const schema = readRecord(join(ownDependency(tool).dir, 'configuration_schema.json'))
  const where = `${standards.path}: "${tool}`
  if (tool === 'oxfmt') {
    checkValue(data, schema, schema, where)
    return
  }
  checkObject(data, schema, schema, where, false)
  checkBuiltInSettings(data.settings, schema, `${where}.settings`)
  const override = definition(schema, 'OxlintOverride')
  const overrides = Array.isArray(data.overrides) ? data.overrides : []
  for (const [index, entry] of overrides.entries()) {
    if (isRecord(entry)) checkObject(entry, override, schema, `${where}.overrides[${index}]`, false)
  }
}

/** Checks `settings.<plugin>` deeply for each plugin the pinned schema defines; others pass through. */
function checkBuiltInSettings(settings: unknown, schema: Schema, where: string): void {
  if (!isRecord(settings)) return
  const known = objectShapes(definition(schema, 'OxlintSettings'), schema)[0] ?? {}
  for (const [plugin, value] of Object.entries(settings)) {
    const node = known[plugin]
    if (isRecord(node)) checkValue(value, node, schema, `${where}.${plugin}`)
  }
}

function checkValue(value: unknown, node: Schema, root: Schema, where: string): void {
  const resolved = resolve(node, root)
  if (Array.isArray(value)) {
    const items = resolved.items
    if (!isRecord(items)) return
    for (const [index, item] of value.entries()) checkValue(item, items, root, `${where}[${index}]`)
    return
  }
  if (isRecord(value)) checkObject(value, resolved, root, where, true)
}

/** Checks `value`'s keys against the object shapes `node` allows; with `deep`, recurses into values. */
function checkObject(
  value: Schema,
  node: Schema,
  root: Schema,
  where: string,
  deep: boolean,
): void {
  const shapes = objectShapes(node, root)
  if (shapes.length === 0) return
  const keys = Object.keys(value)
  const shape = shapes.find((properties) => keys.every((key) => Object.hasOwn(properties, key)))
  if (shape === undefined) {
    const unknown = keys.find((key) => !shapes.some((properties) => Object.hasOwn(properties, key)))
    throw new GateError(
      `${where}.${unknown ?? keys.join(', ')}" is not a setting the pinned tool defines.`,
    )
  }
  if (!deep) return
  for (const key of keys) {
    const child = shape[key]
    if (isRecord(child)) checkValue(value[key], child, root, `${where}.${key}`)
  }
}

/**
 * The property sets an object matching `node` may have: one per `anyOf`/`oneOf` branch, with
 * `allOf` members and `$ref` targets merged in. Empty when the node doesn't describe a fixed set of
 * keys (a map or a free-form object), so its keys aren't checked.
 */
function objectShapes(node: Schema, root: Schema): Schema[] {
  const resolved = resolve(node, root)
  const branches = ['anyOf', 'oneOf']
    .map((key) => resolved[key])
    .filter(Array.isArray)
    .flat()
    .filter(isRecord)
  if (branches.length > 0) return branches.flatMap((branch) => objectShapes(branch, root))
  const merged = [resolved].concat(allOfMembers(resolved, root))
  const properties = merged.map((part) => part.properties).filter(isRecord)
  if (properties.length === 0) return []
  return [Object.assign({}, ...properties)]
}

function allOfMembers(node: Schema, root: Schema): Schema[] {
  const members = Array.isArray(node.allOf) ? node.allOf.filter(isRecord) : []
  return members.map((member) => resolve(member, root))
}

/** Follows `$ref` and a lone `allOf` wrapper to the node they name. */
function resolve(node: Schema, root: Schema): Schema {
  const ref = node.$ref
  if (typeof ref === 'string')
    return resolve(definition(root, ref.replace('#/definitions/', '')), root)
  const allOf = Array.isArray(node.allOf) ? node.allOf : []
  const only = allOf.length === 1 ? allOf[0] : undefined
  if (isRecord(only) && node.properties === undefined) return resolve(only, root)
  return node
}

function definition(schema: Schema, name: string): Schema {
  const definitions = schema.definitions
  const found = isRecord(definitions) ? definitions[name] : undefined
  if (!isRecord(found)) throw new GateError(`a pinned tool schema has no "${name}" definition.`)
  return found
}
