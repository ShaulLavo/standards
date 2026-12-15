import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dir, '..')
const RELEASE_SRC = join(REPO_ROOT, 'actions/release/src')
export const DEFAULT_ACTIONS_DIST = join(REPO_ROOT, 'actions/release/dist')

export interface ActionBundleTarget {
  readonly entry: string
  readonly output: string
}

export const ACTION_BUNDLE_TARGETS: readonly ActionBundleTarget[] = [
  { entry: join(RELEASE_SRC, 'publish-entry.ts'), output: 'publish.mjs' },
  { entry: join(RELEASE_SRC, 'tag-entry.ts'), output: 'tag.mjs' },
]

export async function buildReleaseActions(outDir = DEFAULT_ACTIONS_DIST): Promise<void> {
  mkdirSync(outDir, { recursive: true })
  for (const target of ACTION_BUNDLE_TARGETS) {
    const result = await Bun.build({
      entrypoints: [target.entry],
      target: 'node',
      format: 'esm',
      splitting: false,
      minify: { whitespace: true, syntax: true, identifiers: false },
      sourcemap: 'none',
    })
    if (!result.success) {
      const details = result.logs.map((entry) => entry.message).join('\n')
      throw new Error(`Failed to build ${target.output}:\n${details}`)
    }
    const artifact = result.outputs[0]
    if (result.outputs.length !== 1 || artifact === undefined) {
      throw new Error(
        `Expected a single bundle artifact for ${target.output}, got ${result.outputs.length}.`,
      )
    }
    const content = await artifact.text()
    writeFileSync(join(outDir, target.output), content, 'utf8')
  }
}

if (import.meta.main) {
  await buildReleaseActions()
}
