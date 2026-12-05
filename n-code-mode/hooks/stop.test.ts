import { beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../../test-workspace.ts";

type HookResult = { status: number; stdout: string; stderr: string };

function hook(script: "stop.ts" | "turn-start.ts", input: string): HookResult {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, script)], {
    cwd: workspace,
    env: process.env,
    stdin: Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    status: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function git(cwd: string, ...args: string[]) {
  execFileSync("git", args, { cwd, env: process.env });
}

const clean = { status: 0, stdout: "", stderr: "" };

describe("changes committed during the turn", () => {
  let deletedAndIgnored: HookResult;
  let stopped: HookResult;
  let continued: HookResult;
  let noBaseline: HookResult;
  beforeEach(() => {
    const project = join(workspace, "project");
    mkdirSync(project);
    git(project, "init", "--quiet");
    mkdirSync(join(project, "sub"));
    writeFileSync(
      join(project, "sub", "CONTRACTS"),
      "@cc [label:security] shared\nUse a limited token.\n",
    );
    writeFileSync(
      join(project, "CONTRACTS"),
      "@cc [label:architecture] unique\nKeep I/O at the edge.\n",
    );
    writeFileSync(join(project, ".gitignore"), "ignored.ts\n");
    writeFileSync(join(project, "removed.ts"), "// @cc[label:product] joined\n");
    git(project, "add", ".gitignore", "CONTRACTS", "sub/CONTRACTS", "removed.ts");
    git(project, "commit", "--quiet", "-m", "Before the turn");
    const input = { cwd: project, session_id: "normal-turn" };
    expect(hook("turn-start.ts", JSON.stringify(input))).toEqual(clean);
    git(project, "rm", "--quiet", "removed.ts");
    writeFileSync(join(project, "ignored.ts"), "// @cc[label:product] joined\n");
    deletedAndIgnored = hook("stop.ts", JSON.stringify(input));
    writeFileSync(
      join(project, "CONTRACTS"),
      "@cc [label:architecture] shared\nKeep I/O at the edge.\n",
    );
    git(project, "commit", "--quiet", "-am", "During the turn");
    noBaseline = hook("stop.ts", JSON.stringify({ cwd: project }));
    writeFileSync(join(project, "new.ts"), "// @cc[label:product] joined\n");
    stopped = hook("stop.ts", JSON.stringify(input));
    continued = hook("stop.ts", JSON.stringify({ ...input, stop_hook_active: true }));
  });

  test("Stop checks committed and untracked changes against the baseline, skipping ignored and deleted files", () => {
    expect(deletedAndIgnored).toEqual(clean);
    expect(stopped).toMatchObject({ status: 2, stdout: "" });
    expect(stopped.stderr).toContain(
      "CONTRACTS:1: duplicate id shared across CONTRACTS files (also at sub/CONTRACTS:1)\n",
    );
    expect(stopped.stderr).toContain("new.ts:1: invalid @cc directive\n");
    expect(stopped.stderr).not.toMatch(/^sub\/CONTRACTS:/m);
    expect(continued).toEqual(clean);
    expect(noBaseline).toEqual(clean);
  });
});

describe("a turn that begins before the first commit", () => {
  let staged: HookResult;
  let committed: HookResult;
  beforeEach(() => {
    const project = join(workspace, "project");
    mkdirSync(project);
    git(project, "init", "--quiet");
    const input = { cwd: project, session_id: "first-turn" };
    expect(hook("turn-start.ts", JSON.stringify(input))).toEqual(clean);
    writeFileSync(join(project, "CONTRACTS"), "@cc[label:security] joined\n");
    git(project, "add", "CONTRACTS");
    writeFileSync(join(project, "new.ts"), "// @cc[label:product] joined\n");
    staged = hook("stop.ts", JSON.stringify({ cwd: project }));
    git(project, "commit", "--quiet", "-m", "First commit");
    committed = hook("stop.ts", JSON.stringify(input));
  });

  test("Stop checks staged and untracked files without a baseline and checks the first commit with an unborn baseline", () => {
    expect(staged).toMatchObject({ status: 2, stdout: "" });
    expect(staged.stderr).toContain("CONTRACTS:1: invalid @cc directive\n");
    expect(staged.stderr).toContain("new.ts:1: invalid @cc directive\n");
    expect(committed).toEqual({
      status: 2,
      stdout: "",
      stderr: expect.stringContaining("CONTRACTS:1: invalid @cc directive\n"),
    });
  });
});

describe("unusable project or input", () => {
  let outside: HookResult;
  let missing: HookResult;
  let malformed: HookResult;
  beforeEach(() => {
    outside = hook("stop.ts", JSON.stringify({ cwd: workspace }));
    missing = hook("stop.ts", JSON.stringify({ cwd: join(workspace, "missing") }));
    malformed = hook("stop.ts", "not JSON");
  });

  test("Stop is quiet outside Git, blocks failed repository discovery, and treats malformed stdin as non-blocking", () => {
    expect(outside).toEqual(clean);
    expect(missing).toEqual({
      status: 2,
      stdout: "",
      stderr: expect.stringContaining("could not find the repository"),
    });
    expect(malformed).toEqual({
      status: 1,
      stdout: "",
      stderr: expect.stringContaining("could not read its input"),
    });
  });
});
