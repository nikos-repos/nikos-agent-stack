import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../test-workspace.ts";
import type { EffectRecord } from "./contract.ts";
import { createStore } from "./store/index.ts";

interface Invocation {
  code: number;
  stdout: string;
  stderr: string;
}

function invoke(args: readonly string[]): Invocation {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "bin.ts"), ...args], {
    cwd: workspace,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function jsonOutput(result: Invocation, code: number): unknown {
  expect(result).toMatchObject({ code, stderr: "" });
  expect(result.stdout).toMatch(/^[^\n]+\n$/u);
  return JSON.parse(result.stdout);
}

type PendingEffect = Pick<EffectRecord, "id" | "runid" | "fence" | "inputhash">;

function startReview(): PendingEffect {
  const started = invoke(["run", "start", "review", "--json"]);
  const {
    data: {
      effects: [effect],
    },
  } = JSON.parse(started.stdout);
  return effect;
}

describe.each([
  [
    "prints usage with no command",
    [],
    0,
    expect.stringContaining("run start|status|events|resume|halt|list"),
    "",
  ],
  ["prints the documented version", ["--version"], 0, "1.0.0\n", ""],
  ["pretty-prints an empty run list by default", ["run", "list"], 0, '{\n  "runs": []\n}\n', ""],
  [
    "rejects a flag from another command on stderr",
    ["run", "list", "--force"],
    2,
    "",
    expect.stringMatching(/unknown flag --force[^\n]*\n$/u),
  ],
] as const)("omnipotence CLI %s", (_title, args, code, stdout, stderr) => {
  let result: Invocation;
  beforeEach(() => {
    result = invoke(args);
  });
  test("uses the expected exit code and output streams", () => {
    expect(result).toEqual({ code, stdout, stderr });
  });
});

describe.each([
  [
    "reports the absence of a session binding",
    ["session", "status", "review"],
    0,
    { sessionid: "review", run: null },
  ],
  ["lists no installed processes in a fresh workspace", ["process", "list"], 0, { processes: [] }],
  [
    "previews removing the requested blueprint version",
    ["blueprint", "remove", "review", "1.2.3", "--dry-run"],
    0,
    { action: "blueprint_remove", name: "review", version: "1.2.3" },
  ],
  [
    "previews a hook probe with parsed JSON input",
    ["--dry-run", "hook", "probe", "review", "--input", '{"request":true}'],
    0,
    { action: "hook_probe", hookid: "review", input: { request: true } },
  ],
] as const)("omnipotence CLI %s", (_title, args, code, data) => {
  let result: Invocation;
  beforeEach(() => {
    result = invoke([...args, "--json"]);
  });
  test("returns one JSON success envelope", () => {
    expect(jsonOutput(result, code)).toEqual({ ok: true, data });
  });
});

describe("omnipotence CLI previews against missing state", () => {
  let profile: Invocation;
  let repair: Invocation;
  let doctor: Invocation;
  beforeEach(() => {
    profile = invoke([
      "--dry-run",
      "profile",
      "write",
      "project",
      "--input",
      '{"schema":1}',
      "--json",
    ]);
    repair = invoke(["--dry-run", "repair", "--json"]);
    doctor = invoke(["doctor", "--json"]);
  });

  test("previews writes without creating the database and reports missing state as unhealthy doctor data", () => {
    const dbPath = join(workspace, "state", "omnipotence.sqlite");
    expect(jsonOutput(profile, 0)).toEqual({
      ok: true,
      data: { action: "profile_write", scope: "project", root: workspace, document: { schema: 1 } },
    });
    expect(jsonOutput(repair, 0)).toEqual({ ok: true, data: { action: "repair", dbpath: dbPath } });
    expect(jsonOutput(doctor, 3)).toEqual({
      ok: true,
      data: { ok: false, issues: [expect.stringContaining(dbPath)] },
    });
    expect(existsSync(dbPath)).toBe(false);
  });
});

describe.each([
  [
    "rejects a malformed effect input hash",
    ["effect", "post", "run", "effect", "--fence", "1", "--input-hash", "bad", "--status", "ok"],
    2,
    "usage_error",
    /--input-hash/u,
  ],
  [
    "rejects an internal run mode",
    ["run", "start", "review", "--mode", "resume"],
    2,
    "usage_error",
    /resume/u,
  ],
  [
    "classifies malformed JSON as validation failure",
    ["hook", "probe", "review", "--input", "{"],
    2,
    "validation_error",
    /--input: invalid json/u,
  ],
  [
    "classifies a nonexistent run as an operational error",
    ["run", "status", "missing"],
    1,
    "operational_error",
    /run missing/u,
  ],
  [
    "does not read a conflict code out of a run id",
    ["run", "status", "blocked"],
    1,
    "operational_error",
    /^run blocked does not exist$/u,
  ],
] as const)("omnipotence CLI %s", (_title, args, exit, code, message) => {
  let result: Invocation;
  beforeEach(() => {
    result = invoke([...args, "--json"]);
  });
  test("returns one JSON error envelope", () => {
    expect(jsonOutput(result, exit)).toEqual({
      ok: false,
      error: { code, message: expect.stringMatching(message) },
    });
  });
});

describe("omnipotence CLI with an installed review workflow", () => {
  beforeEach(async () => {
    const source = `
			export const process = {
				id: "review", version: "1.0.0", input: {type: "object"}, output: {type: "null"},
				async run(ctx, input) { return ctx.task(input.block ? "deny" : "review", {}); },
			};
			export const hook = {
				id: "deny", version: "1.0.0", phase: "effect_requested", timeoutms: 60000,
				async run(effect) { if (effect.key === "deny") throw new Error("policy denied"); return null; },
			};
			export const blockedHook = {
				id: "blocked-notice", version: "1.0.0", phase: "run_blocked", timeoutms: 60000,
				async run() { throw new Error("notice failed"); },
			};`;
    await Bun.write(join(workspace, "workflow.mjs"), source);
    await Bun.write(
      join(workspace, "omnipotence.blueprint.json"),
      JSON.stringify({
        schema: 1,
        name: "fixture",
        version: "1.0.0",
        engine: ">=1.0.0",
        processes: [{ id: "review", entry: "workflow.mjs", export: "process" }],
        hooks: [
          { id: "deny", entry: "workflow.mjs", export: "hook" },
          { id: "blocked-notice", entry: "workflow.mjs", export: "blockedHook" },
        ],
        files: { "workflow.mjs": new Bun.CryptoHasher("sha256").update(source).digest("hex") },
        migrations: [],
      }),
    );
    const installed = invoke(["blueprint", "install", ".", "--json"]);
    if (installed.code !== 0)
      throw new Error(`blueprint install failed: ${installed.stdout}${installed.stderr}`);
  });

  describe("starting a run with a blocking hook", () => {
    let started: Invocation;
    let occupied: Invocation;
    beforeEach(() => {
      const args = [
        "run",
        "start",
        "review",
        "--input",
        '{"block":true}',
        "--session",
        "review-session",
        "--json",
      ];
      started = invoke(args);
      occupied = invoke(args);
    });

    test("exit 3 distinguishes a blocked result from a session conflict error", () => {
      expect(jsonOutput(started, 3)).toMatchObject({
        ok: true,
        data: { status: "blocked", reason: expect.stringContaining("policy denied") },
      });
      expect(jsonOutput(occupied, 3)).toEqual({
        ok: false,
        error: { code: "state_conflict", message: expect.stringContaining("review-session") },
      });
    });
  });

  describe("a run_blocked hook failure", () => {
    let result: Invocation;
    beforeEach(() => {
      result = invoke(["hook", "probe", "blocked-notice", "--json"]);
    });

    test("a run_blocked hook failure is operational, not a state conflict", () => {
      expect(jsonOutput(result, 1)).toEqual({
        ok: false,
        error: {
          code: "operational_error",
          message: "hook blocked-notice failed during run_blocked: notice failed",
        },
      });
    });
  });

  function postArgs(
    effect: PendingEffect,
    fence = effect.fence,
    inputHash = effect.inputhash,
  ): string[] {
    return [
      "effect",
      "post",
      effect.runid,
      effect.id,
      "--status",
      "ok",
      "--fence",
      `${fence}`,
      "--input-hash",
      inputHash,
      "--json",
    ];
  }

  describe("posting a result to a waiting effect", () => {
    let effect: PendingEffect;
    let mismatched: Invocation;
    let stale: Invocation;
    let halted: Invocation;
    let staleAfterHalt: Invocation;
    beforeEach(() => {
      effect = startReview();
      mismatched = invoke(postArgs(effect, effect.fence, "f".repeat(64)));
      stale = invoke(postArgs(effect, effect.fence + 1));
      halted = invoke(["run", "halt", effect.runid, "--json"]);
      staleAfterHalt = invoke([...postArgs(effect), "--dry-run"]);
    });

    test("a mismatched input hash exits 2 and stale effect and run fences exit 3", () => {
      expect(jsonOutput(mismatched, 2)).toMatchObject({
        ok: false,
        error: {
          code: "validation_error",
          message: expect.stringContaining("input hash mismatch"),
        },
      });
      expect(jsonOutput(stale, 3)).toMatchObject({
        ok: false,
        error: { code: "state_conflict", message: expect.stringMatching(/stale effect fence/u) },
      });
      expect(halted.code).toBe(0);
      expect(jsonOutput(staleAfterHalt, 3)).toEqual({
        ok: false,
        error: {
          code: "state_conflict",
          message: expect.stringMatching(/^stale fence \d+; current fence is \d+$/u),
        },
      });
    });
  });

  describe("an illegal run transition", () => {
    let preview: Invocation;
    let live: Invocation;
    beforeEach(() => {
      const effect = startReview();
      const store = createStore({ path: join(workspace, "state", "omnipotence.sqlite") });
      try {
        // Preserve the dispatch fence so the transition, not a stale result, is what refuses the post.
        store.transitionRun(effect.runid, "halted", null, "halted by user");
      } finally {
        store.close();
      }
      const args = postArgs(effect);
      preview = invoke([...args, "--dry-run"]);
      live = invoke(args);
    });

    test("an illegal run transition is a state conflict in both a preview and a live post", () => {
      for (const result of [preview, live]) {
        expect(jsonOutput(result, 3)).toEqual({
          ok: false,
          error: { code: "state_conflict", message: "illegal run transition halted -> running" },
        });
      }
    });
  });

  describe("a dry-run post refusing a conflicting result", () => {
    let effect: PendingEffect;
    let completed: Invocation;
    let dryRunConflict: Invocation;
    let liveConflict: Invocation;
    beforeEach(() => {
      effect = startReview();
      const args = postArgs(effect);
      completed = invoke(args);
      dryRunConflict = invoke([...args, "--value", "true", "--dry-run"]);
      liveConflict = invoke([...args, "--value", "true"]);
    });

    test("a dry-run post refuses a conflicting result just like the live command", () => {
      expect(jsonOutput(completed, 0)).toMatchObject({ ok: true, data: { status: "completed" } });
      for (const result of [dryRunConflict, liveConflict]) {
        expect(jsonOutput(result, 3)).toEqual({
          ok: false,
          error: {
            code: "state_conflict",
            message: `effect ${effect.id} already has a conflicting result`,
          },
        });
      }
    });
  });
});
