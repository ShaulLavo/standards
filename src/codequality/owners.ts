/**
 * Syntax-only TypeScript/JavaScript function-owner extraction powered by oxc-parser.
 * Ported from waffle-computer/kernel (`scripts/codequality-owners.ts`, commit `03b5e11`).
 */
import { createRequire } from 'node:module'
import type { parseSync as ParseSyncFn } from 'oxc-parser'

let cachedParseSync: typeof ParseSyncFn | undefined

function loadParseSync(): typeof ParseSyncFn {
  if (cachedParseSync) return cachedParseSync
  const require = createRequire(import.meta.url)
  const mod = require('oxc-parser') as { readonly parseSync: typeof ParseSyncFn }
  cachedParseSync = mod.parseSync
  return cachedParseSync
}

/**
 * A class, object literal, namespace or assignment target between a function and its nearest
 * enclosing function. `X.prototype.run = function () {}` is owned by `X.prototype.run`.
 */
export interface OwnerSegment {
  readonly kind: 'class' | 'object' | 'namespace' | 'assignment'
  /** Absent for an anonymous class expression or an object literal not bound to a name. */
  readonly name?: string
  /** Line of the owner's name, or of its opening token when it has none. */
  readonly line: number
}

export type OwnerPath = readonly OwnerSegment[]

export type OwnerVerdict = 'same' | 'different' | 'unproven'

export type OwnerScriptKind = 'ts' | 'tsx' | 'js' | 'jsx'

const SCRIPT_KINDS: Readonly<Record<string, OwnerScriptKind>> = {
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.tsx': 'tsx',
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.jsx': 'jsx',
}

/** Paths whose owners can be parsed; Rust and Go owners are not derived. */
export function ownerScriptKind(path: string): OwnerScriptKind | undefined {
  const extension = /\.[^./]+$/.exec(path)?.[0].toLowerCase()
  return extension === undefined ? undefined : SCRIPT_KINDS[extension]
}

interface AstNode {
  readonly type: string
  readonly start: number
  readonly end: number
  readonly [key: string]: unknown
}

const VALUE_WRAPPERS = new Set([
  'ParenthesizedExpression',
  'TSSatisfiesExpression',
  'TSAsExpression',
  'TSTypeAssertion',
  'TSNonNullExpression',
])

const SKIP_FIELDS = new Set(['type', 'start', 'end', 'raw', 'hashbang', 'sourceType'])

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { type?: unknown }).type === 'string' &&
    typeof (value as { start?: unknown }).start === 'number'
  )
}

function asAstNode(value: unknown): AstNode | undefined {
  return isAstNode(value) ? value : undefined
}

function propertyName(node: AstNode | undefined): string | undefined {
  if (node === undefined) return undefined
  if (node.type === 'Identifier' && typeof node.name === 'string') return node.name
  if (node.type === 'PrivateIdentifier' && typeof node.name === 'string') {
    return node.name.startsWith('#') ? node.name : `#${node.name}`
  }
  if (node.type === 'Literal') {
    if (typeof node.value === 'string' || typeof node.value === 'number') return String(node.value)
  }
  if (node.type === 'TSQualifiedName') {
    const left = propertyName(asAstNode(node.left))
    const right = propertyName(asAstNode(node.right))
    return left !== undefined && right !== undefined ? `${left}.${right}` : undefined
  }
  return undefined
}

function staticKeyNode(node: AstNode): AstNode | undefined {
  const key = asAstNode(node.key)
  if (!key) return undefined
  if (node.computed !== true) return key
  if (key.type === 'Literal' && (typeof key.value === 'string' || typeof key.value === 'number')) {
    return key
  }
  return undefined
}

function outermostValue(
  node: AstNode,
  parents: readonly AstNode[],
): { readonly value: AstNode; readonly parent: AstNode | undefined } {
  let value = node
  let index = parents.length - 1
  while (index >= 0) {
    const parent = parents[index]
    if (!parent || !VALUE_WRAPPERS.has(parent.type) || parent.expression !== value) break
    value = parent
    index -= 1
  }
  return { value, parent: index >= 0 ? parents[index] : undefined }
}

function assignmentTarget(node: AstNode, parents: readonly AstNode[]): AstNode | undefined {
  const { value, parent } = outermostValue(node, parents)
  if (!parent || parent.type !== 'AssignmentExpression' || parent.right !== value) return undefined
  return asAstNode(parent.left)
}

function bindingNameFor(value: AstNode, parent: AstNode | undefined): AstNode | undefined {
  if (!parent) return undefined
  if (parent.type === 'VariableDeclarator' && parent.init === value) return asAstNode(parent.id)
  if (parent.type === 'PropertyDefinition' && parent.value === value) return staticKeyNode(parent)
  if (
    parent.type === 'Property' &&
    parent.value === value &&
    parent.method !== true &&
    parent.kind === 'init'
  ) {
    return staticKeyNode(parent)
  }
  return undefined
}

