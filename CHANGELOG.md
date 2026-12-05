# changelog

## unreleased

### removed

- the test suite: every `*.test.ts` file and the `test` script are gone. `bun run check` runs typecheck, lint and `oxfmt --check`. hooks kept only for tests are gone too: the lease's `now`, `stale_heartbeat_ms` and `dead_pid_grace_ms` options, the second argument of `releaselease` and `releasestalelease`, and the `omnipotence` cli's `runcli` options and path overrides.
- gates (breaking): `/gates-engage`, `/gates-disable` and `/gates-lease` are gone; use `/gates` (see changed).
- gates (breaking): the `missing_interrogation` rule and the `interrogate` tool are gone. a new file, rename or dependency change no longer requires an interrogate call, and the `completion` family now holds `forbidden_marker` and `no-absolute-home-path`.
- omp-orca observer (breaking): the extension, its `/observer` commands, the viewer and its user guide are gone; an omp update made it redundant. run `/observer revoke all` in any session that is still publishing, then restart omp. the routing paragraph it injected into every session ("use native task to create subagents; orca orchestration only when asked") is no longer sent.
- gates (breaking): `verifyCmd` and `OMP_VERIFY_CMD` are no longer read. the verify command is stored per repository in the config's `verify` map, keyed by git common dir; set it with `/gates verify <command>` in each repository.

### added

- reasoning locks: the `reasoning-locks` extension moves into this plugin. it keeps each listed subagent profile inside its allowed reasoning levels by dropping an out-of-range `effort` from a `task` call before anything spawns, so the agent runs at its pinned `task.agentModelOverrides` level, and it tells the model what it dropped. it used to block the whole call, which on omp 19.2.1 saved a result that crashed the session on its next redraw or resume. delete any standalone copy under `~/.omp/agent/extensions/reasoning-locks`, or the lock loads twice.
- testing: `docs/testing.md` is the testing guide, adopted from the testing kit, and `docs/test-map.md` lists each module's owning test file. `bun run lint` now runs `landmines.mjs`, which runs oxlint with the `@interfere/landmines` rules and holds each test file to an exact count in `landmines.allow` in `package.json`. `bunfig.toml` preloads `offline.mjs` into `bun test`: a `node:net`, `node:tls` or `node:dns` call off the machine fails the test; `fetch`, `node:http`, `Bun.connect` and `Bun.dns` are not covered under Bun. `bun run verify` runs the check and the owning test files of the changed modules and prints the `Verified:` line for the commit body; `--full` adds the whole suite. `REVIEW.md` holds diff-triggered review rows, none yet.
- tests: the repo has a test suite again, 296 tests in 41 files written to `docs/testing.md`, among them the end-to-end scenarios s1 to s10 under `scenarios/`. `docs/test-map.md` names each module's owning test file. `test-workspace.ts` gives every test a temp workspace with all state paths pointed into it, and `.env.test` keeps git off the user's config; run `bun test` from the repo root. `token-efficiency/measure.ts` is still untested.
- gates: `/gates verify` shows, sets or clears the verify command for the session's repository. a level change keeps other repositories' entries.
- gates: `gate-checker replay <rule>` judges a rule against recorded transcript cases with the gate's own function and prints caught, allowed, missed, wrongly blocked and unevaluable. a record is written only when every case matched and the run held both a catch and an allow. predicates exist for `raw_commit` and `ncm_admit`.
- gates: every ledger row carries `request_id` and `session_id`; lease rows keep the holder's ids as `holder_request_id` and `holder_session_id`. each gate verify run writes one receipt (`verify_id`, root, tree key, command, outcome) to the journal and the ledger.

### changed

