# Gates

`standards` runs every TypeScript gate from one pinned package. Install it as an exact devDependency and call the gates from your `check` script:

```json
{
  "scripts": {
    "check": "standards oxfmt --check && standards oxlint && standards suppressions && standards source && standards dupes && standards structure && standards actionlint && standards knip && standards tsc"
  }
}
```

Every gate fails closed. Exit code 1 means the gate found problems. Exit code 2 means it could not reach a trustworthy verdict: a missing or invalid `standards.json`, a missing tool, a rejected argument, zero scanned inputs, or analyzer output that is incomplete, inconsistent or malformed. Every adapter applies one rule to a report: each field the gate reads or prints must be well formed, and the tool's exit status must agree with the finding count (0 with none, the findings status with at least one). A pass always reports how many inputs the analyzer itself processed.

## `standards.json`

One `standards.json` at the Git top-level configures the gates. It is JSONC (comments and trailing commas are fine), and every path in it is relative to that directory. `oxlint`, `oxfmt`, `knip`, `suppressions`, `dupes`, `codequality`, `structure`, `sync` and `checkgate structure` fail with exit 2 when it is missing, wherever in the repository they run. `release` reads its policy from the trusted Git snapshot. Every other command except `tools`, `new` and `report` validates the working copy when it exists.

```jsonc
{
  "$schema": "./node_modules/@shaulavo/standards/config/standards.schema.json",
  "minVersion": "0.2.11",
  // Appended to the defaults, **/node_modules/** and **/.git/**.
  "exclude": ["packages/*/assets/**", { "paths": ["CHANGELOG.md"], "tools": ["oxfmt"] }],
  "oxlint": { "rules": {}, "overrides": [] },
  "oxfmt": { "printWidth": 120 },
  "knip": { "workspaces": { "packages/app": { "entry": ["src/main.ts"] } } },
  "dupes": { "path": ["src"], "minTokens": 60 },
  "codequality": { "languages": ["es", "go"] },
  "structure": { "projects": ["packages/app/tsconfig.json"] },
}
```

The optional top-level `release` object declares package names, manifest paths, literal `versionSync` paths, versioning policy, CI evidence and tag formats. It cannot appear in `exclude[].tools`. Go accepts the object and leaves validation of its contents to the release CLI.

Each tool section holds that tool's native config minus the keys its gate owns, so the tool's own docs apply. Unknown top-level keys fail.

