# Test map

Each source file and the test file that owns it. A module's guards live in its owning test (`docs/testing.md`, "What a test asserts"). Internal modules share the owning test that guards them through a public caller. `untested` means no test file owns that source.

`verify.ts` reads this table to pick the tests to run when source files change. Keep one row per source file, with paths in backticks and relative to the repo root. Test files run themselves.

|Module|Owning test file|
|---|---|
|`advisor/cli.ts`|`scenarios/s7-advisor.test.ts`|
|`advisor/index.ts`|`scenarios/s7-advisor.test.ts`|
|`advisor/install.ts`|`advisor/install.test.ts`|
|`ask-questionnaire/index.ts`|`scenarios/s6-questionnaire.test.ts`|
|`gate-checker/bin.ts`|`gate-checker/cli.test.ts`|
|`gate-checker/cli.ts`|`gate-checker/cli.test.ts`|
|`gate-checker/commands.ts`|`gate-checker/commands.test.ts`|
|`gate-checker/config.ts`|`gate-checker/config.test.ts`|
|`gate-checker/contract.ts`|`gate-checker/evidence.test.ts`|
|`gate-checker/evidence.ts`|`gate-checker/evidence.test.ts`|
|`gate-checker/extension.ts`|`gate-checker/index.test.ts`|
|`gate-checker/fixtures.ts`|untested|
|`gate-checker/frustrations.ts`|`gate-checker/frustrations.test.ts`|
|`gate-checker/git.ts`|`gate-checker/lease.test.ts`|
|`gate-checker/host.ts`|`gate-checker/index.test.ts`|
|`gate-checker/index.ts`|`gate-checker/index.test.ts`|
|`gate-checker/journal.ts`|`gate-checker/journal.test.ts`|
|`gate-checker/lease.ts`|`gate-checker/lease.test.ts`|
|`gate-checker/ledger.ts`|`gate-checker/ledger.test.ts`|
|`gate-checker/mutation-lease.ts`|`gate-checker/mutation-lease.test.ts`|
|`gate-checker/policy.ts`|`gate-checker/policy.test.ts`|
|`gate-checker/provenance.ts`|`gate-checker/provenance.test.ts`|
|`gate-checker/replay.ts`|`gate-checker/replay.test.ts`|
|`gate-checker/risks.ts`|`gate-checker/risks.test.ts`|
|`gate-checker/rules/citation.ts`|`gate-checker/rules/rules.test.ts`|
|`gate-checker/rules/commit.ts`|`gate-checker/rules/rules.test.ts`|
|`gate-checker/rules/completion.ts`|`gate-checker/rules/rules.test.ts`|
|`gate-checker/rules/index.ts`|`gate-checker/rules/rules.test.ts`|
|`gate-checker/rules/subagent.ts`|`gate-checker/rules/rules.test.ts`|
|`gate-checker/scope.ts`|`gate-checker/scope.test.ts`|
|`landmines.mjs`|untested|
|`n-code-mode/hooks/stop.ts`|`n-code-mode/hooks/stop.test.ts`|
|`n-code-mode/hooks/turn-start.ts`|`n-code-mode/hooks/turn-start.test.ts`|
|`n-code-mode/index.ts`|`n-code-mode/index.test.ts`|
|`n-code-mode/ncm.ts`|`n-code-mode/ncm.test.ts`|
|`offline.mjs`|untested|
|`omnipotence/api.ts`|`omnipotence/api.test.ts`|
|`omnipotence/bin.ts`|`omnipotence/cli.test.ts`|
|`omnipotence/blueprints.ts`|`omnipotence/blueprints.test.ts`|
|`omnipotence/cli.ts`|`omnipotence/cli.test.ts`|
|`omnipotence/contract.ts`|`omnipotence/schema.test.ts`|
|`omnipotence/engine-replay.ts`|`omnipotence/engine.test.ts`|
|`omnipotence/engine.ts`|`omnipotence/engine.test.ts`|
|`omnipotence/errors.ts`|`omnipotence/engine.test.ts`|
|`omnipotence/extension.ts`|`omnipotence/index.test.ts`|
|`omnipotence/factory.ts`|`omnipotence/factory.test.ts`|
|`omnipotence/fixtures.ts`|untested|
|`omnipotence/hooks.ts`|`omnipotence/hooks.test.ts`|
|`omnipotence/host.ts`|`omnipotence/index.test.ts`|
|`omnipotence/index.ts`|`omnipotence/index.test.ts`|
|`omnipotence/modes.ts`|`omnipotence/factory.test.ts`|
|`omnipotence/profiles.ts`|`omnipotence/profiles.test.ts`|
|`omnipotence/schema.ts`|`omnipotence/schema.test.ts`|
|`omnipotence/status.ts`|`omnipotence/factory.test.ts`|
|`omnipotence/store/index.ts`|`omnipotence/store/store.test.ts`|
|`omnipotence/store/integrity.ts`|`omnipotence/store/store.test.ts`|
|`omnipotence/store/registry.ts`|`omnipotence/store/store.test.ts`|
|`omnipotence/store/schema.ts`|`omnipotence/store/store.test.ts`|
|`orchestrate-prompt/index.ts`|`scenarios/s8-host-rewrites.test.ts`|
|`reasoning-locks/index.ts`|`scenarios/s8-host-rewrites.test.ts`|
|`scenarios/fixtures/state/blueprint-source/hooks/audit.js`|untested|
|`scenarios/fixtures/state/blueprint-source/processes/main.js`|untested|
|`scenarios/fixtures/state/blueprints/pack/1.0.0/5c63761b1da71de24b823bea7e12c87ae0e616828b6a91ebf819be6f96239685/hooks/audit.js`|`scenarios/s10-legacy-state.test.ts`|
|`scenarios/fixtures/state/blueprints/pack/1.0.0/5c63761b1da71de24b823bea7e12c87ae0e616828b6a91ebf819be6f96239685/processes/main.js`|`scenarios/s10-legacy-state.test.ts`|
|`scenarios/generate-s10.ts`|`scenarios/s10-legacy-state.test.ts`|
|`scenarios/host.ts`|untested|
|`stop-slot.ts`|`gate-checker/index.test.ts`|
|`test-workspace.ts`|untested|
|`token-efficiency/measure.ts`|untested|
|`verify.ts`|untested|
