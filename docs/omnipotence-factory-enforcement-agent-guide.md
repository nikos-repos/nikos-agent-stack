# omnipotence factory enforcement — agent implementation guide

## document contract

- purpose: convert the human-facing html plan into one implementation handoff for coding agents.
- source plan: `docs/omnipotence-factory-enforcement-plan.html`.
- status: implementation-ready decomposition; no implementation is included.
- conflict order:
  1. authoritative factory schemas and references
  2. `docs/omnipotence-factory-enforcement-plan.html`
  3. this guide
- conflict rule: stop and report the exact conflicting paths and fields. do not guess or add a compatibility shim.
- implementation rule: every agent receives the frozen contracts and invariants below verbatim.

## implementation orchestration

- this is a bounded change inside an existing repository. execute these work packages through parent-owned omp `task` batches using the strict dispatch and handoff contract below.
- do not self-host this implementation through `factory-waves`; that workflow is the feature being built and its worktree/result restrictions do not govern these implementation agents.
- `ofe-*` values are implementation work-package ids, not factory task ids.
- the custom engineering batch handoff below is parent-session evidence, not `.factory/results/<task-id>.json`.
- product task results created later by the implemented workflow must still validate against `factory-waves/reference/result.schema.json`.

[source: `docs/omnipotence-factory-enforcement-plan.html:1216-1234`; `/home/niko/.omp/agent/skills/FACTORY_USER_GUIDE.md:5-7`]


## outcome

add a versioned native omnipotence blueprint that durably orders the factory workflow. omnipotence owns effect order, replay, required breakpoints, leases, fencing, and uncertain-effect recovery. `.factory/state.json` remains the only factory product-state and approval authority. `new-project` remains the only product-gate presenter and factory-state writer. [source: `docs/omnipotence-factory-enforcement-plan.html:523-538,601-660`]

## selected architecture

use the hybrid native envelope:

```text
owning omp session
  |
  v
factory.new-project              omnipotence execution authority
  |
  +-- factory.guard              read-only contract and state enforcement
  |
  +-- factory.step               one factory checkpoint per subprocess
        |
        +-- new-project          sole gate presenter and state writer
              |
              +-- phase skill    artifact producer
              +-- factory-waves  wave execution and finish proof

.factory/state.json              factory product authority
.factory/results/*.json          factory task acceptance evidence
omnipotence sqlite               effect and replay authority
```

rejected designs:

- one monolithic `/new-project` task: no durable phase, gate, or wave boundaries.
- a second factory reducer inside omnipotence: duplicates factory authority and drifts from factory skills.

[source: `docs/omnipotence-factory-enforcement-plan.html:561-599`]

## reuse boundary

reuse:

- `defineprocess`
- `ctx.subprocess`
- `ctx.task`
- `ctx.breakpoint`
- `ctx.hook`
- native json schema validation
- blueprint hashes and version pinning
- stable effect keys and input hashes
- sqlite replay, root leases, fences, and uncertain-effect recovery
- the existing factory state, gate, task-result, wave, and failure contracts

never add:

- a babysitter runtime dependency
- a second factory state file
- a second product factory task-result schema
- a parallel factory route or workflow engine
- a core omnipotence change unless the existing process and hook apis cannot express a named invariant

[source: `docs/omnipotence-factory-enforcement-plan.html:540-558,1209-1213`]

## scope limits

- use this process only for a new product or a factory run that this workflow already started.
- use `to-spec` and `engineering-workflow` for a feature inside an existing repository.
- `/omnipotence-plan` previews only the first effect; gate 4 retains the authoritative full dispatch preview.
- `yolo` never bypasses a required product gate or native point-of-risk approval.
- `forever` is unsupported for this finite root process.
- direct skill execution outside the active root identity is unsupported.

[source: `docs/omnipotence-factory-enforcement-plan.html:1216-1234`]


## known authority resolutions

- use `gate_handoff`; do not create a second `gate` result field.
- use the exact persisted verdict checks `identity`, `ownership`, `probe-log`, `acceptance`, `budget`, and `cadence`. the older factory user-guide wording is updated by `ofe-06-guide-sync`.
- remove current standalone factory-state write exceptions as an explicit clean cutover. do not add compatibility behavior.
- native `plan` mode dispatches no hooks or effects. `factory.mode-guard` handles only executing run starts.
- `state.schema.json` currently says resume reads state and nothing else. the more specific resume contracts in `new-project/SKILL.md` and `factory-waves/SKILL.md` require artifact and result reads and govern implementation. leave the schema description unchanged because the source html file plan does not assign that file; report a separate documentation amendment if required.

[sources: `/home/niko/.omp/agent/skills/new-project/reference/gates.md:1-3`; `/home/niko/.omp/agent/skills/factory-waves/SKILL.md:160-171,227-235`; `/home/niko/.omp/agent/skills/new-project/SKILL.md:79-99,156-166`; `/home/niko/.omp/agent/skills/new-project/reference/state.schema.json:5`]

## authority matrix

| concern | sole authority | enforcement |
| --- | --- | --- |
| effect order, replay, session ownership, leases, and fences | omnipotence engine and sqlite | only committed stable-key effects advance the root process |
| product phase, artifact approval, gate decisions, waves, and blockers | `.factory/state.json` | the guard reads and validates; omnipotence never writes |
| gate presentation and factory-state writes | `new-project` | machine mode returns exact presentation and records the exact mapped response |
| phase artifacts | factory phase skills | active-effect identity required; no direct state write |
| task dispatch, gatekeeping, integration, and product smoke | `factory-waves` | one repository, wave, or finish checkpoint per invocation |
| external or destructive approval | native omp tool gate in the owning session | a typed `riskRequest` precedes one exact owning-session effect |

