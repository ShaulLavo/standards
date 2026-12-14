import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ArtifactClient } from '@actions/artifact'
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

const VALID_ARTIFACT_DIGEST = `sha256:${'1'.repeat(64)}`

function makeArtifactClient(
  packages: readonly BuiltPackageFixture[],
  options: { readonly artifactId?: number; readonly digestMismatch?: boolean } = {},
): Pick<ArtifactClient, 'listArtifacts' | 'downloadArtifact'> {
  const artifactId = options.artifactId ?? 77
  return {
    listArtifacts: async () => ({
      artifacts: [
        {
          id: artifactId,
          name: 'release-pack',
          size: 1024,
          digest: VALID_ARTIFACT_DIGEST,
        },
      ],
    }),
    downloadArtifact: async (id, downloadOpts) => {
      expect(id).toBe(artifactId)
      expect(downloadOpts?.expectedHash).toBe(VALID_ARTIFACT_DIGEST)
      const target = downloadOpts?.path
      if (!target) throw new Error('Missing download path')
      writeArtifactFixture(target, packages)
      return { downloadPath: target, digestMismatch: options.digestMismatch ?? false }
    },
  }
}

function countingRunner(onPublish?: (execution: CommandExecution) => void): {
  readonly runner: CommandRunner
  readonly count: () => number
} {
  let publishes = 0
  return {
    runner: (execution) => {
      if (execution.args[0] === '--version') {
        return { exitCode: 0, stdout: '11.9.0\n', stderr: '' }
      }
      publishes += 1
      onPublish?.(execution)
      return { exitCode: 0, stdout: '+ published\n', stderr: '' }
    },
    count: () => publishes,
  }
}

function invokePublish(
  packages: readonly BuiltPackageFixture[],
  options: {
    readonly registryOrigin: string
    readonly runCommand: CommandRunner
    readonly retryPolicy?: RetryPolicy
    readonly npmToken?: string
    readonly baseEnv?: Readonly<Record<string, string | undefined>>
  },
) {
  return runPublish(
    {
      artifactId: '77',
      expectedPackagesJson: JSON.stringify(toExpectedPackages(packages)),
      expectedCommit: TEST_COMMIT,
      expectedRepository: TEST_REPO,
      npmToken: options.npmToken,
    },
    {
      artifactClient: makeArtifactClient(packages),
      registry: {
        registryOrigin: options.registryOrigin,
        retryPolicy: options.retryPolicy ?? FAST_RETRY_POLICY,
      },
      runCommand: options.runCommand,
      baseEnv: options.baseEnv,
    },
  )
}

async function startPackageRegistry(
  pkg: BuiltPackageFixture,
  options: { readonly serveAttestations: boolean; readonly commit?: string },
): Promise<HttpTestServer> {
  const server = await startTestHttpServer((req, res) => {
    if (req.url === metadataPath(server.origin, pkg)) {
      res.statusCode = 200
      res.end(JSON.stringify(makeRegistryMetadata(server.origin, pkg)))
      return
    }
    if (req.url === tarballPath(server.origin, pkg)) {
      res.statusCode = 200
      res.end(pkg.bytes)
      return
    }
    if (options.serveAttestations && req.url === attestationsPath(pkg)) {
      res.statusCode = 200
      res.end(JSON.stringify(makeSlsaAttestationResponse(pkg, { commit: options.commit })))
      return
    }
    res.statusCode = 404
    res.end('Not found')
  })
  return server
}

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
    const publishCalls: CommandExecution[] = []
    let capturedUserConfigPath = ''
    let capturedUserConfigMode = 0
    let capturedUserConfigBody = ''
    let capturedCwdContents: string[] = []
    const { runner } = countingRunner((execution) => {
      publishCalls.push(execution)
      capturedUserConfigPath = execution.env.NPM_CONFIG_USERCONFIG ?? ''
      capturedUserConfigMode = statSync(capturedUserConfigPath).mode & 0o777
      capturedUserConfigBody = readFileSync(capturedUserConfigPath, 'utf8')
      capturedCwdContents = readdirSync(execution.cwd)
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

  test('writes 0600 temp registry-scoped npmrc only when npm-token is set and cleans it up even on failure', async () => {
    const pkg = buildPackageFixture({ name: '@acme/pkg-a', version: '1.0.2' })
    const server = await startTestHttpServer((_req, res) => {
      res.statusCode = 404
      res.end('Not found')
    })
    let observedConfigPath = ''
    let observedConfigContent = ''
    let observedMode = 0
    let publishAttempts = 0
    const runner: CommandRunner = (execution) => {
      if (execution.args[0] === '--version') {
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
      // Never retries or downgrades auth on failure.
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
    let tarballHits = 0
    let attestationHits = 0
    const server = await startTestHttpServer((req, res) => {
      if (req.url === metadataPath(server.origin, pkgA)) {
        res.statusCode = 200
        res.end(JSON.stringify(makeRegistryMetadata(server.origin, pkgA)))
        return
      }
      if (req.url === tarballPath(server.origin, pkgA)) {
        tarballHits += 1
        res.statusCode = tarballHits === 1 ? 404 : 200
        res.end(tarballHits === 1 ? 'lagging' : pkgA.bytes)
        return
      }
      if (req.url === attestationsPath(pkgA)) {
        attestationHits += 1
        res.statusCode = attestationHits === 1 ? 404 : 200
        res.end(
          attestationHits === 1 ? 'lagging' : JSON.stringify(makeSlsaAttestationResponse(pkgA)),
        )
        return
      }
      res.statusCode = 404
      res.end('Not found')
    })
    const publishedArgs: string[][] = []
    const { runner } = countingRunner((execution) => {
      publishedArgs.push(execution.args.slice())
    })
    try {
      const result = await invokePublish([pkgA, pkgB], {
        registryOrigin: server.origin,
        runCommand: runner,
      })
      expect(tarballHits).toBe(3)
      expect(attestationHits).toBe(2)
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
      if (req.url === metadataPath(errorServer.origin, pkgB)) {
        res.statusCode = 500
        res.end('internal error')
        return
      }
      res.statusCode = 404
      res.end('Not found')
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
})
