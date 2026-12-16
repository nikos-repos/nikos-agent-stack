import { beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../test-workspace.ts";
import { repoIdentity } from "./git.ts";
import { worktreeLease } from "./lease.ts";
import { createLedger } from "./ledger.ts";

type Run = { code: number | null; stdout: string; stderr: string };
const script = join(import.meta.dir, "bin.ts");
function cli(...args: string[]): Run {
  const run = spawnSync(process.execPath, [script, ...args], {
    cwd: repo,
    env: process.env,
    encoding: "utf8",
  });
  return { code: run.status, stdout: run.stdout, stderr: run.stderr };
}
function git(...args: string[]) {
  execFileSync("git", args, { cwd: repo, env: process.env, stdio: "ignore" });
}
// kept out of this file's own added lines, where the gate would flag it.
const marker = ["TO", "DO: implement"].join("");

let repo = "";
beforeEach(() => {
  repo = join(workspace, "repo");
  mkdirSync(repo);
  git("init", "-q");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git("add", ".");
  git("commit", "-q", "-m", "initial");
  // leases and scopes live under the common dir git resolves: this test's repository, never the checkout.
  expect(repoIdentity(repo).common_dir).toBe(join(realpathSync(workspace), "repo", ".git"));
});
const holder = {
  owner_id: "owner-a",
  request_id: "request-a",
  session_id: "session-a",
  session_file: "a.jsonl",
  agent_id: null,
  tool_call_id: "call-a",
  tool_name: "write",
  target: null,
  waitMs: 0,
};

const usage = "usage: gate-checker <audit|cutover|stats|lease|replay> [options]\n";
describe.each([
  [[], 0, "stdout", "stderr", usage],
  [["bogus"], 2, "stdout", "stderr", usage],
  [
    ["stats", "--json", "yes"],
    2,
    "stderr",
    "stdout",
    "stats: Error: --json does not take a value\n",
  ],
  [
    ["replay", "not a rule"],
    2,
    "stderr",
    "stdout",
    "usage: gate-checker replay <rule> [--cases <file>]\n",
  ],
] as const)("gate-checker %p", (argv, code, stream, quiet, first) => {
  let run: Run;
  beforeEach(() => {
    run = cli(...argv);
  });
  test(`exits ${code} and opens ${stream} with its usage or error line`, () => {
    expect(run.code).toBe(code);
    expect(run[stream]).toStartWith(first);
    expect(run[quiet]).toBe("");
  });
});

describe("cutover", () => {
  let runs: Run[] = [];
  beforeEach(() => {
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src/b.ts"), `// ${marker}\n`);
    git("add", ".");
    git("commit", "-q", "-m", "stub");
    runs = [
      cli("cutover", "--cwd", repo),
      cli("cutover", "--cwd", repo, "--base", "HEAD"),
      cli("cutover", "--cwd", repo, "--base=nope"),
    ];
  });
  test("exits 1 listing markers the commits added, 0 when the base leaves none, 2 for a base that is no commit", () => {
    expect(runs.map(({ code }) => code)).toEqual([1, 0, 2]);
    expect(runs[0].stdout).toStartWith(
      "cutover gate: 1 forbidden marker(s) added\n  `src/b.ts` line 1:",
    );
    expect(runs[1].stdout).toBe("cutover gate: clean (no forbidden markers in added lines)\n");
  });
});

describe("audit", () => {
  let runs: Run[] = [];
  beforeEach(() => {
    writeFileSync(join(repo, "c.txt"), "new");
    runs = [
      cli("audit", "--cwd", repo, "--json"),
      cli("audit", "--kind", "request"),
      cli("audit", "--kind", "bogus"),
    ];
  });
  test("--json returns the uncommitted scope; a request scope without --base or an unknown kind exits 2", () => {
    expect(runs.map(({ code }) => code)).toEqual([0, 2, 2]);
    expect(JSON.parse(runs[0].stdout)).toMatchObject({
      kind: "uncommitted",
      files: [{ path: "c.txt", type: "untracked" }],
    });
    expect(runs[1].stderr).toBe("audit: request scope requires --base <ref>\n");
  });
});

describe("stats", () => {
  let run: Run;
  beforeEach(() => {
    run = cli("stats", "--json");
  });
  test("--json on empty state reports zero records and zero frustrations by source", () => {
    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      ledger: process.env.OMP_GATE_LEDGER,
      records: 0,
      clean_under_errors: 0,
      frustrations: { records: 0, byType: {}, bySource: { agent: 0, auto: 0, legacy: 0 } },
    });
  });
});