split-brain rule: an omnipotence breakpoint answer is replay evidence, not factory approval. the root advances only after `new-project` writes the matching authoritative gate record and `factory.guard` verifies the record and current hashes. `.factory/decisions.md` is audit-only. [source: `docs/omnipotence-factory-enforcement-plan.html:601-660`]

## mandatory invariants

| id | invariant |
| --- | --- |
| `inv-01` | `.factory/state.json` is the only factory product-state and product-approval authority. |
| `inv-02` | omnipotence sqlite is the only execution-order, effect, replay, lease, and fence authority. |
| `inv-03` | only orchestrated `new-project` presents product gates and writes `.factory/state.json`. |
| `inv-04` | direct `new-project`, phase-skill, and `factory-waves` invocation creates no factory artifact or state and returns the canonical omnipotence handoff. |
| `inv-05` | one machine action crosses no more than one factory checkpoint. |
| `inv-06` | the same effect key always has byte-identical input. an answer-bearing or risk retry uses the next attempt key. |
| `inv-07` | all four product gates use required breakpoints in `babysit` and `yolo`. `forever` fails at run start before mutation. |
| `inv-08` | a product-gate answer never authorizes a tool call or point-of-risk action. |
| `inv-09` | user questions, approvals, state writes, and risk actions remain in the owning omp session. background workers are non-interactive. |
| `inv-10` | a `riskRequest` names one exact action, target, parameter set, and reason before the native omp gate. denial causes no mutation. |
| `inv-11` | active factory skill and schema hashes are pinned in the first committed `contractFingerprint`; drift blocks dispatch. |
| `inv-12` | a changed approved artifact hash invalidates that artifact and every documented downstream stage. |
| `inv-13` | a requested external effect with an acknowledged or unknown dispatch outcome is never resent automatically. |
| `inv-14` | a passing persisted task verdict contains exactly `identity`, `ownership`, `probe-log`, `acceptance`, `budget`, and `cadence`. |
| `inv-15` | accepted tasks and integrated waves never run again on resume. |
| `inv-16` | completion requires release evidence, one merged-product smoke run, the primary journey, one critical failure path, and full `fr-`/`nfr-` traceability. |
| `inv-17` | online recon requires exact public-research approval; decline selects offline evidence from supplied files and repositories. |
| `inv-18` | no core change to `omnipotence/engine.ts`, `omnipotence/store.ts`, or `omnipotence/contracts.ts` is allowed without a proved missing primitive. |

[source: `docs/omnipotence-factory-enforcement-plan.html:732-818,890-990,1070-1126,1209-1234`]

## frozen native contracts

these names and field meanings are shared across all implementation agents. a proposed change is a blocker until the integration owner updates this guide and every consumer.

frozen identifiers:

- process ids: `factory.new-project`, `factory.step`
- run-start hook id: `factory.mode-guard`
- pre-dispatch and explicit verification hook id: `factory.guard`
- gate handoff field: `gate_handoff`

the two hook definitions live in `hooks/factory-guard.ts`. one hook definition cannot own two lifecycle phases.


### root input

```ts
type factoryentrykind =
  | "rough-idea"
  | "spec"
  | "final-requirements"
  | "resume"
  | "restart";

interface factoryrootinput {
  projectRoot: string;
  entry: {
    kind: factoryentrykind;
    value?: string;
  };
  factorySkillsRoot?: string;
}
```

rules:

- `projectRoot` must be absolute.
- `factorySkillsRoot` defaults to `/home/niko/.omp/agent/skills` and must be an absolute trusted source root.
- factory state, results, artifacts, worktrees, and product paths must resolve inside `projectRoot`.
- pinned skill and schema source paths must resolve inside `factorySkillsRoot`; the runtime guard reads and hashes them but never writes them.
- reject symlink or traversal escape from either root. do not require skill sources to reside inside `projectRoot`.
- `rough-idea`, `spec`, and `final-requirements` require absent factory state.
- `resume` and `restart` require existing schema-valid factory state.

### root output

```ts
interface factoryrootoutput {
  status: "complete";
  projectRoot: string;
  factoryStateSha256: string;
  completedGate?: "thesis" | "requirements" | "architecture" | "wave-0";
  completedWave?: number;
  summary: string;
}
```

### step input

```ts
type factorystepaction =
  | "bootstrap"
  | "discovery"
  | "recon"
  | "requirements"
  | "architecture"
  | "taskgraph"
  | "gate-present"
  | "gate-record"
  | "repository"
  | "wave"
  | "finish"
  | "restart-prepare"
  | "verify";

interface factorystepinput {
  action: factorystepaction;
  projectRoot: string;
  rootRunId: string;
  effectKey: string;
  expectedStateSha256: string | null;
  expectedPhase:
    | "discovery"
    | "recon"
    | "thesis"
    | "requirements"
    | "architecture"
    | "taskgraph"
    | "execution"
    | "finish";
  contractFingerprint: string;
  payload: jsonvalue;
}
```

### step output

