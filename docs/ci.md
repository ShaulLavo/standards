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

## Fast checks for patch releases

`check.yml` runs `command` by default. To opt in, grant the caller job `actions: read` and `contents: read`, include Bun and Node in `toolchains`, set `fast-release: true` and supply a nonempty `fast-command`. Keep the caller job and the required check unconditional. Manual CI dispatch always runs the full command.

Before installing candidate dependencies, the workflow sets up tools from a pinned action and checks out the first parent in a separate worktree. It installs that parent's frozen Bun dependencies with scripts disabled. It runs the parent's installed Standards CLI, or builds the CLI there when checking Standards itself.

On a PR to `main`, the verifier compares the tested merge with its first parent and matches its second parent to the PR head. A push to `main` must advance one first-parent step from the event's `before` SHA. Only an exact release diff and a successful full CI run on that parent allow the shortcut. Missing history, an unavailable verifier, inconclusive GitHub evidence or an empty command leaves the ordinary checks in place.

In this repository, the fast command builds the CLI, checks formatting and the repository contract, runs compatibility and release tests, then packs and lints a tarball. A failed smoke check fails the job. Only a successful full command reaches the **Full CI verified** step in **check / check**. A fast run skips that step, so the next patch needs a full run.

## Releasing

Start on a clean branch from green `main`. Run these commands at the repository root.

```sh
bun install --frozen-lockfile
bun run build
node dist/cli.js release prepare --dry-run
node dist/cli.js release prepare
node dist/cli.js release verify --working-tree --json
```

Review the patch in `package.json`, both Copier defaults, the CI template and the equal-version compatibility fixture. Commit the prepared files together and open a pull request.

A push to `main` that changes `package.json` starts [release.yml](../.github/workflows/release.yml). Releases run one at a time. The workflow grants permissions separately to four jobs.

1. **qualify** has read access to contents and Actions. It runs `release verify --ci-proof --wait-ci` at the event SHA. An unchanged version stops here. A proven patch can proceed immediately. Otherwise the verifier waits for the exact main push to pass full CI. If CI took the shortcut while qualification waited, the verifier checks the parent proof again. Both paths enforce the release plan.
2. **pack** has read access to contents. It builds once and sets `STANDARDS_PACK_DIR` so the packaging tests keep the archive checked by publint, isolated and hoisted Bun installs, and npm. It uploads that archive, `SHA256SUMS` and `release-manifest.json` together and records the artifact ID and manifest digest.
3. **publish** has only `id-token: write`. The pinned action downloads the artifact by ID, verifies the digest, archive contents and package identities against the qualified plan, and publishes missing versions through npm trusted publishing with provenance and scripts disabled. It needs no npm token.
4. **tag** has only `contents: write`. The pinned action checks the registry bytes and provenance against the qualified commit and workflow. It creates missing `v<version>` and `go/v<version>` refs and the GitHub release for the primary tag. Conflicting refs fail the job.

Neither privileged job checks out the repository.

### Recovering a release

Use **Re-run failed jobs** on the original push, even after `main` advances. A successful pack keeps its artifact ID. If npm accepted the version before a failure, the publisher verifies the existing bytes and provenance and skips the matching write. A tag retry repairs missing refs or releases.

**Re-run all jobs** keeps the original commit but builds a fresh artifact with a new attempt number and ID. After a partial publish, prefer the retained artifact. A rebuild must match the published bytes. Never mix artifacts between attempts.

Manual release dispatch on `main` qualifies the current tip against its parent. It can repair that release only while the tip is still the commit that introduced the version. For an older release, rerun the original push.
