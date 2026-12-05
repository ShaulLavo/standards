# Layout

Each directory has one owner. Directories appear as their first content lands.

| Path | Contents |
| --- | --- |
| `src/` | The `standards` CLI: per-tool adapters and the gates that need their own logic. |
| `config/` | Shared Oxlint, Oxfmt and tsconfig presets that consumers extend. |
| `go/` | The `checkgate` Go module: baseline comparison and the golangci-lint pin. |
| `.github/workflows/check.yml` | The reusable workflow. It sets up the requested toolchains and runs the caller's `check` once. |
| `actions/setup/` | Composite action that installs toolchains and native tools and restores caches. |
| `template/`, `copier.yml` | Copier template for new projects. |
| `renovate/` | Renovate preset that groups standards updates. |
| `skills/` | Portable agent skills. |
| `tests/fixtures/` | Pass and fail cases for every gate, run by the fixture harness. |
| `tests/comparison/` | One JSON corpus that both the TypeScript and the Go baseline comparisons must pass. |

## Fixture cases

A case is a directory holding `case.json` and an optional `tree/` directory:

```json
{
  "description": "what the case proves",
  "command": ["bun", "$STANDARDS_REPO/src/cli.ts", "dupes"],
  "exitCode": 1,
  "stderr": ["expected diagnostic text"]
}
```

The harness copies `tree/` into a scratch directory, runs `command` there and checks the exit code and that each listed string appears in the output. `$STANDARDS_REPO` expands to this checkout.

- A case with a nonzero `exitCode` must list at least one expected diagnostic, and expected text can't be blank.
- A timeout (120 seconds), a death by signal, or processes left running after the command exits fail the case. The whole process group is stopped either way.
- Commands get a fixed environment: `PATH`, an empty home directory, a scratch `TMPDIR`, and Git kept from finding any repository or user config outside the scratch directory.
- `tree/` may not contain symlinks, and cases may not nest inside other cases.
- `bun test` and `tsc` skip `tests/fixtures/`, so fixture files are only ever run by their case commands.
