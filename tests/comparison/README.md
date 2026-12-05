# Baseline comparison corpus

Each `.json` file is one case for the baseline comparison (`docs/baselines.md`). Every implementation of the comparison runs every case and must produce exactly the expected verdict and diagnostics, in order.

- `scan`: the producer result, `{inputs, coverage, records: [{key, measure}]}`.
- `baseline`, `baseBaseline`: the baseline file in the scanned tree and at the comparison base, as JSON, or `null` when the file is absent. The file's text is that value printed with two-space indentation and a final newline. `baselineText` or `baseBaselineText` gives the raw text instead, for files that aren't JSON.
- `expect`: the comparison's `verdict` (`pass`, `findings` or `invalid`) and its `diagnostics`, each `{code, key?, message}`. Diagnostics about records come first, in scan order, then diagnostics about entries, in file order.
- `shrink` (optional): what `--shrink` does to `baseline`. Either `{baseline}`, the rewritten file as JSON (compared as text, so field order counts), or a `{verdict, diagnostics}` refusal. Shrinking the rewritten file again must leave it unchanged.
