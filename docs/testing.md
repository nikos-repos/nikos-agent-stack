# Testing

How this repo is tested, and how a change is verified before it is committed. The practices come from three sources: a prune of a suite down to tests that guard behavior, the Claude Code team's verification practices ([Addy Osmani, "How the Claude Code team thinks about verification"](https://x.com/addyosmani/status/2122590683055993308)) and [interfere-inc/landmines](https://github.com/interfere-inc/landmines). Where code enforces a rule, the rule names the check.

Each source file's owning test file is listed in `docs/test-map.md`. The `scenarios/` tests (`s1` to `s10`) drive the manifest's extensions and bins end to end through the host double in `scenarios/host.ts`. The rules below govern every test, and the checks they name already run.

## The rule

A test guards behavior a caller relies on. It changes only when that behavior changes, and it fails only when that behavior regresses. Everything below follows from this.

## What a test asserts

- What a caller observes through the public surface: stdout, stderr and exit codes of the `gate-checker`, `omnipotence`, `ncm` and `nikos-advisor` CLIs, what each omp extension returns to the host from its hooks, tools and commands, the values `omnipotence/api.ts` returns, and finding and error codes such as `verify_command_failed`. Callers branch on error codes, so codes are behavior; free-text wording is behavior only where a contract, a UI or an automated client parses it.
- Literal expected values (`80`, `"PRIORITY_1"`, `-15`), never values recomputed with the code under test (`CONFIG["penalties"][label]`, `pick_contact(...)`): a recomputed value passes when the code is wrong.
- Never private attributes or raw storage that a public read covers, internal call order or which helper ran, wording nobody parses, that a removed thing is gone, or what the framework, schema library or type system already guarantees.
- One guard per behavior, in the test file that owns the module (`docs/test-map.md`). Delete a copy in another file only after confirming the owner's copy is itself anchored to behavior.

## Pruning

- Delete a test that depends on the past (code that no longer exists), on nothing (no change to the code can make it fail) or on the implementation (it changes whenever the code does), and delete duplicates.
- When a test also covers behavior something relies on, rewrite it against that behavior. Never delete the only guard of a relied-on behavior: replace it in the same change.
- Prove a replacement guard of a race or a fault by breaking the product in a throwaway mutation and watching it fail. Example: a test that two writers never claim the same resource must fail when the conflict check and the write run in separate transactions.
- Delete production code that existed only for the tests you removed, such as a branch kept so a test double with a missing argument still fit.

## Doubles stop at the boundary

- Allowed: subprocesses (`git`, the configured verify and complexity commands), the omp host API an extension is handed, network sockets and DNS, the clock and timers, randomness and UUIDs, and process inputs (env, argv, the home directory, pids); also config values, fake classes the test file defines, and observation-only spies (they record, never replace). `landmines.mjs`, which `bun run lint` runs in place of `oxlint`, names the allowed targets.
- Not allowed: patching the repo's own functions. Build the state through public calls, move the fake clock, or inject at a boundary seam: double the subprocess runner rather than the class that calls it; double DNS resolution rather than the URL validator. `landmines.mjs` counts `spyOn(...).mockImplementation` but not `bun:test`'s `mock.module` (probed with `@interfere/landmines` 0.3.1), so for `mock.module` this is a review rule.
- A fault (a write that fails mid-transaction, to prove rollback) or an interleaving no public input can produce may keep its patch. The landmines allow list (`landmines.allow` in `package.json`, checked by `landmines.mjs`) holds each file's exact remaining count. The check fails when a file has more than its count, and also when it has fewer, so the count only goes down.
- Never move a patch to a lower or exempt layer to escape the count. The omnipotence SQLite database (`omnipotence/store/`) and the gate-checker state files under `~/.omp/gate-checker` (config, ledger, frustrations, replay records) are the app's own store, not a boundary.
- The suite is offline. `offline.mjs`, preloaded into every `bun test` run by `bunfig.toml`, fails any test that opens a `node:net` or `node:tls` connection or calls a `node:dns` lookup off the machine. Under Bun it does not see `fetch`, `node:http`, `Bun.connect` or `Bun.dns` (probed on Bun 1.3.14), so for those the rule is a review rule: answer them with a double at the boundary. No test reaches a real account, provider or live data.
- Every test runs in its own workspace. Default config points at live state under the home directory, so `test-workspace.ts`, the second preload, gives each test a fresh temp directory (`workspace`) and points `OMNIPOTENCE_DB`, `OMNIPOTENCE_BLUEPRINTS`, `OMP_GATE_CONFIG`, `OMP_GATE_LEDGER`, `OMP_GATE_FRUSTRATIONS`, `OMP_GATE_REPLAY`, `PI_CODING_AGENT_DIR` and `TMPDIR` into it. `.env.test` keeps git off the user's config from launch, and the preload refuses to load without it or under a git hook's `GIT_DIR`. Three rules follow, because a child process sees only the launch environment unless it is handed more:
  - Run `bun test` from the repo root.
  - Spawn every child with `env: process.env`.
  - Hand the product only directories under `workspace`, and `git init` the ones it treats as a repository. A state path with no variable in `test-workspace.ts` still resolves under the real home; add the variable before testing the code that reads it.

