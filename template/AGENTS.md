# Working in this repository

- Hand-written code is TypeScript. Keep nesting at three levels or fewer and avoid nested ternaries.
- Configs extend `@shaulavo/standards` presets; never duplicate tools owned by `@shaulavo/standards` in `devDependencies`.

## Verification map

- **Routine:** `bun run check` before every commit.
- **Library packages:** when `test/pack.test.ts` is present, it builds `dist/`, packs the tarball without lifecycle scripts, runs `standards publint` on that tarball, installs it into an isolated consumer, and imports its public export.
- **Product verification:** once a real app, CLI, or service exists, use `create-verification-skill` to add a `verify-<app>` skill, and `maintain-verification-skill` to keep it current.
- **Private repositories:** when GitHub Actions is disabled, run `bun run check` locally and post the exact commands and results in each pull request.

## Tests

Keep the smallest set of tests that tells correct behavior apart from a plausible wrong implementation. Assert outcomes and public contracts rather than mirroring internal structure.
