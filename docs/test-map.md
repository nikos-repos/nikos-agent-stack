# Test map

Each source module and the one test file that owns it. A module's guards live in its owning file and nowhere else (`docs/testing.md`, "What a test asserts"). An owning test file sits beside its module as `<module>.test.ts`; a module that callers only reach through another module is owned by that module's test file. `untested` means no test file owns the module yet.

`verify.ts` reads the table below to pick the test files a change must run, so keep one row per source file, with both paths in backticks and relative to the repo root.

|Module|Owning test file|
|---|---|
|`advisor/cli.js`|untested|
|`advisor/index.ts`|untested|
|`advisor/install.js`|untested|
|`ask-questionnaire/index.ts`|untested|
|`ask-questionnaire/stop-decision.ts`|untested|
|`gate-checker/legacy/config.js`|`gate-checker/config.test.ts`|
|`gate-checker/legacy/contract.ts`|untested|
|`gate-checker/legacy/frustrations.js`|`gate-checker/frustrations.test.ts`|
|`gate-checker/legacy/gate-cli.js`|`gate-checker/gate-cli.test.ts`|
|`gate-checker/legacy/index.ts`|`gate-checker/index.test.ts`|
|`gate-checker/legacy/journal.js`|`gate-checker/journal.test.ts`|
|`gate-checker/legacy/lease.js`|`gate-checker/lease.test.ts`|
|`gate-checker/legacy/ledger.js`|`gate-checker/ledger.test.ts`|
|`gate-checker/legacy/mutation-lease.ts`|`gate-checker/index.test.ts`|
|`gate-checker/legacy/predicates.js`|`gate-checker/predicates.test.ts`|
|`gate-checker/legacy/provenance.js`|`gate-checker/provenance.test.ts`|
|`gate-checker/legacy/replay.js`|`gate-checker/replay.test.ts`|
|`gate-checker/legacy/risks.js`|`gate-checker/risks.test.ts`|
|`gate-checker/legacy/scope.js`|`gate-checker/scope.test.ts`|
|`gate-checker/legacy/settlement.ts`|`gate-checker/settlement.test.ts`|
|`landmines.mjs`|untested|
|`n-code-mode/hooks/stop.ts`|`n-code-mode/hooks/stop.test.ts`|
|`n-code-mode/hooks/turn-start.ts`|`n-code-mode/hooks/turn-start.test.ts`|
|`n-code-mode/index.ts`|`n-code-mode/index.test.ts`|
|`n-code-mode/ncm.ts`|`n-code-mode/ncm.test.ts`|
|`offline.mjs`|untested|
|`omnipotence/legacy/api.ts`|`omnipotence/api.test.ts`|
|`omnipotence/legacy/blueprints.ts`|`omnipotence/blueprints.test.ts`|
|`omnipotence/legacy/cli.ts`|`omnipotence/cli.test.ts`|
|`omnipotence/legacy/contracts.ts`|`omnipotence/contracts.test.ts`|
|`omnipotence/legacy/engine.ts`|`omnipotence/engine.test.ts`|
|`omnipotence/legacy/factory.ts`|`omnipotence/factory.test.ts`|
|`omnipotence/legacy/hooks.ts`|`omnipotence/hooks.test.ts`|
|`omnipotence/legacy/index.ts`|`omnipotence/index.test.ts`|
|`omnipotence/legacy/loader.ts`|`omnipotence/loader.test.ts`|
|`omnipotence/legacy/processes.ts`|`omnipotence/engine.test.ts`|
|`omnipotence/legacy/profiles.ts`|`omnipotence/profiles.test.ts`|
|`omnipotence/legacy/status.ts`|`omnipotence/index.test.ts`|
|`omnipotence/legacy/stop-decision.ts`|`omnipotence/index.test.ts`|
|`omnipotence/legacy/store.ts`|`omnipotence/store.test.ts`|
|`orchestrate-prompt/index.ts`|untested|
|`reasoning-locks/index.ts`|untested|
|`stop-slot.ts`|untested|
|`test-workspace.ts`|untested|
|`token-efficiency/measure.ts`|untested|
|`verify.ts`|untested|
