# factory stopped-resume patch plan

status: approved patch plan only. do not implement product tasks until this controller repair passes its regression gates.

## goal

make `stopped` mean a resumable pause at every factory product gate.

keep `rejected` terminal. preserve completed factory artifacts, approvals, hashes, gate history, dispatch previews, wave records, and invalidation boundaries.

recover existing legacy states whose latest product-gate decision is `stopped`, including the current omp-orca bridge state, without restarting factory phases or editing state by hand.

## non-negotiable constraints

- do not add a gate decision enum.
- do not add a state-schema field.
- do not add a root input flag, project-specific switch, compatibility alias, or omp-orca special case.
- do not rewrite or remove an existing gate record.
- do not rerun a completed producer phase when only its gate was stopped.
- do not weaken artifact hash, source drift, path traversal, fingerprint, approval, or stale-state guards.
- do not mutate the current omp-orca requirements, architecture, taskgraph, or their recorded hashes.
- do not use `restart` to recover a stopped gate.
- keep `factory.new-project` as the only `.factory/state.json` writer.
- use ordinary `entry.kind: "resume"` for both future and legacy stopped states.

## confirmed defect

### current behavior

1. `mappedDecision` maps user label `stop` to state decision `stopped`.
2. `presentgate` records the decision through `gate-record`.
3. `presentgate` calls `context.halt` for every decision other than `approved`.
4. `resumeBoundary` returns no boundary for both `rejected` and `stopped`.
5. the resume preflight halts on both decisions before drift handling or gate re-presentation.

this collapses two distinct user actions into the same terminal behavior.

### source locations

- decision mapping: `blueprints/factory-workflow/processes/factory-new-project.ts:409-416`
- gate breakpoint, record, and terminal halt: `blueprints/factory-workflow/processes/factory-new-project.ts:765-809`
- resume boundary: `blueprints/factory-workflow/processes/factory-new-project.ts:1065-1077`
- terminal resume check: `blueprints/factory-workflow/processes/factory-new-project.ts:1145-1151`
- current phase rerun loop: `blueprints/factory-workflow/processes/factory-new-project.ts:1211-1237`
- existing state status enum includes `awaiting-approval`: `blueprints/factory-workflow/processes/factory-step.ts:36-42`
- current gate mapping test: `omnipotence/factory-process.test.ts:1254-1290`
- blueprint identity and hashes: `blueprints/factory-workflow/omnipotence.blueprint.json:1-34`

### engine finding

no engine change is required.

existing focused coverage proves that pending breakpoints are durable and `context.halt` is terminal. the controller selects the wrong engine primitive for a pause.

## current omp-orca recovery fixture

project root:

```text
/home/niko/nikos-agent-stack/omp-orca bridge
```

required legacy state shape:

- phase: `taskgraph`
- status: `cancelled`
- latest wave-0 decision: `stopped`
- tasks approved: `false`
- recorded task hash: `e431f55fa25cbe935aa207f015743134ab5277c2793ca7633b2e2f5c420f5e25`
- current `.factory/tasks.json` hash: identical
- earlier thesis, requirements, and architecture gates: approved
- recorded artifact drift: none
- implementation waves: absent

this fixture must become a generic regression case. do not branch on the project name, path, hash, or task ids.

## target decision semantics

| decision | meaning | persisted status | controller action |
|---|---|---|---|
| `approved` | accept the presented artifact | existing approved transition | continue to the next checkpoint |
| `stopped` | pause without rejecting completed work | `awaiting-approval` | keep or restore a required breakpoint for the same gate |
| `rejected` | terminate this product direction | `cancelled` | terminal halt |
| `revised` | revise the current artifact | existing invalidated state | resume from the documented invalidation boundary |
| `pivoted` | change direction at the current gate | existing invalidated state | resume from the documented invalidation boundary |

## implementation sequence

### 1. add red controller regressions

edit `omnipotence/factory-process.test.ts` first.

