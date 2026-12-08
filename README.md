# nikos agent stack

an official omp plugin that adds deterministic delivery gates, a native durable orchestration engine, a policy gate for native questionnaires, a passive terra advisor, and a read-only orca viewer for native task children to an omp installation.

the plugin ships seven parts:

| part              | kind                  | what it adds                                                                                       |
| ----------------- | --------------------- | -------------------------------------------------------------------------------------------------- |
| gate checker      | omp extension         | deterministic post-turn delivery checks, commands, and a command-line audit surface                |
| orchestrate prompt | omp extension         | provides an editable prompt for standalone prose orchestration                                    |
| omnipotence       | omp extension and cli | starts one versioned process and advances it through hidden turns with sqlite recovery             |
| ask questionnaire | omp extension         | keeps an explicitly declared questionnaire open until the native `ask` tool returns successfully   |
| terra advisor     | native omp advisor    | a read-only passive watchdog that sends source-backed notes through omp's advisor system           |
| reasoning locks   | omp extension         | keeps each listed subagent profile inside its allowed reasoning levels by dropping an out-of-range `effort` from `task` calls |
| n-code-mode       | omp extension, claude code plugin, and cli | injects the Lazy Ladder and @cc contract rules into OMP; local contracts with optional deletes: and required ceiling until:, one Claude Code review skill, and the ncm checker |

## requirements

