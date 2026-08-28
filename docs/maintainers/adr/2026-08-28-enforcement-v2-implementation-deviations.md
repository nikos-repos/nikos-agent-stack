# 2026-08-28 — enforcement plan v2: deviations found while implementing

supersedes the stop-precedence bullet of `2026-08-28-enforcement-v2-control-decisions.md`; extends the rest. context: implementing P0–P5 of `docs/agent-stack-enforcement-plan-v2.md` surfaced places where the plan's prescription was not implementable as written. each was checked against source before deviating, and each material deviation was approved rather than assumed.

## decision

- **the stop seam is a write-once install slot, not a pure function.** `omnipotence/stop-decision.ts` and `ask-questionnaire/stop-decision.ts` each hold one module binding — `install<X>Stop(fn)` throws on a second install, `<x>Stop(event, ctx)` returns `undefined` until filled, `reset<X>Stop()` releases it for tests. gate-checker holds the only `session_stop` registration and chains `completionDecision ?? questionnaireStop ?? omnipotenceStop`.
- **`commands_run` stays self-reported.** P5.4 half B derives artifact hashes, added-test counts and changed-file counts; it does not derive commands. the field is left in its contract rather than deleted, because deleting a field nothing derives turns a weak check into no check.
- **artifact `sha256` keeps its wire shape; only its authority moves.** `factory-guard.ts` re-hashes every named artifact from the bytes on disk at prepare and rejects a mismatch. the phase still reports its own hash as a claim; the guard's recomputed value is authoritative.
- **the questionnaire's own declaration tool is inside its allowlist.** while an interview is pending, `questionnaire_open` is admitted alongside the read-only tools, so the one-owner-at-a-time conflict logic in its `execute` can actually run.
- **P2.1's "trim 13-40 to the two deep-module lines" means the three-item workflow-philosophy list, not the persona block.** the identity bullets at `APPEND_SYSTEM.md:15-33` stay; `:39` moves to RULES.md, `:35` and `:37` remain.

## constraints encountered

- a pure `omnipotenceStop(ctx)` is source-infeasible: the decision body reaches `store`/`engine` (one sqlite handle opened at `omnipotence/index.ts:265-272`), `pi.appendEntry` through `appendstate` (`:276-282`), and `closed`/`sleeptimers` through `stale`/`schedule`. `extensioncontext` (`:16-26`) exposes no `appendEntry`, so the only pure form would make the durable-run machinery process-global.
- the gate's bash ledger is in-memory: `evidence.bashCommands` lives on the extension instance and `ledger.js` never persists those entries. a separate guard process cannot read it.
- `factory-step`'s process and schema still require the artifact `sha256` field, so deleting it from the phase contracts would break the envelope for a documentation win.
- blocking `questionnaire_open` while pending makes both ownership-conflict behaviours unreachable — `execute` never runs, so a second owner gets the generic block instead of the refusal.
- the plan's `no-absolute-home-path` condition patterns ship inert on this harness. `parseRuleConditionAndScope` (`capability/rule.ts:208-238`) reroutes any condition token that `isLikelyFileGlob` accepts (`:181-196`: contains `[`/`*` and a `/`, and none of `\ ^ $ + | ( )`) into `scope` shorthand. both posix arms qualify, so the rule parsed with one condition — the windows arm — and four bogus scope entries, and never fired on linux or macos. non-capturing groups (`/home/(?:[a-z][a-z0-9._-]*)/`) disqualify the token and restore all three conditions.

## evidence

- plan text at P1.2 requires "no coordinator and no shared mutable state" and sketches the body as `{ ... }`; the ellipsis is where the closure dependencies live. two independent reads of the source reached the same verdict.
- load order is irrelevant to the slot by construction: every extension factory runs at load and the first `session_stop` fires strictly later. verified by loading omnipotence first and asserting exactly one registration survives, owned by gate-checker.
- the plan's `policy.verify === "blocking"` names a `RuleMode` member that does not exist (`"off" | "warn" | "block" | "auto"`); `resolvescope` labels a newly created file `untracked`, not `added`/`renamed`, so the day-one interrogation trigger had to include it or match nothing.
- `FACTORY_USER_GUIDE.md` was listed in `factory-guard.ts` `sourceFiles`, which `fingerprint()` reads unconditionally — P5.6's deletion would have thrown on every factory run without removing that entry.
- P2.1 is settled by the plan's own two targets, `~7,234 B → ~1,700 B` and `240 → ~62 lines`: keeping the persona bullets yields 1,789 B / 66 lines, removing them yields 1,551 B / 48 lines. the kept form matches both targets; the removed form misses the line target by 23%.
- the inert-rule defect was invisible to a regex test and only surfaced under the plan's own verification rule ("rule-file changes: assert ttsr bucketing — not just the regex"). driving the real `buildRuleFromMarkdown` → `bucketRules` → `TtsrManager` path showed `conditions=1, scope=6` before the fix and `conditions=3, scope=2` after, with the rule firing on `src/x.ts`, silent on `docs/x.md`, and suppressed on an identical retry after `markInjected`.

## rejected alternatives

- relocating `store`, `engine`, `sleeptimers` and `closed` into `stop-decision.ts` as lazy singletons: literal compliance, but it moves ownership of the durable-run machinery and changes blueprint/lifecycle isolation for a wording win.
- persisting bash commands to the ledger so the guard could derive `commands_run`: a new mechanism the plan never scoped, and P3.1 was withdrawn precisely to avoid a second command ledger.
- exempting generated contract stubs from `no-unfinished-code`: once the rule has an exception every future stub argues it qualifies. wave 0 emits declarations instead.

## consequences

- positive: precedence is one readable line instead of a property of load order; the factory chain moves from asserted hashes to observed ones; no field was deleted while nothing derived it.
- negative: two module-level bindings exist that a reader must know are written once at load. `commands_run` remains the one self-reported field in the phase contracts. interrogation satisfaction is keyed on `treeStateKey`, so pointing `OMP_GATE_LEDGER` inside a working repo would invalidate it on every gate write.

## reconsider when

- gate-checker persists bash commands to the ledger — `commands_run` becomes derivable and half B can finish.
- the factory earns its v2 rewrite — `factory-step` gains deterministic output constructors, the `sha256` wire field can go, and stop precedence can move into the coordinator.
- upstream exposes `appendEntry` on the extension context — the install slot can collapse into the pure function the plan first asked for.
