---
name: verify
description: Run the done gate and report evidence, exact command, result, and anything left unchecked.
---

# Verify

A claim without a run behind it is not evidence.

1. Find the node's `done` command and the narrowest check that proves the change. Run the narrow check while iterating, then the `done` command itself before reporting.
2. Report the exact command and its result (pass count, exit status, or the failure verbatim). Summarise long output; point to the file that holds it instead of pasting it.
3. Name what you did not check: skipped suites, unrun paths, assumptions you made. A check you did not run is not a pass.
4. If the gate fails, report the failure honestly with the smallest relevant output. Never report done for work you did not verify; the server re-runs the gate regardless of your report.

On Windows, run gates with pwsh from the workspace root; use WSL only when the command needs it, via a script file rather than inline quoting.