```ts
interface artifactevidence {
  role: "primary" | "human" | "agent";
  path: string;
  sha256: string;
}

interface inputrequest {
  id: string; // pattern: ^[a-z0-9][a-z0-9._-]{0,63}$
  attempt: number;
  question: string;
  responseSchema: jsonschema;
  required: true;
}

interface riskrequest {
  id: string; // pattern: ^[a-z0-9][a-z0-9._-]{0,63}$
  actionKind:
    | "public-research"
    | "repo-create"
    | "push"
    | "publish"
    | "visibility-change"
    | "credential-use"
    | "worktree-cleanup"
    | "restart-move";
  target: string;
  parameters: jsonvalue;
  reason: string;
}

interface factorystepoutput {
  action: factorystepaction;
  outcome: "complete" | "needs-input" | "needs-risk-approval" | "blocked";
  phase: factorystepinput["expectedPhase"];
  status: "active" | "awaiting-approval" | "blocked" | "cancelled" | "complete";
  stateSha256: string;
  artifacts: artifactevidence[];
  inputRequest?: inputrequest;
  riskRequest?: riskrequest;
  gate_handoff?: {
    gate: "thesis" | "requirements" | "architecture" | "wave-0";
    presentation: string[];
    warnings: string[];
  };
  gate_control?: {
    gate: "thesis" | "requirements" | "architecture" | "wave-0";
    checkedArtifacts: artifactevidence[];
    allowedDecisions: ("approved" | "rejected" | "revised" | "stopped" | "pivoted")[];
    invalidationBoundary: factorystepinput["expectedPhase"][];
    dispatch_preview?: jsonvalue;
  };
  wave?: {
    index: number;
    status: "pending" | "dispatched" | "accepted" | "integrated" | "failed";
    task_ids: string[];
    dispatched_at?: string;
    merge_commit?: string;
    integration_result?: string;
    review_result?: string;
    conflicts_resolved?: string[];
  };
  blocker?: {
    class: "task-defect" | "contract-defect" | "environment" | "external" | "product-choice" | "approval";
    summary: string;
    recommended?: string;
  };
}
```

schema rules:

- every object rejects undeclared fields.
- every sha256 is 64 lowercase hexadecimal characters.
- process code validates every task result before branching.
- a step controller executes in the owning omp session, not through the background `task` tool.
- phase skills may dispatch only documented non-interactive research workers.
- `inputRequest.id` and `riskRequest.id` match `^[a-z0-9][a-z0-9._-]{0,63}$`; no escaping or slash is permitted.
- phase skills return only `gate_handoff`. the `new-project` `gate-present` action adds `gate_control`.
- `wave` uses the exact snake_case state-schema fields and validates with no undeclared property.
- `wave-0` requires `gate_control.dispatch_preview`; preserve it verbatim.
- `dispatch_preview` validates verbatim against `tasks.schema.json#properties.dispatch_preview` and contains
  `task_counts`, `tier_histogram`, `widest_wave`, `maxConcurrency`, `parallelism_ratio`,
  `queued_serialization`, `hotspots`, `barrier`, `maxRuntimeMs`, and `softRequestBudget`.
- gate 4 also proves that every frozen architecture contract appears in a wave-0 task.

[sources: `docs/omnipotence-factory-enforcement-plan.html:732-818`; `/home/niko/.omp/agent/skills/factory-taskgraph/reference/tasks.schema.json:105-198`; `/home/niko/.omp/agent/skills/new-project/reference/gates.md:13-20`]

## effect-key grammar

| purpose | key |
| --- | --- |
| pin factory sources | `preflight/contracts` |
| initial state bootstrap | `bootstrap/state` |
| later state bootstrap attempt | `bootstrap/state/attempt/<n>` |
| phase execution | `phase/<phase>/attempt/<n>` |
| phase input | `input/<phase>/<request-id>/<n>` |
| gate response | `gate/<gate>/decision/<n>` |
| gate state write | `gate/<gate>/record/<n>` |
| exact risk action | `risk/<request-id>/attempt/<n>` |
| initial local repository checkpoint | `repository/init` |
| later local repository attempt | `repository/init/attempt/<n>` |
| first wave attempt | `wave/<index>` |
| later wave attempt | `wave/<index>/attempt/<n>` |
| initial finish verification | `finish/verify` |
| later finish verification | `finish/verify/attempt/<n>` |

initial concrete sequence:

```text
preflight/contracts
bootstrap/state
phase/discovery/attempt/0
input/discovery/product-choice/0
phase/discovery/attempt/1
gate/thesis/decision/0
risk/repo-create/attempt/0
wave/3
finish/verify
```


rules:

- replay regenerates the same key and same input.
- a new answer, changed risk parameters, revision, or retry always receives a new deterministic attempt number.
- never reuse a resolved error key for a changed retry payload.
- the initial bootstrap, repository, wave, and finish keys are immutable. every later attempt uses its declared attempt form.
- never retry an uncertain effect; resolve it explicitly first.
- `maxturns` is `1024`.

[source: `docs/omnipotence-factory-enforcement-plan.html:745-765`]

## mode policy

| mode | result |
| --- | --- |
| `babysit` | supported and recommended |
| `yolo` | supported; every product decision remains a required breakpoint |
| `plan` | non-executing first-effect preview only |
| `forever` | rejected by the blueprint-scoped `run_start` hook before mutation or dispatch |

## product gate mapping

| user response | `.factory/state.json` decision |
| --- | --- |
| `continue` or `approve` | `approved` |
| `reject` | `rejected` |
| `revise` | `revised` |
| `stop` | `stopped` |
| `pivot` | `pivoted` |

record the mapped enum before the root branches. cancellation and halt are later process outcomes; they never enter a gate decision field. [source: `docs/omnipotence-factory-enforcement-plan.html:897-917`]

## state machine

| current boundary | required evidence | next effect | allowed result |
| --- | --- | --- | --- |
| run start | supported mode and pinned blueprint | `preflight/contracts` | fingerprint or fail |
| new entry | absent factory state | `bootstrap/state` | schema-valid initial state |
| resume or restart | existing schema-valid factory state | guard verification | earliest valid boundary or block |
| discovery | supplied inputs and recorded answers | `phase/discovery/attempt/<n>` | brief or bounded `inputRequest` |
| recon | research approval or offline scope | `phase/recon/attempt/<n>` | recon artifact or blocker |
| thesis | current brief/recon hashes | required gate breakpoint | mapped gate record |
| requirements | approved thesis | requirements step | dual html/md hashes |
| requirements gate | current dual hashes | required gate breakpoint | mapped gate record |
| architecture | approved requirements md | architecture step | dual html/md hashes |
| architecture gate | current dual hashes and frozen contract presentation | required gate breakpoint | mapped gate record |
| taskgraph | approved architecture md | taskgraph step | tasks hash and verbatim dispatch preview |
| wave-0 gate | current tasks hash and preview | required gate breakpoint | mapped gate record |
| repository | approved wave-0 gate | repository checkpoint | local base commit; risk request before remote action |
| wave n | prior wave integrated | `wave/<n>` | persisted verdicts, integration result, wave record |
| finish | all waves integrated | `finish/verify` | release and smoke evidence |
| complete | all finish evidence present | root return | `factoryrootoutput.status = "complete"` |

