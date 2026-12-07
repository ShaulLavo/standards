# Working in this repository

- Keep nesting at three levels or fewer and avoid nested ternaries. Hand-written web/JS code is TypeScript.
- Configs extend `@shaulavo/standards` presets (`.golangci.yml` for Go; `rustfmt.toml` and `clippy.toml` for Rust); never duplicate managed tools.

## Verification map

- **Routine:** run the repository check entrypoint (`bun run check`, or `./scripts/check.sh` in Go-only or Rust-only repositories) before every commit.
- **Library packages:** when `test/pack.test.ts` is present, it builds `dist/`, packs the tarball without lifecycle scripts, runs `standards publint` on that tarball, installs it into an isolated consumer, and imports its public export.
- **Product verification:** once a real app, CLI, or service exists, use `create-verification-skill` to add a `verify-<app>` skill, and `maintain-verification-skill` to keep it current.
- **Private repositories:** when GitHub Actions is disabled, run the routine check command locally and post the exact commands and results in each pull request.

## Tests

Keep the smallest set of tests that tells correct behavior apart from a plausible wrong implementation. Assert outcomes and public contracts rather than mirroring internal structure.
