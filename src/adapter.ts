import { rejectArgs, type FlagSyntax, type RejectedFlags } from './args.ts'
import { verdict, type Scan } from './gate.ts'

/**
 * One `standards <tool>` command: it rejects weakening arguments, checks the consumer's setup,
 * runs the package's own pinned binary with an explicit config and turns its output into a Scan.
 */
export interface ToolAdapter {
  readonly name: string
  readonly rejected: readonly RejectedFlags[]
  /** How the tool parses option names; defaults to `getopt`. */
  readonly syntax?: FlagSyntax
  /** Validate a scan's target, or the overall installation when doctor omits arguments. */
  preflight(cwd: string, args?: readonly string[]): string
  scan(cwd: string, args: readonly string[]): Promise<Scan>
}

export async function runAdapter(
  adapter: ToolAdapter,
  cwd: string,
  args: readonly string[],
): Promise<number> {
  rejectArgs(args, adapter.rejected, adapter.syntax)
  adapter.preflight(cwd, args)
  return verdict(adapter.name, await adapter.scan(cwd, args))
}
