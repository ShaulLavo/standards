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
  " > Property:matches([computed=false][key.type='Identifier'], [key.type='Literal'][key.value=type(string)], [key.type='TemplateLiteral'][key.expressions.length=0])" +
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

function identifier(path: string, name: string): string {
  return `[${path}.type='Identifier'][${path}.name=${name}]`
}

function staticMember(path: string, name: string): string {
  const dot = `[${path}.computed=false]${identifier(`${path}.property`, name)}`
  const quoted = `[${path}.property.type='Literal'][${path}.property.value=${name}]`
  const template = `[${path}.property.type='TemplateLiteral'][${path}.property.expressions.length=0][${path}.property.quasis.0.value.cooked=${name}]`
  return (
    `[${path}.type='MemberExpression']` +
    matches(dot, `[${path}.computed=true]` + matches(quoted, template))
  )
}

function qualified(path: string, host: string, name: string): string {
  return identifier(`${path}.object`, host) + staticMember(path, name)
}

function method(owner: string, name: string): string {
  const symbol = `'${owner}'`
  return (
    staticMember('callee', name) +
    matches(identifier('callee.object', symbol), qualified('callee.object', "'globalThis'", symbol))
  )
}

function exemptArgument(index: number): string {
  const path = `arguments.${index}`
  const wasm =
    `[${path}.type='MemberExpression']` +
    matches(
      identifier(`${path}.object`, "'WebAssembly'"),
      qualified(`${path}.object`, HOST_NAMES, "'WebAssembly'"),
    )
  return matches(
    identifier(path, PLATFORM_NAMES),
    qualified(path, HOST_NAMES, PLATFORM_NAMES),
    wasm,
    staticMember(path, "'prototype'"),
  )
}

function hasArgument(index: number, value: string, child = ''): string {
  // Inside :has(), :not(* *) anchors to the call. Any nested path must follow wrapper .expression edges.
  const argument = `:not(* *) > .arguments:nth-child(${index + 1})`
  const wrapped = `.expression${value}:not(* :not(${WRAPPER_TYPES}) *, * * :not(.expression) *)`
  return `:has(${argument}${value}${child}, ${argument} ${wrapped}${child})`
}
