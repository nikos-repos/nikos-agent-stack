/**
 * s9 — Stop precedence in the full package
 * observes: j1.4, j6.4, j3.4
 * setup: all manifest extensions in one host, med gates, a pending questionnaire, and a dispatched blueprint task.
 * steps: stop while relying on a contradicted worker report, then stop with a corrected report.
 * pass when:
 * - j1.4: a blocking gate finding decides stop before the pending questionnaire or effect.
 * - j6.4, j3.4: when gates have no blocking finding, the questionnaire continuation beats the effect block (`session-stop-order`).
 */
import { expect, test } from "bun:test";
import { workspace } from "../test-workspace.ts";
import {
  configureGate,
  createRepo,
  loadHost,
  reportUnmanifestedEdit,
  runBin,
  writeBlueprint,
} from "./host.ts";

test("a blocking gate wins, then a pending questionnaire wins over an active effect", async () => {
  const repo = createRepo(workspace);
  configureGate("med");
  expect(
    runBin("omnipotence", repo, "blueprint", "install", writeBlueprint(workspace)),
  ).toMatchObject({ code: 0, stderr: "" });
  await using host = await loadHost(repo, "s9-precedence");
  await host.emit("session_start");
  await host.emit("agent_start");
  await host.command("omnipotence", "pack.main");
  expect(host.messages).toHaveLength(1);
  expect(host.messages[0][0]).toMatchObject({
    customType: "nikos-agent-stack.omnipotence.effect",
    display: false,
  });
  const reason = "Wait for the questionnaire reply.";
  await host.tool("questionnaire_open", { owner: "fixture-review", reason });

  reportUnmanifestedEdit(host);
  expect(await host.stop("The subagent reported an edit.")).toEqual({
    continue: true,
    additionalContext: expect.stringContaining("manifest/subagent_no_changed_files_list"),
  });
  expect(await host.stop("No changes to report.")).toEqual({
    continue: true,
    additionalContext: reason,
  });
});
