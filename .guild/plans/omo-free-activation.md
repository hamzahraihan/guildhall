# Audit global omo-free preset activation

Context: READ-ONLY audit for activating the shipped omo-free preset in the user's global Guildhall config. Plan/run name: `omo-free-activation` (every later guild_graph/guild_report call passes plan:"omo-free-activation"). Standing constraints: free models only; core/ host-import-free (context only); do not edit the global file or any repo file in this node.

```guild-graph
nodes:
  - id: audit-global-preset
    role: scout
    tier: standard
    risk: low
    maxAttempts: 2
    dependsOn: []
    writes: []
    goal: "READ-ONLY audit for activating the shipped omo-free preset in the user's global Guildhall config. Compare (1) the live global config at C:\\Users\\Asep Saepuloh\\.config\\opencode\\guildhall.jsonc (the Windows equivalent of ~/.config/opencode/guildhall.jsonc) against (2) the shipped preset definition in guildhall.example.jsonc in this repo (presets.\"omo-free\", after the agent-variants-fix bare-fallback semantics: heads are {id,variant} objects — muse-ember scout/chronicler=low, artificer=medium, construct/arbiter/guildmaster=high — fallback entries are bare strings, no agent-level variant in the preset, cartographer omitted pending a head model) and (3) guildhall.schema.json. Report with file/line or key-path citations: current global preset name/value if any and whether a preset is active; exact semantic diff between global omo-free (if present) and shipped omo-free per agent (heads, variants, fallbacks, agent-level variant key, cartographer presence); any other global settings that activation must preserve untouched (list top-level keys only, do not dump secrets/tokens if any appear — redact); whether the shipped preset validates against the schema as-is; and the current state of host evidence for input.model '<id>#<variant>' support (schema Model.Ref.parse splits #variant === proven at parse level; what remains unverified about driver/host handling of an undefined variant). END with the EXACT proposed activation edit: which key paths in the global file change to what values (or 'already active and identical — no-op' if true), preserving all unrelated global settings, plus a backup+rollback note. Do NOT edit the global file or any repo file. Standing constraints: free models only; core/ host-import-free (context only); if the global file cannot be read from your sandbox, report that precisely with the error instead of guessing."
```
