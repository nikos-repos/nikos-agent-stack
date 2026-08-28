# 2026-08-28 — enforcement plan v2: control-surface decisions

context: second-model audit of `docs/agent-stack-enforcement-plan.html` against head `8304982`; amendments landed in `agent-stack-enforcement-plan-v2.html` / `.md`. the choices below are durable either the plan ships or not — they record why v1 prescriptions were refused, so they are not re-proposed.

## decision

- **one definition of "verified":** the gate-checker's existing `bashCommands` ledger (`index.ts:209/:245/:1531-1536`) plus `ranTestRunner()` (`:313-318`) is the only command-evidence source. no parallel `commandsRun`/observed-log module.
- **ttsr interrupts get an event-driven backstop, not substring lists:** gate-checker subscribes `ttsr_triggered` (`shared-events.ts:274-277`) and re-scans changed content with the fired rule's own patterns at session stop. the rule file stays the single source of truth for patterns.
- **edit-safety law is split across surfaces:** `edit.enforceSeenLines` (+ `streamingAbort`) in config is the binding half; the RULES.md line is the advisory half. mechanical checks live in config, prose only for what no mechanism can check.
- **cross-extension stop precedence via one shared module:** `omnipotence/stop-decision.ts` (pure decision, explicit `.ts` import specifiers), imported by gate-checker; gate-checker's completion decision evaluates first (`gate ?? omnipotenceStop(ctx)`).

## constraints encountered

- the extension loader only rewrites entry paths it can `Bun.resolveSync` (`legacy-pi-compat.ts:1735-1749`); `package.json` lists `.ts` entries — cross-extension `.js` imports are not resolvable, hence shared-module + explicit `.ts`.
- ttsr `repeatMode: "once"` marks the rule injected before the retry continues (`ttsr.ts:87-100`): the fired rule cannot re-check its own retry.
- unknown rule front-matter fields drop silently (`helpers.ts:193-220`) and invalid conditions are skipped with a log (`ttsr.ts:102-116`) — scope resolution must be asserted, not assumed.

## evidence

- v1's proposed `observed.ts`/`commandsRun` refuted against head: the bash ledger existed since aug 13 (`cec6b3e`, `085da6e`), consumed by a predicate covered by `index.test.ts:95-115` and `:946`; suite observed passing 56/56.
- path-matching commands against changed paths fails both ways: `bun test` names no path yet verifies all; `sed -i <path>` names the path and verifies nothing.
- `--no-push` is passed by live callers (`SKILL.md:78-93`); unknown flags exit 2 (`smart_commit.sh:52-56`) — the push-default inversion must keep it accepted.

## rejected alternatives

- new observed-command module (v1 P3.1): second source of truth for facts the gate already tracks.
- failed-or-any-command counts as verification (v1 P3.2 `length === 0`): a failed test run or `git status` would satisfy it.
- `/home/` substring in `forbidden-markers.txt`: covers linux only, blind to `/Users/`; superseded by the `ttsr_triggered` re-scan.

## consequences

- positive: both gates (citation + verify) share one verified-predicate; the home-path rule gains a guarantee it lacked; prompt bytes stay reserved for unmeasurable law.
- negative: gate-checker gains one subscription and one session-stop scan; `enforceSeenLines` may reject a legitimate edit until the agent reads first (accepted: reversible config line, prose law still stands beneath).

## reconsider when

- gate-checker gains a derived-facts module (P4/P5.4-half-B) — revisit whether `ranTestRunner` should move there.
- upstream ships per-rule re-check or rollback of injection records — the `ttsr_triggered` backstop becomes redundant and should be removed.
- the factory earns its v2 rewrite — stop-precedence moves from a shared module into the coordinator.
