# Layout

Each directory has one owner. Directories appear as their first content lands.

| Path                            | Contents                                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------------------------- |
| `src/`                          | The `standards` CLI: the `standards.json` loader, per-tool adapters and the other gates.       |
| `config/`                       | Shared Oxlint, Oxfmt and tsconfig presets, and the `standards.json` schema.                    |
| `go/`                           | The `checkgate` Go module: baseline comparison and the golangci-lint pin.                      |
| `.github/workflows/check.yml`   | The reusable workflow. It sets up the requested toolchains and runs the caller's `check` once. |
| `.github/workflows/release.yml` | Publishes a new `package.json` version to npm and tags it ([CI](ci.md#releasing)).             |
| `actions/setup/`                | Composite action that installs toolchains and native tools and restores caches.                |
| `template/`, `copier.yml`       | Task-free Copier template for new projects and managed configs.                                |
| `renovate/`                     | Renovate preset that groups standards and internal package updates.                            |
| `skills/`                       | Portable agent skills and pinned upstream skill manifest (`skills/sources.json`).              |
| `.claude-plugin/`               | Claude Code plugin and marketplace manifests exposing the local skills.                        |
| `tests/fixtures/`               | Pass and fail cases for every gate, run by the fixture harness.                                |
| `tests/comparison/`             | One JSON corpus that both the TypeScript and the Go baseline comparisons must pass.            |

## Fixture cases

A case is a directory holding `case.json` and an optional `tree/` directory:

```json
{
  "description": "what the case proves",
  "command": ["node", "$STANDARDS_REPO/dist/cli.js", "oxlint"],
  "exitCode": 2,
  "stderr": ["expected diagnostic text"],
  "links": { "node_modules/@shaulavo/standards": "$STANDARDS_REPO" },
  "git": true
}
```

The harness copies `tree/` into a scratch directory, runs `command` there and checks the exit code and that each listed string appears in the output. `$STANDARDS_REPO` expands to this checkout. Cases run the built CLI, so `bun run check` builds first.

- A case with a nonzero `exitCode` must list at least one expected diagnostic, and expected text can't be blank.
- `links` creates symlinks in the scratch copy before the command runs, standing in for an installed package. Targets must stay inside this checkout.
- `git: true` initializes a Git repository in the scratch copy, for gates that list files with Git.
- A timeout (120 seconds), a death by signal, or processes left running after the command exits fail the case. The whole process group is stopped either way.
- Commands get a fixed environment: `PATH`, an empty home directory, a scratch `TMPDIR`, and Git kept from finding any repository or user config outside the scratch directory.
- `tree/` may not contain symlinks, and cases may not nest inside other cases.
- `bun test` and `tsc` skip `tests/fixtures/`, so fixture files are only ever run by their case commands.

Cases that need a broken tool copy the built package next to fake tool packages under `tree/pkg/node_modules/`, or link a shared one from `tests/fixtures/_fakes/`. Those fake executables are JavaScript, because Node won't run TypeScript from `node_modules`.

`tests/packaging/` packs the `dist/` that `check` already built with `npm pack --ignore-scripts`, runs `standards publint` on that tarball, and installs the same tarball into clean consumers with Bun's isolated and hoisted linkers and with npm. With `STANDARDS_PACK_DIR` naming an empty directory, the tarball stays there for the release workflow to publish. Each consumer also depends on competing `oxlint`, `oxfmt`, `knip` and `jscpd` packages whose binaries exit with a marker, so a gate that runs anything but the pinned copy fails. The oxfmt probe adds an unformatted file under a `standards.json` `exclude` entry and checks that neither `--check` nor write mode touches it.

`tests/comparison/` is the baseline comparison corpus ([baselines](baselines.md)); `tests/comparison.test.ts` runs it against the TypeScript comparison and `go/baseline/comparison_test.go` runs it against the Go comparison. `tests/merge.test.ts` runs the merge guard against recorded GitHub API fixtures and a mock `gh` CLI ([merge guard](merge.md)). `tests/actionlint.test.ts` downloads the pinned actionlint into a scratch cache and runs it on small repositories. `tests/skills.test.ts` runs `skills-ref` (`agentskills validate`) against `skills/*`, tests cold installation from `skills/sources.json`, and verifies dependency and harness-capability checks ([skills](skills.md)).
