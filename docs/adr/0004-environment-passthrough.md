# Environment passthrough for done commands is a curated allowlist, never inheritance

A done command runs server-side with an environment scrubbed by `scrubEnv`
(`src/core/done-policy.ts`), and the scrub is a privilege boundary in the
same sense as the done allowlist itself (ADR 0003): the command is
model-written, so neither wholesale inheritance from the host process nor
any pattern-based discovery of "harmless-looking" names is acceptable.
Inheritance would hand a model-written command every credential in the
host environment; discovery would have to guess which variables are
locations and which are hooks, and guesses fail open.

So the allowlist is curated and explicit: executable resolution, home
roots, identity/locale, temp dirs, Windows launch vars, `NODE_ENV`, and
toolchain **location** variables — names that say *where* a toolchain
keeps its home, caches or build output (`CARGO_TARGET_DIR`, `GOPATH`,
`GOMODCACHE`, `GOCACHE`, `GOROOT`, `JAVA_HOME`, `PNPM_HOME`,
`BUN_INSTALL`, `GRADLE_USER_HOME`, `DOTNET_ROOT`, `NUGET_PACKAGES`,
`PIP_CACHE_DIR`, `UV_CACHE_DIR`, `CONDA_PREFIX`, `VIRTUAL_ENV`,
`PYENV_ROOT`, `NVM_DIR`, `VOLTA_HOME`, `MISE_DATA_DIR`, `ASDF_DATA_DIR`,
`XDG_CACHE_HOME`, `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, …). Omitting one
made `cargo test` build into `<worktree>/target` instead of the user's
configured target dir — server-side done commands must resolve their
toolchain exactly as the user's shell does. Worker shell calls are
unchanged: they keep the host-inherited environment, so the asymmetry
was only ever on the server side.

The escape hatch for a location variable the curated list lacks is
config `envPassthrough: string[]` (default `[]`), matched
case-insensitively like the built-in list, replaceable wholesale by
presets like every other array key and refreshed live on config poll.
Two classes are hard-denied even when named there: secret-named variables
(the `*KEY*`/`*TOKEN*`/`*SECRET*`/`*PASSWORD*` family `src/core/redact.ts`
redacts by) and loader/code-exec hooks (`NODE_OPTIONS`, `NODE_PATH`,
`LD_PRELOAD`, `LD_LIBRARY_PATH`, any `LD_*`/`DYLD_*` prefix, `PYTHONPATH`,
`PYTHONHOME`, `RUBYOPT`, `RUSTFLAGS`, `GOFLAGS`, `JAVA_TOOL_OPTIONS`).
Erring on deny for debatable hooks is deliberate: a mis-denied location
variable costs a config workaround, a passed-through hook costs the host.

`CARGO_TARGET_DIR`'s value is the user's root, never rewritten silently:
in the shared tree it passes verbatim, and when the done command runs in
an isolated node worktree it gains a per-node subdirectory
`guildhall-<runId>-<nodeId>` (segments sanitized to `[A-Za-z0-9._-]`, a
relative root first absolutized against the workspace root), because
parallel worktrees sharing one target directory lock-fight and
cross-contaminate builds. This applies to the baseline probe as well —
it runs through the same `executeDone` path. An absent variable stays
absent; cargo's own default is not Guildhall's business.

## Consequences

A new toolchain's home/cache variable reaches done commands only by an
explicit curated-list addition or a user's `envPassthrough` entry, never
by accident; secret and hook names cannot be re-enabled by configuration.
Done-command environments become reproducible in tests: `scrubEnv` is a
pure function of the env record, the curated list and the passthrough
list, with the original key casing preserved.
