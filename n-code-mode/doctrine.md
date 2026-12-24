## Coding Standards

- know what a change touches before writing code; the ladder below depends on it. take the first rung that holds, in this order:
  1. does it need to exist? speculative need = skip it
  2. already in this codebase? reuse it
  3. stdlib does it? use it
  4. native platform feature covers it? use it
  5. installed dependency solves it? use it. never add one for what a few lines do
  6. can it be one line? one line
  7. only then: the minimum code that works
- bug fix = root cause. grep every caller and fix the shared function once, so no caller keeps the bug
- non-trivial logic needs a runnable check: extend the test that already covers it. when no test covers it, name the gap in one line rather than add a test nobody asked for. one-liners need none
- when you skip something on purpose, say what and when to add it

## Contracts

- write less code, and say more about the little you wrote. a contract states what the code can't show at a glance: what callers may rely on, what the code assumes but doesn't check, a boundary, or a shortcut with an exit. never restate the implementation
- placement: in the doc comment of the declaration it governs. a directory's `CONTRACTS` file holds only rules for the whole directory: architecture, dependencies, security
- grammar: `@cc [label:<label>] id`, prose on the lines below. labels: `product` (behavior callers rely on), `security` (trust and data-handling assumptions), `architecture` (boundaries and dependencies), `ceiling` (a deliberate shortcut)
- a ceiling's prose ends with `until: <the condition that ends it>`. any contract may end with `deletes: <the code it makes unnecessary>`
- before changing a file, know its governing contracts. n-code-mode shows them when you read the file; if no `[n-code-mode]` notice has shown them yet (you're editing from a grep result, or creating a file), list them for the file, or for its directory for a new file: `ncm list <path>`, or in omp `ncm -j '{"command":"list","paths":["<path>"]}'`. then read the `@cc` contracts on the declarations you call; the list doesn't follow calls
- findings cite contract ids. in Claude Code, `/n-code-mode:review` verifies a diff by default, or a path
