# Custom agents and prompt overrides for guildhall.jsonc

Context: Add custom agents defined only in `guildhall.jsonc`, plus prompt overrides for built-in agents. User decisions: jsonc-only definitions; `prompt` replaces and `promptAppend` appends for built-ins; host-default permission base plus an optional permissions list for customs; sidebar rows with State toggles for custom agents; `guild_task` accepts a custom agent id as its role; strict validation that names the offending key.

```guild-graph
nodes:
  - id: custom-agents-config
    role: construct
    tier: deep
    risk: high
    maxAttempts: 3
    dependsOn: []
    goal: "Core config support in src/core/config.ts: guildhall.jsonc agents.<id> may define CUSTOM agents when <id> is not a built-in: {description, system, mode (subagent|primary|all), model?, permissions?, skills?, enabled?}. Built-in ids additionally accept prompt (replaces system prompt) and promptAppend (appended after system). Validation errors name the key: custom definition missing/empty system or description, bad mode, non-string model, permissions not an array of {action,resource,effect} rules, or a built-in id carrying custom-definition keys (system/description/mode — direct the user to prompt/promptAppend instead); unknown definition keys warn only. Resolved config exposes the custom agent definitions and per-built-in prompt overrides; no-preset/no-custom configs resolve exactly as before. Update guildhall.schema.json (agents gains patternProperties for custom ids; built-in entries gain prompt/promptAppend) keeping the key-parity test green; extend it for custom-id shape. Unit tests: custom definition happy path (defaults: enabled true, mode subagent), each rejection naming its key, built-in prompt/promptAppend resolution, collision rejection, boolean/object backward compat, schema parity incl. custom pattern. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens; core/ host-import-free; demos load from local checkout."
    writes: [src/core/config.ts, guildhall.schema.json, test/config.test.ts]
    done: npm run test
  - id: custom-agents-register
    role: construct
    tier: deep
    risk: high
    maxAttempts: 3
    dependsOn: [custom-agents-config]
    goal: "Registration in src/adapter/plugin.ts: register each enabled custom agent via the agent transform (description, mode, system, model pin, permissions = HOST_DEFAULT_PERMISSIONS prepended to the definition's optional permissions list; skills grants from the definition through the existing skills registration path when the definition names skills, else none). Apply prompt (replace) / promptAppend (append) to built-in agents at registration. The 2s config poll signature includes custom definitions and prompt overrides so edits apply live via holder + agent.reload (disable = hidden flag like built-ins; re-enable restores). guild_task dispatch accepts any registered custom agent id as its role (unknown id falls back per existing role mapping); graph plan roles scout/construct/integrate unchanged. Cold-start: measureColdstartWithSkills charges custom definitions/prompts when a config provides them and stays ≤3000 (default config with no customs unchanged). Tests: mock-host registration of a custom agent (fields + permission base), prompt replace/append, poll-apply of an edit + disable/enable, guild_task custom role dispatch, cold-start with a custom fixture. Document in README (custom agents + prompt override examples). Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens; core/ host-import-free; demos load from local checkout."
    writes: [src/adapter/plugin.ts, src/adapter/tools.ts, src/adapter/coldstart.ts, test/adapter.test.ts, test/coldstart.test.ts, README.md]
    done: npm run test
  - id: custom-agents-sidebar
    role: construct
    tier: standard
    risk: low
    maxAttempts: 2
    dependsOn: [custom-agents-config]
    goal: "Sidebar lists custom agents: the AGENTS section shows built-ins plus config-defined custom agents (from the resolved config the TUI poll already loads), each with status dot, session count (grouped by agent id as today), expandable sessions, and a working State toggle persisted through the existing agent-state write path (writeAgentToggle already works for any id; preserve the object definition when toggling). Disabled custom agents render muted/off but expandable to re-enable, exactly like built-ins. No session-model fabrication: right-column model shows newest session model, else the definition's model pin shortened, else nothing. Tests: config with one custom agent renders its row + toggle writes enabled:false preserving the definition; grouping/navigation still work for customs. Respect the solid reactivity rules in tui.tsx (accessors inside JSX only, onMouseUp primary-button guard, one-open expansion, 2s poll, never throws). Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens; core/ host-import-free; demos load from local checkout."
    writes: [src/adapter/tui.tsx, src/core/sidebar.ts, test/sidebar.test.ts]
    done: npm run test
  - id: integrate-all
    role: integrate
    tier: standard
    risk: low
    maxAttempts: 2
    dependsOn: [custom-agents-config, custom-agents-register, custom-agents-sidebar]
    goal: "Merge the three node branches in topo order into guild/custom-agents/result, run the full gate on the merged tree (npm run test), and report the result branch and any conflicting paths. Never merge to the user branch. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens; core/ host-import-free; demos load from local checkout."
    writes: []
    done: npm run test
```