function isMethodProperty(node: AstNode): boolean {
  return (
    node.type === 'Property' && (node.method === true || node.kind === 'get' || node.kind === 'set')
  )
}

function isFunctionOwnerNode(node: AstNode, parent: AstNode | undefined): boolean {
  if (node.type === 'FunctionDeclaration' || node.type === 'TSDeclareFunction') return true
  if (node.type === 'MethodDefinition' || isMethodProperty(node)) return true
  if (node.type === 'ArrowFunctionExpression') return true
  if (node.type !== 'FunctionExpression') return false
  if (!parent) return true
  if (parent.type === 'MethodDefinition' && parent.value === node) return false
  if (isMethodProperty(parent) && parent.value === node) return false
  return true
}

function reportedName(node: AstNode | undefined): {
  readonly reported: string
  readonly nameNode: AstNode | undefined
} {
  if (node === undefined) return { reported: '<anonymous>', nameNode: undefined }
  const isNamed =
    node.type === 'Identifier' ||
    node.type === 'PrivateIdentifier' ||
    (node.type === 'Literal' && typeof node.value === 'string')
  const name = isNamed ? propertyName(node) : undefined
  return name !== undefined
    ? { reported: name, nameNode: node }
    : { reported: '<anonymous>', nameNode: undefined }
}

function functionNameInfo(
  node: AstNode,
  parent: AstNode | undefined,
): { readonly reported: string; readonly nameNode: AstNode | undefined } {
  if (node.type === 'MethodDefinition') {
    if (node.kind === 'constructor') return { reported: 'constructor', nameNode: undefined }
    return reportedName(staticKeyNode(node))
  }
  if (isMethodProperty(node)) return reportedName(staticKeyNode(node))
  if (node.type === 'FunctionDeclaration' || node.type === 'TSDeclareFunction') {
    return reportedName(asAstNode(node.id))
  }
  const explicitId = node.type === 'FunctionExpression' ? asAstNode(node.id) : undefined
  if (explicitId) return reportedName(explicitId)
  return reportedName(bindingNameFor(node, parent))
}

function ownerSegment(
  node: AstNode,
  parents: readonly AstNode[],
  lineAt: (position: number) => number,
): OwnerSegment | undefined {
  if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
    const id = asAstNode(node.id)
    return { kind: 'class', name: propertyName(id), line: lineAt((id ?? node).start) }
  }
  if (node.type === 'TSModuleDeclaration') {
    const id = asAstNode(node.id)
    return { kind: 'namespace', name: propertyName(id), line: lineAt((id ?? node).start) }
  }
  if (node.type !== 'ObjectExpression') return undefined
  // cccc names only a bare initializer function; an object's name also looks past `satisfies` and `as`.
  const { value, parent } = outermostValue(node, parents)
  const binding = bindingNameFor(value, parent)
  return { kind: 'object', name: propertyName(binding), line: lineAt(node.start) }
}

function sameSegments(left: OwnerPath, right: OwnerPath): boolean {
  return (
    left.length === right.length &&
    left.every((segment, index) => {
      const other = right[index]
      if (!other) return false
      return (
        segment.kind === other.kind && segment.name === other.name && segment.line === other.line
      )
    })
  )
}

/** Git and cccc count only `\n` as a line break; parsers also count `\r`, U+2028 and U+2029. */
function newlineLines(source: string): (position: number) => number {
  const breaks: number[] = []
  for (let at = source.indexOf('\n'); at !== -1; at = source.indexOf('\n', at + 1)) {
    breaks.push(at)
  }
  return (position) => {
    let low = 0
    let high = breaks.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if ((breaks[middle] ?? 0) < position) low = middle + 1
      else high = middle
    }
    return low + 1
  }
}

function pushAstNodes(value: unknown, out: AstNode[]): void {
  if (!Array.isArray(value)) {
    if (isAstNode(value)) out.push(value)
    return
  }
  for (const item of value) {
    if (isAstNode(item)) out.push(item)
  }
}

function collectChildNodes(node: AstNode): AstNode[] {
  const children: AstNode[] = []
  for (const [key, value] of Object.entries(node)) {
    if (SKIP_FIELDS.has(key)) continue
    pushAstNodes(value, children)
  }
  return children
}

function candidateLines(
  node: AstNode,
  nameNode: AstNode | undefined,
  lineAt: (position: number) => number,
): readonly number[] {
  if ((node.type === 'MethodDefinition' || isMethodProperty(node)) && isAstNode(node.value)) {
    return [lineAt(node.value.start)]
  }
  const start = lineAt(node.start)
  if (nameNode === undefined) return [start]
  const nameLine = lineAt(nameNode.start)
  return nameLine === start ? [start] : [start, nameLine]
}

interface Candidate {
  readonly name: string | undefined
  readonly owners: OwnerPath
}