describe("lease status", () => {
  let runs: Run[] = [];
  beforeEach(() => {
    runs = [
      cli("lease", "status", "--cwd", repo),
      cli("lease", "status", "--cwd", repo, "--json"),
      cli("lease", "release", "--cwd", repo),
    ];
  });
  test("a free worktree reports free in text and json; release without a mode prints usage and exits 2", () => {
    expect(runs.map(({ code }) => code)).toEqual([0, 0, 2]);
    expect(runs[0].stdout).toBe(
      `worktree mutation lease is free; inspect with: bun '${script}' lease status --cwd '${repo}'\n`,
    );
    expect(JSON.parse(runs[1].stdout)).toMatchObject({
      status: "free",
      stale: false,
      record: null,
    });
    expect(runs[2].stderr).toStartWith(
      "usage: gate-checker lease status [--cwd <path>] [--json]\n",
    );
  });
});

describe("lease release of a fresh lease", () => {
  let runs: Record<string, Run> = {};
  beforeEach(async () => {
    await worktreeLease.acquire({ ...holder, cwd: repo });
    const force = (owner: string, call: string, ...reason: string[]) =>
      cli(
        "lease",
        "release",
        "--cwd",
        repo,
        "--force",
        "--owner-id",
        owner,
        "--tool-call-id",
        call,
        ...reason,
      );
    runs = {
      staleOnly: cli("lease", "release", "--cwd", repo, "--stale-only"),
      wrongOwner: force("owner-x", "call-a", "--reason", "manual cleanup"),
      wrongCall: force("owner-a", "call-x", "--reason", "manual cleanup"),
      noReason: force("owner-a", "call-a"),
      exactHolder: force("owner-a", "call-a", "--reason", "manual cleanup"),
      statusAfter: cli("lease", "status", "--cwd", repo, "--json"),
    };
  });
  test("stale-only, a wrong owner, a wrong tool call and a missing reason are refused; the exact holder with a reason is released and recorded", () => {
    expect(
      Object.fromEntries(Object.entries(runs).map(([name, { code }]) => [name, code])),
    ).toEqual({
      staleOnly: 1,
      wrongOwner: 1,
      wrongCall: 1,
      noReason: 2,
      exactHolder: 0,
      statusAfter: 0,
    });
    expect(runs.staleOnly.stderr).toStartWith(
      "lease release: stale-only refused; heartbeat is fresh\n",
    );
    expect(runs.wrongOwner.stderr).toStartWith("lease release: force refused; identity mismatch\n");
    expect(runs.wrongCall.stderr).toStartWith("lease release: force refused; identity mismatch\n");
    expect(runs.noReason.stderr).toStartWith(
      "usage: gate-checker lease status [--cwd <path>] [--json]\n",
    );
    expect(runs.exactHolder.stdout).toBe("lease release: released lease\n");
    expect(JSON.parse(runs.statusAfter.stdout).status).toBe("free");
    expect(createLedger(process.env).read().records).toEqual([
      expect.objectContaining({
        event: "lease_manual_release",
        mode: "force",
        reason: "manual cleanup",
        tool_call_id: "call-a",
      }),
    ]);
  });
});

describe("lease release of a stale lease", () => {
  let runs: Run[] = [];
  beforeEach(async () => {
    // a lease acquired a minute ago: its heartbeat is past the 30 s stale policy for the real-time cli.
    setSystemTime(new Date(Date.now() - 60_000));
    try {
      await worktreeLease.acquire({ ...holder, cwd: repo });
    } finally {
      setSystemTime();
    }
    runs = [
      cli("lease", "release", "--cwd", repo, "--stale-only"),
      cli("lease", "status", "--cwd", repo, "--json"),
    ];
  });
  test("stale-only releases a lease whose heartbeat is over 30 s old", () => {
    expect(runs.map(({ code }) => code)).toEqual([0, 0]);
    expect(runs[0].stdout).toBe("lease release: released stale lease\n");
    expect(JSON.parse(runs[1].stdout).status).toBe("free");
  });
});
