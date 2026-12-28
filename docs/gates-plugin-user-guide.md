# gates plugin user guide

> deterministic delivery checks for omp sessions

## contents

- [what the plugin does](#what-the-plugin-does)
- [installation](#installation)
- [quick start](#quick-start)
- [engagement levels](#engagement-levels)
- [automatic extension behavior](#automatic-extension-behavior)
  - [request journal](#request-journal)
  - [session-stop precedence](#session-stop-precedence)
- [gate rule reference](#gate-rule-reference)
- [advisory risk rules](#advisory-risk-rules)
- [configuration](#configuration)
- [custom forbidden markers](#custom-forbidden-markers)
- [git and no-git behavior](#git-and-no-git-behavior)
- [verification command behavior](#verification-command-behavior)
- [complexity command behavior](#complexity-command-behavior)
- [commit routing](#commit-routing)
- [subagent contract](#subagent-contract)
- [scratchpad records](#scratchpad-records)
- [command-line tools](#command-line-tools)
- [repository scopes and audit](#repository-scopes-and-audit)
- [telemetry and tuning](#telemetry-and-tuning)
- [troubleshooting](#troubleshooting)

## what the plugin does

this installation has one enforcement layer: the `nikos-agent-stack` plugin declares `./gate-checker/index.ts` in `package.json#omp.extensions`. omp loads that entry from the installed plugin at startup. the extension collects request evidence, warns during edits, checks the final response, runs an optional verification command, and can require a clean tracked working tree.

the extension and the `gate-checker` command are built from the same modules. both read changed files and added lines through `gate-checker/scope.ts` and find forbidden markers with the rules in `gate-checker/rules/`. this avoids two gate implementations with different results.

the plugin manager owns the installed files. no procedure in this guide requires manual file placement in an omp runtime directory.

sources: [package manifest](../package.json), [extension entry point](../gate-checker/index.ts), [command entry point](../gate-checker/bin.ts), [shared scope](../gate-checker/scope.ts), [shared rules](../gate-checker/rules/index.ts)

## installation

the stack installs through the native omp plugin manager. the plugin name is
`nikos-agent-stack`. all actions use `omp plugin <action> [target]`.

bun `>=1.3.14` is required, matching `engines.bun` in the package manifest. the extensions run as typescript through bun, and the command-line interface uses the bun shebang.

### install

```sh
omp plugin install nikos-agent-stack@4.0.0
```

`--scope user` is the default and installs for every project. use
`--scope project` to bind the plugin to the current project only.

### link a local checkout

use a link when you develop the stack or run a local revision:

```sh
omp plugin link .
```

run this from the `nikos-agent-stack` repository root. the link points omp at
the working tree, so later source edits need no reinstall.

### verify the installation

```sh
omp plugin list
omp plugin doctor
```

`list` shows the plugin, its version, and its enabled state. `doctor` reports discovery and load problems, and `doctor --fix` repairs the ones it can. restart omp after installation or repair because extension discovery occurs at startup.

### update

```sh
omp plugin install nikos-agent-stack@4.0.0
```

the update reinstalls the plugin at release 4.0.0. a linked
checkout does not need this command. update its source instead.

### enable or disable without removal

```sh
omp plugin disable nikos-agent-stack
omp plugin enable nikos-agent-stack
```

a disabled plugin stays installed and loads no extension. this is not the same
as `/gates disable`, which keeps the extension loaded and turns off its rules.

### remove

```sh
omp plugin uninstall nikos-agent-stack
```

removal deletes the installed package. persisted configuration, ledger, and
scratchpad data remain available to later installations.

### after any install, link, update, or removal

restart omp. extension discovery occurs at startup.

installed state, versions, and enablement live in
`~/.omp/plugins/omp-plugins.lock.json`. the plugin manager owns that file. do
not edit installed plugin files by hand; change the source and link it, or
install the corrected revision.

source: [declared extension entries and package contents](../package.json)

## quick start

`/gates` is the single gate command:

```text
/gates [status]
/gates enable lo|med|hi
/gates disable
/gates verify [<command>|off]
/gates lease [status|on|off]
```

`/gates` or `/gates status` prints the active level, the marker, claim, manifest, subagent, snapshot, verification, complexity, commit, runtime, and runaway status lines, plus the configuration source. `blocks only after replay` lists families that currently warn because their replay evidence is missing or stale. it prints no separate lines for the inline notice, `hardcoded_home_path`, or advisory risk; see [engagement levels](#engagement-levels) for those modes.

`/gates verify` shows the stored command for the session's repository, or says none is set, and shows the config path. pass a command to set it, or `off` to clear it. the command must name one program with plain arguments, and the session must be in a git work tree.

`/gates enable med` selects the normal coding profile: it is set to block unfinished added lines, absolute home paths in added lines, unsupported file or test claims, contradicted subagent reports, missing test evidence, failing verification, and runtime or scope recovery failures. families marked `block` require [current replay evidence](#engagement-levels); a failing verification run blocks without it. med does not require a commit.

`/gates enable hi` selects strict delivery checks. hi is set to block the completion, citation, snapshot, manifest, subagent-claim, commit, and runtime families when they have current replay evidence, and blocks a failing verification run as med does. a configured complexity command stays warning-only at every level, and scope risk findings stay advisory at every level. `/gates enable lo` keeps delivery findings advisory.

`/gates disable` stops enforcement. the extension still opens a `request_start` journal entry and a terminal journal entry for each request, and still records a `no_git` ledger entry when the working directory is not a git repository. `/gates lease` reports or changes the current session's cooperative lease.

slash level changes apply in the current session and persist for later sessions. they read the config file before saving, so changing the level does not discard verification commands set for other repositories.

### update the running plugin

```sh
omp plugin install nikos-agent-stack@4.0.0
```

the manifest `files` list selects the complete runtime file set. test files are
excluded. restart omp after an update because extension discovery occurs at
startup. see [installation](#installation) for install, link, enable, disable,
and removal.

source: [command registration](../gate-checker/host.ts), [live policy updates](../gate-checker/extension.ts), [level descriptions](../gate-checker/policy.ts), [runtime file allowlist](../package.json)

## engagement levels

| rule family | off | lo | med | hi |
|---|---:|---:|---:|---:|
| inline marker notice after `write` or `edit` | off | on | on | on |
| forbidden markers in added lines | off | warn | block | block |
| absolute home path in an added line | off | warn | block | block |
| parent file and test claims | off | warn | block | block |
| snapshot tag references | off | off | warn | block |
| missing subagent manifest | off | off | auto | block |
| subagent claims against the diff | off | warn | block | block |
| configured verification command | off | warn | auto | auto |
| configured complexity command on changed paths (`complexity_check_failed`) | off | warn | warn | warn |
| clean tracked working tree | off | off | off | block |
| session-stop runtime findings, such as journal recovery or an unreadable scope | off | warn | block | block |
| telemetry | off | on | on | on |
| stalemate release and continuation cap | not applicable | on | on | on |

`block` is the configured grade. a block-graded family warns instead unless every rule in it has a replay record matching the current source hash. each extension instance, including a subagent's, reads records and hashes at startup. if either cannot be read, the error goes to the omp log and the instance proceeds without replay evidence. restart the session to pick up new records. see [replay](#replay).

med and hi report `no_verify_command` as a warning when files changed and no verification command is configured for the request's repository. scope risk findings (`risk.*`) stay advisory at every enabled level. the cooperative mutation lease acts before a destructive operation, not at session stop: a live lease conflict blocks that operation at every enabled level, except when the holder is an ancestor session, independent of this warning and block matrix.

`auto` keeps the severity each finding carries. for the subagent manifest:

- warn when the subagent omitted a manifest but its report does not contradict the observed diff.
- block when the manifest is absent and a claimed changed file is not in the observed diff.

for verification:

- block when the configured command runs and exits nonzero, times out, or changes the tree. the agent receives the failure with the command's last 20 output lines; the stalemate release and the continuation cap bound the retries.
- warn when the configured command is refused, cannot start, or cannot be resolved, and for `no_verify_command`. only the user can fix the configuration, so these never force a continuation.

verification is graded `auto` rather than `block` because its findings report the repository's own command, not a judgment rule that replay could prove, so it needs no replay record to block.

warnings appear in the user interface and ledger, but they never force another model turn. blocking failures can force a continuation.

source: [policy matrix, rule mapping, and settlement grading](../gate-checker/policy.ts)

## automatic extension behavior

### lifecycle

```text
session start
  -> show active gate state
agent start
  -> capture request baseline
  -> detect git or show low: no git
tool call
  -> bind the first repository exposed by cwd or path
  -> record touched files
  -> block raw git commit in favor of the git-commit skill script
tool result
  -> collect read and edit snapshot tags
  -> report newly added forbidden markers
  -> collect bash and subagent evidence
session stop
  -> derive changed files and added lines
  -> run configured verification and commit gates
  -> check claims, manifests, snapshots, markers, and added home paths
  -> warn, release, or force a continuation
```

source: [extension hooks](../gate-checker/host.ts), [lifecycle handlers](../gate-checker/extension.ts)

### inline marker feedback

successful `write` and `edit` results receive an inline notice when that call adds a forbidden marker. the check examines only text introduced by the current tool call. an `edit` is read from the per-file paths and numbered diffs in omp's result, so one call that edits several files is checked file by file. the final session check remains a backstop for bash edits and subagent edits.

source: [inline additions](../gate-checker/evidence.ts), [tool-result handler](../gate-checker/extension.ts), [completion predicate](../gate-checker/rules/completion.ts)

### final response enforcement

at session stop, the plugin grades findings and renders the status line from one settlement:

| state | stop decision and status |
|---|---|
| `satisfied` | no remaining findings; the response is released and the status says `✓ gates passed` |
| `unknown` | warnings only; the response is released and the status shows the unsettled count and rule names, not a pass |
| `contradicted` | at least one blocking finding; the status shows the failure count and continuation progress, and the agent receives deterministic details to fix |
| `released` | blocking findings remain after a stalemate or the continuation cap; the status shows the reason, count, and rule names, not a pass |

an identical blocking result after one forced continuation is a stalemate. a verification failure counts as identical when the command, the tree it ran on, and how it failed (nonzero exit, timeout, or changed tree) all match, even if its output differs; a changed tree earns another attempt. the plugin allows at most three forced continuations. warnings and unresolved releases are recorded in the ledger and journal; `passed_with_warnings` remains the journal outcome for `unknown`.

source: [settlement and status text](../gate-checker/policy.ts), [session-stop enforcement and runaway protection](../gate-checker/extension.ts)

### session-stop precedence

gate-checker registers the package's only `session_stop` handler. it evaluates the gate completion decision first, then the ask-questionnaire decision, then the omnipotence decision, through shared per-session stop slots. the first decision that qualifies wins, so stop precedence does not depend on extension load order. a decision that fails is logged and skipped.

source: [session-stop handler registration](../gate-checker/host.ts), [stop decision order](../gate-checker/extension.ts), [shared stop slots](../stop-slot.ts)

### when final enforcement is skipped

final checks do not run when:

- the active level is off.
- no final assistant text exists, the request did not use the user-question tool, changed no file, had no tool error, and no journal recovery exists.
- the request used the user-question tool, changed no file, and has no journal recovery, unavailable scope, home-path finding, or verification failure from a test-success claim that blocks at the active level.

a `write` or `edit`, or any failed tool call, keeps the final checks running even with no final assistant text.

commit checks require at least one observed changed file. read-only work does not require verification unless the assistant or a subagent claims tests passed.

source: [session-stop early returns and change gate](../gate-checker/extension.ts)

### request journal

the extension writes `omp.gate-checker.journal` custom session entries for request start, repository binding, verification, continuation, and terminal outcome. it reconstructs active request state after session start, branch, and tree navigation by reading every entry in order. each `request_start` opens a fresh request, so neither a request left open by a crash nor a malformed earlier request affects later requests. a malformed, stale, or policy-incompatible latest request closes as `recovery_required` instead of guessing the request state. the journal stores a baseline snapshot blob hash, not the snapshot map. a missing snapshot blob, a blob that is not valid json, or an active request without a blob hash requires journal recovery; a blob or repository that exists but cannot be read requires journal recovery with that read error as the reason. finished requests read as terminal whatever baseline they carry. if a journal entry cannot be written, the next session stop reports `gate_state_unrecoverable` with the write error.

an unreadable first-touch snapshot also records its path and error in the journal. restoring that request preserves the finding; start a fresh request after restoring file access.

the snapshot map and baseline-dirty text are stored by content hash under `<git common dir>/omp-gates/blobs/<request id>/`. a resumed request uses that same directory until the gate records its terminal event. the gate removes the directory on a terminal event or when it abandons an unrestorable request; cleanup errors are logged without blocking the stop. a session that crashes and is never resumed leaves its request directory behind. older flat blobs under `omp-gates/blobs/` are not read, migrated or removed.

terminal outcomes include `passed`, `passed_with_warnings`, `released_with_failures`, and `superseded`. a non-slash prompt submitted while idle closes an open forced-continuation chain as `superseded` before the next agent start; slash commands and steering input during a run leave it open. a request that is still open without a forced continuation when the next agent start arrives, for example after an aborted run, also closes as `superseded` before the new request starts. an unresolved release carries `stalemate` or `continuation_cap`; disabled and non-work-bearing requests carry an explicit skip reason. a release with unresolved findings is never reported as a pass. request start and terminal bookkeeping still close the request when the engagement level is off, although delivery checks and gate telemetry are disabled.

source: [journal reducer](../gate-checker/journal.ts), [journal lifecycle and prompt boundary](../gate-checker/extension.ts), [baseline blob store](../gate-checker/scope.ts)

## gate rule reference

| rule id | condition | resolution |
|---|---|---|
| `unfinished_code_marker` | an added line contains a default or project marker, or the project marker file exists but cannot be read | implement the behavior or remove the marker; make the marker file readable |
| `hardcoded_home_path` | an added line contains an absolute home path, or the installed rule or its conditions could not be loaded while checking added lines | remove the absolute home path or restore the installed rule and fix its conditions |
| `claimed_edit_not_in_diff` | the final response claims a backticked file changed, but the observed diff does not contain it | change the file or remove the claim |
| `test_claim_unverified` | the final response claims tests passed but the gate did not verify the current tree | configure verification with `/gates verify` or remove the claim |
| `unknown_snapshot_tag` | the response cites a four-hex read or edit snapshot tag that this request did not receive | use a current tool result or remove the tag |
| `subagent_no_changed_files_list` | a referenced subagent report has no literal or json changed-file manifest | add the manifest or verify the work without relying on the report |
| `subagent_listed_file_not_in_diff` | a manifest lists a file outside the observed diff | correct the manifest or the work |
| `subagent_claimed_edit_not_in_diff` | subagent prose claims a file changed outside the observed diff | verify and correct the report |
| `subagent_test_claim_unverified` | a referenced subagent claims tests passed but the parent gate did not verify the current tree | configure verification with `/gates verify` or do not repeat the claim |
| `verify_command_failed` | the configured verification command exits nonzero, times out, or does not verify an unchanged tree (blocks at med and hi); or it is refused, fails to start, or cannot be resolved (warning only) | fix the failure; do not weaken the check or let it change the tree. fix a refused or unstartable command with `/gates verify` |
| `no_verify_command` | med or hi sees changed files without a verifier for the request's repository (warning only) | configure verification with `/gates verify`, or use lo outside a repository |
| `complexity_check_failed` | the configured complexity command was refused, failed, or reported findings on the changed paths | warning only |
| `uncommitted_changes` | hi mode finds tracked unstaged or staged changes | commit the logical unit or lower the engagement level |
| `gate_state_unrecoverable` | the request journal is malformed, stale, policy-incompatible, or lacks a readable baseline snapshot blob | start a fresh request |
| `repo_state_unreadable` | the gate could not read the repository scope, commit state, or watched-file evidence | repair the repository or file access, then retry; start a fresh request if the first-touch snapshot was unreadable |

advisory `risk.*` ids — `risk.auth_permissions`, `risk.dependencies`, `risk.migration`, `risk.public_contract`, `risk.file_deletion`, `risk.rename`, `risk.mode_change`, `risk.binary`, `risk.submodule`, `risk.nested_repo`, `risk.destructive_operation`, `risk.oracle_changed` — are listed under [advisory risk rules](#advisory-risk-rules).

file-claim detection targets modification verbs followed by a backticked path that contains a slash and file extension. test-claim detection recognizes common statements such as “tests passed”.

sources: [rule mapping](../gate-checker/policy.ts), [claim and snapshot checks](../gate-checker/rules/citation.ts), [marker predicate](../gate-checker/rules/completion.ts)

## advisory risk rules

the request audit reports advisory findings when changed paths match authentication or permissions, dependency manifests or lockfiles, migrations or schemas, or public contract surfaces. it also reports tracked deletion, rename, mode change, binary content, submodule changes, untracked nested repositories, and added destructive commands such as `drop table`, `truncate table`, `delete from`, or `rm -rf`. an existing test whose expectations changed alongside non-test code is reported as well.

these findings use stable `risk.*` ids and remain advisory at every enabled engagement level. no finding means that no deterministic rule matched; it does not prove that the change is safe.

source: [advisory risk rules](../gate-checker/risks.ts), [risk integration](../gate-checker/extension.ts)

## configuration

### persisted configuration

by default, slash commands save configuration atomically through a temporary file and rename: readers see the previous complete file or the new one, and failed saves leave the previous file intact. an absent file falls back to the environment and the default level. if the file is unreadable or invalid at startup, the gate stays armed on the environment or default level, the status shows `⚠ config unreadable`, and the omp log names the file and error. a slash command that updates the config refuses to replace an unreadable or invalid file. fix the file and restart omp, or retry the command after fixing the file. the path is:

```text
~/.omp/gate-checker/config.json
```

format:

```json
{
  "level": "med",
  "verify": { "/path/to/repo/.git": "bun test" },
  "complexityCmd": "bun run lint:complexity"
}
```

verification is configured per repository. the `verify` object maps absolute git common-directory paths to non-empty commands. linked worktrees share an entry. use `/gates verify` to show, set, or clear the current repository's command.

set `complexityCmd` to the program and arguments that check complexity, such as the `lint:complexity` package script in the example. when a request changed files, the gate appends their paths and reports any `complexity_check_failed` findings as warnings.

both commands name one program with plain arguments, started directly in the request's root without a shell. surrounding whitespace is ignored and runs of whitespace separate arguments. the gate refuses a program named `cd` (including a path ending in `/cd`), embedded line breaks, and tokens containing `|`, `&`, `;`, `<`, `>`, `(`, `)`, `$`, `` ` ``, `\`, `"`, `'`, `*`, or `~`.

put compound steps or arguments that need shell quoting in an executable script or package script and name it in the configuration. an environment-assignment prefix such as `CI=1 bun test` tries to start `CI=1` as a program and fails; set the variable in the environment or in the script instead. a program that needs a shell wrapper to start, such as a Windows `.cmd` shim, cannot be used as the gate command.

### configuration precedence

1. the persisted configuration file.
2. `OMP_GATES_LEVEL`.
3. the default level, med.

saved legacy level names silently fall back to `med`; run `/gates enable <level>` once to save a current level.

`OMP_COMPLEXITY_CMD` supplies a complexity command when the persisted configuration does not contain one.

### environment variables

| variable | purpose |
|---|---|
| `OMP_GATES_LEVEL` | selects `off`, `lo`, `med`, or `hi` when no persisted config takes precedence |
| `OMP_COMPLEXITY_CMD` | sets the complexity command when the config file does not set one |
| `OMP_GATE_CONFIG` | redirects the persisted configuration file |
| `OMP_GATE_LEDGER` | redirects the telemetry ledger |
| `OMP_GATE_REPLAY` | redirects the replay directory for case files and replay records |
| `OMP_GATE_FRUSTRATIONS` | redirects the scratchpad record file |
| `OMP_GATE_MUTATION_LEASE` | enables the mutation lease at startup by default; set it to `0`, `false`, or `off` to disable it at startup |
| `OMP_GATE_MUTATION_LEASE_WAIT_MS` | sets how long a destructive tool call waits for a cooperative lease; the default is 5000 ms and negative values become zero |

shell examples:

```sh
export OMP_GATES_LEVEL=med
omp
```

because the persisted file has higher precedence, remove or edit it before an environment-only override can change the level. slash commands that change a setting read the file before writing it. `/gates disable` preserves the verification map for later re-engagement.

source: [configuration loading, saving, and precedence](../gate-checker/config.ts), [slash command behavior](../gate-checker/host.ts)

## custom forbidden markers

create this file in the repository or working directory:

```text
.omp/gates-markers.txt
```

format:

```text
# project-specific unfinished-work markers
temporary implementation
replace before release
```

rules:

- one marker per line.
- blank lines are ignored.
- lines beginning with `#` are comments.
- custom markers extend the defaults; they do not replace them.
- matching is case-insensitive.
- checks apply only to added lines in code files: `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.py`, `.rs`, `.go`, `.java`, `.rb`, `.sh`, `.c`, `.h`, `.cpp`, `.cs`, `.swift`, and `.kt`.

an added marker in markdown, html, or any other path produces no completion finding. the inline notice, the final check, and the cutover command share this predicate. a marker file that exists but cannot be read is never replaced by the defaults: the final check reports it as an `unfinished_code_marker` finding, the inline notice logs a warning and emits no notice, and cutover exits with status 2.

### default markers

<ul>
  <li><code>todo: implem&#101;nt</code></li>
  <li><code>fixm&#101;:</code></li>
  <li><code>not implem&#101;nted</code></li>
  <li><code>not yet implem&#101;nted</code></li>
  <li><code>// stu&#98;</code></li>
  <li><code># stu&#98;</code></li>
  <li><code>/* stu&#98;</code></li>
  <li><code>def stu&#98;(</code></li>
  <li><code>pass&nbsp;#&nbsp;</code></li>
  <li><code>unimplem&#101;nted!()</code></li>
  <li><code>notimplem&#101;ntederror</code></li>
  <li><code>raise notimplem&#101;ntederror</code></li>
  <li><code>// placehold&#101;r</code></li>
  <li><code>/* placehold&#101;r</code></li>
  <li><code># placehold&#101;r</code></li>
  <li><code>// noo&#112;</code></li>
  <li><code># noo&#112;</code></li>
  <li><code>coming soo&#110;</code></li>
</ul>

broad words such as bare `stub`, `placeholder`, `noop`, and `fixme` are not defaults because they can occur in legitimate identifiers or calls.

source: [marker list and loading](../gate-checker/rules/completion.ts)

### absolute home-path rule

the installed `<agent-dir>/rules/no-absolute-home-path.md` is the only source of path conditions; `<agent-dir>` is `PI_CODING_AGENT_DIR` when set and `~/.omp/agent` otherwise. the file needs yaml front matter with a nonempty `condition:` list of valid javascript regular expressions. a missing or unreadable file, missing front matter or list, empty list, or invalid condition produces a `hardcoded_home_path` finding. restore or fix the rule file and retry.

on every enabled stop with added lines to judge, the final check applies these conditions to those lines, even if native TTSR did not fire. findings follow the completion family's grade. use a relative path, an environment variable, or configuration instead of writing a machine-specific home path into source.

source: [home-path conditions and matching](../gate-checker/rules/completion.ts), [rule application](../gate-checker/rules/index.ts)

## git and no-git behavior

### git mode

at agent start, the extension captures:

- the current commit.
- the repository root.
- the staged, unstaged, and non-ignored untracked paths, including both endpoints of a rename.

at session stop, it combines:

- committed changes since the baseline commit.
- current unstaged changes.
- current staged changes.

baseline dirt that never changes stays out of the request. a baseline-dirty path returns to the request as soon as its content or existence changes after the request started. tracked deletions and new untracked files are inside the request scope.

an untracked nested repository counts as one opaque path of type `nested_repo`, as git itself treats it, and `audit` reports it as advisory `risk.nested_repo`. a baseline with more than 2,000 dirty paths is not captured: the request stays in git mode and reports `repo_state_unreadable` at session stop. a git failure in the working directory other than an absent repository or a missing first commit, such as a timeout or a repository git refuses to open, also keeps git mode and reports `repo_state_unreadable`; the same failure in a directory a later tool call names is written to the omp log and that directory is not bound. untracked-file collection, excluding baseline dirt, also fails closed above 2,000 paths or 16 mib total rather than returning a partial scope. background git inspection uses `GIT_OPTIONAL_LOCKS=0`. gitignore generated or scratch trees to keep the scope bounded.

source: [baseline, diff derivation, and request scope](../gate-checker/scope.ts), [request start and stop](../gate-checker/extension.ts)

### low: no git

when the working directory is outside every git work tree (including a bare repository or a path inside a `.git` directory), the directory or the git binary is missing, or the repository has no commit yet, the extension:

- shows `gate: <policy> · low: no git`.
- snapshots a file before its first `write` or `edit` call. an `edit` names its files only in its patch headers (`[path#1A2B]`), and each of them is snapshotted; a leading `~/` means the home directory. the destination of an `MV` is not watched.
- compares the first-touch snapshot with final content.
- judges only watched paths.
- uses a 2 mib snapshot-reader limit and skips non-regular or oversized files before reading.
- has no verification command and does not run the commit gate.

before each tool effect, the extension checks an explicit tool working directory,
an explicit file path, and the current harness working directory. the first
repository found becomes authoritative for the request. its commit, dirty paths,
snapshots, root, lease, verification command, and commit policy apply as if the
request started there. earlier no-git evidence stays in the final scope.

a request never binds to a second repository. when later tool activity points to
another repository, the extension records `omp.gate-checker.repository-limit`
with the authoritative and ignored roots.

limitations:

- a file changed only through bash or an unobserved external process is not watched unless the tool exposes its repository through `cwd`.
- a deleted, non-regular, or oversized final file cannot produce an added-line comparison.
- an unreadable first-touch snapshot is logged and cannot stand in for an absent file. that error or a failure reading a final snapshot produces `repo_state_unreadable` at session stop. fix file access; if the initial snapshot failed, start a fresh request to capture it before making further edits.
- line-set comparison can identify newly present text but is less exact than a git hunk.
- one request has one authoritative repository.

source: [no-git diff, repository binding, and snapshots](../gate-checker/scope.ts), [binding on tool activity](../gate-checker/extension.ts)

## verification command behavior

the extension selects the verification command when the request binds its repository. when verification is enabled and a command is configured, the extension runs it in the request's repository root if it observes changed files or an assistant or subagent report claims tests passed. setting or clearing a command applies to new requests in the current session, not to an open request that has already selected its command. other sessions load the change when they restart or update a setting.

behavior:

- execution: the configured program starts directly, without a shell, in a detached process group. the program is still trusted to test the request's root; it can change directories or take arguments such as `-C`.
- timeout: 15 minutes; kills the whole process group and waits for it to close.
- output capture: the last 64 kib per stream; large successful output does not fail verification.
- standard input: closed.
- `/gates verify` refuses shell syntax before saving. an invalid command set directly in the config file produces a warning-only `verify_command_failed` with a refusal reason before any process starts, as does a program that cannot start, such as one not found on `PATH`. a nonzero exit or a timeout produces `verify_command_failed` that says which one happened, with output details (up to the last 20 lines), and blocks at med and hi. a successful exit does not count if the tree fingerprint differs before and after the run; that also blocks, with the run's output attached the same way. a run that printed nothing says so instead of showing an output block.
- only passing results at an unchanged tree are cached, within the same request.
- the cache key changes with the git tree state, including untracked status and each changed file's mode as git records it (symlink, executable, or plain); the executable bit counts only while `core.fileMode` is on. a symlink counts by its link text, as git records it, not by what it points to.
- in a bound repository, the key also covers the files outside it that the request first-touched, so a change to one of them needs a new run.
- git fingerprint errors are logged once per request within one session process, and the fingerprint stays unknown. a fresh process that resumes the request can log the error again. a watched-file fingerprint read error produces `repo_state_unreadable` at stop. fix the repository or file access and retry.
- failures are not cached; the command is checked again after a continuation.
- only a passing gate-run verification at the current tree backs a “tests passed” claim. a manual test run does not count.

while the request remains current, each verification attempt records the same receipt in the request journal's `verify` entry and the ledger's `gate_eval` row: `verify_id`, `root`, `tree_key` (the fingerprint before the command), `command`, and `passed`. join the two records by `verify_id`; both report the same `passed` or `failed` outcome. older journal entries with `verify_id`, `outcome`, and `tree_fingerprint` remain readable.

the plugin does not guess a default test command. when med or hi sees changed files and the request has no repository command, it emits a `no_verify_command` warning.

source: [verification execution](../gate-checker/commands.ts), [verification cache](../gate-checker/extension.ts), [level display](../gate-checker/policy.ts)

## complexity command behavior

when changed files exist and a complexity command is configured, the extension appends each changed path verbatim as a separate argument and starts the program directly in the repository root, or the current working directory in no-git mode. shell-syntax restrictions apply only to the configured command, not to the paths. the gate does not insert an option separator; if the program supports `--`, put it at the end of `complexityCmd` to keep paths starting with `-` from being parsed as options.

the command runs asynchronously in a detached process group, with the same 15-minute group-killing timeout, last 64 kib captured per stream, and closed standard input as verification. a json array of linter reports in the captured output is reduced to its messages; other output uses the last 20 lines. a refused command, reported findings, a nonzero exit, a timeout, or an execution error produce warning-only `complexity_check_failed`. the complexity command never forces a continuation at any engagement level.

source: [complexity execution and output parsing](../gate-checker/commands.ts), [level policy](../gate-checker/policy.ts)

## commit routing

the canonical agent directory is `PI_CODING_AGENT_DIR` when set, otherwise
`~/.omp/agent`. when the git-commit skill exists:

```text
<agent-dir>/skills/git-commit/SKILL.md
```

the extension checks for this file once at startup. while gates are enabled, a bash call matching a raw `git commit`, including `git commit --amend`, is blocked before execution. routing uses the same predicate as replay; it recognizes forms with `command`, `VAR=value` prefixes, and Git global options such as `-C <dir>` and `-c <key>=<value>`. the block reason names the replacement, the eval `commit` namespace:

```text
d = await commit.draft()
await d.commit('<type(scope): message>')
```

the draft selects only the lines the agent and its subagents wrote, and commits them through a private index. the extension never rewrites the shell command, so operators such as `||` and flags such as `-a` or `-F` cannot silently change meaning. the block grants no publication authority; a push still needs niko's express permission.

source: [commit routing implementation](../gate-checker/extension.ts), [raw commit predicate and limits](../gate-checker/rules/commit.ts)

## subagent contract

while gates are enabled, the extension adds instructions to each child agent's system prompt asking for a changed-file manifest, which the gate checks against the diff, and naming the optional `record_frustration` log. the instructions do not restate the rules on forbidden markers, test claims, or raw commits: those checks give their own specific feedback when one fires.

### prose report form

```text
<changed-files>
src/example.ts
test/example.test.ts
</changed-files>
```

for read-only work, use an empty block:

```text
<changed-files>
</changed-files>
```

### json report form

```json
{
  "verdict": "pass",
  "changed_files": []
}
```

accepted manifest keys are `changed`, `changedFiles`, `changed_files`, and `manifest`. `null` and an empty array both mean that the subagent changed no files.

subagent adjudication starts only when the parent response refers to delegated or reviewed work. if the parent does not rely on a subagent report, parent claims and the actual diff still receive normal checks. each report is judged once per request, including across forced continuations.

the extension collects provenance from native `task` result details and child message events. it can read a text manifest inside an identified child's report, but the outer `task` result text never supplies provenance. if neither native source supplied a record, the four subagent citation rules have no report to check; parent claims and the diff are still checked. use native task evidence or verify the work yourself before relying on a report. a finished child's lifecycle event only triggers stale-lease recovery for that child session. the extension does not register or replace `task`.

source: [subagent injection](../gate-checker/host.ts), [subagent claim checks](../gate-checker/rules/subagent.ts), [manifest parser and subagent instructions](../gate-checker/provenance.ts)

## scratchpad records

friction capture is optional. the `record_frustration` tool appends a record when an agent wants to log friction; no gate checks whether a session has one.

### storage and required caller fields

normal storage is jsonl with append-only records and bounded rotation:

```text
~/.omp/gate-checker/frustrations.jsonl
```

before an append would exceed 16 mib, the current file rotates to `.1`, replacing the older generation; a single oversized record may exceed the limit. set `OMP_GATE_FRUSTRATIONS` before the session to relocate it. call the native `record_frustration` tool with:

| field | requirement |
|---|---|
| `agent_id` | nonempty assigned main or subagent id |
| `primary_goal` | nonempty assigned goal |
| `complaint` | nonempty description of friction, or exactly `none` for type `none` |
| `type` | one accepted taxonomy type |
| `severity` | one accepted taxonomy severity; type `none` requires `low` |
| `evidence` | valid `gate`, `snapshot`, or `command` evidence for real friction; may be empty for type `none` |

the server derives `session_file` and `session_id` from the calling session and assigns `request_id` as server-local diagnostic metadata. caller input cannot select or override these fields or `source`. tool records carry `source: "agent"`. stats also count `auto` records written by earlier versions and classify every other source value as `legacy`.

### taxonomy

fixed types are `tooling`, `environment`, `requirements`, `workflow`, `test`, `dependency`, `performance`, `other`, and `none`. fixed severities are `low`, `medium`, `high`, and `blocker`.

a project can add, but cannot remove, values in `.omp/gates-frustrations.json`:

```json
{
  "types": ["domain"],
  "severities": ["notice"]
}
```

the extension loads this file from the git repository root. without a git root, it resolves it from `ctx.cwd`, the active request working directory. an unreadable file or invalid json object fails `record_frustration` validation. `stats` exits with status 2 if it encounters that error while reading stored frustration records. fix the file or remove it to use the fixed taxonomy, then retry.

### clean self-certification

a friction-free session can record that outcome. submit:

```json
{
  "agent_id": "main",
  "primary_goal": "complete the active request",
  "complaint": "none",
  "type": "none",
  "severity": "low",
  "evidence": []
}
```

for type `none`, the extension ignores caller evidence and injects exactly one trusted `clean_turn` gate entry. stored validation enforces complaint `none`, severity `low`, and that trusted evidence shape.

if a `none` record follows any failed tool result or a continuation forced by another blocking rule, the record remains valid and the ledger receives `clean_under_errors`. this event is telemetry only; it never re-prompts the agent.

source: [scratchpad tool](../gate-checker/host.ts), [record validation and taxonomy](../gate-checker/frustrations.ts)

## command-line tools

`omp plugin install` and `omp plugin link` register omp extensions only. they do
not install shell commands.

to install the published shell commands, run:

```sh
bun add --global nikos-agent-stack@4.0.0
```

to register shell commands from a local checkout, run `bun link` from the
repository root:

```sh
bun link
```

prepend the bun global bin directory to your path in the current shell before
running the bare commands:

```sh
export PATH="$(bun pm bin -g):$PATH"
```

both installations provide the gate cli and `omnipotence`. run them from any
directory:

```sh
gate-checker <command>
omnipotence --help
```

supported `gate-checker` commands are `audit`, `cutover`, `lease`, `replay`, and `stats`. an
unknown command prints the usage summary. terra advisor setup is separate: the `nikos-advisor install`
command and the `/advisor-install` slash command. see the [advisor role user guide](advisor-role-user-guide.md)
for what terra does.

from a repository checkout, `bun run gate-checker/bin.ts <command>` runs
the same interface without a global install or link.

### cutover

```sh
gate-checker cutover \
  --cwd . \
  --base @~1 \
  --markers .omp/gates-markers.txt
```

options:

| option | default | meaning |
|---|---|---|
| `--cwd <dir>` | `.` | repository to inspect |
| `--base <ref>` | `HEAD~1` | baseline for committed additions |
| `--markers <file>` | project marker file | explicit extra-marker file |

options that take a value also accept `--key=value`, for example `--base=HEAD~1`. empty values are rejected. flags such as `--json`, `--stale-only`, and `--force` take no value.

cutover scans:

- committed additions between the base and the current commit.
- unstaged additions.
- staged additions.
- non-ignored untracked files, with their text content read as added lines; oversized text fails scope collection.

cutover resolves the request scope for these paths and uses the same fail-closed untracked-file limits. an explicit base must resolve to a commit. only an omitted `--base` with an unavailable `HEAD~1` falls back to the root commit, as in a one-commit repository. for an invalid base, supply a valid commit ref; for another git failure, fix the reported problem before retrying. the explicit marker file still extends the default marker list.

exit codes:

- `0`: no forbidden marker found.
- `1`: findings printed to standard output.
- `2`: unknown command, unavailable baseline, or scope collection failure.

source: [cutover cli](../gate-checker/cli.ts)

### replay

Run `gate-checker replay <rule> [--cases <file>]` to compare the current rule with historical transcript cases. The default case file is `cases/<rule>.jsonl` under `OMP_GATE_REPLAY` or `~/.omp/gate-checker/replay`. Exit `0` means all cases matched and the rule's record was published. Exit `1` means a case did not match, could not be evaluated, or the record could not be updated. A failed evaluation removes any existing record for that rule. Exit `2` means invalid usage or an unusable case file.

a successful replay also needs at least one caught case and one allowed case. replay currently supports `raw_commit` and `ncm_admit`; these are tool-call rules, not stop-time families. the CLI does not yet produce records for the stop-time families listed under `blocks only after replay`.

a record names the hash of its predicate's source file: `gate-checker/rules/commit.ts` for `raw_commit` and `n-code-mode/ncm.ts` for `ncm_admit`. when that file changes, the record stops counting until the rule is replayed again.

source: [replay runner and record publication](../gate-checker/replay.ts), [replay predicates](../gate-checker/rules/index.ts)

### stats

human-readable report:

```sh
gate-checker stats
```

json report:

```sh
gate-checker stats --json
```

alternate ledger:

```sh
gate-checker stats \
  --ledger /path/to/ledger.jsonl
```

stats cover the current ledger and frustrations files plus each retained `.1` generation, not all-time history. they include valid record count, skipped malformed ledger lines, continuation chains, resolved chains, cap hits, cap-hit rate, forced retries, inline flags, low: no git runs, counts by rule, `clean_under_errors`, and frustration counts by type and source (`agent`, `auto`, or `legacy`). `--json` returns the ledger path, record count, every ledger summary field including `malformedLines`, `clean_under_errors`, and a nested `frustrations` object with its record count, `byType`, and `bySource` maps.

source: [stats cli](../gate-checker/cli.ts), [ledger aggregation](../gate-checker/ledger.ts), [scratchpad reader](../gate-checker/frustrations.ts)

### lease

inspect a cooperative worktree operation lease:

```sh
gate-checker lease status [--cwd path] [--json]
```

the text result identifies the holder's agent, session, request, tool call and name, target, pid, age, heartbeat age, fence, relation, and a safe status command. that command runs the package's own `gate-checker/bin.ts` through `bun`, so it works on an omp plugin install that has no `gate-checker` shell command. an unproven relation is reported as `unknown`.

recover a lease through the cli rather than deleting lease directories by hand:

```sh
gate-checker lease release [--cwd path] --stale-only
gate-checker lease release [--cwd path] --force \
  --owner-id id --tool-call-id id --reason text
```

`--stale-only` uses the 30000 ms stale policy and needs no owner or tool-call identity. `--force` requires the exact current owner id, tool-call id, and a reason; it refuses an identity mismatch. an agent must obtain direct user authorization before it uses `--force`. each successful manual release records `lease_manual_release` in the existing ledger; if that ledger write fails, the command prints the error to stderr, still reports the release, and exits 0.

the extension lease is enabled at startup by default and applies only while gates are enabled. it uses the canonical git common directory plus the worktree root, so linked worktrees do not share one operation slot. it acquires the lease in the `tool_call` hook for one `write`, `edit`, or destructive `bash` operation. omp emits that hook for every call of a turn when it prepares the arguments, before its approval gate and before queued calls run, and calls of the same turn share the first call's lease. a `bash` call is destructive when `rm`, `rmdir`, `unlink`, or `mv` appears as a word in its command, also after a quote, backslash, or path, which covers `git rm`, `git mv`, `xargs rm`, `find -exec /bin/rm`, and `sh -c 'rm …'`; every other `bash` call, `task`, read-only tools, `xd://` device writes, and targets outside the bound worktree hold no lease. the gate does not re-register the builtin tools: overriding `write` would disable omp's `xd://` offload of rarely-used tool schemas.

a destructive `bash` call that begins with `cd` to a literal path of an existing folder outside the checkout takes no lease on it, but the checkout stays leased when that folder contains it or when the rest of the command names its path or uses `~`, `HOME`, `OLDPWD`, `..`, another `cd` or `pushd`, or a `-C` option.

the default acquisition wait is 5000 ms. polling uses a 50 ms interval with up to 5 ms jitter. a child that finds a fresh ancestor-session holder proceeds immediately without owning or releasing that lease. failed acquisitions clean up only their own `lease.init` when no lease record was published. lease removal first renames the directory to a unique tombstone, then deletes it. nothing renews a held lease: it becomes stale 30000 ms after acquisition, approval prompts and queued calls included, and the next contender reclaims it. a crashed holder therefore blocks nobody past 30 s, and a turn whose leased calls run longer than that can lose exclusivity. dead maintenance claimants become recoverable after a 2000 ms grace. maintenance uses an atomic winner record, exact identity rereads, and a monotonically increasing fence so a stale owner cannot release a successor.

the last sharing operation's `tool_execution_end` releases the lease. omp emits it for every prepared call: finished, moved to the background, denied at the approval prompt, blocked by another extension, or skipped by an interrupt. an acquisition that finishes after its tool end or a session reset releases the acquired lease immediately. automatic operation release retries once when it loses contention; a release that fails with an error records that error on its `lease_released` ledger event. a call whose lease state cannot be inspected is blocked with the inspection error. `/gates lease status`, `/gates lease on`, and `/gates lease off` inspect or change only the current session; an uninspectable lease shows as `current holder: unknown` followed by the error. `off` refuses while this gate instance tracks an active operation and otherwise releases only its idle lease. external editors and processes that do not use gate-aware native tools remain outside this cooperative guarantee.

if a mutation path or a session file used to check an ancestor holder cannot be resolved due to an error other than a missing path, the tool is refused with the cause instead of running without a proven lease or ancestry. repair the path or file access, then retry the tool. `/gates lease status` reports an ancestry read error as `current holder: unknown` with the cause.

source: [lease cli](../gate-checker/cli.ts), [lease records and recovery](../gate-checker/lease.ts), [tool-call lease integration](../gate-checker/mutation-lease.ts), [ledger](../gate-checker/ledger.ts)

## repository scopes and audit

the scope engine provides four read-only repository views:

- `request`: committed, staged, unstaged, and non-ignored untracked changes since a captured baseline. unchanged baseline dirt stays out.
- `uncommitted`: current staged, unstaged, and non-ignored untracked changes.
- `base`: the merge base of a supplied reference through the current commit.
- `commit`: one resolved commit against its parent.

every result includes resolved commit identifiers, normalized file states, added lines, and a sha-256 scope digest. file states include additions, modifications, deletions, renames, copies, modes, binaries, and submodules when git reports them.

run an audit without changing the repository:

```sh
gate-checker audit --kind uncommitted [--folder path] [--cwd path] [--json]
gate-checker audit --kind request --base <baseline> [--folder path] [--json]
gate-checker audit --kind base --base <ref> [--folder path] [--json]
gate-checker audit --kind commit --commit <ref> [--folder path] [--json]
```

`uncommitted` is the default kind. `request` and `base` require `--base`; `commit` requires `--commit`. `--folder` limits the immutable scope. audit prints changed files and advisory risks; `--json` returns the complete scope and risk data. audit never fetches, checks out, writes, commits, changes approval, or starts an agent. invalid kinds, missing required references, and scope errors return exit code `2`.

source: [scope resolver](../gate-checker/scope.ts), [audit cli](../gate-checker/cli.ts), [advisory risks](../gate-checker/risks.ts)

## telemetry and tuning

### ledger

normal path:

```text
~/.omp/gate-checker/ledger.jsonl
```

the ledger is best-effort jsonl with append-only records. before an append would exceed 16 mib, the current file rotates to `.1`, replacing the older generation; only those two generations are retained, and a single oversized record may exceed the limit. malformed lines, including a torn final record, are skipped and counted rather than treated as read failures. no repair is required for a torn line; use the count when interpreting totals. a failed write does not block the agent; the extension writes the error to the omp log instead. an absent generation counts as empty, but a generation that exists and cannot be read makes `stats` exit with status 2 rather than report partial totals.

every row written by the extension includes `request_id` (the open request's id, or `null` if none is open) and a non-empty `session_id` (the observing session's id, or `unknown` when the host id is unavailable). use those ids to find the row's request and session transcript; `unknown` has no transcript to join. older rows are not rewritten.

record types:

| event | purpose |
|---|---|
| `inline_flag` | records a marker found immediately after a write or edit |
| `gate_eval` | records warning, blocking, and verification outcomes |
| `clean_under_errors` | records a valid `none` claim after machine-visible friction; never blocks |
| `chain_end` | records resolved, stalemate, or cap-reached continuation chains |
| `no_git` | records no-git operation |
| `lease_manual_release` | records a successful stale-only or authorized force release |

### tuning signals

- **cap-hit rate:** fraction of continuation chains that exhausted the cap.
- **forced retries:** total blocking continuations.
- **inline flags:** marker issues found early without a full response retry.
- **clean under errors:** valid `none` records filed after failed tools or non-record blocking continuations.
- **low: no git runs:** requests that started without git evidence, recorded as `no_git_runs`.
- **rule counts:** frequent rules show where users or predicates need attention.

source: [ledger writer and aggregation](../gate-checker/ledger.ts)

## troubleshooting

### the gate commands do not appear

confirm that the plugin is installed and enabled:

```sh
omp plugin list
omp plugin doctor
```

if the plugin is present but disabled, run
`omp plugin enable nikos-agent-stack`. if `list` does not show it, install or
link it again. restart omp after any of these actions, because extension
discovery occurs at startup.

source: [declared extension entries](../package.json)

### the gate-checker command is not found

`gate-checker` is on your path only after `bun add --global
nikos-agent-stack@4.0.0` or `bun link` in a checkout; `omp plugin install` alone
does not add it. ensure the directory reported by `bun pm bin -g` is on your
path. lease messages print a `bun …/gate-checker/bin.ts` command that works
without it, and from a checkout `bun run gate-checker/bin.ts <command>` does the
same. release 3.0.0 named this command `nikos-gates`; a `nikos-gates` link left
by that release points at a removed file, so delete it.

source: [declared executable](../package.json), [cli entry point](../gate-checker/bin.ts)

### a level change does not take effect

slash level changes apply live and read the file before saving. if the config is unreadable, the command reports the error and leaves the level unchanged. an environment setting takes effect on startup only when the persisted config does not take precedence.

source: [configuration precedence](../gate-checker/config.ts)

### hi reports no verification command

hi does not invent a test command. with changed files and no configured repository command, med and hi report a `no_verify_command` warning; it never forces a continuation. in the repository, set a command with `/gates verify bun test` or name the program that verifies your project.

source: [high-level description](../gate-checker/policy.ts), [no-verify-command check](../gate-checker/extension.ts)

### a test-success statement is rejected

configure a verification command with `/gates verify` or remove the claim. only the gate's own passing verification for the current tree counts; a manual run or a subagent report is not gate verification.

source: [test claim check](../gate-checker/rules/citation.ts), [verification cache](../gate-checker/extension.ts)

### a subagent manifest fails

check all of these conditions:

- the report ends with a complete `<changed-files>` block or uses a supported json key.
- every listed path exists in the request diff.
- a read-only report uses an empty manifest.
- the parent gate verified the current tree before the parent repeated a test-success claim.

source: [manifest and subagent claim checks](../gate-checker/rules/subagent.ts), [manifest parser](../gate-checker/provenance.ts)

### a pre-existing marker blocks delivery

normal git mode checks added lines only. if an untouched pre-existing marker appears in a finding, confirm that the baseline was captured before the request and that the file was not rewritten wholesale. `write` treats the complete replacement body as authored by that call for inline feedback.

source: [added-line derivation](../gate-checker/scope.ts), [whole-file write handling](../gate-checker/evidence.ts)

### a response is released with unresolved failures

inspect the status and ledger. the plugin releases when:

- the same blocking failure repeats after a forced continuation, which records `stalemate`. for verification, the same failure means the same command, tree, and kind of failure.
- changing blocking failures exceed three forced continuations, which records `continuation_cap`.

source: [runaway protection](../gate-checker/extension.ts)

### hi blocks on a dirty tree

commit all tracked staged and unstaged changes. untracked files do not fail the commit gate. if the request must not create a commit, use med instead of hi.

source: [commit policy](../gate-checker/policy.ts), [clean-tree predicate](../gate-checker/commands.ts)

### raw git commit is not blocked

confirm that the git-commit skill exists at `skills/git-commit/SKILL.md` under `PI_CODING_AGENT_DIR` when set, otherwise under `~/.omp/agent/`. routing is disabled when the skill is absent or the active level is off. `--amend` is not exempt.

source: [commit routing activation](../gate-checker/extension.ts)

### the plugin reports low: no git

the current tool context does not identify a git repository. the plugin still
watches `write` and `edit` paths. the first later tool call with a repository
`cwd` or path binds that repository automatically. until then, the plugin cannot
run verification, enforce commits, or prove changes made outside watched hooks.

source: [baseline and automatic repository binding](../gate-checker/scope.ts), [binding on tool activity](../gate-checker/extension.ts)
