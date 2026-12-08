import { beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../../test-workspace.ts";
import { readTurnBaseline } from "./turn-start.ts";

type HookResult = { status: number; stdout: string; stderr: string };

function turnStart(cwd: string, session_id: string): HookResult {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "turn-start.ts")], {
    cwd: workspace,
    env: process.env,
    stdin: Buffer.from(JSON.stringify({ cwd, session_id })),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    status: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

const session = "test-turn";

const quietSuccess = { status: 0, stdout: "", stderr: "" };

describe("before the first commit", () => {
  let recorded: HookResult;
  let invalid: HookResult;
  let tooLong: HookResult;
  beforeEach(() => {
    execFileSync("git", ["init", "--quiet"], { cwd: workspace, env: process.env });
    recorded = turnStart(workspace, session);
    invalid = turnStart(workspace, `${session}/invalid`);
    tooLong = turnStart(workspace, "x".repeat(129));
  });

  test("turn-start records an unborn baseline only for a valid session and reports invalid ids", () => {
    expect(recorded).toEqual(quietSuccess);
    const root = realpathSync(workspace);
    expect(readTurnBaseline(root, session)).toBeNull();
    expect(readTurnBaseline(root, "another-turn")).toBeUndefined();
    expect(invalid).toEqual({
      status: 1,
      stdout: "",
      stderr: expect.stringContaining("invalid session_id"),
    });
    expect(tooLong).toEqual({
      status: 1,
      stdout: "",
      stderr: expect.stringContaining("invalid session_id"),
    });
  });
});

describe("outside a work tree", () => {
  let result: HookResult;
  beforeEach(() => {
    result = turnStart(workspace, session);
  });

  test("turn-start succeeds silently and records no baseline outside Git", () => {
    expect(result).toEqual(quietSuccess);
    expect(readTurnBaseline(realpathSync(workspace), session)).toBeUndefined();
  });
});