/** Owners of every function in one revision of a TypeScript or JavaScript file. */
export class SourceOwners {
  private readonly candidates = new Map<number, Candidate[]>()
  /** How many owners of each kind carry each name; a repeated name does not identify an owner. */
  private readonly ownerNames = new Map<string, number>()

  constructor(path: string, source: string, kind: OwnerScriptKind) {
    const parsed = loadParseSync()(path, source, { lang: kind, sourceType: 'unambiguous' })
    const lineAt = newlineLines(source)
    const parents: AstNode[] = []

    const visit = (node: AstNode, outer: OwnerPath): void => {
      const parent = parents.at(-1)
      const segment = ownerSegment(node, parents, lineAt)
      const isFn = isFunctionOwnerNode(node, parent)
      const owned = segment !== undefined || isFn
      const assignment = owned ? this.assignmentSegment(node, parents, source, lineAt) : undefined
      const owners = this.within(outer, assignment)
      const inner = isFn ? [] : this.within(owners, segment)
      if (isFn) this.add(node, parent, owners, lineAt)

      parents.push(node)
      for (const child of collectChildNodes(node)) {
        visit(child, inner)
      }
      parents.pop()
    }

    visit(parsed.program as unknown as AstNode, [])
  }

  private assignmentSegment(
    node: AstNode,
    parents: readonly AstNode[],
    source: string,
    lineAt: (position: number) => number,
  ): OwnerSegment | undefined {
    const target = assignmentTarget(node, parents)
    if (!target) return undefined
    return {
      kind: 'assignment',
      name: source.slice(target.start, target.end),
      line: lineAt(target.start),
    }
  }

  /** Extend a path by an owner, counting its name. */
  private within(owners: OwnerPath, segment: OwnerSegment | undefined): OwnerPath {
    if (segment === undefined) return owners
    if (segment.name !== undefined) {
      const key = JSON.stringify([segment.kind, segment.name])
      this.ownerNames.set(key, (this.ownerNames.get(key) ?? 0) + 1)
    }
    return owners.concat(segment)
  }

  /** cccc reports a method at its parameter list (`value.start`) and other functions at `node.start` or name. */
  private add(
    node: AstNode,
    parent: AstNode | undefined,
    owners: OwnerPath,
    lineAt: (position: number) => number,
  ): void {
    const { reported, nameNode } = functionNameInfo(node, parent)
    const candidate: Candidate = { name: reported, owners }
    for (const at of candidateLines(node, nameNode, lineAt)) {
      const existing = this.candidates.get(at)
      if (existing) existing.push(candidate)
      else this.candidates.set(at, [candidate])
    }
  }

  /**
   * The owners of a function cccc reports on this line, given how many functions of this name it
   * reports there. Each report needs its own parsed function, and all of them the same owners.
   */
  at(line: number, name: string, reports: number): OwnerPath | undefined {
    const found = (this.candidates.get(line) ?? []).filter((item) => item.name === name)
    const first = found[0]
    if (first === undefined || found.length !== reports) return undefined
    return found.every((item) => sameSegments(item.owners, first.owners)) ? first.owners : undefined
  }

  uniqueName(segment: OwnerSegment): boolean {
    return this.ownerNames.get(JSON.stringify([segment.kind, segment.name])) === 1
  }
}

function compareSegment(
  before: OwnerSegment,
  after: OwnerSegment,
  baseOwners: SourceOwners,
  currentOwners: SourceOwners,
  unchanged: (line: number) => number | undefined,
): OwnerVerdict {
  if (before.kind !== after.kind) return 'different'
  // An object's line is its opening brace, which can stay unchanged while its name changes.
  if (before.name !== after.name) {
    return before.name === undefined || after.name === undefined ? 'unproven' : 'different'
  }
  // The owner's own declaration line is unchanged text at the mapped position.
  if (unchanged(before.line) === after.line) return 'same'
  if (before.name === undefined) return 'unproven'
  const unique = baseOwners.uniqueName(before) && currentOwners.uniqueName(after)
  return unique ? 'same' : 'unproven'
}

/**
 * Whether two functions sit in the same classes, object literals, namespaces and assignment
 * targets below their matched parents. An owner is the same when it keeps its kind and name and
 * either its declaration line is unchanged or no other owner of its kind has that name.
 */
export function compareOwners(
  before: OwnerPath,
  after: OwnerPath,
  baseOwners: SourceOwners,
  currentOwners: SourceOwners,
  unchanged: (line: number) => number | undefined,
): OwnerVerdict {
  if (before.length !== after.length) return 'different'
  let verdict: OwnerVerdict = 'same'
  for (const [index, segment] of before.entries()) {
    const other = after[index]
    if (!other) return 'different'
    const result = compareSegment(segment, other, baseOwners, currentOwners, unchanged)
    if (result === 'different') return 'different'
    if (result === 'unproven') verdict = 'unproven'
  }
  return verdict
}
