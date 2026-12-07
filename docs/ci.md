# CI

## The reusable workflow

Call `check.yml` by full SHA. It sets up the requested toolchains (`bun`, `node`, `go`), installs dependencies from the lockfile or `go.mod`, and runs your check command once:

```yaml
permissions:
  contents: read
  pull-requests: write

jobs:
  check:
    uses: ShaulLavo/standards/.github/workflows/check.yml@<sha> # v0.x.y
    with:
      toolchains: bun node
      comment: true
```

`comment` defaults to `false`. Existing callers with read-only `contents: read` permissions keep working without changes and still receive a GitHub Actions step summary.

Optional workflow inputs `ingest-url`, `ingest-audience`, and `report-source` forward to `standards report` (`STANDARDS_INGEST_URL`, `STANDARDS_INGEST_AUDIENCE`, and `STANDARDS_REPORT_SOURCE`). When omitted, they fall back to the caller repository's `vars.STANDARDS_INGEST_URL`, `vars.STANDARDS_INGEST_AUDIENCE`, and `vars.STANDARDS_REPORT_SOURCE`. `check.yml` declares no `permissions:` block so callers without `id-token: write` continue passing unchanged; callers that opt into OIDC metrics ingest grant `id-token: write` on the calling workflow or job.

## Sticky PR comments and `standards report`

When `STANDARDS_REPORT_DIR` is set to a directory path, every gate command writes a JSON record of its status, summary, failure excerpt, optional collapsible details Markdown (such as `size` artifact tables and `codequality` complexity breakdowns), and duration into that directory. Local runs leave `STANDARDS_REPORT_DIR` unset and write nothing.

Custom repo steps (builds, unit/browser tests, benchmarks, bundle checks) can run directly under `standards report run` to stream output live, capture non-fatal build/tool warnings and runtime test errors even on exit `0`, capture failure excerpts on non-zero exits, and record the row automatically:

```sh
standards report run --gate build --summary "packages built" -- bun run build
standards report run --gate unit --summary "tests passed" --fail-on-warnings -- bun test
```

`standards report run` extracts and deduplicates warnings from Vite/Rolldown, Astro, esbuild/Bun, Cargo/rustc, `tsc`, Go/cgo/ld/clang, Node/Bun runtime deprecations, GitHub `::warning::` commands, and out-of-the-box runtime test errors (React 18/19 warnings, `UnhandledPromiseRejection`, uncaught JS errors). Because plain Node/Bun `console.error()` and browser `pageerror` events emit no default severity prefix, test harnesses wanting those captured on passing runs should log them prefixed with `console.error:`, `[console.error]`, `pageerror:`, `[pageerror]`, or `[browser error]`. With `--fail-on-warnings`, a passing command that emits warnings exits `1` (`findings`) — including when an incomplete scan still observed warnings — while an incomplete scan that observed no warnings (such as a dropped line over 16 KiB or a forced post-exit pipe close) fails closed with exit `2`.

`standards report run` also extracts test-runner telemetry (`passed`, `failed`, `skipped`, `todo`, `retried`, and the top 5 slowest test files or packages) from `bun test`, Vitest, Playwright, `cargo test`, and `go test` output in the same streaming pass. Non-zero skipped/todo/retried counts appear in the gate table row, the top 5 slowest files render in a collapsed `<details>` table, and only the compact counters (`skipped`, `todo`, `retried`) are forwarded to `ci-metrics` ingest.

`standards report run` and `standards report record` also accept `--cache <hit|miss|partial>` (or auto-detect Turborepo and `go test` cache summaries when omitted), displaying `cache: hit|miss|partial` in the gate row and forwarding `metrics.cache` to `ci-metrics`. When `STANDARDS_INGEST_URL` is configured (or `--baseline-timings <path>` is passed), `standards report` renders notable per-gate duration deltas (`>= 1s` and `>= 20%`) against comparable 14-day default-branch medians (`baselineGateP50Ms`), suppressing deltas for duplicate gate names and carried-over rerun rows.

Workflows that already capture a step's log file can append a row via `standards report record`:

```sh
standards report record --gate tests --status pass --summary "501 passed" --duration-ms 4200 --log-file test.log --details-file tests-summary.md --metrics-json '{"inputs":501,"unit":"tests","findings":0}'
```

`standards report record` also accepts `--metrics-file <path>`, `--producer-job <job>` (defaults to `GITHUB_JOB`), and `--producer-attempt <n>` (defaults to `GITHUB_RUN_ATTEMPT`). When `--log-file` is passed, warnings are extracted into `metrics.warnings` and a collapsed `<details>` block (and for non-passing rows without `--excerpt`/`--excerpt-file`, the redacted 30-line tail is captured as the failure excerpt).

`standards report` reads that directory, writes the unified Markdown table and collapsible detail sections to `GITHUB_STEP_SUMMARY` (or `--summary-file`), and with `--comment` creates or updates one sticky PR comment identified by `<!-- standards:ci-report:<marker> -->` (default marker `check`). Before updating a PR comment, `standards report` checks the pull request's current live `head.sha` so superseded or manually re-run older runs keep their step summary without overwriting a newer commit's comment. PR comments cap trailing detail sections to stay within GitHub's comment size limit while preserving the main table and failure excerpts. Fork pull requests, non-PR runs, stale heads, missing `GITHUB_TOKEN`, and read-only comment API errors skip or warn without failing CI.

### Structured metrics ingest