split the existing combined mapping test into separate contracts:

- label-to-enum mapping
- approved continuation
- stopped pause behavior
- rejected terminal behavior
- revised and pivoted invalidation behavior

add these red cases:

1. selecting `stop` records one `stopped` decision and requests `gate/<gate>/decision/1` instead of halting.
2. selecting `stop` repeatedly uses unique deterministic decision keys and preserves all prior gate records.
3. a future `awaiting-approval` plus `stopped` state resumes at the same gate.
4. a legacy `cancelled` plus `stopped` state resumes at the same gate.
5. legacy recovery works for thesis, requirements, architecture, and wave-0.
6. `rejected` remains terminal and cannot enter stopped recovery.
7. stopped wave-0 recovery invokes no discovery, recon, requirements, architecture, or taskgraph action.
8. stopped wave-0 recovery keeps the exact task artifact hash and continues to repository after approval.
9. drift is handled before stopped-gate re-presentation.

run the smallest focused test command and confirm the new cases fail for the missing behavior.

### 2. separate stopped state postconditions from rejected postconditions

update the authoritative gate-record behavior and `factory.guard` checks.

for `stopped`:

- append the gate record.
- retain the current phase.
- set status to `awaiting-approval`.
- retain every artifact entry and hash.
- retain all earlier approvals.
- leave the current gate artifact unapproved.
- retain dispatch preview and wave records.
- perform no invalidation.

for `rejected`:

- preserve the existing terminal `cancelled` behavior.

add focused guard tests in `omnipotence/factory-guard.test.ts` for both postcondition sets.

### 3. repair live gate control

edit `presentgate` in `blueprints/factory-workflow/processes/factory-new-project.ts`.

required behavior after a valid `stopped` response:

1. record the decision through the existing `gate-record` checkpoint.
2. replace the local authoritative state hash with `recorded.stateSha256`.
3. replace the local fingerprint with `recorded.fingerprint` when required by the existing contract.
4. advance the deterministic decision attempt.
5. continue the same `while` loop.
6. call the next required breakpoint for the same gate.

this leaves the native run waiting. do not return a fake complete result and do not call `context.halt` for `stopped`.

keep the existing terminal or invalidation behavior for `rejected`, `revised`, and `pivoted`.

### 4. add an explicit stopped-gate resume branch

this branch must execute before the existing `shouldRun` phase loop.

never implement stopped recovery by making `resumeBoundary` return the stopped gate's producer phase. that would rerun the frozen phase. in particular, returning `taskgraph` for stopped wave-0 would execute `runphase("taskgraph")` at the current `shouldRun("taskgraph")` branch.

resume algorithm:

1. inspect the latest decision for each product gate.
2. identify at most one latest stopped gate.
3. require all earlier product gates to remain approved.
4. accept status `awaiting-approval` for new states.
5. accept status `cancelled` only for the legacy shape whose latest relevant decision is `stopped`.
6. run the existing same-root preflight and artifact rehash checks.
7. if drift exists, run the existing deterministic invalidation path before gate re-presentation.
8. if no drift exists, call only `runphase("gate-present", gatephase(stoppedGate), ...)` for the stopped gate.
9. record the new response through the existing `gate-record` checkpoint.
10. retain the earlier stopped gate record in append-only history.
11. on another stop, remain paused at the same gate.
12. on rejection, terminate.
13. on approval, continue from the phase after the gate.

continuation map after approval:

| stopped gate | next producer or checkpoint |
|---|---|
| thesis | requirements |
| requirements | architecture |
| architecture | taskgraph |
| wave-0 | execution repository checkpoint |

for thesis, requirements, and architecture, set the continuation boundary to the phase after the gate before entering the existing `shouldRun` loop.

for wave-0:

- do not enter the producer-phase loop.
- derive wave indexes from the unchanged stored dispatch preview through the existing snapshot helper.
- assert that `runphase("taskgraph")` was not called.
- continue directly to the repository checkpoint.