entry routing:

- rough idea or high-level spec: discovery.
- final requirements: normalize once, hash both representations, stop at gate 2.
- resume: rehash state and artifacts, then select the earliest valid approved boundary.
- restart: present the exact archive source and collision-free destination before any move.

[source: `docs/omnipotence-factory-enforcement-plan.html:662-730,820-990,1073-1124`]

## input and risk handshakes

### phase input

1. the owning checkpoint returns `outcome: "needs-input"` plus `inputRequest`.
2. the root requests `input/<phase>/<request-id>/<n>` as a required breakpoint.
3. process code validates the response against `responseSchema`.
4. invalid input leaves product state unchanged and uses the next breakpoint attempt key.
5. valid input is passed to a new `phase/<phase>/attempt/<n+1>` effect.
6. machine discovery permits at most two bounded input rounds and makes no delegated `ask` call.

### point-of-risk action

1. the checkpoint returns `outcome: "needs-risk-approval"` plus `riskRequest` before the action.
2. the root creates `risk/<request-id>/attempt/<n>` in the owning omp session.
3. the effect shows the exact action, target, and parameters at the native omp tool gate.
4. a background worker cannot approve or execute the action.
5. denial resolves without mutation.
6. approval permits only the exact declared effect.
7. an unknown dispatch outcome becomes uncertain and is never resent automatically.

risk-state mapping:

| `riskRequest.actionKind` | authoritative state gate | decision record |
| --- | --- | --- |
| `public-research` | `research-permission` | `.factory/state.json` gate record |
| `repo-create` | `repo-create` | `.factory/state.json` gate record |
| `push` | `push` | `.factory/state.json` gate record |
| `worktree-cleanup` | `worktree-cleanup` | `.factory/state.json` gate record |
| `publish` | none | owning run log only |
| `visibility-change` | none | owning run log only |
| `credential-use` | none | owning run log only |
| `restart-move` | none | owning run log and restart audit only |

`none` means no dedicated state enum. it never means approval is optional. do not invent a state gate value.

[source: `/home/niko/.omp/agent/skills/new-project/reference/gates.md:22-35`; `/home/niko/.omp/agent/skills/new-project/reference/state.schema.json:35-63`]


[source: `docs/omnipotence-factory-enforcement-plan.html:842-889,992-1068,1117-1122`]

## failure transitions

| observed condition | required transition | only allowed continuation |
| --- | --- | --- |
| invalid state schema or escaping artifact path | block before dispatch | repair state, then resume without an answer |
| recorded artifact hash differs from disk | invalidate the artifact and all downstream stages | return to earliest affected product gate |
| gate response outside closed enum | keep product state unchanged | next required breakpoint attempt |
| breakpoint response and gate record differ | block as split-brain | repair authoritative state or halt |
| one task fails | persist failure | redispatch that task one tier higher |
| same task fails at raised tier | stop | report; do not vary agents again |
| architecture contract is wrong | invalidate architecture dependents | return to gate 3 |
| taskgraph copied a correct contract incorrectly | invalidate affected tasks and waves | rebuild taskgraph; preserve architecture approval |
| external effect result is unknown | mark uncertain; never resend | operator chooses `confirm`, `fail`, or `retry` after evidence review |
| factory skill fingerprint changed | block as source drift | explicit compatible version path |
| restart approval absent or archive destination exists | leave `.factory` unchanged | new exact presentation or keep current run |
| point-of-risk action becomes ready | return `riskRequest` | native owning-session tool approval |

## work graph

```text
batch 1 — implementation
  ofe-01-native-blueprint
  ofe-02-new-project-entry
  ofe-03-phase-skills
  ofe-04-factory-waves

batch 2 — proof and operator contract
  ofe-05-native-tests       <- ofe-01, ofe-02, ofe-03, ofe-04
  ofe-06-guide-sync         <- ofe-01, ofe-02, ofe-03, ofe-04

batch 3 — integration
  ofe-07-integration-proof  <- ofe-05, ofe-06
```

batch 1 is parallel because this guide freezes every shared field, enum, key grammar, authority boundary, and result name. agents must not renegotiate those contracts.

## external-file delivery

- `ofe-02`, `ofe-03`, `ofe-04`, and `ofe-06` own disjoint targets under `/home/niko/.omp/agent/skills/`, outside this repository.
- before dispatch, the parent records each target's baseline sha256, copies its current bytes under
  `/tmp/omnipotence-factory-enforcement/<task-id>/baseline/`, and prepares the matching task-local candidate under
  `/tmp/omnipotence-factory-enforcement/<task-id>/candidate/`.
- the agent reads the installed target but edits only its candidate file. installed external files remain unchanged
  during the batch.
- each handoff returns `target_path`, `staged_path`, `baseline_sha256`, and candidate `sha256`.
- after strict handoff acceptance and review, the integration owner verifies every baseline for one work package is
  still current, then applies that package's candidates with atomic per-target replacement.
- after all targets in the package are applied, verify every final sha256. if any apply or verification fails, restore
  every target in that package from the pre-apply baseline snapshot and verify all restored hashes before continuing.
- a blocked, failed, stale-baseline, missing, extra, overlapping, or hash-mismatched candidate is discarded without
  changing any installed target.
