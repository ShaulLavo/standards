# Repository contract

This document defines the rules every repository built on `@shaulavo/standards` follows, whether it starts from `standards new` or adopts the gates by hand. `standards doctor` verifies each rule it can observe and cites the matching section anchor below when a check fails.

## Entry points

- **One `check` command.** `package.json` defines a `check` script that runs every static gate and product test CI runs. Run it locally the same way CI runs it.
- **Verification map in `AGENTS.md`.** `AGENTS.md` contains a `## Verification map` section naming the routine `check` command, the repo's product verification procedure (a `verify-<app>` skill or packed-tarball smoke test for libraries), and when to run `create-verification-skill` and `maintain-verification-skill`.
- **`CLAUDE.md` symlink.** `CLAUDE.md` is a symbolic link pointing to `AGENTS.md` so every harness reads one file.
- **Short `README.md`.** Keep `README.md` short (about 30 lines): a one-sentence description, install and check commands, and links to `docs/`.

## Shared config

- **One `standards.json`.** The Git top-level holds `standards.json`, the only config for the Oxlint, Oxfmt, Knip, jscpd and cccc gates. The gates generate `.oxlintrc.json` and `.oxfmtrc.json` from it at the root, and `.gitignore` lists both as `/.oxlintrc.json` and `/.oxfmtrc.json`. The tools' own config files are superseded and fail the gates ([gates](gates.md#standardsjson)).
- **Shared presets, never copies.** The generated Oxlint config extends the shared base preset, or the React preset when any workspace package depends on `react`, and formatting starts from the shared Oxfmt style. Extend `@shaulavo/standards/config/tsconfig/{bun,dom,nodenext}.json` in the root `tsconfig.json`. If TypeScript lives only in workspaces, omit the root config. The doctor checks the preset of every `tsconfig.json` in a declared workspace. At least one project is required.
- **Reasoned local overrides.** Any rule override, style override or `exclude` entry in `standards.json`, and any override in a local tsconfig, carries a comment explaining why it exists.
- **One owner per tool version.** Consumers install `@shaulavo/standards` as an exact `devDependency` and `typescript` 7 or later (ts-go) for editor and `tsc` support. Do not add direct dependencies on tools `@shaulavo/standards` owns (`oxlint`, `oxfmt`, `knip`, `jscpd`, `publint`, `oxc-plugin-react-compiler`, `oxlint-plugin-eslint`, `oxlint-tsgolint`, `fast-check`) or retired npm analyzers replaced by its native binaries (`unknot`).
- **Property tests.** Use `import * as fc from '@shaulavo/standards/dist/fast-check.js'` in tests. This entry point re-exports the pinned library's named exports and types. Keep generators and assertions in the project that owns the behavior.
- **Minimum package version.** Template-managed repositories set `minVersion` in `standards.json`. Every `standards` command except `tools`, `new` and `report` validates `standards.json` first and fails with exit code 2 when the installed `@shaulavo/standards` package is older than `minVersion` or the file is malformed.

## CI

- **Reusable workflow or steps inside an existing build job.** Public repositories call `ShaulLavo/standards/.github/workflows/check.yml@<sha>` when static checks form their own job, or call `ShaulLavo/standards/actions/setup@<sha>` and the gate commands as steps inside a job that already builds.
- **SHA-pinned actions.** Every external action and reusable workflow in `.github/workflows/*.yml` is pinned by its full 40-character hexadecimal commit SHA (with a `# vX.Y.Z` tag comment). Only local `./` and reusable-workflow `$/` references omit a SHA.
- **Net job count does not increase.** Adoption must not add hosted jobs or duplicate builds.
- **Private repositories.** Private repositories without GitHub Actions ship no workflow files under `.github/workflows/`. Run `bun run check` locally and post the exact commands and results in each pull request.

## Exceptions

- **Exceptions live next to the code.** Keep overrides, inline suppressions, and baselines inside the consumer repository. `@shaulavo/standards` never names consumer repositories.
- **Reasons required.** Every inline `oxlint-disable` directive carries `-- <reason>`, and every baseline entry carries a trimmed, single-line, non-empty `reason`.
- **Shrink-only baselines.** Zero mode is the default. Where a baseline exists, it only shrinks over time; never add new debt without an explicit, reviewed change.
- **Data PR before gate PR.** A new or relocated baseline file lands in a dedicated data pull request before the pull request that turns on the gate ([baselines](baselines.md)).

## Product checks

- **Builds, product tests, and verification skills stay consumer-owned.** Building artifacts, running unit and integration tests, packing and smoking libraries, and maintaining `.agents/skills/verify-<app>/` belong to the consumer repository, never to `@shaulavo/standards`.
- **Libraries verify the packed tarball.** Build once, pack with `--ignore-scripts`, run `standards publint` on that tarball, and install the same tarball into an isolated consumer to import and exercise its public exports.

## Adoption

- **New projects.** Start from `standards new` ([creating a new project](new-project.md)).
- **Existing repositories.** Adopt by hand in one reviewed pull request per gate set instead of running an unsolicited `copier copy` over an existing tree ([adopting an existing repository](adoption.md)). Put fixtures in place for any local invariants before deleting duplicate wrapper scripts.

## Staying current

- **Template answers and Renovate.** Keep `.copier-answers.yml` (for template-managed configs) and `renovate.json` extending `github>ShaulLavo/standards//renovate/default`.
- **Ordinary reviewed pull requests.** Updates arrive as weekly grouped Renovate pull requests (plus separate Copier template pull requests when managed configs change) with `automerge` disabled. Review each diff and merge once CI is green.

## Checks enforced by `standards doctor`

`standards doctor` checks every observable rule above alongside tool preflights and lockfile verification:

| Check             | Rule anchor        | What it checks                                                                                                       |
| ----------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `check-script`    | `#entry-points`    | `package.json` defines a non-empty `scripts.check`.                                                                  |
| `agents-doc`      | `#entry-points`    | `AGENTS.md` contains `## Verification map` and `CLAUDE.md` symlinks to `AGENTS.md`.                                  |
| `owned-tools`     | `#shared-config`   | No workspace package declares direct dependencies on tools owned by `@shaulavo/standards`.                           |
| `tsconfig-preset` | `#shared-config`   | The root project or each discovered workspace project extends a shared preset.                                       |
| `workflow-pins`   | `#ci`              | Every external `uses:` in `.github/workflows/*.{yml,yaml}` uses a 40-hex commit SHA with a trailing version comment. |
| `renovate`        | `#staying-current` | `renovate.json` exists and extends `github>ShaulLavo/standards//renovate/default`.                                   |

## Exceptions for `ShaulLavo/standards` itself

`ShaulLavo/standards` runs the same `doctor` checks against itself, with three explicit exceptions where the repository is the provider rather than a consumer:

- **No `.copier-answers.yml` and no `minVersion`.** This repository is the template source (`copier.yml` and `template/`), not a rendered copy of itself, and its `standards.json` always matches the code beside it.
- **Pinned analyzers in `dependencies`.** `package.json` declares `oxlint`, `oxfmt`, `knip`, `jscpd`, `publint`, and `oxc-plugin-react-compiler` in `dependencies` because this package ships them (while `actionlint`, `cccc`, `structure-lint`, and `cargo-machete` are pinned native binaries in `standards tools --json`). `doctor` skips `owned-tools` for `@shaulavo/standards`.
- **Local preset paths.** `tsconfig.json` extends `./config/tsconfig/bun.json` directly instead of resolving through `node_modules/@shaulavo/standards`.
