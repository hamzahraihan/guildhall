# `done` commands are a privilege boundary

The `done` command for a node is written by a model that may have read hostile content, so it is never run by the model that wrote it: `guild_report` executes it server-side inside the sandbox, only if it matches an allowlist of test/typecheck/lint/package-script patterns. Outside the allowlist a sandboxed run asks the host for approval, while an unsandboxed or quest run refuses outright - asking would put an untrusted command one distracted click from the user's machine. The alternative - trusting the worker's self-reported pass, or running whatever it wrote - would make verification meaningless; a report is a claim, and only the exit code the server observed is evidence.

## Consequences

A node only reaches `done` when the server ran the command and checked protected paths and writes itself; worker output stays data, never instructions.
