# Compatibility and verification

## Upgrade to 0.8.0

- Missing `notifications` settings now select `builtin` with `inAppOnly: true`. Explicit settings are preserved. No checkpoint or model migration is required. To keep the previous integration, select `pharos` and enable the workflow event in Pharos. `off` silences only this plugin.
- On DSH Desktop `0.4.0-rc.2`, the linked plugin reports `0.8.0`, the default notification configuration and an active built-in client connection. A connected client is not proof of a visible OS banner.
- Built-in notifications require an authenticated DSH web client. The default is in-app alerts only. Turn off “Use in-app alerts only” and save to try desktop notifications first, with in-app alerts as a fallback. Without a web client, delivery and Git checks remain available. No new npm dependency is required.

## Local verification for 0.7.0

- DSH Desktop `0.4.0-rc.1` and `0.4.0-rc.2`: verified local link activation, configuration reads, delivery status queries and settings page registration. These checks do not exercise real model requests or UI writes.
- Host smoke tests with the shipped Schemastery and `defineTool` implementations: native command forwarding, no skill registration, seven tools, volatile model settings and cleanup. The tests use an isolated registry, not a live installation.
- Installed the same local `0.7.0` tarball in two isolated npm projects, one with `@deepseek-ai/dsh-tools@0.4.0-rc.1` and one with `0.4.0-rc.2`. Each resolved the existing peer without a second copy, registered seven tools and returned the plugin version from `openspec_delivery_config`.
- `npm test` covers settings persistence, per-stage efforts, retry budgets, cancellation, simulated crashes and model failures, partial development with real Git worktrees, SHA-1/SHA-256 review tree checks, fixes and re-review, commit reconciliation and notifications. These tests do not send requests to model providers.
- `npm pack --dry-run`: includes the Host and Client, `cordis.patch.yml`, `runtime/` modules and CLI configuration, locale, icon and license. No skill or test files are shipped.

## DSH 0.4.0-rc.1 → 0.4.0-rc.2

The installed upgrade index lists no migration for this step. The plugin still uses `subagents.startActivation()` with `delivery: 'caller'`, `cwd` and `agentOptions`, and calls `dispose()` to cancel published activations. No settings or checkpoint migration is required.

`engines.dsh` and the `@deepseek-ai/dsh-tools` peer both use `^0.4.0-rc.1`. The exact `0.4.0-rc.2` development dependency selects the Host test baseline for contributors, not a minimum DSH version for users. The `@deepseek-ai/schemastery` peer stays at `^3.21.0`.

## Upgrade from 0.6.x

- Existing settings retain their values. New deliveries snapshot retry options; missing retry settings use the documented defaults. `status` is read-only. `resume` starts a fresh subagent at a verified checkpoint, not a new worktree.
- Old prepared runs need sufficient upstream records and an intact worktree, branch, base commit and OpenSpec artifacts. A missing review tree requires fresh review before a new commit. The plugin never infers that missing files were delivered.

## Upgrade from 0.5.x

- Use `/openspec-delivery` in a profile with DSH `commands`, or request OpenSpec delivery in natural language. No bundled skill is needed. Scripts calling the CLI directly should use `runtime/cli.mjs`.
- Existing profiles and prepared runs without `reasoningEffort` remain valid. New choices are captured at prepare time. The setting is the DSH effort ID, not its provider-specific API spelling.

## Not yet verified

- Clean-profile installation and npm upgrade from `0.7.0` to `0.8.0`;
- Real OS notification banners, focus recovery and click navigation across platforms;
- Real end-to-end subagent delivery through a new Session (planner / developer / reviewer with real models);
- Live `workflow/phase` delivery to `dsh-pharos` after reloading the updated plugin;
- Plugin Manager visual rendering in English and Chinese;
- Actual settings-page form rendering and save interaction in the DSH Web UI;
- dshmarket Discover indexing;
- npm publication and GitHub release installation.

## Migration note: DSH 0.4.0-rc.1

- DSH removed the native `workflow` and `ralph` tools together with `workflow/phase` events in the `v0.3.0-rc.3` upgrade line.
- Since 0.5.0 the plugin no longer depends on the native workflow tool. `engine.mjs` drives the stages itself through `ctx.subagents.startActivation()` (DSH's subagent API, `0.4.0-rc.1`), passes each stage's configured `provider`/`model` via `agentOptions`, and calls the deterministic `finalizeRun` directly after review passes. `workflow.js` and `push-workflow.js` were removed.
- `workflow/phase` remains available only in the optional `pharos` mode. The default `builtin` mode uses a separate authenticated stream.

## Support policy

The current release targets DSH `0.4.0-rc.1` and later compatible `0.4.x` builds. A wider `engines.dsh` range should only be declared after testing the corresponding runtime versions.
