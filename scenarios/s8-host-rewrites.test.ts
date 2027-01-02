/**
 * s8 — Reasoning and orchestration host rewrites
 * observes: j8.1–j8.2
 * setup: manifest extensions, a synthetic task call and a custom notice; task and write are active tools.
 * steps: request a low-effort task and send the orchestration notice through the context hook.
 * pass when:
 * - j8.1: only listed profiles opt out of parent thinking; an effort outside a profile's set on its pinned model is removed with a note (`allowed-levels`, `rewrite-not-block`).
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
  expect(
    await host.emit("tool_call", {
      toolName: "task",
      toolCallId: "s8-single-level",
      input: { agent: "fixer", effort: "med", task: "repair the sample" },
    }),
  ).toEqual({
    input: { agent: "fixer", task: "repair the sample" },
    additionalContext: expect.stringContaining("fixer: fixer always runs at medium; omit effort"),
  });
  const librarian = (effort: string) =>
    host.emit("tool_call", {
      toolName: "task",
      toolCallId: `s8-six-levels-${effort}`,
      input: { agent: "librarian", effort, task: "check the sample" },
    });
  expect(await librarian("med")).toBeUndefined();
  expect(await librarian("lo")).toEqual({
    input: { agent: "librarian", task: "check the sample" },
    additionalContext: expect.stringContaining(
      'effort "lo" would run librarian at minimal; allowed medium/high/xhigh (effort med, or omit effort)',
    ),
  });
  expect(await host.emit("before_subagent_spawn", { agent: "fixer" })).toMatchObject({
    independentThinking: true,
  });
  expect(await host.emit("before_subagent_spawn", { agent: "scout" })).toBeUndefined();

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
          "Do small or tightly coupled work yourself with `write`. Use a `task` worker when",
        ),
      },
    ],
  });
  expect(JSON.stringify(rendered)).not.toContain("{%");
});
