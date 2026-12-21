# n-code-mode user guide

n-code-mode is an OMP extension, a Claude Code plugin, and a command-line checker shipped inside the `nikos-agent-stack` repository. it follows this contract admission rule:

> write less code, and say more about the little you wrote. a contract states what the code can't show at a glance: what callers may rely on, what the code assumes but doesn't check, a boundary, or a shortcut with an exit. never restate the implementation.

it ships six parts:

| part | file | what it does |
| --- | --- | --- |
| OMP extension | `n-code-mode/index.ts` | appends the coding standards at `before_agent_start`, plus the contract rules in a repository that uses contracts; registers a read-only `ncm` tool; appends findings to successful edit/write results; and shows a file's governing contracts once per session, on its first read or edit |
| doctrine | `n-code-mode/doctrine.md` | the coding standards and the contract rules; OMP injects the standards everywhere and the contract rules where contracts are in use, Claude Code wires it manually |
| checker | `n-code-mode/ncm.ts` | `ncm check` validates `@cc` blocks; `ncm list` shows governing contracts; `ncm ledger` lists ceilings |
| Claude Code hooks | `n-code-mode/hooks/hooks.json`, `turn-start.ts`, and `stop.ts` | record the turn's starting commit and block a stop when changed files contain contract findings |
| review skill | `n-code-mode/skills/review/SKILL.md` | separate Claude Code pass over a diff or path: deletions, contract violations, contracts to kill, and the ledger |
| contracts | `n-code-mode/ncm.ts`, `index.ts`, `hooks/stop.ts` | the plugin's own `@cc` contracts, checked by `ncm check` |

The OMP extension injects doctrine, offers a read-only `ncm` tool, and appends read and edit/write notices; the Claude Code plugin registers `UserPromptSubmit` and `Stop` hooks instead. Claude Code loads the same doctrine from manually wired user memory. both hosts carry the same text; only OMP limits the contract rules to repositories that use contracts. the review skill is Claude Code only.

## install

### OMP extension

For the published package, install the OMP extension:

```sh
omp plugin install nikos-agent-stack@4.0.0
```

Start a new OMP session after installing or updating. `n-code-mode/index.ts` activates automatically at `before_agent_start`; there is no separate activation command. it appends the doctrine's Coding Standards section to OMP's native `systemPrompt: string[]`, and its Contracts section too when the session's repository uses contracts. the git repository holding the session's working directory uses contracts when it tracks a `CONTRACTS` file, even an empty one; or a non-markdown file that declares a contract as `ncm` parses it (an `@cc` inside a string literal does not count); or no code yet. a repository without code has no convention of its own to match, so the doctrine's convention applies. code here is any tracked text file with content except documentation and repository metadata: markdown files, dotfiles and everything in dot-directories at any depth (`.gitignore`, `.editorconfig`, `.github/**`), and license files named `LICENSE*`, `LICENCE*`, `COPYING*`, or `NOTICE*` in any case. so a repository created with a README, a license, and a `.gitignore` still gets the contract rules. a repository with code but no contract, or a working directory outside git, gets the standards alone, so the extension does not push contract annotations into a codebase that has not adopted them, such as a third-party repository you contribute to.

the decision is made once per session and kept until session start/switch/branch, so the appended text stays the same across turns and the prompt cache holds. one event changes it mid-session: an edit or write that adds a contract to a file of the session's repository while that repository was decided to use none. the repository then uses contracts from the next agent start, so the system prompt changes once, when the repository opts in. this holds for a new, untracked file too, since the edit itself shows the contract.

