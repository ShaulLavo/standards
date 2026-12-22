import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  runPublish,
  verifyNpmVersion,
  type CommandExecution,
  type CommandRunner,
} from '../../actions/release/src/publish.ts'
import type { RetryPolicy } from '../../actions/release/src/types.ts'
import {
  attestationsPath,
  buildPackageFixture,
  FAST_RETRY_POLICY,
  makeRegistryMetadata,
  makeSlsaAttestationResponse,
  metadataPath,
  OTHER_COMMIT,
  startTestHttpServer,
  tarballPath,
  TEST_COMMIT,
  TEST_REPO,
  toExpectedPackages,
  writeArtifactFixture,
  type BuiltPackageFixture,
  type HttpTestServer,
} from './release-helpers.ts'

const scratch = mkdtempSync(join(tmpdir(), 'standards-release-publish-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

let artifactCounter = 0
function createArtifactDir(packages: readonly BuiltPackageFixture[]): {
  readonly dir: string
  readonly manifestSha256: string
} {
  artifactCounter += 1
  const dir = join(scratch, `artifact-${artifactCounter}`)
  const { manifestSha256 } = writeArtifactFixture(dir, packages)
  return { dir, manifestSha256 }
}

function countingRunner(
  options: {
    readonly onVersion?: (execution: CommandExecution) => void
    readonly onPublish?: (execution: CommandExecution) => void
  } = {},
): {
  readonly runner: CommandRunner
  readonly count: () => number
} {
  let publishes = 0
  return {
    runner: (execution) => {
      if (execution.args[0] === '--version') {
        options.onVersion?.(execution)
        return { exitCode: 0, stdout: '11.9.0\n', stderr: '' }
      }
      publishes += 1
      options.onPublish?.(execution)
      return { exitCode: 0, stdout: '+ published\n', stderr: '' }
    },
    count: () => publishes,
  }
}

function failingPublish(diagnostic: string): CommandRunner {
  const notices = 'npm notice 1.0kB example-package-file.ts\n'.repeat(200)
  return ({ args }) => {
    if (args[0] === '--version') return { exitCode: 0, stdout: '11.21.3\n', stderr: '' }
    return { exitCode: 1, stdout: 'private stdout', stderr: notices + diagnostic }
  }
}

function invokePublish(
  packages: readonly BuiltPackageFixture[],
  options: {
    readonly registryOrigin: string
    readonly runCommand: CommandRunner
    readonly retryPolicy?: RetryPolicy
    readonly npmToken?: string
    readonly expectedManifestSha256?: string
    readonly baseEnv?: Readonly<Record<string, string | undefined>>
  },
) {
  const artifact = createArtifactDir(packages)
  return runPublish(
    {
      artifactDir: artifact.dir,
      expectedManifestSha256: options.expectedManifestSha256 ?? artifact.manifestSha256,
      expectedPackagesJson: JSON.stringify(toExpectedPackages(packages)),
      expectedCommit: TEST_COMMIT,
      expectedRepository: TEST_REPO,
      npmToken: options.npmToken,
    },
    {
      registry: {
        registryOrigin: options.registryOrigin,
        retryPolicy: options.retryPolicy ?? FAST_RETRY_POLICY,
      },
      runCommand: options.runCommand,
      baseEnv: options.baseEnv,
    },
  )
}

interface PackageRegistryOptions {
  readonly serveAttestations: boolean
  readonly commit?: string
  readonly lagOnce?: boolean
  readonly counters?: { tarballHits: number; attestationHits: number }
}

function respondSinglePackageRegistry(
  origin: string,
  pkg: BuiltPackageFixture,
  options: PackageRegistryOptions,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  if (req.url === metadataPath(origin, pkg)) {
    res.statusCode = 200
    res.end(JSON.stringify(makeRegistryMetadata(origin, pkg)))
    return
  }
  if (req.url === tarballPath(origin, pkg)) {
    const hit = options.counters ? (options.counters.tarballHits += 1) : 2
    const lagging = options.lagOnce === true && hit === 1
    res.statusCode = lagging ? 404 : 200
    res.end(lagging ? 'lagging' : pkg.bytes)
    return
  }
  if (options.serveAttestations && req.url === attestationsPath(pkg)) {
    const hit = options.counters ? (options.counters.attestationHits += 1) : 2
    const lagging = options.lagOnce === true && hit === 1
    res.statusCode = lagging ? 404 : 200
    res.end(
      lagging
        ? 'lagging'
        : JSON.stringify(makeSlsaAttestationResponse(pkg, { commit: options.commit })),
    )
    return
  }
  res.statusCode = 404
  res.end('Not found')
}

async function startPackageRegistry(
  pkg: BuiltPackageFixture,
  options: PackageRegistryOptions,
): Promise<HttpTestServer> {
  const server = await startTestHttpServer((req, res) => {
    respondSinglePackageRegistry(server.origin, pkg, options, req, res)
  })
  return server
}

test.each([
  [
    'E403, HTTP 403',
    'npm error code E403\nnpm error 403 Forbidden - PUT https://example.invalid/private',
  ],
  ['ENEEDAUTH', 'npm error code ENEEDAUTH\nnpm error need auth'],
  [
    'E503, HTTP 503',
    'npm error code E503\nnpm error 503 Service Unavailable - PUT https://example.invalid/private',
  ],
  [
    'CA_CREATE_SIGNING_CERTIFICATE_ERROR',
    'npm error code CA_CREATE_SIGNING_CERTIFICATE_ERROR\nnpm error error creating signing certificate',
  ],
  ['FETCH_ERROR', 'npm error code FETCH_ERROR\nnpm error network timeout'],
  [
    'the version is lower than the published latest version',
    'npm error Cannot implicitly apply the "latest" tag because previously published version 1.1.0 is higher than the new version 1.0.2.',
  ],
  [
    'the version is already published',
    'npm error You cannot publish over the previously published versions: 1.0.2.',
  ],
  [
    'no recognized npm error code or HTTP status',
    'npm error code EUNRECOGNIZED_PRIVATE_VALUE\nnpm error private details',
  ],
])('reports only %s after a long npm file listing', async (summary, diagnostic) => {
  const pkg = buildPackageFixture({ name: '@acme/pkg-a', version: '1.0.2' })
  const server = await startTestHttpServer((_req, res) => {
    res.statusCode = 404
    res.end('Not found')
  })
  try {
    await expect(
      invokePublish([pkg], {
        registryOrigin: server.origin,
        runCommand: failingPublish(diagnostic),
      }),
    ).rejects.toMatchObject({
      message: `npm publish failed for @acme/pkg-a@1.0.2 (exit 1): ${summary}`,
    })
  } finally {
    await server.close()
  }
})

describe('release-publish', () => {
  test('rejects npm versions below 11.5.1 and malformed versions', () => {
    const fakeRunner =
      (stdout: string, exitCode = 0): CommandRunner =>
      () => ({
        exitCode,
        stdout,
        stderr: '',
      })
    expect(verifyNpmVersion('npm', fakeRunner('11.5.1\n'), {})).toBe('11.5.1')
    expect(verifyNpmVersion('npm', fakeRunner('11.21.3\n'), {})).toBe('11.21.3')
    expect(() => verifyNpmVersion('npm', fakeRunner('11.5.0\n'), {})).toThrow(
      /below the required minimum/,
    )
    expect(() => verifyNpmVersion('npm', fakeRunner('10.9.2\n'), {})).toThrow(
      /below the required minimum/,
    )
    expect(() => verifyNpmVersion('npm', fakeRunner('not-a-version\n'), {})).toThrow(
      /Unrecognized npm version/,
    )
    expect(() => verifyNpmVersion('npm', fakeRunner('', 1), {})).toThrow(
      /Failed to inspect npm version/,
    )
  })

  test('validates all archives before publishing in plan order with isolated OIDC environment and cleanup', async () => {
    const pkgA = buildPackageFixture({
      name: '@acme/pkg-a',
      version: '1.0.1',
      directory: 'packages/pkg-a',
      requireGitHead: true,
      publishConfig: { access: 'public', provenance: true },
    })
    const pkgB = buildPackageFixture({
      name: '@acme/pkg-b',
      version: '1.0.1',
      directory: 'packages/pkg-b',
      requireGitHead: false,
      extraManifestFields: {
        scripts: {
          prepublishOnly: 'exit 99',
          prepare: 'exit 99',
          postpublish: 'exit 99',
        },
      },
    })
    const server = await startTestHttpServer((_req, res) => {
      res.statusCode = 404
      res.end('Not found')
    })
    let versionCall: CommandExecution | undefined
    const publishCalls: CommandExecution[] = []
    let capturedUserConfigPath = ''
    let capturedUserConfigMode = 0
    let capturedUserConfigBody = ''
    let capturedCwdContents: string[] = []
    const { runner } = countingRunner({
      onVersion: (execution) => {
        versionCall = execution
      },
      onPublish: (execution) => {
        publishCalls.push(execution)
        capturedUserConfigPath = execution.env.NPM_CONFIG_USERCONFIG ?? ''
        capturedUserConfigMode = statSync(capturedUserConfigPath).mode & 0o777
        capturedUserConfigBody = readFileSync(capturedUserConfigPath, 'utf8')
        capturedCwdContents = readdirSync(execution.cwd)
      },
    })

    try {
      const published = await invokePublish([pkgA, pkgB], {
        registryOrigin: server.origin,
        runCommand: runner,
        baseEnv: {
          PATH: process.env.PATH,
          NODE_AUTH_TOKEN: 'leaked-ambient-token',
          NPM_CONFIG_REGISTRY: 'https://evil.example/',
          npm_config_userconfig: '/tmp/ambient-npmrc',
        },
      })

      expect(versionCall?.cwd).toBe(publishCalls[0]?.cwd)
      expect(versionCall?.env.NODE_AUTH_TOKEN).toBeUndefined()
      expect(versionCall?.env.npm_config_userconfig).toBeUndefined()
      expect(versionCall?.env.NPM_CONFIG_USERCONFIG).toBe(capturedUserConfigPath)
      expect(publishCalls).toHaveLength(2)
      expect(publishCalls[0]?.args[0]).toBe('publish')
      expect(publishCalls[0]?.args[1]).toEndWith(pkgA.tarball)
      expect(publishCalls[0]?.args.slice(2)).toEqual([
        '--registry',
        `${server.origin}/`,
        '--provenance',
        '--access',
        'public',
        '--ignore-scripts',
      ])
      expect(publishCalls[1]?.args[1]).toEndWith(pkgB.tarball)
      expect(capturedCwdContents).toEqual([])
      expect(capturedUserConfigMode).toBe(0o600)
      expect(capturedUserConfigBody).toBe('')
      expect(publishCalls[0]?.env.NODE_AUTH_TOKEN).toBeUndefined()
      expect(publishCalls[0]?.env.npm_config_userconfig).toBeUndefined()
      expect(publishCalls[0]?.env.NPM_CONFIG_REGISTRY).toBe(`${server.origin}/`)
      expect(publishCalls[0]?.env.NPM_CONFIG_IGNORE_SCRIPTS).toBe('true')
      expect(existsSync(capturedUserConfigPath)).toBe(false)
      expect(published).toEqual([
        {
          name: pkgA.name,
          version: pkgA.version,
          tarball: pkgA.tarball,
          sha256: pkgA.sha256,
          sha512: pkgA.sha512,
          integrity: pkgA.integrity,
          skipped: false,
          requireGitHead: true,
        },
        {
          name: pkgB.name,
          version: pkgB.version,
          tarball: pkgB.tarball,
          sha256: pkgB.sha256,
          sha512: pkgB.sha512,
          integrity: pkgB.integrity,
          skipped: false,
          requireGitHead: false,
        },
      ])
    } finally {
      await server.close()
    }
  })

  test('defers writing 0600 registry-scoped npmrc token until publish and cleans it up on failure', async () => {
    const pkg = buildPackageFixture({ name: '@acme/pkg-a', version: '1.0.2' })
    const server = await startTestHttpServer((_req, res) => {
      res.statusCode = 404
      res.end('Not found')
    })
    let versionConfigContent = 'unset'
    let observedConfigPath = ''
    let observedConfigContent = ''
    let observedMode = 0
    let publishAttempts = 0
    const runner: CommandRunner = (execution) => {
      if (execution.args[0] === '--version') {
        versionConfigContent = readFileSync(execution.env.NPM_CONFIG_USERCONFIG ?? '', 'utf8')
        return { exitCode: 0, stdout: '11.8.0\n', stderr: '' }
      }
      publishAttempts += 1
      observedConfigPath = execution.env.NPM_CONFIG_USERCONFIG ?? ''
      observedMode = statSync(observedConfigPath).mode & 0o777
      observedConfigContent = readFileSync(observedConfigPath, 'utf8')
      return { exitCode: 1, stdout: '', stderr: 'E401 unauthorized' }
    }
    try {
      await expect(
        invokePublish([pkg], {
          registryOrigin: server.origin,
          runCommand: runner,
          npmToken: 'npm_secret_value',
        }),
      ).rejects.toThrow(/npm publish failed/)
      // Token is not written during --version / validation, only right before publish.
      expect(versionConfigContent).toBe('')
      expect(publishAttempts).toBe(1)
      expect(observedMode).toBe(0o600)
      expect(observedConfigContent).toBe(
        `//${new URL(server.origin).host}/:_authToken=npm_secret_value\n`,
      )
      expect(existsSync(observedConfigPath)).toBe(false)

      await expect(
        invokePublish([pkg], {
          registryOrigin: server.origin,
          runCommand: runner,
          npmToken: 'bad\ntoken',
        }),
      ).rejects.toThrow(/newline/)
    } finally {
      await server.close()
    }
  })

  test('handles partial publication and HTTP 200 registry lag retries before publishing only missing packages', async () => {
    const pkgA = buildPackageFixture({
      name: '@acme/pkg-a',
      version: '2.0.1',
      requireGitHead: true,
    })
    const pkgB = buildPackageFixture({
      name: '@acme/pkg-b',
      version: '2.0.1',
      requireGitHead: false,
    })
    const counters = { tarballHits: 0, attestationHits: 0 }
    const server = await startPackageRegistry(pkgA, {
      serveAttestations: true,
      lagOnce: true,
      counters,
    })
    const publishedArgs: string[][] = []
    const { runner } = countingRunner({
      onPublish: (execution) => {
        publishedArgs.push(execution.args.slice())
      },
    })
    try {
      const result = await invokePublish([pkgA, pkgB], {
        registryOrigin: server.origin,
        runCommand: runner,
      })
      expect(counters.tarballHits).toBe(3)
      expect(counters.attestationHits).toBe(2)
      expect(publishedArgs).toHaveLength(1)
      expect(publishedArgs[0]?.[1]).toEndWith(pkgB.tarball)
      expect(result.map((entry) => ({ name: entry.name, skipped: entry.skipped }))).toEqual([
        { name: '@acme/pkg-a', skipped: true },
        { name: '@acme/pkg-b', skipped: false },
      ])
    } finally {
      await server.close()
    }
  })

  test('skips all writes and still returns validated output when every package is already verified on npm', async () => {
    const pkg = buildPackageFixture({ name: '@acme/pkg-a', version: '3.0.1' })
    const server = await startPackageRegistry(pkg, { serveAttestations: true })
    const tracker = countingRunner()
    try {
      const result = await invokePublish([pkg], {
        registryOrigin: server.origin,
        runCommand: tracker.runner,
        npmToken: 'unused-when-skipped',
      })
      expect(tracker.count()).toBe(0)
      expect(result).toHaveLength(1)
      expect(result[0]?.skipped).toBe(true)
      expect(result[0]?.integrity).toBe(pkg.integrity)
    } finally {
      await server.close()
    }
  })

  test('fails closed with zero writes when HTTP 200 preflight retry budget expires on missing attestations', async () => {
    const pkg = buildPackageFixture({ name: '@acme/pkg-a', version: '3.0.2' })
    const server = await startPackageRegistry(pkg, { serveAttestations: false })
    const tracker = countingRunner()
    try {
      await expect(
        invokePublish([pkg], {
          registryOrigin: server.origin,
          runCommand: tracker.runner,
          retryPolicy: { timeoutMs: 40, initialDelayMs: 10, maxDelayMs: 15, requestTimeoutMs: 500 },
        }),
      ).rejects.toThrow(/Timed out waiting for npm registry verification/)
      expect(tracker.count()).toBe(0)
    } finally {
      await server.close()
    }
  })

  test('executes zero npm publishes when any package fails preflight or tarball validation', async () => {
    const pkgA = buildPackageFixture({ name: '@acme/pkg-a', version: '4.0.1' })
    const pkgB = buildPackageFixture({
      name: '@acme/pkg-b',
      version: '4.0.1',
      requireGitHead: true,
    })
    const tracker = countingRunner()

    const mismatchServer = await startPackageRegistry(pkgB, {
      serveAttestations: true,
      commit: OTHER_COMMIT,
    })
    try {
      await expect(
        invokePublish([pkgA, pkgB], {
          registryOrigin: mismatchServer.origin,
          runCommand: tracker.runner,
        }),
      ).rejects.toThrow(/provenance gitCommit/)
      expect(tracker.count()).toBe(0)
    } finally {
      await mismatchServer.close()
    }

    const errorServer = await startTestHttpServer((req, res) => {
      const isPkgB = req.url === metadataPath(errorServer.origin, pkgB)
      res.statusCode = isPkgB ? 500 : 404
      res.end(isPkgB ? 'internal error' : 'Not found')
    })
    try {
      await expect(
        invokePublish([pkgA, pkgB], {
          registryOrigin: errorServer.origin,
          runCommand: tracker.runner,
        }),
      ).rejects.toThrow(/HTTP 500/)
      expect(tracker.count()).toBe(0)
    } finally {
      await errorServer.close()
    }

    const unsafePkgB = buildPackageFixture({
      name: '@acme/pkg-b',
      version: '4.0.1',
      publishConfig: { registry: 'https://rogue.example/' },
    })
    await expect(
      invokePublish([pkgA, unsafePkgB], {
        registryOrigin: 'http://127.0.0.1:9',
        runCommand: tracker.runner,
      }),
    ).rejects.toThrow(/publishConfig/)
    expect(tracker.count()).toBe(0)
  })

  test('rejects missing, malformed, or mismatched expected-manifest-sha256 with zero npm publishes', async () => {
    const pkg = buildPackageFixture({ name: '@acme/pkg-a', version: '5.0.0' })
    const tracker = countingRunner()

    for (const badDigest of ['', 'not-a-sha256', 'A'.repeat(64)]) {
      await expect(
        invokePublish([pkg], {
          registryOrigin: 'http://127.0.0.1:9',
          runCommand: tracker.runner,
          expectedManifestSha256: badDigest,
        }),
      ).rejects.toThrow(/expected-manifest-sha256/)
    }

    await expect(
      invokePublish([pkg], {
        registryOrigin: 'http://127.0.0.1:9',
        runCommand: tracker.runner,
        expectedManifestSha256: '0'.repeat(64),
      }),
    ).rejects.toThrow(/does not match expected-manifest-sha256/)
    expect(tracker.count()).toBe(0)
  })
})
