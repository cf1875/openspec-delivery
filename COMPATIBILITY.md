# Compatibility and verification

## Verified locally for 0.6.0 (unreleased)

- DSH runtime: `0.4.0-rc.1`;
- Host smoke tests with the shipped Schemastery and `defineTool` implementations: native command forwarding, no skill registration, seven tools, volatile model settings and cleanup. The tests use an isolated registry, not a live installation.
- `npm test` covers the settings data interface, per-stage reasoning IDs, defaults, run snapshots, fixes and re-review, CLI operations in temporary repositories, Git gates and notification adapters.
- `npm pack --dry-run`: includes the Host and Client, `cordis.patch.yml`, `runtime/` modules and CLI configuration, locale, icon and license. No skill or test files are shipped.

## Upgrade from 0.5.x

- Use `/openspec-delivery` in a profile with DSH `commands`, or request OpenSpec delivery in natural language. No bundled skill is needed. Scripts calling the CLI directly should use `runtime/cli.mjs`.
- Existing profiles and prepared runs without `reasoningEffort` remain valid. New choices are captured at prepare time. The setting is the DSH effort ID, not its provider-specific API spelling.

## Not yet verified

- Clean-profile installation and upgrade from `0.5.1` to `0.6.0`;
- Real end-to-end subagent delivery through a new Session (planner / developer / reviewer with real models);
- Live `workflow/phase` delivery to `dsh-pharos` after reloading the updated plugin;
- Plugin Manager visual rendering in English and Chinese;
- Actual settings-page form rendering and save interaction in the DSH Web UI;
- dshmarket Discover indexing;
- npm publication and GitHub release installation.

## Migration note: DSH 0.4.0-rc.1

- DSH removed the native `workflow` and `ralph` tools together with `workflow/phase` events in the `v0.3.0-rc.3` upgrade line.
- Since 0.5.0 the plugin no longer depends on the native workflow tool. `engine.mjs` drives the stages itself through `ctx.subagents.startActivation()` (DSH's subagent API, `0.4.0-rc.1`), passes each stage's configured `provider`/`model` via `agentOptions`, and calls the deterministic `finalizeRun` directly after review passes. `workflow.js` and `push-workflow.js` were removed.
- Stage notifications still reuse `dsh-pharos`: the plugin only emits the `workflow/phase` Cordis event that `dsh-pharos` subscribes to when `workflowEvents` is enabled; no notification logic is reimplemented.

## Support policy

The current release targets DSH `0.4.0-rc.1` and later compatible `0.4.x` builds. A wider `engines.dsh` range should only be declared after testing the corresponding runtime versions.
