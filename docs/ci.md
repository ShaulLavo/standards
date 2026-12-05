# CI

## The reusable workflow

Call `check.yml` by full SHA. It sets up the toolchains, installs dependencies from the lockfile and runs your check command once:

```yaml
jobs:
  check:
    uses: ShaulLavo/standards/.github/workflows/check.yml@<sha> # v0.x.y
    with:
      toolchains: bun node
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

`.github/workflows/release.yml` runs on a push to `main` that changes `package.json`, and on manual dispatch from `main`. Pull requests never trigger it. To release, bump `version` in `package.json` in its own pull request.

1. **publish** (`contents: read`, `id-token: write`) skips everything else when npm already has the version. Otherwise it installs from the lockfile and runs `bun run check` with `STANDARDS_PACK_DIR` set, so the packaging tests keep the tarball they checked. It uploads that tarball as a run artifact and publishes it with `npm publish <tarball> --provenance --access public`. Publishing a tarball runs no lifecycle scripts, so nothing is built twice. Authentication is npm trusted publishing through GitHub's OIDC token; there is no npm token.
2. **release** (`contents: write`) runs only when the tag `v<version>` is missing. It runs one command, `gh release create`, which tags the pushed commit and creates the GitHub release. No other job can write to the repository.

When a run fails after the publish, rerun the failed jobs: npm then has the version, so publish skips and release tags it.
