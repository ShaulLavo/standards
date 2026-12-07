# Baselines

`standards dupes`, `standards structure`, and `checkgate structure` run in zero mode by default: any finding fails. A repository with existing debt records it in a baseline file, and the gate then fails on anything the file doesn't allow.

| Gate                  | Baseline file                        | Key                                                                                   | Measure                                                           |
| --------------------- | ------------------------------------ | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `dupes`               | `.baselines/dupes.json`              | jscpd's clone fingerprint (`jscpdCloneHash/v1`)                                       | clone pairs sharing that fingerprint                              |
| `standards structure` | `<dir>/.baselines/structure.json`    | the rule and structure-lint's own TS key, such as `scattered-string-domain .::open`   | the rule's measured value, such as comparison sites or line count |
| `checkgate structure` | `<dir>/.baselines/structure-go.json` | the rule and structure-lint's own Go key, such as `scattered-string-domain [go] p::k` | the rule's measured value, such as comparison sites or line count |

Keys depend on content, not position, so moving code without changing it keeps its key and measure.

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

Every entry needs a non-empty `key`, a positive integer `allowance`, and a trimmed, single-line, non-empty `reason`. Other fields, on entries or at the top level, belong to the repository and are kept as they are, for local validators to read.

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
