import { randomBytes } from 'node:crypto'
import { appendFileSync } from 'node:fs'

export interface ActionIo {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly stdout: (line: string) => void
  readonly stderr: (line: string) => void
}

const DEFAULT_IO: ActionIo = {
  env: process.env,
  stdout: (line) => {
    process.stdout.write(`${line}\n`)
  },
  stderr: (line) => {
    process.stderr.write(`${line}\n`)
  },
}

/**
 * Reads an action input from environment variables, supporting both GitHub's native JS action
 * naming (`INPUT_FOO-BAR`) and composite action `env:` naming (`INPUT_FOO_BAR`).
 */
export function readActionInput(
  name: string,
  options: { readonly required?: boolean; readonly defaultValue?: string } = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const hyphenKey = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`
  const underscoreKey = `INPUT_${name.replace(/[ -]/g, '_').toUpperCase()}`
  const raw = env[hyphenKey] ?? env[underscoreKey]
  const value = raw !== undefined ? raw.trim() : ''
  if (value.length > 0) return value
  if (options.defaultValue !== undefined) return options.defaultValue
  if (options.required) {
    throw new Error(`Missing required action input "${name}".`)
  }
  return ''
}

export function writeActionOutput(
  name: string,
  value: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const outputPath = env.GITHUB_OUTPUT
  if (!outputPath) {
    throw new Error(`GITHUB_OUTPUT is not set; cannot write action output "${name}".`)
  }
  if (name.includes('\n') || name.includes('\r') || name.includes('=')) {
    throw new Error(`Invalid action output name "${name}".`)
  }
  let delimiter = `ghadelimiter_${randomBytes(16).toString('hex')}`
  while (value.includes(delimiter)) {
    delimiter = `ghadelimiter_${randomBytes(16).toString('hex')}`
  }
  appendFileSync(outputPath, `${name}<<${delimiter}\n${value}\n${delimiter}\n`, 'utf8')
}

export function maskSecret(value: string, io: ActionIo = DEFAULT_IO): void {
  if (value.length === 0) return
  io.stdout(`::add-mask::${escapeCommandValue(value)}`)
}

export function emitError(message: string, io: ActionIo = DEFAULT_IO): void {
  io.stderr(`::error::${escapeCommandValue(message)}`)
}

export function emitInfo(message: string, io: ActionIo = DEFAULT_IO): void {
  io.stdout(message)
}

function escapeCommandValue(value: string): string {
  return value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}
