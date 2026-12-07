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

const CCCC_VERSION = '1.10.2'
// From moznion/cccc v1.10.2 release assets.
const CCCC_ARCHIVES: Readonly<Record<string, readonly [string, string]>> = {
  'linux-x64': [
    'x86_64-unknown-linux-musl',
    'acb6affdb32aadb5ed99e9fabb93bde07e1ada88b9040fd8e199b8aa85d5ab3a',
  ],
  'linux-arm64': [
    'aarch64-unknown-linux-musl',
    '6c69475ddbc5bcde34d22ea6d44c724668581b72980a0281c60408e4019c34c4',
  ],
  'darwin-x64': [
    'x86_64-apple-darwin',
    '26bc81e20ca7dbcbded1ec8846b3df62f93a4d678d18291296af80421537619b',
  ],
  'darwin-arm64': [
    'aarch64-apple-darwin',
    'b4b4a3cedc74b6bb23bda7f07e6da2623ee7b233fdce316be7d3f9bb0909439f',
  ],
}

const STRUCTURE_LINT_VERSION = '0.1.2'
// From structure-lint-v0.1.2 SHA256SUMS in ShaulLavo/standards releases.
const STRUCTURE_LINT_ARCHIVES: Readonly<Record<string, string>> = {
  'linux-x64': '4d69fd021fe6de5fdeec6b7f2e45d8ba77a33319ee1591b0d093a52e3f02af01',
  'linux-arm64': '848ae67527b9552107b6b12421f63b3e4e6b00d6a28235495c6f667b7e55b988',
  'darwin-x64': 'a5393f7f31ec140052078037bf949a7abe62e9e7516ec256c216d82dd5013833',
  'darwin-arm64': '410a41be1f851dfc848053f449b2a61d45ac1aac96303089718f20bdc4163999',
}

export const CARGO_MACHETE_VERSION = '0.10.1'
// From bnjbvr/cargo-machete v0.10.1 release assets.
const CARGO_MACHETE_ARCHIVES: Readonly<Record<string, readonly [string, string]>> = {
  'linux-x64': [
    'x86_64-unknown-linux-musl',
    '785d381985140ffa172246d82089adeb7f2eb9c774d961c48f77a4494023afb5',
  ],
  'linux-arm64': [
    'aarch64-unknown-linux-musl',
    '32271da65eee1b52af60aad7ed34c0466d05b58988fbaeadda510bcef5765282',
  ],
  'darwin-x64': [
    'x86_64-apple-darwin',
    '19c7384d636a27032ff0b4695b67e79b75a366e5c0573b220bd12bc71b59b435',
  ],
  'darwin-arm64': [
    'aarch64-apple-darwin',
    '0659860970e26179d730d1a2e99fc6513e41fea122ad5451d7ae43234fc1ebab',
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
