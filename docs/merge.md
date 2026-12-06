# Merge guard

`standards merge <pr> [--repo <owner/repo>] [--dry-run]` checks a pull request against the merge rules before running `gh pr merge <pr> --squash --match-head-commit <head>`.

When `--repo` is omitted, the command resolves `<owner>/<repo>` from the current checkout with `gh repo view`. `--dry-run` evaluates every rule and prints the exact `gh pr merge` command without running it.

## Rules

A pull request merges only when all four conditions hold:

1. **Open and ready.** The pull request is `open` and not a draft.
2. **Valid writer approval.** All submitted, non-dismissed pull request reviews and issue comments are ordered chronologically by `submitted_at` / `created_at`. Only authors with write access (`author_association` of `OWNER`, `MEMBER` or `COLLABORATOR`) count as reviewers.
   - Standalone verdict lines outside fenced code blocks, indented code blocks and blockquotes match `(?:Verdict:\s*)?APPROVE @ ([0-9a-f]{40})` or `(?:Verdict:\s*)?CHANGES REQUESTED @ ([0-9a-f]{40})`.
   - A writer's GitHub review with `state: "CHANGES_REQUESTED"` also counts as a `CHANGES REQUESTED` verdict even without a text verdict line.
   - The latest writer verdict must be an approval. A later `CHANGES REQUESTED` voids an earlier approval, and approvals from non-writers are ignored.
3. **Head matches what was reviewed.** Either `head` equals the approved SHA, or GitHub's compare API (`compare/{approvedSha}...{head}`) confirms that the approved SHA is an ancestor of `head` (`status: "ahead"`, `behind_by: 0`, not truncated) and every changed file since approval is Markdown (`*.md`, checking both `filename` and `previous_filename` on renames).
4. **Required checks pass on `head`.** Required status checks are collected from both classic branch protection (`branches/{base}/protection/required_status_checks`) and active branch rulesets (`rules/branches/{base}`). Every required check must pass on `head`:
   - Check runs (`commits/{head}/check-runs`, paginated): the latest run matching the check name (and `app_id` / `integration_id` when required) must have `status: "completed"` and `conclusion: "success"`.
   - Commit statuses (`commits/{head}/status`, paginated, when no specific app ID is required): the latest status for that context must have `state: "success"`.

## Exit codes and fail-closed checks

- **Exit 0**: every rule holds; in normal mode `gh pr merge` printed and succeeded (in `--dry-run`, the command was printed only).
- **Exit 1**: one or more merge-guard rules failed. Each refusal names the failed condition, the head SHA, and the relevant approved SHA, offending files, or check contexts.
- **Exit 2**: invalid arguments, `gh` failure, unreadable branch protection or rulesets, zero required status checks configured on the base branch, or malformed or truncated GitHub API responses (including GitHub compare's 250-commit / 300-file truncation limits or incomplete check-run pagination).

Classic branch protection returning HTTP 404 with `Branch not protected` or `Required status checks not enabled` is accepted when active branch rulesets still define required status checks. Any other HTTP error fails closed with exit 2.
