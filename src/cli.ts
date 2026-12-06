#!/usr/bin/env node
import { runAdapter } from './adapter.ts'
import { knip } from './adapters/knip.ts'
import { oxfmt } from './adapters/oxfmt.ts'
import { oxlint } from './adapters/oxlint.ts'
import { tsc } from './adapters/tsc.ts'
import { checkMinVersion } from './compatibility.ts'
import { EXIT, GateError } from './gate.ts'
import { actionlint } from './gates/actionlint.ts'
import { doctor } from './gates/doctor.ts'
import { dupes } from './gates/dupes.ts'
import { merge } from './gates/merge.ts'
import { newProject } from './gates/new.ts'
import { publint } from './gates/publint.ts'
import { source } from './gates/source.ts'
import { structure } from './gates/structure.ts'
import { suppressions } from './gates/suppressions.ts'
import { tools } from './gates/tools.ts'

type Command = (cwd: string, args: readonly string[]) => number | Promise<number>

const COMMANDS: Record<string, Command> = {
  oxlint: (cwd, args) => runAdapter(oxlint, cwd, args),
  oxfmt: (cwd, args) => runAdapter(oxfmt, cwd, args),
  knip: (cwd, args) => runAdapter(knip, cwd, args),
  tsc: (cwd, args) => runAdapter(tsc, cwd, args),
  source,
  suppressions,
  dupes,
  structure,
  publint,
  actionlint,
  doctor,
  merge,
  new: newProject,
  tools,
}

const SKIP_MIN_VERSION = new Set(['tools', 'new'])

const USAGE = `Usage: standards <command> [arguments]

Tool adapters (native arguments pass through, except ones that weaken enforcement):
  oxlint        lint with ./.oxlintrc.json, which extends the shared preset
  oxfmt         format with the shared config and ./.oxfmtignore
  knip          find unused code with ./knip.json, hints as errors
  tsc           type-check a tsconfig with TypeScript 7 or later

Gates:
  source        no hand-written .js, .mjs or .cjs   [--allow <pattern>]...
  suppressions  every disable directive has a reason [--forbid <rules>]...
  dupes         jscpd clones within the baseline     [--shrink]
  structure     Unknot findings within the baseline  [dir] [--shrink]
  publint       package metadata of a packed tarball <file.tgz>
  actionlint    lint .github/workflows
  doctor        run every preflight and repo-contract check together
  merge         verify approval and checks, then squash-merge  <pr> [--repo <owner/repo>] [--dry-run]
  new           create a new project from the template  <dir> [--preset ts-library]
  tools         native tools this package owns       [--json]
`

async function main(argv: readonly string[]): Promise<number> {
  const [name, ...args] = argv
  const command = name === undefined ? undefined : COMMANDS[name]
  if (name === undefined || !command) {
    process.stderr.write(
      name === undefined ? USAGE : `standards: unknown command "${name}".\n\n${USAGE}`,
    )
    return EXIT.failed
  }
  try {
    const cwd = process.cwd()
    if (!SKIP_MIN_VERSION.has(name)) checkMinVersion(cwd)
    return await command(cwd, args)
  } catch (error) {
    if (!(error instanceof GateError)) throw error
    process.stderr.write(`standards ${name}: ${error.message}\n`)
    return EXIT.failed
  }
}

process.exitCode = await main(process.argv.slice(2))