## Time, races and flakes

- No fixed sleeps, no loops that poll the clock, no reruns, no raised timeouts. `landmines.mjs` counts sleeps, clock polls and flake masking and refuses rerun plugins. Instead, wait on the event itself or move the fake clock.
- Force a race with explicit handshakes (events, barriers, deferred promises) at the point that matters, never by widening a window with a sleep.
- Order by identity, not wall-clock time. Stored timestamps often mix precisions, and VM and container clocks can step backwards. Compare ids, row ids or event ids, and give sorted output a fixed tie-break.
- A flaky test is a bug in the product or in the test:
  - Reproduce it with a bounded loop: 50 standalone runs, then the whole file.
  - Name the source of nondeterminism and fix it where it lives.
  - Never rerun until green, and never add a sleep, a retry or a wider tolerance.
  - With no reproduction and no cause, report the evidence. Deleting the test needs a written reason Niko approves.
- Keep the suite fast enough to run on every change: under 30 s. Before changing a slow test, measure how much of its time is sleeping and how much is work. If storage commits dominate, point the temp dir at RAM (`TMPDIR=/dev/shm` on Linux) in `bun run verify`.

## Old data and privacy

- A storage change proves old data still loads: build the old table or payload, then run the new code on it. Anything stored before a change (a lease, a row, a payload) keeps working until it expires or is migrated.
- Fixtures are synthetic. Never commit captured pages or personal values. Outputs meant to be shared (reports, exports, logs) are checked to hold no name, email, phone, URL or quote.

## Verify a change, cheapest first

Before running checks, `bun run verify` rejects missing OMP imports and imports resolved outside this checkout's `node_modules`. Run `bun install --frozen-lockfile` in each worktree; a parent directory's packages can otherwise mask a missing install. `--rows` only inspects Git history and needs no install.

Verification then runs these steps in order and stops at the first failure:

1. `bun run check`: typecheck, lint and the `oxfmt --check` format check on the whole repo, not on the changed files (`verify.ts`, contract `whole-repo-check`). `bun run format` rewrites files in the repo's one style (`.oxfmtrc.json`: two-space indent; Markdown and YAML stay as written).
2. The test files that own the changed modules.
3. The `REVIEW.md` rows the diff triggers, read from HEAD. Do each check it prints.
4. `--full`: the whole suite, before committing.

Rules for running checks:

