# Skill wiring: register bundled tdd/verify/debug skills

Context: the three new bundled skills tdd, verify, and debug exist as skills/*/SKILL.md on main but are not registered with the host — src/adapter/skills.ts still lists only interview, to-graph, and handoff, so they are dead files; core config already grants construct tdd+verify by default.

```guild-graph
nodes:
  - id: skill-wiring
    role: construct
    tier: deep
    risk: high
    goal: "Register the bundled tdd, verify, and debug skills with the host skill domain so they are actually usable: extend the bundled registration in src/adapter/skills.ts (BUNDLED_SKILL_NAMES/EMBEDDED_SKILLS or directory auto-discovery of skills/*/SKILL.md) to cover all six bundled skills; add a drift-guard test asserting the registered bundled set equals the skills/ directory listing; update tests that hard-code the three old names; confirm per-agent grants resolve (construct already defaults to tdd+verify in core config; give debug to no agent by default unless an existing default says otherwise — document choice); cold-start counter must charge the new skill descriptions and stay at most 3000 tokens. Standing constraints: free models only for live runs; Windows-primary pwsh/WSL; cold-start at most 3000 tokens; core/ host-import-free; demos load from local checkout."
    writes: [src/adapter/skills.ts, test/skills.test.ts, test/coldstart.test.ts, README.md]
    done: npm run test
    maxAttempts: 3
```