- terra advisor: a note must now change what happens next (code, config, data, an external action, a plan step, a done claim, or your decision). corrections that leave the outcome unchanged (approximations like "around 500 users", rounding, unit or timezone labels, terminology, a wrong detail with the same recommendation, extra caveats, already-reported task status) stay silent. blocker is kept for an irreversible or external action or a ship on a false or unproven basis; a wrong report, claim or plan is a concern. rerun `/advisor-install` and start a new session to pick it up.
- gates (breaking): `/gates` replaces the separate commands: `[status]`, `enable lo|med|hi`, `disable`, `verify [<command>|off]`, and `lease [status|on|off]`.
- gates (breaking): levels are now `lo`, `med`, and `hi`; old saved `low`, `medium`, and `high` silently fall back to `med`. run `/gates enable <level>` once to save the new name.
- gates (breaking): the `nikos-gates` bin is renamed `gate-checker`. `bun link` in a checkout, or a global install of the next release, adds `gate-checker`; release 3.0.0 still installs `nikos-gates`. a `nikos-gates` shim from an earlier global install stays until that install is removed.
- gates: the worktree mutation lease now covers only `edit`, `write`, and `bash` commands that run `rm`, `rmdir`, `unlink`, or `mv` (including `git rm`, `git mv`, and `sh -c 'rm …'`). other `bash` calls run unleased, which removes the source of nearly every lease timeout between agents in one repo. the lease drops at each call's `tool_execution_end`, so denied, blocked, skipped, and backgrounded calls release it too. nothing renews it: it goes stale 30 s after the turn's first leased call, approval prompts included, so a crashed holder stops blocking after 30 s.
- n-code-mode (breaking for agents): the `ncm` tool now requires `paths` for every command. `{"command":"check"}` and `{"command":"check","path":"x"}` are refused with a JSON example; use `["."]` for the current directory. before, a missing or misspelled `paths` silently scanned the working directory and reported clean for a target that was never checked. `check` and `ledger` accept several paths and print one result line per target; exit 2 when any target could not be scanned. the standalone `ncm check` cli still defaults to the current directory. caller paths are passed to git as literal pathspecs, an unreadable file is a scan error instead of "no contracts", and the edit notice says `ncm could not scan <file>` instead of staying silent.
- gates: the risk audit reports binary changes as one `risk.binary` finding with a file count instead of one finding per path, and adds the advisory `risk.oracle_changed` when a request changes an existing test's expectations together with non-test code.
- gates (breaking): at `med` and `hi`, a rule family blocks only when every rule in it has a current replay record; otherwise its findings warn. no stop-blocking family has a replay predicate yet, so those levels warn until one exists. `/gates status` lists the unproven families.
- gates: a stop with findings that do not block no longer shows "gates passed"; the status names the unsettled or released findings.
- gates: the raw-commit block also catches `--amend` and a commit on a later line of a multi-line command. commit text inside a quoted here-document read by a non-shell program is no longer blocked.
- gates: the home-path check runs on every stop with added lines, not only after the native rule fired. a session switch (`/new`, resume) restores or clears the open request.
- omnipotence (breaking): `/factory` needs an explicit target: a plan file, a folder that holds `.factory/state.json`, or `--idea <text>`. a bare `/factory` and a bare idea are refused with the three forms; it no longer guesses from the working directory.
- omnipotence: a failed root-lease release now reaches the caller instead of being swallowed after two attempts. when the operation failed too, both errors arrive together. a sleep effect that committed before the failed release is logged and the run is not blocked.
- omnipotence: blueprints install to `<name>/<version>/<content hash>`, so changed content loads without restarting omp. records installed under the old `<name>/<version>` layout still load. a second installer of the same name and version with different content is refused with `content changed`.
- omnipotence: a new store is built in a temp file and hard-linked into place, so its directory must support hard links. an existing database that is not in wal mode is refused.
- n-code-mode: the Stop hook blocks (exit 2) when git cannot list changed files, exits 1 on input it cannot read, and also checks files staged before the first commit.
- `token-efficiency/measure.ts` runs `omp stats -s` itself unless `OMP_STATS_DB` names another database.
- comments that excused a shortcut are now `@cc [label:ceiling]` contracts with an `until:` condition, listed by `ncm ledger`. new lines containing `ponytail:` are flagged through `.omp/gates-markers.txt`.
- gates: failures that used to pass silently now show. a git failure other than "no repository" or "no first commit" is a `scope_unavailable` finding, and so is a failed commit check. an unreadable marker file or home-path rule file is a finding. a lease that cannot be inspected blocks the tool call. ledger and status-line failures go to the omp log. `gate-checker stats` and `cutover` exit 2 instead of printing partial numbers.
- gates: an unreadable `config.json` keeps the gate armed on the environment or default level and shows `⚠ config unreadable` in the status. a bare repository and a path inside `.git` count as no git.
- gates: the lease wait is measured on a monotonic clock, so a wall-clock step no longer ends or stretches it.
- gates (breaking): running a test command yourself no longer backs a "tests pass" claim. only the gate's own run of the configured verify command does, and only when it leaves the tree unchanged. `fabricated_test_result` is now `unverified_test_claim`: it warns at `lo` and blocks at `med` and `hi` until a verify command is set. a claim alone makes the gate run the verify command, even when no file changed.
- gates (breaking): `verifyCmd` and `complexityCmd` run without a shell: one program with plain arguments, started in the request's root. a command with shell syntax (`&&`, `||`, `;`, pipes, redirection, quotes, `$`, globs, `~`) or a program named `cd` is refused with `verify_failed` or `complexity_failed` before anything runs. put compound steps in a script or package script. `CI=1 bun test` no longer works; set the variable in the script.
- gates: baseline blobs live in `<git common dir>/omp-gates/blobs/<request id>/` and are removed when the request ends. files directly under `omp-gates/blobs/` from earlier versions are no longer read; delete them once every omp session has restarted.
- omnipotence (breaking): the store is schema 9. the first writable open of a schema 8 store appends the missing `lease_claimed` events; a process still running older code cannot open it afterwards, so restart omp sessions. a read-only open of a schema 8 store is refused until then.
- omnipotence (breaking): a context call a process starts and never awaits now fails the run when it rejects with a real error; before, the error vanished.
- omnipotence (breaking): `/omnipotence` and `/omnipotence-resume` parse their json argument as typed. a line break inside a string value is an error; it is no longer collapsed to a space.
- n-code-mode: a `UserPromptSubmit` hook records the turn-start commit, and the Stop hook checks every file changed since it, including files committed during the turn.
- gates (breaking): `OMP_DELIVERY_GATES` no longer sets the level; use `OMP_GATES_LEVEL`. a `config.json` that is not a json object keeps the gate armed on the environment level and shows `⚠ config unreadable`.
- gates (breaking): a `task` result without structured records no longer counts as evidence of a subagent's work; the subagent rules do not fire for it. the parent's own file and test claims are still checked.
- gates (breaking): the home-path check reads only the installed `rules/no-absolute-home-path.md`; a missing or unusable rule file is a finding. the built-in fallback patterns are gone.
- gates: a path that cannot be canonicalized or a session file that cannot be resolved refuses the mutation with the reason. an unreadable file at first touch or at stop is `scope_unavailable`, and that state survives a session restore.
- `gate-checker`: `cutover` with an explicit `--base` that is not a commit exits 2. options accept `--key=value`; an empty value, or a value on `--json`, `--force` or `--stale-only`, exits 2. `stats` reports how many malformed ledger lines it skipped. an invalid taxonomy file is an error.
- omnipotence (breaking): a blueprint hook must declare `timeoutms`; the loader no longer substitutes 5000 ms. doctor reports events that lack required fields and projection columns that are not valid json; repair refuses to rebuild over incomplete events. a run snapshot shows the stored lease fields. a stored hook effect without its pinned selectors fails the run.
- omnipotence: the extension no longer arms a sleep timer, dispatches an effect or blocks a stop for a waiting result whose run was blocked, halted or rebound before the result came back; it records the run's real status instead.
- n-code-mode: the Stop hook exits 2 when the repository cannot be read for a reason other than "not a repository". edit notices give the reason when a scan or a contract listing fails.
- gates (breaking): rule ids now say what each check is for: `forbidden_marker` → `unfinished_code_marker`, `no-absolute-home-path` → `hardcoded_home_path`, `fabricated_modification` → `claimed_edit_not_in_diff`, `unverified_test_claim` → `test_claim_unverified`, `ungrounded_snapshot_tag` → `unknown_snapshot_tag`, `subagent_missing_manifest` → `subagent_no_changed_files_list`, `subagent_manifest_mismatch` → `subagent_listed_file_not_in_diff`, `subagent_fabricated_modification` → `subagent_claimed_edit_not_in_diff`, `subagent_unverified_test` → `subagent_test_claim_unverified`, `verify_failed` → `verify_command_failed`, `no_test_run` → `no_verify_command`, `complexity_failed` → `complexity_check_failed`, `recovery_required` → `gate_state_unrecoverable`, `scope_unavailable` → `repo_state_unreadable`, and the ledger's verify receipt tag `verify_passed` → `verify_command_passed`. the journal status `recovery_required` and the rule file `rules/no-absolute-home-path.md` keep their names. the continuation message now prefixes each rule with its family (`completion/unfinished_code_marker`) instead of the old gate label. ledger rows written earlier keep the old names. replay records for a renamed rule no longer count: rename its case file `cases/<old id>.jsonl` to `cases/<new id>.jsonl`, update the `rule` field in each case, and re-record with `gate-checker replay <new id>`.
- omnipotence (breaking): the `nikos-agent-stack/omnipotence` authoring api now uses camelCase function names and PascalCase type names. process and hook modules that import from it must use the new names. an installed blueprint keeps one content per version, so install the updated package under a new version. object keys such as `runid`, `maxturns` and `timeoutms` keep their spelling. the renames:
  - `defineprocess` → `defineProcess`
  - `definehook` → `defineHook`
  - `assertvalid` → `assertValid`
  - `jsonvalueof` → `jsonValueOf`
  - `stablejson` → `stableJson`
  - `effectkind` → `EffectKind`
  - `jsonschema` → `JsonSchema`
  - `jsonvalue` → `JsonValue`
  - `parallelrequest` → `ParallelRequest`
  - `processcontext` → `ProcessContext`
  - `processparent` → `ProcessParent`
  - `hookphase` → `HookPhase`
  - `hookresult` → `HookResult`
