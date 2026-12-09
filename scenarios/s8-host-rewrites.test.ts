/**
 * s8 — Reasoning and orchestration host rewrites
 * observes: j8.1–j8.2
 * setup: manifest extensions, a synthetic task call and a custom notice; task and write are active tools.
 * steps: request a low-effort task and send the orchestration notice through the context hook.
 * pass when:
 * - j8.1: the out-of-range effort is removed before dispatch, with a note and without blocking (`allowed-levels`, `rewrite-not-block`).
 * - j8.2: the notice is replaced by a rendered orchestration prompt that names the active dispatch/edit tools.
 */
import { expect, test } from "bun:test";
import { workspace } from "../test-workspace.ts";
import { configureGate, loadHost } from "./host.ts";

test("reasoning locks rewrite invalid effort and orchestration renders the active tools", async () => {
  configureGate("off");
  await using host = await loadHost(workspace, "s8-rewrites", ["task", "write"]);
  await host.emit("session_start");
  expect(
    await host.emit("tool_call", {
      toolName: "task",
      toolCallId: "s8-task",
      input: { agent: "task", effort: "lo", task: "review the sample" },
    }),
  ).toEqual({
    input: { agent: "task", task: "review the sample" },
    additionalContext:
      'reasoning lock removed `effort` from your last task call before it spawned, so the transcript shows the revised call; each item below runs at its configured default level: task: effort "lo" would run task at low; allowed high/xhigh (effort med, or omit effort)',
  });

  const user = { role: "user", content: "Coordinate the review." };
  const notice = {
    role: "custom",
    customType: "orchestrate-notice",
    content: "old notice",
    display: false,
  };
  const rendered = await host.emit("context", { messages: [user, notice] });
  expect(rendered).toEqual({
    messages: [
      user,
      {
        ...notice,
        content: expect.stringContaining(
          "Do small or tightly coupled work yourself with `write`, and dispatch a slice to a `task` subagent when",
        ),
      },
    ],
  });
});
