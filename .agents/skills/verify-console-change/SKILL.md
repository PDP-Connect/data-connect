---
name: verify-console-change
description: Run the model-free scenes check before opening or updating a PR with any change under apps/console/src. It captures important views on phone dark and desktop light and reports mechanical findings.
---

# Verify a console change

Run from the repository root after setting up the repo and the scenes browser.

```sh
npm --prefix e2e run -s verify-console-change
```

The command uses changes since the merge base with `origin/integration`, including local edits and untracked console files. Route-local changes select the corresponding views. Shared files and unknown routes select all important views. Append `-- --all` to run the full list or `-- <repo-relative-file> ...` to select files explicitly. If a build needs refreshing, the command runs the scenes doctor. Append `-- --build` to force a rebuild.

- **PASS (0)** means the captured views had no new medium or high mechanical findings. The command counts known findings it skipped. “No scene yet” marks a view the command could not capture.
- **FAIL (1)** means a medium or high finding is new or a known measurement got worse beyond the rendering tolerance. Open the printed `findings.json` and the picture linked from the finding's `evidence` field. Fix regressions and rerun. See `newFindings` for measurements outside the baseline. The `findings` array holds every measurement.
- **INCOMPLETE (2)** means the tool could not verify the selected views. Read the build or capture failure, resolve it, and rerun. Keep any mechanical findings already reported.

When the command prints “fixed: remove with --update-baseline”, rerun with `-- --update-baseline` to remove those entries. Use `-- --all --update-baseline` to check the whole list. An incomplete run leaves the baseline intact. Only remove fixed entries. Never add to the baseline to get a change through.

The galleries include the loading and settled screens. The important-view list lives in [important-views.json](../../../e2e/scenes/important-views.json). A row with a null scene names a view that still needs coverage.

The check measures layout, page framing, raw codes, loading titles, and the other scenes checks. Practice data and two browser profiles limit what it proves. Review wording quality, behavior on real data, and desktop windows separately.