### 5. preserve drift precedence

stopped does not authorize stale artifacts.

on resume:

- rehash all recorded artifacts first.
- reject malformed, out-of-root, symlinked, missing, or ambiguous evidence through existing guards.
- when drift has a deterministic invalidation boundary, apply that invalidation before gate re-presentation.
- rerun a producer phase only when drift invalidated that phase, never because the gate was stopped.

### 6. update canonical guidance

update the source-controlled canonical documents, not only installed skill copies.

required statements:

- `stop` means pause and is resumable.
- `reject` means terminal cancellation.
- a stopped gate retains completed work and re-presents the same gate on resume.
- a stopped wave-0 gate does not rerun taskgraph.
- legacy cancelled-plus-stopped states use the same ordinary resume path.

update at least:

- canonical `new-project` skill
- factory gate reference
- factory user guide

### 7. update blueprint identity

edit `blueprints/factory-workflow/omnipotence.blueprint.json` only after implementation and tests settle.

- increase the blueprint minor version.
- recompute the hash for every changed blueprint process or hook.
- keep process ids and hook ids unchanged.
- add no schema migration because the persisted shape and enums do not change.

## verification order

run checks in this order:

1. focused red controller tests.
2. focused live stopped-gate tests after the controller change.
3. focused legacy resume tests for every gate.
4. focused guard tests for stopped and rejected postconditions.
5. existing gate mapping and terminal rejection tests.
6. existing breakpoint durability and halt terminality tests.
7. blueprint validation and install test.
8. full existing bun suite.
9. sandbox recovery using a byte-for-byte copy of the current omp-orca `.factory` tree.
10. real omp-orca resume only after the sandbox proof passes.

## sandbox recovery proof

before touching the real run:

1. copy the current `.factory` tree to a temporary project root.
2. record the taskgraph hash.
3. start ordinary `entry.kind: "resume"`.
4. observe the re-presented wave-0 gate.
5. approve it.
6. stop before any remote or product implementation effect.
7. record every emitted action.

required observations:

- no discovery action
- no recon action
- no requirements action
- no architecture action
- no taskgraph action
- exactly one wave-0 gate-present action
- exactly one new approved wave-0 gate record
- prior stopped wave-0 record still present
- taskgraph hash unchanged
- repository is the next requested checkpoint

## final acceptance gates

all conditions must pass:

- ordinary resume handles stopped states without a special input flag.
- future stop leaves the native run durably waiting.
- future stopped state uses status `awaiting-approval`.
- legacy cancelled-plus-stopped state resumes without manual mutation.
- all earlier gates and artifact hashes remain authoritative.
- stopped history remains append-only.
- rejected remains terminal.
- revised and pivoted retain their existing invalidation behavior.
- no completed producer phase reruns without drift.
- stopped wave-0 never invokes taskgraph.
- stopped wave-0 approval continues to repository.
- repeated stop and resume cycles work through the same generic path.
- the current omp-orca taskgraph hash remains unchanged.
- focused tests, guard tests, blueprint validation, and the full suite pass.

## failure routing

stop implementation and report a contract defect if any of these occur:

- recovery requires a new input flag or project-specific branch.
- the current state schema cannot express the target behavior.
- gate-present cannot reconstruct its handoff from unchanged recorded artifacts.
- a stopped resume requires producer-phase execution without drift.
- blueprint fingerprint rules cannot accept a compatible controller update through the documented update path.
- the sandbox taskgraph hash changes.
- rejection becomes resumable.

resolve environment defects in the orchestrator. do not weaken state, drift, or hash checks to make a test pass.

## out of scope

- no omp-orca product implementation in this patch.
- no factory restart.
- no manual `.factory/state.json` edit.
- no rewrite of prior gate decisions.
- no new pause daemon, scheduler, or persistence layer.
- no second test runner.