When `--ingest-url <url>` or `STANDARDS_INGEST_URL` is configured, `standards report` posts a structured JSON payload (`schemaVersion: 1`) containing gate metadata, provenance, and structured `metrics`, never free-text `summary`, `excerpt`, `warnings`, or `details`. Recorded `metrics` fields include input and finding counts (`inputs`, `unit`, `findings`), baseline-allowed debt counts (`baselineAllowed`), inline suppression directive counts (`suppressions`), extracted warning counts (`warnings`), artifact byte sizes (`artifacts`), complexity snapshots with max, median, and P95 scores (`complexity`), and bounded worst-function hotspots (`hotspots`, top 25 production plus top 10 test or tooling functions). Ingest runs independently of `--comment` and fails open (10-second total timeout, at most one retry on 5xx or network errors, redacted stderr warnings) without affecting step summaries, PR comments, or exit code:

- `--ingest-url <url>` / `STANDARDS_INGEST_URL`: HTTPS endpoint URL (`http://localhost` and `http://127.0.0.1` are allowed for local tests).
- `--ingest-audience <aud>` / `STANDARDS_INGEST_AUDIENCE`: OIDC JWT audience (defaults to the ingest URL's origin).
- `--report-source <id>` / `STANDARDS_REPORT_SOURCE`: publisher identifier distinct from `--marker` (defaults to `GITHUB_JOB` or `default`).
- `--ingest-token <token>`: optional explicit bearer token; when omitted, `standards report` exchanges a GitHub Actions OIDC JWT via `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN`.

Jobs that use `uses: ShaulLavo/standards/actions/setup@<sha>` instead of `check.yml` can add the same report in two steps:

```yaml
- name: Check
  id: check
  env:
    STANDARDS_REPORT_DIR: ${{ runner.temp }}/standards-report
  run: bun run check

- name: Report
  if: always()
  timeout-minutes: 5
  env:
    REPORT_STATUS: ${{ cancelled() && 'cancelled' || (steps.check.outcome == 'skipped' && job.status || steps.check.outcome) }}
    GITHUB_TOKEN: ${{ github.token }}
    STANDARDS_REPORT_DIR: ${{ runner.temp }}/standards-report
  run: |
    args=(report --status "$REPORT_STATUS")
    if [ "$REPORT_STATUS" != "cancelled" ]; then
      args+=(--comment)
    fi
    node_modules/.bin/standards "${args[@]}"
```

Jobs that already build can run `uses: ShaulLavo/standards/actions/setup@<sha>` and the gate commands as steps instead.

## Requiring the check

The workflow emits one status context, `<caller job id> / check`. With the caller job above, require **`check / check`** on the protected branch. Leave `name:` off the caller job so the context keeps its ID, and don't path-filter the caller workflow: a required check that never starts stays pending and blocks the merge.

[ShaulLavo/standards-caller-fixture](https://github.com/ShaulLavo/standards-caller-fixture) is a minimal Bun package that calls `check.yml` from job `quality`, and proves:

- **The context.** Its pull request emits exactly one check run, `quality / check`, from the `github-actions` app ([#1](https://github.com/ShaulLavo/standards-caller-fixture/pull/1)).
- **Where setup resolves.** Inside `check.yml`, `$/actions/setup` resolves against the called workflow's repository and commit. The run downloads `ShaulLavo/standards@<pinned sha>` and runs the step as `ShaulLavo/standards/actions/setup@<pinned sha>`. The fixture keeps a decoy `actions/setup` of its own that fails if it ever runs, and it never does.
- **One run of the check.** The job runs the caller's `check` script once: one job, one `bun test` and one test marker in the log.
- **Blocking.** `main` requires `quality / check` (app `github-actions`, admins included). A pull request whose `check` fails is blocked, and a merge attempt is refused even with admin rights ([#2](https://github.com/ShaulLavo/standards-caller-fixture/pull/2), left open on purpose).

## Releasing

`.github/workflows/release.yml` runs on a push to `main` that changes `package.json`, and on manual dispatch from `main`. Pull requests never trigger it. To release, bump `version` in `package.json` in its own pull request. Each job holds one permission:

1. **pack** (`contents: read`) does nothing more when npm already has the version. Otherwise it installs from the lockfile and runs `bun run check` with `STANDARDS_PACK_DIR` set, so the packaging tests keep the tarball they checked. It uploads that tarball and its `SHA256SUMS` as an artifact named for the run attempt.
2. **publish** (`id-token: write`) downloads that artifact by ID, checks it holds only the tarball and its checksum, verifies the checksum, inspects the packed `package/package.json` without executing anything (requiring `@shaulavo/standards`, the recorded version and no `publishConfig`), and runs `npm publish <tarball> --registry https://registry.npmjs.org/ --provenance --access public --ignore-scripts`. It runs no repository code: it installs Node.js through the SHA-pinned `actions/setup-node` with caching disabled, and a tarball publish runs no lifecycle scripts. Authentication is npm trusted publishing through GitHub's OIDC token; there is no npm token.
3. **tag** (`contents: write`) reads npm's SLSA provenance for the version and requires that it names this repository, `.github/workflows/release.yml` on `main`, and the published tarball's digest. It creates both the `v<version>` and `go/v<version>` tag refs at that commit with create-only API calls, verifies both tags point there (rejecting an existing tag on another commit), and creates the GitHub release against `v<version>` with `--verify-tag --target <commit>`. A version without provenance is never tagged automatically.

If `publish` fails before npm accepts the version, rerunning failed jobs reuses the checked artifact and retries the publish. If npm accepts a publish but the job still reports failure, rerun **all** jobs or dispatch the workflow from `main`: rerunning only failed jobs keeps `pack`'s earlier `publish=true` output and retries an already-published version. Once `pack` sees the version on npm, `publish` skips and `tag` derives the commit from npm's provenance. If GitHub rejects tagging an older, unreferenced commit that modified workflows, create the tag by hand at the commit SHA printed by the provenance step and retry `tag`.
