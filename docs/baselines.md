# Baselines

`standards dupes`, `standards structure`, and `checkgate structure` run in zero mode by default: any finding fails. A repository with existing debt records it in a baseline file, and the gate then fails on anything the file doesn't allow.

| Gate                  | Baseline file                        | Key                                                                                                                                                                                                                                     | Measure                                                           |
| --------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `dupes`               | `.baselines/dupes.json`              | jscpd's clone fingerprint (`jscpdCloneHash/v1`)                                                                                                                                                                                         | clone pairs sharing that fingerprint                              |
| `standards structure` | `<dir>/.baselines/structure.json`    | the rule and structure-lint's own TS key, such as `scattered-string-domain .::open`, `magic-atomic-literal src/ipc.ts`, `magic-byte-width src/ring.ts`, `magic-numeric-branch src/state.ts`, or `long-boolean-chain src/guards.test.ts` | the rule's measured value, such as comparison sites or line count |
| `checkgate structure` | `<dir>/.baselines/structure-go.json` | the rule and structure-lint's own Go key, such as `scattered-string-domain [go] p::k` or `magic-numeric-branch [go] state.go`                                                                                                           | the rule's measured value, such as comparison sites or line count |

`dupes` keeps its baseline at the Git top-level, next to `standards.json`, wherever it runs from.

Keys depend on content or relative file path, not line numbers, so shifting lines inside a file keeps its key and measure. For per-file site rules (`magic-atomic-literal`, `magic-byte-width` and `magic-numeric-branch`), the measure is the net count of flagged sites in that file: lowering the count ratchets under `--shrink`, and `--shrink` removes the entry once the file has no flagged sites left for that rule (for `magic-numeric-branch`, when no cluster in the file reaches three distinct literals). Renaming the file changes its key, and a 1-for-1 intra-file literal swap keeps the same measure whenever the file's flagged-site count stays the same. `long-boolean-chain` works the same way per file, counting the chains over the limit; lowering `structure.booleanChain.maxOperands` can add entries, so fix or baseline them in the pull request that lowers it.

## The file

```json
{
  "entries": [
    {
      "key": "6123cf1c492ee2f7",
      "allowance": 2,
      "reason": "two parsers until the grammar split lands"
    }
  ]
}
```

Every entry needs a non-empty `key`, a positive integer `allowance`, and a trimmed, single-line, non-empty `reason`. Except for `staged` in the TypeScript structure baseline, other fields on entries or at the top level belong to the repository and are kept as they are, for local validators to read.

## Adding a rule to an existing structure baseline

If `standards structure` already runs, adding an allowance directly to `entries` fails because the comparison base has no record of it. To adopt `component-files` in two pull requests, first run with `structure.componentFiles` enabled locally to inspect the findings.

1. Keep the rule off in the data PR. Leave `entries` alone and add a top-level `staged` array to `.baselines/structure.json`. Each record has the same shape as an entry. Use a key such as `component-files src/panel.tsx`, the number of declarations to move as the allowance and a reason for the split.
2. After that PR merges, move the staged records into `entries`, remove `staged` and enable `structure.componentFiles`. The first active scan checks each key and count against the reviewed data on the base branch.

Only an inactive rule can have staged records. They grant no allowance in the working tree. The gate validates them, rejects duplicate keys and preserves them during `--shrink`. Once the data PR merges, adding a key or raising an allowance for that rule fails, even before activation. Moving lines keeps the same key. A smaller count requires `--shrink`.

## What fails

- a malformed file or a key listed twice (exit 2);
- a finding with no entry, or a measure above its allowance;
- an entry, or an allowance higher than the one, in the baseline at the comparison base. A baseline file that didn't exist at the base allows nothing, so a new baseline lands in its own data PR before the PR that relies on it;
- a stale entry: its finding is gone, or its measure dropped below the allowance.

`--shrink` deletes stale entries and lowers allowances to the measure, keeping every other field and the entry order. It never adds or raises anything, and running it twice gives the same file. There is no command that adds an entry; write it by hand and have it reviewed.

## The comparison base

Baseline mode reads the baseline file as it was at the comparison base. Zero mode never reads Git history.

- Pull request (`GITHUB_EVENT_NAME=pull_request`): the first parent of the synthetic merge commit. `HEAD` must be `GITHUB_SHA`, and its second parent the event's `pull_request.head.sha`, so a checkout of the branch itself is never read as the merge.
- Push: the event's `before` commit, which must be a full commit ID and a fetched ancestor of `HEAD` (which must be `GITHUB_SHA`). Only the all-zero ID, a push that created the branch, uses `HEAD^`. A force push has no comparison base and fails.
- Anywhere else, including local runs: the merge base of `HEAD` and `origin`'s default branch (`origin/HEAD` when fetched under `refs/remotes/origin/`, otherwise `origin/main`). On an up-to-date default branch that is `HEAD` itself.

When the base can't be resolved or proven, the gate fails with exit 2 and prints the fetch command that would fix it. It never picks another commit. The reusable workflow checks out with `fetch-depth: 2` and, on a push, fetches `before` and deepens the pushed history until it connects. A job that runs the gates as steps after the setup action must do the same itself.

`--shrink` computes the new file in memory and replaces it, atomically, only after the comparison against the base reached a verdict. A run that exits 2 leaves the file as it was.

The comparison is one pure function of the scan, the baseline and the baseline at the base. `tests/comparison/` holds its JSON corpus, which every implementation must pass.