- repository worktree merges do not carry accepted external changes; the integration owner records and verifies them
  separately before tests and smoke work.
- no agent may stage or apply an external path owned by another work package.


## work package `ofe-01-native-blueprint`

### ownership

- `blueprints/factory-workflow/omnipotence.blueprint.json`
- `blueprints/factory-workflow/processes/factory-new-project.ts`
- `blueprints/factory-workflow/processes/factory-step.ts`
- `blueprints/factory-workflow/hooks/factory-guard.ts`
- `package.json`

### change

1. define `factory.new-project` with input/output schemas, `maxturns: 1024`, deterministic state machine, stable keys, required breakpoint loops, step subprocess calls, and final verification.
2. define `factory.step` with the frozen step schemas and one owning-session agent effect per checkpoint.
3. implement both definitions in the guard module:
   - `factory.mode-guard` at `run_start`: allow `babysit` and `yolo`; reject `forever` before mutation.
   - `factory.guard` at `effect_requested`: validate root containment, effect identity, contract fingerprint, current state hash, artifact hashes, gate prerequisites, and wave status.
   - explicit `factory.guard` call: return a normalized read-only state and hash snapshot.
4. allow missing factory state only for the exact bootstrap envelope.
5. package all declared files with lowercase sha256 values and a compatible engine range.
6. add the blueprint directory to `package.json#files`; add no dependency and change no existing export.

### acceptance

- `omnipotence process validate factory.new-project --json` succeeds.
- blueprint inspection verifies every declared file hash.
- blueprint inspection lists both hook ids and verifies their declared source hash.
- process replay produces identical key/input pairs.
- `forever` fails before any factory file appears.
- hook failures block without mutation.
- no change touches `omnipotence/engine.ts`, `omnipotence/store.ts`, or `omnipotence/contracts.ts`.

### non-goals

- no factory state write from process or hooks.
- no factory task router, wave barrier, or gatekeeper reimplementation.
- no tests in this work package.

## work package `ofe-02-new-project-entry`

### ownership

- `/home/niko/.omp/agent/skills/new-project/SKILL.md`

`gates.md` and `state.schema.json` remain read-only unless an existing authoritative defect makes a frozen field impossible. report that as a contract blocker before editing either file.

### change

1. replace direct workflow execution with a launcher guard that returns the canonical `/omnipotence factory.new-project` command and creates no factory file.
2. remove the standalone phase-write exception.
3. add internal machine mode with the frozen step input and output contracts.
4. require active `rootRunId`, `effectKey`, `expectedStateSha256`, and `contractFingerprint`.
5. add the sole `bootstrap` state-creation action.
6. keep `new-project` as the only gate presenter and state writer.
7. return phase `gate_handoff` plus `gate_control` without asking or recording; include checked artifact evidence, allowed state decisions, invalidation boundary, and the verbatim gate-4 dispatch preview when applicable. record a gate only in a separate action with the exact mapped answer.
8. return `inputRequest`, `riskRequest`, or a typed blocker before crossing a second checkpoint.
9. preserve full schema-valid read-modify-write behavior and current invalidation rules.

### acceptance

- direct invocation creates no `.factory` path and dispatches no phase skill.
- stale expected state hash returns a blocker before mutation.
- gate presentation order and hashes are unchanged.
- gate 4 presents every required dispatch-preview field verbatim and confirms every frozen contract appears in wave 0.
- the breakpoint answer and authoritative state record match exactly after gate recording.
- `.factory/decisions.md` remains audit-only.

### non-goals

- no phase artifact creation.
- no product code.
- no omnipotence state write.

## work package `ofe-03-phase-skills`

### ownership

- `/home/niko/.omp/agent/skills/factory-discovery/SKILL.md`
- `/home/niko/.omp/agent/skills/factory-recon/SKILL.md`
- `/home/niko/.omp/agent/skills/factory-requirements/SKILL.md`
- `/home/niko/.omp/agent/skills/factory-architecture/SKILL.md`
- `/home/niko/.omp/agent/skills/factory-taskgraph/SKILL.md`

### change

1. require the active root and effect identity for every machine invocation.
2. remove every standalone `.factory/state.json` write.
3. reject direct invocation with the canonical root-process handoff and no artifact write.
4. implement typed `inputRequest`, `riskRequest`, completion, and blocker returns.
5. implement discovery as a deterministic handshake:
   - inspect supplied files and score thirteen gaps.
   - return round 0 input without calling delegated `ask`.
   - consume the next attempt response.
   - return at most one round 1 input.
   - write the brief only after answers are recorded.
6. bind recon mode to recorded research approval. use offline supplied evidence when declined.
7. retain current artifact shapes, hashes, stable requirement ids, architecture contracts, and the schema-valid verbatim dispatch preview.
8. permit only documented non-interactive research workers.

### acceptance

- each direct skill invocation creates no factory artifact or state.
- machine discovery returns no more than two input rounds.
- online recon cannot start without exact approval and native disclosure confirmation.
- phase completion records keep their current artifact roles and sha256 values.
- no phase skill presents or records a product gate.
- taskgraph completion proves every required dispatch-preview field and wave-0 frozen-contract coverage.

### non-goals

- no gate ownership.
- no state ownership.
- no background user interaction or risk action.

## work package `ofe-04-factory-waves`

### ownership

- `/home/niko/.omp/agent/skills/factory-waves/SKILL.md`

`factory-waves/reference/result.schema.json` remains authoritative and read-only.

### change

1. reject direct execution outside an active root effect.
2. add one-checkpoint entry modes:
   - `repository`
   - `wave:<index>`
   - `finish`
