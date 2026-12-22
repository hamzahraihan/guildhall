# Installer CLI: guildhall install / doctor / uninstall

Context: GitHub issue #19 (sub-issue of #18), https://github.com/hamzahraihan/guildhall/issues/19 - the issue body governs scope (user stories 1-11, implementation and testing decisions, out of scope). Plan/run name: `installer-cli` (every later guild_graph/guild_report call passes plan:"installer-cli"). Today the package has no bin: users register the plugin by hand-editing OpenCode's plugin config, and guildhall.jsonc is only created at plugin setup (ensureGlobalConfigFile). This graph adds a user-facing CLI (install/doctor/uninstall) as a thin adapter over a pure core planner, with temp-home integration tests. Standing constraints: TypeScript only; core/ host-import-free; free models only; cold-start at most 3000 tokens (unchanged - the CLI is a separate entry, never imported by the plugin); Windows-primary (pwsh/WSL); tests never touch the real user config (temp home only); smallest correct diff.

```guild-graph
nodes:
  - id: scout-install-surfaces
    role: scout
    tier: standard
    risk: low
    maxAttempts: 2
    dependsOn: []
    writes: []
    goal: "Read-only recon for the installer CLI (issue #19). Map, with file:line citations: (1) package.json (name, version, files, scripts, build) and tsconfig.build.json include/exclude - how dist entries are emitted so a new bin entry can be added and built; (2) src/adapter/config.ts - loadGuildhallConfig options (homeDir, globalConfigPath, projectConfigPath) and the exact home-directory rules, so the CLI resolves the SAME global guildhall.jsonc and host config locations as the plugin on every OS including WSL; (3) src/adapter/agentState.ts ensureGlobalConfigFile - exact content written, EEXIST/no-throw behavior, and whether it can accept a preset name; (4) the dev CLI src/sim/cli.ts - argument parsing style, how it is invoked, what is reusable; (5) the host OpenCode plugin config shape (the plugins array) and a real JSONC example in the repo or docs, with its comment style; (6) the JSONC parser the repo already uses for guildhall.jsonc and where it lives; (7) test/fixture-home.ts and one temp-home adapter test to reuse for CLI integration tests; (8) docs surfaces to update: README install section, CHANGELOG [Unreleased], docs/spec.md install/CLI mentions; (9) existing test files covering config loading and agentState. Change no file. Report a compact map: item -> path:line -> one-line mechanism."
  - id: planner-core
    role: construct
    tier: standard
    risk: high
    maxAttempts: 2
    dependsOn: [scout-install-surfaces]
    writes: [src/core/install-planner.ts, test/install-planner.test.ts]
    protected: [src/adapter/**, package.json]
    done: npm run test -- test/install-planner.test.ts
    goal: "Implement the pure installer planner in core (issue #19). New module src/core/install-planner.ts: given the current host OpenCode config text (JSONC), the desired plugin entry '@hamzahraihan/guildhall' and the target scope, return a typed plan - 'already-present'; 'edit' with the new text and a human-readable change list (minimal textual insertion preserving comments and formatting: append to an existing plugins array, or create the plugins key when missing); or 'manual' with a reason and the exact snippet when the text cannot be edited safely (malformed JSONC, plugins not an array, duplicate keys). Safety contract: parse the original text with the repo's existing JSONC parser, compute the edit, re-parse the edited text, and return 'edit' only when the parsed result equals the original parsed object plus the entry; otherwise 'manual'. Model the guildhall.jsonc create/no-op action in the plan type so the CLI decides when to create it. Pure: no fs, no @opencode imports. TDD - write test/install-planner.test.ts first: missing plugins key; commented existing array with comments byte-preserved; already present leaves text unchanged; malformed -> manual with snippet; non-array plugins -> manual; idempotency (planning the edit output again yields already-present). Small, documented module. Run npm run typecheck and the FULL npm run test before reporting."
  - id: cli-adapter
    role: construct
    tier: standard
    risk: high
    maxAttempts: 2
    dependsOn: [scout-install-surfaces, planner-core]
    writes: [src/cli/**, src/adapter/**, package.json, tsconfig.build.json, test/install-cli.test.ts]
    protected: [src/core/**]
    done: npm run test -- test/install-cli.test.ts
    goal: "Implement the user-facing CLI (issue #19): add bin 'guildhall' to package.json pointing at a built entry (source under src/cli/, emitted via tsconfig.build.json), a thin TypeScript adapter over the core planner, the existing config loader and ensureGlobalConfigFile (extend it to take an optional preset, default unchanged). Commands: install (default), doctor, uninstall; flags --yes, --dry-run, --project, --preset <name>, --purge, --version, -h/--help. install registers the plugin entry in the host OpenCode config (global by default, project with --project), is idempotent, NEVER overwrites guildhall.jsonc, creates it with the preset selector only when missing, prints exactly what changed or the manual snippet and exits non-zero when it cannot edit safely; --dry-run writes nothing; doctor reports host version if discoverable, plugin registration, guildhall.jsonc validity and active preset; uninstall removes the entry only, keeping guildhall.jsonc unless --purge. Resolve home exactly like the plugin. Integration tests in test/install-cli.test.ts with a temp home: fresh install creates config + entry; second run no-op; edited guildhall.jsonc stays byte-identical; --dry-run writes nothing; --preset custom; --project targets the project config; uninstall keeps config; uninstall --purge removes it; --version prints the package version; malformed host config exits non-zero with the snippet and writes nothing. Run npm run typecheck and the FULL npm run test before reporting."
  - id: docs-install
    role: construct
    tier: standard
    risk: low
    maxAttempts: 2
    dependsOn: [scout-install-surfaces]
    writes: [README.md, CHANGELOG.md, docs/spec.md, test/install-docs.test.ts]
    protected: [src/**]
    done: npm run test -- test/install-docs.test.ts
    goal: "Document the installer CLI (issue #19), docs only: README install section (bunx @hamzahraihan/guildhall install, doctor, uninstall, --project/--preset/--dry-run/--yes, and where guildhall.jsonc lives per OS - keep the existing WSL note accurate), CHANGELOG.md [Unreleased] Added entry in the existing voice (no invented version), docs/spec.md only where the CLI changes a stated contract. No src changes. Add test/install-docs.test.ts in repo style (fileURLToPath(new URL(...)) + readFileSync) asserting the documented facts: README names every subcommand and flag the CLI supports per issue #19 and both OS config paths, CHANGELOG Unreleased mentions the installer CLI. Assert only strings the docs own."
  - id: integrate-verify
    role: integrate
    tier: standard
    risk: high
    maxAttempts: 2
    dependsOn: [planner-core, cli-adapter, docs-install]
    writes: []
    goal: "Verify the final tree (when isolation is active the graph merges the dependency branches into the result worktree before briefing you - do not reimplement anything; in a shared tree verify what is there). Check with evidence: (1) src/core/install-planner.ts is pure - grep proves no @opencode import and no fs/node:fs; (2) the CLI imports the core planner and the existing config loader/initializer instead of duplicating path or write rules; (3) npm run test -- test/install-planner.test.ts test/install-cli.test.ts test/install-docs.test.ts passes with exact counts; (4) npm run typecheck passes; (5) the FULL npm run test passes with exact counts (rerun once on known load-timeout flakes and report both runs); (6) package.json bin exists and points at a path the build emits - run npm run build and stat the file; (7) no file changed outside the plan's write sets. Report pass/fail per item with evidence; change no file; report failed with the exact output instead of fixing."
```
