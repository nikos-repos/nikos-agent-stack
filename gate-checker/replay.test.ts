import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReplayCase } from "./contract.ts";
import { readRecords, ruleHashes } from "./replay.js";

test("replay records a matching run, removes a stale record and reports a missing line", () => {
  const dir = mkdtempSync(join(tmpdir(), "gates-replay-"));
  try {
    const rule = "raw_commit";
    const casesPath = join(dir, "cases", `${rule}.jsonl`);
    const transcript = join(dir, "session.jsonl");
    const recordsPath = join(dir, "records.json");
    const cli = join(import.meta.dir, "gate-cli.js");
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, "replay", rule, ...args], {
      env: { ...process.env, OMP_GATE_REPLAY: dir }, encoding: "utf8",
    });
    const call = (id: string, command: string) => ({ type: "toolCall", id, name: "bash", arguments: { command } });
    const message = (role: string, content: unknown[]) => ({ type: "message", message: { role, content } });
    const writeLines = (path: string, lines: unknown[]) =>
      writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
    const caught: ReplayCase = { rule, transcript, line: 3, expect: "catch" };
    const allowed: ReplayCase = { rule, transcript, line: 5, expect: "allow" };
    mkdirSync(join(dir, "cases"));
    writeLines(transcript, [
      { type: "session", version: 3, id: "synthetic" },
      { type: "message", message: { role: "user", content: "Prepare changes." } },
      message("assistant", [call("commit", "git commit -m message"), call("status", "git status")]),
      { type: "message", message: { role: "toolResult", toolCallId: "commit", toolName: "bash", isError: true, content: [] } },
      message("assistant", [call("quoted", 'echo "git commit"')]),
    ]);
    writeLines(casesPath, [caught, allowed]);
    const pass = run("--cases", casesPath);
    const ruleHash = ruleHashes().get(rule);
    if (ruleHash === undefined) throw new Error(`no rule hash for ${rule}`);
    expect({ status: pass.status, output: pass.stdout, records: readRecords(recordsPath) }).toEqual({
      status: 0,
      output: `replay ${rule}: 1 caught, 1 allowed, 0 missed, 0 wrongly blocked, 0 unevaluable\n`,
      records: [{ rule, ruleHash, at: expect.any(String), caught: 1 }],
    });

    writeLines(casesPath, [caught]);
    const catchOnly = run("--cases", casesPath);
    expect({ status: catchOnly.status, output: catchOnly.stdout, records: readRecords(recordsPath) }).toEqual({
      status: 1,
      output: `replay ${rule}: 1 caught, 0 allowed, 0 missed, 0 wrongly blocked, 0 unevaluable\n` +
        `  missing allowed case\n  removed stale record for ${rule}\n`,
      records: [],
    });

    writeLines(casesPath, [caught, caught]);
    const duplicate = run("--cases", casesPath);
    expect({ status: duplicate.status, error: duplicate.stderr }).toEqual({
      status: 2, error: `replay: Error: ${casesPath}:2: repeated replay case for ${rule}\n`,
    });

    writeLines(casesPath, [caught, allowed]);
    run("--cases", casesPath);

    writeLines(casesPath, [{ ...caught, expect: "allow" }, allowed]);
    const fail = run(`--cases=${casesPath}`);
    expect({ status: fail.status, output: fail.stdout, records: readRecords(recordsPath) }).toEqual({
      status: 1,
      output: `replay ${rule}: 0 caught, 1 allowed, 0 missed, 1 wrongly blocked, 0 unevaluable\n` +
        `  wrongly blocked: ${transcript}:3 (expected allow)\n  missing caught case\n  removed stale record for ${rule}\n`,
      records: [],
    });

    writeLines(casesPath, [{ ...caught, line: 99 }]);
    const missing = run();
    expect({ status: missing.status, output: missing.stdout, records: readRecords(recordsPath) }).toEqual({
      status: 1,
      output: `replay ${rule}: 0 caught, 0 allowed, 0 missed, 0 wrongly blocked, 1 unevaluable\n` +
        `  unevaluable: ${transcript}:99 (expected catch)\n  missing caught case\n  missing allowed case\n`,
      records: [],
    });

    writeLines(transcript, [
      { type: "message", message: { role: "user", content: "Check contracts." } },
      message("assistant", [
        { type: "toolCall", id: "allowed", name: "ncm", arguments: { command: "check", paths: ["."] } },
        { type: "toolCall", id: "caught", name: "write", arguments: { path: "xd://ncm", content: "{}" } },
      ]),
      message("assistant", [{ type: "toolCall", id: "valid", name: "write", arguments: { path: "xd://ncm", content: JSON.stringify({ command: "check", paths: ["."] }) } }]),
      message("assistant", [{ type: "toolCall", id: "invalid", name: "write", arguments: { path: "xd://ncm", content: "{" } }]),
      message("assistant", [{ type: "toolCall", id: "help", name: "write", arguments: { path: "xd://ncm", content: "?" } }]),
    ]);
    writeLines(casesPath, [
      { rule: "ncm_admit", transcript, line: 2, expect: "catch" },
      { rule: "ncm_admit", transcript, line: 3, expect: "allow" },
      { rule: "ncm_admit", transcript, line: 4, expect: "catch" },
      { rule: "ncm_admit", transcript, line: 5, expect: "allow" },
    ]);
    const ncm = spawnSync(process.execPath, [cli, "replay", "ncm_admit", "--cases", casesPath], {
      env: { ...process.env, OMP_GATE_REPLAY: dir }, encoding: "utf8",
    });
    expect({ status: ncm.status, output: ncm.stdout }).toEqual({
      status: 1, output: "replay ncm_admit: 1 caught, 1 allowed, 0 missed, 0 wrongly blocked, 2 unevaluable\n" +
        `  unevaluable: ${transcript}:4 (expected catch)\n  unevaluable: ${transcript}:5 (expected allow)\n`,
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
