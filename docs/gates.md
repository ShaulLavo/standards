# Gates

`standards` runs every TypeScript gate from one pinned package. Install it as an exact devDependency and call the gates from your `check` script:

```json
{
  "scripts": {
    "check": "standards oxfmt --check && standards oxlint && standards suppressions && standards source && standards dupes && standards structure && standards actionlint && standards knip && standards tsc"
  }
}
```

Every gate fails closed. Exit code 1 means the gate found problems. Exit code 2 means it could not reach a trustworthy verdict: a missing or unextended config, a missing tool, a rejected argument, zero scanned inputs, or analyzer output that is incomplete, inconsistent or malformed. Every adapter applies one rule to a report: each field the gate reads or prints must be well formed, and the tool's exit status must agree with the finding count (0 with none, the findings status with at least one). A pass always reports how many inputs the analyzer itself processed.

## Tool adapters

Each adapter runs the binary from this package's own dependencies, at the version this package pins, even when the project has another version installed. It passes an explicit config, so a missing config fails instead of falling back to defaults. Other native arguments pass through, except the ones listed below. Each letter of a short-flag group such as `-np` is checked, so pass a short option's value as a separate argument.

### `standards oxlint`

- Config: `./.oxlintrc.json`. It must extend the shared base, and a project where any workspace package depends on `react` must extend the React preset instead:

  ```json
  { "extends": ["./node_modules/@shaulavo/standards/config/oxlint/react.json"] }
  ```

  A React workspace package with its own `.oxlintrc.json` must reach `react.json` too. Local configs may add globs, ignores and overrides, but not the enforced `options` (`denyWarnings`, `maxWarnings`, `reportUnusedDisableDirectives`, `respectEslintDisableDirectives`).

- Always on: `--deny-warnings`, stale disable directives as errors, and the JSON report the adapter counts files from.
- Rejected: `-c`/`--config`, `-A`/`--allow`, `--quiet`, `--silent`, `--max-warnings`, `--report-unused-disable-directives[-severity]`, `--disable-{unicorn,oxc,typescript}-plugin`, `--no-error-on-unmatched-pattern`, `-f`/`--format`, and the modes that don't lint (`--print-config`, `--rules`, `--init`, `--lsp`, `--debug`, `--help`, `--version`).

The base preset allows three levels of nesting counting the function body (`max-depth` 2, since oxlint does not count the body itself; each nested function starts its own count), no nested ternaries, no else after return, no `const enum` (`oxc/no-const-enum`, preferring `as const` objects or regular enums as preset policy), unused bindings, strict equality, import cycles and `ban-ts-comment` with descriptions. `eslint-disable` comments are ignored, so only `oxlint-disable` directives suppress anything. The React preset adds the hooks rules and the React Compiler rules. It loads the compiler plugin from this package, so the project needs no plugin dependency.

### `standards oxfmt`

- Config: the shared style (no semicolons, single quotes, width 100). Projects list ignored paths in `./.oxfmtignore`, in `.gitignore` syntax; the adapter passes it and `.gitignore` as ignore files.
- Preflight: Oxfmt is the only formatter. A `prettier`, `prettier-plugin-*`, `@*/prettier-plugin-*`, `@prettier/*` or `eslint-plugin-prettier` dependency, a `prettier` key in a `package.json`, any `.prettierrc*`, `prettier.config.*` or `.prettierignore`, and any local `.oxfmtrc*` or `oxfmt.config.*` fail. Paths listed in `.oxfmtignore`, such as vendored code and fixtures, are skipped. The scan lists files with Git, so it needs a Git work tree.
- Rejected: `-c`/`--config`, `--ignore-path`, `--no-error-on-unmatched-pattern`, `--list-different`, `--init`, `--migrate`, `--lsp`, `--stdin-filepath`, `--help`, `--version`.

### `standards knip`

