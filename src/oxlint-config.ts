import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { GateError } from './gate.ts'
import { readRecord } from './files.ts'
import { PACKAGE_ROOT, presetPath } from './package.ts'

export const OXLINT_CONFIG = '.oxlintrc.json'
const EXTENDS_HINT = './node_modules/@shaulavo/standards/config/oxlint/base.json'

export interface LoadedConfig {
  /** Real path, so a config reached through a symlinked install compares equal to the shipped preset. */
  readonly path: string
  readonly data: Record<string, unknown>
  /** True for files the consumer owns, false for the presets this package ships. */
  readonly local: boolean
}

/** The config in `dir` and everything it extends, depth first. Fails when the config is missing. */
export function oxlintChain(dir: string): LoadedConfig[] {
  const path = join(dir, OXLINT_CONFIG)
  if (!existsSync(path)) {
    throw new GateError(
      `missing ${OXLINT_CONFIG} in ${dir}. Create it with "extends": ["${EXTENDS_HINT}"].`,
    )
  }
  return load(realpathSync(path), new Set())
}

export function reaches(chain: readonly LoadedConfig[], preset: 'base' | 'react'): boolean {
  const target = realpathSync(presetPath('oxlint', `${preset}.json`))
  return chain.some((config) => config.path === target)
}

/** Fails unless the chain reaches the shared base preset. */
export function requireBase(chain: readonly LoadedConfig[], dir: string): void {
  if (reaches(chain, 'base')) return
  throw new GateError(
    `${relative(dir, chain[0]?.path ?? dir) || OXLINT_CONFIG} does not extend the shared base. Add "${EXTENDS_HINT}" to its "extends".`,
  )
}

function load(path: string, seen: Set<string>): LoadedConfig[] {
  if (seen.has(path)) return []
  seen.add(path)
  const data = readRecord(path)
  const own = { path, data, local: !isShipped(path) }
  return [own].concat(extendsOf(data, path).flatMap((next) => load(next, seen)))
}

function extendsOf(data: Record<string, unknown>, path: string): string[] {
  const entries = data.extends
  if (entries === undefined) return []
  if (!Array.isArray(entries) || !entries.every((entry) => typeof entry === 'string')) {
    throw new GateError(`${path}: "extends" must be a list of relative paths.`)
  }
  return entries.map((entry) => {
    const target = resolve(dirname(path), entry)
    if (!existsSync(target))
      throw new GateError(`${path} extends ${entry}, which does not exist (${target}).`)
    return realpathSync(target)
  })
}

function isShipped(path: string): boolean {
  return path.startsWith(realpathSync(join(PACKAGE_ROOT, 'config')) + sep)
}
