# Compatibility and verification

## Verified locally

- DSH runtime: `0.3.0-rc.5`;
- Local DSH profile installation: enabled successfully from a linked directory;
- Host Config schema: loaded and inspectable;
- Host Config forms: model/Git fields marked volatile and available to the DSH Settings service;
- Host tools: registered in the active profile;
- Client settings page: `settings.section` and `settings.section.icon` registrations observed in the live slot tree as `openspec-delivery`;
- Existing OpenSpec CLI/workflow tests: 15 passed;
- `npm pack --dry-run`: passed; runtime, skill, locale, detail image, icon and license files are included.

## Not yet verified

- Clean-profile installation from a published npm tarball;
- Real workflow execution through a new Session after the repository move;
- Plugin Manager visual rendering in English and Chinese;
- Actual settings-page form rendering and save interaction in the DSH Web UI;
- Detail image rendering in light/dark themes and at 390px width;
- dshmarket Discover indexing;
- npm publication and GitHub release installation.

## Support policy

The first public release targets DSH `0.3.0-rc.5` and later compatible `0.3.x` builds. A wider `engines.dsh` range should only be declared after testing the corresponding runtime versions.