- Config: `./knip.json` or `./knip.jsonc`. Knip has no `extends`, so the project lists its entries there.
- Always on: configuration and tag hints are errors.
- Rejected: `-c`/`--config`, `-D`/`--directory`, `-p`/`--production` and `-s`/`--strict` (they skip devDependencies and test files), `--no-config-hints`, `--no-tag-hints`, `--no-exit-code`, `--max-issues`, `--max-show-issues`, `--include`, `--exclude`, `--dependencies`, `--exports`, `--files`, `--cycles`, `--tags`, `--reporter`, `--reporter-options`, `--preprocessor`, `--preprocessor-options`, `--watch`, `--help`, `--version`.

### `standards tsc`

- TypeScript stays a project devDependency so editors find it. The adapter requires TypeScript 7 or later (ts-go) and rejects a dependency on `@typescript/native-preview`.
- Config: `-p <tsconfig>`, default `./tsconfig.json`. Shared bases live in `@shaulavo/standards/config/tsconfig/{bun,dom,nodenext}.json`; `nodenext` needs `@types/node` and `bun` needs `@types/bun`.
- Always on: `--noEmit`. The adapter counts the project files tsc listed, not library files, and requires the complete `--diagnostics` summary, every field TypeScript 7 prints in order with a well-formed value, whose `Files:` count matches the listed files. A TypeScript release that changes the summary fails closed until the adapter learns it. The summary is the final block of the output; summary-like text earlier, such as a module name inside a diagnostic, belongs to that diagnostic and is not inspected, because the gate guards against failing or truncated tool output, not output forged to look clean.
- Preflight: the adapter resolves the project with `--showConfig` and the same arguments, and fails when `noCheck` is set anywhere in the tsconfig chain.
- Rejected: `-b`/`--build`, `-w`/`--watch`, `--noCheck`, `--pretty`, `--listFilesOnly`, `--showConfig`, `--init`, `--all`, `--help`, `--version`, file arguments (tsc would ignore the tsconfig), `@file` response files, `--option=value` forms (tsc has none, so `--project=x` would otherwise hand the next argument the project), a second `-p`, and any option set to `false`. tsc reads option names case-insensitively after one or two dashes, so the adapter matches them the same way: `-nocheck` and `--NOCHECK` are rejected too.

## Gates with their own logic

