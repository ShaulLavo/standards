import { GateError } from '../gate.ts'

/** A native tool this package owns, as one archive per platform with its pinned digest. */
export interface NativeTool {
  readonly name: string
  readonly version: string
  /** `<os>-<arch>` as Node names them, such as `linux-x64`. */
  readonly platform: string
  readonly url: string
  /** The archive's binary, relative to the archive root. */
  readonly bin: string
  readonly sha256: string
}

const ACTIONLINT_VERSION = '1.7.12'
// From actionlint_1.7.12_checksums.txt in the release.
const ACTIONLINT_ARCHIVES: Readonly<Record<string, readonly [string, string]>> = {
  'linux-x64': ['linux_amd64', '8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8'],
  'linux-arm64': [
    'linux_arm64',
    '325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6',
  ],
  'darwin-x64': [
    'darwin_amd64',
    '5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644',
  ],
  'darwin-arm64': [
    'darwin_arm64',
    'aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f',
  ],
}

export const NATIVE_TOOLS: readonly NativeTool[] = Object.entries(ACTIONLINT_ARCHIVES).map(
  ([platform, [suffix, sha256]]) => ({
    name: 'actionlint',
    version: ACTIONLINT_VERSION,
    platform,
    url: `https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}/actionlint_${ACTIONLINT_VERSION}_${suffix}.tar.gz`,
    bin: 'actionlint',
    sha256,
  }),
)

/** `standards tools --json`: the native tools, versions and checksums this package owns. */
export function tools(_cwd: string, args: readonly string[]): number {
  const extra = args.find((arg) => arg !== '--json')
  if (extra) throw new GateError(`rejected argument ${extra}: standards tools only accepts --json.`)
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ tools: NATIVE_TOOLS }, null, 2)}\n`)
    return 0
  }
  const lines = NATIVE_TOOLS.map(
    (tool) => `${tool.name} ${tool.version} ${tool.platform} sha256:${tool.sha256}`,
  )
  process.stdout.write(`${lines.join('\n')}\n`)
  return 0
}
