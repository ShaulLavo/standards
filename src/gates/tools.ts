import { GateError } from '../gate.ts'

/** A native tool this package owns: setup installs it and checks the archive digest. */
interface NativeTool {
  readonly name: string
  readonly version: string
  readonly url: string
  readonly sha256: string
}

// Filled as native tools land (cccc, cargo-machete). The setup action reads this list.
const NATIVE_TOOLS: readonly NativeTool[] = []

/** `standards tools --json`: the native tools, versions and checksums this package owns. */
export function tools(_cwd: string, args: readonly string[]): number {
  const extra = args.find((arg) => arg !== '--json')
  if (extra) throw new GateError(`rejected argument ${extra}: standards tools only accepts --json.`)
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ tools: NATIVE_TOOLS }, null, 2)}\n`)
    return 0
  }
  const lines = NATIVE_TOOLS.map((tool) => `${tool.name} ${tool.version} sha256:${tool.sha256}`)
  process.stdout.write(`${lines.length > 0 ? lines.join('\n') : 'No native tools.'}\n`)
  return 0
}
