# Creating a new project

Use `standards new` to scaffold a new repository from the task-free Copier template. Existing repositories do not use `standards new`; follow [adopting an existing repository](adoption.md) instead.

## Prerequisites

Install Bun, Git, and the pinned Copier release before running `standards new`:

```sh
uv tool install copier==9.19.1
```

If `copier`, `bun`, or `git` is missing from `PATH`, `standards new` exits with code 2 and prints the install command for each missing tool.

## Create a TypeScript library

```sh
bunx @shaulavo/standards@<version> new my-lib --preset ts-library
```

`--preset ts-library` sets the template answers for a public NodeNext + Bun TypeScript library with hooks enabled:

- `languages: [ts]`
- `ts_runtime: nodenext`
- `react: false`
- `surface: library`
- `visibility: public`
- `hooks: true`
- `adopt_configs_only: false`

`standards new` delegates rendering to `copier copy` in a temporary staging directory at the tag matching the installed package version (`v<version>`), validates the rendered `standards.json`, including its minimum version, before moving files into the target directory, initializes an empty Git work tree (`git init -q`), runs `bun install`, and prints the exact commands run plus next steps.

A TypeScript project gets one `standards.json` holding `minVersion`, its Knip entries and its jscpd scope, plus a `.gitignore` that ignores the generated `/.oxlintrc.json` and `/.oxfmtrc.json` ([gates](gates.md#standardsjson)). There are no separate Oxlint, Oxfmt, Knip or jscpd config files.

## Interactive mode and options

Omit `--preset` to answer Copier's prompts interactively (`ts_runtime`: `bun`, `dom`, or `nodenext`; `react`: `true` or `false`; `surface`: `library`, `web`, `cli`, or `service`; `visibility`: `public` or `private`; `hooks`: `true` or `false`).

Supported flags:

- `--preset ts-library` or `--preset go-library` selects a library preset and renders non-interactively.
- `--name <name>` overrides the package name (defaults to the target directory name).
- `--description <text>` sets the one-sentence description.
- `--template <source>` overrides the template source (defaults to `https://github.com/ShaulLavo/standards.git`).
- `--vcs-ref <ref>` overrides the template Git ref (defaults to `v<installed version>`).
- `--package <spec>` overrides the `@shaulavo/standards` dependency spec written to `package.json`.
- `--no-install` skips `bun install` after rendering.

## Next steps after creation

```sh
cd my-lib
bun run check
git add . && git commit -m "Initial commit"
```

If you want local pre-commit and pre-push hooks, run `lefthook install` once in the repository.
