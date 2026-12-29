# Adopting an existing repository

Adopt `@shaulavo/standards` in an existing repository through a reviewed pull request. Never run an unsolicited `copier copy` over an existing codebase.

## 1. Choose the CI path

- **Reusable job.** When static checks already run in their own job, replace that job with `uses: ShaulLavo/standards/.github/workflows/check.yml@<40-hex-sha> # vX.Y.Z` ([CI](ci.md)).
- **Steps in an existing job.** When static checks share a job that already builds artifacts or runs product tests, add `uses: ShaulLavo/standards/actions/setup@<40-hex-sha> # vX.Y.Z` and call the gate commands in that job.
- **Private repositories.** Keep Actions disabled and run `bun run check` locally, posting exact commands and results in each pull request.

Record the hosted job count per pull request and per `main` push before and after adoption. Adoption must not increase either count.

## 2. Install the package and replace configs

1. Add `"@shaulavo/standards": "<exact version>"` and `"typescript": "7.0.2"` (or newer TypeScript 7) to `devDependencies`.
2. Remove direct dependencies on tools `@shaulavo/standards` owns (`oxlint`, `oxfmt`, `knip`, `jscpd`, `publint`, `oxc-plugin-react-compiler`) and retired npm analyzers replaced by its native binaries (`unknot`).
3. Move the tool configs into one `standards.json` at the Git top-level ([gates](gates.md#standardsjson)):
   - Oxlint rules and overrides go in `oxlint`; nested `.oxlintrc.json` files become `overrides` entries. Drop `extends`: the gate picks the shared preset.
   - Keep formatting settings in `oxfmt` only where the repository's style really differs from the shared one.
   - `knip.json[c]` becomes `knip`, `.jscpd.json` becomes `dupes`, `cccc.toml` settings other than `exclude` become `codequality`, and the `projects` of every `structure-lint.toml` (TypeScript and Go alike) merge into one `structure.projects`, rewritten relative to the Git top-level.
   - Merge `ignorePatterns`, `.oxfmtignore`, jscpd `ignore`, cccc `exclude` and structure-lint `ignore` (rewritten relative to the Git top-level) into the top-level `exclude`, scoping an entry with `{ "paths", "tools" }` where the tools disagreed. Compare each gate's scanned file count before and after.
   - Add `/.oxlintrc.json` and `/.oxfmtrc.json` to `.gitignore`, delete the old files, and run `standards sync`. A leftover file fails the gates and names the key its settings belong in.
4. Point `tsconfig.json` at a shared tsconfig preset with `extends`.
5. Add `AGENTS.md` with a `## Verification map` section and symlink `CLAUDE.md` to `AGENTS.md`.
6. Add `renovate.json`:

```json
{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "extends": ["github>ShaulLavo/standards//renovate/default"]
}
```

If you want Copier to manage only the config files going forward without ever adding starter files, record `adopt_configs_only: true` in `.copier-answers.yml` when initializing Copier answers.

## 3. Migrate scripts and baselines

1. Point `package.json`'s `check` script at the shared gates while keeping your build and product tests intact.
2. Replace direct `oxlint` and `oxfmt` calls with `standards oxlint` and `standards oxfmt`. A script that calls a tool directly runs `standards sync` first and passes the generated root config with `-c`. This only enables non-type-aware Oxlint rules. Use `standards oxlint` for type-aware rules. Drop `--config` and `--root` from `standards codequality` calls. It always scans the whole repository.
3. Before deleting any local wrapper script (custom jscpd, source-language, or Unknot checks), confirm every invariant it enforced has a test in `@shaulavo/standards` and grep the repository to confirm no remaining caller reads the deleted files.
4. If the repository carries existing duplicate or structure debt, land the baseline file (`.baselines/dupes.json`, `.baselines/structure.json`, or `.baselines/structure-go.json` for `checkgate structure`) in a data pull request first, then enable the gate in a second pull request ([baselines](baselines.md)).
5. When a `@shaulavo/standards` upgrade adds a new default `structure-lint` rule (such as `scattered-string-domain`), fix the new findings in the upgrade pull request when you can. A repository that can't fix them all at once lands the upgrade and a baseline for the remaining findings in one migration pull request. The baseline judge rejects new entries for default rules, so that pull request's structure check fails, and it must fail only with "the entry is not in the baseline" (not-at-base) diagnostics. Every other check must pass. A reviewer confirms that, and the pull request is merged by override with the reason in its description. From then on, `standards structure --shrink` removes entries as the findings are fixed.
6. Update any aggregate CI verdict job to read the new job IDs, and verify the emitted status check context before retiring an old required check.

For the opt-in component rule, [record existing findings](baselines.md#enabling-component-files) when you enable it. That change can pass the gate with exact counts.

## 4. Verify

Run `bun run check` (including `standards doctor`), confirm the verdict matches `main`, and prove on a throwaway commit that a seeded violation fails each adopted gate before reverting it.