- internal: gate-checker, omnipotence and the advisor are reshaped into TypeScript modules. each package has one contract file (`gate-checker/contract.ts`, `omnipotence/contract.ts`) that every module builds against. `docs/test-map.md` lists each module and its owning test. the installed `gate-checker`, `omnipotence`, `ncm` and `nikos-advisor` commands keep their names. from a checkout, run the gate command as `bun run gate-checker/bin.ts <command>`.
- formatting: `bun run format` runs oxfmt with a two-space indent; Markdown and YAML stay as written.
- gates: replay records for `raw_commit` and `ncm_admit` no longer match, because the files their hashes cover changed: `raw_commit` is now judged from `gate-checker/rules/commit.ts`, and `n-code-mode/ncm.ts` changed: the n-code-mode tool now builds its output from ncm's structured results, and ncm's identifiers take camelCase names. run `gate-checker replay raw_commit` and `gate-checker replay ncm_admit` once to record them again.

### fixed

- stop decisions: ask-questionnaire and omnipotence no longer fail to load in every in-process subagent with `stop decision already installed`, and gate-checker now actually sees their stop decisions. omp gives each extension its own copy of shared modules, so the stop slots now live in one process-wide registry keyed by session id. omnipotence no longer leaks a sqlite connection per subagent.
- omnipotence: a subprocess whose input fails the child's schema no longer breaks every run in the database. a failing sleep timer no longer crashes omp. sleep timers no longer start turns in another session after `/new`, `/resume` or a fork. concurrent `omnipotence_result` calls no longer fail with "leased by another engine". session rebinding and `repair` refuse while another engine holds a live lease. `/omnipotence-stop` halts even when blueprints fail to load. blueprint install, remove, `profile merge` and config migration are safe against concurrent changes.
- gates: a lease taken after its call was cancelled is released at once. a subagent is no longer blocked by its parent's lease. a failed acquisition no longer leaves a stuck `lease.init`. verify and complexity commands run without freezing omp and kill their whole process group on timeout. a new prompt after a dropped forced continuation starts a fresh request. oversized or special files and huge untracked trees no longer exhaust memory. background git no longer takes `index.lock`. the ledger and frustration files rotate at 16 MiB, and config saves are atomic.
- n-code-mode: `ncm` runs off the event loop and honors Esc, contract notices are per session, and the Stop hook no longer passes when a changed file disappears mid-check.
- advisor install and `token-efficiency/measure.ts` no longer lose or skew data when another omp process writes at the same time.
- ask: `ask` works again in interactive sessions. omp 18.x replaced the native `questions` schema with one `html` form, but `ask-questionnaire` still re-registered `ask` and read `params.questions`, so every call failed with `undefined is not an object (evaluating 'params.questions.map')` before the dialog opened. the full-question reader is removed: the native html form dialog paginates long content, and the transcript shows the native ask card again.
- omnipotence: the cli takes an error's exit code and `--json` code from the error's type, never from words in its message. it used to report any message containing `blocked`, `conflict`, `uncertain`, `leased`, `terminal`, `already has active run` or a stale fence as a state conflict.
  - an illegal run transition whose message does not name `blocked` now exits 3 with `state_conflict`, not 1 with `operational_error`.
  - a hook failure always exits 1 with `operational_error`. one during `run_blocked` used to exit 3 with `state_conflict`.
  - a missing run whose id contains `blocked` now exits 1 with `operational_error`, not 3 with `state_conflict`.
  - any other plain error exits 1 with `operational_error`, whatever its message says.
