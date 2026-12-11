import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { envSetting } from '../src/env.ts'

export const REPO_ROOT = resolve(import.meta.dir, '..')
const PINNED_COPIER = '9.19.1'

interface RunResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly output: string
}

/** Variables that make bun (`bun test`, oxlint) detect an AI agent session and change its output. */
const AGENT_ENV_KEYS: ReadonlySet<string> = new Set([
  'AGENT',
  'AI_AGENT',
  'CLAUDECODE',
  'CLAUDE_CODE',
  'CODEX_SANDBOX',
  'CODEX_THREAD_ID',
  'COPILOT_CLI',
  'CURSOR_AGENT',
  'GEMINI_CLI',
  'JUNIE_DATA',
  'JUNIE_SHIM_PATH',
  'OPENCODE',
  'REPL_ID',
])

function cleanEnvWithoutReport(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (key === 'STANDARDS_REPORT_DIR' || AGENT_ENV_KEYS.has(key) || value === undefined) continue
    env[key] = value
  }
  return env
}

export function runCmd(
  command: readonly string[],
  cwd: string,
  env?: Record<string, string>,
): RunResult {
  try {
    const result = Bun.spawnSync(command.slice(), {
      cwd,
      env: env ?? cleanEnvWithoutReport(process.env),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const stdout = result.stdout.toString()
    const stderr = result.stderr.toString()
    return { exitCode: result.exitCode, stdout, stderr, output: stdout + stderr }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 127, stdout: '', stderr: message, output: message }
  }
}

export async function runAsyncCmd(
  command: readonly string[],
  cwd: string,
  env?: Record<string, string>,
): Promise<RunResult> {
  const proc = Bun.spawn(command.slice(), {
    cwd,
    env: env ?? cleanEnvWithoutReport(process.env),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { exitCode, stdout, stderr, output: stdout + stderr }
}

/** Ensures Copier 9.19.1 is available and returns the directory containing its `copier` binary. */
export function ensureCopierBin(): string {
  const onPath = runCmd(['copier', '--version'], REPO_ROOT)
  if (onPath.exitCode === 0 && onPath.output.includes(PINNED_COPIER)) {
    const located = runCmd(['which', 'copier'], REPO_ROOT)
    if (located.exitCode === 0 && located.stdout.trim() !== '') {
      return dirname(located.stdout.trim())
    }
  }
  const cacheRoot = join(envSetting('XDG_CACHE_HOME') ?? join(homedir(), '.cache'), 'standards')
  const venvDir = join(cacheRoot, `copier-${PINNED_COPIER}`)
  const binDir = join(venvDir, 'bin')
  const copierBin = join(binDir, 'copier')
  const ready = join(venvDir, '.ready')
  if (existsSync(ready) && runCmd([copierBin, '--version'], REPO_ROOT).exitCode === 0) {
    return binDir
  }

  mkdirSync(cacheRoot, { recursive: true })
  // Venv entry-point shebangs embed the venv's absolute path, so build in place and mark `.ready` last.
  rmSync(venvDir, { recursive: true, force: true })
  installCopierVenv(venvDir)
  writeFileSync(ready, `${PINNED_COPIER}\n`)
  return binDir
}

function installCopierVenv(venvDir: string): void {
  const hasUv = runCmd(['uv', '--version'], REPO_ROOT).exitCode === 0
  if (hasUv) {
    const venv = runCmd(['uv', 'venv', venvDir], REPO_ROOT)
    if (venv.exitCode !== 0) throw new Error(`uv venv failed:\n${venv.output}`)
    const pip = runCmd(
      [
        'uv',
        'pip',
        'install',
        '--python',
        join(venvDir, 'bin', 'python'),
        `copier==${PINNED_COPIER}`,
      ],
      REPO_ROOT,
    )
    if (pip.exitCode !== 0) throw new Error(`uv pip install copier failed:\n${pip.output}`)
    return
  }
  const venv = runCmd(['python3', '-m', 'venv', venvDir], REPO_ROOT)
  if (venv.exitCode !== 0) throw new Error(`python3 -m venv failed:\n${venv.output}`)
  const pip = runCmd(
    [join(venvDir, 'bin', 'pip'), 'install', '--quiet', `copier==${PINNED_COPIER}`],
    REPO_ROOT,
  )
  if (pip.exitCode !== 0) throw new Error(`pip install copier failed:\n${pip.output}`)
}

export function withPrependedPath(
  binDir: string,
  baseEnv?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = { ...(baseEnv ?? (process.env as Record<string, string>)) }
  const current = env.PATH ?? ''
  env.PATH = current === '' ? binDir : `${binDir}${delimiter}${current}`
  return env
}

/** Packs the built `dist/` once without lifecycle scripts and returns the tarball path. */
export function packStandardsTarball(packDir: string): string {
  if (!existsSync(join(REPO_ROOT, 'dist/cli.js'))) throw new Error('build first: bun run build')
  mkdirSync(packDir, { recursive: true })
  const pack = runCmd(['npm', 'pack', '--ignore-scripts', '--pack-destination', packDir], REPO_ROOT)
  if (pack.exitCode !== 0) throw new Error(`npm pack failed:\n${pack.output}`)
  const archive = readdirSync(packDir).find((file) => file.endsWith('.tgz'))
  if (!archive) throw new Error(`npm pack wrote no tarball:\n${pack.output}`)
  return join(packDir, archive)
}

/** Copies `copier.yml` and `template/` into a scratch Git repo and creates an initial commit + tag. */
export function createTaggedTemplateRepo(
  repoDir: string,
  tag: string,
  overrides: Readonly<Record<string, string>> = {},
): void {
  mkdirSync(repoDir, { recursive: true })
  cpSync(join(REPO_ROOT, 'copier.yml'), join(repoDir, 'copier.yml'))
  cpSync(join(REPO_ROOT, 'template'), join(repoDir, 'template'), {
    recursive: true,
    verbatimSymlinks: true,
  })
  for (const [relativePath, content] of Object.entries(overrides)) {
    const full = join(repoDir, relativePath)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  const gitEnv = cleanGitEnv()
  mustRun(['git', 'init', '-q', '-b', 'main'], repoDir, gitEnv)
  mustRun(['git', 'add', '.'], repoDir, gitEnv)
  mustRun(['git', 'commit', '-q', '-m', `Release ${tag}`], repoDir, gitEnv)
  mustRun(['git', 'tag', tag], repoDir, gitEnv)
}

export function commitTemplateChange(
  repoDir: string,
  tag: string,
  changes: Readonly<Record<string, string>>,
): void {
  for (const [relativePath, content] of Object.entries(changes)) {
    const full = join(repoDir, relativePath)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  const gitEnv = cleanGitEnv()
  mustRun(['git', 'add', '.'], repoDir, gitEnv)
  mustRun(['git', 'commit', '-q', '-m', `Release ${tag}`], repoDir, gitEnv)
  mustRun(['git', 'tag', tag], repoDir, gitEnv)
}

export function cleanGitEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...cleanEnvWithoutReport(process.env),
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...extra,
  }
}

export function mustRun(
  command: readonly string[],
  cwd: string,
  env?: Record<string, string>,
): RunResult {
  const result = runCmd(command, cwd, env)
  if (result.exitCode !== 0) {
    throw new Error(`command failed (${result.exitCode}): ${command.join(' ')}\n${result.output}`)
  }
  return result
}