3. preserve worktree creation, whole-wave dispatch, barrier, gatekeeper, dependency-order integration, reviews, and finish smoke ownership.
4. return one wave record with the exact state-schema snake_case fields to `new-project`; never rename, drop, or directly write those fields in orchestrated mode.
5. persist one result before integration for every settled task.
6. use the exact verdict fields: `identity`, `ownership`, `probe-log`, `acceptance`, `budget`, and `cadence`.
7. validate frozen contracts and repository preconditions outside the persisted verdict fields.
8. return `riskRequest` before remote creation, push, publication, credential use, cleanup, or restart move.
9. never redispatch an accepted task or integrated wave.

### acceptance

- the returned wave record preserves `task_ids`, dispatch time, merge commit, integration result, review result, and conflict evidence when each field exists.

- one invocation crosses one repository, wave, or finish boundary.
- the base ref advances only after all verdicts pass and the integration check succeeds.
- missing or contradictory evidence fails.
- failed task escalation remains one tier higher once; repeated raised-tier failure stops.
- finish alone owns the merged-product smoke.

### non-goals

- no taskgraph redesign.
- no shared contract change.
- no background approval or external mutation.

## work package `ofe-05-native-tests`

### ownership

- `omnipotence/factory-process.test.ts`
- `omnipotence/factory-guard.test.ts`

### dependencies

- `ofe-01-native-blueprint`
- `ofe-02-new-project-entry`
- `ofe-03-phase-skills`
- `ofe-04-factory-waves`

### change

add the smallest behavioral tests for:

- process order and replay
- unique answer-bearing and risk retry keys
- duplicate identical result posts and conflicting result posts
- bootstrap admission
- required product gates
- exact gate enum mapping
- `forever` rejection
- two-round discovery input
- owning-session risk routing and denial
- exact verdict field names
- verbatim gate-4 dispatch preview fields and frozen-contract coverage
- state, artifact, path, and source-drift blocking
- restart denial and collision safety
- revision and invalidation boundaries
- wave resume without accepted re-execution
- uncertain effect recovery
- completion evidence

### acceptance

- each test protects one observable contract or named failure mode.
- no source-text-only assertion substitutes for behavior.
- temporary roots cannot escape their project directory.

## work package `ofe-06-guide-sync`

### ownership

- `/home/niko/.omp/agent/skills/FACTORY_USER_GUIDE.md`
- `docs/omnipotence-user-guide.md`

### dependencies

- implementation work packages `ofe-01` through `ofe-04`

### change

update both guides with:

- canonical start command and supported modes
- clean removal of direct and standalone factory execution
- one-checkpoint machine actions
- discovery input handshake
- owning-session risk routing
- product-gate versus point-of-risk authority
- exact verdict field names
- two-ledger resume and uncertain-effect recovery
- source fingerprint and blueprint version behavior
- restart safety

### acceptance

- human and agent guides describe the implemented contracts, not planned behavior.
- no guide claims `plan` previews more than the first effect.
- no guide claims a product breakpoint authorizes a tool call.

## work package `ofe-07-integration-proof`

### ownership

- no files by default
- integration owner only; return defects to the owning work package

### dependencies

- `ofe-05-native-tests`
- `ofe-06-guide-sync`

### checks

1. run the existing omnipotence test suite once.
2. install and inspect the local blueprint.
3. validate `factory.new-project`.
4. invoke `new-project` and every guarded phase skill directly in a disposable empty root; verify no `.factory` path appears.
5. verify `forever` rejects before mutation.
6. start a supervised disposable factory run.
7. exercise one bounded discovery input round and one required product gate.
8. stop and resume; observe only the next valid checkpoint.
9. exercise a denied `riskRequest`; observe no external mutation.
10. simulate artifact drift and source drift; observe fail-closed blocking.
11. verify accepted tasks and integrated waves do not rerun.
12. run finish proof through the real merged entry point once.

### completion gate

all acceptance ids below pass with observed evidence. the owning omp session shows one active root run, stable effect order, required breakpoints, and the correct resumed checkpoint.

## acceptance matrix

| id | required behavior | implementation owner | proof owner | proof |
| --- | --- | --- | --- | --- |
| `acc-01` | no effect appears before its predecessor resolves | `ofe-01` | `ofe-05` | process replay test |
| `acc-02` | direct workflow and phase entry create no factory file | `ofe-02`, `ofe-03`, `ofe-04` | `ofe-07` | disposable-root smoke |
| `acc-03` | only `bootstrap/state` creates initial factory state | `ofe-01`, `ofe-02` | `ofe-05` | bootstrap tests |
| `acc-04` | entry kinds route to the documented boundary | `ofe-01`, `ofe-02` | `ofe-05` | transition tests |
| `acc-05` | restart and resume reject missing state | `ofe-01`, `ofe-02` | `ofe-05` | admission tests |
| `acc-06` | `forever` rejects before mutation | `ofe-01` | `ofe-05` | run-start hook test |
| `acc-07` | all product gates stop in `babysit` and `yolo` | `ofe-01`, `ofe-02` | `ofe-05` | mode tests |
| `acc-08` | invalid gate input writes no state | `ofe-01`, `ofe-02` | `ofe-05` | breakpoint attempt test |
| `acc-09` | gate labels map to exact state enums | `ofe-02` | `ofe-05` | gate record test |
| `acc-10` | every answer-bearing retry uses a new key | `ofe-01` | `ofe-05` | input-hash replay test |
| `acc-11` | machine discovery uses no delegated ask and at most two rounds | `ofe-03` | `ofe-05` | discovery behavior test |
| `acc-12` | denied or colliding restart leaves state byte-identical | `ofe-01`, `ofe-02` | `ofe-05` | restart safety test |
| `acc-13` | changed approved artifact blocks and invalidates downstream work | `ofe-01`, `ofe-02` | `ofe-05` | hash-drift test |
| `acc-14` | changed factory source fingerprint blocks dispatch | `ofe-01` | `ofe-05` | source-drift test |
| `acc-15` | identical posts are idempotent and conflicting posts fail | `ofe-01` | `ofe-05` | store and process regression test |
| `acc-16` | unknown external outcome is never retried automatically | `ofe-01` | `ofe-05` | uncertain-effect test |
| `acc-17` | accepted task and integrated wave never rerun | `ofe-04` | `ofe-05` | resume test |
| `acc-18` | persisted verdict fields match the strict schema exactly | `ofe-04` | `ofe-05` | schema validation test |
| `acc-19` | online recon requires exact approval; decline is offline | `ofe-03` | `ofe-05` | recon mode test |
| `acc-20` | risk actions run only in the owning session after exact native approval | `ofe-01`, `ofe-02`, `ofe-03`, `ofe-04` | `ofe-07` | denied-risk smoke |
| `acc-21` | finish requires release, smoke, journey, failure path, and traceability evidence | `ofe-04` | `ofe-07` | merged-product smoke |
| `acc-22` | installed blueprint hashes every declared file and pins active runs | `ofe-01` | `ofe-07` | blueprint inspect test |
| `acc-23` | gate 4 preserves every required dispatch-preview field and proves every frozen contract appears in wave 0 | `ofe-01`, `ofe-02`, `ofe-03` | `ofe-05` | strict preview and gate-presentation test |
| `acc-24` | both operator guides match the implemented entry, mode, gate, risk, recovery, and verdict contracts | `ofe-06` | `ofe-07` | source-linked guide review |
| `acc-25` | the integrated suite and real smoke prove every assigned acceptance id | `ofe-07` | `ofe-07` | final integration evidence |

