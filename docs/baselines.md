# Baselines

`standards dupes` and `standards structure` run in zero mode by default: any finding fails. A repository with existing debt records it in a baseline file, and the gate then fails on anything the file doesn't allow.

| Gate        | Baseline file                     | Key                                                              | Measure                                                                                |
| ----------- | --------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `dupes`     | `.baselines/dupes.json`           | jscpd's clone fingerprint (`jscpdCloneHash/v1`)                  | clone pairs sharing that fingerprint                                                   |
| `structure` | `<dir>/.baselines/structure.json` | the rule and Unknot's own key, such as `long-file src/parser.ts` | the rule's measured value, such as the line count; 1 for rules that only mark presence |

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

Every entry needs a non-empty `key`, a positive integer `allowance` and a non-empty `reason`. Other fields, on entries or at the top level, belong to the repository and are kept as they are, for local validators to read.

## What fails

- a malformed file or a key listed twice (exit 2);
- a finding with no entry, or a measure above its allowance;
- an entry, or an allowance higher than the one, in the baseline at the comparison base. A baseline file that didn't exist at the base allows nothing, so a new baseline lands in its own data PR before the PR that relies on it;
- a stale entry: its finding is gone, or its measure dropped below the allowance.

`--shrink` deletes stale entries and lowers allowances to the measure, keeping every other field and the entry order. It never adds or raises anything, and running it twice gives the same file. There is no command that adds an entry; write it by hand and have it reviewed.

## The comparison base

Baseline mode reads the baseline file as it was at the comparison base. Zero mode never reads Git history.

- Pull request (`GITHUB_EVENT_NAME=pull_request`): the first parent of the checked-out merge commit, so check out the merge commit with `fetch-depth: 2`.
- Push: the event's `before` commit, or `HEAD^` when the push created the branch.
- Anywhere else, including local runs: the merge base of `HEAD` and `origin/main`. On an up-to-date `main` that is `HEAD` itself.

When the base can't be resolved, the gate fails and prints the fetch command that would fix it. It never compares with `HEAD` instead. The reusable workflow fetches what each case needs.

The comparison is one pure function of the scan, the baseline and the baseline at the base. `tests/comparison/` holds its JSON corpus, which every implementation must pass.
