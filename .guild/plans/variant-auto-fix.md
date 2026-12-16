# Variant-auto-fix: drop unsupported model variants to host default

**Context.** User report: "if a model has no variants, the subagents will failed to run. it should've automatically change to \"auto\" variant without stopping the subagents or maybe you have a better approach toward this problem." Live global config (~/.config/opencode/guildhall.jsonc, do not edit it) puts every agent head on `100millionseek/deepseek-v4.1-flash-free` with variant high/low/medium; that model defines no such variants, host/driver rejects dispatch, and classifyFailure advances the chain only on provider failures, so the node burns attempts on the same bad entry and stops. Preferred fix (Guildmaster judgment, user invited a better approach): host schema (node_modules/@opencode/schema/dist/model.js) shows `variants: Variant[]` default `[]` and no special-cased "auto" variant, so sending literal `#auto` to a variant-less model would fail the same way. Instead sanitize proactively in the adapter using the host model catalog already fetched at setup (`context.model.list()` in readModelPricing, src/adapter/plugin.ts): when the catalog knows the model and the configured variant is not in its supported variants, strip the `#variant` suffix so dispatch uses the bare ref (host default = the user's "auto" intent). Fail open (keep variant) when the model is unknown to the catalog. Apply at one choke point covering agent registration, execute.before dispatch stamping, retry-hook switchModel, and guild_task session.create. Diagnose node must verify catalog shape, failure classification, and whether a reactive variant-rejection backstop is also needed. Tests mock model.list and dispatch errors; never burn real quota.

```guild-graph
run: variant-auto-fix
nodes:
  - id: diagnose-variant
    role: scout
    goal: >
      Confirm the failure path and the fix seam before any code changes.
      Deliver: (1) the exact error wording/classification when the host
      rejects a variant the model does not define — trace classifyFailure
      (src/adapter/dispatch.ts) and both sync (execute.after) and async
      (session.execution.failed) paths in src/adapter/plugin.ts, naming
      which class it lands in and whether the chain advances; check
      fallbackDebug diagnostics for live wording if present.
      (2) The live shape of context.model.list(): does Model.Info carry
      variants[] (array of {id,...}), and can readModelPricing's existing
      single setup call be extended to also map provider/model ->
      supported variant ids without a second call or new host surface?
      (3) The single adapter choke point (candidate: sanitizing the
      resolved toolDeps.guildhallConfig at load/poll) that makes agent
      registration (parseModelRef), execute.before model stamping,
      retry-hook switchModelBounded, and guild_task spawnTaskSession/
      parseModel all inherit the strip; name exact functions/lines.
      (4) Whether a reactive backstop is needed: if the catalog can
      miss the model (absent/failure -> empty map) yet dispatch still
      rejects the variant, specify detection (error text) and a retry
      that drops only the variant on the same model without advancing
      the chain — or state why catalog coverage suffices. (5) Confirm
      no host special-cases a literal "auto" variant (schema + src
      search); if it does, say so with evidence.
      Scout writes nothing.
    writes: []
  - id: fix-variant-auto
    role: construct
    goal: >
      Implement the diagnosis from diagnose-variant (its report is your
      contract; state any assumption you override). Preferred shape:
      in the adapter only (core/ stays host-free), extend the existing
      context.model.list() setup read to also map each known
      provider/model to its supported variant ids; sanitize the
      resolved guildhall config at the single choke point the diagnosis
      names so every path that consumes a configured ref (agent
      registration, execute.before dispatch stamping for node/task and
      ad-hoc heads, retry-hook switchModel, guild_task session.create)
      drops a `#variant` suffix the model does not support — bare ref =
      host default, the user's "auto" intent — while preserving
      variants the model does support (e.g. muse-ember #high in the
      shipped omo-free preset) and preserving the variant untouched
      when the model is absent from the catalog (fail-open, today's
      behavior). Make each strip visible through existing channels
      (warning/debug/toast) rather than silent. Add the reactive
      variant-rejection backstop only if diagnose-variant proved the
      catalog can miss a model whose variant the host then rejects.
      Do NOT rewrite to a literal #auto unless diagnosis proved the
      host special-cases it. Regression tests with mocked
      context.model.list (and mocked dispatch errors if the backstop
      lands): unsupported variant stripped incl. empty variants list,
      supported variant preserved, unknown model preserved,
      agent-level variant normalization still composes (src/core/
      config.ts). Update README variant guidance and CHANGELOG Fixed
      under [Unreleased]. Do not edit the user's global
      ~/.config/opencode/guildhall.jsonc — the code fix must make it
      work as-is. Smallest correct diff; do not weaken existing tests.
    writes: [src/**, test/**, CHANGELOG.md, README.md, docs/**]
    dependsOn: [diagnose-variant]
    done: npm run test
```