### exact acceptance sets

| task id | acceptance ids required exactly once for `status: complete` |
| --- | --- |
| `ofe-01-native-blueprint` | `acc-01`, `acc-03`, `acc-04`, `acc-05`, `acc-06`, `acc-07`, `acc-08`, `acc-10`, `acc-12`, `acc-13`, `acc-14`, `acc-15`, `acc-16`, `acc-20`, `acc-22`, `acc-23` |
| `ofe-02-new-project-entry` | `acc-02`, `acc-03`, `acc-04`, `acc-05`, `acc-07`, `acc-08`, `acc-09`, `acc-12`, `acc-13`, `acc-20`, `acc-23` |
| `ofe-03-phase-skills` | `acc-02`, `acc-11`, `acc-19`, `acc-20`, `acc-23` |
| `ofe-04-factory-waves` | `acc-02`, `acc-17`, `acc-18`, `acc-20`, `acc-21` |
| `ofe-05-native-tests` | `acc-01`, `acc-03`, `acc-04`, `acc-05`, `acc-06`, `acc-07`, `acc-08`, `acc-09`, `acc-10`, `acc-11`, `acc-12`, `acc-13`, `acc-14`, `acc-15`, `acc-16`, `acc-17`, `acc-18`, `acc-19`, `acc-23` |
| `ofe-06-guide-sync` | `acc-24` |
| `ofe-07-integration-proof` | `acc-02`, `acc-20`, `acc-21`, `acc-22`, `acc-24`, `acc-25` |

complete handoff validation rejects a missing, duplicate, or extraneous acceptance id. every
`acceptance_evidence.check` must exactly equal one item in `commands_run`; the parent verifies that the named command or
scenario produced the stated evidence. blocked or failed handoffs may return a subset, but every returned id must belong
to that task's set.


## engineering batch handoff

