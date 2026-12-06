# standards

Shared code-quality gates, CI, project template and engineering skills for TypeScript, Go and Rust repositories.

Each consumer keeps its own `check` command, scopes, exceptions and baselines. This repository supplies the tools, presets, the reusable workflow and the template they share.

## Develop

```sh
bun install
bun run check
```

## Docs

- [Gates and adapters](docs/gates.md)
- [CI, required checks and releases](docs/ci.md)
- [Baselines](docs/baselines.md)
- [Merge guard](docs/merge.md)
- [Layout and fixture cases](docs/layout.md)