- `standards source [--allow <pattern>]...` fails on any tracked or untracked `.js`, `.mjs` or `.cjs` file outside the allowed patterns (`.gitignore` syntax). Ignored build output is never scanned.
- `standards suppressions [--forbid <rules>]...` requires a `-- reason` on every `oxlint-disable*` and `eslint-disable*` directive. `--forbid` takes comma-separated rule names and also fails a directive that disables every rule, or a local lint config that reconfigures a forbidden rule. Files the local `.oxlintrc.json` ignores are skipped.
- `standards dupes [--shrink]` runs jscpd with `./.jscpd.json` and compares the clones with `.baselines/dupes.json`, or requires none when that file doesn't exist ([baselines](baselines.md)). `.jscpd.json` sets scope and detection thresholds: `path`, `pattern`, `ignore`, `ignorePattern`, `format`, `formatsExts`, `formatsNames`, `crossFormats`, `minTokens`, `minLines`, `maxLines`, `maxSize`, `maxGapLines`, `mode`, `kind`, `similarity`, `minNodes`, `gitignore`, `noGitignore`, `followSymlinks`, `skipLocal`, `skipIsolated` and the `ignore*` matching options. Output settings are accepted and overridden. Any other setting fails, among them `threshold`, `exitCode`, jscpd's own `baseline` options and `changed`. Clone multiplicity counts across files, so every run scans the whole scope, and no jscpd argument is accepted.
- `standards structure [dir] [--shrink]` runs the pinned native `structure-lint` binary in `--managed` mode with its default TypeScript rules (including `scattered-string-domain`, `magic-atomic-literal`, and `magic-numeric-branch`) and compares the findings with `<dir>/.baselines/structure.json`, or requires none when that file doesn't exist. The release archive is downloaded once into `$XDG_CACHE_HOME/standards` (default `~/.cache/standards`) and verified against its pinned SHA-256 (from `go/tools/structure-lint.json`) before every run. `--managed` rejects `.unknot.allow`, legacy `.unknot.json`, and any `structure-lint.toml` key outside `projects` and `ignore`, and rejects analyzer flags.
- `standards publint <file.tgz>` checks the metadata of a packed package with the pinned publint. Errors and warnings fail; suggestions print. Pass the tarball your build already packed; it never packs or builds one itself.
- `standards actionlint` lints `.github/workflows` with the pinned actionlint. The release archive is downloaded once into `$XDG_CACHE_HOME/standards` (default `~/.cache/standards`), and its SHA-256 is checked against the pin before every run; a cached archive that doesn't match fails. The ShellCheck and pyflakes integrations are off, because they would run whatever version is on `PATH`. Settings and narrow ignores, each with a reason comment, go in `.github/actionlint.yaml`. It takes no arguments.
- `standards audit [--fail-on <critical|high|moderate|low>] [--eco <bun|cargo|go>]...` runs off-the-shelf dependency vulnerability scanners (`bun audit --json`, `cargo audit --json`, `govulncheck -json ./...`) for detected lockfiles (`bun.lock`/`bun.lockb`, `Cargo.lock`, `go.mod`). By default it runs in advisory mode (non-blocking exit `0`), filtering advisories to `high`/`critical` (plus `unknown` severity such as Go OSV records without CVSS) and recording a collapsible Markdown advisory table in the report. Pass `--fail-on <level>` to exit `1` on advisories at or above `<level>` and fail closed (exit `2`) on missing tools or scanner errors. `govulncheck` counts only symbol-level reachable findings (`trace[0].function`), deduplicated by OSV ID.
- `standards doctor` runs every preflight together, checks each pinned tool resolves at its pinned version, checks the lockfile records the installed standards version and its pins, and checks every observable rule from [the repository contract](repo-contract.md). It summarizes; each gate still checks itself.
- `standards new <dir> [--preset ts-library]` scaffolds a new project from the task-free Copier template, initializes Git, and installs dependencies ([creating a new project](new-project.md)).
- `standards merge <pr> [--repo <owner/repo>] [--dry-run]` verifies PR state, effective writer approval at `head` (or Markdown-only commits on top of it), merge-queue absence, and required status checks from branch protection, rulesets and GraphQL `statusCheckRollup` before running `gh pr merge <pr> --squash --match-head-commit <head>` ([merge guard](merge.md)).
- `standards skills <validate|install>` validates `skills/sources.json`, Agent Skills frontmatter, `.claude-plugin/` manifests, and skill dependencies, or installs local and pinned upstream skills into a destination directory ([skills](skills.md)).
- `standards tools --json` lists the native tools this package owns, one archive per platform with its pinned SHA-256.

## Go gates (`go tool checkgate`)

- `checkgate golangci` runs the pinned `golangci-lint` binary against the checkout's `.golangci.yml`. The shared config (`go/.golangci.yml` and `template/.golangci.yml`) enables `usestdlibvars` (standard-library HTTP/time constants), `iotamixing` (no mixed `iota` and explicit values in one `const` block), and `exhaustive` with `default-signifies-exhaustive: true` (enum switches without a `default:` branch must cover every named constant; switches with an explicit `default:` branch pass so defensive fallbacks over open/external enums stay ergonomic). Existing Go repositories adopt config additions by updating their local `.golangci.yml`.
- `checkgate structure [--cwd <dir>] [--shrink]` runs the same pinned `structure-lint` binary (`go/tools/structure-lint.json`, freshly extracted from the SHA-256-verified archive in `$XDG_CACHE_HOME/standards`) in `--managed --lang go` mode and compares findings (including `scattered-string-domain` and `magic-numeric-branch`) against `<dir>/.baselines/structure-go.json` (or requires zero findings when that file does not exist). Mixed TypeScript+Go repositories keep `.baselines/structure.json` and `.baselines/structure-go.json` disjoint so each language can ratchet independently.

Every gate command except `tools` and `new` checks `.standards.json` first when present and fails closed with exit 2 if the file is malformed or requires a newer `@shaulavo/standards` version.

## CI

Run the gates in CI through the reusable workflow; [CI](ci.md) covers calling it, the status context to require and releases.
