# Prepare and verify a release

Add a `release` object to the root `standards.json`. This example bumps one package and updates a version in a template.

```json
{
  "release": {
    "packages": [
      {
        "name": "example",
        "path": "package.json",
        "versionSync": ["template/defaults.yml"]
      }
    ],
    "versioning": "patch",
    "ci": {
      "workflow": ".github/workflows/ci.yml",
      "requiredJob": "check / check",
      "fullRunStep": "Full CI verified"
    },
    "tags": { "format": "v", "extraPrefixes": ["go/v"] }
  }
}
```

Each package needs its npm name and an exact path to its manifest. Paths start at the Git root. The optional `changelog` names a Markdown file. Set `requireGitHead` to require the release SHA in the published package or `deferRelease` to keep a GitHub release in draft until assets are ready. Both default to false.

For multiple packages, use `"tags": { "format": "package" }` to produce tags such as `example@0.3.1`. Version tags and extra prefixes apply to single-package releases. Set `"lockfile": "bun.lock"` if versioning needs to update Bun workspaces.

## Local preparation

Start on a clean branch with dependencies installed.

```sh
standards release prepare --dry-run --json
standards release prepare
standards release verify --working-tree --json
```

Direct `patch` mode increments every listed package by one patch. For `changesets`, install the project's locked `@changesets/cli`. Standards reads the workspace manifests, pending entries and `.changeset/config.json` from HEAD. It expands fixed groups and dependents and checks that `changeset status` agrees before running `changeset version`. The default policy allows only patch bumps below 1.0. Set `patchOnly` explicitly to override it. Prereleases and automatic Changesets commits are unsupported.

Dry runs stop after the audit. Each sync target must contain the old version as a complete token. For example, a bump of `0.2.20` updates `v0.2.20` and leaves `0.2.2` and `0.2.20+build` alone. Preparation checks the resulting Git diff, including new files. If a write or verification fails, inspect the edits in place. Commit the release yourself.

## CI and release qualification

Run a trusted copy of Standards with the required Git history available. The structural check reads the policy from the base commit.

```sh
standards release verify --base "$BASE_SHA" --head "$GITHUB_SHA" --json
```

Add `--ci-proof --repo "$GITHUB_REPOSITORY"` and the event arguments below to check GitHub Actions. Supply a token with Actions read permission in `GH_TOKEN` or `GITHUB_TOKEN`. Set `fullRunStep` to a distinct step in the required job that succeeds only after normal CI passes. The [reusable workflow](ci.md#fast-checks-for-patch-releases) uses `Full CI verified`. A successful shortcut cannot qualify the next release.

| Event arguments                             | Comparison                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------- |
| `--event pull_request --pr-head "$PR_HEAD"` | The tested merge against its first parent. Its second parent must equal the PR head.  |
| `--event push --before "$BEFORE"`           | The pushed commit against its first parent, which must equal the push's previous SHA. |
| `--event workflow_dispatch`                 | Always run full CI. Release qualification checks the tip against its first parent.    |

CI can skip full checks only on exit 0 with `eligible: true` and a successful parent proof. Exit 1 means findings. Exit 2 means the command could not verify the inputs or evidence. Run normal CI on either failure.

For release qualification, add `--wait-ci --timeout-seconds 3600`. Require exit 0 and `versionChanged: true` before packing. A valid plan with extra paths can qualify after successful full CI on the release SHA. In that case `eligible` stays false. If CI took the shortcut, Standards rechecks the parent proof. An unchanged version returns without polling.

## Bind the packed files to the release

Put only the final tarballs in a flat directory. Run this command once per artifact.

```sh
standards release manifest --dir pack --commit "$GITHUB_SHA" --repo "$GITHUB_REPOSITORY"
```

The command matches archive names and versions from `package/package.json` against the release plan. It writes `release-manifest.json` and `SHA256SUMS` in package order. Hashes use lowercase hexadecimal. The root package directory is `.`. Use `--out` to write the two files to another directory.