it registers the `ncm` tool and appends findings plus governing contracts to successful edit/write results. if the scan or contract listing fails, the edit notice includes the reason on one line. a file outside any git work tree is the exception: nothing can be checked there, so its edit or write appends nothing; the `ncm` tool and CLI still report it when you name such a path. only git's own not-a-work-tree answer counts as outside; a repository git cannot open, such as one with a malformed `.git/config`, is still reported. in a repository that uses contracts, a successful read of a file in that repository appends the file's governing contracts in the same `[n-code-mode]` format. the file is the one OMP reports it read: the resolved path when OMP corrected the request, and each file a delimited multi-path read returned. without that report, the request path counts once selectors such as `x.ts:50-80`, `x.ts:raw`, or `x.ts:2-4:raw` are stripped. URLs, internal URIs such as `skill://`, `local://`, or `file://`, directories, and files git places in another repository (outside the session's, or nested inside it) get nothing, and a listing that fails on a read appends nothing. a symlink counts as the file it points to, so directory rules come from the real file's location.

governing contracts appear once per session per file, on whichever read or edit lists them first. a listing that found no contracts or failed does not count, so the next read or edit of that file lists it again and shows contracts added since. each extension factory owns its notice history, including in-process subagents, and session start/switch/branch starts a fresh one.

For a local checkout, from the repository root use `omp plugin link .` instead. the same link makes the extension available to the next OMP session.

### command-line checker

From the root of a clone of this repository, expose the `ncm` command next to `omnipotence` and `gate-checker`:

```sh
bun install
bun link
PATH="$(bun pm bin -g):$PATH" ncm --version
```

Without the link, run the checker directly with `bun n-code-mode/ncm.ts`.

### Claude Code plugin

Register the Claude plugin from the repository root. the plugin directory is its own marketplace:

```sh
claude plugin marketplace add ./n-code-mode
claude plugin install n-code-mode@n-code-mode
```

Installed plugins are copied into `~/.claude/plugins/cache`. after editing the repository, run `claude plugin update n-code-mode@n-code-mode` to pick up hook changes, or load the working copy for one session without installing:

```sh
claude --plugin-dir ./n-code-mode
```

`claude plugin validate n-code-mode` checks the marketplace manifest; `claude plugin validate n-code-mode/.claude-plugin/plugin.json` checks the plugin manifest.

the plugin's `UserPromptSubmit` hook records the repository's current commit for this session in the OS temp directory before Claude processes the prompt. if there is no commit yet, it records that instead. it does nothing outside a Git work tree (including inside `.git` or in a bare repository) and reports other failures without blocking the prompt.

the `Stop` hook checks tracked files that differ from that starting commit, including changes committed during the turn, plus untracked, unignored files. if the turn started before the first commit, it compares against an empty tree. if no baseline is recorded, it falls back to checking staged and unstaged changes against HEAD and untracked, unignored files, excluding commits already in HEAD.

`Stop` also exits 0 outside a Git work tree. findings, a failed repository lookup or Git listing (including an unavailable starting commit), or file inspection/scan failures make `Stop` exit 2 so Claude keeps working; only files that vanished are skipped on inspection failure. input it cannot read as JSON makes it exit 1, which Claude Code shows as a non-blocking hook error. it blocks at most once per stop cycle. `bun` must be on PATH.

## Claude Code doctrine wiring

the OMP extension already appends the doctrine at `before_agent_start`; this section is only for Claude Code. Claude Code loads doctrine through user memory, so wire both sections of `n-code-mode/doctrine.md` manually and re-paste it after changes, or keep the import below in place. a user-memory copy is not scoped: it carries the contract rules into every project. to scope it as OMP does, keep only the Coding Standards section in `~/.claude/CLAUDE.md` and paste the Contracts section into the `CLAUDE.md` of each repository that uses contracts. Claude Code has no read notice, so the doctrine's fallback tells the agent to run `ncm list` before changing a file. the review skill is Claude Code only. the two methods below were probed on Claude Code 2.1.278:

**paste it.** copy the two sections of `n-code-mode/doctrine.md` into `~/.claude/CLAUDE.md`. no dialogs, headless `-p` runs carry it, and re-pasting the doctrine when it changes is the maintenance. this is the recommended Claude wiring.

**import it.** add an import that points to your checkout's `n-code-mode/doctrine.md` (for example, `@<checkout>/n-code-mode/doctrine.md`) in `~/.claude/CLAUDE.md`. an import outside the current project directory is an external include: Claude Code asks once per project directory before loading it and records the answer in `~/.claude/.claude.json` under `hasClaudeMdExternalIncludesApproved`. a headless `-p` run in a project that has not approved it skips the import silently. use a project-local copy or paste when external-include approval is unavailable.

### Ponytail cutover and verification

Do not uninstall Ponytail as part of installation. In a fresh OMP session, inspect the effective system prompt for the n-code-mode doctrine segment; an agent answer alone cannot distinguish it from Ponytail while both are active. Once verified, disable Ponytail, start another session, and confirm the doctrine remains before uninstalling it. Both injectors may contribute guidance during the overlap, so the OMP token cost has not been measured. Claude Code doctrine wiring remains separate.

## the grammar

a contract is one `@cc` directive followed by prose. the directive is code-contracts' grammar: `@cc [key:value,...] id`, where tokens contain no whitespace, commas, colons, or brackets. n-code-mode fixes four labels; only ceilings require an ending:

| label | recommended placement | required ending | meaning |
| --- | --- | --- | --- |
| `product` | a declaration's doc comment | none | behavior callers rely on: preconditions, postconditions, invariants |
| `security` | a declaration's doc comment or directory-wide `CONTRACTS` | none | trust and data-handling assumptions |
| `architecture` | a declaration's doc comment or directory-wide `CONTRACTS` | none | boundaries and dependencies |
| `ceiling` | the shortcut's declaration doc comment | `until: <the condition that ends it>` | a deliberate shortcut with an exit |

placement is doctrine and review guidance, not a checker rule: `ncm` accepts any label in any file and does not check whether a contract sits on the declaration it governs. ids are unique across every `CONTRACTS` file in the repository, and unique per source file. put each contract in the doc comment of the declaration it governs. a directory's `CONTRACTS` file holds only rules for the whole directory: architecture, dependencies, security. on OMP the agent learns a file's directory-wide and file-local contracts from the read or edit notice. the doctrine tells it to run `ncm list` on the file (or, for a new file, its directory) when no notice has shown them yet, as when it edits from a grep result or creates a file, then to read the contracts on declarations it calls. the edit notice and the Claude Code `Stop` hook already run `ncm check` on changed files, so the doctrine does not ask the agent to run it.

the old `rule` label is gone, and so is the 12-contract cap per `CONTRACTS` file. a `[label:rule]` contract now reports a label finding; relabel it `product`, `security`, or `architecture`.

a directory-wide security contract in a `CONTRACTS` file:

```text
@cc [label:security] untrusted-webhook-input
webhook payloads under this directory are untrusted until validated at the HTTP boundary.
```

a ceiling in python, c#, typescript, and html. the checker reads comment text in these forms: lines that start with `//`, `///`, `//!`, `#` or `--`, and blocks that start a line with `/*`, `/**`, `/*!`, `<!--`, `"""`, `'''`, or jsx's `{/*` when the comment is alone in its braces. a contract in any other form, such as a comment after code on the same line, a `;` or `%` comment, or a python `r"""` string, is not seen:

```python
# @cc [label:ceiling] all-pairs-dedup
# all-pairs comparison over block ids.
# until: more than ~5,000 blocks. then banded lsh.
```

```csharp
// @cc [label:ceiling] single-series
// assumes BarsArray[0] only.
// until: a second data series is added; then guard on BarsInProgress.
```

```typescript
/**
 * @cc [label:product] trusted-caller
 * callers pass a non-empty array of validated names; returns the first name unchanged.
 */
export function firstName(names: string[]): string {
  return names[0];
}
```

`deletes: <the code it makes unnecessary>` is optional on every label; place it before the required final `until:` on a ceiling.

```html
<!-- @cc [label:ceiling] fake-submit
the demo status fakes success.
until: a backend exists. -->
```

## ncm

the standalone cli accepts:

```text
ncm check [path...]    validate every @cc block under each path (default: the current directory)
ncm list <path>...     list contracts governing each path (one or more paths required)
ncm ledger [path...]   list every ceiling under each path with its until: condition (default: the current directory)
```

the OMP `ncm` tool requires a non-empty `paths` array for every command, including `check` and `ledger`; use `["."]` for the current directory. a missing or invalid scope is refused with an example:

```json
{"command":"check","paths":["."]}
{"command":"ledger","paths":["src","tests"]}
{"command":"list","paths":["src/file.ts"]}
```

`check` and `ledger` scan each target in order, including targets in different repositories, and print a result line per target when paths are explicit. `check` prints each finding as `<file>:<line>: <message>`, followed by `ncm: <target>: <N> findings in <F> files`, or `ncm: clean. <target>: <C> contracts in <F> files (<K> ceilings)` when clean. `ledger` prints each ceiling as `<file>:<line>\t<id>\tuntil: <condition>`, followed by `ncm: <target>: <N> ceilings in <F> files`; it uses `(missing)` when a ceiling has no trailer. with no cli path, the result line omits the target. `list` prints one `<file>:<line>\t<label or ->\t<id>\t<prose>` line per contract (non-empty prose lines joined with spaces), sorted by file and line and deduplicated across the requested paths. it then prints `ncm: <N> contracts apply to <M> paths`; it does not follow calls. paths print relative to their repository root.

the cli exits 0 on a clean check or successful list or ledger, 1 when a check finds violations, and 2 for a usage or environment error, including any target that could not be scanned; scan errors take precedence over findings and other targets are still visited. `list` without a path or with paths from more than one repository exits 2. `--help` and `--version` exit 0. the tool reports exit 2 as an error.

`check` reports:

- an invalid directive
- a missing label or a label other than `product`, `security`, `architecture`, or `ceiling`
- a missing prose body; a ceiling's `until:` line alone doesn't count as one
- a ceiling without an `until:` last line; doc tags such as `@returns` may follow it
- a duplicate id inside a file, or across `CONTRACTS` files; when a scoped path contains a `CONTRACTS` file, a cross-file duplicate is reported on the in-scope side

`check` scans the text files in which `git grep --untracked` finds `@cc`, tracked and untracked but not ignored, so it needs a git repository. git skips binaries and never enters a nested repository. `check` skips markdown examples; `list` includes directory-wide `CONTRACTS` but skips a markdown file's own examples. `ncm` does not judge prose or verify that code complies; the review skill does that. the exported `scan` and `runCli` functions are async and accept an optional `AbortSignal`; cancellation rejects rather than returning findings or a CLI status. the OMP `ncm` tool forwards its abort signal, and each checker git call has a 10 s timeout.

source: [async checker and git deadline](../n-code-mode/ncm.ts#L203-L214), [contract detection](../n-code-mode/ncm.ts#L306-L360), [scan](../n-code-mode/ncm.ts#L370-L375), [cli cancellation](../n-code-mode/ncm.ts#L605-L634), [doctrine scoping, tool, and notice lifecycle](../n-code-mode/index.ts#L23-L245), [turn-start hook](../n-code-mode/hooks/turn-start.ts), [stop gate](../n-code-mode/hooks/stop.ts)

## review

```text
/n-code-mode:review
/n-code-mode:review path/to/dir
```

without a path the skill reviews the current task's changes against the branch base. with a path it audits that path in full. it runs `ncm check` first and prints the output verbatim under `ncm:`, runs `ncm list` for every touched file to read directory rules and each file's own contracts, then reads `@cc` blocks on declarations those files call (`ncm list` does not follow calls). then it reads:

1. deletions, one line each, tagged `delete:`, `stdlib:`, `native:`, `yagni:`, or `shrink:`
2. contract violations, `violates <id>` with the contract's location and evidence
3. hygiene, `kill: <id>` for a contract that restates code, claims an unreal `deletes:`, or has an unobservable ceiling exit; `expired: <id>` for a ceiling whose trigger has fired; `changed: <id> → <owners>` routes an edited or removed contract to its `owner:` names (split on `;`, diff scope only)
4. the ceiling ledger, for a path scope

it closes with `net: -<N> lines. <V> violations. <K> to kill, <E> expired, <C> changed.` or `lean and compliant. ship.` it lists and applies nothing. correctness, security, and performance belong to `/code-review`.

## what it replaces

- the OMP extension replaces manual doctrine wiring for OMP only; it does not replace the separate Claude Code review skill.
- `cc-check` from code-contracts. its `list` command cannot produce a ledger, its published package depends on pyright and a typescript language server, it pins node 24, and the repository carries no license. `ncm` keeps the directive grammar so the two formats stay compatible on the line that matters.
- any comparison with Ponytail's token cost is an estimate from a different setup, not an OMP measurement. actual OMP cost depends on prompt serialization and the active model; measure it in your own environment if it matters.
- Ponytail's `review`, `audit`, and `debt` skills are still a separate concern; n-code-mode's Claude review skill consolidates that review workflow with a scope argument.

## boundaries

- `ncm` validates form, not truth. a contract can be well-formed and wrong.
- `owner` is review metadata for changed or removed contracts; `notify` is accepted metadata but has no behavior.
- scan time follows the size of the untracked tree, because `--untracked` walks it. a repository carrying hundreds of thousands of unignored scratch files takes about a minute; ignore the scratch tree or pass the directory you are reviewing as the path. a path that holds a `CONTRACTS` file walks the tree a second time to find every other `CONTRACTS` file, so its ids stay unique repository-wide. the Claude Code Stop hook lists changed files on every stop, which walks the untracked tree once, then checks each changed file on its own; a changed `CONTRACTS` file adds that second walk, so a collision it causes is reported on it even when the other file is unchanged.
- contract detection runs once per session: a tracked `CONTRACTS` file decides it at once; otherwise `git grep` lists the tracked text files that mention `@cc`, and `ncm`'s parser reads them until one declares a contract; otherwise a last `git grep` looks for any tracked code file, as defined above, and stops at the first. these searches never enter submodules and do not depend on `grep.patternType` or `color.grep`, whatever the repository's git config says. a failed or timed-out detection counts as no contracts.
- `list` works per file and directory, not per declaration, and does not follow calls.
- ceiling comments must be a comment block on their own: the directive line and its prose, ending at the first non-comment or blank comment line.
- there is no off command. disable the n-code-mode OMP extension only when you intend to remove its doctrine, `ncm` tool, and read and edit notices. In Claude Code, say so in the conversation when a task should skip the ladder.
