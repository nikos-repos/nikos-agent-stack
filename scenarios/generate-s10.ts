import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { profileDocument } from "../omnipotence/fixtures.ts";
import {
  configureGate,
  createRepo,
  loadHost,
  reportUnmanifestedEdit,
  runBin,
  statePath,
  write,
  writeBlueprint,
} from "./host.ts";

export const fixtures = join(import.meta.dir, "fixtures");
export const recordedCommands = [
  ["run-list.stdout", "omnipotence", "run", "list", "--json"],
  ["doctor.stdout", "omnipotence", "doctor", "--json"],
  ["stats.stdout", "gate-checker", "stats", "--json"],
] as const;

const fixturePaths = {
  OMNIPOTENCE_DB: "omnipotence.sqlite",
  OMNIPOTENCE_BLUEPRINTS: "blueprints",
  OMP_GATE_CONFIG: "config.json",
  OMP_GATE_LEDGER: "ledger.jsonl",
  OMP_GATE_FRUSTRATIONS: "frustrations.jsonl",
  OMP_GATE_REPLAY: "replay",
};

export function pointFixtureState(root: string) {
  for (const [key, path] of Object.entries(fixturePaths)) process.env[key] = join(root, path);
}

function ok(result: { code: number; stdout: string; stderr: string }) {
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, "");
  return result.stdout;
}

function seedRuns(root: string) {
  const omni = (...args: string[]) =>
    JSON.parse(ok(runBin("omnipotence", root, ...args, "--json"))).data;
  omni("profile", "write", "user", "--input", JSON.stringify(profileDocument));
  omni("blueprint", "install", writeBlueprint(root));
  const finished = omni(
    "run",
    "start",
    "pack.main",
    "--input",
    '{"request":"complete the review"}',
  );
  const [effect] = finished.effects;
  const posted = omni(
    "effect",
    "post",
    effect.runid,
    effect.id,
    "--fence",
    String(effect.fence),
    "--input-hash",
    effect.inputhash,
    "--status",
    "ok",
    "--value",
    '{"accepted":true}',
  );
  assert.equal(posted.status, "completed");
  const waiting = omni("run", "start", "pack.main", "--input", '{"request":"wait for the review"}');
  assert.equal(waiting.run.status, "waiting_effect");
  const db = new Database(statePath("OMNIPOTENCE_DB"), { readonly: true });
  try {
    assert.deepEqual(db.query("PRAGMA user_version").get(), { user_version: 9 });
  } finally {
    db.close();
  }
}

async function seedGates(root: string) {
  const repo = createRepo(root);
  configureGate("med");
  await using host = await loadHost(repo, "s10-fixture");
  await host.emit("session_start");
  await host.emit("agent_start");
  reportUnmanifestedEdit(host);
  assert.equal((await host.stop("The subagent reported an edit."))?.continue, true);
  const result = await host.tool("record_frustration", {
    agent_id: "fixture-worker",
    primary_goal: "review a synthetic change",
    complaint: "the report omitted its changed files",
    type: "workflow",
    severity: "low",
    evidence: [{ kind: "command", command: "git status --short", exit_code: 0, output: "" }],
  });
  assert.deepEqual(result.content, [
    {
      type: "text",
      text: "recorded frustration for fixture-worker: the report omitted its changed files",
    },
  ]);
  assert.equal(await host.stop("No changes to report."), undefined);

  const rule = "raw_commit";
  const log = join(root, "transcript.jsonl");
  const cases = join(root, "cases.jsonl");
  const commands = ["git commit -m fixture", "git status"];
  write(
    log,
    [
      { type: "message", message: { role: "user", content: "Check Git admissions." } },
      ...commands.map((command, index) => ({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: `git-${index}`, name: "bash", arguments: { command } }],
        },
      })),
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
  );
  write(
    cases,
    ["catch", "allow"]
      .map((expect, index) => JSON.stringify({ rule, transcript: log, line: index + 2, expect }))
      .join("\n") + "\n",
  );
  ok(runBin("gate-checker", repo, "replay", rule, "--cases", cases));
}

// Run on the legacy package only, from the package root, to replace the synthetic baseline.
async function generate() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nas-s10-")));
  try {
    pointFixtureState(root);
    for (const name of Object.keys(process.env))
      if (name.startsWith("GIT_")) delete process.env[name];
    Object.assign(process.env, {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      PI_CODING_AGENT_DIR: join(root, "agent"),
      TMPDIR: root,
    });
    delete process.env.OMP_GATE_MUTATION_LEASE;
    delete process.env.OMP_GATE_MUTATION_LEASE_WAIT_MS;
    seedRuns(root);
    await seedGates(root);
    const outputs = recordedCommands.map(
      ([file, bin, ...args]) =>
        [file, ok(runBin(bin, root, ...args)).replaceAll(root, "<ROOT>")] as const,
    );

    const state = join(fixtures, "state");
    rmSync(state, { recursive: true, force: true });
    mkdirSync(state, { recursive: true });
    for (const name of [...Object.values(fixturePaths), "blueprint-source"]) {
      cpSync(join(root, name), join(state, name), { recursive: true });
    }
    write(join(state, "ROOT"), `${root}\n`);
    for (const [file, output] of outputs) {
      write(join(fixtures, file), output);
      console.log(`${file}:\n${output.trimEnd()}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) await generate();