- `minVersion`: the oldest `@shaulavo/standards` version the file works with. An older installed package fails.
- `exclude`: the one exclusion list, read by `oxlint`, `oxfmt`, `dupes`, `codequality` and `structure`; `suppressions` skips what oxlint skips. A string applies to all of them; `{ "paths": [...], "tools": [...] }` applies only to the tools it names. Globs are a portable subset every tool reads the same way: case-sensitive, root-relative, `/`-separated, `*` inside one segment and `**` as a whole segment. No leading or trailing `/`, `./`, `..`, `!`, `?`, `[]` or `{}`. Write a directory anywhere as `**/tmp/**`, not `tmp/`.
- `oxlint`: merged over the shared preset. The React preset is used when any workspace package depends on `react`, otherwise the base preset. Use `optIn` to enable optional restrictions. Standards validates and removes that key before passing the configuration to Oxlint. `extends`, `ignorePatterns`, `$schema` and the enforced `options` (`denyWarnings`, `maxWarnings`, `reportUnusedDisableDirectives`, `respectEslintDisableDirectives`, `typeAware`) are rejected. Other top-level and `overrides[]` keys are checked against the pinned oxlint schema.
- `oxfmt`: merged over the shared style; keys set here win. `ignorePatterns` and `$schema` are rejected. Every key, at any depth, is checked against the pinned oxfmt schema, so a misspelled option fails instead of being dropped.
- `knip`: Knip's config, passed through as is. Knip does not read `exclude`, and an `exclude` entry that names it fails: scope it with `entry`, `project` and `ignore` here.
- `dupes`: jscpd scope and detection thresholds (listed under `standards dupes` below). `ignore` is rejected: use `exclude`.
- `codequality`: `languages` only (default `es`, `rust`, `go`). `exclude` is rejected: use the top-level one.
- `structure` accepts `projects`, `booleanChain` and [`componentFiles`](#component-and-hook-files). `projects` is a non-empty list of root-relative projects in any language: a `tsconfig.json` or its directory, a `go.mod` or its directory. Without it, each scan discovers projects under its directory. With it, a scan uses only the listed projects under its directory that its language owns, and fails when there are none, so list every project `standards structure` and `checkgate structure` scan. `booleanChain.maxOperands` sets the TypeScript `long-boolean-chain` limit: an integer from 2 to 10, the default. Start at 10 and lower it a step at a time as the code names its conditions. Go scans accept both TypeScript settings and ignore them. `ignore` is rejected: use `exclude`. Other rules are fixed; findings are allowed in a baseline. The Go module validates the whole file the same way, except that only the npm CLI compares `minVersion` with its installed version.

### Generated files

Oxlint and oxfmt find their config by location and resolve its globs against the config's directory, so the gates write `.oxlintrc.json` and `.oxfmtrc.json` next to `standards.json`. Editors pick them up from there too. Both files must be Git-ignored:

```gitignore
/.oxlintrc.json
/.oxfmtrc.json
```

A gate fails when Git does not ignore them. Each gate rewrites its file before it runs. `standards sync` writes both without running a gate. Run it after cloning or editing `standards.json` so editors and scripts that call the tools directly see the current config. Direct Oxlint runs with `-c .oxlintrc.json` use only the non-type-aware rules. Run `standards oxlint` for type-aware rules and the pinned TypeScript backend. Knip, jscpd, cccc and structure-lint get their config in a scratch file that is deleted after the run.

A direct Oxlint run can exit 1 on an `oxlint-disable` directive for a type-aware rule, even with a reason, because the rule did not run and the directive counts as unused. For direct calls only, use `oxlint -c .oxlintrc.json --report-unused-disable-directives-severity=off` to turn off unused-directive errors. `standards oxlint` still treats unused directives as errors and rejects that flag.

### Superseded files

`standards.json` replaces `.oxlintrc.json[c]`, `.oxfmtrc.json[c]`, `.oxfmtignore`, `knip.json[c]`, `.knip.json[c]`, `.jscpd.json`, `cccc.toml`, `structure-lint.toml`, `.unknot.json` and `.standards.json`, plus `oxlint.config.*`, `oxfmt.config.*`, `knip.config.*` and `knip.{js,ts,cjs,mjs,cts,mts}` at the root. A tracked or untracked, non-ignored copy anywhere fails and names the key to move its settings into. A second `standards.json` below the root fails the same way: only the root file is read. The one exemption is a directory under a global `exclude` entry ending in `/**`, such as `tests/fixtures/**`, where no linted source sits. A file-only glob, or excluding the config file itself, is not enough. `.golangci.yml` and `lefthook.yml` are not affected.

## Tool adapters

Each adapter runs the binary from this package's own dependencies, at the version this package pins, even when the project has another version installed. It passes an explicit config built from `standards.json`. Other native arguments pass through, except the ones listed below. Each letter of a short-flag group such as `-np` is checked, so pass a short option's value as a separate argument.

### `standards oxlint`

- Config: the generated root `.oxlintrc.json`: the shared base or React preset, the `oxlint` section, and `exclude` as `ignorePatterns`. Nested configs are superseded; put per-directory settings in `overrides`.

- Always on: type-aware linting with the pinned `oxlint-tsgolint` executable, `--deny-warnings`, stale disable directives as errors, and the JSON report the adapter counts files from.
- TypeScript projects: every linted file must belong to a real TypeScript project, or the gate exits 2 and lists the files. tsgolint finds a file's project the way editors do: the `tsconfig.json` nearest to it, a project that config lists in `references`, or a solution `tsconfig.json` higher up. A file in none of them would be checked with default compiler options, and its unresolved imports would silently become `any`. Include the file in a project, or exclude it from Oxlint. A config named anything other than `tsconfig.json`, such as `tsconfig.tooling.json`, is found only through `references`. Either move it to a `tsconfig.json` in the directory it covers, or reference it from a solution `tsconfig.json` (`"files": []`) at the root. Don't add `references` to a project that `tsc -p` checks: `tsc` then requires each referenced project to be `composite`.
- Fix modes: `--fix`, `--fix-suggestions` and `--fix-dangerously` first run a read-only check. If a typed rule reports that it requires `strictNullChecks`, the gate exits 2 before applying any fixes. Enable it in the relevant `tsconfig.json` and retry. The boolean literal comparison rule is check-only. The fix pass skips it, and the final check still reports it.
- Rejected: `-c`/`--config`, `--tsconfig`, `-A`/`--allow`, `--quiet`, `--silent`, `--max-warnings`, `--report-unused-disable-directives[-severity]`, `--disable-{unicorn,oxc,typescript}-plugin`, `--no-error-on-unmatched-pattern`, `-f`/`--format`, and the modes that don't lint (`--print-config`, `--rules`, `--init`, `--lsp`, `--type-check-only`, `--debug`, `--help`, `--version`). The type-aware backend ignores `--tsconfig`. Use the project's `tsconfig.json` and extend shared settings from it.

The base preset allows three levels of nesting counting the function body (`max-depth` 2, since oxlint does not count the body itself; each nested function starts its own count), no nested ternaries, no else after return, no `const enum` (`oxc/no-const-enum`, preferring `as const` objects or regular enums as preset policy), unused bindings, strict equality, import cycles and `ban-ts-comment` with descriptions. `eslint-disable` comments are ignored, so only `oxlint-disable` directives suppress anything. The React preset adds the hooks rules and the React Compiler rules. It loads the compiler plugin from this package, so the project needs no plugin dependency.

Create collections with their owner. The preset rejects `??=` on object or class fields when the right-hand side is `new Set()`, `new Map()`, `new WeakMap()`, `new WeakSet()` or `[]`. It recognizes dot access and literal bracket keys on `globalThis`. Parentheses, type assertions, `satisfies` and non-null assertions on the value do not bypass the check. Neither does a non-null assertion on the field. Use a field initializer, constructor or object literal. Local variables are not affected. An inline exception uses `oxlint-disable-next-line eslint-js/no-restricted-syntax -- reason`, which the suppressions gate checks.

Write `Boolean(x)`, not `!!x`. The base preset enables `no-implicit-coercion` for booleans only, so number and string shorthands such as `+x` and `'' + x` pass. It also rejects `~list.indexOf(item)` as a test; use `list.includes(item)`. `--fix` rewrites `!!x` to `Boolean(x)`. In a condition, `no-extra-boolean-cast` then asks for plain `x`. Run `standards tsc` after fixing: TypeScript narrows through `!!x` but not through `Boolean(x)`, so code that relies on the narrowing needs an explicit check such as `x !== undefined`.

`prefer-const` sets `ignoreReadBeforeAssign`. A `let` that is read before its single assignment, directly or from a callback, stays a `let`: as a `const` declared at that assignment, the early read would throw in the temporal dead zone instead of seeing `undefined`. Every other binding that is never reassigned still has to be a `const`, and `--fix` rewrites the ones declared with an initializer.

Use a boolean directly instead of comparing it with `true` or `false`. The base preset enables `typescript/no-unnecessary-boolean-literal-compare` with Oxlint's defaults, which still allow comparisons on nullable booleans.

The base preset also enables these type-aware rules with Oxlint's defaults:

- `typescript/no-floating-promises`: await a promise, handle it with `.catch(handler)`, or mark fire-and-forget work with `void` and a comment that says why. Top-level `test`, `it`, `describe` and `suite` calls from `node:test` are allowed, because the runner tracks the promises they return.
- `typescript/no-misused-promises`: no promise where a condition, spread or `void`-returning callback expects a plain value.
- `typescript/switch-exhaustiveness-check`: a `switch` over a union handles every member.
- `typescript/prefer-nullish-coalescing`: `??` and `??=` instead of `||` and `||=` on nullable values. To treat an empty string as missing, test for it explicitly.
- `typescript/no-base-to-string`: no `String(x)` or template interpolation of a value that would print `[object Object]`.

Other type-aware rules are opt-in. The preset also enables `typescript/consistent-type-imports` (fixable to `import type`; inline `import('m').T` types stay allowed, because an `import type` statement adds an edge that `import/no-cycle` counts), `typescript/no-explicit-any`, `import/no-duplicates`, `no-lonely-if` and `oxc/no-accumulating-spread`.

Use `toSorted()` or `toReversed()` on a borrowed array. When you own the array, `unicorn/no-array-sort` and `unicorn/no-array-reverse` allow `sort()` and `reverse()` as separate statements.

`standards/no-fresh-array-copy` flags a second copy when you call `toSorted()` or `toReversed()` directly on the result of the global `Array.from`, `Object.keys`, `Object.values` or `Object.entries`. It also checks `map`, `filter`, `flatMap`, `slice` and `concat` chains that start with one of those calls, an array literal without holes or a binding declared as `T[]` or `readonly T[]`. A method name alone does not identify an array.

```ts
const names = Array.from(users, (user) => user.name)
names.sort()
```

`--fix` splits a simple local `const` declaration when the array comes directly from a global factory and the binding cannot be read during ordering. Other cases need review. Keep the original evaluation order and check for sparse arrays. Copying methods fill holes with `undefined`, while in-place methods preserve holes.

Set `"oxlint": { "optIn": ["string-keyed-reflection"] }` to reject string-keyed reflection on project objects. It is off by default. Standards adds it to the default collection restriction using the same rule array. Oxlint replaces that array as a unit, so while opted in, neither `oxlint.rules` nor a file override may set `eslint-js/no-restricted-syntax`. Without the opt-in, an explicit definition still replaces the preset array. Use a reasoned inline suppression for an exception when opted in.

The restriction rejects string keys in `Reflect.set`, `Reflect.deleteProperty`, `Reflect.defineProperty` and `Object.defineProperty`, and static keys in inline descriptor maps passed to `Object.defineProperties`. Qualifying those calls through `globalThis`, `window` or `self` still triggers the restriction. Symbol keys and dynamic keys pass. Prototype expressions, members of `WebAssembly`, and the platform globals `globalThis`, `navigator`, `self`, `window`, `document`, `process`, `performance`, `crypto`, `Atomics`, `WebAssembly`, `SharedArrayBuffer`, `Promise` and `Error` are exempt. An explicit fourth argument to `Reflect.set` must also be exempt. Type-only wrappers do not change whether a key or target qualifies. The rule recognizes those targets by syntax, not by resolving aliases.

To replace a method in a test, use `const spy = spyOn(obj, "method").mockImplementation(replacement)` from `bun:test`. A spy calls the original by default until you supply an implementation. Its key is checked against `keyof` the object. Call `spy.mockRestore()` to put the original method back. Assign fields directly or delete an optional field on a parameter typed with that field. Test private members through a public behavior or an explicit test seam.

### `standards oxfmt`

- Config: the generated root `.oxfmtrc.json`: the shared style (no semicolons, single quotes, width 100), the `oxfmt` section over it, and `exclude` as `ignorePatterns`. Nested configs are off. The adapter passes the root `.gitignore`, and the current directory's when it has one, as ignore files.
- Preflight: Oxfmt is the only formatter. A `prettier`, `prettier-plugin-*`, `@*/prettier-plugin-*`, `@prettier/*` or `eslint-plugin-prettier` dependency, a `prettier` key in a `package.json`, and any `.prettierrc*`, `prettier.config.*` or `.prettierignore` fail, except under an excluded path. The scan lists files with Git, so it needs a Git work tree.
- Rejected: `-c`/`--config`, `--ignore-path`, `--no-error-on-unmatched-pattern`, `--list-different`, `--init`, `--migrate`, `--lsp`, `--stdin-filepath`, `--help`, `--version`.

### `standards knip`

- Config: the `knip` section, written to a scratch file. Knip has no `extends`, so the project lists its entries there. Knip always runs from the root with its native `workspaces` model; run from a workspace directory, the adapter adds `--workspace <dir>` unless you pass `-W`/`--workspace` yourself.
- Always on: configuration and tag hints are errors.
- Rejected: `-c`/`--config`, `-D`/`--directory`, `-p`/`--production` and `-s`/`--strict` (they skip devDependencies and test files), `--no-config-hints`, `--no-tag-hints`, `--no-exit-code`, `--max-issues`, `--max-show-issues`, `--include`, `--exclude`, `--dependencies`, `--exports`, `--files`, `--cycles`, `--tags`, `--reporter`, `--reporter-options`, `--preprocessor`, `--preprocessor-options`, `--watch`, `--help`, `--version`.

### `standards tsc`

- Declare TypeScript in the package that owns the project. The gate resolves it from the selected config directory, including hoisted installs. The adapter requires TypeScript 7 or later (ts-go) and rejects a dependency on `@typescript/native-preview`.
- Use `-p <tsconfig>` to check a specific project. By default the gate checks `./tsconfig.json`. If that file is absent, the gate uses the single `tsconfig.json` in a package declared by `workspaces`. For multiple workspace projects, run the gate once per project with `-p`. Shared bases live in `@shaulavo/standards/config/tsconfig/{bun,dom,nodenext}.json`; `nodenext` needs `@types/node` and `bun` needs `@types/bun`.
- Always on: `--noEmit`. The adapter counts the project files tsc listed, not library files, and requires the complete `--diagnostics` summary, every field TypeScript 7 prints in order with a well-formed value, whose `Files:` count matches the listed files. A TypeScript release that changes the summary fails closed until the adapter learns it. The summary is the final block of the output; summary-like text earlier, such as a module name inside a diagnostic, belongs to that diagnostic and is not inspected, because the gate guards against failing or truncated tool output, not output forged to look clean.
- Preflight: the adapter resolves the project with `--showConfig` and the same arguments, and fails when `noCheck` is set anywhere in the tsconfig chain.
- Rejected: `-b`/`--build`, `-w`/`--watch`, `--noCheck`, `--pretty`, `--listFilesOnly`, `--showConfig`, `--init`, `--all`, `--help`, `--version`, file arguments (tsc would ignore the tsconfig), `@file` response files, `--option=value` forms (tsc has none, so `--project=x` would otherwise hand the next argument the project), a second `-p`, and any option set to `false`. tsc reads option names case-insensitively after one or two dashes, so the adapter matches them the same way: `-nocheck` and `--NOCHECK` are rejected too.

## Gates with their own logic

- `standards source [--allow <pattern>]...` fails on any tracked or untracked `.js`, `.mjs` or `.cjs` file outside the allowed patterns (`.gitignore` syntax). Ignored build output is never scanned.
- `standards suppressions [--forbid <rules>]...` requires a `-- reason` on every `oxlint-disable*` and `eslint-disable*` directive. `--forbid` takes comma-separated rule names and also fails a directive that disables every rule, or an `oxlint` section that configures a forbidden rule, including in `overrides`. Files excluded for oxlint are skipped.
- `standards dupes [--shrink]` runs jscpd from the root with the `dupes` section and compares the clones with the root `.baselines/dupes.json`, or requires none when that file doesn't exist ([baselines](baselines.md)). It hands jscpd the regular files Git lists under `path` (default: the whole root), minus excluded ones, without following symlinks or submodules. A `path` entry that does not exist, or a scope with no files left, fails. The section sets scope and detection thresholds: `path`, `pattern`, `ignorePattern`, `format`, `formatsExts`, `formatsNames`, `crossFormats`, `minTokens`, `minLines`, `maxLines`, `maxSize`, `maxGapLines`, `mode`, `kind`, `similarity`, `minNodes`, `skipLocal`, `skipIsolated` and the `ignore*` matching options. Output settings are accepted and overridden. Any other setting fails, among them `ignore` (use `exclude`), `gitignore`, `noGitignore` and `followSymlinks` (the file list comes from Git), `threshold`, `exitCode`, jscpd's own `baseline` options and `changed`. Clone multiplicity counts across files, so every run scans the whole scope, and no jscpd argument is accepted.
- `standards structure [dir] [--shrink]` runs the pinned native `structure-lint` binary in `--managed` mode with its default TypeScript rules (including `scattered-string-domain`, `magic-atomic-literal`, `magic-byte-width`, `magic-numeric-branch`, and `long-boolean-chain`) and compares the findings with `<dir>/.baselines/structure.json`, or requires none when that file doesn't exist. The release archive is downloaded once into `$XDG_CACHE_HOME/standards` (default `~/.cache/standards`) and verified against its pinned SHA-256 (from `go/tools/structure-lint.json`) before every run. The scan covers `[dir]` (default the current directory) minus `exclude` and the untracked files Git ignores (by any `.gitignore`, including ones above `[dir]`; an ignored name that is not valid UTF-8 fails the run), matched against repository paths, so `packages/app/legacy/**` applies when scanning `packages/app` too. `--managed` rejects `.unknot.allow` and legacy `.unknot.json`, and the gate rejects analyzer flags. `magic-atomic-literal` flags raw numbers used as Atomics states, sentinels, bitmasks, return-value checks and non-zero slot indexes, including a `+` or `-` offset such as the `1` in `base + 1`. `magic-byte-width` flags a raw `2`, `4` or `8` that converts between bytes and elements (`*`, `/`, or a shift of 1 to 3) in an Atomics index, a typed-array or `DataView` byte offset or length, or an `ArrayBuffer` or `SharedArrayBuffer` size, and a conditional that selects between raw widths `4` and `8`; use `BYTES_PER_ELEMENT` or a named stride or offset. `long-boolean-chain` flags a single `&&`/`||` expression with more operands than `structure.booleanChain.maxOperands` (default 10). Mixed `&&`/`||` and parentheses stay one chain; `??`, conditionals, calls and nested functions end it, so `a && f(() => b && c)` is two chains. It also reads test files, test support and fixtures, which the other rules skip. Name the conditions instead: pull groups into named `const`s or small predicates, or return early. The finding counts a file's long chains and lists each with its operand count.
- `standards codequality [--base <ref>] [--json] [--report-dir <dir>]` scores complexity with the pinned cccc across the whole root, using the `codequality` section, cccc's built-in exclusions for build output, vendored, generated and minified code, and `exclude`. Scores are advisory; analyzer and parse errors fail closed.
- `standards sync` writes the generated root configs ([generated files](#generated-files)). It takes no arguments.
- `standards publint <file.tgz>` checks the metadata of a packed package with the pinned publint. Errors and warnings fail; suggestions print. Pass the tarball your build already packed; it never packs or builds one itself.
- `standards actionlint` lints `.github/workflows` with the pinned actionlint. The release archive is downloaded once into `$XDG_CACHE_HOME/standards` (default `~/.cache/standards`), and its SHA-256 is checked against the pin before every run; a cached archive that doesn't match fails. The ShellCheck and pyflakes integrations are off, because they would run whatever version is on `PATH`. Settings and narrow ignores, each with a reason comment, go in `.github/actionlint.yaml`. It takes no arguments.
- `standards audit [--fail-on <critical|high|moderate|low>] [--eco <bun|cargo|go>]...` runs off-the-shelf dependency vulnerability scanners (`bun audit --json`, `cargo audit --json`, `govulncheck -json ./...`) for detected lockfiles (`bun.lock`/`bun.lockb`, `Cargo.lock`, `go.mod`). By default it runs in advisory mode (non-blocking exit `0`), filtering advisories to `high`/`critical` (plus `unknown` severity such as Go OSV records without CVSS) and recording a collapsible Markdown advisory table in the report. Pass `--fail-on <level>` to exit `1` on advisories at or above `<level>` and fail closed (exit `2`) on missing tools or scanner errors. `govulncheck` counts only symbol-level reachable findings (`trace[0].function`), deduplicated by OSV ID.
- `standards doctor` runs every preflight together, checks each pinned tool resolves at its pinned version, checks the lockfile records the installed standards version and its pins, and checks every observable rule from [the repository contract](repo-contract.md). It also names Git-ignored copies of the superseded config files, which gates never read but an editor might, without failing on them. It summarizes; each gate still checks itself.
- `standards new <dir> [--preset ts-library]` scaffolds a new project from the task-free Copier template, initializes Git, and installs dependencies ([creating a new project](new-project.md)).
- `standards merge <pr> [--repo <owner/repo>] [--dry-run]` verifies PR state, effective writer approval at `head` (or Markdown-only commits on top of it), merge-queue absence, and required status checks from branch protection, rulesets and GraphQL `statusCheckRollup` before running `gh pr merge <pr> --squash --match-head-commit <head>` ([merge guard](merge.md)).
- `standards skills <validate|install>` validates `skills/sources.json`, Agent Skills frontmatter, `.claude-plugin/` manifests, and skill dependencies, or installs local and pinned upstream skills into a destination directory ([skills](skills.md)).
- `standards tools --json` lists the native tools this package owns, one archive per platform with its pinned SHA-256.

## Component and hook files

Set `"structure": { "componentFiles": true }` in `standards.json` to check React and Solid files with `standards structure`. The check is off by default. Each component in JSX or TSX gets its own file. Each hook named like `useSelection` gets its own file, including in plain TypeScript.

A list can keep the item it renders, such as a row, tab or option. The check looks for a component returned directly by an iteration callback, including `items.map(item => <Row item={item} />)` and Solid's `For` and `Index`. It follows local `memo` and `forwardRef` bindings and recognizes `lazy` components. A private helper component can stay with its parent if its declaration spans at most 15 lines, including the first and last lines.

Move other top-level functions to a nearby `utils.ts` or `utils/`. Nested functions, props types and small constants can stay. The rule skips tests, stories and fixtures. A feature might have `components/`, `hooks/`, `utils.ts`, `consts.ts`, `types.ts`, `tests/` and an entry file with any name. The check leaves folder layout to the project.

Each finding counts declarations to move in one file. [Record existing findings](baselines.md#enabling-component-files) in the pull request that enables the rule. When a PR substantially changes a listed file, split it and run `standards structure --shrink` in the same PR. A one-line fix can stand alone. Keep public exports, behavior and performance intact and check React Compiler diagnostics in React projects.

## Release commands

- `standards release prepare [--dry-run]` audits the plan in a clean checkout. Direct mode computes the next patch. Changesets mode compares the plan with the locked Changesets CLI. Omit `--dry-run` to apply and verify the edits.
- `standards release verify --base <sha> --head <sha> --json` checks the entire diff against the base policy. Use `--working-tree` instead of both SHAs for local edits. CI adds `--ci-proof`, the repository and event, plus `--pr-head` for pull requests or `--before` for pushes. Only exit zero with `eligible: true` permits fast checks. Release qualification adds `--wait-ci` to allow full CI at the release commit and checks `versionChanged` before packing.
- `standards release manifest --dir <archives> --commit <sha> --repo <owner/repo> [--out <dir>]` matches the packed archives to the plan and writes `release-manifest.json` and `SHA256SUMS`. Output defaults to the archive directory.

See [release configuration and examples](release.md) and [CI and recovery](ci.md#releasing).

## Go gates (`go tool checkgate`)

- `checkgate golangci` runs the pinned `golangci-lint` binary against the checkout's `.golangci.yml`. The shared config (`go/.golangci.yml` and `template/.golangci.yml`) enables `usestdlibvars` (standard-library HTTP/time constants), `iotamixing` (no mixed `iota` and explicit values in one `const` block), and `exhaustive` with `default-signifies-exhaustive: true` (enum switches without a `default:` branch must cover every named constant; switches with an explicit `default:` branch pass so defensive fallbacks over open/external enums stay ergonomic). Existing Go repositories adopt config additions by updating their local `.golangci.yml`.
- `checkgate structure [--cwd <dir>] [--shrink]` runs the same pinned `structure-lint` binary (`go/tools/structure-lint.json`, freshly extracted from the SHA-256-verified archive in `$XDG_CACHE_HOME/standards`) in `--managed --lang go` mode with the same `standards.json` and Git-ignored scope and compares findings (including `scattered-string-domain` and `magic-numeric-branch`) against `<dir>/.baselines/structure-go.json` (or requires zero findings when that file does not exist). Mixed TypeScript+Go repositories keep `.baselines/structure.json` and `.baselines/structure-go.json` disjoint so each language can ratchet independently.

## CI

Run the gates in CI through the reusable workflow; [CI](ci.md) covers calling it, the status context to require and releases.
