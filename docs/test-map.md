# Test map

Each source module and the one test file that owns it. A module's guards live in its owning file and nowhere else (`docs/testing.md`, "What a test asserts"). An owning test file sits beside its module as `<module>.test.ts`. `untested` means no test file owns the module yet.

`verify.ts` reads the table below to pick the test files a change must run, so keep one row per source file, with both paths in backticks and relative to the repo root.

|Module|Owning test file|
|---|---|
|`advisor/cli.js`|untested|
|`advisor/index.ts`|untested|
|`advisor/install.js`|untested|
|`ask-questionnaire/index.ts`|untested|
|`ask-questionnaire/stop-decision.ts`|untested|
|`gate-checker/config.js`|untested|
|`gate-checker/contract.ts`|untested|
|`gate-checker/frustrations.js`|untested|
|`gate-checker/gate-cli.js`|untested|
|`gate-checker/index.ts`|untested|
|`gate-checker/journal.js`|untested|
|`gate-checker/lease.js`|untested|
|`gate-checker/ledger.js`|untested|
|`gate-checker/mutation-lease.ts`|untested|
|`gate-checker/predicates.js`|untested|
|`gate-checker/provenance.js`|untested|
|`gate-checker/replay.js`|untested|
|`gate-checker/risks.js`|untested|
|`gate-checker/scope.js`|untested|
|`gate-checker/settlement.ts`|untested|
|`landmines.mjs`|untested|
|`n-code-mode/hooks/stop.ts`|untested|
|`n-code-mode/hooks/turn-start.ts`|untested|
|`n-code-mode/index.ts`|untested|
|`n-code-mode/ncm.ts`|untested|
|`offline.mjs`|untested|
|`omnipotence/api.ts`|untested|
|`omnipotence/blueprints.ts`|untested|
|`omnipotence/cli.ts`|untested|
|`omnipotence/contracts.ts`|untested|
|`omnipotence/engine.ts`|untested|
|`omnipotence/factory.ts`|untested|
|`omnipotence/hooks.ts`|untested|
|`omnipotence/index.ts`|untested|
|`omnipotence/loader.ts`|untested|
|`omnipotence/processes.ts`|untested|
|`omnipotence/profiles.ts`|untested|
|`omnipotence/status.ts`|untested|
|`omnipotence/stop-decision.ts`|untested|
|`omnipotence/store.ts`|untested|
|`orchestrate-prompt/index.ts`|untested|
|`stop-slot.ts`|untested|
|`test-workspace.ts`|untested|
|`token-efficiency/measure.ts`|untested|
|`verify.ts`|untested|
