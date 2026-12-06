# Fresh-checkout setup

Follow these steps after cloning `ShaulLavo/standards` or any TypeScript repository built on it.

## Prerequisites

- **Bun** 1.4 or later (`curl -fsSL https://bun.sh/install | bash`)
- **Node.js** 22.12 or later (used to run the `standards` CLI and npm packaging checks)
- **Go** 1.26 or later (used to run `go/` module tests and `checkgate golangci`)
- **Git**
- **Copier** 9.19.1, only needed for `standards new` and template tests (`uv tool install copier==9.19.1` or `pipx install copier==9.19.1`)
- **Lefthook**, optional for local git hooks (`lefthook install` after cloning)

## Verify a fresh checkout

```sh
bun install --frozen-lockfile
bun run check
```

In `ShaulLavo/standards`, `bun run check` builds `dist/`, runs every gate and `standards doctor` on the repository itself, then runs the unit tests, fixture cases, comparison corpus, packaging checks, and Copier template tests.
