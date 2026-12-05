/**
 * s1 — Gate feedback and settlement
 * observes: j1.2–j1.4, c1
 * setup: manifest extensions, a med Git worktree and a synthetic git-commit skill.
 * steps: try a raw commit, write a forbidden marker, rely on a subagent report, then stop with an unsupported edit claim.
 * pass when:
 * - j1.2: raw commits are blocked with the skill routing reason; added markers append inline feedback.
 * - j1.3: a contradicted subagent report without a manifest forces continuation with the rule's stable name.
 * - j1.4: unproven citations stay unsettled and are named on the status line (`gate.settlement-status`).
 * - c1: both evaluated stops preserve `request_id` and `session_id` (`gate.ledger-envelope`).
 */
import { expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { calls } from "../gate-checker/fixtures.ts";
import { workspace } from "../test-workspace.ts";
import {
  configureGate,
  createRepo,
  loadHost,
  reportUnmanifestedEdit,
  statePath,
  write,
} from "./host.ts";

function ledgerRows() {
  return readFileSync(statePath("OMP_GATE_LEDGER"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("med gates route commits, flag additions and settle two attributed stops", async () => {
  const repo = createRepo(workspace);
  configureGate("med");
  const agent = statePath("PI_CODING_AGENT_DIR");
  write(join(agent, "skills/git-commit/SKILL.md"), "---\nname: git-commit\n---\n");
  write(
    join(agent, "rules/no-absolute-home-path.md"),
    '---\ncondition:\n  - "^/nonexistent-home/"\n---\n',
  );
  await using host = await loadHost(repo, "s1-gates");
  await host.emit("session_start");
  await host.emit("agent_start");
  expect(await host.emit("tool_call", calls.rawCommit)).toEqual({
    block: true,
    reason:
      "raw git commit bypasses the git-commit skill. commit through the eval `commit` namespace instead: `d = await commit.draft()`, then `await d.commit('<type(scope): message>')`.",
  });

  const path = "src/b.ts";
  const marker = ["to", "do: implement"].join("");
  const input = { path, content: `// ${marker.toUpperCase()}\n` };
  const event = { toolName: "write", toolCallId: "s1-write", input };
  expect(await host.emit("tool_call", event)).toBeUndefined();
  write(join(repo, path), input.content);
  const content = [{ type: "text", text: "file written" }];
  expect(await host.emit("tool_result", { ...event, isError: false, content })).toEqual({
    content: [
      ...content,
      {
        type: "text",
        text: `\n[GATE CHECKER — inline]\n  • \`${path}\` line 1: this turn added a forbidden marker "${marker}" — implement it or remove it.\nFix this now, while you are in the file. The completion gate checks it again at session stop.`,
      },
    ],
  });
  await host.emit("tool_execution_end", { toolCallId: event.toolCallId, isError: false });

  reportUnmanifestedEdit(host);
  let before = ledgerRows().length;
  expect(await host.stop("The subagent reported an edit.")).toMatchObject({
    continue: true,
    additionalContext: expect.stringContaining("manifest/subagent_no_changed_files_list"),
  });
  const [blocked] = ledgerRows()
    .slice(before)
    .filter((row) => row.forced === true);
  const requestId = blocked.request_id;
  expect(blocked).toMatchObject({
    event: "gate_eval",
    request_id: expect.any(String),
    session_id: "s1-gates",
  });

  rmSync(join(repo, path));
  before = ledgerRows().length;
  expect(await host.stop("Updated `src/a.txt`.")).toBeUndefined();
  expect(host.statuses.get("gate")).toBe("⚠ 1 unsettled finding(s): claimed_edit_not_in_diff");
  expect(ledgerRows().slice(before)).toContainEqual(
    expect.objectContaining({
      event: "gate_eval",
      request_id: requestId,
      session_id: "s1-gates",
      rules: ["claimed_edit_not_in_diff"],
    }),
  );
});
