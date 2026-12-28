# Compatibility and verification

## Verified locally

- DSH runtime: `0.4.0-rc.1`;
- Host Config schema: loaded and inspectable; `subagentProvider` defaults to `spawn`;
- Host Config forms: model/Git fields marked volatile and available to the DSH Settings service;
- Host tools: registered in the active profile, including `openspec_delivery_run`;
- Plugin-owned orchestration: unit tests cover planner → developer → reviewer fix loop → deterministic finalize, subagent model routing, JSON result parsing, abort/failure branches and progress persistence (`node --test`, 30 passed);
- Local DSH profile installation: enabled successfully from a linked directory;
- Client settings page: `settings.section` and `settings.section.icon` registrations observed in the live slot tree as `openspec-delivery`;
- `npm pack --dry-run`: passed; runtime (`index.js`, `client.js`, skill modules, CLI), locale, icon and license files are included.
- `npm pack --dry-run` 修正版还必须显式包含 `cordis.patch.yml`；Host push 需要 DSH Approval service 的一次性用户审批，finalize / push 需要 reviewer 通过记录。

## Not yet verified

- Clean-profile installation from the published `0.5.1` npm tarball;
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
