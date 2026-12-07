import { execFile } from 'node:child_process'
import type { IncomingMessage } from 'node:http'
import { join, resolve } from 'node:path'
import { isolatedPath } from './harness/case.ts'

export const REPO_ROOT = resolve(import.meta.dir, '..')
export const CLI = join(REPO_ROOT, 'dist/cli.js')

export interface CliRun {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export function runCliAsync(
  args: readonly string[],
  cwd: string,
  home: string,
  extraEnv: Record<string, string> = {},
): Promise<CliRun> {
  return new Promise((resolveRun) => {
    execFile(
      'node',
      [CLI].concat(args),
      {
        cwd,
        env: { PATH: isolatedPath(), HOME: home, LANG: 'C.UTF-8', ...extraEnv },
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        resolveRun({ exitCode: execExitCode(error), stdout, stderr })
      },
    )
  })
}

function execExitCode(error: { readonly code?: string | number | null } | null): number {
  if (!error) return 0
  if (typeof error.code === 'number') return error.code
  return 1
}

export function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
    req.on('error', rejectBody)
  })
}

export function parseJsonOrRaw(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}