- omnipotence: `effect post --dry-run` and `effect resolve-uncertain --dry-run` now make every check the live command makes. a preview refuses a stale run fence, an illegal run transition or a conflicting result, with the same exit code and message as the live command.

## 3.0.0 — 2026-10-04

### added

- omp-orca observer: now part of `nikos-agent-stack`. `omp plugin install nikos-agent-stack@3.0.0` adds the `/observer` commands and the read-only orca viewer for native `task` children. it is no longer a separate plugin. see `docs/omp-orca-observer-user-guide.md`.

### changed

- omp-orca observer: the viewer now uses omp's dark theme: a near-black background, monospace text, magenta selection and role labels, cyan and violet headings, a yellow status line, and a pink-to-blue gradient rule on nested children. it has no external fonts or assets, so the viewer check's no-external-assets rule still holds.
- install docs: the README and every user guide now pin installs and updates to `nikos-agent-stack@3.0.0`.

### fixed

- ask: long `ask` questions no longer get cut off in short panes. the native dialog shows 4 rows of a question, and `Ctrl+O` could not grow it in a pane of about 20 rows. in interactive tui sessions, `ask-questionnaire` now re-registers `ask` and, when a question would be truncated, first opens a scrollable full-question reader, then hands the call to the native ask unchanged. known cost: the transcript shows omp's generic tool card for `ask` instead of the native card.

### upgrade

- if you installed or linked the standalone `omp-orca-observer` package, run `omp plugin uninstall omp-orca-observer` before starting omp with 3.0.0. otherwise omp loads the observer twice.
- run `/observer revoke all` in any session that is still publishing, then start a new omp process. the running process keeps the observer it already loaded.

## 2.5.1 — 2026-09-25

### fixed

- terra advisor: `/advisor-install` and `nikos-advisor install` with no argument now always leave terra's `model` unset, so omp's `advisor` model role (set with `/model`) takes effect. 2.5.0 carried forward the `openai-codex/gpt-5.6-terra:high` pin that earlier releases wrote into `WATCHDOG.yml`; omp gives a per-advisor `model` precedence over the `advisor` role, so `/advisor status` kept reporting terra.

### upgrade

- after updating, run `/advisor-install` once in an omp session, then start a new session. `/advisor status` reports the model assigned to the `advisor` role.
- a no-argument reinstall now clears any pinned terra model. to keep a pin, pass it explicitly: `/advisor-install <model>`.
