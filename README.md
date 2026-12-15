# standards

Shared code-quality gates, CI, project template and Renovate preset for TypeScript, Go and Rust repositories.

Each consumer keeps its own `check` command, scopes, exceptions and baselines, with the TypeScript gate settings in one `standards.json`. This repository supplies the tools, presets, the reusable workflow and the template they share.

## Develop

```sh
bun install --frozen-lockfile
bun run check
```

## Create a project

```sh
bunx @shaulavo/standards@<version> new my-lib --preset ts-library
```

## Docs

- [Repository contract](docs/repo-contract.md)
- [Fresh-checkout setup](docs/setup.md)
- [Creating a new project](docs/new-project.md)
- [Adopting an existing repository](docs/adoption.md)
- [Gates and adapters](docs/gates.md)
- [CI, required checks and releases](docs/ci.md)
- [Baselines](docs/baselines.md)
- [Prepare and verify a release](docs/release.md)
- [Merge guard](docs/merge.md)
- [Skills](docs/skills.md)
- [Layout and fixture cases](docs/layout.md)
