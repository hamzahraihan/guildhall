# Remaining gaps: preset switcher, skill library, config schema

Context: follow-up wave to comparison-gaps. preset-config, skill-registration, specialist-agents, lifecycle-notifications, and background-tasks are merged on main (b763506). preset-switch, skill-library, and config-schema-live were skipped in that run because their dependency gates failed under a misconfigured sandbox; this plan builds them now.

Standing constraints (every node): free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens; core/ host-import-free; demos load from local checkout.

Graph:

```guild-graph
nodes:
  - id: preset-switch
    role: construct
    tier: standard
    maxAttempts: 2
    goal: "Add a /preset command that lists configured presets and switches the active one, persisted through the existing agent-state config write path. The 2s config poll applies the change live via the existing holder plus agent.reload, and the sidebar shows a Preset row with the active preset name. Guarded toast on switch success or failure; never throws. Tests cover switch persistence, poll-apply, and the sidebar row. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens; core/ host-import-free; demos load from local checkout."
    writes: [src/adapter/plugin.ts, src/adapter/commands.ts, src/adapter/tui.tsx, src/core/sidebar.ts, test/adapter.test.ts, test/sidebar.test.ts, README.md]
    done: npm run test
  - id: skill-library
    role: construct
    tier: standard
    maxAttempts: 2
    goal: "Grow the bundled skill library with three original skills: tdd (test-first vertical slices), verify (run-the-gate evidence reporting), and debug (reproduce before fixing). Descriptions at most 20 words. Default grants include tdd and verify for construct. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens; core/ host-import-free; demos load from local checkout."
    writes: ["skills/**"]
    done: npm run test
  - id: config-schema-live
    role: construct
    tier: standard
    maxAttempts: 2
    goal: "Publish guildhall.schema.json for guildhall.jsonc and keep it in lockstep with the core validator (a test asserts key parity between schema and validator). Support a $schema key. Widen the live config poll to apply tier chains, caps, done allowlist, and cue where safe; anything unsafe applies at next run start, and this is documented. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens; core/ host-import-free; demos load from local checkout."
    writes: [guildhall.schema.json, src/adapter/plugin.ts, test/config.test.ts, README.md]
    done: npm run test
    dependsOn: [preset-switch]
  - id: integrate-all
    role: integrate
    tier: standard
    maxAttempts: 2
    goal: "Merge all node branches in topological order into guild/<runId>/result, run the full verification gate on the merged tree, and report any conflicts per conflicting path. Never merge into the user branch automatically. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens; core/ host-import-free; demos load from local checkout."
    writes: []
    done: npm run test
    dependsOn: [preset-switch, skill-library, config-schema-live]
```
