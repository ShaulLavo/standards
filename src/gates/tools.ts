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

const CCCC_VERSION = '1.9.1'
// From moznion/cccc v1.9.1 release assets.
const CCCC_ARCHIVES: Readonly<Record<string, readonly [string, string]>> = {
  'linux-x64': [
    'x86_64-unknown-linux-musl',
    '2de53ed83e828319e84a0e2501e28656c4dfe91b6e2e9a012e8d0a5f370151e2',
  ],
  'linux-arm64': [
    'aarch64-unknown-linux-musl',
    'fd3773d8b143077f8065e8138a433eb4aad03c7266e84ec9845d0ef56f2a2179',
  ],
  'darwin-x64': [
    'x86_64-apple-darwin',
    '6e6205104c7af861f6f9082371dfd2f2e465a4ea7b1ec9fb00e7c1ad81ab115d',
  ],
  'darwin-arm64': [
    'aarch64-apple-darwin',
    'fa3dd60b03c6906ee037980ab3f33ea9e03c064ce33d0d6558b789ca12c8c84f',
  ],
}

const STRUCTURE_LINT_VERSION = '0.1.1'
// From structure-lint-v0.1.1 SHA256SUMS in ShaulLavo/standards releases.
const STRUCTURE_LINT_ARCHIVES: Readonly<Record<string, string>> = {
  'linux-x64': 'db2a2a4450f9271845eef7fb99ba1bbe8a03cb1984da6e77bd3a6b8fe5f3e2ec',
  'linux-arm64': '9674111cac5c68294145f1e8d7c108109d81bffbed6ab7c8daaba532ebee3c25',
  'darwin-x64': 'aaa5ed226d0ff80cede125ee5ff9d75e613b5be05c7f833e40722e4e351b6f99',
  'darwin-arm64': 'd68cb32563dcbd9109ca7d22607429556d699864270add65ed534d9958d44b56',
}

export const CARGO_MACHETE_VERSION = '0.9.2'
// From bnjbvr/cargo-machete v0.9.2 release assets.
const CARGO_MACHETE_ARCHIVES: Readonly<Record<string, readonly [string, string]>> = {
  'linux-x64': [
    'x86_64-unknown-linux-musl',
    '48200087f54c55aabcd4db4af1e25742b49846c02a1b1bfa134711945b35b2e9',
  ],
  'linux-arm64': [
    'aarch64-unknown-linux-gnu',
    '6f96c3e6026a5bdd241b6ae600c6fb86c9197c6e189a894f91371baa01fd10f5',
  ],
  'darwin-x64': [
    'x86_64-apple-darwin',
    '3e8cb936c9b820f84d047a2b5be8b229b2be67bf2467014885376a6faffdcac3',
  ],
  'darwin-arm64': [
    'aarch64-apple-darwin',
    '63e28fee386d82d33f2d12406c857f98e2d4697f3f7df7f71f34dff07fca0fde',
  ],
}

const ACTIONLINT_TOOLS: readonly NativeTool[] = Object.entries(ACTIONLINT_ARCHIVES).map(
  ([platform, [suffix, sha256]]) => ({
    name: 'actionlint',
    version: ACTIONLINT_VERSION,
    platform,
    url: `https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}/actionlint_${ACTIONLINT_VERSION}_${suffix}.tar.gz`,
    bin: 'actionlint',
    sha256,
  }),
)

const CCCC_TOOLS: readonly NativeTool[] = Object.entries(CCCC_ARCHIVES).map(
  ([platform, [target, sha256]]) => ({
    name: 'cccc',
    version: CCCC_VERSION,
    platform,
    url: `https://github.com/moznion/cccc/releases/download/v${CCCC_VERSION}/cccc-v${CCCC_VERSION}-${target}.tar.gz`,
    bin: 'cccc',
    sha256,
  }),
)

const STRUCTURE_LINT_TOOLS: readonly NativeTool[] = Object.entries(STRUCTURE_LINT_ARCHIVES).map(
  ([platform, sha256]) => ({
    name: 'structure-lint',
    version: STRUCTURE_LINT_VERSION,
    platform,
    url: `https://github.com/ShaulLavo/standards/releases/download/structure-lint-v${STRUCTURE_LINT_VERSION}/structure-lint_${STRUCTURE_LINT_VERSION}_${platform}.tar.gz`,
    bin: 'structure-lint',
    sha256,
  }),
)

const CARGO_MACHETE_TOOLS: readonly NativeTool[] = Object.entries(CARGO_MACHETE_ARCHIVES).map(
  ([platform, [target, sha256]]) => ({
    name: 'cargo-machete',
    version: CARGO_MACHETE_VERSION,
    platform,
    url: `https://github.com/bnjbvr/cargo-machete/releases/download/v${CARGO_MACHETE_VERSION}/cargo-machete-v${CARGO_MACHETE_VERSION}-${target}.tar.gz`,
    bin: `cargo-machete-v${CARGO_MACHETE_VERSION}-${target}/cargo-machete`,
    sha256,
  }),
)

export const NATIVE_TOOLS: readonly NativeTool[] = ACTIONLINT_TOOLS.concat(
  CCCC_TOOLS,
  STRUCTURE_LINT_TOOLS,
  CARGO_MACHETE_TOOLS,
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
