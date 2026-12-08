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
|`gate-checker/config.js`|`gate-checker/config.test.ts`|
|`gate-checker/contract.ts`|untested|
|`gate-checker/frustrations.js`|`gate-checker/frustrations.test.ts`|
|`gate-checker/gate-cli.js`|`gate-checker/gate-cli.test.ts`|
|`gate-checker/index.ts`|`gate-checker/index.test.ts`|
|`gate-checker/journal.js`|`gate-checker/journal.test.ts`|
|`gate-checker/lease.js`|`gate-checker/lease.test.ts`|
|`gate-checker/ledger.js`|`gate-checker/ledger.test.ts`|
|`gate-checker/mutation-lease.ts`|`gate-checker/index.test.ts`|
|`gate-checker/predicates.js`|`gate-checker/predicates.test.ts`|
|`gate-checker/provenance.js`|`gate-checker/provenance.test.ts`|
|`gate-checker/replay.js`|`gate-checker/replay.test.ts`|
|`gate-checker/risks.js`|`gate-checker/risks.test.ts`|
|`gate-checker/scope.js`|`gate-checker/scope.test.ts`|
|`gate-checker/settlement.ts`|`gate-checker/settlement.test.ts`|
|`landmines.mjs`|untested|
|`n-code-mode/hooks/stop.ts`|`n-code-mode/hooks/stop.test.ts`|
|`n-code-mode/hooks/turn-start.ts`|`n-code-mode/hooks/turn-start.test.ts`|
|`n-code-mode/index.ts`|`n-code-mode/index.test.ts`|
|`n-code-mode/ncm.ts`|`n-code-mode/ncm.test.ts`|
|`offline.mjs`|untested|
|`omnipotence/api.ts`|`omnipotence/api.test.ts`|
|`omnipotence/blueprints.ts`|`omnipotence/blueprints.test.ts`|
|`omnipotence/cli.ts`|`omnipotence/cli.test.ts`|
|`omnipotence/contracts.ts`|`omnipotence/contracts.test.ts`|
|`omnipotence/engine.ts`|`omnipotence/engine.test.ts`|
|`omnipotence/factory.ts`|`omnipotence/factory.test.ts`|
|`omnipotence/hooks.ts`|`omnipotence/hooks.test.ts`|
|`omnipotence/index.ts`|`omnipotence/index.test.ts`|
|`omnipotence/loader.ts`|`omnipotence/loader.test.ts`|
|`omnipotence/processes.ts`|`omnipotence/engine.test.ts`|
|`omnipotence/profiles.ts`|`omnipotence/profiles.test.ts`|
|`omnipotence/status.ts`|`omnipotence/index.test.ts`|
|`omnipotence/stop-decision.ts`|`omnipotence/index.test.ts`|
|`omnipotence/store.ts`|`omnipotence/store.test.ts`|
|`orchestrate-prompt/index.ts`|untested|
|`reasoning-locks/index.ts`|untested|
|`stop-slot.ts`|untested|
|`test-workspace.ts`|untested|
|`token-efficiency/measure.ts`|untested|
|`verify.ts`|untested|
