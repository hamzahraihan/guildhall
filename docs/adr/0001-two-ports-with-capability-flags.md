# Two ports with capability flags and null implementations

Guildhall must work fully with no optional integration installed, yet use agentbox for sandboxing and Antakarsa for worktrees when they are present. Core therefore sees only two ports, `Sandbox` and `Workspace`, each with a null implementation, and branches on capability flags (`confinesFs`, `deniesNetwork`, `isolated`) rather than on tool names; the adapter detects what is installed and injects the real implementation or the null one plus a recorded `degradation` event. The alternative - core code paths per tool - would put integration names and their fallbacks into every decision, and a plugin that requires an integration is exactly what we refuse to be.

## Consequences

Guarantees are reported from the flags, never assumed: a null `Sandbox` means no sandbox claim anywhere, and `graph status` shows the execution environment accordingly.
