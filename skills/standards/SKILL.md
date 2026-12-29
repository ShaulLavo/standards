---
name: standards
description: Start a repository from @shaulavo/standards, adopt its shared quality gates in an existing repository, land shrink-only baselines through a data PR before a gate PR, read gate failures and CI reports, merge with standards merge, and keep product checks consumer-owned. Use when setting up, changing, or debugging @shaulavo/standards gates, baselines, CI workflows, or repository contracts.
license: MIT
---

# Standards workflow

Follow [docs/repo-contract.md](https://github.com/ShaulLavo/standards/blob/main/docs/repo-contract.md) as the single written source for what a consumer repository looks like. Run `standards doctor` to verify every observable contract rule; each failure names the matching anchor in `docs/repo-contract.md`.

## Starting a new repository

Use `standards new` for greenfield repositories only. Never run an unsolicited `copier copy` over an existing codebase.

```sh
bunx @shaulavo/standards@<version> new my-lib --preset ts-library
```

`standards new` requires Bun, Git, and the pinned Copier release (`uv tool install copier==9.19.1`). It renders the task-free template in a staging directory, validates the rendered `standards.json` against the installed package version, initializes Git, and runs `bun install`. Run `bun run check` inside the new directory before the first commit.

## Adopting in an existing repository

Adopt through a reviewed pull request, one gate set at a time:

1. **Choose the CI path.** Use the reusable workflow (`ShaulLavo/standards/.github/workflows/check.yml@<40-hex-sha> # vX.Y.Z`) when static checks form their own job. Use `ShaulLavo/standards/actions/setup@<40-hex-sha> # vX.Y.Z` plus gate steps inside an existing job when checks share a build or test job. Private repositories without GitHub Actions ship no workflow files and post exact local `bun run check` commands and results in each pull request.
2. **Pin versions in one place.** Add `@shaulavo/standards` at an exact version and `typescript` 7 or later (ts-go) to `devDependencies`. Remove direct dependencies on tools `@shaulavo/standards` owns (`oxlint`, `oxfmt`, `knip`, `jscpd`, `publint`, `oxc-plugin-react-compiler`) and retired npm analyzers replaced by its native binaries (`unknot`). Pin every external GitHub Action by full 40-hex commit SHA with a trailing `# vX.Y.Z` comment.
3. **Move configs into `standards.json`.** Put one `standards.json` at the Git top-level with `oxlint`, `oxfmt`, `knip`, `dupes` and `codequality` sections in each tool's native shape, and one `exclude` list replacing `ignorePatterns`, `.oxfmtignore`, jscpd `ignore` and cccc `exclude`. The gates pick the Oxlint preset (React when any workspace package depends on `react`) and generate `.oxlintrc.json` and `.oxfmtrc.json` at the root: add `/.oxlintrc.json` and `/.oxfmtrc.json` to `.gitignore` and delete the old config files, which the gates reject as superseded. Point `tsconfig.json` at `@shaulavo/standards/config/tsconfig/{bun,dom,nodenext}.json`. Remove Prettier dependencies and configs. Document any local override with a reason comment. See [docs/gates.md](https://github.com/ShaulLavo/standards/blob/main/docs/gates.md#standardsjson).
4. **Preserve invariants before deleting duplicate wrappers.** Before removing local jscpd, source-language, or Unknot scripts, confirm every invariant they enforced has a test covering it, and search the repository to prove no remaining caller reads the deleted files or flags.
5. **Keep net job count flat or lower.** Record hosted jobs per pull request and per `main` push before and after adoption. Update any aggregate verdict job to read the new job IDs, and confirm the emitted `<caller job id> / check` context on a real run before retiring an old required check.
6. **Add update wiring.** Keep `renovate.json` extending `github>ShaulLavo/standards//renovate/default` and `AGENTS.md` with a `## Verification map` section plus a `CLAUDE.md` symlink pointing to `AGENTS.md`.

## Adding or relocating a baseline

`standards dupes` and `standards structure` run in zero mode by default: any finding fails, with no Git history required. Use a baseline only when adopting existing debt.

A baseline missing at the comparison base allows nothing, so every new or relocated baseline lands in two pull requests:

1. **Data PR.** Land `.baselines/dupes.json` or `.baselines/structure.json` while the previous gate or zero mode is still active. Every entry needs a non-empty `key`, a positive integer `allowance`, and a trimmed, single-line, non-empty `reason`. Review the baseline file as data.
2. **Gate PR.** Turn on `standards dupes` or `standards structure` once the data PR is on the base branch.

Baselines only shrink:

- Run `standards dupes --shrink` or `standards structure --shrink` after fixing debt to delete stale entries and lower allowances while preserving consumer-owned extra fields and entry order.
- Never add an entry or raise an allowance silently; edit by hand in a reviewed pull request only when justified.

## Component and hook files

Enable `structure.componentFiles` in `standards.json` for React or Solid. Run `standards structure` to check JSX and TSX files and hooks in TypeScript. Keep each component and each hook in its own file. A list can share a file with its item, and a private helper component of up to 15 lines can stay with its parent. Move other top-level functions to a nearby utils file.

If the gate already runs, put existing `component-files <path>` findings in the [staged list](https://github.com/ShaulLavo/standards/blob/main/docs/baselines.md#adding-a-rule-to-an-existing-structure-baseline) while the rule is off. Move them to `entries` when enabling it in a later PR. Split listed files when changing them substantially and run `standards structure --shrink`. A one-line fix can stand alone.

## Reading gate failures and CI reports

Every gate distinguishes findings from untrustworthy runs:

- **Exit 0:** scanned at least one input and found zero problems.
- **Exit 1:** scanned inputs and found policy violations (lint errors, formatting diffs, unused code, baseline growth, stale entries, or contract violations). Fix the code, shrink stale baseline entries, or add a reasoned inline `oxlint-disable-next-line <rule> -- <reason>` only when the rule cannot be satisfied cleanly.
- **Exit 2:** fail-closed stop. Causes include a missing or invalid `standards.json`, a superseded tool config still present, a generated config Git doesn't ignore, a rejected flag that weakens enforcement, zero scanned inputs, a missing comparison base in baseline mode, an older `@shaulavo/standards` than the `standards.json` `minVersion`, or malformed analyzer output. Read the stderr line for the exact remediation command.

When `STANDARDS_REPORT_DIR` is set in CI, each gate records its status, summary, failure excerpt, and duration. `standards report --status <outcome> --comment` renders those records to `GITHUB_STEP_SUMMARY` and updates one sticky pull request comment (`<!-- standards:ci-report:check -->`). Inspect the failed gate row's excerpt first, then reproduce with the same `bun run check` command locally.

## Merging with `standards merge`

Use `standards merge <pr>` (or `--dry-run` first) instead of bypassing branch checks. It merges via `gh pr merge <pr> --squash --match-head-commit <head>` only when five checks hold:

1. The pull request is open and not a draft.
2. An effective writer (`admin`, `maintain`, or `write` permission) posted a visible top-level `APPROVE @ <40-hex-sha>` verdict with no later `CHANGES REQUESTED` or ambiguous edit.
3. `head` equals the approved SHA, or every file changed since the approved ancestor SHA is Markdown (`*.md`).
4. The base branch has no active merge queue.
5. Every required check from branch protection and rulesets passed on `head` in the latest check suite.

If `standards merge` refuses, fix the named condition rather than working around the guard.

## Preserving consumer-owned product checks

Keep builds, unit and integration tests, release workflows, and product verification inside the consumer repository. Do not move product-specific rules or names into `@shaulavo/standards`.

- **Libraries:** build once, pack with `npm pack --ignore-scripts`, run `standards publint <tarball>` on that tarball, and install the same tarball into an isolated consumer to import and exercise its public exports.
- **Apps, CLIs, and services:** keep a `## Verification map` in `AGENTS.md`, maintain a project-local verification skill (for example `.agents/skills/verify-<app>/`, or `.cursor/skills/verify-<app>/` via **create-verification-skill** on Cursor), and keep its feature map current with the **maintain-verification-skill** skill.
