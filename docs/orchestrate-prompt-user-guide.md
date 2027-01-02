# orchestrate prompt user guide

the orchestrate prompt is included in the `nikos-agent-stack` package plugin. install or link the package plugin; there is no separate component install.

## install

after this commit is released, install the published package:

```sh
omp plugin install nikos-agent-stack@4.0.0
```

until then, from the root of a clone of this repository, install dependencies and link the package plugin:

```sh
bun install
omp plugin link .
```

## remove the old standalone handler

if the old local standalone extension is present, install or link the package plugin first, then remove only the old standalone handler before restarting omp. removing it before the package is installed or linked can discard the customization before the replacement is ready, while leaving both handlers in place can duplicate orchestration.

with the default agent directory, remove only the original standalone handler:

```sh
rm ~/.omp/agent/extensions/orchestrate-prompt/index.ts
```

keep `~/.omp/agent/extensions/orchestrate-prompt/prompt.md`. the path is profile-scoped through `getAgentDir`; when a profile uses another agent directory, remove the corresponding original `extensions/orchestrate-prompt/index.ts` there instead. this task does not automate migration.

restart omp once after the install or link and handler cleanup.

do not launch the harness from an omp source checkout or rebuild omp.

## edit the prompt

the editable prompt path is:

```text
~/.omp/agent/extensions/orchestrate-prompt/prompt.md
```

this is the default path; the active profile's `getAgentDir` determines the effective agent directory. when the file is missing, the extension uses its built-in bundled `orchestrate-prompt/prompt.md` template.

create a custom prompt in an editor:

```sh
mkdir -p ~/.omp/agent/extensions/orchestrate-prompt
${EDITOR:-vi} ~/.omp/agent/extensions/orchestrate-prompt/prompt.md
```

or copy the bundled template from a repository clone without overwriting an existing customization:

```sh
mkdir -p ~/.omp/agent/extensions/orchestrate-prompt
cp -n orchestrate-prompt/prompt.md ~/.omp/agent/extensions/orchestrate-prompt/prompt.md
```

use the profile's agent directory in place of the default path when `getAgentDir` resolves elsewhere.

## bundled prompt

the bundled template casts the model as the coordinator of the request: it plans the work, decides which slices go to `task` subagents, integrates their results, and verifies the finished whole. each guideline carries its reason, and the template tells the model to:

- expand every referenced plan, audit, checklist, or file list into concrete items (in `todo` when that tool is active), so the finish line covers the whole request;
- do small or tightly coupled work itself with `edit` or `write`, and dispatch a slice to a `task` subagent when its files are disjoint from every other slice's and the work outweighs writing its brief; when `task` is active but neither editing tool is, every change goes to a subagent instead, with tightly coupled changes kept in one slice and small changes folded into a related slice;
- launch independent slices together, and serialize only when one slice consumes what another produces (types, a schema, a shared module), naming that dependency in the consuming brief;
- write self-contained briefs with the target paths, the contract to keep, and observable acceptance criteria;
- let subagents run checks scoped to their own files but not formatters, because concurrent formatter runs rewrite each other's files, and leave formatting to the end of the run;
- treat subagent reports as claims to confirm against the diff and the checks, sending gaps back with the specific gap named (and fixing small gaps itself when it can edit);
- check a phase early only when the next phase consumes its output (suggesting `lsp` diagnostics when that tool is active), and verify everything else once on the finished work with the repository's own check: its configured verify command, or the check and test scripts in its manifest. with `bash`, the model runs the repository's formatter, if it has one, once over the changed files and then the check itself; with `task` but no `bash`, it gives the formatting and the check to a subagent as one final slice. a red check is fixed before the work counts as done. with neither tool, it cannot run commands, so it says in its report that the changed files were neither formatted nor checked;
- continue past a finished phase in the same turn, and stop when every requested item is done (and checked, when `bash` or `task` is active) or when it needs something only the user can provide;
- do only the requested work and report unfinished work as unfinished rather than as a "follow-up", "v1", or "MVP";
- commit only when the user asks or the repository's workflow expects it, one logical unit per commit and none while a check is red; this guideline renders only when `bash` or `task` is active.

the template adapts to the active tools so it never asks for a dispatch, an edit, or a command the model cannot carry out: the delegation guidelines render only when `task` is active, the do-it-yourself instructions only when `edit` or `write` is active, running the check, formatting, and committing only when `bash` or `task` is active, and mentions of `edit`, `write`, `lsp`, and `todo` only when those tools are active. it gives no instructions on answer shape, which stays with the user's own instructions.

## activation

the extension handles a standalone, lowercase prose `orchestrate` request when the `task` tool, `magicKeywords.enabled`, and `magicKeywords.orchestrate` are all enabled. a literal inline-code mention such as `` `orchestrate` `` does not trigger the extension.

## prompt behavior

- `prompt.md` is reread for every model request, so edits apply on the next request.
- active-tool conditionals use omp's Jinja-style syntax, e.g. `{% if "todo" in tools %}…{% endif %}`; Handlebars blocks (`{{#has …}}`) are rejected as a render error. ordinary markdown remains valid.
- on the first orchestration request, the extension checks that the renderer selects the right branch with and without `task`. a rejected or incorrect probe stops the request and adds a diagnostic to the transcript, outside model context. older ACP hosts may only show it on replay. for a linked plugin, run `bun install --frozen-lockfile` in the linked checkout and restart omp.
- a missing file uses the bundled template; an empty file or a read or render error aborts orchestration rather than silently falling back.

for example, a plain markdown prompt can provide a brief useful system notice:

```md
<system-notice>
Keep orchestration focused on the user's request.
</system-notice>
```

existing context notices are replaced without mutating saved history. notices from older requests that remain in the current context are replaced as well.