- an omp installation with plugin support and the `omp plugin` command.
- bun `>=1.3.14`. the extensions run as typescript through bun, and the command-line tools use the bun shebang.
- git, for full gate coverage. without a repository the gate checker stays active in a reduced mode (see [behavior boundaries](#behavior-boundaries)).
- no omp source checkout. the plugin uses documented plugin extension points and native advisor configuration only.
- no babysitter runtime. omnipotence uses omp, bun's built-in sqlite api, and node-compatible standard modules.

## install

published install, release 3.0.0:

```sh
omp plugin install nikos-agent-stack@3.0.0
```

this registers omp extensions only. if you need the gate cli or `omnipotence` shell commands, also install the published package globally. release 3.0.0 names the gate cli `nikos-gates`; the `gate-checker` name in this checkout comes only from `bun link` until the next release:

```sh
bun add --global nikos-agent-stack@3.0.0
export PATH="$(bun pm bin -g):$PATH"
```

after installation, start an omp session. `𓂀` appears in the status line while the omnipotence extension is running.

in that session, run the installed plugin setup command:

```text
/advisor-install
```

The command also accepts one optional nonblank model selector:

```text
/advisor-install [model]
```

restart the session, then use the native advisor commands:

```text
/advisor on
/advisor status
```

local development install, from a clone of this repository:

```sh
bun install
omp plugin link .
bun link
PATH="$(bun pm bin -g):$PATH" omnipotence --help
```

`omp plugin link .` registers omp extensions only. `bun link` registers shell commands from this checkout. the verification command prepends bun's global bin directory to `path` for this invocation, so it works even when that directory was not already on `path`.

then start an omp session and run `/advisor-install`.

the setup command merges terra into the user watchdog configuration. no manual file copying and no changes to omp itself are needed. `nikos-advisor install [model]` provides the same setup for direct package use outside omp:

```sh
nikos-advisor install
nikos-advisor install [model]
```

## start the advisor

after `/advisor-install`, restart omp:

```text
/advisor on
/advisor status
```

`/advisor-install` updates the watchdog configuration. with no model argument, the terra entry omits `model`, including on reinstall, so the native omp host resolves its `advisor` model role (set with `/model`). Supplying one nonblank model selector pins it as terra's `model`, which takes precedence over the `advisor` role. The host resolves arbitrary configured model selectors; the package does not pin one.

Model choice does not change terra's persona: the advisor remains the native, enabled `terra` advisor with its shipped read-only instructions and `read`, `grep`, and `glob` tool list. `/advisor on` enables native passive monitoring and `/advisor status` reports native advisor state. omp owns advisor routing, concern and blocker interruption, and the advisor ui.

## update

the existing omp command updates the omp extensions to 3.0.0:

```sh
omp plugin install nikos-agent-stack@3.0.0
```

if you installed the gate cli or `omnipotence` globally with bun, update those global cli shims separately:

```sh
bun add --global nikos-agent-stack@3.0.0
```

then run `/advisor-install` in an omp session and restart the session.

## remove

```sh
omp plugin uninstall nikos-agent-stack
```

uninstall removes the plugin, but it does not remove the user `WATCHDOG.yml` or `WATCHDOG.yaml` file or its terra entry. `/advisor-install` updates that entry; `/advisor on` and `/advisor status` only control or report the native advisor. manually remove the terra entry from the user watchdog configuration while preserving its top-level instructions and other advisors. persisted gate state stays at `~/.omp/gate-checker/`. omnipotence state stays at `~/.omp/nikos-agent-stack/omnipotence.sqlite`, with local blueprints beside it. delete these paths only after every run is terminal and a required backup exists.

## omnipotence

omnipotence is a native durable workflow engine for omp. it runs one schema-validated, versioned process as a replayable sequence of committed effects instead of forwarding prompts to a separate orchestrator.

features:

- **deterministic process runtime** — stable process ids, semantic versions, input and output schemas, finite turn budgets for finite modes, replay-compatible retained budgets for forever runs, source-drift detection, and replay from committed state.
- **effect primitives** — tasks, bounded parallel groups, pinned subprocesses, durable sleep, user breakpoints, registered hooks, and intentional halt.
- **native execution modes** — `babysit`, `plan`, `yolo`, and `forever` use one engine with mode-specific execution and breakpoint policy.
- **durable recovery** — sqlite events and projections, idempotent result posts, input hashes, lease epochs, fencing, explicit uncertain-effect resolution, doctor, backup, and repair.
- **tree and session safety** — session-bound result ownership, atomic start reservation, root-tree operation leases, complete-tree re-fencing, child-first halt, and lease-consistent result snapshots.
- **hooks and profiles** — ordered lifecycle hooks with timeouts and retryable resolved-effect delivery, plus versioned user and project profiles merged through json merge patch.
- **local blueprints** — hash-verified local packages, side-by-side semantic versions, minimum engine checks, pinned active runs, including forever runs, update, rollback, and guarded removal.
- **operator surfaces** — omp commands and a standalone cli with human or json output, dry-run support for mutations, process planning, run and effect inspection, session controls, and recovery commands.

install a local blueprint, then start one process:

```sh
omnipotence --dry-run blueprint install ./delivery-pack
omnipotence blueprint install ./delivery-pack
```

```text
/omnipotence delivery.review {\"request\":\"review this change\"}
/omnipotence-status
```

gate-checker remains the first `session_stop` handler. after a gate accepts the turn, omnipotence schedules the next committed effect through omp's hidden next-turn api. a blocked active run reports its current block reason at session stop until the condition is resolved; sessions without an active run receive no omnipotence block.

`/omnipotence-forever` starts one unbounded native orchestration run. its policy auto-approves optional process breakpoints but still waits at required breakpoints for `/omnipotence-resume`; normal omp tool approval and point-of-risk confirmation remain. the run does not enforce or extend its retained `maxturns` value; finite modes enforce their configured budgets. `/omnipotence-stop` ends it explicitly. host shutdown pauses durable work and recovery resumes it for the owning session; this is not a daemon and does not automatically restart a process after it returns. recovery schedules requested external work only when both dispatch timestamps are null. acknowledged or unknown outcomes are never resent, remain uncertain, and fail closed until resolved. the standalone cli is one-shot and cannot provide autonomous hidden-turn scheduling. active forever runs pin their blueprint version, and durable replay state grows with each committed cycle.

see the [omnipotence user guide](docs/omnipotence-user-guide.md) for process and blueprint authoring, modes, hooks, profiles, commands, state, recovery, and safety.

## orchestrate prompt

the orchestrate prompt extension provides an editable prompt for standalone prose orchestration. see the [orchestrate prompt user guide](docs/orchestrate-prompt-user-guide.md) for installation, customization, activation, and prompt behavior.

## gates

the gate checker turns delivery claims into machine-checkable post-conditions. it captures a baseline at agent start, diffs it at session stop, and reports or blocks on findings.

rule families:

- `completion`: forbidden stub or placeholder markers in added lines.
- `citation`: modification and test-result claims that the diff denies.
- `snapshot`: snapshot-tag references without grounding.
- `manifest`: a subagent that returns no `<changed-files>` manifest.
- `subagentClaim`: subagent claims checked against the diff.
- `verify`: the configured verification command must pass.
- `commit`: the working tree must be committed.

gate command forms:

```text
/gates [status]
/gates enable lo|med|hi
/gates disable
/gates verify [<command>|off]
/gates lease [status|on|off]
```

`/gates` shows the active level and the families that block only after replay. `/gates lease` reports or changes only the current session's cooperative worktree operation lease. it needs no restart. `on` enables and `off` disables the lease live for the current session; neither changes startup behavior. `off` refuses while the session tracks an active operation and releases only this instance's idle lease.


| level    | behavior                                                                                                                         |
| -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `lo`     | delivery findings warn. for exploration and non-git work. |
| `med`    | default. completion, citation, subagent-claim, verification, runtime-integrity, and repeated home-path failures block. the commit gate stays off. |
| `hi`     | med policy plus blocking snapshot, manifest, and commit checks. complexity findings remain warnings. |
| `off`    | delivery checks and gate outcome telemetry stop. request journal bookkeeping and the no-git diagnostic can still close and describe the active request. set with `/gates disable`. |

slash level changes take effect in the running session and persist to `~/.omp/gate-checker/config.json`. direct config edits are loaded only when omp starts: restart omp after an external edit, or set the relevant `OMP_*` environment before the session. precedence is the config file, then `OMP_GATES_LEVEL`, then the default `med`. saved legacy level names silently fall back to `med`; run `/gates enable <level>` once to save a current level. `OMP_COMPLEXITY_CMD` supplies the complexity command when the config file has none. `OMP_GATE_CONFIG`, `OMP_GATE_LEDGER`, `OMP_GATE_FRUSTRATIONS`, and `OMP_GATE_REPLAY` relocate persisted paths. the mutation lease is enabled at startup by default; set `OMP_GATE_MUTATION_LEASE` before startup to `0`, `false`, or `off` to disable it. `OMP_GATE_MUTATION_LEASE_WAIT_MS` sets its acquisition wait. unset and all other lease-enable values enable it. other delivery gates remain independent.

the verify command is stored per repository: run `/gates verify <command>` once in each repository to set it, `/gates verify` to show it, and `/gates verify off` to clear it. `verifyCmd` and `OMP_VERIFY_CMD` are no longer read. at `med` and `hi`, a rule family blocks only after `gate-checker replay` has recorded current evidence for its rules; until then it warns.

a repository can add its own forbidden markers in `.omp/gates-markers.txt`, one marker per line, `#` for comments.

### frustration scratchpad

enabled sessions append records to `~/.omp/gate-checker/frustrations.jsonl`, or the path in `OMP_GATE_FRUSTRATIONS`. call the native `record_frustration` tool with `agent_id`, `primary_goal`, `complaint`, `type`, `severity`, and `evidence`.

the server derives `session_file` and `session_id` from the calling session and assigns `request_id` as server-local diagnostic metadata. caller input cannot override these fields or the server-controlled `source`: tool records use `agent`, records written by earlier versions may use `auto`, and records without the field appear as `legacy` in stats.

fixed types are `tooling`, `environment`, `requirements`, `workflow`, `test`, `dependency`, `performance`, `other`, and `none`; fixed severities are `low`, `medium`, `high`, and `blocker`. a project can extend both lists in `.omp/gates-frustrations.json`. real friction needs nonempty `gate`, `snapshot`, or `command` evidence. a friction-free session uses `type: "none"`, `complaint: "none"`, `severity: "low"`, and may send an empty evidence array; the extension discards caller evidence and injects one trusted `clean_turn` gate entry.

friction capture is optional: no gate checks whether a session filed a record. if an agent files `none` after a failed tool result or a continuation forced by another blocking rule, the extension writes the non-blocking `clean_under_errors` telemetry event.

the `gate-checker` command is built from the same scope, risk, rule, ledger, scratchpad, lease, and replay modules as the extension:

```sh
bun run gate-checker/bin.ts audit --kind uncommitted --cwd . --json
bun run gate-checker/bin.ts cutover --base HEAD~1 --cwd .
bun run gate-checker/bin.ts stats --json
bun run gate-checker/bin.ts lease status [--cwd path] [--json]
bun run gate-checker/bin.ts lease release [--cwd path] --stale-only
```

`stats` reports frustration counts by type and source (`agent`, `auto`, or `legacy`) and the number of `clean_under_errors` events, in both text and json output. the [gates plugin user guide](https://github.com/nikos-repos/nikos-agent-stack/blob/main/docs/gates-plugin-user-guide.md) documents authorized force release.

audit scopes:

- `request`: changes since a captured request baseline.
- `uncommitted`: staged, unstaged, and untracked changes.
- `base`: changes from a supplied merge base through the current commit.
- `commit`: changes introduced by one commit.

the [gates plugin user guide](https://github.com/nikos-repos/nikos-agent-stack/blob/main/docs/gates-plugin-user-guide.md) covers configuration, rule reference, git and no-git behavior, commit routing, and troubleshooting.

## questionnaire

the questionnaire extension is a policy around the native omp `ask` tool. omp already supplies the questionnaire ui and transport; the extension only gates the agent loop around it.

it does four things:

1. exposes `questionnaire_open` so a skill or workflow can declare one pending questionnaire with an owner and reason.
2. injects that reason as hidden guidance before each model turn while the questionnaire is pending.
3. allows repository inspection and the native `ask` tool, but blocks tools outside its fixed allowlist.
4. clears the pending request only after a successful, non-error `ask` result, and asks for one continuation turn at session stop while the questionnaire is unanswered.

the [ask questionnaire user guide](https://github.com/nikos-repos/nikos-agent-stack/blob/main/docs/ask-questionnaire-user-guide.md) covers declaration, the native ask experience, policy transitions, settings, and limits.

## reasoning locks

the reasoning locks extension gives each listed subagent profile a set of allowed reasoning levels. omp has only per-model level lists and one global ceiling (`task.maxEffort`), and a per-model list would also bind the main session.

- it watches `task` tool calls through the `tool_call` hook, item by item for a non-empty `tasks[]` batch, else the flat single-spawn call. agent names are trimmed and a blank `agent` counts as `task`, as omp resolves them.
- an item whose `effort` would put a listed agent outside its set loses that `effort` before anything spawns, so the agent runs at the `:level` pinned for it in `task.agentModelOverrides`. other items, unlisted agents and the main session are untouched.
- the transcript shows the revised call, and once the call succeeds the model gets one note naming each dropped `effort` and the efforts that agent allows.
- it never blocks a call: omp 19.2.1 saves a blocked `task` call as `details: {}`, and its Task card then crashes the session on the next redraw or resume ([can1357/oh-my-pi#20544](https://github.com/can1357/oh-my-pi/issues/20544)).
- the allowed sets live in `ALLOWED` in [`reasoning-locks/index.ts`](reasoning-locks/index.ts); keep each agent's pinned level inside its set. omp maps `lo`, `med` and `hi` to a model's lowest, middle and highest level, which is `low`, `high` and `max` for a five-level model, so `medium` and `xhigh` are reachable only as a pinned default.

## terra advisor

terra is a native passive advisor configured by [`advisor/WATCHDOG.yml`](advisor/WATCHDOG.yml). after `/advisor on`, omp monitors the session and routes terra notes through its native advisor flow.

- terra uses `read`, `grep`, and `glob` only. it cannot edit, write, or run commands.
- terra advises only when inspected source establishes a current decision, an explicit criterion, and a concrete path by which the candidate violates that criterion or remains materially unverified. otherwise it stays silent.
- terra never claims approval, gate, or handoff authority.
- omp owns native advisor routing, concern and blocker interruption, and the advisor ui.
- omp machine-enforces only `note` and `severity`. terra's instructions require `path`, `line`, `claim`, and a read-snapshot digest inside each note; those evidence fields are prompt-enforced, not schema-enforced.

the [advisor role user guide](https://github.com/nikos-repos/nikos-agent-stack/blob/main/docs/advisor-role-user-guide.md) covers setup, passive behavior, evidence notes, and limitations.

## n-code-mode

n-code-mode is an OMP extension, a Claude Code plugin, and a command-line checker built on one rule: write less code, and say more about the little you wrote. a contract states what the code can't show at a glance: what callers may rely on, what the code assumes but doesn't check, a boundary, or a shortcut with an exit. never restate the implementation.

- the OMP extension runs `before_agent_start` and appends the whole [`n-code-mode/doctrine.md`](n-code-mode/doctrine.md), Lazy Ladder and Contracts, to OMP's native `systemPrompt: string[]`. it also registers the `ncm` tool and appends findings plus governing contracts to successful edit/write results.
- Claude Code wires the same `doctrine.md` manually through `~/.claude/CLAUDE.md`; its plugin registers one Stop hook that checks contract findings in changed files and keeps Claude working when it finds any.
- `ncm check` validates every `@cc` block in a repository: grammar, a `product`, `security`, `architecture`, or `ceiling` label, a required ceiling `until:` ending, and unique ids. `ncm list <path>...` shows governing contracts; `ncm ledger` lists the ceilings.
- `/n-code-mode:review` is a separate Claude Code skill: one pass over a diff or a path for deletions, violations, contracts to kill, and the ledger. it uses `ncm list` for directory and file contracts, reads callee contracts separately, and routes changed or removed contracts with `changed:` to their owners.

Install the package with `omp plugin install nikos-agent-stack@3.0.0`, then start a new OMP session. the extension activates automatically; there is no separate OMP command. verify the doctrine is present in that new session before changing or disabling another prompt injector. if Ponytail is still active, both injectors may contribute guidance, so treat the overlap as intentional dual injection until the new session is verified.

the [n-code-mode user guide](https://github.com/nikos-repos/nikos-agent-stack/blob/main/docs/n-code-mode-user-guide.md) covers OMP activation, Claude wiring, the grammar, the checker, and the review pass.

## behavior boundaries

gates:

- enforcement runs at `session_stop`; inline marker feedback runs at `tool_result`. at level `off` the `tool_call` handler does nothing at all.
- a no-tool request skips final checks only when it also has no final assistant text and no journal recovery.
- a request that asked the user is released when it changed no file and has no journal recovery.
- a continuation chain is capped by the runtime, and a no-progress chain aborts. neither is on the engagement dial.
- files already dirty at agent start are subtracted from the request diff by design.
- without git, the gate checker falls back to first-touch content hashing. the changed-file and added-line sets stay complete, but the commit gate cannot apply.
- a broken ledger or journal never breaks the session.

questionnaire:

- it does not mutate the core tool queue, does not force a tool selection, and does not replace or patch the `ask` ui.
- only a successful `questionnaire_open` tool call arms the policy. the extension does not inspect request text or infer that a questionnaire is needed.
- while pending, `read`, `grep`, `glob`, `lsp`, `ast_grep`, `inspect_image`, `ask`, and `questionnaire_open` remain available. every other tool is blocked, and a failed `ask` keeps the request pending.
- pending state resets on session start, switch, and branch.

terra advisor:

- a no-argument install, including a reinstall, leaves terra's `model` unset so the native omp host supplies its `advisor` model role; one explicit nonblank model selector pins terra's `model`, which takes precedence over that role. The host may resolve any configured model selector.
- model selection does not alter terra's identity, shipped instructions, or `read`, `grep`, and `glob` tool list.
- `/advisor-install` preserves top-level instructions and non-terra advisors, replaces or adds terra by normalized name, validates the native watchdog schema, and writes atomically in `PI_CODING_AGENT_DIR` when set, otherwise `~/.omp/agent`, to `WATCHDOG.yml` or an existing `WATCHDOG.yaml` when no `.yml` file exists. `nikos-advisor install [model]` provides the same setup for direct package use.
- terra is read-only. omp routes its passive notes, handles concern and blocker interruption, and renders the advisor ui.
- evidence fields in a terra note are required by its instructions, not by omp's `note` and `severity` schema.
- plugin uninstall leaves the user watchdog entry until the user removes it manually.

## repository map

| path                                                                                                                                      | purpose                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [`package.json`](package.json)                                                                                                            | plugin manifest: extension entry points, exports, binary, and packaged files          |
| [`gate-checker/index.ts`](gate-checker/index.ts) | gate extension entry: builds the gate modules and registers them with omp |
| [`gate-checker/extension.ts`](gate-checker/extension.ts) | request lifecycle, evidence capture, enforcement, and the session-stop decision |
| [`gate-checker/host.ts`](gate-checker/host.ts) | omp event handlers, the `/gates` command, and the `record_frustration` tool |
| [`gate-checker/contract.ts`](gate-checker/contract.ts) | shared gate types and one interface per gate module |
| [`gate-checker/git.ts`](gate-checker/git.ts) | the one git runner and the repository identity |
| [`gate-checker/config.ts`](gate-checker/config.ts) | persisted configuration: level, per-repository verify commands, and complexity command |
| [`gate-checker/policy.ts`](gate-checker/policy.ts) | level policies, rule families, settlement grading, and status text |
| [`gate-checker/scope.ts`](gate-checker/scope.ts) | canonical repository scopes, request binding, and baseline capture |
| [`gate-checker/risks.ts`](gate-checker/risks.ts) | change-risk classification for audited scopes |
| [`gate-checker/evidence.ts`](gate-checker/evidence.ts) | per-request tool evidence: questions, writes, snapshot tags, tool errors, and verify results |
| [`gate-checker/provenance.ts`](gate-checker/provenance.ts) | subagent manifest and claim extraction, and the subagent instructions |
| [`gate-checker/rules/`](gate-checker/rules/) | delivery rules: completion, citation, snapshot, subagent, and raw-commit checks, plus the replay catalog |
| [`gate-checker/commands.ts`](gate-checker/commands.ts) | verify, complexity, and commit-state commands, run without a shell |
| [`gate-checker/journal.ts`](gate-checker/journal.ts) | request journal and recovery state |
| [`gate-checker/lease.ts`](gate-checker/lease.ts) | cooperative worktree operation lease |
| [`gate-checker/mutation-lease.ts`](gate-checker/mutation-lease.ts) | which tool calls take the lease, how long they hold it, and `/gates lease` |
| [`gate-checker/ledger.ts`](gate-checker/ledger.ts) | append-only record of every gate fire and outcome |
| [`gate-checker/frustrations.ts`](gate-checker/frustrations.ts) | validated scratchpad records and taxonomy |
| [`gate-checker/replay.ts`](gate-checker/replay.ts) | rule replay against recorded transcript cases, and replay records |
| [`gate-checker/cli.ts`](gate-checker/cli.ts) | cutover, audit, telemetry, lease recovery, and replay commands |
| [`gate-checker/bin.ts`](gate-checker/bin.ts) | `gate-checker` executable |
| [`stop-slot.ts`](stop-slot.ts) | shared per-session stop slots and their decision order |
| [`omnipotence/index.ts`](omnipotence/index.ts) | omnipotence extension entry: builds the modules and registers them with omp |
| [`omnipotence/extension.ts`](omnipotence/extension.ts) | native omp commands, the `omnipotence_result` tool, and session lifecycle |
| [`omnipotence/host.ts`](omnipotence/host.ts) | operation queue, blueprint loading, hidden-turn dispatch, sleep timers, session stop, and recovery |
| [`omnipotence/contract.ts`](omnipotence/contract.ts) | shared types, authoring types, and one interface per module |
| [`omnipotence/schema.ts`](omnipotence/schema.ts) | json schema validation, json normalization, and the authoring functions |
| [`omnipotence/errors.ts`](omnipotence/errors.ts) | typed error codes and the cli error code each one reports under |
| [`omnipotence/store/`](omnipotence/store/) | sqlite event record, projections, fencing, profiles, blueprints, doctor, and repair |
| [`omnipotence/engine.ts`](omnipotence/engine.ts) | deterministic process replay, effects, subprocesses, modes, and terminal behavior |
| [`omnipotence/engine-replay.ts`](omnipotence/engine-replay.ts) | process registry, replay identities, plan context, and context lifetime |
| [`omnipotence/hooks.ts`](omnipotence/hooks.ts) | hook registry: selection, order, and timeouts |
| [`omnipotence/blueprints.ts`](omnipotence/blueprints.ts) | blueprint manifests, install, rollback, removal, and verified loading |
| [`omnipotence/profiles.ts`](omnipotence/profiles.ts) | profile validation and the effective profile merge |
| [`omnipotence/modes.ts`](omnipotence/modes.ts) | execution policy of each mode |
| [`omnipotence/status.ts`](omnipotence/status.ts) | status line text |
| [`omnipotence/factory.ts`](omnipotence/factory.ts) | `/factory` flags and target resolution |
| [`omnipotence/cli.ts`](omnipotence/cli.ts) | public `omnipotence` command-line interface |
| [`omnipotence/bin.ts`](omnipotence/bin.ts) | `omnipotence` executable |
| [`omnipotence/api.ts`](omnipotence/api.ts) | public authoring api, exported as `nikos-agent-stack/omnipotence` |
| [`ask-questionnaire/index.ts`](ask-questionnaire/index.ts)                                                                                | questionnaire extension around the native `ask` tool                                  |
| [`reasoning-locks/index.ts`](reasoning-locks/index.ts)                                                                                    | per-profile reasoning levels: drops an out-of-range `effort` from `task` calls          |
| [`advisor/WATCHDOG.yml`](advisor/WATCHDOG.yml)                                                                                            | native terra advisor watchdog configuration and prompt-enforced evidence rules        |
| [`advisor/index.ts`](advisor/index.ts)                                                                                                    | `/advisor-install` slash command                                                      |
| [`advisor/install.ts`](advisor/install.ts) | watchdog validation, merge, backup, and atomic write behind both install commands |
| [`advisor/cli.ts`](advisor/cli.ts) | `nikos-advisor install` command-line installer |
| [`orchestrate-prompt/index.ts`](orchestrate-prompt/index.ts)                                                                                       | standalone prose orchestration prompt extension                                      |
| [`orchestrate-prompt/prompt.md`](orchestrate-prompt/prompt.md)                                                                                     | bundled editable orchestration prompt template                                      |
| [`docs/orchestrate-prompt-user-guide.md`](docs/orchestrate-prompt-user-guide.md)                                                           | installation, customization, activation, and prompt behavior guide                  |
| [`n-code-mode/index.ts`](n-code-mode/index.ts)                                                                                           | OMP doctrine injection, `ncm` tool, and edit/write notice                              |
| [`n-code-mode/ncm.ts`](n-code-mode/ncm.ts)                                                                                               | `ncm check`, `ncm list`, and `ncm ledger`: contract checker, governing contracts, and ceiling ledger |
| [`n-code-mode/hooks/hooks.json`](n-code-mode/hooks/hooks.json)                                                                             | Claude Code Stop hook registration                                                      |
| [`n-code-mode/hooks/stop.ts`](n-code-mode/hooks/stop.ts)                                                                                   | changed-file contract verification before Claude stops                                |
| [`n-code-mode/skills/review/SKILL.md`](n-code-mode/skills/review/SKILL.md)                                                               | separate Claude Code review pass: deletions, contract violations, contracts to kill, and ledger |
| [`n-code-mode/doctrine.md`](n-code-mode/doctrine.md)                                                                                     | Lazy Ladder and Contracts; injected into OMP, wired manually into Claude Code                 |
| [`docs/n-code-mode-user-guide.md`](docs/n-code-mode-user-guide.md)                                                                       | install, wiring, grammar, checker, and review guide                                            |
| [`docs/gates-plugin-user-guide.md`](https://github.com/nikos-repos/nikos-agent-stack/blob/main/docs/gates-plugin-user-guide.md)           | complete gate user and operator guide                                                 |
| [`docs/ask-questionnaire-user-guide.md`](https://github.com/nikos-repos/nikos-agent-stack/blob/main/docs/ask-questionnaire-user-guide.md) | questionnaire declaration, native ask behavior, policy, settings, and limits                            |
| [`docs/advisor-role-user-guide.md`](https://github.com/nikos-repos/nikos-agent-stack/blob/main/docs/advisor-role-user-guide.md)           | advisor setup, passive behavior, evidence-note rules, and limitations                 |
| [`docs/omnipotence-user-guide.md`](https://github.com/nikos-repos/nikos-agent-stack/blob/main/docs/omnipotence-user-guide.md)             | native process, blueprint, cli, state, recovery, and safety guide                                    |