- Run each check once, after the edits are done. A reported failure is evidence: never rerun to confirm it or to get a green result.
- A failing check gets at most three fix rounds. Then stop and bring Niko the check, the three attempts and your current hypothesis.
- For a UI change, screenshot the changed view at desktop and mobile widths.
- Every commit body ends with the `Verified:` line `bun run verify` prints, or `Verified: none (<reason>)`. Nothing blocks a commit without it; `git log --grep='^Verified: none'` lists the unverified ones.
- No CI workflow exists yet. When one lands, it repeats lint and the full suite on every supported runtime version.

## Review

- `REVIEW.md` lists diff-triggered checks, each backed by the fixes that motivated it. Reviewers read it from the base branch. A change that edits a judge (`REVIEW.md`, `landmines.mjs` and its allow list, `verify.ts`, a CI workflow, any scoring or policy config) needs Niko; never approve your own.
- Findings cite `file:line` and carry one tag: Important, Nit or Pre-existing (pre-existing is not the author's fault). Report at most three nits. Open the summary with a count, and say "nothing to fix" plainly when that is true.
- After round two, re-review only the new diff. After three rounds on one finding, reconsider the approach.
- A review or a check is valid only for the tree it ran on. Run again on the final tree before committing.
- Not adopted, on purpose: a commit gate that blocks (the `Verified:` stamp only observes), and stacking extra reviewers.

## Writing new tests

- Write a new test only when Niko asks for one. Otherwise extend an existing test in the file that owns the module, with one check for non-trivial logic. Deeper checks nobody asked for go to `security-memo.md`.
- Add no structure check beside `landmines.mjs`.

## Keeping the rules alive

- A miss seen in two or more changes and readable from a diff becomes a `REVIEW.md` row or a check.
- `bun run verify --rows` lists `REVIEW.md` rows whose triggers no commit has touched in 90 days; delete those rows. The landmines allow list only shrinks.

## Bootstrapping the checks

For a repo starting from zero. Each step is one commit; the suite stays green throughout.

1. **Map.** Write `docs/test-map.md`: each module, its owning test file.
2. **Offline guard.** Add `offline.mjs` as the `bun test` preload. Fix or delete what it breaks.
3. **Baseline the landmines.** Add `landmines.mjs` and name the repo's boundary seams in its config. A patched class counts as a test fake only when the test file defines it and does not also import that name from the repo's own package; otherwise a fake that shadows a real class hides its patches. Paste today's counts from `--baseline` as the allow list. The suite is honest from day one without fixing anything yet.
4. **Prune.** Per owning file: classify each test as past, nothing, implementation, duplicate or behavior. Delete the first four; rewrite tests that mix in a relied-on behavior. Prove each race or fault replacement with a throwaway mutation.
5. **Ratchet.** Each removed landmine lowers its file's count in the same commit. The exact-count check forces it.
6. **Ladder.** Write `verify.ts` (run as `bun run verify`) and `REVIEW.md`; seed rows only from misses already seen twice.

|Concept|Python|JS / TS|
|---|---|---|
|Patch the repo's own code (counted)|`mock.patch`, `monkeypatch.setattr`|`jest.mock`, `vi.mock`, `spyOn(...).mockImplementation`|
|Observation-only spy (allowed)|`mock.patch(..., wraps=fn)`, `caplog`|`jest.spyOn` / `vi.spyOn` with no mock implementation|
|Fake clock|injected clock, `time-machine`, `freezegun`|`jest.useFakeTimers`, `vi.useFakeTimers`|
|Offline guard|`pytest-socket`, or an autouse fixture patching `socket.connect` and `socket.getaddrinfo`|setup file stubbing `net.Socket.prototype.connect` and `dns.lookup`/`dns.promises.lookup`; `nock.disableNetConnect()` and MSW `onUnhandledRequest: "error"` cover HTTP only, so add them on top, never instead|
|Race handshake|`threading.Event`, `threading.Barrier`|deferred promises resolved at the checkpoint|
|Rerun config to refuse|`pytest-rerunfailures`, `flaky`|`jest.retryTimes`, Vitest `retry`, Playwright `retries`|
