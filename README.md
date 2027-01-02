# nikos agent stack

an omp plugin that adds delivery gates, a durable workflow engine, a questionnaire gate, per-agent reasoning locks, self-updating model pins, a slow-command reminder, a passive terra advisor and contract-driven coding rules to an omp installation. it loads nine omp extensions and ships four command-line tools. a clone also has an adapter that runs omp in t3 code.

| feature | ships as | does |
|---|---|---|
| [gate checker](#gate-checker) | omp extension + `gate-checker` cli | checks the agent's work at session stop and blocks or warns on findings |
| [omnipotence](#omnipotence) | omp extension + `omnipotence` cli + authoring api | runs one versioned process through hidden turns, durably, in sqlite |
| [ask questionnaire](#ask-questionnaire) | omp extension | holds a session in question mode until the native `ask` succeeds |
| [orchestrate prompt](#orchestrate-prompt) | omp extension | replaces omp's orchestration notice with an editable template |
| [reasoning locks](#reasoning-locks) | omp extension | keeps each subagent profile inside its allowed reasoning levels |
| [model pins](#model-pins) | omp extension | moves each saved model pin to the newest release of its line |
| [slow commands](#slow-commands) | omp extension | reminds the model to speed up after a command it waited on for over 15 seconds |
| [terra advisor](#terra-advisor) | native omp advisor + `nikos-advisor` cli | sends source-backed notes through omp's advisor system |
| [n-code-mode](#n-code-mode) | omp extension + `ncm` cli + claude code plugin | injects the coding standards, plus the `@cc` contract rules where a repository uses them, and checks contracts |
| [t3 code adapter](#t3-code-adapter) | command in a clone, not in the npm package | runs omp in t3 code with live subagent cards and its own instructions |

## requirements

- omp with plugin support and the `omp plugin` command.
- bun `>=1.3.14`. the extensions run as typescript through bun.
- git, for full gate coverage. without git the gate checker runs in a reduced mode.

## install

```sh
omp plugin install nikos-agent-stack@4.0.0
```

this registers the omp extensions only. for the shell commands (`gate-checker`, `omnipotence`, `ncm`, `nikos-advisor`), also install the package globally.

```sh
bun add --global nikos-agent-stack@4.0.0
export PATH="$(bun pm bin -g):$PATH"
```

local development install, from a clone:

```sh
bun install
omp plugin link .
bun link
```

then start an omp session, run `/advisor-install [model]` and restart. terra stays off until you run `/advisor on` in a session. `𓂀` in the status line means the omnipotence extension is running.

## update

```sh
omp plugin install nikos-agent-stack@4.0.0
bun add --global nikos-agent-stack@4.0.0   # only if you installed the clis
```

then run `/advisor-install` again and restart the session.

### managed omp build

the [reasoning patch](omp/independent-thinking.patch) lets the [reasoning locks](#reasoning-locks) extension opt individual profiles out of the parent's thinking ceiling. the [shared-lsp patch](omp/shared-lsp.patch) makes subagents on worker threads, which omp uses from 9 concurrent subagents, use the main session's language servers instead of starting their own, whatever `lsp.shared` says. the [lsp-overlapping-writes patch](omp/lsp-overlapping-writes.patch) stops `lsp.formatOnWrite` from corrupting a file that another agent writes, or leaving it unformatted when any file is created, while it is being formatted. the [managed-update patch](omp/managed-update.patch) makes `omp update` run this clone's updater and keeps omp's startup notice for new releases. the [footer-checks patch](omp/footer-checks.patch) makes omp's closing rules follow the base prompt's rules on when to run checks, instead of overruling the [system prompt](#omp-system-prompt) below. the [todo-closing-update patch](omp/todo-closing-update.patch) has the agent settle its todo list before its final reply. a task it can't move stays open and is marked with `hold`, and omp's reminder skips held tasks but still chases any other open one. holds end with your next message. installing the plugin alone cannot change the compiled host.

from a permanent clone on linux/wsl with git, bash, tar, npm and bun, follow the local development install above to link the plugin, then build:

```sh
bun run omp:update
```

run `./omp/bin/omp` to try it. building doesn't change your shell. to make it the default in every repository, **only for a standalone stock binary at `~/.local/bin/omp`**, preserve stock first and point the command at this clone:

```sh
bin="$HOME/.local/bin"
mkdir "$bin/.omp-stock" &&
  ln "$bin/omp" "$bin/.omp-stock/omp" &&
  ln -s .omp-stock/omp "$bin/omp-stock" &&
  ln -sfnT "$PWD/omp/bin/omp" "$bin/omp"
```

restart sessions to use the new binary. `omp-stock` still runs the original. switch back with `ln -sfnT .omp-stock/omp "$HOME/.local/bin/omp"` before moving or removing this clone. the [manager marker](omp/manager.json) keeps the managed build from replacing itself with stock, and names the command that `omp update` runs instead.

to update, from any directory:

```sh
omp update
```

omp shows `Update Available` at startup when npm has a newer release; set `startup.checkUpdate` to `false` to turn that off. `update.auto` never installs a managed build in the background. `omp update --check` only reports whether a build is due. without a version, the build targets the latest release on npm. pass one, such as `omp update 19.8.8`, to pin or roll back. `--force`, `--canary` and `--stable` are refused. a managed build from before the managed-update patch needs one `bun run omp:update` from this clone first; that command always works, also when `omp` itself doesn't start.

`omp-stock` stays at its own version; refresh that fallback with `PATH="$HOME/.local/bin/.omp-stock:$PATH" omp update`. unchanged installs report `Already up to date` without rebuilding. the first run after upgrading the updater builds once to record the installed patches. new builds show progress, reuse downloaded git objects under `omp/bin/`, and run a typecheck and focused tests in a disposable checkout before replacing the binary. patches are merged three-way, so an upstream change near a patched line no longer stops an update; one that touches the same lines still does. a conflict or failed build leaves the previous binary in place. to rebase a patch, write it with `git diff --full-index` from a checkout of the release: the merge needs its base ids to be real. `OMP_SOURCE_REPO` selects a trusted git mirror with immutable release tags.

### omp system prompt

[`omp/SYSTEM_TEMPLATE.md`](omp/SYSTEM_TEMPLATE.md) replaces omp's base system prompt for every model, in the main session and in subagents. your `APPEND_SYSTEM.md`, rules, skills and project context still load around it. from a permanent clone, link it once:

```sh
ln -s "$PWD/omp/SYSTEM_TEMPLATE.md" ~/.omp/agent/SYSTEM_TEMPLATE.md
```

- `omp render-system --model <model>` prints what a new session on that model gets, without calling it.
- edits reach new sessions. in an open one, `/reload` applies them, at the cost of one prompt-cache break.
- a project's own `.omp/SYSTEM.md` or `.omp/SYSTEM_TEMPLATE.md` wins over it, and so does `~/.omp/agent/SYSTEM.md`.
- it is based on omp 19.8.8, and an omp update doesn't change it. after one, see what changed upstream and port what you want:

  ```sh
  git -C omp/bin/source-* diff v19.8.8 v<new version> -- packages/coding-agent/src/prompts/system/system-prompt.md
  ```

- its delegation text is the same for every model, so `task.eager` and omp's per-model delegation wording no longer change the base prompt.
- to go back to omp's prompt, `rm ~/.omp/agent/SYSTEM_TEMPLATE.md`. do that before moving or deleting the clone.

## remove

```sh
omp plugin uninstall nikos-agent-stack
```

uninstall leaves three things behind: the terra entry in your `WATCHDOG.yml`, gate state in `~/.omp/gate-checker/`, and omnipotence state in `~/.omp/nikos-agent-stack/`. remove the terra entry by hand. delete the state only after every run is terminal and you have a backup.

## gate checker

gate checker checks the agent's work when a session stops, and blocks or warns on what it finds.

- `/gates [status]` shows the gate level.
- `/gates enable lo|med|hi` and `/gates disable` set the level. it is saved in `~/.omp/gate-checker/config.json`; a missing or invalid level means `med`. `OMP_GATES_LEVEL` sets it when no config file exists.
- `/gates verify [<command>|off]` sets the repository's verify command. it is shared by every worktree of that repository, runs without a shell, refuses shell syntax, and times out after 15 minutes.
- `/gates lease [status|on|off]` controls the worktree lease.
- `record_frustration` logs agent friction to `~/.omp/gate-checker/frustrations.jsonl`. it needs a goal, complaint, type, severity and evidence. `.omp/gates-frustrations.json` extends the types and severities.
- `.omp/gates-markers.txt` adds forbidden markers, one per line.

### levels

| family | `lo` | `med` | `hi` |
|---|---|---|---|
| completion, citation, subagentClaim, runtime | warn | block | block |
| verify | warn | auto | auto |
| snapshot | off | warn | block |
| manifest | off | auto | block |
| complexity | warn | warn | warn |
| commit | off | off | block |

a `block` family only blocks once every rule in it has a current replay record. replay knows only `raw_commit` and `ncm_admit`, which are tool-call rules, so today every `block` family warns; `/gates` lists them under "blocks only after replay". `auto` keeps a finding's own severity and needs no replay record, so at `med` a missing manifest still blocks when the subagent claims an edit the diff doesn't show.

verify is `auto` because its findings report the repository's own command, and a replay record can't capture a command's exit status. at `med` and `hi`, a configured verify command that exits non-zero, times out or changes the tree forces a continuation carrying the last 20 lines of its output. a command that is refused, can't start or can't be resolved, and `no_verify_command`, only warn, because only you can fix them: set the command with `/gates verify`.

### rules

| rule | family | fires when |
|---|---|---|
| `unfinished_code_marker` | completion | an added code line holds a default unfinished-work marker or one from `.omp/gates-markers.txt` |
| `hardcoded_home_path` | completion | an added line holds a home path |
| `claimed_edit_not_in_diff` | citation | the reply says a file changed but the diff doesn't show it |
| `test_claim_unverified` | citation | the reply says tests pass but the verify run didn't confirm it |
| `unknown_snapshot_tag` | snapshot | the reply cites a snapshot tag the request never received |
| `subagent_no_changed_files_list` | manifest | a subagent report has no changed-files manifest |
| `subagent_listed_file_not_in_diff`, `subagent_claimed_edit_not_in_diff`, `subagent_test_claim_unverified` | subagentClaim | a subagent's manifest or claims don't match the diff |
| `verify_command_failed`, `no_verify_command` | verify | the verify command fails, or files changed with none set |
| `complexity_check_failed` | complexity | the complexity command reports findings |
| `uncommitted_changes` | commit | tracked changes are left uncommitted |
| `gate_state_unrecoverable`, `repo_state_unreadable` | runtime | the request journal is broken, or git or file evidence can't be read |

risk advisories never block: `risk.auth_permissions`, `risk.dependencies`, `risk.migration`, `risk.public_contract`, `risk.file_deletion`, `risk.rename`, `risk.mode_change`, `risk.binary`, `risk.submodule`, `risk.nested_repo`, `risk.destructive_operation`, `risk.oracle_changed`.

### behavior

- markers are flagged inline right after a `write` or `edit`. everything else is judged at `session_stop`.
- files already dirty at agent start are subtracted from the request diff.
- without git, the gate falls back to first-touch content hashing. the commit gate can't apply.
- the request journal restores request state after a restart, a branch switch or tree navigation. a broken journal or ledger never breaks the session.
- the worktree lease serializes `write`, `edit` and bash `rm`, `rmdir`, `unlink` and `mv` across agents in one worktree. it waits 5 s to acquire and goes stale after 30 s. `OMP_GATE_MUTATION_LEASE=off` turns it off.
- the same block after a retry is released as a stalemate; a verify failure counts as the same when the command, the tree and the kind of failure match, even if its output differs. forced continuations cap at three.
- subagents are asked for a `<changed-files>` manifest, and commits are routed to the `git-commit` skill.

### `gate-checker` cli

- `audit --kind uncommitted|request|base|commit` checks a scope and lists risk advisories.
- `cutover [--base <ref>]` scans committed additions for markers.
- `lease status` shows the lease. `lease release --stale-only` or `--force` frees it.
- `replay <rule> [--cases <file>]` judges a rule against recorded cases and writes its replay record.
- `stats` summarizes gate chains, rule fires, inline flags and frustration records.

## omnipotence

omnipotence is a durable workflow engine. it runs one versioned process through hidden turns and keeps every run in sqlite at `~/.omp/nikos-agent-stack/omnipotence.sqlite`.

```sh
omnipotence --dry-run blueprint install ./delivery-pack
omnipotence blueprint install ./delivery-pack
```

```text
/omnipotence delivery.review {"request":"review this change"}
/omnipotence-status
```

### authoring api

`nikos-agent-stack/omnipotence` exports `defineProcess`, `defineHook`, `assertValid`, `jsonValueOf` and `stableJson`, plus the types `EffectKind`, `HookPhase`, `HookResult`, `JsonSchema`, `JsonValue`, `ParallelRequest`, `ProcessContext` and `ProcessParent`.

- `defineProcess` declares an `id`, a semantic `version`, `input` and `output` schemas, a deterministic `run`, and `maxturns` (default 64).
- `defineHook` declares an `id`, `version`, `phase`, `timeoutms` and `run`. hooks run in `priority` order (default 100).
- a run is pinned to its process version, source hash, blueprint and profile. replay re-runs from committed effects and detects source drift.

### effects

| call | does |
|---|---|
| `ctx.task` | requests one external job; the run waits for its result |
| `ctx.parallel` | requests several independent jobs, at most 64 at once |
| `ctx.subprocess` | runs a pinned child process; the parent waits |
| `ctx.sleep` | waits until a timestamp |
| `ctx.breakpoint` | asks a person; optional or required |
| `ctx.hook` | runs a pinned hook |
| `ctx.halt` | stops the run on purpose, with a reason |

a result is `ok`, `error`, `uncertain` or `cancelled`. `uncertain` blocks the run until someone confirms, fails or retries it.

### modes

| mode | does |
|---|---|
| `babysit` | waits at every breakpoint |
| `plan` | saves a dry run that stops at the first effect it would wait on; dispatches nothing |
| `yolo` | auto-approves optional breakpoints |
| `forever` | `yolo` without enforcing `maxturns` |

required breakpoints always wait. omnipotence is not a daemon: host shutdown pauses work, and recovery resumes it for the owning session.

### commands

- `/omnipotence`, `/omnipotence-plan`, `/omnipotence-yolo` and `/omnipotence-forever` start a run: `<process-id> [json-input]`.
- `/omnipotence-resume`, `/omnipotence-status` and `/omnipotence-stop [reason]` act on the session's run.
- `/factory <plan-file | project-folder>` or `/factory --idea <text>` runs `factory.new-project`, resuming an active run for the same project; a stuck run is reported instead. `--fresh` starts a new run and detaches the project's old run from the session, keeping it stored. `--preview` plans a new run only, so use `--preview --fresh` to plan without resuming.
- the `omnipotence_result` tool posts an effect result. it checks the root run, fence and input hash.
- the `omnipotence` cli runs one operation per call: `run`, `effect`, `session`, `process`, `profile`, `blueprint`, `hook`, `doctor` and `repair`. `--json` prints one envelope; exit 2 is a usage or validation error, 3 a state conflict, 1 an operational error. `--dry-run` previews a mutation and writes nothing; `effect post` and `effect resolve-uncertain` previews make every check the live command makes.

### durability, hooks, profiles, blueprints

- the event log is hash-chained, result posts are idempotent, and effects are fenced by lease epochs.
- hooks run in nine phases: `run_start`, `before_advance`, `effect_requested`, `effect_resolved`, `run_blocked`, `run_completed`, `run_failed`, `run_halted`, `recovery`.
- profiles live at user and project scope. a run merges process defaults, then user, then project, then the run's own patch, with json merge patch.
- blueprints are local packages described by `omnipotence.blueprint.json` and verified by hash. versions install side by side under `<name>/<version>/<hash>`; install, update, rollback and remove are supported.

## ask questionnaire

ask questionnaire holds a session in question mode until omp's native `ask` succeeds.

- `questionnaire_open(owner, reason)` arms one pending questionnaire. nothing else arms it; the extension never infers that a question is needed.
- while it is pending, the reason is injected before every turn, only `read`, `grep`, `glob`, `lsp`, `ast_grep`, `inspect_image`, `ask` and `questionnaire_open` run, and a stop asks for one more turn.
- a successful `ask` clears it. a failed `ask` keeps it pending.
- session start, switch, branch and shutdown reset it. the `ask` ui is omp's own.

## orchestrate prompt

orchestrate prompt replaces omp's orchestration notice with an editable template.

- omp raises the notice when it sees a lowercase `orchestrate` in prose; this extension only renders the replacement.
- the template is `~/.omp/agent/extensions/orchestrate-prompt/prompt.md`, re-read on every request, with jinja-style `{% if "task" in tools %}` blocks.
- a missing file falls back to the bundled template. an incompatible renderer, an empty file or a render error stops the request.
- the bundled template has the model plan from the sources and, when it can edit, do small or tightly coupled work itself, dispatching a slice to a `task` subagent when its files are disjoint from every other slice's and the work is worth its brief; with only `task` active, every change goes to a subagent. independent slices launch together. it verifies once on the finished work with the repository's own check (the configured verify command, or the manifest's check and test scripts); when it can't run commands, it hands that check to a subagent or reports it as not run. a phase is checked early only when the next phase consumes its output.

## reasoning locks

on the [managed build](#managed-omp-build), listed profiles start at their own `task.agentModelOverrides` level or an allowed effort, even if the parent is thinking `off` or `auto` resolves lower. the exemption follows that child through later effort changes and revival. existing children keep the policy they spawned with. stock omp 19.8.5 and 19.8.6 still apply the parent ceiling after the extension runs.

- a profile with one allowed level always runs at its pin: any `effort` on its `task` item is dropped before it spawns.
- a profile with several allowed levels loses an `effort` that would put it outside its set, and its pin applies. the lock reads the levels of the model pinned in the global config.yml: `lo` is its lowest, `med` its lower middle, `hi` its highest. on a model with `low` to `max`, `med` is `high`; on one that also has `minimal`, such as sonnet 5.6, `med` is `medium`. with no pin, or a pinned model omp doesn't list, every `effort` is dropped.
- the model gets a note naming each drop. model capabilities and operator limits (`task.maxEffort` and `task.maxEffortByModel` on hints) still apply.
- the hook rewrites the call and never blocks it, because a blocked `task` call crashes omp's task card ([can1357/oh-my-pi#20544](https://github.com/can1357/oh-my-pi/issues/20544)).

| agent | allowed |
|---|---|
| `task` | high, xhigh |
| `reviewer` | high |
| `coder` | medium |
| `fixer` | medium |
| `librarian` | medium, high, xhigh |
| `optimizer` | high |

unlisted agents and the main session are untouched. the sets live in [`reasoning-locks/index.ts`](reasoning-locks/index.ts); keep each pinned level inside its set.

## model pins

model pins keep the saved `task.agentModelOverrides` and `modelRoles` entries on the newest release of each model line.

- at every session start, an entry written as `provider/id[:level]` in the global config.yml moves to the newest model omp lists for that provider whose id differs only in its version: `gpt-6.2-astra` becomes `gpt-6.3-astra`, `claude-opus-5` becomes `claude-opus-5-5`, but `gpt-6.3-astra` never becomes `gpt-6.3-astra-pro`. the `:level` suffix stays.
- a newer release that lacks the pinned `:level` is passed over for the newest one that has it, and a warning names it at each session start. nothing else holds a pin back.
- a release can change what a task `effort` means: sonnet 5.6 adds `minimal`, so `med` is medium there and high on 5.5. the [reasoning locks](#reasoning-locks) read the new model's levels, so locked profiles stay inside their sets.
- each move is saved to config.yml and named in one notice. dated snapshots, `-latest` aliases, `@upstream` routes, fallback lists, models omp doesn't list, and project or session-only values stay as written.
- only models omp has loaded when the session starts count; a release that appears later moves the next session.

## slow commands

slow commands reminds the model to speed up after a command that took long.

- when the model waited more than 15 seconds on a `bash` call, one hidden reminder follows the result: split slow work into independent parts and run them together, keep measuring scripts to about a minute, and still run every check. it comes at most once a minute, and each subagent is counted on its own.
- the text is [anthropic's reminder for opus 5.6](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6#slow-commands), word for word. it cut average time by about 15 percent in their tests. it runs on every model here, but its effect on the others is unmeasured.
- it never blocks, shortens or stops a command. stopping a command yourself never sends a reminder or restarts the agent.
- `bun token-efficiency/slow-commands.ts --since 2026-12-22` shows whether it helps. the 30 days before it, to compare with: 1.9% of 61,026 commands were slow and took 42.6% of command time; on opus 5.5 it was 4.9%, and on opus 5.6 11.4% of only 263.
- to turn it off, remove `./slow-commands/index.ts` from `omp.extensions` in `package.json` and restart the session.

## terra advisor

terra is a passive, read-only watchdog inside omp's native advisor system.

- terra uses only `read`, `grep` and `glob`. it never edits, runs commands, approves or gates.
- terra speaks only when inspected evidence links the current decision, an acceptance criterion and a concrete violation. each note carries `path`, `line`, `claim` and a read digest; its instructions require them, omp's schema does not.
- `/advisor-install [model]` or `nikos-advisor install [model]` merges terra into `~/.omp/agent/WATCHDOG.yml` (or an existing `WATCHDOG.yaml`) in one atomic write, keeps other advisors, and backs up a changed file.
- with no model, terra uses omp's `advisor` model role. a model argument pins terra's model instead.
- omp owns `/advisor on|status`, routing, interruptions and the advisor ui.
- terra is opt-in per session: `/advisor on` lasts until the session ends. keep omp's `advisor.enabled` at its default `false`; `true` runs terra, and bills its model, in every session.

## n-code-mode

n-code-mode makes agents write less code and state contracts for the code they keep.

- the omp extension appends the coding standards from [`doctrine.md`](n-code-mode/doctrine.md) to the system prompt, and its contract rules too when the session's repository uses contracts: it tracks a `CONTRACTS` file, a non-markdown file that declares a contract as `ncm` parses it, or no code yet (markdown, license files and dotfiles don't count), so a new repository gets the contract rules from its first session. it decides once per session, so the appended text stays the same every turn; an edit that adds the repository's first contract brings the contract rules from the next agent start.
- in such a repository, a successful `read` shows the contracts that govern the file omp says it read, selectors such as `:50-80` included. a symlink is listed as its real file, and a file in a nested repository gets none. after each `edit` or `write`, it reports findings, and the file's contracts unless a read or edit already showed them this session; an edit that adds a file's first contract lists it even after a read found none. an edit or write outside any git repository appends nothing.
- `ncm check` validates `@cc` grammar, labels, ids and a ceiling's `until:` line. `ncm list <path>` shows the contracts that govern a path. `ncm ledger` lists every ceiling. the tool needs `paths`; the cli's `check` and `ledger` default to the current directory. exit 0 is clean, 1 findings, 2 a usage error.
- the contract grammar is `@cc [label:<label>] id`, where the label is `product`, `security`, `architecture` or `ceiling`. a ceiling ends with `until:`; any contract may add `deletes:`.
- the claude code plugin records the commit at turn start (`UserPromptSubmit`) and checks every changed file at `Stop`, exiting 2 on findings.
- `/n-code-mode:review [path]` (claude code) reviews the task diff, or a path, for deletions and contract findings. it reports only.

## t3 code adapter

the t3 code adapter runs omp as an agent in t3 code, over acp v2. it works with stock omp and the managed build.

from a permanent clone on linux/wsl with `omp` and bun on `PATH`, run `bun install`, then print the command's full path:

```sh
echo "$PWD/t3/bin/omp"
```

in t3 code's provider settings, choose `Add provider`, `Set up manually`, then `Run a local command`. paste the path as the command and add `acp` as its only argument.

- each `task` subagent gets its own live card with its thinking, tool calls and replies. when a background subagent finishes, the main agent picks up its result without a new message from you.
- [`t3/instructions.md`](t3/instructions.md) replaces the instructions t3 code adds to your messages, including its rules for delegation and pull requests. your own text, t3 code's runtime info and the descriptions of its tools stay as they are. edit it as plain text: a rich markdown editor can break its tags.
- the agent tells you when t3 code changes its main instructions, so you can review yours. a change to the pull request rules, or to the tags around either block, isn't noticed.
- the adapter also adds a few formatting rules for t3 code's chat to the system prompt. omp outside t3 code never gets them.
- t3 code runs whatever the clone has checked out, so work on the adapter in a separate worktree. an edit reaches a thread when its omp process next starts.
- changing the command in t3 code restarts omp and cuts off replies in progress. send a new message to continue.
- `OMP_T3_BIN` selects another omp binary. a client that asks for acp v1 gets omp's own stream unchanged, without the cards or the replaced instructions.

## stop order

gate checker owns the only `session_stop` handler. it decides first, then asks the questionnaire, then omnipotence; the first decision wins, and a failing owner is skipped.

## development

- `bun run check` runs typecheck, landmines and `oxfmt --check`. `bun run format` formats with a two-space indent.
- `bun test` runs the suite, including the end-to-end scenarios s1–s10 in [`scenarios/`](scenarios/). [`docs/testing.md`](docs/testing.md) explains it; [`docs/test-map.md`](docs/test-map.md) names each module's test.
- `bun run verify` first checks that omp dependencies resolve inside this checkout's `node_modules`, then runs check and the tests owning changed sources; `--full` runs the whole suite. run `bun install --frozen-lockfile` in each new worktree.
- `token-efficiency/measure.ts` measures per-task token use and cost, then scores the tasks by gate outcome: a task takes the last gate result recorded before the next user message. it prints count, share, and mean and median cost per outcome, the gate pass rate, the verify pass rate, and how many session files it couldn't read. it is dev only and not published.
- `token-efficiency/slow-commands.ts` counts the commands over 15 seconds and their share of command time, per model, and the reminders sent. it is dev only and not published.

## repository map

| path | holds |
|---|---|
| [`gate-checker/`](gate-checker/) | gate extension ([`index.ts`](gate-checker/index.ts)), level policy ([`policy.ts`](gate-checker/policy.ts)), rules and the replay catalog ([`rules/`](gate-checker/rules/)), lease, journal, ledger, scratchpad and the cli |
| [`omnipotence/`](omnipotence/) | omnipotence extension ([`index.ts`](omnipotence/index.ts)), engine, sqlite store ([`store/`](omnipotence/store/)), hooks, profiles, blueprints, the cli and the authoring api ([`api.ts`](omnipotence/api.ts)) |
| [`ask-questionnaire/`](ask-questionnaire/) | questionnaire extension |
| [`orchestrate-prompt/`](orchestrate-prompt/) | prompt extension and the bundled [`prompt.md`](orchestrate-prompt/prompt.md) |
| [`reasoning-locks/`](reasoning-locks/) | reasoning lock extension |
| [`model-pins/`](model-pins/) | model pin extension |
| [`slow-commands/`](slow-commands/) | slow-command reminder extension |
| [`advisor/`](advisor/) | terra's [`WATCHDOG.yml`](advisor/WATCHDOG.yml), `/advisor-install` and the `nikos-advisor` cli |
| [`n-code-mode/`](n-code-mode/) | omp extension, `ncm` checker, [`doctrine.md`](n-code-mode/doctrine.md), claude code hooks and the review skill |
| [`t3/`](t3/) | t3 code adapter ([`adapter.ts`](t3/adapter.ts)), the omp extension that reports to it ([`reporter.ts`](t3/reporter.ts)) and the instructions it sends ([`instructions.md`](t3/instructions.md)) |
| [`stop-slot.ts`](stop-slot.ts) | shared per-session stop slots and their order |
| [`task-effort.ts`](task-effort.ts) | the level a task `effort` runs a model at, shared by reasoning locks and model pins |
| [`scenarios/`](scenarios/) | end-to-end scenarios s1–s10 |
| [`package.json`](package.json) | extension entry points, exports, bins and packaged files |

## guides

- [gates](docs/gates-plugin-user-guide.md): levels, rules, cli, replay and troubleshooting.
- [omnipotence](docs/omnipotence-user-guide.md): process and blueprint authoring, modes, hooks, profiles, state and recovery.
- [ask questionnaire](docs/ask-questionnaire-user-guide.md): declaration, policy and limits.
- [orchestrate prompt](docs/orchestrate-prompt-user-guide.md): install, customization and template syntax.
- [terra advisor](docs/advisor-role-user-guide.md): setup, evidence notes and limits.
- [n-code-mode](docs/n-code-mode-user-guide.md): install, claude code wiring, grammar, checker and review.
- [changelog](CHANGELOG.md).
