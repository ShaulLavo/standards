import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { GateError } from '../gate.ts'
import { runProcess } from '../package.ts'
import {
  type LocalSkillEntry,
  type SkillsManifest,
  type UpstreamSkillEntry,
  type UpstreamSource,
} from './manifest.ts'

export interface InstallSkillsInput {
  readonly manifest: SkillsManifest
  readonly localSkillsDir: string
  readonly repoRoot: string
  readonly destDir: string
  readonly upstreamDirs: Readonly<Record<string, string>>
  readonly defaultUpstreamDir: string | undefined
  readonly force: boolean
}

export interface InstallSkillsResult {
  readonly localCount: number
  readonly upstreamCount: number
  readonly destDir: string
}

/** Installs local and pinned upstream skills cleanly and atomically into `destDir`. */
export async function installSkills(input: InstallSkillsInput): Promise<InstallSkillsResult> {
  const destDir = resolve(input.destDir)
  checkDestination(destDir, input.force)

  const tempWork = mkdtempSync(join(tmpdir(), 'standards-skills-fetch-'))
  mkdirSync(dirname(destDir), { recursive: true })
  const stagingDir = mkdtempSync(join(dirname(destDir), '.standards-skills-install-'))
  try {
    const localSkills = input.manifest.skills.filter(
      (skill): skill is LocalSkillEntry => skill.origin === 'local',
    )
    const upstreamSkills = input.manifest.skills.filter(
      (skill): skill is UpstreamSkillEntry => skill.origin === 'upstream',
    )
    const resolvedUpstreams = await resolveUpstreamCheckouts(
      input.manifest.sources,
      upstreamSkills,
      input.upstreamDirs,
      input.defaultUpstreamDir,
      tempWork,
    )
    copyLocalSkills(localSkills, input.localSkillsDir, input.repoRoot, stagingDir)
    copyUpstreamSkills(upstreamSkills, input.manifest.sources, resolvedUpstreams, stagingDir)
    commitStaging(stagingDir, destDir, input.force)
    return { localCount: localSkills.length, upstreamCount: upstreamSkills.length, destDir }
  } finally {
    rmSync(tempWork, { recursive: true, force: true })
    rmSync(stagingDir, { recursive: true, force: true })
  }
}

function checkDestination(destDir: string, force: boolean): void {
  if (!existsSync(destDir)) return
  if (!statSync(destDir).isDirectory()) {
    throw new GateError(`${destDir} exists and is not a directory.`)
  }
  if (!force && readdirSync(destDir).length > 0) {
    throw new GateError(`${destDir} is not empty. Pass --force to replace it.`)
  }
}

async function resolveUpstreamCheckouts(
  sources: Readonly<Record<string, UpstreamSource>>,
  upstreamSkills: readonly UpstreamSkillEntry[],
  upstreamDirs: Readonly<Record<string, string>>,
  defaultUpstreamDir: string | undefined,
  tempWork: string,
): Promise<Record<string, string>> {
  const needed = new Set(upstreamSkills.map((skill) => skill.source))
  const resolved: Record<string, string> = {}
  for (const sourceId of needed) {
    const source = sources[sourceId]
    if (!source) throw new GateError(`missing upstream source "${sourceId}".`)
    const override = upstreamDirs[sourceId] ?? defaultUpstreamDir
    resolved[sourceId] = override
      ? await verifyLocalUpstreamCheckout(source, resolve(override))
      : await fetchPinnedUpstream(source, join(tempWork, sourceId))
  }
  return resolved
}

async function verifyLocalUpstreamCheckout(source: UpstreamSource, dir: string): Promise<string> {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new GateError(`upstream directory for "${source.id}" does not exist: ${dir}.`)
  }
  const head = await runProcess('git', 'git', ['rev-parse', 'HEAD'], dir)
  if (head.exitCode !== 0) {
    throw new GateError(
      `upstream directory ${dir} for "${source.id}" is not a Git repository at commit ${source.commit}.`,
    )
  }
  const actual = head.stdout.trim()
  if (actual !== source.commit) {
    throw new GateError(
      `upstream "${source.id}" at ${dir} is at commit ${actual}, expected pinned commit ${source.commit}.`,
    )
  }
  return dir
}

async function fetchPinnedUpstream(source: UpstreamSource, checkoutDir: string): Promise<string> {
  mkdirSync(checkoutDir, { recursive: true })
  await mustGit(checkoutDir, ['init', '-q'])
  await mustGit(checkoutDir, ['remote', 'add', 'origin', source.repository])
  await mustGit(checkoutDir, ['fetch', '--depth', '1', 'origin', source.commit])
  await mustGit(checkoutDir, ['checkout', '-q', '--detach', 'FETCH_HEAD'])
  const head = await mustGit(checkoutDir, ['rev-parse', 'HEAD'])
  const actual = head.trim()
  if (actual !== source.commit) {
    throw new GateError(
      `fetched "${source.id}" at ${actual}, expected pinned commit ${source.commit}.`,
    )
  }
  return checkoutDir
}

async function mustGit(cwd: string, args: readonly string[]): Promise<string> {
  const run = await runProcess('git', 'git', args, cwd)
  if (run.exitCode !== 0) {
    throw new GateError(`git ${args.join(' ')} failed:\n${(run.stderr + run.stdout).trim()}`)
  }
  return run.stdout
}

function copyLocalSkills(
  skills: readonly LocalSkillEntry[],
  localSkillsDir: string,
  repoRoot: string,
  stagingDir: string,
): void {
  const repoLicense = join(repoRoot, 'LICENSE')
  for (const skill of skills) {
    const src = join(localSkillsDir, skill.name)
    if (!existsSync(join(src, 'SKILL.md'))) {
      throw new GateError(`local skill "${skill.name}" is missing SKILL.md at ${src}.`)
    }
    const dest = join(stagingDir, skill.name)
    cpSync(src, dest, { recursive: true })
    if (!existsSync(join(dest, 'LICENSE')) && existsSync(repoLicense)) {
      copyFileSync(repoLicense, join(dest, 'LICENSE'))
    }
  }
}

function copyUpstreamSkills(
  skills: readonly UpstreamSkillEntry[],
  sources: Readonly<Record<string, UpstreamSource>>,
  resolvedUpstreams: Readonly<Record<string, string>>,
  stagingDir: string,
): void {
  for (const skill of skills) {
    const source = sources[skill.source]
    const checkout = resolvedUpstreams[skill.source]
    if (!source || !checkout) {
      throw new GateError(`unresolved upstream source "${skill.source}" for skill "${skill.name}".`)
    }
    const src = join(checkout, skill.path)
    if (!existsSync(join(src, 'SKILL.md'))) {
      throw new GateError(
        `upstream skill "${skill.name}" is missing SKILL.md at ${src} (source "${source.id}" @ ${source.commit}).`,
      )
    }
    const licenseFile = join(checkout, source.licensePath)
    if (!existsSync(licenseFile)) {
      throw new GateError(
        `upstream source "${source.id}" is missing license file at ${licenseFile}.`,
      )
    }
    const dest = join(stagingDir, skill.name)
    cpSync(src, dest, { recursive: true })
    if (!existsSync(join(dest, 'LICENSE'))) {
      copyFileSync(licenseFile, join(dest, 'LICENSE'))
    }
  }
}

function commitStaging(stagingDir: string, destDir: string, force: boolean): void {
  if (existsSync(destDir)) {
    if (force) rmSync(destDir, { recursive: true, force: true })
    else rmdirSync(destDir)
  }
  renameSync(stagingDir, destDir)
}
