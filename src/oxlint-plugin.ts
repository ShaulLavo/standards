import type { ESTree, FixFn, Plugin, SourceCode } from '@oxlint/plugins'

const IDENTIFIER = 'Identifier'
const IN_PLACE = new Map([
  ['toSorted', 'sort'],
  ['toReversed', 'reverse'],
])
const FACTORIES = new Map([
  ['Array', new Set(['from'])],
  ['Object', new Set(['keys', 'values', 'entries'])],
])
const ARRAY_METHODS = new Set(['map', 'filter', 'flatMap', 'slice', 'concat'])
const ORIGIN = { factory: 'factory', method: 'method' } as const
type Origin = (typeof ORIGIN)[keyof typeof ORIGIN]
type MethodCall = ESTree.CallExpression & { callee: ESTree.StaticMemberExpression }

function isMethod(call: ESTree.CallExpression): call is MethodCall {
  const { callee } = call
  return (
    !call.optional &&
    callee.type === 'MemberExpression' &&
    !callee.optional &&
    !callee.computed &&
    callee.property.type === IDENTIFIER
  )
}

function arrayReceiver(source: SourceCode, node: ESTree.Expression): boolean {
  if (node.type === 'ArrayExpression') return !node.elements.includes(null)
  if (node.type === 'CallExpression') return freshArray(source, node) !== undefined
  if (node.type !== IDENTIFIER) return false

  // Only the resolved binding's own annotation proves an array type here.
  const ref = source.getScope(node).references.find((item) => item.identifier === node)
  const annotation = ref?.resolved?.identifiers[0]?.typeAnnotation?.typeAnnotation
  if (annotation?.type === 'TSArrayType') return true
  return (
    annotation?.type === 'TSTypeOperator' &&
    annotation.operator === 'readonly' &&
    annotation.typeAnnotation.type === 'TSArrayType'
  )
}

function freshArray(source: SourceCode, call: ESTree.CallExpression): Origin | undefined {
  if (!isMethod(call)) return
  const { object, property } = call.callee
  if (ARRAY_METHODS.has(property.name)) {
    if (arrayReceiver(source, object)) return ORIGIN.method
    return
  }
  if (object.type !== IDENTIFIER || !FACTORIES.get(object.name)?.has(property.name)) return
  if (source.isGlobalReference(object)) return ORIGIN.factory
}

function canSplit(source: SourceCode, binding: ESTree.VariableDeclarator): boolean {
  const { parent } = binding
  if (parent.type !== 'VariableDeclaration' || parent.kind !== 'const') return false
  if (parent.declarations.length !== 1 || parent.parent.type !== 'BlockStatement') return false

  // A comparator or value coercion could observe the binding before initialization.
  const [variable] = source.getDeclaredVariables(binding)
  if (!variable) return false
  return variable.references.every(
    (ref) =>
      !ref.isRead() ||
      (ref.identifier.start >= binding.end &&
        ref.from.variableScope === variable.scope.variableScope),
  )
}

function splitDeclaration(
  source: SourceCode,
  call: MethodCall,
  operation: string,
): FixFn | undefined {
  const binding = call.parent
  if (binding.type !== 'VariableDeclarator' || binding.init !== call) return
  const { id, parent } = binding
  if (id.type !== IDENTIFIER || id.typeAnnotation || !canSplit(source, binding)) return

  // Leave grouping parentheses and comments around the method intact.
  const { object, property } = call.callee
  if (source.text.slice(id.end, object.start).trim() !== '=') return
  if (source.text.slice(object.end, property.start).trim() !== '.') return
  const indent = source.lines[parent.loc.start.line - 1]?.match(/^\s*/)?.[0] ?? ''
  const separator = source.text[parent.end - 1] === ';' ? ';' : ''
  const replacement = `${separator}\n${indent}${source.getText(id)}.${operation}`
  return (fixer) => fixer.replaceTextRange([object.end, property.end], replacement)
}

function checkOrder(source: SourceCode, call: ESTree.CallExpression) {
  if (!isMethod(call)) return
  const { object, property } = call.callee
  if (object.type !== 'CallExpression') return
  const operation = IN_PLACE.get(property.name)
  if (!operation) return
  const origin = freshArray(source, object)
  if (!origin) return

  // Sorting or reversing in place preserves holes that the copying methods fill.
  const action = `Bind the array and call .${operation}() in a separate statement.`
  const note = origin === ORIGIN.method ? ' Check for holes first.' : ''
  return {
    node: property,
    message: `This call copies a fresh array.${note} ${action}`,
    fix: origin === ORIGIN.factory ? splitDeclaration(source, call, operation) : undefined,
  }
}

export default {
  meta: { name: 'standards' },
  rules: {
    'no-fresh-array-copy': {
      meta: { type: 'suggestion', fixable: 'code' },
      create(context) {
        return {
          CallExpression(call) {
            const diagnostic = checkOrder(context.sourceCode, call)
            if (diagnostic) context.report(diagnostic)
          },
        }
      },
    },
  },
} satisfies Plugin