pass this exact draft-2020-12 schema as the task call's `outputSchema` with `schemaMode: strict`:

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$defs": {
    "external_hash": {
      "type": "object",
      "required": ["target_path", "staged_path", "baseline_sha256", "sha256"],
      "additionalProperties": false,
      "properties": {
        "target_path": { "type": "string", "minLength": 1 },
        "staged_path": { "type": "string", "minLength": 1 },
        "baseline_sha256": {
          "anyOf": [
            { "type": "null" },
            { "type": "string", "pattern": "^[a-f0-9]{64}$" }
          ]
        },
        "sha256": { "type": "string", "pattern": "^[a-f0-9]{64}$" }
      }
    },
    "acceptance_evidence": {
      "type": "object",
      "required": ["acceptance_id", "result", "check", "evidence"],
      "additionalProperties": false,
      "properties": {
        "acceptance_id": { "type": "string", "pattern": "^acc-(0[1-9]|1[0-9]|2[0-5])$" },
        "result": { "type": "string", "enum": ["pass", "fail"] },
        "check": { "type": "string", "minLength": 1 },
        "evidence": { "type": "string", "minLength": 1 }
      }
    },
    "pass_evidence": {
      "type": "object",
      "required": ["acceptance_id", "result", "check", "evidence"],
      "additionalProperties": false,
      "properties": {
        "acceptance_id": { "type": "string", "pattern": "^acc-(0[1-9]|1[0-9]|2[0-5])$" },
        "result": { "const": "pass" },
        "check": { "type": "string", "minLength": 1 },
        "evidence": { "type": "string", "minLength": 1 }
      }
    },
    "blocker": {
      "type": "object",
      "required": ["type", "reason", "recommended"],
      "additionalProperties": false,
      "properties": {
        "type": { "type": "string", "minLength": 1 },
        "reason": { "type": "string", "minLength": 1 },
        "recommended": { "type": "string", "minLength": 1 }
      }
    },
    "common": {
      "type": "object",
      "required": [
        "task_id",
        "changed_files",
        "external_file_hashes",
        "commands_run",
        "acceptance_evidence",
        "contract_changes"
      ],
      "properties": {
        "task_id": {
          "type": "string",
          "pattern": "^ofe-0[1-7]-[a-z0-9]+(-[a-z0-9]+)*$"
        },
        "changed_files": {
          "type": "array",
          "uniqueItems": true,
          "items": { "type": "string", "minLength": 1 }
        },
        "external_file_hashes": {
          "type": "array",
          "uniqueItems": true,
          "items": { "$ref": "#/$defs/external_hash" }
        },
        "commands_run": {
          "type": "array",
          "uniqueItems": true,
          "items": { "type": "string", "minLength": 1 }
        },
        "acceptance_evidence": {
          "type": "array",
          "items": { "$ref": "#/$defs/acceptance_evidence" }
        },
        "contract_changes": {
          "type": "array",
          "maxItems": 0
        }
      }
    }
  },
  "oneOf": [
    {
      "allOf": [
        { "$ref": "#/$defs/common" },
        {
          "type": "object",
          "required": ["status", "blockers"],
          "properties": {
            "status": { "const": "complete" },
            "acceptance_evidence": {
              "type": "array",
              "minItems": 1,
              "items": { "$ref": "#/$defs/pass_evidence" }
            },
            "commands_run": {
              "type": "array",
              "minItems": 1
            },
            "blockers": { "type": "array", "maxItems": 0 }
          }
        }
      ],
      "unevaluatedProperties": false
    },
    {
      "allOf": [
        { "$ref": "#/$defs/common" },
        {
          "type": "object",
          "required": ["status", "blockers"],
          "properties": {
            "status": { "type": "string", "enum": ["blocked", "failed"] },
            "blockers": {
              "type": "array",
              "minItems": 1,
              "items": { "$ref": "#/$defs/blocker" }
            }
          }
        }
      ],
      "unevaluatedProperties": false
    }
  ]
}
```

this handoff is parent-session implementation evidence. it is not the product factory `$defs.agent_result` schema and never enters `.factory/results/`.

rules:

- `contract_changes` must stay empty. a requested change is a blocker, not an agent decision.
- no changed file may fall outside the work package ownership list.
- agents do not run project-wide tests, formatters, or linters in batch 1.
- agents do not ask the user; they return a typed blocker with one recommended resolution.
- agents do not push, publish, create remotes, use credentials, or clean worktrees.
- `external_file_hashes` is empty for repository-only tasks and contains every changed external file for external tasks.
- `contract_changes` remains empty in both variants; a requested change appears in the typed blocker instead.

## dispatch contract

batch 1 shared context must include:

1. the full `mandatory invariants` table
2. the full `frozen native contracts` section
3. the effect-key grammar
4. the authority matrix
5. the engineering batch handoff

batch rules:

- dispatch every ready work package in one parallel batch.
- hold the batch barrier until every result settles.
- reject overlapping changed files.
- route contract changes back to the integration owner; do not let agents negotiate.
- integrate only accepted work in dependency order.
- run project-wide checks once in `ofe-07-integration-proof`.
- before dispatch, the parent records every external baseline sha256 and copies baseline bytes before preparing
  candidate paths.
- after the barrier, the parent validates each strict handoff, checks exclusive target ownership, verifies candidate
  containment and sha256, compares the reported baseline with the still-installed target, and compares repository
  changes with `changed_files`.
- a missing, extra, overlapping, escaped, stale-baseline, or hash-mismatched path rejects the handoff and leaves all
  installed targets unchanged.
- after the full batch passes, apply one work package's accepted external candidates as a unit. verify every target hash
  before applying the next package. on any failure, restore that package's complete pre-apply snapshot and verify the
  restored baseline hashes.
- this parent acceptance protocol applies only to implementing this existing-repository change; it does not replace or alter product `factory-gatekeeper`.

## stop and escalate

stop the owning work package when:

- an invariant requires changing a frozen field, enum, or effect-key grammar.
- implementation needs a change to `engine.ts`, `store.ts`, or `contracts.ts`.
- a direct-entry guard cannot verify the active root effect identity.
- native omp approval cannot execute in the owning session.
- a current authoritative schema conflicts with this guide.
- a phase requires interactive background-agent behavior.
- one checkpoint must cross two factory boundaries.
- an external effect has an uncertain result.

return the exact conflict, current source path and lines, affected work packages, and the smallest recommended contract change.

## source trace

| subject | source |
| --- | --- |
| decision and rejected alternatives | `docs/omnipotence-factory-enforcement-plan.html:523-599` |
| reuse audit | `docs/omnipotence-factory-enforcement-plan.html:540-558` |
| authority boundary | `docs/omnipotence-factory-enforcement-plan.html:601-660` |
| state machine | `docs/omnipotence-factory-enforcement-plan.html:662-730` |
| native contracts | `docs/omnipotence-factory-enforcement-plan.html:732-818` |
| implementation phases | `docs/omnipotence-factory-enforcement-plan.html:820-990` |
| failure transitions | `docs/omnipotence-factory-enforcement-plan.html:992-1068` |
| acceptance gates | `docs/omnipotence-factory-enforcement-plan.html:1070-1126` |
| file ownership | `docs/omnipotence-factory-enforcement-plan.html:1128-1213` |
| scope limits | `docs/omnipotence-factory-enforcement-plan.html:1216-1234` |
| omnipotence runtime authority | `docs/omnipotence-user-guide.md:45-99,101-139,201-223,333-375` |
| factory workflow authority | `/home/niko/.omp/agent/skills/FACTORY_USER_GUIDE.md:26-67,103-178,180-334` |
| product gates and risk separation | `/home/niko/.omp/agent/skills/new-project/reference/gates.md:1-35` |
| factory state schema | `/home/niko/.omp/agent/skills/new-project/reference/state.schema.json:1-142` |
| wave execution | `/home/niko/.omp/agent/skills/factory-waves/SKILL.md:9-260` |
| task verdict schema | `/home/niko/.omp/agent/skills/factory-waves/reference/result.schema.json` |
