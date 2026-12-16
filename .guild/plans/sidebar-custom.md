# Sidebar lists custom agents (redo)

Context: the custom-agents-sidebar node implementation was lost — both attempts failed on orchestrator gate flakes (unrelated 5s test timeouts under load), so the tools never committed its worktree, and run finish released the worktree (--force), destroying the uncommitted work. Main (4a23b16) already has custom-agents-config + custom-agents-register (typed GuildhallConfig.customAgents exists). This plan redoes ONLY the sidebar node on current main.

```guild-graph
nodes:
  - id: sidebar-custom
    role: construct
    tier: standard
    risk: low
    maxAttempts: 3
    goal: "Sidebar lists custom agents (redo of the lost custom-agents-sidebar work, now against main that already has typed GuildhallConfig.customAgents + agentModels): the AGENTS section shows built-ins plus config-defined custom agents from the resolved config the TUI poll already loads, each with status dot, session count (grouped by agent id as today), expandable sessions, and a working State toggle persisted through writeAgentToggle (preserve the full object definition when toggling). Disabled customs render muted/off but expandable to re-enable, exactly like built-ins. Right-column model: newest session model > definition pin shortened > nothing (no fabrication). Implementation notes from the lost attempt (free to reuse or improve): a core helper sidebarAgentIds(customIds) in src/core/sidebar.ts (built-ins fixed order, then customs in config order, skip blanks/repeats/built-in shadows); SidebarData gains customAgentIds; collectAgentSessions takes the displayed id list so customs group/count/navigate like built-ins. Tests: helper order/dedupe, config with one custom agent renders its row, toggle writes enabled:false preserving the definition, grouping/navigation for customs, disabled custom re-enable. Respect solid reactivity rules in tui.tsx (accessors inside JSX only, onMouseUp primary-button guard, one-open expansion, 2s poll, never throws). Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens; core/ host-import-free; demos load from local checkout."
    writes: [src/adapter/tui.tsx, src/core/sidebar.ts, test/sidebar.test.ts]
    done: npm run test
```
