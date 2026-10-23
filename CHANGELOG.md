# changelog

## unreleased

### changed

- gates: the worktree mutation lease now covers only `edit`, `write`, and `bash` commands that run `rm`, `rmdir`, `unlink`, or `mv` (including `git rm`, `git mv`, and `sh -c 'rm …'`). other `bash` calls run unleased, which removes the source of nearly every lease timeout between agents in one repo. the lease drops at each call's `tool_execution_end`, so denied, blocked, skipped, and backgrounded calls release it too. nothing renews it: it goes stale 30 s after the turn's first leased call, approval prompts included, so a crashed holder stops blocking after 30 s.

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
