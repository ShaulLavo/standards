const ARG = { target: 0, key: 1, receiver: 3 } as const
const PLATFORM_NAMES =
  '/^(globalThis|navigator|self|window|document|process|performance|crypto|Atomics|WebAssembly|SharedArrayBuffer|Promise|Error)$/'
const HOST_NAMES = '/^(globalThis|self|window)$/'
const WRAPPER_TYPES =
  ':matches(TSAsExpression, TSSatisfiesExpression, TSNonNullExpression, TSTypeAssertion, ParenthesizedExpression)'
const STATIC_STRING = ':matches(Literal[value=type(string)], TemplateLiteral[expressions.length=0])'
const PROTOTYPE_INITIALIZER =
  "[computed=false][kind='init'][method=false][shorthand=false]:matches([key.type='Identifier'][key.name='__proto__'], [key.type='Literal'][key.value='__proto__'])"
const DESCRIPTOR_PROPERTY =
  ' > Property' +
  matches("[computed=false][key.type='Identifier']", hasUnwrapped('.key', STATIC_STRING)) +
  `:not(${PROTOTYPE_INITIALIZER})`

export function reflectionRestriction(): { selector: string; message: string } {
  const target = exemptArgument(ARG.target)
  const exemptSet =
    target + matches(`[arguments.length<${ARG.receiver + 1}]`, exemptArgument(ARG.receiver))
  const single =
    matches(
      `${method('Reflect', "'set'")}:not(${exemptSet})`,
      matches(
        method('Reflect', '/^(deleteProperty|defineProperty)$/'),
        method('Object', "'defineProperty'"),
      ) + `:not(${target})`,
    ) + hasArgument(ARG.key, STATIC_STRING)
  const descriptors =
    `${method('Object', "'defineProperties'")}:not(${target})` +
    hasArgument(ARG.key, ':matches(ObjectExpression)', DESCRIPTOR_PROPERTY)
  return {
    selector: 'CallExpression' + matches(single, descriptors),
    message:
      'Use typed properties instead of string-keyed reflection. To replace a method in a test, use spyOn(obj, "method").mockImplementation(...) from bun:test and clean up with mockRestore(). Assign fields directly or delete an optional field on a typed parameter. Use a test seam for private members.',
  }
}

function matches(...selectors: readonly string[]): string {
  return `:matches(${selectors.join(', ')})`
}

function identifier(prefix: string, name: string): string {
  return `[${prefix}type='Identifier'][${prefix}name=${name}]`
}

function staticMember(prefix: string, name: string): string {
  const dot = `[${prefix}computed=false]${identifier(`${prefix}property.`, name)}`
  const key = matches(
    `Literal[value=${name}]`,
    `TemplateLiteral[expressions.length=0][quasis.0.value.cooked=${name}]`,
  )
  const computed = atPath(prefix, hasUnwrapped('.property', key))
  return `[${prefix}type='MemberExpression']` + matches(dot, `[${prefix}computed=true]` + computed)
}

function atPath(prefix: string, selector: string): string {
  if (prefix === '') return selector
  const fields = prefix.slice(0, -1).replaceAll('.', ' > .')
  return `:has(:not(* *) > .${fields}${selector})`
}

function hostMember(prefix: string, name: string): string {
  return identifier(`${prefix}object.`, HOST_NAMES) + staticMember(prefix, name)
}

function method(owner: string, name: string): string {
  const symbol = `'${owner}'`
  return (
    staticMember('callee.', name) +
    matches(identifier('callee.object.', symbol), hostMember('callee.object.', symbol))
  )
}

function exemptArgument(index: number): string {
  const wasm =
    "[type='MemberExpression']" +
    matches(identifier('object.', "'WebAssembly'"), hostMember('object.', "'WebAssembly'"))
  return hasArgument(
    index,
    matches(
      identifier('', PLATFORM_NAMES),
      hostMember('', PLATFORM_NAMES),
      wasm,
      staticMember('', "'prototype'"),
    ),
  )
}

function hasArgument(index: number, value: string, child = ''): string {
  return hasUnwrapped(`.arguments:nth-child(${index + 1})`, value, child)
}

function hasUnwrapped(field: string, value: string, child = ''): string {
  // Inside :has(), :not(* *) anchors to the checked node. Deeper paths must follow wrapper .expression edges.
  const direct = `:not(* *) > ${field}`
  const wrapped = `.expression${value}:not(* :not(${WRAPPER_TYPES}) *, * * :not(.expression) *)`
  return `:has(${direct}${value}${child}, ${direct} ${wrapped}${child})`
}
