# Merge guard

`standards merge <pr> [--repo <owner/repo>] [--dry-run]` checks a pull request against the merge rules before running `gh pr merge <pr> --squash --match-head-commit <head>`.

When `--repo` is omitted, the command resolves `<owner>/<repo>` from the current checkout with `gh repo view`. `--dry-run` evaluates every rule and prints the exact `gh pr merge` command without running it.

## Rules

A pull request merges only when all five conditions hold:

1. **Open and ready.** The pull request is `open` and not a draft.
2. **Valid writer approval.** All submitted, non-dismissed pull request reviews (fetched via paginated GraphQL `PullRequestReview` so `lastEditedAt` is preserved) and issue comments are rendered as CommonMark (`marked`) and parsed into an HTML DOM (`htmlparser2`), so escaped Markdown text (such as code and image alt text), HTML comments, `<details>` blocks, and blockquotes are handled by standard parsers rather than custom scanners.
   - Only a visible, top-level verdict paragraph whose sole inline content is `(?:Verdict:\s*)?APPROVE @ ([0-9a-f]{40})` or `(?:Verdict:\s*)?CHANGES REQUESTED @ ([0-9a-f]{40})` counts as a text verdict. Text inside blockquotes (including lazy continuations), code blocks, HTML comments, `<details>` blocks, lists, or mixed inline markup is ignored.
   - A review with `state: "CHANGES_REQUESTED"` also counts as a `CHANGES REQUESTED` verdict even without a text verdict paragraph.
   - If a single review or comment body contains conflicting verdicts (disagreeing kinds or SHAs), it is treated as an ambiguous veto rather than guessing.
   - Effective write access is verified per unique candidate verdict author via `GET /repos/{owner}/{repo}/collaborators/{username}/permission`. Only authors with `admin`, `maintain` or `write` permission count as writers; `read`, `triage` and `none` are ignored even when `author_association` is `MEMBER` or `COLLABORATOR`.
   - Ordering is fail-closed across edits and ties: a veto (`CHANGES REQUESTED` or ambiguous body) takes effect up to its `lastEditedAt` / `updated_at`, while an approval requires a fresh `submittedAt` / `created_at` strictly after every veto's edit time. If the newest approval timestamp group contains a veto or approvals for different SHAs, or if an older approval was edited at or after the newest timestamp with a different SHA (or after a veto), the guard refuses and requires a fresh verdict.
3. **Head matches what was reviewed.** One of the following holds:
   - `head` equals the approved SHA.
   - Otherwise, the guard snapshots one immutable commit SHA `baseSha` from `GET /repos/{owner}/{repo}/git/ref/heads/{base}`, fetches `head` and `baseSha` into a disposable bare Git repository (`git fetch --no-tags --filter=blob:none` with hermetic config and `gh auth git-credential`), and walks the first-parent chain back from `head` to `approvedSha` (`git rev-list --first-parent --parents`, capped at 250 first-parent commits). Every commit on that chain must be one of:
     - A **single-parent Markdown-only commit**: `git diff-tree --no-commit-id -r --raw -z --no-renames <parent> <commit>` shows only regular (`100644` / `000000`) Markdown paths (`*.md` or `*.markdown`). Renames crossing the Markdown boundary (`src/a.ts -> docs/a.md`) and non-regular modes (`100755`, `120000`, `160000`) at Markdown paths are refused.
     - A **conflict-free 2-parent merge from `base`**: `git merge-base --is-ancestor <P2> <baseSha>` proves the second parent belongs to the immutable `baseSha` snapshot, `git merge-base <P1> <P2>` confirms a common ancestor, `git merge-tree --write-tree --no-messages --name-only -z <P1> <P2>` exits `0` (strictly conflict-free across all paths, including Markdown, modes, symlinks, renames, and recursive virtual merge bases), and `<M>^{tree}` matches the resulting tree OID bit-for-bit.
   - Commits with `0` or `> 2` parents (such as octopus merges), swapped parents (`approvedSha` not on the first-parent chain), non-`base` second parents, conflicts, and any evil or manual edits inside a merge commit fail closed.
   - Immediately before running `gh pr merge` (non-dry-run), the guard re-fetches `pulls/{pr}` to confirm the PR is still open, not draft, at the same `head`, and still targeting the same `base` branch; if any base merge was verified, it also re-fetches `git/ref/heads/{base}` and confirms `baseSha` is still an ancestor of the current tip (refusing retargets and force-push rewrites). Because GitHub's merge API pins only `head` (`--match-head-commit`) and cannot atomically pin `base.ref` or `base.sha`, a brief race remains between the pre-merge recheck and GitHub executing the squash merge; branch protection preventing force-pushes on the base branch closes that window for base rewrites.
4. **No merge queue on the base branch.** Active branch rulesets (`rules/branches/{base}`) must not contain a `merge_queue` rule. On a merge-queue branch, `gh pr merge` enqueues the PR rather than squash-merging `head` immediately, so this guard cannot enforce the verdict at actual merge time.
5. **Required checks pass on `head`.** Required status checks are collected from classic branch protection (`branches/{base}/protection/required_status_checks`) and active branch rulesets (`rules/branches/{base}`), and verified against paginated GraphQL `statusCheckRollup` contexts pinned to `commit.oid === head` (including `isRequired(pullRequestNumber)` on both `CheckRun` and `StatusContext`):
   - Every configured required context must have a passing `isRequired: true` result on `head` (either a `CheckRun` with `status: "COMPLETED"` and `conclusion: "SUCCESS"`, or a `StatusContext` with `state: "SUCCESS"`, which also covers app-pinned required commit statuses).
   - Any `isRequired: true` check run or commit status on `head` that is failing, pending, neutral, skipped or otherwise non-success refuses.
   - Check runs are ordered by newest check suite (`checkSuite.databaseId`), then newest run ID within that suite. A passing `CheckRun` from an older check suite cannot satisfy a required check when a newer check suite for the same app/workflow family on `head` failed, is pending, or did not report a passing run.

## Exit codes and fail-closed checks

- **Exit 0**: every rule holds; in normal mode `gh pr merge` printed and succeeded (in `--dry-run`, the command was printed only).
- **Exit 1**: one or more merge-guard rules failed. Each refusal names the failed condition, the head SHA, and the relevant approved SHA, offending files, or check contexts.
- **Exit 2**: invalid arguments, `gh` or `git` failure (including `git` older than 2.38 without `merge-tree --write-tree`), unreadable collaborator permissions or branch protection/rulesets, unrecognized permission level, zero required status checks configured on the base branch, GraphQL errors, commit OID mismatch, post-approval first-parent chains exceeding 250 commits, or malformed or truncated GitHub API responses (including truncated `statusCheckRollup` pagination).

Classic branch protection returning HTTP 404 with `Branch not protected` or `Required status checks not enabled` is accepted when active branch rulesets still define required status checks. Any other HTTP error fails closed with exit 2.
